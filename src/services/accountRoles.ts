import { withAuthorizedRoleMutation } from './roleIntegrity.js';
import { getGuildConfig } from '../config.js';
import type { Guild, GuildMember, Role } from 'discord.js';

const ids = (guildId?: string | null) => {
  const cfg = getGuildConfig(guildId);
  return {
    verified: cfg.verifiedRoleId,
    unlinked: cfg.unlinkedRoleId || '',
    linked: cfg.linkedRoleId,
  };
};

export async function getAccountRoles(guild: Guild): Promise<{ verified: Role; unlinked: Role | null; linked: Role }> {
  const cfg = getGuildConfig(guild.id);
  const keys = ids(guild.id);
  if (!keys.verified || !keys.linked) {
    throw new Error('Member and Linked roles must be configured via Opus System Admin MCP.');
  }
  const activeIds = [keys.verified, keys.linked, ...(keys.unlinked ? [keys.unlinked] : [])];
  if (new Set(activeIds).size !== activeIds.length) {
    throw new Error('Account status roles must have distinct IDs.');
  }

  const expectedMemberName = String(cfg.verifiedRoleName || 'Member').trim().toLowerCase();
  const memberRole = await guild.roles.fetch(keys.verified).catch(() => null);
  const memberName = memberRole?.name.toLowerCase() ?? '';
  if (!memberRole || memberRole.managed || (memberName !== expectedMemberName && memberName !== 'member' && memberName !== 'verified')) {
    throw new Error('Configured account role is missing or mismatched: verified');
  }

  const linkedRole = await guild.roles.fetch(keys.linked).catch(() => null);
  if (!linkedRole || linkedRole.managed || linkedRole.name.toLowerCase() !== 'linked') {
    throw new Error('Configured account role is missing or mismatched: linked');
  }

  let unlinkedRole: Role | null = null;
  if (keys.unlinked) {
    unlinkedRole = await guild.roles.fetch(keys.unlinked).catch(() => null);
    if (!unlinkedRole || unlinkedRole.managed || unlinkedRole.name.toLowerCase() !== 'unlinked') {
      throw new Error('Configured account role is missing or mismatched: unlinked');
    }
  }

  return { verified: memberRole, unlinked: unlinkedRole, linked: linkedRole };
}

export async function completeVerification(member: GuildMember) {
  if (!member || member.user?.bot) throw new Error('Only human guild members may verify.');
  const roles = await getAccountRoles(member.guild);
  const already = member.roles.cache.has(roles.verified.id);
  const linked = member.roles.cache.has(roles.linked.id);
  const unlinked = Boolean(roles.unlinked && member.roles.cache.has(roles.unlinked.id));

  if (!already) {
    await withAuthorizedRoleMutation(member, {
      action: 'add',
      roles: roles.verified,
      reason: `Verified via Opus System (${roles.verified.name})`,
    });
  }
  if (roles.unlinked && linked && unlinked) {
    await withAuthorizedRoleMutation(member, {
      action: 'remove',
      roles: roles.unlinked,
      reason: 'Linked takes precedence over legacy Unlinked',
    }).catch(() => {});
  }
  return { verified: !already, already, role: roles.verified, member };
}

export async function autoGrantMemberIfVerifyOff(member: GuildMember): Promise<boolean> {
  if (!member || member.user?.bot) return false;
  const cfg = getGuildConfig(member.guild.id);
  if (cfg.verify?.enabled === true && cfg.verify?.channelId) return false;
  if (cfg.onboarding?.waitingChannelId) return false;
  if (!cfg.verifiedRoleId || member.roles.cache.has(cfg.verifiedRoleId)) return false;

  const role = member.guild.roles.cache.get(cfg.verifiedRoleId)
    ?? (await member.guild.roles.fetch(cfg.verifiedRoleId).catch(() => null));
  if (!role || role.managed) return false;

  await withAuthorizedRoleMutation(member, {
    action: 'add',
    roles: role,
    reason: `Auto-assigned ${role.name} role (verification disabled)`,
  });
  return true;
}

export async function syncAccountLinkStatus(member: GuildMember, linked: boolean) {
  if (!member || member.user?.bot || typeof linked !== 'boolean') {
    throw new Error('Invalid account link status update');
  }
  const roles = await getAccountRoles(member.guild);
  if (!member.roles.cache.has(roles.verified.id)) {
    throw new Error('Account must be verified before link status can be synchronized');
  }
  if (linked) {
    if (!member.roles.cache.has(roles.linked.id)) {
      await withAuthorizedRoleMutation(member, { action: 'add', roles: roles.linked, reason: 'Trusted Opus account link status confirmed' });
    }
    if (roles.unlinked && member.roles.cache.has(roles.unlinked.id)) {
      await withAuthorizedRoleMutation(member, { action: 'remove', roles: roles.unlinked, reason: 'Trusted Opus account link status confirmed' });
    }
    return { userId: member.id, linked: true, roleId: roles.linked.id };
  }

  if (member.roles.cache.has(roles.linked.id)) {
    await withAuthorizedRoleMutation(member, { action: 'remove', roles: roles.linked, reason: 'Trusted Opus account link status confirmed' });
  }
  return { userId: member.id, linked: false, roleId: null };
}

export async function reconcileVerifiedMembers(guild: Guild): Promise<number> {
  const roles = await getAccountRoles(guild);
  // With Unlinked retired, nothing needs to be backfilled for unlinked members.
  if (!roles.unlinked) return 0;
  const cachedSize = guild.members.cache?.size ?? 0;
  const members =
    cachedSize > 0 && typeof guild.memberCount === 'number' && cachedSize >= guild.memberCount
      ? guild.members.cache
      : await guild.members.fetch();
  let changed = 0;
  for (const member of members.values()) {
    if (member.user?.bot || !member.roles.cache.has(roles.verified.id)) continue;
    if (member.roles.cache.has(roles.linked.id) && member.roles.cache.has(roles.unlinked.id)) {
      await withAuthorizedRoleMutation(member, { action: 'remove', roles: roles.unlinked, reason: 'Reconcile linked account status' });
      changed += 1;
    }
  }
  return changed;
}
