import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { SlashCommandBuilder } from 'discord.js';
import { buildSetupSummaryPayload, runUninstall } from '../services/install.js';
import { withVisibility } from '../utils/embeds.js';
import { ensureBotController } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('uninstall')
  .setDescription('Delete the setup messages the bot posted in channels (Warning message, muted-commands notice)');

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureBotController(interaction))) return;

  const results = await runUninstall(client, interaction.guild);

  await interaction.editReply(withVisibility(
    buildSetupSummaryPayload(results, {
      title: 'Uninstall',
      description: 'Setup messages were removed. Run `/install` to post them again.',
    }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
