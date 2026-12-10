import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { SlashCommandBuilder } from 'discord.js';
import { getGuildConfig } from '../config.js';
import { addSelfRoleEntry, isSelfRolesEnabled, refreshSelfRolesPanelMessage } from '../services/selfroles.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';
import { ensureBotController, roleAssignabilityError } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('addselfrole')
  .setDescription('Add a role to the self-role panel')
  .addRoleOption((o) => o.setName('role').setDescription('The role to add to the panel').setRequired(true))
  .addStringOption((o) =>
    o.setName('label').setDescription('Optional button label (defaults to the role name)').setMaxLength(80),
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureBotController(interaction))) return;

  const role = interaction.options.getRole('role', true);
  const label = interaction.options.getString('label');

  const roleError = roleAssignabilityError(interaction.guild, role);
  if (roleError) return interaction.editReply(withVisibility(errorPayload(roleError), extraFlags));

  const cfg = getGuildConfig(interaction.guildId);
  const result = addSelfRoleEntry(role, { label: label ?? undefined });
  if (result?.error) return interaction.editReply(withVisibility(errorPayload(result.error), extraFlags));

  // The channel may not exist yet (panel not installed) - refresh is a no-op then.
  const panel = await refreshSelfRolesPanelMessage(interaction.client, interaction.guildId).catch(() => null);
  const note = panel
    ? `**Panel:** Refreshed in <#${cfg.selfRoles.channelId}> (**${result.entries}** role(s))`
    : isSelfRolesEnabled(interaction.guildId)
      ? '**Panel:** Could not refresh automatically — run `/install` to post it.'
      : '**Panel:** Not posted yet — run `/install` to create the self-role channel and post it.';

  await interaction.editReply(withVisibility(
    successPayload(
      `Added **${role.name}** to the self-role panel (**${result.entries}** total).\n${note}`,
      'Self role added',
    ),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
