import { visibilityFlags } from '../utils/visibility.js';
import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { MessageFlags, PermissionsBitField } from 'discord.js';
import { getGuildConfig } from '../config.js';
import { HISTORY_PAGE_SIZE } from '../constants.js';
import { listCases } from '../db.js';
import { buildPunishmentsPayload, errorPayload, infoPayload, withVisibility } from '../utils/embeds.js';
import { paginateInteraction } from '../utils/paginate.js';
import { canSelfView, ensureModerator, selfViewDeniedText } from '../utils/permissions.js';

const HISTORY_TYPES = ['all', 'warn', 'mute', 'timeout', 'kick', 'ban', 'unmute', 'unban', 'blacklisted', 'note'];
export const TYPE_CHOICES = [
  { name: 'All types', value: 'all' },
  { name: 'Warnings', value: 'warn' },
  { name: 'Mutes', value: 'mute' },
  { name: 'Timeouts', value: 'timeout' },
  { name: 'Kicks', value: 'kick' },
  { name: 'Bans', value: 'ban' },
  { name: 'Unmutes', value: 'unmute' },
  { name: 'Unbans', value: 'unban' },
  { name: 'Blacklists', value: 'blacklisted' },
  { name: 'Notes', value: 'note' },
];

export async function executeHistory(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  await interaction.deferReply({ flags: visibilityFlags(interaction) });

  const requestedUser = interaction.options.getUser('user');
  const lookingUpSelf = !requestedUser || requestedUser.id === interaction.user.id;

  // Inside the muted-commands channel a muted user may look up their own history
  // without any permission. Everywhere else, members with the Member role may
  // look up themselves; other users need a moderator.
  const mutedCmdsId = getGuildConfig(interaction.guildId).mutedBotCmdsChannelId;
  const inMutedCmds = Boolean(
    mutedCmdsId && interaction.channelId === mutedCmdsId,
  );

  if (lookingUpSelf) {
    if (!canSelfView(interaction.member) && !inMutedCmds) {
      await interaction.editReply(withVisibility(errorPayload(selfViewDeniedText(interaction.guildId), 'Lookup denied'), visibilityFlags(interaction)));
      return;
    }
  } else if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageMessages, 'Manage Messages'))) {
    return;
  }

  const user = requestedUser ?? interaction.user;

  const requested = (interaction.options.getString('type') ?? 'all').toLowerCase();
  const type = HISTORY_TYPES.includes(requested) ? requested : 'all';

  const { total } = listCases({ guildId: interaction.guildId, userId: user.id, type, limit: 1 });
  if (!total) {
    await interaction.editReply(
      withVisibility(infoPayload('Punishments', `No records found for ${user.username}.`), visibilityFlags(interaction)),
    );
    return;
  }

  const totalPages = Math.ceil(total / HISTORY_PAGE_SIZE);
  await paginateInteraction(interaction, {
    totalPages,
    render: (page) =>
      buildPunishmentsPayload({
        user,
        cases: listCases({
          guildId: interaction.guildId,
          userId: user.id,
          type,
          limit: HISTORY_PAGE_SIZE,
          offset: page * HISTORY_PAGE_SIZE,
        }).rows,
        page,
        totalPages,
        total,
        guildName: interaction.guild.name,
        clientId: client.user?.id ?? '',
      }),
  });
}
