import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { MAX_BAN_MS } from '../constants.js';
import { createCase, hideCase } from '../db.js';
import { logCase } from '../services/log.js';
import { sendPunishmentDm } from '../services/notify.js';
import { scheduleCase } from '../services/scheduler.js';
import { formatDuration, parseDuration } from '../utils/duration.js';
import { buildActionPayload, errorPayload, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureBotPermissions, ensureModerator } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('ban')
  .setDescription('Ban a user (supports temporary bans)')
  .addUserOption((o) => o.setName('user').setDescription('The user to ban').setRequired(true))
  .addStringOption((o) =>
    o.setName('duration').setDescription('Duration: 1d, 7d, 30d, perm (omit = permanent)'),
  )
  .addStringOption((o) => o.setName('reason').setDescription('Reason for the ban'))
  .addIntegerOption((o) =>
    o
      .setName('delete_messages')
      .setDescription('Delete recent messages from this user')
      .addChoices(
        { name: 'Do not delete', value: 0 },
        { name: 'Last hour', value: 3600 },
        { name: 'Last 6 hours', value: 21600 },
        { name: 'Last 24 hours', value: 86400 },
      ),
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.BanMembers, 'Ban Members', { modRoleAllowed: false }))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.BanMembers, 'Ban Members'))) return;

  const user = interaction.options.getUser('user', true);
  if (user.id === (client.user?.id ?? '')) {
    await interaction.editReply(withVisibility(errorPayload('I cannot ban myself.'), extraFlags));
    return;
  }

  const member = interaction.options.getMember('user');
  if (member && !(await canModerateMember(interaction, member))) return;

  const existing = await interaction.guild.bans.fetch(user.id).catch(() => null);
  if (existing) {
    await interaction.editReply(withVisibility(errorPayload(`<@${user.id}> is already banned.`), extraFlags));
    return;
  }

  let durationMs;
  try {
    durationMs = parseDuration(interaction.options.getString('duration'));
  } catch (err) {
    await interaction.editReply(withVisibility(errorPayload((err instanceof Error ? err.message : String(err))), extraFlags));
    return;
  }
  if (durationMs && durationMs > MAX_BAN_MS) {
    await interaction.editReply(withVisibility(errorPayload(`Maximum ban duration is ${formatDuration(MAX_BAN_MS)}.`), extraFlags));
    return;
  }

  const reason = interaction.options.getString('reason');
  const deleteMessageSeconds = interaction.options.getInteger('delete_messages') ?? 0;
  const caseRow = createCase({
    guildId: interaction.guildId,
    userId: user.id,
    moderatorId: interaction.user.id,
    type: 'ban',
    reason,
    durationMs,
  });
  // DM before the ban: after it the bot may no longer share a guild with the user.
  await sendPunishmentDm(user, { guild: interaction.guild, caseRow, clientId: client.user?.id ?? '' });

  try {
    await interaction.guild.bans.create(user.id, {
      deleteMessageSeconds,
      reason: `Case #${caseRow.case_number} by ${interaction.user.tag}${reason ? `: ${reason}` : ''}`.slice(0, 512),
    });
  } catch (err) {
    hideCase(caseRow.id);
    await interaction.editReply(withVisibility(errorPayload(`Could not ban: ${(err instanceof Error ? err.message : String(err))}`), extraFlags));
    return;
  }

  if (durationMs) scheduleCase(caseRow.id);
  await logCase(interaction.guild, caseRow, { clientId: client.user?.id ?? '' });
  await interaction.editReply(withVisibility(
    buildActionPayload({
      action: 'ban',
      target: user,
      durationMs,
      reason,
      guildName: interaction.guild.name,
    }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
