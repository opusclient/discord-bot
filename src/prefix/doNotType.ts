import { getGuildConfig } from '../config.js';
import { COLORS } from '../constants.js';
import { createCase, hideCase } from '../db.js';
import { applyMute } from '../services/mutes.js';
import { sendKickNotice } from '../services/notices.js';
import { purgeRecentMessages } from '../services/purge.js';
import { logCase, sendAutoModLog } from '../services/log.js';
import { sendPunishmentDm } from '../services/notify.js';
import { onTrapCaught } from '../services/trap.js';
import { buildAuditEmbed, truncate } from '../utils/embeds.js';
import type { Client, Message } from 'discord.js';

export const HONEYPOT_REASON = 'Suspected compromised account — create an appeal ticket if this was a mistake.';

// Handles messages posted in the "do not type" honeypot channel (catches compromised accounts,
// including staff accounts, as well as selfbots/spambots).
// config.doNotType.action: "kick_mute" (mute perm + kick) | "kick" | "mute" | "ban" | "alert".
export async function handleDoNotType(message: Message<true>, client: Client) {
  const guild = message.guild;
  const cfg = getGuildConfig(guild.id);
  const isBotAuthor = message.author.bot;
  const configuredAction = String(cfg.doNotType?.action ?? 'kick_mute').toLowerCase();
  const isOwner = message.author.id === guild.ownerId;
  const allowedActions = ['mute', 'kick', 'kick_mute', 'ban'];
  const action = !isBotAuthor && !isOwner && allowedActions.includes(configuredAction) ? configuredAction : 'alert';

  const fields = [
    { name: 'Author', value: `${message.author} (${message.author.id})`, inline: true },
    { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
  ];
  const preview = message.content ? `> ${truncate(message.content, 500)}` : '(no text content)';
  const description = [
    `<@${message.author.id}> posted a message in the do-not-type honeypot channel.`,
    preview,
    `[Jump to message](${message.url})`,
  ].join('\n');

  const statActions: string[] = [];
  const botId = client.user?.id ?? '';

  if (isOwner && allowedActions.includes(configuredAction)) {
    fields.push({ name: 'Action', value: 'Alert only (Discord forbids auto-enforcing against the Server Owner)', inline: true });
  } else if (action !== 'alert') {
    try {
      const member = await guild.members.fetch({ user: message.author.id, force: true, cache: true }).catch(() => null);

      if (action === 'kick_mute' && member) {
        let muteCaseNumber: number | null = null;
        try {
          const { caseRow } = await applyMute(guild, member, {
            moderatorId: botId,
            reason: HONEYPOT_REASON,
            durationMs: null,
            clientId: botId,
            dm: false,
          });
          muteCaseNumber = caseRow.case_number;
          statActions.push('muted');
          fields.push({ name: 'Permanent Mute', value: `Applied (Case #${caseRow.case_number})`, inline: true });
        } catch (muteErr) {
          console.error('[doNotType] Permanent mute failed:', muteErr instanceof Error ? muteErr.message : String(muteErr));
          fields.push({ name: 'Permanent Mute', value: `Failed: ${muteErr instanceof Error ? muteErr.message : String(muteErr)}`, inline: true });
        }

        const kickCase = createCase({
          guildId: guild.id,
          userId: member.id,
          moderatorId: botId,
          type: 'kick',
          reason: HONEYPOT_REASON,
        });

        // DM before kick while the bot shares a guild with the member.
        const noticed = await sendKickNotice({
          member,
          guild,
          caseNumber: kickCase.case_number,
          mutedPerm: muteCaseNumber !== null,
          muteCaseNumber,
          reason: HONEYPOT_REASON,
        });

        let kicked = false;
        try {
          await member.kick(`Case #${kickCase.case_number} | ${HONEYPOT_REASON}`.slice(0, 512));
          kicked = true;
          statActions.push('kicked');
          await logCase(guild, kickCase, { clientId: botId });
          fields.push({ name: 'Kick', value: `Kicked (Case #${kickCase.case_number})`, inline: true });
        } catch (kickErr) {
          hideCase(kickCase.id);
          console.error('[doNotType] Kick failed:', kickErr instanceof Error ? kickErr.message : String(kickErr));
          fields.push({ name: 'Kick', value: `Failed: ${kickErr instanceof Error ? kickErr.message : String(kickErr)}`, inline: true });
        }

        fields.push({
          name: 'Notice',
          value: noticed
            ? `${cfg.botName} notified the user by DM with appeal instructions.`
            : 'DM delivery failed - the user could not be notified.',
          inline: true,
        });

        const purgeMinutes = Number(cfg.doNotType?.purgeMinutes ?? 30);
        if (purgeMinutes > 0 && (kicked || muteCaseNumber !== null)) {
          const purge = await purgeRecentMessages(guild, member.id, {
            windowMs: purgeMinutes * 60 * 1000,
          }).catch((err) => {
            console.error('[doNotType] Message purge failed:', (err instanceof Error ? err.message : String(err)));
            return null;
          });
          if (purge && !purge.skipped) {
            fields.push({
              name: 'History cleanup',
              value: `Deleted ${purge.deleted} message(s) from the last ${purgeMinutes} minutes in ${purge.channels} channel(s).`,
              inline: false,
            });
          } else if (!purge) {
            fields.push({
              name: 'History cleanup',
              value: 'Failed - the bot needs the Manage Messages permission on the affected channels.',
              inline: false,
            });
          }
        }
      } else if (action === 'mute' && member) {
        const { caseRow } = await applyMute(guild, member, {
          moderatorId: botId,
          reason: HONEYPOT_REASON,
          durationMs: null,
          clientId: botId,
        });
        statActions.push('muted');
        fields.push({ name: 'Action', value: `Muted (Case #${caseRow.case_number})`, inline: true });
      } else if (action === 'kick' && member) {
        const caseRow = createCase({
          guildId: guild.id,
          userId: member.id,
          moderatorId: botId,
          type: 'kick',
          reason: HONEYPOT_REASON,
        });

        const noticed = await sendKickNotice({ member, guild, caseNumber: caseRow.case_number, reason: HONEYPOT_REASON });

        try {
          await member.kick(`Case #${caseRow.case_number} | ${HONEYPOT_REASON}`.slice(0, 512));
        } catch (err) {
          hideCase(caseRow.id);
          throw err;
        }

        statActions.push('kicked');
        const purgeMinutes = Number(cfg.doNotType?.purgeMinutes ?? 30);
        const purge = await purgeRecentMessages(guild, member.id, {
          windowMs: purgeMinutes * 60 * 1000,
        }).catch((err) => {
          console.error('[doNotType] Message purge failed:', (err instanceof Error ? err.message : String(err)));
          return null;
        });

        await logCase(guild, caseRow, { clientId: botId });
        fields.push({ name: 'Action', value: `Kicked (Case #${caseRow.case_number})`, inline: true });
        fields.push({
          name: 'Notice',
          value: noticed
            ? `${cfg.botName} notified the user by DM with the rejoin link.`
            : 'DM delivery failed - the user could not be notified.',
          inline: true,
        });
        if (purge && !purge.skipped) {
          fields.push({
            name: 'History cleanup',
            value: `Deleted ${purge.deleted} message(s) from the last ${purgeMinutes} minutes in ${purge.channels} channel(s).`,
            inline: false,
          });
        } else if (!purge && purgeMinutes > 0) {
          fields.push({
            name: 'History cleanup',
            value: 'Failed - the bot needs the Manage Messages permission on the affected channels.',
            inline: false,
          });
        }
      } else if (action === 'ban') {
        const caseRow = createCase({
          guildId: guild.id,
          userId: message.author.id,
          moderatorId: botId,
          type: 'ban',
          reason: HONEYPOT_REASON,
        });
        await sendPunishmentDm(message.author, {
          guild,
          caseRow,
          clientId: botId,
        });
        try {
          await guild.bans.create(message.author.id, {
            reason: `Case #${caseRow.case_number} | ${HONEYPOT_REASON}`.slice(0, 512),
          });
        } catch (err) {
          hideCase(caseRow.id);
          throw err;
        }
        statActions.push('banned');
        await logCase(guild, caseRow, { clientId: botId });
        fields.push({ name: 'Action', value: `Banned (Case #${caseRow.case_number})`, inline: true });
      }
    } catch (err) {
      console.error('[doNotType] Automatic action failed:', (err instanceof Error ? err.message : String(err)));
      fields.push({ name: 'Action', value: `Failed: ${(err instanceof Error ? err.message : String(err))}`, inline: true });
    }
  }

  const content = cfg.modRoleId ? `<@&${cfg.modRoleId}>` : undefined;
  await sendAutoModLog(
    guild,
    buildAuditEmbed({
      title: 'Do-Not-Type Honeypot Alert',
      description,
      color: COLORS.error,
      fields,
    }),
    { content, allowedMentions: cfg.modRoleId ? { parse: [], roles: [cfg.modRoleId] } : { parse: [] } },
  );

  await onTrapCaught(message, statActions, client);
}
