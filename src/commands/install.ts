import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { INSTALL_DELAYING_STATUSES, buildSetupSummaryPayload, runInstall } from '../services/install.js';
import { withVisibility } from '../utils/embeds.js';
import { ensureBotPermissions, ensureBotController } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('install')
  .setDescription('Refresh Opus System panels and runtime notices without changing server roles');

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureBotController(interaction))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;

  const results = await runInstall(client, interaction.guild);
  const pending = results.filter((r) => INSTALL_DELAYING_STATUSES.has(r.status)).length;

  await interaction.editReply(withVisibility(
    buildSetupSummaryPayload(results, {
      title: 'Install',
      description: pending
        ? 'Setup finished with open items — review the entries below.'
        : 'Setup panels were posted or refreshed in the configured channels.',
      report: true,
    }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
