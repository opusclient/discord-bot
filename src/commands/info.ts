import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { SlashCommandBuilder } from 'discord.js';
import { getTeamRoleHistory } from '../services/teamRoleHistory.js';
import { getInviteStats } from '../services/inviteHistory.js';
import { buildMemberProfile } from '../services/memberProfile.js';
import { isModerator } from '../utils/permissions.js';
import { visibilityFlags } from '../utils/visibility.js';
import { errorPayload, withVisibility } from '../utils/embeds.js';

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
  const history = getTeamRoleHistory(interaction.guildId, target.id, 5);
  const invites = getInviteStats(interaction.guildId, target.id);
  const showReasons = extraFlags !== 0 && isModerator(interaction.member);
  const payload = buildMemberProfile({
    guild: interaction.guild,
    member,
    history,
    invites,
    showReasons
  });
  await interaction.editReply(withVisibility(payload, extraFlags) as Parameters<typeof interaction.editReply>[0]);
}
