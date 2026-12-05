import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { removeMute } from '../services/mutes.js';
import { buildActionPayload, errorPayload, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureBotPermissions, ensureModerator } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('unmute')
  .setDescription('Remove the Muted role from a member')
  .addUserOption((o) => o.setName('user').setDescription('The member to unmute').setRequired(true))
  .addStringOption((o) => o.setName('reason').setDescription('Reason for the unmute'));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;

  const user = interaction.options.getUser('user', true);
  const member = interaction.options.getMember('user') ?? await interaction.guild.members.fetch(user.id).catch(() => null);
  if (member && !(await canModerateMember(interaction, member))) return;
  const reason = interaction.options.getString('reason');

  try {
    const caseRow = await removeMute(interaction.guild, {
      userId: user.id,
      member,
      moderatorId: interaction.user.id,
      reason,
      clientId: client.user?.id ?? '',
    });
    if (!caseRow) {
      await interaction.editReply(withVisibility(errorPayload(`<@${user.id}> is not muted.`), extraFlags));
      return;
    }
    await interaction.editReply(withVisibility(
      buildActionPayload({ action: 'unmute', target: user, reason, guildName: interaction.guild.name }),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
  } catch (err) {
    console.error('[unmute]', err);
    await interaction.editReply(withVisibility(errorPayload(`Could not unmute: ${(err instanceof Error ? err.message : String(err))}`), extraFlags));
  }
}
