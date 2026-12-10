import { escapeMarkdown } from 'discord.js';
import type { Guild, GuildMember, GuildTextBasedChannel } from 'discord.js';
import { getGuildConfig, isConfiguredGuildId } from '../config.js';
import { COLORS } from '../constants.js';
import { getOnboardingNotice, upsertOnboardingNotice } from '../db.js';
import { buildV2Payload, quoteLine, rel, ts } from '../utils/embeds.js';

function peerGuildIdFor(guildId: string): string {
  const cfg = getGuildConfig(guildId);
  return cfg.roleSync?.peerGuildId || cfg.roleSync?.sourceGuildId || '';
}

export function collectConfiguredTeamRoleIds(guildId: string): Set<string> {
  const cfg = getGuildConfig(guildId);
  const ids = new Set<string>();
  const add = (value?: string | null) => {
    if (value && /^\d{17,20}$/.test(value)) ids.add(value);
  };
  for (const id of cfg.roleBranches?.staff ?? []) add(id);
  for (const id of cfg.roleBranches?.development ?? []) add(id);
  for (const id of cfg.roleBranches?.specialties ?? []) add(id);
  add(cfg.staffManagementRoleId);
  add(cfg.developmentManagementRoleId);
  add(cfg.developmentAccessRoleId);
  add(cfg.staffPingRoleId);
  for (const targetId of Object.values(cfg.roleSync?.roleMap ?? {})) add(targetId);
  for (const sourceId of Object.keys(cfg.roleSync?.roleMap ?? {})) {
    // Only add target-side IDs for configs where peer->local is stored in roleMap.
    void sourceId;
  }
  return ids;
}

export function memberTeamRoles(member: GuildMember): string[] {
  const guildId = member.guild?.id;
  if (!guildId) return [];
  const teamIds = collectConfiguredTeamRoleIds(guildId);
  return [...member.roles.cache.keys()].filter((id) => id !== guildId && teamIds.has(id));
}

export function isAwaitingOnboarding(member: GuildMember): boolean {
  const guildId = member.guild?.id;
  if (!guildId || !isConfiguredGuildId(guildId) || member.user?.bot) return false;
  if (member.id === member.guild.ownerId || member.pending) return false;
  const cfg = getGuildConfig(guildId);
  if (!cfg.onboarding?.waitingChannelId) return false;
  if (cfg.muteRoleId && member.roles.cache.has(cfg.muteRoleId)) return false;
  if (cfg.verifiedRoleId && member.roles.cache.has(cfg.verifiedRoleId)) return false;
  return memberTeamRoles(member).length === 0;
}

async function resolveWaitingChannel(guild: Guild, channelId: string): Promise<GuildTextBasedChannel | null> {
  if (!channelId) return null;
  const channel = guild.channels.cache.get(channelId) ?? (await guild.channels.fetch(channelId).catch(() => null));
  if (!channel || !channel.isTextBased() || !('send' in channel)) return null;
  return channel as GuildTextBasedChannel;
}

async function describePeerGuildStatus(member: GuildMember): Promise<string> {
  const peerId = peerGuildIdFor(member.guild.id);
  if (!peerId) return 'No linked primary guild configured';
  const client = member.client ?? member.guild.client;
  const peerGuild = client?.guilds?.cache.get(peerId);
  if (!peerGuild) return `Unavailable guild cache (\`${peerId}\`)`;
  const peerMember =
    peerGuild.members.cache.get(member.id) ??
    (await peerGuild.members.fetch({ user: member.id, force: true, cache: true }).catch(() => null));
  if (!peerMember) return `Not in **${escapeMarkdown(peerGuild.name)}** yet`;
  const peerRoles = [...peerMember.roles.cache.values()]
    .filter((r) => r.id !== peerGuild.id && !r.managed)
    .sort((a, b) => b.position - a.position)
    .map((r) => `\`${escapeMarkdown(r.name)}\``);
  return peerRoles.length
    ? `${escapeMarkdown(peerGuild.name)}: ${peerRoles.slice(0, 8).join(', ')}`
    : `${escapeMarkdown(peerGuild.name)}: No roles assigned`;
}

export async function buildWaitingRoomPayload(
  member: GuildMember,
  {
    status = 'open',
    grantedRoleIds = [],
  }: {
    status?: 'open' | 'resolved' | 'left';
    grantedRoleIds?: string[];
  } = {},
) {
  const guild = member.guild;
  const cfg = getGuildConfig(guild.id);
  const createdMs = member.user.createdTimestamp || Date.now();
  const joinedMs = member.joinedTimestamp || Date.now();
  const tag = member.user.tag || member.user.username;

  if (status === 'resolved') {
    const roleMentions = grantedRoleIds.length
      ? grantedRoleIds.map((id) => `<@&${id}>`).join(', ')
      : '`Assigned`';
    return buildV2Payload({
      color: COLORS.success,
      eyebrow: 'OPUS HQ  ·  ONBOARDING COMPLETED',
      title: 'Role Assigned & Synced',
      subtitle: `<@${member.id}> has received starter team role(s) and moved out of the waiting room.`,
      thumbnailUrl: member.user.displayAvatarURL({ size: 256 }),
      blocks: [
        [
          quoteLine('Member', `<@${member.id}> (${escapeMarkdown(tag)})`),
          quoteLine('UID', `\`${member.id}\``),
          quoteLine('Granted Roles', roleMentions),
          quoteLine('Completed', `${ts(Date.now(), 'F')} (${rel(Date.now())})`),
        ].join('\n'),
      ],
      divideBlocks: false,
      footer: `${guild.name}  ·  Team Onboarding`,
    });
  }

  if (status === 'left') {
    return buildV2Payload({
      color: COLORS.warn,
      eyebrow: 'OPUS HQ  ·  ONBOARDING CLOSED',
      title: 'Member Left Before Role Assignment',
      subtitle: `<@${member.id}> left **${escapeMarkdown(guild.name)}** before team roles were assigned.`,
      thumbnailUrl: member.user.displayAvatarURL({ size: 256 }),
      blocks: [
        [
          quoteLine('Member', `<@${member.id}> (${escapeMarkdown(tag)})`),
          quoteLine('UID', `\`${member.id}\``),
          quoteLine('Left', `${ts(Date.now(), 'F')} (${rel(Date.now())})`),
        ].join('\n'),
      ],
      divideBlocks: false,
      footer: `${guild.name}  ·  Team Onboarding`,
    });
  }

  const peerStatus = await describePeerGuildStatus(member);
  const blocks = [
    [
      quoteLine('Member', `<@${member.id}> (${escapeMarkdown(tag)})`),
      quoteLine('UID', `\`${member.id}\``),
      quoteLine('Account Created', `${ts(createdMs, 'f')} (${rel(createdMs)})`),
      quoteLine('Joined HQ', `${ts(joinedMs, 'f')} (${rel(joinedMs)})`),
      quoteLine('Linked Guild', peerStatus),
    ].join('\n'),
    [
      '**For Leadership (Assign Starter Roles):**',
      quoteLine('Promote Rank', `\`/promote\` <@${member.id}> → \`Developer\` / \`Moderator\` / \`Support\``),
      quoteLine('Add Specialty / Role', `\`/role add\` <@${member.id}> → \`Client Developer\` / \`Backend Developer\` / ...`),
      cfg.verifiedRoleId
        ? `Once a team role is assigned on HQ, **Opus System** automatically grants <@&${cfg.verifiedRoleId}> (unlocking HQ channels) and syncs mapped roles to **Opus Client**.`
        : 'Once a team role is assigned on HQ, **Opus System** automatically syncs mapped roles to **Opus Client**.',
    ].join('\n'),
  ];

  return buildV2Payload({
    color: COLORS.info,
    eyebrow: 'OPUS HQ  ·  ONBOARDING WAITING ROOM',
    title: 'New Member Awaiting Role Assignment',
    subtitle: `Welcome <@${member.id}>! Your access is pending team role assignment by Leadership.`,
    thumbnailUrl: member.user.displayAvatarURL({ size: 256 }),
    blocks,
    divideBlocks: true,
    footer: `${guild.name}  ·  Assign role on HQ to sync across servers`,
  });
}

export async function notifyWaitingRoomMember(member: GuildMember): Promise<boolean> {
  if (!isAwaitingOnboarding(member)) return false;
  const guild = member.guild;
  const cfg = getGuildConfig(guild.id);
  const existing = getOnboardingNotice(guild.id, member.id);
  if (existing && existing.status === 'open') {
    return false;
  }

  const channel = await resolveWaitingChannel(guild, cfg.onboarding.waitingChannelId);
  if (!channel) return false;

  const payload = await buildWaitingRoomPayload(member, { status: 'open' });
  const notifyRoleIds = (cfg.onboarding.notifyRoleIds ?? []).filter((id) => /^\d{17,20}$/.test(id));
  const sent = await channel
    .send({
      ...payload,
      allowedMentions: { users: [member.id], roles: notifyRoleIds },
    } as Parameters<typeof channel.send>[0])
    .catch((err) => {
      console.error('[onboarding] Failed to post waiting-room card:', member.id, err instanceof Error ? err.message : String(err));
      return null;
    });
  if (!sent) return false;

  upsertOnboardingNotice({
    guildId: guild.id,
    userId: member.id,
    channelId: channel.id,
    messageId: sent.id,
    status: 'open',
    createdAt: Date.now(),
    resolvedAt: null,
  });
  return true;
}

export async function resolveWaitingRoomNoticeIfReady(member: GuildMember): Promise<boolean> {
  const guild = member.guild;
  if (!guild || !isConfiguredGuildId(guild.id) || member.user?.bot) return false;
  const notice = getOnboardingNotice(guild.id, member.id);
  if (!notice || notice.status !== 'open') return false;

  const cfg = getGuildConfig(guild.id);
  const teamRoles = memberTeamRoles(member);
  const hasVerified = Boolean(cfg.verifiedRoleId && member.roles.cache.has(cfg.verifiedRoleId));
  if (!teamRoles.length && !hasVerified) return false;

  const grantedIds = [...new Set([...teamRoles, ...(hasVerified && cfg.verifiedRoleId ? [cfg.verifiedRoleId] : [])])];
  const channel = await resolveWaitingChannel(guild, notice.channel_id);
  if (channel) {
    const msg = await channel.messages.fetch(notice.message_id).catch(() => null);
    if (msg && msg.editable) {
      const resolvedPayload = await buildWaitingRoomPayload(member, { status: 'resolved', grantedRoleIds: grantedIds });
      await msg
        .edit({
          ...resolvedPayload,
          allowedMentions: { users: [], roles: [] },
        } as Parameters<typeof msg.edit>[0])
        .catch(() => null);
    }
  }

  upsertOnboardingNotice({
    guildId: guild.id,
    userId: member.id,
    channelId: notice.channel_id,
    messageId: notice.message_id,
    status: 'resolved',
    grantedRoles: grantedIds,
    createdAt: notice.created_at,
    resolvedAt: Date.now(),
  });
  return true;
}

export async function closeWaitingRoomNoticeOnLeave(member: GuildMember): Promise<void> {
  const guild = member.guild;
  if (!guild || !isConfiguredGuildId(guild.id) || member.user?.bot) return;
  const notice = getOnboardingNotice(guild.id, member.id);
  if (!notice || notice.status !== 'open') return;

  const channel = await resolveWaitingChannel(guild, notice.channel_id);
  if (channel) {
    const msg = await channel.messages.fetch(notice.message_id).catch(() => null);
    if (msg && msg.editable) {
      const closedPayload = await buildWaitingRoomPayload(member, { status: 'left' });
      await msg
        .edit({
          ...closedPayload,
          allowedMentions: { users: [], roles: [] },
        } as Parameters<typeof msg.edit>[0])
        .catch(() => null);
    }
  }

  upsertOnboardingNotice({
    guildId: guild.id,
    userId: member.id,
    channelId: notice.channel_id,
    messageId: notice.message_id,
    status: 'left',
    createdAt: notice.created_at,
    resolvedAt: Date.now(),
  });
}
