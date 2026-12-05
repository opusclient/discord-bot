import type { ChatInputCommandInteraction } from 'discord.js';
import { SlashCommandBuilder } from 'discord.js';
import { getTeamRoleHistory } from '../services/teamRoleHistory.js';
import { getInviteStats } from '../services/inviteHistory.js';
import { INFO_HISTORY_PAGE_SIZE, buildMemberProfile } from '../services/memberProfile.js';
import { isModerator } from '../utils/permissions.js';
import { visibilityFlags } from '../utils/visibility.js';
import { errorPayload, withVisibility } from '../utils/embeds.js';
import { paginateInteraction } from '../utils/paginate.js';

export const data = new SlashCommandBuilder()
  .setName('info')
  .setDescription('View a server member profile, positions and recorded role history')
  .addUserOption(option => option
    .setName('user')
    .setDescription('Member to look up (defaults to yourself)')
  );

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });
  const target = interaction.options.getUser('user') ?? interaction.user;
  const member = await interaction.guild.members.fetch({ user: target.id, force: true })
    .catch(() => null);
  if (!member) {
    await interaction.editReply(withVisibility(errorPayload('This user is not currently a member of Opus Client.'), extraFlags));
    return;
  }
  const initialHistory = getTeamRoleHistory(interaction.guildId, target.id, INFO_HISTORY_PAGE_SIZE, 0);
  const invites = getInviteStats(interaction.guildId, target.id);
  const showReasons = extraFlags !== 0 && isModerator(interaction.member);
  const totalPages = Math.max(1, Math.ceil(initialHistory.total / INFO_HISTORY_PAGE_SIZE));

  await paginateInteraction(interaction, {
    totalPages,
    render: (page) => {
      const history = page === 0
        ? initialHistory
        : getTeamRoleHistory(interaction.guildId, target.id, INFO_HISTORY_PAGE_SIZE, page * INFO_HISTORY_PAGE_SIZE);
      return buildMemberProfile({
        guild: interaction.guild,
        member,
        history,
        invites,
        showReasons,
        page,
        pageSize: INFO_HISTORY_PAGE_SIZE,
      });
    },
  });
}
