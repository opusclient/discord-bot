import type { Client, ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { isConfiguredGuildId } from '../config.js';
import { onProtectedLogChannelDeleted } from '../services/logIntegrity.js';
import { handleOsiChannelDelete } from '../services/osiStructure.js';

export const name = Events.ChannelDelete;

export async function execute(channel: ClientEvents['channelDelete'][0], client: Client) {
  if (!channel || channel.isDMBased?.() || !('guild' in channel) || !isConfiguredGuildId(channel.guild.id)) return;
  const handledAsLog = await onProtectedLogChannelDeleted(channel, client).catch(error => {
    console.error('[log-integrity] Protected channel recovery failed:', error instanceof Error ? error.message : String(error));
    return false;
  });
  if (!handledAsLog) {
    await handleOsiChannelDelete(channel, client).catch(error =>
      console.error('[OSI] Channel structure recovery failed:', error instanceof Error ? error.message : String(error))
    );
  }
}
