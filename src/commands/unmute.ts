import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { removeMute } from '../services/mutes.js';
import { buildActionPayload, errorPayload, quoteLine, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureBotPermissions, ensureModerator } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('unmute')
  .setDescription('Remove the Muted role and mark active mute record(s) as Revoked')
  .addUserOption((o) => o.setName('user').setDescription('The member to unmute').setRequired(true))
  .addStringOption((o) =>
    o.setName('reason').setDescription('Reason for revoking the mute').setRequired(true).setMinLength(1).setMaxLength(500),
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;

  const user = interaction.options.getUser('user', true);
  const member = interaction.options.getMember('user') ?? await interaction.guild.members.fetch(user.id).catch(() => null);
  if (member && !(await canModerateMember(interaction, member))) return;
  const reason = interaction.options.getString('reason', true).trim();
  if (!reason) {
    await interaction.editReply(withVisibility(errorPayload('A specific revoke reason is required.'), extraFlags));
    return;
  }

  try {
    const result = await removeMute(interaction.guild, {
      userId: user.id,
      member,
      moderatorId: interaction.user.id,
      reason,
      clientId: client.user?.id ?? '',
    });
    if (!result) {
      await interaction.editReply(withVisibility(errorPayload(`<@${user.id}> is not muted.`), extraFlags));
      return;
    }
    const extraLines = result.revokedCases.length
      ? [quoteLine('Updated Record', result.revokedCases.map((c) => `#${c.case_number} → \`Revoked\``).join(', '))]
      : [quoteLine('Updated Record', 'Muted role removed (no active mute case found)')];
    await interaction.editReply(withVisibility(
      buildActionPayload({ action: 'unmute', target: user, reason, guildName: interaction.guild.name, extraLines }),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
  } catch (err) {
    console.error('[unmute]', err);
    await interaction.editReply(withVisibility(errorPayload(`Could not unmute: ${(err instanceof Error ? err.message : String(err))}`), extraFlags));
  }
}
