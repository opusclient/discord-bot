// Direct-message notices sent to members before enforced actions.
import { getGuildConfig } from '../config.js';
import type { Guild, GuildMember, User } from 'discord.js';
import { COLORS } from '../constants.js';
import { baseEmbed } from '../utils/embeds.js';

// DM before an enforced kick: explains the automatic action and offers a
// rejoin link. Resolves to false when the DM could not be delivered.
export async function sendKickNotice({
  member,
  guild,
  caseNumber,
  mutedPerm = false,
  muteCaseNumber = null,
  reason = null,
}: {
  member: GuildMember | User;
  guild: Guild;
  caseNumber: number;
  mutedPerm?: boolean;
  muteCaseNumber?: number | null;
  reason?: string | null;
}) {
  const rejoinUrl = String(getGuildConfig(guild.id).doNotType?.rejoinUrl ?? '').trim();
  const actionLine = mutedPerm
    ? `You were automatically **kicked and permanently muted** in **${guild.name}** for posting in the do-not-type honeypot channel (` +
      `${muteCaseNumber ? `Mute Case #${muteCaseNumber}, ` : ''}Kick Case #${caseNumber}).`
    : `You were automatically kicked from **${guild.name}** for posting in the do-not-type channel (Case #${caseNumber}).`;
  const description = [
    actionLine,
    reason ? `**Reason:** ${reason}` : null,
    'That channel is a restricted security trap used to catch compromised or scripted accounts — messages posted there are never allowed.',
    '',
    rejoinUrl
      ? `If this happened in error, secure your Discord account first, rejoin using ${rejoinUrl}, and open an appeal ticket in Support.`
      : 'If this happened in error, secure your Discord account first, rejoin the server, and open an appeal ticket in Support.',
  ].filter((line) => line !== null).join('\n');

  const embed = baseEmbed(COLORS.warn)
    .setTitle('Kick Notice')
    .setDescription(description)
    .setFooter({ text: guild.name });

  const user = 'user' in member ? member.user : member;
  try {
    await user.send({ embeds: [embed], allowedMentions: { users: [] } });
    return true;
  } catch (err) {
    console.error('[notices] Kick notice DM failed:', (err instanceof Error ? err.message : String(err)));
    return false;
  }
}
