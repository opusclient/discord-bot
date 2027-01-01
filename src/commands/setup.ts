import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { getGuildConfig } from '../config.js';
import { ensureMuteRole, applyMuteOverwritesAll } from '../services/mutes.js';
import { successPayload, withVisibility } from '../utils/embeds.js';
import { ensureBotPermissions, ensureBotController } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('setup')
  .setDescription('Inspect setup ownership; managed servers are configured through Opus System Admin MCP');

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureBotController(interaction))) return;
  if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) return;

  const cfg = getGuildConfig(interaction.guildId);
  if (cfg.serverManagedByOpusManager) {
    await interaction.editReply(withVisibility(
      successPayload(
        'Server roles, categories and permissions are managed by Opus System Admin MCP.\nUse `/install` to refresh Opus System panels without changing server permissions.',
        'Server configuration is externally managed',
      ),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
    return;
  }

  const guild = interaction.guild;
  const role = await ensureMuteRole(guild, { reason: `Setup by ${interaction.user.tag}` });
  if (!role) throw new Error('Muted role is unavailable');
  const { ok, failed } = await applyMuteOverwritesAll(guild, role);

  const lines = [
    'Restrictions synchronized across channels.',
    `**Muted role:** <@&${role.id}>`,
    `**Channels updated:** **${ok}**${failed ? ` (${failed} failed)` : ''}`,
    cfg.modLogChannelId
      ? `**Mod log channel:** <#${cfg.modLogChannelId}>`
      : '**Mod log channel:** Not set (add `modLogChannelId` to `config.json`)',
    'New channels are automatically restricted. If the Muted role is deleted, the bot recreates it on the next mute.',
  ];
  if (failed) {
    lines.push('Some channels failed — make sure the bot has **Manage Roles** and its role is above the Muted role.');
  }

  await interaction.editReply(withVisibility(
    successPayload(lines.join('\n'), 'Setup complete'),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
