import { withAuthorizedRoleMutation } from './roleIntegrity.js';
import { getGuildConfig } from '../config.js';
import type { Client } from 'discord.js';
import { COLORS } from '../constants.js';
import { getActiveTempCases, getCaseById, setCaseStatus } from '../db.js';
import { buildAuditEmbed } from '../utils/embeds.js';
import { sendAutoModLog, updateCaseLogMessage } from './log.js';

const MAX_TIMEOUT = 2 ** 31 - 1; // setTimeout limit (~24.8 days)
let client: Client | null = null;
const timers = new Map<number, NodeJS.Timeout>(); // caseId -> Timeout

export function initScheduler(c: Client): void {
  client = c;
  const rows = getActiveTempCases();
  for (const row of rows) arm(row.id);
  if (rows.length) console.log(`[scheduler] Restored ${rows.length} temporary case timer(s).`);
}

export const scheduleCase = (caseId: number): void => arm(caseId);

export function cancelCaseTimer(caseId: number): void {
  const timer = timers.get(caseId);
  if (timer) {
    clearTimeout(timer);
    timers.delete(caseId);
  }
}

function arm(caseId: number): void {
  cancelCaseTimer(caseId);
  const row = getCaseById(caseId);
  if (!row || row.status !== 'active' || !row.expires_at || !['mute', 'timeout', 'ban'].includes(row.type)) return;

  const delay = row.expires_at - Date.now();
  const wait = Math.max(Math.min(delay, MAX_TIMEOUT), 1);
  const timer = setTimeout(() => {
    timers.delete(caseId);
    if (delay > MAX_TIMEOUT) {
      arm(caseId); // re-arm for very long durations
      return;
    }
    handleExpiry(caseId).catch((err) =>
      console.error(`[scheduler] Failed to process expiry of case #${row.case_number}:`, err),
    );
  }, wait);
  timer.unref?.();
  timers.set(caseId, timer);
}

async function handleExpiry(caseId: number): Promise<void> {
  const row = getCaseById(caseId);
  if (!row || row.status !== 'active') return;

  const guild = client?.guilds?.cache?.get(row.guild_id);
  if (!guild) {
    setCaseStatus(caseId, 'expired');
    return;
  }
  let note = '';

  if (row.type === 'mute') {
    const member = await guild.members.fetch(row.user_id).catch(() => null);
    if (member) {
      const muteRoleId = getGuildConfig(guild.id).muteRoleId;
      if (muteRoleId && member.roles.cache.has(muteRoleId)) {
        await withAuthorizedRoleMutation(member, { action: 'remove', roles: muteRoleId, reason: `Mute expired - Case #${row.case_number}` }).catch((err) => {
          note = ` (failed to remove role: ${(err instanceof Error ? err.message : String(err))})`;
        });
      }
    } else {
      note = ' (member left the server)';
    }
    setCaseStatus(caseId, 'expired');
    await updateCaseLogMessage(guild, getCaseById(caseId), { clientId: client?.user?.id ?? null });
    await sendAutoModLog(
      guild,
      buildAuditEmbed({
        title: `Mute Expired - Case #${row.case_number}`,
        description: `Automatically removed the mute for <@${row.user_id}>.${note}`,
        color: COLORS.gray,
      }),
    );
    return;
  }

  if (row.type === 'timeout') {
    setCaseStatus(caseId, 'expired');
    await updateCaseLogMessage(guild, getCaseById(caseId), { clientId: client?.user?.id ?? null });
    await sendAutoModLog(
      guild,
      buildAuditEmbed({
        title: `Timeout Expired - Case #${row.case_number}`,
        description: `Native timeout expired for <@${row.user_id}>.`,
        color: COLORS.gray,
      }),
    );
    return;
  }

  if (row.type === 'ban') {
    try {
      await guild.bans.remove(row.user_id, `Ban expired - Case #${row.case_number}`);
    } catch (err) {
      note = ` (${(err instanceof Error ? err.message : String(err))})`;
    }
    setCaseStatus(caseId, 'expired');
    await updateCaseLogMessage(guild, getCaseById(caseId), { clientId: client?.user?.id ?? null });
    await sendAutoModLog(
      guild,
      buildAuditEmbed({
        title: `Ban Expired - Case #${row.case_number}`,
        description: `Automatically unbanned <@${row.user_id}>.${note}`,
        color: COLORS.gray,
      }),
    );
  }
}
