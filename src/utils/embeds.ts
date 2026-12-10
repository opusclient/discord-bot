import {
  ActionRowBuilder,
  ButtonBuilder,
  ContainerBuilder,
  EmbedBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
  escapeMarkdown,
} from 'discord.js';
import type { User } from 'discord.js';

export type PunishmentCase = {
  type: string;
  status: string;
  moderator_id: string;
  case_number: number;
  created_at: number;
  reason?: string | null;
  expires_at?: number | null;
  duration_ms?: number | null;
  user_id: string;
  revoked_by?: string | null;
  revoked_reason?: string | null;
  revoked_at?: number | null;
};

type UserPreview = Pick<User, 'username' | 'displayAvatarURL'>;
type TargetPreview = Pick<User, 'id' | 'displayAvatarURL'>;

type PunishmentsEmbedOptions = {
  user: UserPreview;
  cases: PunishmentCase[];
  page: number;
  totalPages: number;
  total: number;
  guildName: string;
  clientId?: string | null;
};

type ActionEmbedOptions = {
  action: string;
  target: TargetPreview;
  roleId?: string | null;
  durationMs?: number | null;
  reason?: string | null;
  guildName?: string | null;
};

type AuditEmbedOptions = {
  title: string;
  description: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
};

export type V2Payload = {
  flags: MessageFlags.IsComponentsV2;
  components: ContainerBuilder[];
  allowedMentions: { parse: [] };
};

export type V2ContainerOptions = {
  color?: number;
  eyebrow?: string | null;
  title: string;
  subtitle?: string | null;
  thumbnailUrl?: string | null;
  blocks?: Array<string | null | undefined>;
  divideBlocks?: boolean;
  footer?: string | null;
  actionRow?: ActionRowBuilder<ButtonBuilder> | null;
};

export type V2NoticeOptions = {
  eyebrow?: string | null;
  color?: number;
  thumbnailUrl?: string | null;
  footer?: string | null;
};
import { CASE_STATUS, COLORS, TYPE_META } from '../constants.js';
import { formatDuration, formatDurationCompact } from './duration.js';

export type HealthState = 'online' | 'degraded' | 'offline';

export const HEALTH_INDICATOR: Record<
  HealthState,
  { dot: string; color: number; label: string; summary: string }
> = {
  online: {
    dot: '<:status_online:1579751406834032720>',
    color: COLORS.success,
    label: 'Online',
    summary: 'All Systems Operational',
  },
  degraded: {
    dot: '<:status_degraded:1579751409320988702>',
    color: COLORS.kick,
    label: 'Degraded',
    summary: 'Partially Degraded',
  },
  offline: {
    dot: '<:status_offline:1579751411556679692>',
    color: COLORS.error,
    label: 'Offline',
    summary: 'Outage Detected',
  },
};

export function metricHealthState(value: number, warnAt: number, criticalAt: number): HealthState {
  if (value >= criticalAt) return 'offline';
  if (value >= warnAt) return 'degraded';
  return 'online';
}

export function resolveOverallHealth(states: HealthState[]): HealthState {
  if (states.some((state) => state === 'offline')) return 'offline';
  if (states.some((state) => state === 'degraded')) return 'degraded';
  return 'online';
}

export function hasMessageV2Flag(message: { flags?: unknown } | null | undefined): boolean {
  if (!message?.flags) return false;
  const flags = message.flags as { has?: (bit: number) => boolean; bitfield?: number | bigint };
  if (typeof flags.has === 'function') return Boolean(flags.has(MessageFlags.IsComponentsV2));
  if (typeof flags.bitfield === 'number' || typeof flags.bitfield === 'bigint') {
    return (Number(flags.bitfield) & MessageFlags.IsComponentsV2) === MessageFlags.IsComponentsV2;
  }
  if (typeof message.flags === 'number') {
    return (message.flags & MessageFlags.IsComponentsV2) === MessageFlags.IsComponentsV2;
  }
  return false;
}

export const ts = (ms: number, style: string = 'F'): string => `<t:${Math.floor(ms / 1000)}:${style}>`;
export const rel = (ms: number): string => ts(ms, 'R');

export const baseEmbed = (color: number = COLORS.info): EmbedBuilder => new EmbedBuilder().setColor(color);

export const successEmbed = (description: string, title: string = 'Success'): EmbedBuilder =>
  baseEmbed(COLORS.success).setTitle(title).setDescription(description);

export const errorEmbed = (description: string, title: string = 'Action failed'): EmbedBuilder =>
  baseEmbed(COLORS.error).setTitle(title).setDescription(description);

export const infoEmbed = (title: string, description: string): EmbedBuilder => baseEmbed(COLORS.info).setTitle(title).setDescription(description);

const typeMeta = (caseRow: PunishmentCase) => TYPE_META[caseRow.type as keyof typeof TYPE_META] ?? TYPE_META.note;

const statusLabel = (caseRow: PunishmentCase): string => {
  const status = CASE_STATUS[caseRow.status as keyof typeof CASE_STATUS] ?? CASE_STATUS.removed;
  return status.label;
};

const actorLabel = (actorId: string | null | undefined, clientId: string | null): string =>
  actorId === 'system' || (clientId && actorId === clientId)
    ? 'System (automatic)'
    : actorId
      ? `<@${actorId}>`
      : 'Unknown';

const staffMention = (caseRow: PunishmentCase, clientId: string | null): string =>
  actorLabel(caseRow.moderator_id, clientId);

// One punishment block, e.g.:
// ● **MUTE** ( `#9887` ) | 10 days ago
// > **Status:** Active
// > **Reason:** Negative Use of Disabilities
// > **Staff:** @MaxGamer
// > **Expires:** in 11 days
// Collapses newlines (so single-line markdown like "> ..." never breaks) and hard-caps the length
// so long user input can never overflow an embed description limit.
export const truncate = (text: unknown, max: number): string => {
  const clean = String(text).replace(/[\r\n]+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}...` : clean;
};

export function punishmentEntry(caseRow: PunishmentCase, { clientId = null }: { clientId?: string | null } = {}): string {
  const meta = typeMeta(caseRow);
  const lines = [
    `● **${meta.label}** ( \`#${caseRow.case_number}\` ) | ${rel(caseRow.created_at)}`,
    `> **Status:** ${statusLabel(caseRow)}`,
  ];
  const reason = truncate(caseRow.reason || 'No reason provided', 150);
  lines.push(`> **Reason:** ${reason}`);
  lines.push(`> **Staff:** ${staffMention(caseRow, clientId)}`);
  if (caseRow.expires_at) lines.push(`> **Expires:** ${rel(caseRow.expires_at)}`);
  if (caseRow.status === 'revoked') {
    lines.push(
      `> **Revoked by:** ${actorLabel(caseRow.revoked_by, clientId)}${caseRow.revoked_at ? ` (${rel(caseRow.revoked_at)})` : ''}`,
    );
    lines.push(`> **Revoke Reason:** ${truncate(caseRow.revoked_reason || 'No reason provided', 150)}`);
  }
  return lines.join('\n');
}

// Punishments history embed (matches the "Punishments • user • Page x of y" style).
export function buildPunishmentsEmbed({ user, cases, page, totalPages, total, guildName, clientId = null }: PunishmentsEmbedOptions): EmbedBuilder {
  const embed = baseEmbed(COLORS.info)
    .setTitle(`Punishments • ${user.username} • Page ${page + 1} of ${totalPages}`)
    .setDescription(cases.map((c) => punishmentEntry(c, { clientId })).join('\n\n'))
    .setFooter({ text: `${guildName} • Page ${page + 1}/${totalPages} • Total: ${total}` })
    .setTimestamp(Date.now());
  const avatar = user.displayAvatarURL?.({ extension: 'png', size: 128 });
  if (avatar) embed.setThumbnail(avatar);
  return embed;
}

const ACTION_TITLES = {
  mute: 'User Muted',
  timeout: 'User Timed Out',
  untimeout: 'Timeout Removed',
  unmute: 'User Unmuted',
  kick: 'User Kicked',
  ban: 'User Banned',
  unban: 'User Unbanned',
  warn: 'User Warned',
  unwarn: 'Warning Revoked',
  note: 'Note Added',
  alert: 'Alert',
  addrole: 'Role Added',
  removerole: 'Role Removed',
};

// Action confirmation embed (matches the "User Muted" style).
export function buildActionEmbed({ action, target, roleId = null, durationMs = null, reason = null, guildName = null }: ActionEmbedOptions): EmbedBuilder {
  const meta = TYPE_META[action as keyof typeof TYPE_META] ?? TYPE_META.note;
  const mention = `<@${target.id}>`;
  let sentence;
  switch (action) {
    case 'mute':
      sentence = durationMs ? `Muted ${mention} for **${formatDurationCompact(durationMs)}**.` : `Muted ${mention} permanently.`;
      break;
    case 'timeout':
      sentence = durationMs ? `Timed out ${mention} for **${formatDurationCompact(durationMs)}**.` : `Timed out ${mention}.`;
      break;
    case 'untimeout':
      sentence = `Removed timeout for ${mention}.`;
      break;
    case 'ban':
      sentence = durationMs ? `Banned ${mention} for **${formatDurationCompact(durationMs)}**.` : `Banned ${mention} permanently.`;
      break;
    case 'unmute':
      sentence = `Unmuted ${mention}.`;
      break;
    case 'unban':
      sentence = `Unbanned ${mention}.`;
      break;
    case 'kick':
      sentence = `Kicked ${mention}.`;
      break;
    case 'warn':
      sentence = `Warned ${mention}.`;
      break;
    case 'unwarn':
      sentence = `Revoked warning for ${mention}.`;
      break;
    case 'addrole':
      sentence = `Gave ${mention} the ${roleId ? `<@&${roleId}>` : 'role'}.`;
      break;
    case 'removerole':
      sentence = `Removed the ${roleId ? `<@&${roleId}>` : 'role'} from ${mention}.`;
      break;
    default:
      sentence = `${mention}`;
  }
  const lines = [sentence];
  if (reason) lines.push(`**Reason:** ${truncate(reason, 300)}`);

  const embed = baseEmbed(meta.color)
    .setTitle(ACTION_TITLES[action as keyof typeof ACTION_TITLES] ?? 'Action applied')
    .setDescription(lines.join('\n'))
    .setTimestamp(Date.now());
  const avatar = target.displayAvatarURL?.({ extension: 'png', size: 128 });
  if (avatar) embed.setThumbnail(avatar);
  if (guildName) embed.setFooter({ text: guildName });
  return embed;
}

// Detailed single-case embed (used in #punishment-logs / mod logs).
export function buildCaseEmbed(caseRow: PunishmentCase, { clientId = null }: { clientId?: string | null } = {}): EmbedBuilder {
  const meta = typeMeta(caseRow);
  const color =
    caseRow.status === 'revoked'
      ? COLORS.success
      : caseRow.status === 'expired'
        ? COLORS.gray
        : meta.color;
  const statusSuffix =
    caseRow.status === 'revoked' ? ' (Revoked)' : caseRow.status === 'expired' ? ' (Expired)' : '';
  const lines = [
    `**Status:** ${statusLabel(caseRow)}`,
    `**User:** <@${caseRow.user_id}> (\`${caseRow.user_id}\`)`,
    `**Staff:** ${staffMention(caseRow, clientId)}`,
  ];
  if (caseRow.reason) lines.push(`**Reason:** ${truncate(caseRow.reason, 500)}`);
  if (caseRow.duration_ms) lines.push(`**Duration:** ${formatDuration(caseRow.duration_ms)}`);
  if (caseRow.expires_at) lines.push(`**Expires:** ${ts(caseRow.expires_at, 'F')} (${rel(caseRow.expires_at)})`);
  if (caseRow.status === 'revoked') {
    lines.push(`**Revoked by:** ${actorLabel(caseRow.revoked_by, clientId)}`);
    lines.push(`**Revoke Reason:** ${truncate(caseRow.revoked_reason || 'No reason provided', 500)}`);
    if (caseRow.revoked_at) lines.push(`**Revoked:** ${ts(caseRow.revoked_at, 'F')} (${rel(caseRow.revoked_at)})`);
  }
  lines.push(`**Created:** ${ts(caseRow.created_at, 'F')}`);

  return baseEmbed(color)
    .setTitle(`Case #${caseRow.case_number} • ${meta.label}${statusSuffix}`)
    .setDescription(lines.join('\n'))
    .setFooter({ text: `User ID: ${caseRow.user_id}` })
    .setTimestamp(caseRow.created_at);
}

// Generic embed for mod log / audit log entries.
export function buildAuditEmbed({ title, description, color = COLORS.audit, fields = [] }: AuditEmbedOptions): EmbedBuilder {
  const embed = baseEmbed(color).setTitle(title).setDescription(description).setTimestamp(Date.now());
  if (fields.length) embed.addFields(fields);
  return embed;
}

// ---------- Components V2 Design System ----------

export function isV2Payload(value: unknown): value is V2Payload {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { flags?: unknown; components?: unknown };
  return typeof candidate.flags === 'number' &&
    (candidate.flags & MessageFlags.IsComponentsV2) === MessageFlags.IsComponentsV2 &&
    Array.isArray(candidate.components);
}

export function withVisibility(payload: V2Payload, extraFlags: number = 0): {
  flags: number;
  components: ContainerBuilder[];
  allowedMentions: { parse: [] };
} {
  return {
    flags: payload.flags | extraFlags,
    components: payload.components,
    allowedMentions: payload.allowedMentions,
  };
}

export const quoteLine = (label: string, value: unknown): string => `> **${label}:** ${value}`;

export function quoteBlock(text: string): string {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `> ${line}` : '>'))
    .join('\n');
}

function smallSeparator(divider: boolean = true): SeparatorBuilder {
  return new SeparatorBuilder().setDivider(divider).setSpacing(SeparatorSpacingSize.Small);
}

export function buildV2Container({
  color = COLORS.info,
  eyebrow = 'OPUS CLIENT',
  title,
  subtitle = null,
  thumbnailUrl = null,
  blocks = [],
  divideBlocks = false,
  footer = null,
  actionRow = null,
}: V2ContainerOptions): ContainerBuilder {
  const headerLines = [
    eyebrow ? `-# ${eyebrow}` : null,
    `## ${title}`,
    subtitle ? subtitle : null,
  ].filter(Boolean).join('\n');

  const container = new ContainerBuilder().setAccentColor(color);
  if (thumbnailUrl) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(thumbnailUrl)),
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerLines));
  }

  const cleanBlocks = blocks.map((b) => (b ?? '').trim()).filter(Boolean);
  if (cleanBlocks.length) {
    container.addSeparatorComponents(smallSeparator(true));
    cleanBlocks.forEach((block, index) => {
      if (index > 0) container.addSeparatorComponents(smallSeparator(divideBlocks));
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(block.slice(0, 3500)));
    });
  }

  if (footer || actionRow) {
    container.addSeparatorComponents(smallSeparator(true));
  }
  if (footer) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${footer}`));
  }
  if (actionRow) {
    container.addActionRowComponents(actionRow);
  }
  return container;
}

export function buildV2Payload(options: V2ContainerOptions): V2Payload {
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [buildV2Container(options)],
    allowedMentions: { parse: [] },
  };
}

function formatNoticeBody(description: string): string {
  const clean = String(description ?? '').trim();
  if (!clean) return '';
  if (clean.startsWith('>')) return clean;
  if (!clean.includes('\n')) return quoteBlock(clean);
  const [first, ...rest] = clean.split(/\r?\n/);
  const detailLines = rest.filter((line) => line.trim().length > 0);
  return [first, ...detailLines.map((line) => (line.trim().startsWith('>') ? line : `> ${line}`))].join('\n');
}

export function successPayload(
  description: string,
  title: string = 'Success',
  options: V2NoticeOptions = {},
): V2Payload {
  return buildV2Payload({
    color: options.color ?? COLORS.success,
    eyebrow: options.eyebrow ?? 'OPUS CLIENT  ·  COMPLETED',
    title,
    thumbnailUrl: options.thumbnailUrl ?? null,
    blocks: [formatNoticeBody(description)],
    footer: options.footer ?? null,
  });
}

export function errorPayload(
  description: string,
  title: string = 'Action failed',
  options: V2NoticeOptions = {},
): V2Payload {
  return buildV2Payload({
    color: options.color ?? COLORS.error,
    eyebrow: options.eyebrow ?? 'OPUS CLIENT  ·  ACTION FAILED',
    title,
    thumbnailUrl: options.thumbnailUrl ?? null,
    blocks: [formatNoticeBody(description)],
    footer: options.footer ?? null,
  });
}

export function infoPayload(
  title: string,
  description: string,
  options: V2NoticeOptions = {},
): V2Payload {
  return buildV2Payload({
    color: options.color ?? COLORS.info,
    eyebrow: options.eyebrow ?? 'OPUS CLIENT  ·  INFORMATION',
    title,
    thumbnailUrl: options.thumbnailUrl ?? null,
    blocks: [formatNoticeBody(description)],
    footer: options.footer ?? null,
  });
}

export function buildActionPayload({
  action,
  target,
  roleId = null,
  durationMs = null,
  reason = null,
  guildName = null,
  extraLines = [],
}: ActionEmbedOptions & { extraLines?: string[] }): V2Payload {
  const meta = TYPE_META[action as keyof typeof TYPE_META] ?? TYPE_META.note;
  const mention = `<@${target.id}>`;
  let sentence: string;
  switch (action) {
    case 'mute':
      sentence = durationMs ? `Muted ${mention} for **${formatDurationCompact(durationMs)}**.` : `Muted ${mention} permanently.`;
      break;
    case 'timeout':
      sentence = durationMs ? `Timed out ${mention} for **${formatDurationCompact(durationMs)}**.` : `Timed out ${mention}.`;
      break;
    case 'untimeout':
      sentence = `Removed timeout for ${mention}.`;
      break;
    case 'ban':
      sentence = durationMs ? `Banned ${mention} for **${formatDurationCompact(durationMs)}**.` : `Banned ${mention} permanently.`;
      break;
    case 'unmute':
      sentence = `Unmuted ${mention}.`;
      break;
    case 'unban':
      sentence = `Unbanned ${mention}.`;
      break;
    case 'kick':
      sentence = `Kicked ${mention}.`;
      break;
    case 'warn':
      sentence = `Warned ${mention}.`;
      break;
    case 'unwarn':
      sentence = `Revoked warning for ${mention}.`;
      break;
    case 'addrole':
      sentence = `Assigned ${roleId ? `<@&${roleId}>` : 'role'} to ${mention}.`;
      break;
    case 'removerole':
      sentence = `Removed ${roleId ? `<@&${roleId}>` : 'role'} from ${mention}.`;
      break;
    default:
      sentence = mention;
  }

  const detailLines = [
    quoteLine('Target', `${mention} (\`${target.id}\`)`),
    action === 'mute' || action === 'timeout' || action === 'ban'
      ? quoteLine('Duration', durationMs ? formatDuration(durationMs) : 'Permanent')
      : null,
    roleId ? quoteLine('Role', `<@&${roleId}>`) : null,
    reason ? quoteLine('Reason', truncate(reason, 300)) : null,
    ...extraLines.map((line) => (line.startsWith('>') ? line : `> ${line}`)),
  ].filter(Boolean) as string[];

  const avatar = target.displayAvatarURL?.({ extension: 'png', size: 128 }) ?? null;
  const footerParts = [guildName, ts(Date.now(), 'f')].filter(Boolean).join('  ·  ');

  return buildV2Payload({
    color: meta.color,
    eyebrow: 'OPUS CLIENT  ·  MODERATION',
    title: ACTION_TITLES[action as keyof typeof ACTION_TITLES] ?? 'Action applied',
    subtitle: sentence,
    thumbnailUrl: avatar,
    blocks: [detailLines.join('\n')],
    footer: footerParts,
  });
}

export function buildCasePayload(
  caseRow: PunishmentCase,
  { clientId = null, summaryLine = null }: { clientId?: string | null; summaryLine?: string | null } = {},
): V2Payload {
  const meta = typeMeta(caseRow);
  const color =
    caseRow.status === 'revoked'
      ? COLORS.success
      : caseRow.status === 'expired'
        ? COLORS.gray
        : meta.color;
  const lines = [
    quoteLine('Status', statusLabel(caseRow)),
    quoteLine('Target', `<@${caseRow.user_id}>`),
    quoteLine('Staff', staffMention(caseRow, clientId)),
    caseRow.duration_ms ? quoteLine('Duration', formatDuration(caseRow.duration_ms)) : null,
    caseRow.reason ? quoteLine('Reason', truncate(caseRow.reason, 500)) : null,
    caseRow.expires_at ? quoteLine('Expires', `${ts(caseRow.expires_at, 'F')} (${rel(caseRow.expires_at)})`) : null,
    caseRow.status === 'revoked' ? quoteLine('Revoked by', actorLabel(caseRow.revoked_by, clientId)) : null,
    caseRow.status === 'revoked' ? quoteLine('Revoke Reason', truncate(caseRow.revoked_reason || 'No reason provided', 500)) : null,
    caseRow.status === 'revoked' && caseRow.revoked_at ? quoteLine('Revoked', `${ts(caseRow.revoked_at, 'F')} (${rel(caseRow.revoked_at)})`) : null,
    quoteLine('Created', ts(caseRow.created_at, 'F')),
  ].filter(Boolean) as string[];

  return buildV2Payload({
    color,
    eyebrow: 'OPUS CLIENT  ·  CASE RECORD',
    title: `Case #${caseRow.case_number}  ·  ${meta.label}`,
    subtitle: summaryLine,
    blocks: [lines.join('\n')],
    footer: `User ID: \`${caseRow.user_id}\`  ·  ${ts(caseRow.created_at, 'f')}`,
  });
}

export function buildPunishmentsPayload({
  user,
  cases,
  page,
  totalPages,
  total,
  guildName,
  clientId = null,
}: PunishmentsEmbedOptions): V2Payload {
  const avatar = user.displayAvatarURL?.({ extension: 'png', size: 128 }) ?? null;
  const blocks = cases.map((c) => punishmentEntry(c, { clientId }));
  return buildV2Payload({
    color: COLORS.info,
    eyebrow: 'OPUS CLIENT  ·  MODERATION HISTORY',
    title: `Punishments  ·  ${escapeMarkdown(user.username)}`,
    subtitle: `**${total}** record(s)  ·  Page ${page + 1} of ${totalPages}`,
    thumbnailUrl: avatar,
    blocks,
    divideBlocks: false,
    footer: `${guildName}  ·  Page ${page + 1}/${totalPages}  ·  Total: ${total}  ·  ${ts(Date.now(), 'f')}`,
  });
}
