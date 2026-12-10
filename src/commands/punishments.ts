import type { ChatInputCommandInteraction, Client, GuildMember } from 'discord.js';
import { withAuthorizedRoleMutation } from '../services/roleIntegrity.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import { getGuildConfig } from '../config.js';
import {
  clearCaseRecord,
  clearUserCaseHistory,
  getActiveCases,
  getCaseByNumber,
  listVisibleCases,
} from '../db.js';
import type { CaseRecord } from '../db.js';
import { isMemberTimedOut } from '../services/mutes.js';
import { sendBlacklistLog, sendModLog } from '../services/log.js';
import { cancelCaseTimer } from '../services/scheduler.js';
import { executeHistory, TYPE_CHOICES } from '../services/historyCommand.js';
import {
  buildAuditEmbed,
  buildV2Payload,
  errorPayload,
  infoPayload,
  quoteLine,
  ts,
  withVisibility,
} from '../utils/embeds.js';
import { COLORS, TYPE_META } from '../constants.js';
import { canModerateMember, ensureBotPermissions, ensureModerator } from '../utils/permissions.js';

const CLEAR_TYPE_CHOICES = [
  { name: 'Warning', value: 'warn' },
  { name: 'Mute', value: 'mute' },
  { name: 'Timeout', value: 'timeout' },
  { name: 'Ban', value: 'ban' },
  { name: 'Blacklist', value: 'blacklisted' },
];

export const data = new SlashCommandBuilder()
  .setName('punishments')
  .setDescription('View punishment records and clear cases or punishment history')
  .addSubcommand(s => s.setName('view').setDescription('View all cases, including warnings and blacklist records')
    .addUserOption(o => o.setName('user').setDescription('User to inspect (omit for yourself)'))
    .addStringOption(o => o.setName('type').setDescription('Filter case type').addChoices(...TYPE_CHOICES)))
  .addSubcommand(s => s.setName('clear').setDescription('Clear one case by ID, or clear all punishment history for a user')
    .addIntegerOption(o => o.setName('caseid').setDescription('Case number to clear (omit to clear all history for a user)').setMinValue(1))
    .addUserOption(o => o.setName('user').setDescription('User whose punishment history should be cleared when caseid is omitted'))
    .addStringOption(o => o.setName('type').setDescription('Expected case type (single case) or type filter (history clear)').addChoices(...CLEAR_TYPE_CHOICES))
    .addStringOption(o => o.setName('reason').setDescription('Reason for clearing').setMaxLength(500)));

async function liftActiveEnforcements(
  interaction: ChatInputCommandInteraction<'cached'>,
  userId: string,
  targetMember: GuildMember | null,
  cases: CaseRecord[],
  auditReason: string,
): Promise<{ ok: true; lifted: string[] } | { ok: false }> {
  const activeCases = cases.filter(c => c.status === 'active');
  const activeMutes = activeCases.filter(c => c.type === 'mute');
  const activeTimeouts = activeCases.filter(c => c.type === 'timeout');
  const activeBans = activeCases.filter(c => c.type === 'ban');
  const lifted: string[] = [];

  if (activeMutes.length) {
    if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ManageRoles, 'Manage Roles'))) {
      return { ok: false };
    }
    const member = targetMember ?? await interaction.guild.members.fetch(userId).catch(() => null);
    const muteRoleId = getGuildConfig(interaction.guildId).muteRoleId;
    if (member && muteRoleId && member.roles.cache.has(muteRoleId)) {
      await withAuthorizedRoleMutation(member, {
        action: 'remove',
        roles: muteRoleId,
        reason: auditReason.slice(0, 512),
        actorId: interaction.user.id,
      });
      lifted.push('Mute role removed');
    }
  }

  if (activeTimeouts.length) {
    if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.ModerateMembers, 'Moderate Members'))) {
      return { ok: false };
    }
    const member = targetMember ?? await interaction.guild.members.fetch(userId).catch(() => null);
    if (member && isMemberTimedOut(member)) {
      await member.timeout(null, auditReason.slice(0, 512));
      lifted.push('Native timeout removed');
    }
  }

  if (activeBans.length) {
    if (!(await ensureBotPermissions(interaction, PermissionsBitField.Flags.BanMembers, 'Ban Members'))) {
      return { ok: false };
    }
    const existingBan = await interaction.guild.bans.fetch(userId).catch(() => null);
    if (existingBan) {
      await interaction.guild.bans.remove(userId, auditReason.slice(0, 512));
      lifted.push('Guild ban removed');
    }
  }

  for (const c of cases) cancelCaseTimer(c.id);
  const nonEnforcedActive = activeCases.filter(
    c => c.type !== 'mute' && c.type !== 'timeout' && c.type !== 'ban',
  ).length;
  if (nonEnforcedActive > 0) {
    lifted.push(`${nonEnforcedActive} active record(s) deactivated`);
  }
  return { ok: true, lifted };
}

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  if (interaction.options.getSubcommand() === 'view') {
    await executeHistory(interaction, client);
    return;
  }

  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });
  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageGuild, 'Manage Server', { modRoleAllowed: false }))) return;

  const number = interaction.options.getInteger('caseid');
  const targetUser = interaction.options.getUser('user');
  const expectedType = interaction.options.getString('type');
  const rawReason = interaction.options.getString('reason')?.trim() || null;

  if (number === null && !targetUser) {
    await interaction.editReply(withVisibility(
      errorPayload('Provide a `caseid` to clear one case, or select a `user` to clear their punishment history.'),
      extraFlags,
    ));
    return;
  }

  // Single-case clear mode
  if (number !== null) {
    const caseRow = getCaseByNumber(interaction.guildId, number);
    if (!caseRow || caseRow.hidden) {
      await interaction.editReply(withVisibility(errorPayload('No visible case exists with that number.'), extraFlags));
      return;
    }
    if (targetUser && caseRow.user_id !== targetUser.id) {
      await interaction.editReply(withVisibility(
        errorPayload(`Case #${number} belongs to <@${caseRow.user_id}>, not <@${targetUser.id}>.`),
        extraFlags,
      ));
      return;
    }
    if (expectedType && expectedType !== caseRow.type) {
      await interaction.editReply(withVisibility(
        errorPayload(`Case type mismatch: Case #${number} is \`${caseRow.type}\`.`),
        extraFlags,
      ));
      return;
    }
    const targetMember = await interaction.guild.members.fetch(caseRow.user_id).catch(() => null);
    if (targetMember && !(await canModerateMember(interaction, targetMember))) return;

    const reason = rawReason || `Case #${number} cleared by staff`;
    if (caseRow.status === 'active' && (caseRow.type === 'mute' || caseRow.type === 'timeout' || caseRow.type === 'ban')) {
      const activeSameType = getActiveCases(interaction.guildId, caseRow.user_id, caseRow.type);
      if (activeSameType.length !== 1) {
        await interaction.editReply(withVisibility(
          errorPayload('Multiple active cases of this type exist. Resolve them individually or clear all history for this user.'),
          extraFlags,
        ));
        return;
      }
    }

    try {
      const enforcement = await liftActiveEnforcements(
        interaction,
        caseRow.user_id,
        targetMember,
        [caseRow],
        `Clear Case #${number} by ${interaction.user.tag}: ${reason}`,
      );
      if (!enforcement.ok) return;

      clearCaseRecord(caseRow.id);

      const meta = TYPE_META[caseRow.type as keyof typeof TYPE_META] ?? TYPE_META.note;
      const auditEmbed = buildAuditEmbed({
        title: `Case #${number} Cleared from History`,
        description: [
          quoteLine('Target', `<@${caseRow.user_id}> (\`${caseRow.user_id}\`)`),
          quoteLine('Type', meta.label),
          quoteLine('Authorized by', `<@${interaction.user.id}>`),
          quoteLine('Reason', reason),
          enforcement.lifted.length ? quoteLine('Actions', enforcement.lifted.join(', ')) : null,
        ].filter(Boolean).join('\n'),
        color: COLORS.audit,
      });
      if (caseRow.type === 'blacklisted') {
        await sendBlacklistLog(interaction.guild, auditEmbed);
      } else {
        await sendModLog(interaction.guild, auditEmbed);
      }

      const lines = [
        quoteLine('Target', `<@${caseRow.user_id}>`),
        quoteLine('Type', `${meta.label} (\`#${number}\`)`),
        quoteLine('Status', 'Removed from punishment history'),
        enforcement.lifted.length ? quoteLine('Enforcement', enforcement.lifted.join(', ')) : null,
        quoteLine('Reason', reason),
      ].filter(Boolean) as string[];

      await interaction.editReply(withVisibility(
        buildV2Payload({
          color: COLORS.success,
          eyebrow: 'OPUS CLIENT  ·  CASE MANAGEMENT',
          title: `Case #${number} Cleared`,
          subtitle: `Removed from <@${caseRow.user_id}>'s punishment history.`,
          blocks: [lines.join('\n')],
          footer: `Cleared by ${escapeMarkdown(interaction.user.tag)}  ·  ${ts(Date.now(), 'f')}`,
        }),
        extraFlags,
      ) as Parameters<typeof interaction.editReply>[0]);
    } catch (error) {
      await interaction.editReply(withVisibility(
        errorPayload(`Could not clear Case #${number}: ${error instanceof Error ? error.message : String(error)}`),
        extraFlags,
      ));
    }
    return;
  }

  // Bulk user punishment history clear mode
  const user = targetUser!;
  const targetMember = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (targetMember && !(await canModerateMember(interaction, targetMember))) return;

  const cases = listVisibleCases({ guildId: interaction.guildId, userId: user.id, type: expectedType });
  if (!cases.length) {
    const scopeText = expectedType
      ? `No visible \`${expectedType}\` records found for <@${user.id}>.`
      : `No visible punishment history found for <@${user.id}>.`;
    await interaction.editReply(withVisibility(
      infoPayload('Punishments History', scopeText),
      extraFlags,
    ));
    return;
  }

  const reason = rawReason || `Punishment history cleared by ${interaction.user.tag}`;
  try {
    const enforcement = await liftActiveEnforcements(
      interaction,
      user.id,
      targetMember,
      cases,
      `Clear punishment history for ${user.id} by ${interaction.user.tag}: ${reason}`,
    );
    if (!enforcement.ok) return;

    const clearedCount = clearUserCaseHistory(interaction.guildId, user.id, expectedType);
    const scopeLabel = expectedType
      ? (TYPE_META[expectedType as keyof typeof TYPE_META]?.label ?? expectedType)
      : 'All types';

    const auditEmbed = buildAuditEmbed({
      title: 'Punishment History Cleared',
      description: [
        quoteLine('Target', `<@${user.id}> (\`${user.id}\`)`),
        quoteLine('Scope', scopeLabel),
        quoteLine('Records cleared', `**${clearedCount}**`),
        quoteLine('Authorized by', `<@${interaction.user.id}>`),
        quoteLine('Reason', reason),
        enforcement.lifted.length ? quoteLine('Enforcement', enforcement.lifted.join(', ')) : null,
      ].filter(Boolean).join('\n'),
      color: COLORS.audit,
    });
    await sendModLog(interaction.guild, auditEmbed);

    const blocks = [
      [
        quoteLine('Target', `<@${user.id}> (\`${user.id}\`)`),
        quoteLine('Scope', scopeLabel),
        quoteLine('Records cleared', `**${clearedCount}** case(s) hidden from \`/punishments view\``),
        enforcement.lifted.length ? quoteLine('Enforcement', enforcement.lifted.join(', ')) : null,
        quoteLine('Reason', reason),
      ].filter(Boolean).join('\n'),
    ];

    await interaction.editReply(withVisibility(
      buildV2Payload({
        color: COLORS.success,
        eyebrow: 'OPUS CLIENT  ·  CASE MANAGEMENT',
        title: 'Punishment History Cleared',
        subtitle: `Cleared **${clearedCount}** record(s) for <@${user.id}>.`,
        thumbnailUrl: user.displayAvatarURL?.({ extension: 'png', size: 128 }) ?? null,
        blocks,
        footer: `Cleared by ${escapeMarkdown(interaction.user.tag)}  ·  ${ts(Date.now(), 'f')}`,
      }),
      extraFlags,
    ) as Parameters<typeof interaction.editReply>[0]);
  } catch (error) {
    await interaction.editReply(withVisibility(
      errorPayload(`Could not clear punishment history: ${error instanceof Error ? error.message : String(error)}`),
      extraFlags,
    ));
  }
}
