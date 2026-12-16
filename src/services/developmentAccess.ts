import { getGuildConfig, hasSupremeAuthority } from '../config.js';
import type { GuildMember, Role } from 'discord.js';

export function isDevelopmentAccessRole(role: Role | null | undefined, guildId?: string | null): boolean {
  const cfg = getGuildConfig(guildId ?? role?.guild?.id);
  return Boolean(role && (
    role.name === 'Development Access' ||
    (cfg.developmentAccessRoleId && role.id === cfg.developmentAccessRoleId)
  ));
}

export function canManageDevelopmentAccess(interaction: { user: { id: string }; guildId?: string | null; guild: { id?: string; ownerId: string }; member?: GuildMember | null }): boolean {
  if (interaction.user.id === interaction.guild.ownerId || hasSupremeAuthority(interaction.member, interaction.guildId ?? interaction.guild.id)) return true;
  const cfg = getGuildConfig(interaction.guildId ?? interaction.guild?.id);
  return Boolean(interaction.member?.roles?.cache?.has?.(cfg.roleBranches?.manager));
}

export function developmentAccessPermissionError(interaction: { user: { id: string }; guildId?: string | null; guild: { id?: string; ownerId: string }; member?: GuildMember | null }, role: Role | null | undefined): string | null {
  if (!isDevelopmentAccessRole(role, interaction.guildId ?? interaction.guild?.id)) return null;
  if (canManageDevelopmentAccess(interaction)) return null;
  return 'Only Founder or Manager can grant or remove Development Access.';
}
