// Prefix command dispatcher. Usage: =mute <target> [duration] [reason]
// Every slash command has a prefix equivalent here.
import { PermissionsBitField } from 'discord.js';
import type { Guild, GuildMember, User, Client, Message, Role, Collection } from 'discord.js';

type GuildMessage = Message<true>;
type ResolvedMember = GuildMember | User;
type ResolvedTicketTarget = GuildMember | User | Role;


import { config, getGuildConfig } from '../config.js';
import { COLORS, HISTORY_PAGE_SIZE, MAX_BAN_MS, MAX_MUTE_MS, MAX_TIMEOUT_MS, WARNINGS_PAGE_SIZE } from '../constants.js';
import {
  countActiveByType,
  createCase,
  getActiveCases,
  getCaseByNumber,
  hideCase,
  listCases,
  revokeCase,
  setActiveCasesStatus,
  setCaseStatus,
} from '../db.js';
import { applyWarnEscalation } from '../services/escalation.js';
import {
  INSTALL_DELAYING_STATUSES,
  buildSetupSummaryPayload,
  runInstall,
  runUninstall,
} from '../services/install.js';
import { logCase, sendModLog, updateCaseLogMessage } from '../services/log.js';
import { applyMute, applyMuteOverwritesAll, applyTimeout, ensureMuteRole, isMemberTimedOut, removeMute, removeTimeout } from '../services/mutes.js';
import { sendPunishmentDm } from '../services/notify.js';
import { cancelCaseTimer, scheduleCase } from '../services/scheduler.js';
import {
  addSelfRoleEntry,
  isSelfRolesEnabled,
  refreshSelfRolesPanelMessage,
  removeSelfRoleEntry,
} from '../services/selfroles.js';
import { restartProcess } from '../services/restart.js';
import { purgeMessages, describePurge, buildPurgeLogEmbed, isPurgeBlockedChannel } from '../services/purge.js';
import {
  addTicketStaffRole,
  addToTicket,
  canManageTicket,
  closeTicket,
  getTicketForChannel,
  removeFromTicket,
  removeTicketStaffRole,
  renameTicket,
  isTicketStaff,
  ticketStaffRoleIds,
} from '../services/tickets.js';
import { formatDuration, parseDuration } from '../utils/duration.js';
import {
  baseEmbed,
  buildActionEmbed,
  buildActionPayload,
  buildCasePayload,
  buildPunishmentsPayload,
  buildV2Payload,
  errorPayload,
  infoPayload,
  quoteLine,
  successPayload,
  truncate,
  ts,
} from '../utils/embeds.js';
import type { V2Payload } from '../utils/embeds.js';
import { paginateMessage } from '../utils/paginate.js';
import {
  canModerateMemberMessage,
  canSelfView,
  ensureModeratorMessage,
  isAdministrator,
  resolveRole,
  roleAssignabilityError,
  selfViewDeniedText,
} from '../utils/permissions.js';

const ALIASES = {
  mute: 'mute',
  unmute: 'unmute',
  timeout: 'timeout',
  kick: 'kick',
  ban: 'ban',
  unban: 'unban',
  warn: 'warn',
  unwarn: 'unwarn',
  history: 'history',
  puns: 'history',
  h: 'history',
  punishments: 'history',
  case: 'case',
  warnings: 'warnings',
  setup: 'setup',
  install: 'install',
  uninstall: 'uninstall',
  rename: 'rename',
  close: 'close',
  add: 'add',
  remove: 'remove',
  addrole: 'addrole',
  removerole: 'removerole',
  purge: 'purge',
  addselfrole: 'addselfrole',
  removeselfrole: 'removeselfrole',
  ticketroleadd: 'ticketroleadd',
  ticketroleremove: 'ticketroleremove',
  restart: 'restart',
  help: 'help',
};

const DURATION_TOKEN = /^(?:\d+[smhdw])+$|^perm(?:anent|anently)?$/i;
const HISTORY_TYPES = ['all', 'warn', 'mute', 'timeout', 'kick', 'ban', 'unmute', 'unban', 'note'];

const looksLikeDuration = (token: string): boolean => DURATION_TOKEN.test(token);

// Resolves a target from a mention, a raw user ID, or an exact username / global name /
// display name. Partial matches are rejected on purpose: a moderation action must never
// guess (e.g. `=ban the ai` must not fall back to the first member starting with "the").
async function resolveTarget(guild: Guild, input: string): Promise<ResolvedMember | null> {
  const clean = String(input ?? '').trim();
  if (!clean) return null;
  const mention = clean.match(/^<@!?(\d{17,20})>$/);
  const id = mention ? mention[1] : /^\d{17,20}$/.test(clean) ? clean : null;

  if (id) {
    const member = await guild.members.fetch(id).catch(() => null);
    if (member) return member;
    return (await guild.client.users.fetch(id).catch(() => null)) ?? null;
  }

  const results = await guild.members.fetch({ query: clean, limit: 100 }).catch(() => null);
  if (!results?.size) return null;
  return uniqueExactMatch(results, clean);
}

// Only exact name matches count; two members sharing the name stay unresolved (ambiguous).
function uniqueExactMatch(members: Collection<string, GuildMember>, input: string): GuildMember | null {
  const lower = input.toLowerCase();
  const matches = members.filter((m) =>
    [m.user.username, m.user.globalName, m.displayName].filter(Boolean).some((name) => name?.toLowerCase() === lower),
  );
  return matches.size === 1 ? matches.first() ?? null : null;
}

// Resolves `<target> [rest...]` with support for names containing spaces: the longest
// prefix of args that matches a member name wins (`=ban the ai` -> member "the ai"),
// and the remaining tokens become the duration/reason.
async function resolveTargetArgs(guild: Guild, args: string[]): Promise<{ target: ResolvedMember; rest: string[] } | null> {
  const first = args[0];
  if (!first) return null;

  if (/^<@!?\d{17,20}>$/.test(first) || /^\d{17,20}$/.test(first)) {
    const target = await resolveTarget(guild, first);
    return target ? { target, rest: args.slice(1) } : null;
  }

  const results = await guild.members.fetch({ query: first, limit: 100 }).catch(() => null);
  if (!results?.size) return null;

  for (let length = Math.min(args.length, 4); length >= 1; length--) {
    const target = uniqueExactMatch(results, args.slice(0, length).join(' '));
    if (target) return { target, rest: args.slice(length) };
  }
  return null;
}

// args here are the tokens AFTER the target: [duration] [reason...].
function parseDurationArgs(args: string[]): { durationInput: string | null; reason: string | null } {
  if (args[0] && looksLikeDuration(args[0])) {
    return { durationInput: args[0], reason: args.slice(1).join(' ').trim() || null };
  }
  return { durationInput: null, reason: args.join(' ').trim() || null };
}

const isMember = (target: ResolvedMember | null): target is GuildMember => typeof (target as GuildMember | null)?.roles !== 'undefined';
const toUser = (target: ResolvedMember): User => (isMember(target) ? target.user : target);
const replyV2 = (message: GuildMessage, payload: V2Payload) =>
  message.reply(payload as Parameters<typeof message.reply>[0]);
const replyErr = (message: GuildMessage, text: string, title?: string) =>
  replyV2(message, errorPayload(text, title));
const replyOk = (message: GuildMessage, text: string, title?: string) =>
  replyV2(message, successPayload(text, title));
const replyInfo = (message: GuildMessage, title: string, text: string) =>
  replyV2(message, infoPayload(title, text));

// ---------- Commands ----------

async function muteCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageRoles, 'Manage Roles')) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
    return replyErr(message, 'The bot is missing the **Manage Roles** permission.');
  }

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;
  if (!isMember(target)) return replyErr(message, 'That user is not in this server.');
  if (!canModerateMemberMessage(message, target)) return;

  const { durationInput, reason } = parseDurationArgs(resolved.rest);
  let durationMs;
  try {
    durationMs = parseDuration(durationInput);
  } catch (err) {
    return replyErr(message, (err instanceof Error ? err.message : String(err)));
  }
  if (durationMs && durationMs > MAX_MUTE_MS) {
    return replyErr(message, `Maximum mute duration is ${formatDuration(MAX_MUTE_MS)}.`);
  }

  const active = getActiveCases(message.guild.id, target.id, 'mute');
  if (active.length) {
    return replyErr(message, `<@${target.id}> is already muted (Case #${active[0].case_number}). Use \`${config.prefix}unmute\` first.`);
  }

  try {
    await applyMute(message.guild, target, {
      moderatorId: message.author.id,
      reason,
      durationMs,
      clientId: client.user?.id ?? '',
    });
    await replyV2(
      message,
      buildActionPayload({
        action: 'mute',
        target: target.user,
        durationMs,
        reason,
        guildName: message.guild.name,
      }),
    );
  } catch (err) {
    console.error('[prefix:mute]', err);
    await replyErr(message, `Could not mute: ${(err instanceof Error ? err.message : String(err))}`);
  }
}

async function unmuteCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageRoles, 'Manage Roles')) return;

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;

  const reason = resolved.rest.join(' ').trim();
  if (!reason) return replyErr(message, `Usage: \`${config.prefix}unmute <user> <reason>\``);
  try {
    const result = await removeMute(message.guild, {
      userId: target.id,
      member: isMember(target) ? target : null,
      moderatorId: message.author.id,
      reason,
      clientId: client.user?.id ?? '',
    });
    if (!result) return replyErr(message, `<@${target.id}> is not muted.`);
    const extraLines = result.revokedCases.length
      ? [quoteLine('Updated Record', result.revokedCases.map((c) => `#${c.case_number} → \`Revoked\``).join(', '))]
      : [quoteLine('Updated Record', 'Muted role removed (no active mute case found)')];
    await replyV2(
      message,
      buildActionPayload({
        action: 'unmute',
        target: toUser(target),
        reason,
        guildName: message.guild.name,
        extraLines,
      }),
    );
  } catch (err) {
    console.error('[prefix:unmute]', err);
    await replyErr(message, `Could not unmute: ${(err instanceof Error ? err.message : String(err))}`);
  }
}

async function timeoutCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ModerateMembers, 'Moderate Members')) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.ModerateMembers)) {
    return replyErr(message, 'The bot is missing the **Moderate Members** permission.');
  }

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;
  if (isMember(target) && !canModerateMemberMessage(message, target)) return;

  const [rawDuration, ...rest] = resolved.rest;
  if (!rawDuration) return replyErr(message, `Usage: \`${config.prefix}timeout <user> <duration|off> [reason]\``);
  const reason = rest.join(' ').trim() || null;

  if (/^(off|clear|remove|untimeout|none|0)$/i.test(rawDuration)) {
    try {
      const result = await removeTimeout(message.guild, {
        userId: target.id,
        member: isMember(target) ? target : null,
        moderatorId: message.author.id,
        reason,
        clientId: client.user?.id ?? '',
      });
      if (!result) return replyErr(message, `<@${target.id}> is not currently timed out.`);
      const extraLines = result.revokedCases.length
        ? [quoteLine('Updated Record', result.revokedCases.map((c) => `#${c.case_number} → \`Revoked\``).join(', '))]
        : [quoteLine('Updated Record', 'Native timeout removed (no active timeout case found)')];
      await replyV2(
        message,
        buildActionPayload({
          action: 'untimeout',
          target: toUser(target),
          reason: reason || 'Timeout removed by staff',
          guildName: message.guild.name,
          extraLines,
        }),
      );
    } catch (err) {
      console.error('[prefix:timeout:remove]', err);
      await replyErr(message, `Could not remove timeout: ${(err instanceof Error ? err.message : String(err))}`);
    }
    return;
  }

  if (!isMember(target)) return replyErr(message, 'That user is not in this server.');
  if (target.permissions?.has?.(PermissionsBitField.Flags.Administrator)) {
    return replyErr(message, 'Cannot timeout an administrator.');
  }

  let durationMs: number | null;
  try {
    durationMs = parseDuration(rawDuration);
  } catch (err) {
    return replyErr(message, err instanceof Error ? err.message : String(err));
  }
  if (!durationMs) {
    return replyErr(message, 'Discord timeouts cannot be permanent (max 28 days). Use mute for longer restrictions.');
  }
  if (durationMs > MAX_TIMEOUT_MS) {
    return replyErr(message, 'Maximum Discord timeout duration is 28 days. Use mute for longer restrictions.');
  }

  const now = Date.now();
  const active = getActiveCases(message.guild.id, target.id, 'timeout').filter((c) => {
    if (!c.expires_at || c.expires_at > now) return true;
    setCaseStatus(c.id, 'expired');
    return false;
  });
  if (active.length || isMemberTimedOut(target)) {
    const ref = active[0] ? ` (Case #${active[0].case_number})` : '';
    return replyErr(message, `<@${target.id}> is already timed out${ref}. Use \`${config.prefix}timeout <user> off\` first.`);
  }

  try {
    await applyTimeout(message.guild, target, {
      moderatorId: message.author.id,
      reason,
      durationMs,
      clientId: client.user?.id ?? '',
    });
    await replyV2(
      message,
      buildActionPayload({
        action: 'timeout',
        target: target.user,
        durationMs,
        reason,
        guildName: message.guild.name,
      }),
    );
  } catch (err) {
    console.error('[prefix:timeout]', err);
    await replyErr(message, `Could not timeout: ${(err instanceof Error ? err.message : String(err))}`);
  }
}

async function kickCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.KickMembers, 'Kick Members', { modRoleAllowed: false })) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.KickMembers)) {
    return replyErr(message, 'The bot is missing the **Kick Members** permission.');
  }

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;
  if (!isMember(target)) return replyErr(message, 'That user is not in this server.');
  if (!canModerateMemberMessage(message, target)) return;

  const reason = resolved.rest.join(' ').trim() || null;
  const caseRow = createCase({
    guildId: message.guild.id,
    userId: target.id,
    moderatorId: message.author.id,
    type: 'kick',
    reason,
  });
  await sendPunishmentDm(target, { guild: message.guild, caseRow, clientId: client.user?.id ?? '' });
  try {
    await target.kick(`Case #${caseRow.case_number} by ${message.author.tag}${reason ? `: ${reason}` : ''}`.slice(0, 512));
  } catch (err) {
    hideCase(caseRow.id);
    return replyErr(message, `Could not kick: ${(err instanceof Error ? err.message : String(err))}`);
  }
  await logCase(message.guild, caseRow, { clientId: client.user?.id ?? '' });
  await replyV2(
    message,
    buildActionPayload({
      action: 'kick',
      target: target.user,
      reason,
      guildName: message.guild.name,
    }),
  );
}

async function banCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.BanMembers, 'Ban Members', { modRoleAllowed: false })) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.BanMembers)) {
    return replyErr(message, 'The bot is missing the **Ban Members** permission.');
  }

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;
  if (target.id === (client.user?.id ?? '')) return replyErr(message, 'I cannot ban myself.');
  if (isMember(target) && !canModerateMemberMessage(message, target)) return;

  const existing = await message.guild.bans.fetch(target.id).catch(() => null);
  if (existing) return replyErr(message, `<@${target.id}> is already banned.`);

  const { durationInput, reason } = parseDurationArgs(resolved.rest);
  let durationMs;
  try {
    durationMs = parseDuration(durationInput);
  } catch (err) {
    return replyErr(message, (err instanceof Error ? err.message : String(err)));
  }
  if (durationMs && durationMs > MAX_BAN_MS) {
    return replyErr(message, `Maximum ban duration is ${formatDuration(MAX_BAN_MS)}.`);
  }

  const caseRow = createCase({
    guildId: message.guild.id,
    userId: target.id,
    moderatorId: message.author.id,
    type: 'ban',
    reason,
    durationMs,
  });
  // DM before the ban: after it the bot may no longer share a guild with the user.
  await sendPunishmentDm(target, { guild: message.guild, caseRow, clientId: client.user?.id ?? '' });
  try {
    await message.guild.bans.create(target.id, {
      deleteMessageSeconds: 0,
      reason: `Case #${caseRow.case_number} by ${message.author.tag}${reason ? `: ${reason}` : ''}`.slice(0, 512),
    });
  } catch (err) {
    hideCase(caseRow.id);
    return replyErr(message, `Could not ban: ${(err instanceof Error ? err.message : String(err))}`);
  }
  if (durationMs) scheduleCase(caseRow.id);
  await logCase(message.guild, caseRow, { clientId: client.user?.id ?? '' });
  await replyV2(
    message,
    buildActionPayload({
      action: 'ban',
      target: toUser(target),
      durationMs,
      reason,
      guildName: message.guild.name,
    }),
  );
}

async function unbanCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.BanMembers, 'Ban Members')) return;

  const userId = (args[0] ?? '').trim();
  const reason = args.slice(1).join(' ').trim();
  if (!/^\d{17,20}$/.test(userId) || !reason) {
    return replyErr(message, `Usage: \`${config.prefix}unban <user id> <reason>\``);
  }
  const existing = await message.guild.bans.fetch(userId).catch(() => null);
  if (!existing) return replyErr(message, `<@${userId}> is not banned.`);

  try {
    await message.guild.bans.remove(
      userId,
      `Unban by ${message.author.tag}: ${reason}`.slice(0, 512),
    );
  } catch (err) {
    return replyErr(message, `Could not unban: ${(err instanceof Error ? err.message : String(err))}`);
  }

  const activeBans = getActiveCases(message.guild.id, userId, 'ban');
  const revokedCases = [];
  for (const c of activeBans) {
    cancelCaseTimer(c.id);
    const updated = revokeCase(c.id, { moderatorId: message.author.id, reason });
    if (updated) {
      revokedCases.push(updated);
      await updateCaseLogMessage(message.guild, updated, { clientId: client.user?.id ?? '' });
    }
  }
  if (!revokedCases.length) {
    await sendModLog(
      message.guild,
      baseEmbed(COLORS.unban)
        .setTitle('User Unbanned (Out-of-Band Ban)')
        .setDescription(`<@${userId}> (\`${userId}\`) was unbanned by <@${message.author.id}>.\n**Reason:** ${reason}`)
        .setTimestamp(Date.now()),
    );
  }
  const extraLines = revokedCases.length
    ? [quoteLine('Updated Record', revokedCases.map((c) => `#${c.case_number} → \`Revoked\``).join(', '))]
    : [quoteLine('Updated Record', 'Guild ban removed (no active DB ban case found)')];
  await replyV2(
    message,
    buildActionPayload({ action: 'unban', target: existing.user, reason, guildName: message.guild.name, extraLines }),
  );
}

async function unwarnCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;
  const reason = resolved.rest.join(' ').trim();
  if (!reason) return replyErr(message, `Usage: \`${config.prefix}unwarn <user> <reason>\``);

  const activeWarn = getActiveCases(message.guild.id, target.id, 'warn')[0];
  if (!activeWarn) return replyErr(message, `<@${target.id}> has no active warnings.`);

  const updated = revokeCase(activeWarn.id, { moderatorId: message.author.id, reason });
  if (!updated) return replyErr(message, 'Could not revoke warning record.');
  await updateCaseLogMessage(message.guild, updated, { clientId: client.user?.id ?? '' });

  await replyV2(
    message,
    buildActionPayload({
      action: 'unwarn',
      target: toUser(target),
      reason,
      guildName: message.guild.name,
      extraLines: [
        quoteLine('Updated Record', `Case #${updated.case_number} → \`Revoked\``),
        quoteLine('Active warnings', countActiveByType(message.guild.id, target.id, 'warn')),
      ],
    }),
  );
}

async function warnCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;

  const reason = resolved.rest.join(' ').trim() || null;
  const caseRow = createCase({
    guildId: message.guild.id,
    userId: target.id,
    moderatorId: message.author.id,
    type: 'warn',
    reason,
  });
  await logCase(message.guild, caseRow, { clientId: client.user?.id ?? '' });
  await sendPunishmentDm(target, { guild: message.guild, caseRow, clientId: client.user?.id ?? '' });

  const activeWarns = countActiveByType(message.guild.id, target.id, 'warn');
  const extraLines = [quoteLine('Active warnings', activeWarns)];

  try {
    const escalated = await applyWarnEscalation(message.guild, target.id, client);
    if (escalated) {
      extraLines.push(
        quoteLine('Automatic mute', `Reached ${escalated.threshold} warning(s) — mute applied (Case #${escalated.caseRow.case_number}).`),
      );
    }
  } catch (err) {
    console.error('[prefix:warn] Escalation failed:', err);
  }

  await replyV2(
    message,
    buildActionPayload({
      action: 'warn',
      target: toUser(target),
      reason,
      guildName: message.guild.name,
      extraLines,
    }),
  );
}

async function historyCommand(message: GuildMessage, args: string[], client: Client) {
  const mutedCmdsId = getGuildConfig(message.guild.id).mutedBotCmdsChannelId;
  const inMutedCmds = Boolean(mutedCmdsId && message.channelId === mutedCmdsId);

  // No target: the caller's own history (members holding the Member role may
  // use this; in the muted-commands channel it is always allowed). A target
  // other than the caller still needs a moderator.
  let target;
  let type = 'all';
  if (!args[0]) {
    if (!canSelfView(message.member) && !inMutedCmds) {
      return replyErr(message, selfViewDeniedText(message.guild.id), 'Lookup denied');
    }
    target = message.member;
  } else {
    // Try the full string first (names may end in a case-type word); otherwise treat
    // the trailing token as the optional type: `=history the ai warn`.
    target = await resolveTarget(message.guild, args.join(' '));
    if (!target) {
      const last = (args[args.length - 1] ?? '').toLowerCase();
      if (HISTORY_TYPES.includes(last)) {
        type = last;
        target = await resolveTarget(message.guild, args.slice(0, -1).join(' '));
      }
    }
    if (!target) {
      return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
    }
    if (target.id !== message.author.id) {
      if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;
    } else if (!canSelfView(message.member) && !inMutedCmds) {
      return replyErr(message, selfViewDeniedText(), 'Lookup denied');
    }
  }

  if (!target) return replyErr(message, 'Target is unavailable.');
  const user = toUser(target);
  const { total } = listCases({ guildId: message.guild.id, userId: user.id, type, limit: 1 });
  if (!total) return replyInfo(message, 'Punishments', `No records found for ${user.username}.`);

  const totalPages = Math.ceil(total / HISTORY_PAGE_SIZE);
  const render = (page: number) =>
    buildPunishmentsPayload({
      user,
      cases: listCases({
        guildId: message.guild.id,
        userId: user.id,
        type,
        limit: HISTORY_PAGE_SIZE,
        offset: page * HISTORY_PAGE_SIZE,
      }).rows,
      page,
      totalPages,
      total,
      guildName: message.guild.name,
      clientId: client.user?.id ?? '',
    });

  const sent = await replyV2(message, render(0));
  await paginateMessage(sent, { totalPages, render, authorId: message.author.id });
}

async function caseCommand(message: GuildMessage, args: string[], client: Client) {
  const sub = (args[0] ?? '').toLowerCase();

  // =case delete <number> [reason] (mirrors /case delete)
  if (sub === 'delete') {
    if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;

    const number = Number.parseInt(args[1] ?? '', 10);
    if (!Number.isInteger(number) || number < 1) {
      return replyErr(message, `Usage: \`${config.prefix}case delete <number> [reason]\``);
    }
    const caseRow = getCaseByNumber(message.guild.id, number);
    if (!caseRow || caseRow.hidden) return replyErr(message, 'Case not found.');

    hideCase(caseRow.id);
    const reason = args.slice(2).join(' ').trim() || null;
    const noteCase = createCase({
      guildId: message.guild.id,
      userId: caseRow.user_id,
      moderatorId: message.author.id,
      type: 'note',
      reason: `Deleted Case #${caseRow.case_number} (${caseRow.type})${reason ? `: ${reason}` : ''}`,
    });
    await logCase(message.guild, noteCase, { clientId: client.user?.id ?? '' });
    return replyV2(message, buildCasePayload(noteCase, { clientId: client.user?.id ?? '' }));
  }

  // =case <number> / =case view <number> (mirrors /case view)
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;

  const number = Number.parseInt((sub === 'view' ? args[1] : args[0]) ?? '', 10);
  if (!Number.isInteger(number) || number < 1) {
    return replyErr(message, `Usage: \`${config.prefix}case <number>\``);
  }
  const caseRow = getCaseByNumber(message.guild.id, number);
  if (!caseRow || caseRow.hidden) return replyErr(message, 'Case not found.');
  await replyV2(message, buildCasePayload(caseRow, { clientId: client.user?.id ?? '' }));
}

// =warnings list <user|empty=you> | =warnings clear <user> [reason] (mirrors /warnings)
async function warningsCommand(message: GuildMessage, args: string[], client: Client) {
  const sub = (args[0] ?? '').toLowerCase();
  if (sub !== 'list' && sub !== 'clear') {
    return replyErr(
      message,
      `Usage: \`${config.prefix}warnings list <user|empty for you>\` or \`${config.prefix}warnings clear <user> [reason]\``,
    );
  }

  let target;
  let clearReason = null;
  if (sub === 'clear') {
    if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;
    if (!args[1]) {
      return replyErr(message, `Usage: \`${config.prefix}warnings clear <user> [reason]\``);
    }
  } else if (!args[1]) {
    // No user given: view your own warnings (members included).
    if (!canSelfView(message.member)) {
      return replyErr(message, selfViewDeniedText(), 'Lookup denied');
    }
    target = message.member;
  } else {
    if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;
  }

  if (sub === 'clear' || args[1]) {
    const resolved = await resolveTargetArgs(message.guild, args.slice(1));
    if (!resolved) {
      return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
    }
    target = resolved.target;
    if (sub === 'clear') clearReason = resolved.rest.join(' ').trim() || null;
  }
  if (!target) return replyErr(message, 'Target is unavailable.');
  const user = toUser(target);

  if (sub === 'list') {
    const { total } = listCases({ guildId: message.guild.id, userId: user.id, type: 'warn', limit: 1 });
    if (!total) return replyInfo(message, 'Warnings', `${user.username} has no warnings.`);

    const totalPages = Math.ceil(total / WARNINGS_PAGE_SIZE);
    const render = (page: number) => {
      const { rows } = listCases({
        guildId: message.guild.id,
        userId: user.id,
        type: 'warn',
        limit: WARNINGS_PAGE_SIZE,
        offset: page * WARNINGS_PAGE_SIZE,
      });
      const blocks = rows.map((r) => {
        const status = r.status === 'active' ? 'Active' : r.status === 'revoked' ? 'Revoked' : 'Cleared';
        const reason = truncate(r.reason || 'No reason provided', 150);
        return [
          `● **Warning** (\`#${r.case_number}\`)  ·  ${ts(r.created_at, 'R')}`,
          quoteLine('Status', status),
          quoteLine('Reason', reason),
          quoteLine('Staff', `<@${r.moderator_id}>`),
          ...(r.status === 'revoked'
            ? [
                quoteLine('Revoked by', r.revoked_by ? `<@${r.revoked_by}>` : 'Unknown'),
                quoteLine('Revoke Reason', truncate(r.revoked_reason || 'No reason provided', 150)),
              ]
            : []),
        ].join('\n');
      });
      return buildV2Payload({
        eyebrow: 'OPUS CLIENT  ·  WARNINGS',
        title: `Warnings  ·  ${user.username}`,
        subtitle: `**${total}** record(s)  ·  Page ${page + 1} of ${totalPages}`,
        thumbnailUrl: user.displayAvatarURL?.({ extension: 'png', size: 128 }) ?? null,
        blocks,
        footer: `Page ${page + 1}/${totalPages}  ·  Total: ${total}  ·  ${ts(Date.now(), 'f')}`,
      });
    };

    const sent = await replyV2(message, render(0));
    await paginateMessage(sent, { totalPages, render, authorId: message.author.id });
    return;
  }

  // clear (revoke all active warnings in place with reason)
  const activeWarns = getActiveCases(message.guild.id, user.id, 'warn');
  if (!activeWarns.length) {
    return replyInfo(message, 'Warnings', `${user.username} has no active warnings.`);
  }

  const revokeReason = clearReason || `Warnings revoked by ${message.author.tag}`;
  const revokedList = [];
  for (const w of activeWarns) {
    const updated = revokeCase(w.id, { moderatorId: message.author.id, reason: revokeReason });
    if (updated) {
      revokedList.push(updated);
      await updateCaseLogMessage(message.guild, updated, { clientId: client.user?.id ?? '' });
    }
  }
  await replyV2(
    message,
    buildActionPayload({
      action: 'unwarn',
      target: user,
      reason: revokeReason,
      guildName: message.guild.name,
      extraLines: [quoteLine('Updated Records', revokedList.map((c) => `#${c.case_number} → \`Revoked\``).join(', '))],
    }),
  );
}

// ---------- Ticket commands (rename / close / add / remove) ----------

// Resolves @user (member is preferred, raw user on fallback) or @role from one token.
async function resolveTicketTarget(guild: Guild, input: string): Promise<ResolvedTicketTarget | null> {
  if (!input) return null;
  const userMatch = input.match(/^<@!?(\d{17,20})>$/) ?? (/^\d{17,20}$/.test(input) ? [null, input] : null);
  if (userMatch) {
    const member = await guild.members.fetch(userMatch[1]).catch(() => null);
    if (member) return member;
    return (await guild.client.users.fetch(userMatch[1]).catch(() => null)) ?? null;
  }
  const roleMatch = input.match(/^<@&(\d{17,20})>$/);
  if (roleMatch) return (await guild.roles.fetch(roleMatch[1]).catch(() => null)) ?? null;
  return null;
}

const ticketGuard = (message: GuildMessage, { staffOnly = false }: { staffOnly?: boolean } = {}) => {
  const ticket = getTicketForChannel(message.guild.id, message.channelId);
  if (!ticket) {
    replyErr(message, 'This channel is not an open ticket.');
    return null;
  }
  const allowed = staffOnly ? isTicketStaff(message.member) : canManageTicket(ticket, message.member);
  if (!allowed) {
    const text = staffOnly
      ? 'Only ticket staff can do that in this ticket.'
      : 'Only the ticket owner or staff can do that in this ticket.';
    replyErr(message, text);
    return null;
  }
  return ticket;
};

// =rename <new name> (staff only)
async function renameCommand(message: GuildMessage, args: string[]) {
  const ticket = ticketGuard(message, { staffOnly: true });
  if (!ticket || !message.member) return;

  const name = args.join(' ').trim();
  if (!name) return replyErr(message, 'Usage: `rename <new name>`');

  const result = await renameTicket(message.guild, ticket, name, message.member);
  if (result?.error) return replyErr(message, result.error);
  return replyOk(message, 'Ticket renamed.', 'Ticket');
}

// =close [note]
async function closeTicketCommand(message: GuildMessage, args: string[], client: Client) {
  const ticket = ticketGuard(message);
  if (!ticket || !message.member) return;

  const note = args.join(' ').trim() || null;
  const result = await closeTicket(message.guild, ticket, message.member, note, client);
  if (result?.error) return replyErr(message, result.error);
  return replyOk(message, 'Ticket closed. The channel has been deleted — the transcript went to the ticket log.', 'Ticket');
}

// =add <@user|@role> (staff only)
async function addTicketCommand(message: GuildMessage, args: string[]) {
  const ticket = ticketGuard(message, { staffOnly: true });
  if (!ticket || !message.member) return;

  const target = await resolveTicketTarget(message.guild, args[0]);
  if (!target) return replyErr(message, 'Usage: `add <@user|@role>`');
  if ('bot' in target && target.bot) {
    return replyErr(message, 'Bot accounts cannot be added to tickets.');
  }
  // Never add a role while a user mention was intended, and never add the @everyone-ish roles.
  if ('members' in target && target.id === message.guild.roles.everyone.id) {
    return replyErr(message, 'Use a specific role - @everyone cannot be added.');
  }

  const result = await addToTicket(message.guild, ticket, target, message.member);
  if (result?.error) return replyErr(message, result.error);
  return replyOk(message, 'Access granted.', 'Ticket');
}

// =remove <@user|@role> (staff only)
async function removeTicketCommand(message: GuildMessage, args: string[]) {
  const ticket = ticketGuard(message, { staffOnly: true });
  if (!ticket || !message.member) return;

  const target = await resolveTicketTarget(message.guild, args[0]);
  if (!target) return replyErr(message, 'Usage: `remove <@user|@role>`');
  if (target.id === ticket.owner_id) {
    return replyErr(message, 'The ticket owner cannot be removed from their own ticket.');
  }

  const result = await removeFromTicket(message.guild, ticket, target, message.member);
  if (result?.error) return replyErr(message, result.error);
  return replyOk(message, 'Access revoked.', 'Ticket');
}

// ---------- Role / self-role / ticket-staff / restart commands ----------

// =addrole <@user|user id> <@role|role id> [reason...] (mirrors /addrole)
async function addroleCommand(message: GuildMessage, args: string[]) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageRoles, 'Manage Roles')) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
    return replyErr(message, 'The bot is missing the **Manage Roles** permission.');
  }

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;
  if (!isMember(target)) return replyErr(message, 'That user is not in this server.');
  if (!canModerateMemberMessage(message, target)) return;

  const role = await resolveRole(message.guild, resolved.rest[0]);
  const roleError = roleAssignabilityError(message.guild, role);
  if (roleError) return replyErr(message, roleError);
  if (!role) return replyErr(message, 'Role not found.');

  // Hierarchy for the caller: only administrators may manage roles at or above their own.
  if (!isAdministrator(message.member) && role.position >= (message.member?.roles.highest.position ?? Number.POSITIVE_INFINITY)) {
    return replyErr(message, `The **${role.name}** role is at or above your highest role.`);
  }
  if (target.roles.cache.has(role.id)) {
    return replyErr(message, `<@${target.id}> already has the **${role.name}** role.`);
  }

  const reason = resolved.rest.slice(1).join(' ').trim() || null;
  try {
    await target.roles.add(role, `${reason || 'Role added'} (by ${message.author.tag})`.slice(0, 512));
  } catch (err) {
    console.error('[prefix:addrole]', err);
    return replyErr(message, `Could not add the role: ${(err instanceof Error ? err.message : String(err))}`);
  }

  const logEmbed = buildActionEmbed({
    action: 'addrole',
    target: toUser(target),
    roleId: role.id,
    reason,
    guildName: message.guild.name,
  });
  await sendModLog(message.guild, logEmbed);
  await replyV2(
    message,
    buildActionPayload({
      action: 'addrole',
      target: toUser(target),
      roleId: role.id,
      reason,
      guildName: message.guild.name,
    }),
  );
}

// =removerole <@user|user id> <@role|role id> [reason...] (mirrors /removerole)
async function removeroleCommand(message: GuildMessage, args: string[]) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageRoles, 'Manage Roles')) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
    return replyErr(message, 'The bot is missing the **Manage Roles** permission.');
  }

  const resolved = await resolveTargetArgs(message.guild, args);
  if (!resolved) return replyErr(message, 'No member matched that exactly. Mention them, use their user ID, or type their exact username / display name.');
  const target = resolved.target;
  if (!isMember(target)) return replyErr(message, 'That user is not in this server.');
  if (!canModerateMemberMessage(message, target)) return;

  const role = await resolveRole(message.guild, resolved.rest[0]);
  const roleError = roleAssignabilityError(message.guild, role);
  if (roleError) return replyErr(message, roleError);
  if (!role) return replyErr(message, 'Role not found.');

  // Hierarchy for the caller: only administrators may manage roles at or above their own.
  if (!isAdministrator(message.member) && role.position >= (message.member?.roles.highest.position ?? Number.POSITIVE_INFINITY)) {
    return replyErr(message, `The **${role.name}** role is at or above your highest role.`);
  }
  if (!target.roles.cache.has(role.id)) {
    return replyErr(message, `<@${target.id}> does not have the **${role.name}** role.`);
  }

  const reason = resolved.rest.slice(1).join(' ').trim() || null;
  try {
    await target.roles.remove(role, `${reason || 'Role removed'} (by ${message.author.tag})`.slice(0, 512));
  } catch (err) {
    console.error('[prefix:removerole]', err);
    return replyErr(message, `Could not remove the role: ${(err instanceof Error ? err.message : String(err))}`);
  }

  const logEmbed = buildActionEmbed({
    action: 'removerole',
    target: toUser(target),
    roleId: role.id,
    reason,
    guildName: message.guild.name,
  });
  await sendModLog(message.guild, logEmbed);
  await replyV2(
    message,
    buildActionPayload({
      action: 'removerole',
      target: toUser(target),
      roleId: role.id,
      reason,
      guildName: message.guild.name,
    }),
  );
}

// =addselfrole <@role|role id> [label...] (mirrors /addselfrole)
async function addselfroleCommand(message: GuildMessage, args: string[]) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;

  const role = await resolveRole(message.guild, args[0]);
  const roleError = roleAssignabilityError(message.guild, role);
  if (roleError) return replyErr(message, roleError);
  if (!role) return replyErr(message, 'Role not found.');

  const result = addSelfRoleEntry(role, { label: args.slice(1).join(' ').trim() || undefined });
  if (result?.error) return replyErr(message, result.error);

  // The channel may not exist yet (panel not installed) - refresh is a no-op then.
  const panel = await refreshSelfRolesPanelMessage(message.client, message.guild.id).catch(() => null);
  const selfRolesChannelId = getGuildConfig(message.guild.id).selfRoles.channelId;
  const note = panel
    ? `**Panel:** Refreshed in <#${selfRolesChannelId}> (**${result.entries}** role(s))`
    : isSelfRolesEnabled(message.guild.id)
      ? '**Panel:** Could not refresh automatically — run `install` to post it.'
      : '**Panel:** Not posted yet — run `install` to create the self-role channel and post it.';
  return replyOk(
    message,
    `Added **${role.name}** to the self-role panel (**${result.entries}** total).\n${note}`,
    'Self role added',
  );
}

// =removeselfrole <@role|role id> (mirrors /removeselfrole). Raw ids work too, so
// entries whose role was deleted from the server can still be removed.
async function removeselfroleCommand(message: GuildMessage, args: string[]) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;

  const raw = String(args[0] ?? '').trim();
  const roleId = raw.match(/^<@&(\d{17,20})>$/)?.[1] ?? (/^\d{17,20}$/.test(raw) ? raw : null);
  if (!roleId) {
    return replyErr(message, `Usage: \`${config.prefix}removeselfrole <@role|role id>\``);
  }

  const result = removeSelfRoleEntry(roleId, message.guild);
  if (result?.error) return replyErr(message, result.error);

  // The channel may not exist yet (panel not installed) - refresh is a no-op then.
  const panel = await refreshSelfRolesPanelMessage(message.client, message.guild.id).catch(() => null);
  const selfRolesChannelId = getGuildConfig(message.guild.id).selfRoles.channelId;
  const label = result.name ?? `<@&${roleId}>`;
  const note = panel
    ? `**Panel:** Refreshed in <#${selfRolesChannelId}> (**${result.entries}** role(s) remaining)`
    : isSelfRolesEnabled(message.guild.id)
      ? '**Panel:** Could not refresh automatically — run `install` to post it.'
      : '**Panel:** Not posted yet — run `install` to post it with the configured roles.';
  return replyOk(
    message,
    `Removed **${label}** from the self-role panel (**${result.entries}** remaining).\n${note}`,
    'Self role removed',
  );
}

// =ticketroleadd <@role|role id> - permanently grant a role access to every ticket
// (config.tickets.staffRoleIds; temporary single-ticket access stays =add/=remove).
async function ticketroleaddCommand(message: GuildMessage, args: string[]) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;

  const role = await resolveRole(message.guild, args[0]);
  const roleError = roleAssignabilityError(message.guild, role);
  if (roleError) return replyErr(message, roleError);
  if (!role) return replyErr(message, 'Role not found.');

  const result = await addTicketStaffRole(
    message.guild,
    role,
    `Ticket staff role added by ${message.author.tag}`,
  ).catch((err) => {
    console.error('[prefix:ticketroleadd]', err);
    return { error: `Could not update the ticket staff roles: ${(err instanceof Error ? err.message : String(err))}` };
  });
  if (result?.error) return replyErr(message, result.error);
  if (!('stats' in result) || !result.stats) return replyErr(message, 'Ticket staff update did not return results.');

  const cfg = getGuildConfig(message.guild.id);
  const lines = [
    `<@&${role.id}> can now view and manage every **open and future** ticket.`,
    `**Staff roles:** ${ticketStaffRoleIds(message.guild.id).map((id) => `<@&${id}>`).join(', ') || '(none)'}` +
      (cfg.modRoleId ? ` + <@&${cfg.modRoleId}> (mod)` : ''),
    result.stats.ok
      ? `**Open tickets:** Re-applied to **${result.stats.ok}** ticket(s)${result.stats.failed ? `, **${result.stats.failed}** failed` : ''}`
      : '**Open tickets:** None to update — new tickets receive access on creation.',
    `Remove it again with \`${config.prefix}ticketroleremove\`.`,
  ];

  await sendModLog(
    message.guild,
    baseEmbed(COLORS.audit)
      .setTitle('Ticket Staff Updated')
      .setDescription(`**Added:** <@&${role.id}>\n**By:** <@${message.author.id}>`)
      .setTimestamp(Date.now()),
  );
  return replyOk(message, lines.join('\n'), 'Ticket staff updated');
}

// =ticketroleremove <@role|role id> - remove a permanent ticket-staff role
async function ticketroleremoveCommand(message: GuildMessage, args: string[]) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;

  const role = await resolveRole(message.guild, args[0]);
  const roleError = roleAssignabilityError(message.guild, role);
  if (roleError) return replyErr(message, roleError);
  if (!role) return replyErr(message, 'Role not found.');

  const result = await removeTicketStaffRole(
    message.guild,
    role,
    `Ticket staff role removed by ${message.author.tag}`,
  ).catch((err) => {
    console.error('[prefix:ticketroleremove]', err);
    return { error: `Could not update the ticket staff roles: ${(err instanceof Error ? err.message : String(err))}` };
  });
  if (result?.error) return replyErr(message, result.error);
  if (!('revoked' in result)) return replyErr(message, 'Ticket staff update did not return results.');

  const remaining = ticketStaffRoleIds(message.guild.id);
  const lines = [];
  if (result.revoked) {
    lines.push(`<@&${role.id}> no longer manages tickets.`);
    lines.push(
      result.ok
        ? `**Open tickets:** Revoked on **${result.ok}** ticket(s)${result.failed ? `, ${result.failed} failed` : ''}`
        : '**Open tickets:** None needed an update.',
    );
  } else {
    // The role is still the legacy staff role or the mod role - only the config
    // entry was removed, so its overwrites on open tickets stay untouched.
    lines.push(`<@&${role.id}> was removed from the extensible list, but it still manages tickets via the legacy staff or mod role.`);
  }
  lines.push(
    remaining.length
      ? `**Extensible staff:** ${remaining.map((id) => `<@&${id}>`).join(', ')}`
      : '**Extensible staff:** Empty',
  );

  await sendModLog(
    message.guild,
    baseEmbed(COLORS.audit)
      .setTitle('Ticket Staff Updated')
      .setDescription(`**Removed:** <@&${role.id}>\n**By:** <@${message.author.id}>`)
      .setTimestamp(Date.now()),
  );
  return replyOk(message, lines.join('\n'), 'Ticket staff updated');
}

// =restart - reboot the bot; the new instance auto-runs the full setup.
async function restartCommand(message: GuildMessage) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;
  await replyOk(
    message,
    'Restarting... The bot boots back on its own within a few seconds and automatically re-runs the full setup. No action is needed.',
    'Restart',
  );
  // Give Discord a moment to deliver the reply before the process exits.
  setTimeout(() => {
    restartProcess({ reason: `restart by ${message.author.tag}` });
  }, 1000);
}

// =purge <amount> - remove the newest messages in this channel.
// =purge <@user|user id> <amount> - only that person's messages here.
async function purgeCommand(message: GuildMessage, args: string[]) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageMessages, 'Manage Messages')) return;
  if (!message.guild.members.me?.permissionsIn(message.channel).has(PermissionsBitField.Flags.ManageMessages)) {
    return replyErr(message, 'The bot is missing the **Manage Messages** permission in this channel.');
  }
  if (isPurgeBlockedChannel(message.channelId)) {
    return replyErr(message, 'The do-not-type trap channel keeps its messages as evidence - purge is disabled here.');
  }

  // Plain amount mode (=purge 50) vs user mode (=purge <@user|user id|name> 50). The
  // amount is always the last token so multi-word usernames work; everything before
  // it is the target, and members who left still resolve as plain users.
  const amountInput = String(args[args.length - 1] ?? '');
  let targetUserId = null;
  if (args.length > 1) {
    const target = await resolveTarget(message.guild, args.slice(0, -1).join(' '));
    if (!target) {
      return replyErr(
        message,
        `Usage: \`${config.prefix}purge <amount>\` or \`${config.prefix}purge <@user|user id|exact name> <amount>\``,
      );
    }
    targetUserId = target.id;
  }

  const amount = Number.parseInt(amountInput, 10);
  if (!Number.isInteger(amount) || amount < 1 || amount > 1000) {
    return replyErr(message, `The amount must be between 1 and 1000 - e.g. \`${config.prefix}purge 50\`.`);
  }

  const result = await purgeMessages(message.channel as Parameters<typeof purgeMessages>[0], { amount, targetUserId }).catch((err) => {
    console.error('[prefix:purge]', err);
    return null;
  });
  if (!result) return replyErr(message, 'Could not purge - try again in a moment.');

  await sendModLog(
    message.guild,
    buildPurgeLogEmbed({
      channelId: message.channelId,
      moderatorId: message.author.id,
      targetUserId,
      deleted: result.deleted,
    }),
  );
  return replyOk(message, describePurge(result, { targetUserId }), 'Purge');
}

// =setup (mirrors /setup)
async function setupCommand(message: GuildMessage) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
    return replyErr(message, 'The bot is missing the **Manage Roles** permission.');
  }

  const role = await ensureMuteRole(message.guild, { reason: `Setup by ${message.author.id}` });
  if (!role) return replyErr(message, 'Muted role is unavailable.');
  const { ok, failed } = await applyMuteOverwritesAll(message.guild, role);

  const modLogId = getGuildConfig(message.guild.id).modLogChannelId;
  const lines = [
    'Restrictions synchronized across channels.',
    `**Muted role:** <@&${role.id}>`,
    `**Channels updated:** **${ok}**${failed ? ` (${failed} failed)` : ''}`,
    modLogId
      ? `**Mod log channel:** <#${modLogId}>`
      : '**Mod log channel:** Not set (add `modLogChannelId` to `config.json`)',
    'New channels are automatically restricted. If the Muted role is deleted, the bot recreates it on the next mute.',
  ];
  if (failed) {
    lines.push('Some channels failed — make sure the bot has **Manage Roles** and its role is above the Muted role.');
  }
  await replyOk(message, lines.join('\n'), 'Setup complete');
}

// =install (mirrors /install)
async function installCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;
  if (!message.guild.members.me?.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
    return replyErr(message, 'The bot is missing the **Manage Roles** permission.');
  }

  const results = await runInstall(client, message.guild);
  const pending = results.filter((r) => INSTALL_DELAYING_STATUSES.has(r.status)).length;
  await replyV2(
    message,
    buildSetupSummaryPayload(results, {
      title: 'Install',
      description: pending
        ? 'Setup finished with open items — review the entries below.'
        : 'Setup panels were posted or refreshed in the configured channels.',
      report: true,
    }),
  );
}

// =uninstall (mirrors /uninstall)
async function uninstallCommand(message: GuildMessage, args: string[], client: Client) {
  if (!ensureModeratorMessage(message, PermissionsBitField.Flags.ManageGuild, 'Manage Server')) return;

  const results = await runUninstall(client, message.guild);
  await replyV2(
    message,
    buildSetupSummaryPayload(results, {
      title: 'Uninstall',
      description: `Setup messages were removed. Run \`${config.prefix}install\` to post them again.`,
    }),
  );
}

function helpCommand(message: GuildMessage) {
  const p = config.prefix;
  const blocks = [
    [
      '**Moderation**',
      `> \`${p}mute\` <user> [duration] <reason>  ·  \`${p}unmute\` <user> <reason>  ·  \`${p}timeout\` <user> <duration|off> [reason]`,
      `> \`${p}kick\` <user> [reason]  ·  \`${p}ban\` <user> [duration] [reason]  ·  \`${p}unban\` <id> <reason>`,
      `> \`${p}warn\` <user> [reason]  ·  \`${p}unwarn\` <user> <reason>  ·  \`${p}warnings list|clear\``,
      `> \`${p}puns\` / \`${p}h\` / \`${p}history\` [user] [type]  ·  \`${p}case\` <num> | \`delete\` <num>`,
    ].join('\n'),
    [
      '**Tickets**',
      `> \`${p}rename\` <name>  ·  \`${p}close\` [note]`,
      `> \`${p}add\` <@user|@role>  ·  \`${p}remove\` <@user|@role>`,
    ].join('\n'),
    [
      '**Roles & Panels**',
      `> \`${p}addrole\` / \`${p}removerole\` <user> <role> [reason]`,
      `> \`${p}addselfrole\` / \`${p}removeselfrole\` <role> [label]`,
      `> \`${p}ticketroleadd\` / \`${p}ticketroleremove\` <role>`,
    ].join('\n'),
    [
      '**System**',
      `> \`${p}setup\`  ·  \`${p}install\`  ·  \`${p}uninstall\`  ·  \`${p}purge\` [user] <amount>  ·  \`${p}restart\``,
    ].join('\n'),
  ];
  return replyV2(
    message,
    buildV2Payload({
      eyebrow: 'OPUS CLIENT  ·  PREFIX COMMANDS',
      title: 'Prefix Command Reference',
      subtitle: `Prefix: \`${p}\``,
      blocks,
      footer: 'Opus System  ·  Slash commands remain primary',
    }),
  );
}

const HANDLERS = {
  mute: muteCommand,
  unmute: unmuteCommand,
  timeout: timeoutCommand,
  kick: kickCommand,
  ban: banCommand,
  unban: unbanCommand,
  warn: warnCommand,
  unwarn: unwarnCommand,
  history: historyCommand,
  case: caseCommand,
  warnings: warningsCommand,
  setup: setupCommand,
  install: installCommand,
  uninstall: uninstallCommand,
  rename: renameCommand,
  close: closeTicketCommand,
  add: addTicketCommand,
  remove: removeTicketCommand,
  addrole: addroleCommand,
  removerole: removeroleCommand,
  purge: purgeCommand,
  addselfrole: addselfroleCommand,
  removeselfrole: removeselfroleCommand,
  ticketroleadd: ticketroleaddCommand,
  ticketroleremove: ticketroleremoveCommand,
  restart: restartCommand,
  help: helpCommand,
};

export async function handlePrefixCommand(message: GuildMessage, client: Client): Promise<void> {
  const raw = message.content.slice(config.prefix.length).trim();
  if (!raw) return;

  const [cmdRaw, ...args] = raw.split(/\s+/);
  const command = ALIASES[cmdRaw.toLowerCase() as keyof typeof ALIASES];
  if (!command) return;

  try {
    await (HANDLERS[command as keyof typeof HANDLERS] as (message: GuildMessage, args: string[], client: Client) => Promise<unknown>)(message, args, client);
  } catch (err) {
    console.error(`[prefix:${command}]`, err);
    await replyErr(message, 'Something went wrong while running this command.').catch(() => {});
  }
}
