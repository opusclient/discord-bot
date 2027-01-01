import type { Client, ClientEvents } from 'discord.js';
import { registerAuthorityMemberJoin, withAuthorizedRoleMutation } from '../services/roleIntegrity.js';
import { handleBotJoinSecurity } from '../services/osiAntiNuke.js';
import { Events } from 'discord.js';
import { getGuildConfig, isConfiguredGuildId } from '../config.js';
import type { CaseRecord } from '../db.js';
import { COLORS, MAX_TIMEOUT_MS } from '../constants.js';
import { getActiveCases, setCaseStatus } from '../db.js';
import { ensureMuteRole, isMemberTimedOut } from '../services/mutes.js';
import { sendModLog } from '../services/log.js';
import { sendPunishmentDm } from '../services/notify.js';
import { autoGrantMemberIfVerifyOff } from '../services/accountRoles.js';
import { isVerifyEnabled, sendVerifyNotification } from '../services/verify.js';
import { sendPunishmentArrival, sendWelcome } from '../services/welcome.js';
import { buildAuditEmbed } from '../utils/embeds.js';
import { inviteTracker } from '../services/inviteTracker.js';
import { syncTargetMemberOnJoin } from '../services/roleSync.js';
import { notifyWaitingRoomMember } from '../services/onboarding.js';

export const name = Events.GuildMemberAdd;

// Temporary cases whose duration ran out while the member was away are expired on
// the spot, so a rejoin never re-applies a punishment that is already over (the
// scheduler does the same from its boot restore; this covers the gap in between).
function liveCases(cases: CaseRecord[]): CaseRecord[] {
  const now = Date.now();
  return cases.filter((c) => {
    if (!c.expires_at || c.expires_at > now) return true;
    setCaseStatus(c.id, 'expired');
    return false;
  });
}

// Bots get the Bots role on join. When verification is ON, humans receive NO roles
// until verifying (granted Member); when OFF, humans automatically receive Member.
export async function execute(member: ClientEvents['guildMemberAdd'][0], client: Client) {
  if (!isConfiguredGuildId(member.guild.id)) return;
  registerAuthorityMemberJoin(member);

  // Bots role for bot accounts; unapproved bot additions are mitigated immediately by OSI.
  if (member.user.bot) {
    const blocked = await handleBotJoinSecurity(member, client).catch(error => {
      console.error('[OSI] Bot join check failed:', member.id, error instanceof Error ? error.message : String(error));
      return false;
    });
    if (blocked) return;
    const botsRoleId = getGuildConfig(member.guild.id).botsRoleId;
    if (botsRoleId) {
      await withAuthorizedRoleMutation(member, { action: 'add', roles: botsRoleId, reason: 'Bots role on join' })
        .catch((err) => console.error('[guildMemberAdd] Failed to add the bots role:', err.message));
    }
    return;
  }


  await inviteTracker.onJoin(member).catch(error => console.error('[invites] Join tracking failed:', error.message));

  // Decide whether a punishment has to be re-applied before posting anything, so the
  // arrivals channel gets the enforcement card instead of the normal welcome card.
  const activeBans = liveCases(getActiveCases(member.guild.id, member.id, 'ban'));
  const activeMutes = activeBans.length
    ? []
    : liveCases(getActiveCases(member.guild.id, member.id, 'mute'));
  const activeTimeouts = activeBans.length
    ? []
    : liveCases(getActiveCases(member.guild.id, member.id, 'timeout'));

  // Ban: the person can only rejoin after an out-of-band unban (which never touched
  // the case), so enforce the active ban again.
  if (activeBans.length) {
    const caseRow = activeBans[0];
    // DM first: once banned, the bot may no longer share a guild with the user and
    // therefore can no longer open a DM channel with them.
    await sendPunishmentDm(member, {
      guild: member.guild,
      caseRow,
      clientId: client.user?.id ?? '',
      reapplied: true,
    });

    try {
      await member.guild.members.ban(member.id, {
        reason: `Re-apply ban - Case #${caseRow.case_number}`,
      });
    } catch (err) {
      console.error('[guildMemberAdd] Failed to re-apply the ban:', err);
      // The ban could not be enforced - fall back to a normal rejoin.
      await sendWelcome(member);
      await sendVerifyNotification(member);
      return;
    }

    await sendPunishmentArrival(member, caseRow);
    await sendModLog(
      member.guild,
      buildAuditEmbed({
        title: 'Ban Re-applied',
        description: `<@${member.id}> rejoined while a ban case was active (Case #${caseRow.case_number}). They have been banned again.`,
        color: COLORS.ban,
      }),
    );
    return;
  }

  // Mute / Timeout: re-apply active restrictions on rejoin.
  if (activeMutes.length || activeTimeouts.length) {
    let muteReapplied = false;
    if (activeMutes.length) {
      const caseRow = activeMutes[0];
      try {
        const role = await ensureMuteRole(member.guild, { reason: 'Re-apply mute on rejoin' });
        if (!role) throw new Error('Muted role unavailable');
        await withAuthorizedRoleMutation(member, { action: 'add', roles: role, reason: `Re-apply mute - Case #${caseRow.case_number}` });
        muteReapplied = true;
        await sendPunishmentArrival(member, caseRow);
        await sendPunishmentDm(member, {
          guild: member.guild,
          caseRow,
          clientId: client.user?.id ?? '',
          reapplied: true,
        });
        await sendModLog(
          member.guild,
          buildAuditEmbed({
            title: 'Mute Re-applied',
            description: `<@${member.id}> rejoined while a mute case was active (Case #${caseRow.case_number}). The mute has been applied again.`,
            color: COLORS.mute,
          }),
        );
      } catch (err) {
        console.error('[guildMemberAdd] Failed to re-apply the mute:', err);
      }
    }

    let timeoutReapplied = false;
    if (activeTimeouts.length) {
      const caseRow = activeTimeouts[0];
      const remainingMs = caseRow.expires_at
        ? Math.min(Math.max(caseRow.expires_at - Date.now(), 1000), MAX_TIMEOUT_MS)
        : null;
      if (remainingMs) {
        try {
          if (!isMemberTimedOut(member)) {
            await member.timeout(remainingMs, `Re-apply timeout - Case #${caseRow.case_number}`.slice(0, 512));
          }
          timeoutReapplied = true;
          if (!muteReapplied) await sendPunishmentArrival(member, caseRow);
          await sendPunishmentDm(member, {
            guild: member.guild,
            caseRow,
            clientId: client.user?.id ?? '',
            reapplied: true,
          });
          await sendModLog(
            member.guild,
            buildAuditEmbed({
              title: 'Timeout Re-applied',
              description: `<@${member.id}> rejoined while a timeout case was active (Case #${caseRow.case_number}). The timeout remains enforced.`,
              color: COLORS.mute,
            }),
          );
        } catch (err) {
          console.error('[guildMemberAdd] Failed to re-apply the timeout:', err);
        }
      }
    }

    if (muteReapplied || timeoutReapplied) {
      if (isVerifyEnabled(member.guild.id)) {
        await sendVerifyNotification(member);
      } else {
        await autoGrantMemberIfVerifyOff(member).catch((err) =>
          console.error('[verify] Auto-assign Member failed:', member.id, err instanceof Error ? err.message : String(err)),
        );
      }
      return;
    }

    // Enforcement could not be re-applied - fall back to a normal rejoin.
    await sendWelcome(member);
    if (isVerifyEnabled(member.guild.id)) {
      await sendVerifyNotification(member);
    } else {
      await autoGrantMemberIfVerifyOff(member).catch((err) =>
        console.error('[verify] Auto-assign Member failed:', member.id, err instanceof Error ? err.message : String(err)),
      );
    }
    return;
  }

  // Normal rejoin: sync UID roles first, then post welcome or waiting-room onboarding card.
  await syncTargetMemberOnJoin(member).catch((err) =>
    console.error('[role-sync] Join sync failed:', member.id, (err instanceof Error ? err.message : String(err))),
  );
  if (getGuildConfig(member.guild.id).onboarding?.waitingChannelId && !member.pending) {
    const refreshed = await member.guild.members.fetch({ user: member.id, force: true, cache: true }).catch(() => member);
    await notifyWaitingRoomMember(refreshed).catch((err) =>
      console.error('[onboarding] Waiting-room notification failed:', member.id, (err instanceof Error ? err.message : String(err))),
    );
  }
  await sendWelcome(member);
  if (isVerifyEnabled(member.guild.id)) {
    await sendVerifyNotification(member);
  } else {
    await autoGrantMemberIfVerifyOff(member).catch((err) =>
      console.error('[verify] Auto-assign Member failed:', member.id, err instanceof Error ? err.message : String(err)),
    );
  }
}
