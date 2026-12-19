import type { ChatInputCommandInteraction } from 'discord.js';
import { SlashCommandBuilder, SlashCommandUserOption, SlashCommandRoleOption } from 'discord.js';
import { executeRoleOperation } from '../services/roleOperations.js';
import { executeRoleSync } from '../services/roleSync.js';

const userOption = (o: SlashCommandUserOption) => o.setName('user').setDescription('Target member').setRequired(true);
const roleOption = (o: SlashCommandRoleOption) => o.setName('role').setDescription('Role to assign or remove').setRequired(true);

export const data = new SlashCommandBuilder()
  .setName('role')
  .setDescription('Manage roles and cross-server UID role synchronization')
  .addSubcommand(s => s.setName('add').setDescription('Assign a role to a member').addUserOption(userOption).addRoleOption(roleOption)
    .addStringOption(o => o.setName('reason').setDescription('Audit reason').setMaxLength(500)))
  .addSubcommand(s => s.setName('remove').setDescription('Remove a role from a member').addUserOption(userOption).addRoleOption(roleOption)
    .addStringOption(o => o.setName('reason').setDescription('Audit reason').setMaxLength(500)))
  .addSubcommand(s => s.setName('sync').setDescription('Sync team roles, definitions, and order across Main and HQ')
    .addUserOption(o => o.setName('user').setDescription('Optional member to sync (empty = sync all members)'))
    .addBooleanOption(o => o.setName('dry_run').setDescription('Preview role changes without applying them'))
    .addStringOption(o => o.setName('direction').setDescription('Sync direction (default: latest change wins)')
      .addChoices(
        { name: 'Auto (Latest Change Wins)', value: 'auto' },
        { name: 'HQ -> Main', value: 'hq_to_main' },
        { name: 'Main -> HQ', value: 'main_to_hq' },
      ))
    .addStringOption(o => o.setName('scope').setDescription('What to sync (default: all)')
      .addChoices(
        { name: 'All (Members + Definitions + Order)', value: 'all' },
        { name: 'Members Only', value: 'members' },
        { name: 'Role Order Only', value: 'order' },
        { name: 'Role Definitions Only', value: 'definitions' },
      )));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const sub = interaction.options.getSubcommand();
  if (sub === 'sync') {
    await executeRoleSync(interaction);
    return;
  }
  await executeRoleOperation(interaction, sub as 'add' | 'remove');
}
