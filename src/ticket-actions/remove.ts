import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { getTicketForChannel, isTicketStaff, removeFromTicket } from '../services/tickets.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  const replyErr = (msg: string) => interaction.reply(withVisibility(errorPayload(msg), extraFlags) as Parameters<typeof interaction.reply>[0]);
  const replyOk = (msg: string) => interaction.reply(withVisibility(successPayload(msg, 'Access revoked'), extraFlags) as Parameters<typeof interaction.reply>[0]);

  const user = interaction.options.getUser('user');
  const role = interaction.options.getRole('role');
  if (!user && !role) {
    return replyErr('Pick a `user` or a `role` to remove (at least one).');
  }

  const ticket = getTicketForChannel(interaction.guildId, interaction.channelId);
  if (!ticket) {
    return replyErr('This channel is not an open ticket.');
  }
  if (!isTicketStaff(interaction.member)) {
    return replyErr('Only ticket staff can remove access from this ticket.');
  }

  if (user) {
    if (user.id === ticket.owner_id) {
      return replyErr('The ticket owner cannot be removed from their own ticket.');
    }
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    const result = await removeFromTicket(interaction.guild, ticket, member ?? user, interaction.member);
    if (result?.error) return replyErr(result.error);
    return replyOk(`<@${user.id}> no longer has access to this ticket.`);
  }

  if (!role) return replyErr('Select a role.');
  const result = await removeFromTicket(interaction.guild, ticket, role, interaction.member);
  if (result?.error) return replyErr(result.error);
  return replyOk(`The role <@&${role.id}> no longer has access to this ticket.`);
}
