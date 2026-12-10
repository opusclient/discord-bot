import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { SlashCommandBuilder } from 'discord.js';
import { getGuildConfig } from '../config.js';
import { isSelfRolesEnabled, refreshSelfRolesPanelMessage, removeSelfRoleEntry } from '../services/selfroles.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';
import { ensureBotController } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('removeselfrole')
  .setDescription('Remove a role from the self-role panel')
  .addRoleOption((o) => o.setName('role').setDescription('The role to remove from the panel').setRequired(true));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureBotController(interaction))) return;

  const cfg = getGuildConfig(interaction.guildId);
  const role = interaction.options.getRole('role', true);
  const result = removeSelfRoleEntry(role, interaction.guild);
  if (result?.error) return interaction.editReply(withVisibility(errorPayload(result.error), extraFlags));

  // The channel may not exist yet (panel not installed) - refresh is a no-op then.
  const panel = await refreshSelfRolesPanelMessage(interaction.client, interaction.guildId).catch(() => null);
  const name = result.name ?? role.name;
  const note = panel
    ? `**Panel:** Refreshed in <#${cfg.selfRoles.channelId}> (**${result.entries}** role(s) remaining)`
    : isSelfRolesEnabled(interaction.guildId)
      ? '**Panel:** Could not refresh automatically — run `/install` to post it.'
      : '**Panel:** Not posted yet — run `/install` to create the self-role channel and post it.';

  await interaction.editReply(withVisibility(
    successPayload(
      `Removed **${name}** from the self-role panel (**${result.entries}** remaining).\n${note}`,
      'Self role removed',
    ),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
