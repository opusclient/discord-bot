import type { ClientEvents } from 'discord.js';
import { Events } from 'discord.js';
import { evaluateRoleDefinitionUpdate } from '../services/roleIntegrity.js';
import { handleGuildRoleUpdateSync } from '../services/roleSync.js';

export const name = Events.GuildRoleUpdate;

export async function execute(previous: ClientEvents['roleUpdate'][0], role: ClientEvents['roleUpdate'][1]) {
  await evaluateRoleDefinitionUpdate(previous, role).catch(error =>
    console.error('[OAI] Role update evaluation failed:', role.id, error.message)
  );
  // Re-read live role after OSI evaluation so reverted unauthorized edits are never propagated to the peer guild.
  const effective = await role.guild.roles.fetch(role.id, { force: true }).catch(() => role) ?? role;
  await handleGuildRoleUpdateSync(previous, effective, effective.client ?? role.client).catch(error =>
    console.error('[role-sync] Role update sync failed:', role.id, error instanceof Error ? error.message : String(error))
  );
}
