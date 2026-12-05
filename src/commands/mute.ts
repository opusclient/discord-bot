import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { MAX_MUTE_MS } from '../constants.js';
import { getActiveCases } from '../db.js';
import { applyMute } from '../services/mutes.js';
import { formatDuration, parseDuration } from '../utils/duration.js';
import { buildActionPayload, errorPayload, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureBotPermissions, ensureModerator } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('mute')
  .setDescription('Mute a member using the Muted role')
  .addUserOption((o) => o.setName('user').setDescription('The member to mute').setRequired(true))
  .addStringOption((o) =>
    o.setName('duration').setDescription('Duration: 5m, 3d, perm (omit = permanent)'),
  )
  .addStringOption((o) => o.setName('reason').setDescription('Reason for the mute'));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;

  const member = interaction.options.getMember('user');
  if (!member) {
    await interaction.editReply(withVisibility(errorPayload('That user is not in this server.'), extraFlags));
    return;
  }
  if (!(await canModerateMember(interaction, member))) return;

  const active = getActiveCases(interaction.guildId, member.id, 'mute');
  if (active.length) {
    await interaction.editReply(withVisibility(
      errorPayload(`<@${member.id}> is already muted (Case #${active[0].case_number}). Use \`/unmute\` first.`),
      extraFlags,
    ));
    return;
  }

  let durationMs;
  try {
    durationMs = parseDuration(interaction.options.getString('duration'));
  } catch (err) {
    await interaction.editReply(withVisibility(errorPayload((err instanceof Error ? err.message : String(err))), extraFlags));
    return;
  }
  if (durationMs && durationMs > MAX_MUTE_MS) {
    await interaction.editReply(withVisibility(errorPayload(`Maximum mute duration is ${formatDuration(MAX_MUTE_MS)}.`), extraFlags));
    return;
  }

  const reason = interaction.options.getString('reason');
  try {
    await applyMute(interaction.guild, member, {
      moderatorId: interaction.user.id,
      reason,
      durationMs,
      clientId: client.user?.id ?? '',
    });
    await interaction.editReply(withVisibility(
      buildActionPayload({
        action: 'mute',
        target: member.user,
        durationMs,
        reason,
        guildName: interaction.guild.name,
      }),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
  } catch (err) {
    console.error('[mute]', err);
    await interaction.editReply(withVisibility(errorPayload(`Could not mute: ${(err instanceof Error ? err.message : String(err))}`), extraFlags));
  }
}
