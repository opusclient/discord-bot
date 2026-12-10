import type { Client, ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { isConfiguredGuildId } from '../config.js';
import { inviteTracker } from '../services/inviteTracker.js';

export const name = Events.InviteCreate;

export function execute(invite: ClientEvents['inviteCreate'][0]) {
  if (isConfiguredGuildId(invite.guild?.id)) inviteTracker.onCreate(invite);
}
