import type { Client, ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { getGuildConfig, isConfiguredGuildId } from '../config.js';
import { applyMuteOverwrite, applyMutedCmdsOverwrite } from '../services/mutes.js';
import { applyGateOverwriteForNewChannel } from '../services/verify.js';
import { applyTrapOpenOverwrite } from '../services/trap.js';
import { handleOsiChannelCreate } from '../services/osiStructure.js';

export const name = Events.ChannelCreate;

// Applies the Muted role restrictions to newly created channels.
// The muted-commands channel is kept open for muted users instead, and the
// do-not-type channel stays open to everyone so the trap keeps catching bots.
// The verification gate additionally hides new channels from unverified members.
export async function execute(channel: ClientEvents['channelCreate'][0], client: Client) {
  if (!channel.guild || !isConfiguredGuildId(channel.guild.id)) return;
  const cfg = getGuildConfig(channel.guild.id);
  await handleOsiChannelCreate(channel).catch((err) =>
    console.error('[OSI] Channel snapshot on create failed:', err instanceof Error ? err.message : String(err))
  );
  try {
    if (!cfg.serverManagedByOpusManager && cfg.doNotType?.channelId && channel.id === cfg.doNotType.channelId) {
      await applyTrapOpenOverwrite(channel, 'Keep the do-not-type channel open to everyone');
    }
    if (!cfg.serverManagedByOpusManager) {
      await applyGateOverwriteForNewChannel(channel).catch((err) =>
        console.error('[channelCreate] Failed to apply the verification gate:', (err instanceof Error ? err.message : String(err))),
      );
    }
    if (!cfg.muteRoleId) return;
    const role = await channel.guild.roles.fetch(cfg.muteRoleId).catch(() => null);
    if (!role) return;
    if (cfg.mutedBotCmdsChannelId && channel.id === cfg.mutedBotCmdsChannelId) {
      await applyMutedCmdsOverwrite(channel, role, 'Keep the muted-commands channel open');
    } else {
      await applyMuteOverwrite(channel, role, 'Apply Muted role restrictions to new channel');
    }
  } catch (err) {
    console.error('[channelCreate] Failed to apply the mute overwrite:', (err instanceof Error ? err.message : String(err)));
  }
}
