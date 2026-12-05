import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { addToTicket, getTicketForChannel, isTicketStaff } from '../services/tickets.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  const replyErr = (msg: string) => interaction.reply(withVisibility(errorPayload(msg), extraFlags) as Parameters<typeof interaction.reply>[0]);
  const replyOk = (msg: string) => interaction.reply(withVisibility(successPayload(msg, 'Access granted'), extraFlags) as Parameters<typeof interaction.reply>[0]);

  const user = interaction.options.getUser('user');
  const role = interaction.options.getRole('role');
  if (!user && !role) {
    return replyErr('Pick a `user` or a `role` to add (at least one).');
  }
  if (user?.bot) {
    return replyErr('Bot accounts cannot be added to tickets.');
  }

  const ticket = getTicketForChannel(interaction.guildId, interaction.channelId);
  if (!ticket) {
    return replyErr('This channel is not an open ticket.');
  }
  if (!isTicketStaff(interaction.member)) {
    return replyErr('Only ticket staff can add people to this ticket.');
  }

  if (user) {
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    if (!member) {
      return replyErr('That user is not in this server.');
    }
    const result = await addToTicket(interaction.guild, ticket, member, interaction.member);
    if (result?.error) return replyErr(result.error);
    return replyOk(`<@${user.id}> now has access to this ticket.`);
  }

  if (!role) return replyErr('Select a role.');
  const result = await addToTicket(interaction.guild, ticket, role, interaction.member);
  if (result?.error) return replyErr(result.error);
  return replyOk(`The role <@&${role.id}> now has access to this ticket.`);
}
