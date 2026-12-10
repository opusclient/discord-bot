import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  TextDisplayBuilder,
  ThumbnailBuilder,
  escapeMarkdown
} from 'discord.js';
import { config, getGuildConfig, isConfiguredGuildId } from '../config.js';
import { COLORS } from '../constants.js';
import { baseEmbed, buildV2Payload, quoteLine, truncate } from '../utils/embeds.js';
import type { V2Payload } from '../utils/embeds.js';
import type { Guild, GuildMember, User, EmbedBuilder } from 'discord.js';
import type { RoleOperation } from './roleBranchPolicy.js';

type RolePreview = { id: string; name: string };

export type RoleOperationRecord = {
  id: string;
  name?: string;
  status: string;
  error?: string | null;
  fromRole?: RolePreview | null;
  toRole?: RolePreview | null;
  removedRoles?: Array<RolePreview | undefined>;
  addedRoles?: Array<RolePreview | undefined>;
  family?: string | null;
  regularMember?: boolean;
  dmDelivered?: boolean;
  historySaved?: boolean;
};

export type RoleNotificationInput = {
  member: GuildMember;
  fromRole?: RolePreview | null;
  toRole?: RolePreview | null;
  removedRoles?: Array<RolePreview | undefined>;
  addedRoles?: Array<RolePreview | undefined>;
  family?: string | null;
  regularMember?: boolean;
  mode: RoleOperation;
  guild: Guild;
  moderator: User;
  reason?: string | null;
  referenceId?: string | null;
  timestamp?: number;
};

export type RoleOperationResultInput = {
  mode: RoleOperation;
  guild: Guild;
  moderator: User;
  reason?: string | null;
  records: RoleOperationRecord[];
  page?: number;
  referenceId?: string | null;
  timestamp?: number;
  audit?: boolean;
};


export const ROLE_RESULTS_PER_PAGE = 5;

const TITLES = {
  add: 'Role assigned',
  remove: 'Role removed',
  promote: 'Staff promotion',
  demote: 'Staff demotion'
};

const RESULT_LABELS = {
  add: 'Role Assignment',
  remove: 'Role Removal',
  promote: 'Staff Promotion',
  demote: 'Staff Demotion'
};

const COLORS_BY_MODE = {
  add: COLORS.success,
  remove: COLORS.gray,
  promote: 0x65C8AC,
  demote: 0xE9A15D
};

const safe = (value: unknown, limit: number = 220): string => truncate(escapeMarkdown(String(value ?? 'Unknown')), limit);
const monospace = (value: unknown): string => String.fromCharCode(96) + value + String.fromCharCode(96);
const roleName = (role: RolePreview | null | undefined): string => role ? safe(role.name, 140) : 'Not specified';
const roleLabel = (role: RolePreview | null | undefined): string => role ? '**' + roleName(role) + '**' : 'Not specified';

const roleIds = (fromRole: RolePreview | null | undefined, toRole: RolePreview | null | undefined): string => fromRole && toRole
  ? monospace(fromRole.id) + ' → ' + monospace(toRole?.id ?? '')
  : monospace((fromRole ?? toRole)?.id ?? '');

const statusText = (mode: RoleOperation): string => ({
  add: 'This role is now assigned to your account.',
  remove: 'This role has been removed from your account.',
  promote: 'Your new staff position is now active.',
  demote: 'Your staff position has been updated.'
})[mode] ?? 'Your account roles have been updated.';

export function ticketPanelUrl(guildId: string, panelId?: string | null): string | null {
  const resolvedPanelId = panelId ?? (
    isConfiguredGuildId(guildId)
      ? getGuildConfig(guildId).tickets?.panelChannelId
      : config.tickets?.panelChannelId
  );
  if (!/^\d{17,20}$/.test(String(guildId ?? ''))) return null;
  if (!/^\d{17,20}$/.test(String(resolvedPanelId ?? ''))) return null;
  return 'https://discord.com/channels/' + guildId + '/' + resolvedPanelId;
}

export function buildRoleNotification({ member, fromRole, toRole, removedRoles = [], addedRoles = [], family = null, regularMember = false, mode, guild, moderator, reason, referenceId, timestamp = Date.now() }: RoleNotificationInput): { flags: MessageFlags.IsComponentsV2; components: ContainerBuilder[]; allowedMentions: { parse: [] } } {
  const transition = mode === 'promote' || mode === 'demote';
  const guildName = safe(guild.name, 120);
  const icon = guild.iconURL?.({ size: 256 });
  const headingText =
    '-# ' + guildName.toUpperCase() + '  /  OFFICIAL NOTICE\n' +
    '## ' + (TITLES[mode] ?? 'Account update') + '\n' +
    statusText(mode);
  const container = new ContainerBuilder().setAccentColor(COLORS_BY_MODE[mode] ?? COLORS.info);
  if (icon) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(headingText))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(icon))
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headingText));
  }

  container.addSeparatorComponents(separator => separator);
  if (transition) {
    const heading = mode === 'demote' && !toRole
      ? (regularMember ? 'Regular Member' : family === 'staff' ? 'Staff Branch Cleared' : family === 'development' ? 'Development Branch Cleared' : 'Role Removed')
      : roleName(toRole);
    const details = mode === 'demote' && !toRole
      ? 'Previous position: ' + roleLabel(fromRole)
      : mode === 'promote' && !fromRole
        ? 'New position assigned. Other independent roles were retained.'
        : (mode === 'promote' ? 'Promoted from ' : 'Previously ') + roleLabel(fromRole);
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '-# POSITION UPDATE\n' +
        '## ' + heading + '\n' +
        details + '\n\n' +
        '-# Role IDs: ' + roleIds(fromRole, toRole)
      )
    );
  } else {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '-# ' + (mode === 'add' ? 'ASSIGNED ROLE' : 'REMOVED ROLE') + '\n' +
        '## ' + roleName(toRole) + '\n' +
        '-# Role ID: ' + monospace(toRole?.id ?? '')
      )
    );
  }
  if (removedRoles.length) {
    container.addSeparatorComponents(separator => separator);
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent(
        '**Roles removed (' + removedRoles.length + ')**\n' +
        removedRoles.map(role => '• ' + roleName(role)).join('\n')
      )
    );
  }
  if (reason?.trim()) {
    container.addSeparatorComponents(separator => separator);
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent('**Reason**\n' + safe(reason, 650))
    );
  }
  container.addSeparatorComponents(separator => separator);
  const moderatorName = moderator.globalName || moderator.username || moderator.tag || moderator.id;
  const date = '<t:' + Math.floor(timestamp / 1000) + ':f>';
  container.addTextDisplayComponents(
    new TextDisplayBuilder().setContent(
      '**Authorized by**  ' + safe(moderatorName, 100) + '\n' +
      '-# ' + date + (referenceId ? '  ·  Ref ' + monospace(safe(referenceId, 64)) : '')
    )
  );
  const url = ticketPanelUrl(guild.id);
  if (url) {
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent('-# Need clarification? Contact the Opus support team.')
    );
    container.addActionRowComponents(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open Support Ticket').setURL(url)
      )
    );
  }
  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] }
  };
}

const countStatus = (records: RoleOperationRecord[], status: string): number => records.filter(record => record.status === status).length;

const remediation = (error: string | null | undefined): string | null => {
  if (error?.includes('Member does not have the source role')) {
    return 'Select the role currently held by the member in ' + monospace('from_role') + '.';
  }
  if (error?.includes('This role is already assigned')) {
    return 'The member already has this role. Choose another role or specify a role to replace.';
  }
  if (error?.includes('staff-role list') || error?.includes('not a staff role')) {
    return 'Choose an existing staff role for ' + monospace('from_role') + '.';
  }
  return null;
};

function recordChangeLine(record: RoleOperationRecord, mode: RoleOperation): string {
  if (mode === 'promote' && !record.fromRole) return 'Assigned ' + roleLabel(record.toRole);
  if (mode === 'demote' && !record.toRole) {
    return roleLabel(record.fromRole) + '  →  ' +
      (record.regularMember ? '**Regular Member**' : '**' + (record.family === 'staff' ? 'Staff Branch Cleared' : record.family === 'development' ? 'Development Branch Cleared' : 'Role Removed') + '**');
  }
  if (mode === 'promote' || mode === 'demote') {
    return roleLabel(record.fromRole) + '  →  ' + roleLabel(record.toRole);
  }
  return (mode === 'add' ? 'Assigned ' : 'Removed ') + roleLabel(record.toRole);
}

function recordEntryBlock(record: RoleOperationRecord, position: number, mode: RoleOperation, audit: boolean = false): string {
  const index = String(position).padStart(2, '0');
  const mark = record.status === 'success' ? '✓' : '✕';
  const displayName = safe(record.name || record.id, 100);
  const header = `**${index}  ${mark}  ${displayName}**  ·  <@${record.id}>`;
  if (record.status !== 'success') {
    const explanation = safe(record.error || 'The requested change could not be applied.', 250);
    const nextStep = remediation(record.error);
    return [
      header,
      quoteLine('Status', 'No role changes applied'),
      quoteLine('Error', explanation),
      nextStep ? quoteLine('Next step', nextStep) : null,
      audit ? quoteLine('Member ID', monospace(record.id)) : null,
    ].filter(Boolean).join('\n');
  }
  const removed = record.removedRoles ?? [];
  return [
    header,
    quoteLine('Change', recordChangeLine(record, mode)),
    removed.length ? quoteLine(`Roles removed (${removed.length})`, removed.map(roleName).join(', ')) : null,
    quoteLine('Notify', record.dmDelivered ? 'Delivered via DM' : 'DM unavailable'),
    audit ? quoteLine('Member ID', monospace(record.id)) : null,
  ].filter(Boolean).join('\n');
}

function summarizeRoleOperation({ mode, records, page = 0, audit = false }: Pick<RoleOperationResultInput, 'mode' | 'records' | 'page' | 'audit'>) {
  const success = countStatus(records, 'success');
  const failed = records.length - success;
  const dmFailed = records.filter(record => record.status === 'success' && !record.dmDelivered).length;
  const dmDelivered = success - dmFailed;
  const pages = Math.max(1, Math.ceil(records.length / ROLE_RESULTS_PER_PAGE));
  const current = Math.max(0, Math.min(page ?? 0, pages - 1));
  const result = failed === 0 ? 'Completed' : success === 0 ? 'Failed' : 'Partial Success';
  const title = RESULT_LABELS[mode] ?? 'Role Update';
  const color = failed === 0 && dmFailed === 0 ? COLORS_BY_MODE[mode] ?? COLORS.success :
    success === 0 ? COLORS.error : COLORS.mute;
  const visible = records.slice(current * ROLE_RESULTS_PER_PAGE, (current + 1) * ROLE_RESULTS_PER_PAGE);
  const dmSummary = dmDelivered + ' DM delivered' + (dmFailed ? ' · ' + dmFailed + ' unavailable' : '');
  const summaryLines = [`**${success} / ${records.length}** changes applied  ·  ${dmSummary}`];
  if (failed) summaryLines.push(`-# **${failed}** failed or skipped — no changes made to those members.`);
  else if (dmFailed) summaryLines.push(`-# Role updates succeeded; **${dmFailed}** DM notification(s) could not be delivered.`);
  return { success, failed, dmFailed, dmDelivered, pages, current, result, title, color, visible, summary: summaryLines.join('\n') };
}

export function buildRoleOperationResult({ mode, guild, moderator, reason, records, page = 0, referenceId, timestamp = Date.now(), audit = false }: RoleOperationResultInput): V2Payload {
  const { pages, current, result, title, color, visible, summary } = summarizeRoleOperation({ mode, records, page, audit });
  const icon = guild.iconURL?.({ size: 128 }) ?? null;
  const blocks: string[] = [];
  if (reason?.trim()) {
    blocks.push(quoteLine('Reason', safe(reason, 350)));
  }
  for (const [index, record] of visible.entries()) {
    const position = current * ROLE_RESULTS_PER_PAGE + index + 1;
    blocks.push(recordEntryBlock(record, position, mode, audit));
  }
  const footer = [
    `Requested by <@${moderator.id}>`,
    `<t:${Math.floor(timestamp / 1000)}:f>`,
    `Page ${current + 1}/${pages}`,
    referenceId ? `Ref ${monospace(safe(referenceId, 64))}` : null,
    audit ? 'Audit' : null,
  ].filter(Boolean).join('  ·  ');

  return buildV2Payload({
    color,
    eyebrow: 'OPUS CLIENT  ·  TEAM OPERATIONS',
    title: `${title}  ·  ${result}`,
    subtitle: summary,
    thumbnailUrl: icon,
    blocks,
    divideBlocks: false,
    footer,
  });
}

export function buildRoleOperationAuditEmbed({ mode, guild, moderator, reason, records, page = 0, referenceId, timestamp = Date.now(), audit = true }: RoleOperationResultInput): EmbedBuilder {
  const { pages, current, result, title, color, visible, summary } = summarizeRoleOperation({ mode, records, page, audit });
  const icon = guild.iconURL?.({ size: 128 });
  const embed = baseEmbed(color)
    .setAuthor({ name: 'OPUS CLIENT  /  TEAM OPERATIONS', ...(icon ? { iconURL: icon } : {}) })
    .setTitle(title + '  ·  ' + result)
    .setDescription(
      summary +
      '\n-# Requested by <@' + moderator.id + '>' +
      (reason?.trim() ? '\n' + quoteLine('Reason', safe(reason, 350)) : '')
    )
    .setTimestamp(timestamp);

  for (const [index, record] of visible.entries()) {
    const position = current * ROLE_RESULTS_PER_PAGE + index + 1;
    embed.addFields({
      name: String(position).padStart(2, '0') + '  ' + (record.status === 'success' ? '✓' : '✕') + '  ' + safe(record.name || record.id, 135),
      value: recordEntryBlock(record, position, mode, audit).split('\n').slice(1).join('\n'),
      inline: false
    });
  }
  embed.setFooter({
    text: 'Opus System  ·  ' + (current + 1) + '/' + pages +
      (referenceId ? '  ·  Ref ' + referenceId : '') +
      (audit ? '  ·  Audit' : '')
  });
  return embed;
}
