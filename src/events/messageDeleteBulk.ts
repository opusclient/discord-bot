import type { Client, ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { isConfiguredGuildId } from '../config.js';
import { logBulkDeleted } from '../services/auditlog.js';
import { onProtectedLogBulkDeleted } from '../services/logIntegrity.js';

export const name = Events.MessageBulkDelete;

// Bulk deletions (a moderator purging from the Discord UI) are summarised in the
// audit log channel. Deletions performed by the bot itself skip this card since
// =purge and the do-not-type purge audit through their own mod-log embeds.
export async function execute(messages: ClientEvents['messageDeleteBulk'][0], channel: ClientEvents['messageDeleteBulk'][1], client: Client) {
  if (!channel?.guild || !isConfiguredGuildId(channel.guild.id)) return;
  try {
    if (await onProtectedLogBulkDeleted(messages, channel, client)) return;
    await logBulkDeleted(client, channel, messages);
  } catch (err) {
    console.error('[messageDeleteBulk] Failed to log the bulk delete:', err);
  }
}
