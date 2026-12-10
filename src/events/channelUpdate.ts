import type { Client, ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { getGuildConfig, isConfiguredGuildId } from '../config.js';
import { applyMuteOverwrite } from '../services/mutes.js';
import { enforceProtectedLogPermissions, isProtectedLogChannel } from '../services/logIntegrity.js';
import { handleOsiChannelUpdate } from '../services/osiStructure.js';

export const name = Events.ChannelUpdate;

export async function execute(previous: ClientEvents['channelUpdate'][0], channel: ClientEvents['channelUpdate'][1]) {
  if (channel.isDMBased() || previous.isDMBased()) return;
  if (!channel.guild || !isConfiguredGuildId(channel.guild.id)) return;
  if (isProtectedLogChannel(channel.id, channel.guild.id)) {
    await enforceProtectedLogPermissions(channel.guild).catch(error =>
      console.error('[log-integrity] Could not reapply protected channel permissions:', error.message));
  } else {
    await handleOsiChannelUpdate(previous, channel, channel.client).catch(error =>
      console.error('[OSI] Channel permission guard failed:', error instanceof Error ? error.message : String(error)));
  }
  const muteRoleId = getGuildConfig(channel.guild.id).muteRoleId;
  if (previous.parentId === channel.parentId || !muteRoleId) return;
  const role = await channel.guild.roles.fetch(muteRoleId).catch(() => null);
  if (!role) return;
  await applyMuteOverwrite(channel, role, 'Update mute restrictions after channel category change').catch(error =>
    console.error('[channelUpdate] Failed to reconcile mute permissions:', error.message));
}
