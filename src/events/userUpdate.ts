import type { Client, ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { configuredGuildIds } from '../config.js';
import { syncStaffNickname } from '../services/staffNicknames.js';

export const name = Events.UserUpdate;

export async function execute(previous: ClientEvents['userUpdate'][0], user: ClientEvents['userUpdate'][1], client: Client) {
  if (previous.globalName === user.globalName && previous.username === user.username) return;
  for (const guildId of configuredGuildIds()) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) continue;
    const member = await guild.members.fetch(user.id).catch(() => null);
    if (member) await syncStaffNickname(member).catch(error => console.error('[staff-nicknames] Profile update failed:', error.message));
  }
}
