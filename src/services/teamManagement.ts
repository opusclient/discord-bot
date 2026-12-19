import { getGuildConfig, hasSupremeAuthority } from '../config.js';
import { roleFamily } from './roleBranchPolicy.js';
import type { RoleFamily } from './roleBranchPolicy.js';

type RoleReference = { id: string; guild?: { id?: string } | null };

type RoleContext = {
  user: { id: string };
  guildId?: string | null;
  guild: { id?: string; ownerId: string };
  member?: {
    roles?: { cache?: { has(id: string): boolean } };
  } | null;
};

const memberHas = (interaction: RoleContext, id: string): boolean =>
  Boolean(id && interaction.member?.roles?.cache?.has?.(id));

const guildIdFromContext = (context?: RoleContext | null, role?: RoleReference | null): string | undefined =>
  context?.guildId ?? context?.guild?.id ?? role?.guild?.id;

export function isTeamManagementRole(role: RoleReference | null | undefined, guildId?: string | null): boolean {
  if (!role) return false;
  const cfg = getGuildConfig(guildId ?? role.guild?.id);
  return role.id === cfg.staffManagementRoleId || role.id === cfg.developmentManagementRoleId;
}

export function isFounder(interaction: RoleContext): boolean {
  return interaction.user.id === interaction.guild.ownerId || hasSupremeAuthority(interaction.member, guildIdFromContext(interaction));
}

export function isManagerPlus(interaction: RoleContext): boolean {
  const cfg = getGuildConfig(guildIdFromContext(interaction));
  return isFounder(interaction) || memberHas(interaction, cfg.roleBranches.manager);
}

export function canManageBranch(interaction: RoleContext, family: RoleFamily | null): boolean {
  if (isFounder(interaction)) return true;
  const cfg = getGuildConfig(guildIdFromContext(interaction));
  if (family === 'staff') {
    return memberHas(interaction, cfg.roleBranches.manager) ||
      memberHas(interaction, cfg.staffManagementRoleId);
  }
  if (family === 'development') {
    return memberHas(interaction, cfg.roleBranches.principal) ||
      memberHas(interaction, cfg.developmentManagementRoleId);
  }
  return false;
}

export function roleOperationScope(
  fromRole: RoleReference | null | undefined,
  toRole: RoleReference | null | undefined,
  guildId?: string | null
): RoleFamily | null {
  const gid = guildId ?? fromRole?.guild?.id ?? toRole?.guild?.id;
  return (fromRole && roleFamily(fromRole.id, undefined, gid)) ||
    (toRole && roleFamily(toRole.id, undefined, gid)) ||
    null;
}

export function teamManagementPermissionError(
  interaction: RoleContext,
  fromRole: RoleReference | null | undefined,
  toRole: RoleReference | null | undefined
): string | null {
  const cfg = getGuildConfig(guildIdFromContext(interaction, toRole ?? fromRole));
  if (fromRole?.id === cfg.developmentManagementRoleId ||
      toRole?.id === cfg.developmentManagementRoleId) {
    return isFounder(interaction)
      ? null
      : 'Only Founder may assign or revoke Development Management.';
  }
  if (fromRole?.id === cfg.staffManagementRoleId ||
      toRole?.id === cfg.staffManagementRoleId) {
    return isManagerPlus(interaction)
      ? null
      : 'Only Founder or Manager may assign or revoke Staff Management.';
  }
  const scope = roleOperationScope(fromRole, toRole, guildIdFromContext(interaction, toRole ?? fromRole));
  if (scope && !canManageBranch(interaction, scope)) {
    return scope === 'staff'
      ? 'Staff branch management requires Staff Management, Manager or Founder.'
      : 'Development branch management requires Development Management, Principal Engineer or Founder.';
  }
  return null;
}

export function isEligibleForManagementRole(roleId: string, roleIds: Iterable<string>, guildId?: string | null): boolean {
  const ids = new Set(roleIds);
  const cfg = getGuildConfig(guildId);
  const policy = cfg.roleBranches;
  if (roleId === cfg.staffManagementRoleId) {
    return [policy.staff[2], policy.development[0], policy.development[1]]
      .some(id => ids.has(id));
  }
  if (roleId === cfg.developmentManagementRoleId) {
    return ids.has(policy.manager);
  }
  return true;
}

export function managementEligibilityError(
  role: RoleReference | null | undefined,
  roleIds: Iterable<string>,
  guildId?: string | null
): string | null {
  const gid = guildId ?? role?.guild?.id;
  if (!role || !isTeamManagementRole(role, gid)) return null;
  if (isEligibleForManagementRole(role.id, roleIds, gid)) return null;
  const cfg = getGuildConfig(gid);
  return role.id === cfg.staffManagementRoleId
    ? 'Staff Management can be assigned only to Administrator or a Development team member.'
    : 'Development Management can be assigned only to a Manager. Principal Engineer already has this authority automatically.';
}
