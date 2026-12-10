import type { ChatInputCommandInteraction } from 'discord.js';
import { SlashCommandBuilder, SlashCommandStringOption, SlashCommandRoleOption } from 'discord.js';
import { executeRoleOperation } from '../services/roleOperations.js';
import { executeRoleSync } from '../services/roleSync.js';

const userOption = (o: SlashCommandStringOption) => o.setName('users').setDescription('Comma-separated user IDs or mentions (max 50)').setRequired(true).setMaxLength(2500);
const roleOption = (o: SlashCommandRoleOption) => o.setName('role').setDescription('Role to assign or remove').setRequired(true);

export const data = new SlashCommandBuilder()
  .setName('role')
  .setDescription('Manage roles and cross-server UID role synchronization')
  .addSubcommand(s => s.setName('add').setDescription('Assign a role to a list of members').addStringOption(userOption).addRoleOption(roleOption)
    .addStringOption(o => o.setName('reason').setDescription('Audit reason').setMaxLength(500)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove a role from a list of members').addStringOption(userOption).addRoleOption(roleOption)
    .addStringOption(o => o.setName('reason').setDescription('Audit reason').setMaxLength(500)))
  .addSubcommand(s => s.setName('sync').setDescription('Sync team roles across Main and HQ using Discord UID')
    .addStringOption(o => o.setName('user').setDescription('Optional user ID or @mention to sync (empty = sync all members)').setMaxLength(64))
    .addBooleanOption(o => o.setName('dry_run').setDescription('Preview role changes without applying them'))
    .addStringOption(o => o.setName('direction').setDescription('Sync direction (default: latest change wins)')
      .addChoices(
        { name: 'Auto (Latest Change Wins)', value: 'auto' },
        { name: 'HQ -> Main', value: 'hq_to_main' },
        { name: 'Main -> HQ', value: 'main_to_hq' },
      )));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const sub = interaction.options.getSubcommand();
  if (sub === 'sync') {
    await executeRoleSync(interaction);
    return;
  }
  await executeRoleOperation(interaction, sub as 'add' | 'remove');
}
