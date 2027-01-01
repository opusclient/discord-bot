import { withAuthorizedRoleMutation } from './roleIntegrity.js';
// Self-roles: a toggle-button panel built from config.selfRoles.roles (one entry per
// role: roleId, optional label and style). Pressing a button grants the role, pressing
// it again removes it - the panel itself stays a single static message. When a member
// verifies, they are pinged here to grab their roles.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ContainerBuilder,
  MessageFlags,
  TextDisplayBuilder,
} from 'discord.js';
import { configuredGuildIds, getGuildConfig, updateFileConfig } from '../config.js';
import type { Guild, Client, GuildMember, Role, ButtonInteraction } from 'discord.js';
import type { SelfRoleEntry } from '../config.js';

type SelfRoleOption = { role: Role; label: string; style: ButtonStyle };


import { isDevelopmentAccessRole } from './developmentAccess.js';
import { COLORS } from '../constants.js';
import { getInstallMessage, setInstallMessage } from '../db.js';
import { baseEmbed } from '../utils/embeds.js';
import { applyGateOverwrite, gateAllowRoles, isGateEnabled } from './verify.js';

export const SELF_ROLES_MESSAGE_KEY = 'self_roles';
export const SELF_ROLE_BUTTON_PREFIX = 'selfrole_';

// Discord's hard limit across all button rows of one message.
const MAX_SELF_ROLES = 25;

const BUTTON_STYLES = new Set(['Primary', 'Secondary', 'Success', 'Danger']);

const isProtectedRole = (role: Role, guildId?: string | null): boolean => {
  const cfg = getGuildConfig(guildId ?? role.guild?.id);
  return isDevelopmentAccessRole(role, cfg.guildId) || [cfg.verifiedRoleId, cfg.unlinkedRoleId, cfg.linkedRoleId, cfg.muteRoleId, cfg.modRoleId, cfg.botPermsRoleId, cfg.botRoleId, cfg.botsRoleId, cfg.staffManagementRoleId, cfg.developmentManagementRoleId, cfg.staffPingRoleId, ...(cfg.protectedRoleIds ?? [])].filter(Boolean).includes(role.id) || ['Verified', 'Unverified', 'Unlinked', 'Linked', 'Member', 'Muted', 'Owner', 'Developer', 'Artist', 'Tester', 'Beta Tester', 'Admin', 'Administrator', 'Manager', 'Community Manager', 'Advisor', 'Staff', 'Moderator', 'Support'].includes(role.name);
};

// Self roles are enabled once a channel is configured and at least one entry has a roleId.
export function isSelfRolesEnabled(guildId?: string | null) {
  const cfg = getGuildConfig(guildId);
  const roles = Array.isArray(cfg.selfRoles?.roles) ? cfg.selfRoles.roles : [];
  return Boolean(cfg.selfRoles?.channelId) && roles.some((entry) => entry?.roleId);
}

// ---------- Channel + entries ----------

// Finds or creates the self-role channel (config.selfRoles.channelId takes priority;
// the found/created channel id is persisted back, like the verify channel).
export async function ensureSelfRolesChannel(guild: Guild, { reason = 'Self-role channel setup' }: { reason?: string } = {}) {
  const cfg = getGuildConfig(guild.id);
  const name = String(cfg.selfRoles?.channelName || 'self-role');
  let channel = cfg.selfRoles?.channelId
    ? await guild.channels.fetch(cfg.selfRoles.channelId).catch(() => null)
    : null;
  if (!channel) {
    const pool = (await guild.channels.fetch().catch(() => null)) ?? guild.channels.cache;
    channel = [...pool.values()].find((c) => c?.isTextBased() && c.name.toLowerCase() === name.toLowerCase()) ?? null;
  }
  if (!channel) {
    channel = await guild.channels.create({ name, type: ChannelType.GuildText, reason });
    console.log(`[selfroles] Created the "#${channel.name}" channel (${channel.id}).`);
  }
  if (cfg.selfRoles?.channelId !== channel.id) {
    updateFileConfig({ selfRoles: { channelId: channel.id } }, guild.id);
    console.log(`[selfroles] Saved selfRoles.channelId=${channel.id} to config.json.`);
  }
  // Part of the member area: keep it sealed for @everyone when the verify gate is on
  // (verified members keep access via the Member role allow).
  if (isGateEnabled(guild.id)) {
    const allowRoles = await gateAllowRoles(guild);
    if (allowRoles.length && 'permissionOverwrites' in channel) {
      await applyGateOverwrite(channel, allowRoles, 'Apply the verification gate to the self-role channel');
    }
  }
  return channel;
}

// Resolves the configured entries against the live guild roles (missing/managed roles
// are skipped). Button label falls back to the role name; style defaults to Secondary.
export function buildSelfRoleEntries(guild: Guild): SelfRoleOption[] {
  const cfg = getGuildConfig(guild.id);
  const roles = Array.isArray(cfg.selfRoles?.roles) ? cfg.selfRoles.roles : [];
  const entries: SelfRoleOption[] = [];
  for (const entry of roles.slice(0, MAX_SELF_ROLES)) {
    if (!entry?.roleId) continue;
    const role = guild.roles.cache.get(entry.roleId) ?? null;
    if (!role || role.managed || isProtectedRole(role, guild.id)) continue;
    const label = String(entry.label?.trim() || role.name).slice(0, 80);
    const style = entry.style && BUTTON_STYLES.has(entry.style) ? ButtonStyle[entry.style] : ButtonStyle.Secondary;
    entries.push({ role, label, style });
  }
  return entries;
}

// ---------- Config management (selfrole add/remove commands) ----------

// Adds a role entry to config.selfRoles.roles and persists it to config.json (the panel
// message itself is refreshed by the calling command). Returns { entries } or { error }.
export function addSelfRoleEntry(role: Role, { label }: { label?: string } = {}) {
  const guildId = role.guild?.id;
  if (isProtectedRole(role, guildId)) return { error: 'This role is system-managed and cannot be self-assigned.' };
  const roles = Array.isArray(getGuildConfig(guildId).selfRoles?.roles) ? getGuildConfig(guildId).selfRoles.roles : [];
  if (roles.some((entry) => entry?.roleId === role.id)) {
    return { error: `The **${role.name}** role is already on the self-role panel.` };
  }
  if (roles.length >= MAX_SELF_ROLES) {
    return { error: `The self-role panel is already at its limit of **${MAX_SELF_ROLES}** roles.` };
  }
  const entry: SelfRoleEntry = { roleId: role.id };
  if (label?.trim()) entry.label = label.trim().slice(0, 80);
  updateFileConfig({ selfRoles: { roles: [...roles, entry] } }, guildId);
  return { entries: roles.length + 1 };
}

// Removes a role entry from config.selfRoles.roles. Accepts a Role or a raw roleId, so
// entries whose role was deleted from the server can still be removed. Returns
// { entries, name? } or { error }.
export function removeSelfRoleEntry(role: Role | string | null | undefined, guild: Guild | null = null) {
  const guildId = guild?.id ?? (typeof role !== 'string' ? role?.guild?.id : undefined);
  const roleId = typeof role === 'string' ? role : role?.id;
  if (!roleId) return { error: 'That role does not exist. Mention it (`<@&role>`) or provide a role ID.' };
  const roles = Array.isArray(getGuildConfig(guildId).selfRoles?.roles) ? getGuildConfig(guildId).selfRoles.roles : [];
  const next = roles.filter((entry) => entry?.roleId !== roleId);
  if (next.length === roles.length) {
    return { error: `<@&${roleId}> is not on the self-role panel.` };
  }
  updateFileConfig({ selfRoles: { roles: next } }, guildId);
  const name = typeof role !== 'string' && role?.name ? role.name : (guild?.roles?.cache?.get(roleId)?.name ?? null);
  return { entries: next.length, name };
}

// ---------- Panel ----------

const section = (title: string, lines: string[]): string => `**${title}**\n\`\`\`\n${lines.join('\n')}\n\`\`\``;

function buildSelfRolesPanelContainer(entries: SelfRoleOption[]): ContainerBuilder {
  // Toggle buttons, packed 5 per row (entries are already capped at 25).
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < entries.length; i += 5) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        entries.slice(i, i + 5).map((entry) =>
          new ButtonBuilder()
            .setCustomId(`${SELF_ROLE_BUTTON_PREFIX}${entry.role.id}`)
            .setLabel(entry.label)
            .setStyle(entry.style),
        ),
      ),
    );
  }

  let container = new ContainerBuilder()
    .setAccentColor(COLORS.info)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Self Roles'))
    .addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        section('[ • ] Roles', [
          'Toggle any role below.',
          'Press the same button again to remove it.',
        ]),
      ),
    );
  for (const row of rows) container = container.addActionRowComponents(row);
  return container;
}

function buildSelfRolesPayload(entries: SelfRoleOption[]): { components: ContainerBuilder[]; flags: MessageFlags.IsComponentsV2 } {
  return {
    components: [buildSelfRolesPanelContainer(entries)],
    flags: MessageFlags.IsComponentsV2,
  };
}

// Edits the stored panel message, or posts a new one when missing. Requires at least
// one usable role - otherwise nothing is posted and null is returned.
export async function refreshSelfRolesPanelMessage(client: Client, targetGuildId?: string | null) {
  const guildId = targetGuildId ?? configuredGuildIds()[0] ?? '';
  if (!isSelfRolesEnabled(guildId)) return null;

  const cfg = getGuildConfig(guildId);
  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  const channel = await guild.channels.fetch(cfg.selfRoles.channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) {
    console.warn(`[selfroles] self-role channel ${cfg.selfRoles.channelId} not found or not text-based.`);
    return null;
  }

  const entries = buildSelfRoleEntries(guild);
  if (!entries.length) {
    console.warn('[selfroles] no usable self-role entries (roles missing/managed) - panel not posted.');
    return null;
  }

  const payload = buildSelfRolesPayload(entries);
  const stored = getInstallMessage(guild.id, SELF_ROLES_MESSAGE_KEY);

  if (stored?.message_id) {
    const message = await channel.messages.fetch(stored.message_id).catch(() => null);
    if (message && message.author.id === client.user?.id) {
      await message.edit(payload).catch(() => {});
      return message;
    }
  }

  const sent = await channel.send(payload);
  setInstallMessage(guild.id, SELF_ROLES_MESSAGE_KEY, channel.id, sent.id);
  return sent;
}

// ---------- Toggles + join ping ----------

// A self-role button press: grants the role when missing, removes it when held.
export async function toggleSelfRole(interaction: ButtonInteraction<'cached'>) {
  if (!isSelfRolesEnabled(interaction.guildId)) {
    return { error: 'Self roles are not configured - ask the staff to set up `selfRoles` in config.json.' };
  }
  const cfg = getGuildConfig(interaction.guildId);
  const roleId = interaction.customId.slice(SELF_ROLE_BUTTON_PREFIX.length);
  const configured = (cfg.selfRoles.roles ?? []).some((entry) => entry?.roleId === roleId);
  if (!configured) {
    return { error: 'That role button is no longer configured - run `/install` to refresh the panel.' };
  }
  const role = await interaction.guild.roles.fetch(roleId).catch(() => null);
  if (!role) return { error: 'That role no longer exists - run `/install` to refresh the panel.' };
  if (isProtectedRole(role, interaction.guildId)) return { error: 'This role is system-managed and cannot be self-assigned.' };
  if (role.managed) {
    return { error: `The **${role.name}** role is managed by an integration and cannot be self-assigned.` };
  }

  const member = interaction.member;
  const held = member.roles.cache.has(role.id);
  try {
    if (held) await withAuthorizedRoleMutation(member, { action: 'remove', roles: role, reason: `Self-role removed (${interaction.user.id})`, actorId: interaction.user.id });
    else await withAuthorizedRoleMutation(member, { action: 'add', roles: role, reason: `Self-role added (${interaction.user.id})`, actorId: interaction.user.id });
  } catch (err) {
    console.error(`[selfroles] Failed to toggle ${role.id} for ${interaction.user.id}:`, (err instanceof Error ? err.message : String(err)));
    return { error: 'Could not toggle that role - try again in a moment.' };
  }
  return { removed: held, role };
}

// Ping posted in the self-role channel right after a member verifies, pointing them
// at the panel below. Each verification adds one removable ping message.
export async function sendSelfRolePing(member: GuildMember): Promise<void> {
  if (!isSelfRolesEnabled(member.guild?.id) || member.user?.bot) return;

  const channelId = getGuildConfig(member.guild?.id).selfRoles.channelId;
  const channel = await member.guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased()) return;

  const embed = baseEmbed(COLORS.success)
    .setTitle('Grab your roles')
    .setDescription(
      [
        `Welcome to **${member.guild.name}**, <@${member.id}> - you are verified.`,
        'This channel holds the self-role panel below.',
        'Press the role buttons to give yourself the roles you want.',
      ].join('\n'),
    )
    .setFooter({ text: member.guild.name });

  await channel
    .send({
      content: `<@${member.id}>`,
      embeds: [embed],
      allowedMentions: { users: [member.id], roles: [] },
    })
    .catch((err) => console.error('[selfroles] Failed to post the self-role ping:', (err instanceof Error ? err.message : String(err))));
}
