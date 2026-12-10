import { escapeMarkdown } from 'discord.js';
import { getRoleBranches } from './roleBranchPolicy.js';
import { buildV2Payload, quoteLine, ts } from '../utils/embeds.js';
import type { V2Payload } from '../utils/embeds.js';
import type { Guild, GuildMember, Role } from 'discord.js';
import type { RoleBranches } from './roleBranchPolicy.js';
import type { getTeamRoleHistory } from './teamRoleHistory.js';
import type { getInviteStats } from './inviteHistory.js';

export const INFO_HISTORY_PAGE_SIZE = 5;

type HistoryRow = ReturnType<typeof getTeamRoleHistory>['rows'][number];
type MemberProfileOptions = {
  guild: Guild;
  member: GuildMember;
  history?: ReturnType<typeof getTeamRoleHistory>;
  invites?: ReturnType<typeof getInviteStats> | null;
  showReasons?: boolean;
  page?: number;
  pageSize?: number;
};

const safe = (value: unknown, limit: number = 160): string => escapeMarkdown(String(value ?? 'Unknown').slice(0, limit));
const asTime = (milliseconds: number | null | undefined): string =>
  typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds > 0
    ? '<t:' + Math.floor(milliseconds / 1000) + ':F>  ·  <t:' + Math.floor(milliseconds / 1000) + ':R>'
    : 'Not available';

const roleLabel = (role: Role | null | undefined): string => role ? '<@&' + role.id + '>' : 'None';

export function extractMemberPositions(member: GuildMember, policy: RoleBranches = getRoleBranches(member.guild?.id)) {
  const roles = member.roles.cache;
  const staffId = policy.staff.find(id => roles.has(id)) ?? null;
  const devId = policy.development.find(id => roles.has(id)) ?? null;
  return {
    staff: staffId ? roles.get(staffId) : null,
    development: devId ? roles.get(devId) : null,
    specialties: policy.specialties.filter(id => roles.has(id)).map(id => roles.get(id))
  };
}

function historyEntryBlock(row: HistoryRow, showReason: boolean): string {
  const stamp = asTime(row.created_at).split('  ·  ')[0];
  const label = row.mode === 'promote' ? 'Promotion' : 'Demotion';
  const rank = row.from_role_name && row.to_role_name
    ? safe(row.from_role_name) + ' → ' + safe(row.to_role_name)
    : row.to_role_name
      ? 'Assigned ' + safe(row.to_role_name)
      : 'Cleared ' + safe(row.branch === 'development' ? 'Development' : row.branch === 'staff' ? 'Staff' : 'role');
  return [
    `● **${label}**  ·  ${stamp}`,
    quoteLine('Change', `**${rank}**`),
    row.removedRoles?.length
      ? quoteLine('Removed', row.removedRoles.map((role: { name: string }) => safe(role.name, 60)).join(', ').slice(0, 260))
      : null,
    showReason && row.reason ? quoteLine('Reason', safe(row.reason, 220)) : null,
    quoteLine('By', `<@${row.moderator_id}>`),
  ].filter(Boolean).join('\n');
}

export function buildMemberProfile({
  guild,
  member,
  history = { rows: [], total: 0 },
  invites = null,
  showReasons = false,
  page = 0,
  pageSize = INFO_HISTORY_PAGE_SIZE,
}: MemberProfileOptions): V2Payload {
  const policy = getRoleBranches(member.guild?.id);
  const position = extractMemberPositions(member, policy);
  const avatar = member.displayAvatarURL?.({ size: 256 }) ??
    member.user.displayAvatarURL?.({ size: 256 }) ?? null;
  const joined = asTime(member.joinedTimestamp);
  const created = asTime(member.user.createdTimestamp);

  const overviewLines = [
    '**Account & Positions**',
    quoteLine('Joined', joined),
    quoteLine('Created', created),
    quoteLine('Staff', roleLabel(position.staff)),
    quoteLine('Development', roleLabel(position.development)),
    quoteLine('Specialty', position.specialties.length ? position.specialties.map(roleLabel).join(' · ') : 'None'),
  ];

  const fullRoles = [...member.roles.cache.values()]
    .filter(role => role.id !== guild.id)
    .sort((a, b) => b.position - a.position);
  const shown = fullRoles.slice(0, 12);
  const rolesBlock = [
    `**Server Roles (${fullRoles.length})**`,
    shown.length
      ? '> ' + shown.map(roleLabel).join(' · ') +
        (fullRoles.length > shown.length ? `\n> -# +${fullRoles.length - shown.length} more roles` : '')
      : '> No additional server roles',
  ].join('\n');

  const blocks: string[] = [overviewLines.join('\n'), rolesBlock];

  if (invites) {
    blocks.push([
      '**Invited Members**',
      quoteLine('Total', `**${invites.total}** tracked  ·  **${invites.present}** in server  ·  **${invites.left}** left`),
      quoteLine('Tracking', invites.since ? `Since <t:${Math.floor(invites.since / 1000)}:d>` : 'Not yet initialized'),
    ].join('\n'));
  }

  const totalHistory = Number(history.total ?? history.rows.length);
  const totalPages = Math.max(1, Math.ceil(totalHistory / Math.max(1, pageSize)));
  const currentPage = Math.max(0, Math.min(page, totalPages - 1));

  if (totalHistory) {
    const pageTag = totalPages > 1 ? `  ·  Page ${currentPage + 1}/${totalPages}` : '';
    const header = `**Role History**  ·  \`${totalHistory}\` recorded${pageTag}`;
    const entries = history.rows.map(entry => historyEntryBlock(entry, showReasons));
    blocks.push([header, ...entries].join('\n\n'));
  } else {
    blocks.push([
      '**Role History**',
      '> No recorded promotions or demotions. Historical changes from before tracking was enabled are not included.',
    ].join('\n'));
  }

  const highlighted = position.staff ?? position.development ??
    fullRoles.find(role => role.color) ?? null;
  const displayName = safe(member.displayName || member.user.globalName || member.user.username, 120);
  const accountType = member.user.bot ? 'Bot account' : 'Server member';

  return buildV2Payload({
    color: highlighted?.color || 0x7383BD,
    eyebrow: 'OPUS CLIENT  ·  MEMBER PROFILE',
    title: displayName,
    subtitle: `<@${member.user.id}>  ·  \`${safe(member.user.username, 90)}\`  ·  ${accountType}\n-# ID: \`${member.user.id}\``,
    thumbnailUrl: avatar,
    blocks,
    divideBlocks: false,
    footer: `Opus System  ·  Member Directory  ·  ${ts(Date.now(), 'f')}`,
  });
}
