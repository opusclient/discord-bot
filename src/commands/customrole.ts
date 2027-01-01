import { PermissionFlagsBits, SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import type { ChatInputCommandInteraction, Role } from 'discord.js';
import {
  buildAuditEmbed,
  buildV2Payload,
  errorPayload,
  infoPayload,
  quoteLine,
  successPayload,
  withVisibility,
} from '../utils/embeds.js';
import { visibilityFlags } from '../utils/visibility.js';
import { sendModLog } from '../services/log.js';
import { isManagerPlus } from '../services/teamManagement.js';
import {
  customRoleNameExists,
  getCustomRole,
  listCustomRoles,
  parseRoleColor,
  recordCustomRole,
  untrackCustomRole,
  validateCustomRoleName
} from '../services/customRoles.js';

export const data = new SlashCommandBuilder()
  .setName('customrole')
  .setDescription('Manage custom color roles')
  .addSubcommand(sub => sub
    .setName('create')
    .setDescription('Create a custom color role')
    .addStringOption(option => option.setName('name').setDescription('Name of the custom role').setMinLength(1).setMaxLength(100).setRequired(true))
    .addStringOption(option => option.setName('color').setDescription('Six-digit hex color, e.g. #7C3AED').setMinLength(6).setMaxLength(7).setRequired(true)))
  .addSubcommand(sub => sub
    .setName('delete')
    .setDescription('Permanently delete a tracked custom color role')
    .addRoleOption(option => option.setName('role').setDescription('Existing custom role to delete').setRequired(true))
    .addBooleanOption(option => option.setName('confirm').setDescription('Confirm permanent deletion, including removal from all members').setRequired(true)))
  .addSubcommand(sub => sub
    .setName('list')
    .setDescription('List custom color roles managed by Opus System')
    .addIntegerOption(option => option.setName('page').setDescription('Page number').setMinValue(1)));

async function logChange(interaction: ChatInputCommandInteraction<'cached'>, title: string, roleId: string, roleName: string, color: string) {
  await sendModLog(interaction.guild, buildAuditEmbed({
    title,
    description: [
      'Role: ' + escapeMarkdown(roleName),
      'Role ID: `' + roleId + '`',
      'Color: `' + color + '`',
      'Actor ID: `' + interaction.user.id + '`'
    ].join('\n')
  }));
}

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  const replyErr = (text: string) => interaction.editReply(withVisibility(errorPayload(text), extraFlags));
  await interaction.deferReply({ flags: extraFlags });
  if (!isManagerPlus(interaction)) {
    return replyErr('Only Founder or Community Manager can manage custom color roles.');
  }

  const mode = interaction.options.getSubcommand();
  if (mode === 'list') {
    const requested = interaction.options.getInteger('page') ?? 1;
    const result = listCustomRoles(interaction.guildId, { page: requested });
    if (requested > result.pages) {
      return replyErr('There are only ' + result.pages + ' page(s) of custom roles.');
    }
    if (!result.total) {
      return interaction.editReply(withVisibility(infoPayload('Custom roles', 'No custom color roles have been created yet.'), extraFlags));
    }
    const entries = result.roles.map((row, index) => {
      const role = interaction.guild.roles.cache.get(row.role_id);
      const color = '#' + Number(row.color).toString(16).toUpperCase().padStart(6, '0');
      const num = String((result.page - 1) * 10 + index + 1).padStart(2, '0');
      const label = role ? escapeMarkdown(role.name) : escapeMarkdown(row.role_name);
      return [
        `**${num}  ${label}**`,
        quoteLine('Color', `\`${color}\`  ·  **ID:** \`${row.role_id}\`${role ? '' : '  ·  *Missing from server*'}`),
      ].join('\n');
    });
    return interaction.editReply(withVisibility(
      buildV2Payload({
        eyebrow: 'OPUS CLIENT  ·  CUSTOM ROLES',
        title: `Custom Roles  ·  Page ${result.page}/${result.pages}`,
        subtitle: `**${result.total}** tracked custom role(s)`,
        blocks: entries,
        footer: 'Roles are not hoisted or publicly mentionable',
      }),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
  }

  const me = interaction.guild.members.me ?? await interaction.guild.members.fetchMe().catch(() => null);
  if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return replyErr('Opus System needs Manage Roles to perform this action.');
  }

  if (mode === 'create') {
    const parsedName = validateCustomRoleName(interaction.options.getString('name', true));
    if (!parsedName.value) return replyErr(parsedName.error ?? 'Invalid role name.');
    const color = parseRoleColor(interaction.options.getString('color', true));
    if (color.value === undefined) return replyErr(color.error ?? 'Invalid role color.');
    const name = parsedName.value;

    if (customRoleNameExists(interaction.guildId, name) ||
        interaction.guild.roles.cache.some(role => role.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      return replyErr('A role with this name already exists. Choose a unique name.');
    }

    const role = await interaction.guild.roles.create({
      name,
      color: color.value,
      permissions: 0n,
      hoist: false,
      mentionable: false,
      reason: 'Custom color role created by ' + interaction.user.id
    });
    try {
      recordCustomRole({
        guildId: interaction.guildId,
        roleId: role.id,
        name: role.name,
        color: color.value,
        createdBy: interaction.user.id
      });
    } catch (error) {
      await role.delete('Rollback untracked custom color role').catch(() => null);
      throw error;
    }
    await logChange(interaction, 'Custom role created', role.id, role.name, color.hex);
    return interaction.editReply(withVisibility(
      successPayload(
        [
          `Created **${escapeMarkdown(role.name)}**`,
          `**Color:** \`${color.hex}\``,
          `**Role ID:** \`${role.id}\``,
          '**Flags:** Display separately `Off`  ·  Mentionable `Off`  ·  Permissions `None`',
        ].join('\n'),
        'Custom role created',
        { color: color.value },
      ),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
  }

  if (mode === 'delete') {
    if (!interaction.options.getBoolean('confirm', true)) {
      return replyErr('Deletion cancelled. Set `confirm: true` only when you want to permanently remove the role.');
    }
    const role = interaction.options.getRole('role', true) as Role;
    const tracked = getCustomRole(interaction.guildId, role.id);
    if (!tracked) {
      return replyErr('This role is not registered as a custom color role. Staff, system and other roles are protected.');
    }
    if (role.managed || role.id === interaction.guildId || role.position >= me.roles.highest.position) {
      return replyErr('The bot cannot delete this role due to role hierarchy or Discord restrictions.');
    }
    if (interaction.user.id !== interaction.guild.ownerId &&
        role.position >= interaction.member.roles.highest.position) {
      return replyErr('You cannot delete a role at or above your own role hierarchy.');
    }
    const label = role.name;
    const color = '#' + Number(tracked.color).toString(16).toUpperCase().padStart(6, '0');
    await role.delete('Custom color role deleted by ' + interaction.user.id);
    untrackCustomRole(interaction.guildId, role.id);
    await logChange(interaction, 'Custom role deleted', role.id, label, color);
    return interaction.editReply(withVisibility(
      successPayload(
        `Deleted custom role **${escapeMarkdown(label)}** (\`${role.id}\`)\nThe role was removed from every member who held it.`,
        'Custom role deleted',
      ),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
  }

  return replyErr('Unsupported custom role operation.');
}
