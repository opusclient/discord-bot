import type { Client, ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { isConfiguredGuildId } from '../config.js';
import { inviteTracker } from '../services/inviteTracker.js';

export const name = Events.InviteDelete;

export function execute(invite: ClientEvents['inviteDelete'][0]) {
  if (isConfiguredGuildId(invite.guild?.id)) inviteTracker.onDelete(invite);
}
