import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { SlashCommandBuilder } from 'discord.js';
import { restartProcess } from '../services/restart.js';
import { successPayload, withVisibility } from '../utils/embeds.js';
import { ensureBotController } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('restart')
  .setDescription('Restart Opus System and refresh configured runtime panels');

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  if (!(await ensureBotController(interaction))) return;

  await interaction.reply(withVisibility(
    successPayload(
      'Restarting... The bot boots back on its own within a few seconds and automatically re-runs the full setup. No action is needed.',
      'Restart',
    ),
    visibilityFlags(interaction),
  ) as Parameters<typeof interaction.reply>[0]);

  // Give Discord a moment to deliver the reply before the process exits.
  setTimeout(() => {
    restartProcess({ reason: `/restart by ${interaction.user.tag}` });
  }, 1_000);
}
