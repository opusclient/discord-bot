import { escapeMarkdown } from 'discord.js';
import type { Guild, GuildMember } from 'discord.js';
import { COLORS } from '../constants.js';
import { config, getCloudflareEmailConfig, hasSupremeAuthority } from '../config.js';
import {
  createEmailAccount,
  deleteEmailAccount,
  findEmailAccountByDestination,
  getEmailAccountByEmail,
  getEmailAccountByUser,
  listCloudflareRuleMirror,
  listEmailAccounts,
  listPendingEmailAccounts,
  recordEmailAuditLog,
  replaceCloudflareRuleMirror,
  updateEmailAccount,
} from '../db.js';
import type { EmailAccountRecord, EmailAuditEventType, EmailLifecycleStatus } from '../db.js';
import { buildAuditEmbed, quoteLine } from '../utils/embeds.js';
import { sendChannelLog } from './log.js';
import { isMemberUnderAuthorityReview } from './roleIntegrity.js';
import {
  CloudflareApiError,
  createCloudflareEmailClient,
  extractRuleActionType,
  extractRuleForwardEmail,
  extractRuleSourceEmail,
  ruleMatchesSource,
  ruleTargetsDestination,
} from './cloudflareEmail.js';
import type { CloudflareEmailClient, CloudflareRoutingRule } from './cloudflareEmail.js';

const OPUS_RULE_PREFIX = 'Opus System:';
const RESERVED_ALIASES = new Set([
  'postmaster',
  'abuse',
  'hostmaster',
  'webmaster',
  'mailer-daemon',
  'noreply',
  'no-reply',
]);

const emailLocks = new Map<string, Promise<unknown>>();
let overrideClient: CloudflareEmailClient | null = null;
const defaultClient = createCloudflareEmailClient();

export function setCloudflareEmailClientForTests(client: CloudflareEmailClient | null): void {
  overrideClient = client;
}

export function getCloudflareClient(): CloudflareEmailClient {
  return overrideClient ?? defaultClient;
}

export function isCloudflareEmailReady(): boolean {
  return getCloudflareClient().isConfigured();
}

export async function withEmailLock<T>(guildId: string, userId: string, work: () => Promise<T>): Promise<T> {
  const key = `${guildId}:${userId}`;
  const prev = emailLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(work);
  emailLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (emailLocks.get(key) === next) emailLocks.delete(key);
  }
}

export function emailDomain(): string {
  return getCloudflareEmailConfig().domain || 'opusclient.com';
}

export function isManagedDomainEmail(email: string | null | undefined, domain: string = emailDomain()): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const at = normalized.indexOf('@');
  return at > 0 && normalized.slice(at + 1) === domain.toLowerCase();
}

export function normalizeAliasInput(rawAlias: string): { alias: string; email: string } | { error: string } {
  const domain = emailDomain();
  const trimmed = rawAlias.trim().toLowerCase();
  if (!trimmed) return { error: 'Provide an email alias.' };

  let local = trimmed;
  if (local.includes('@')) {
    const suffix = `@${domain}`;
    if (!local.endsWith(suffix)) {
      return { error: `Only aliases under \`@${domain}\` are allowed.` };
    }
    local = local.slice(0, -suffix.length);
  }

  if (local.includes('..') || !/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/.test(local)) {
    return {
      error: 'Invalid alias format. Use 1-64 lowercase letters, digits, `.`, `_`, or `-` (no consecutive dots).',
    };
  }
  if (RESERVED_ALIASES.has(local)) {
    return { error: `The alias \`${local}\` is reserved for system use.` };
  }
  return { alias: local, email: `${local}@${domain}` };
}

export function normalizePersonalEmail(rawEmail: string): { email: string } | { error: string } {
  const normalized = rawEmail.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || /\s/.test(normalized)) {
    return { error: 'Enter a valid personal email address without spaces.' };
  }
  const parts = normalized.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[^\s@]+@[^\s@.]+\.[^\s@]{2,}$/.test(normalized)) {
    return { error: 'Enter a valid personal email address (example: `name@gmail.com`).' };
  }
  const domain = emailDomain();
  const targetHost = parts[1];
  if (targetHost === domain || targetHost.endsWith(`.${domain}`)) {
    return { error: `You cannot forward \`@${domain}\` mail to another \`@${domain}\` address.` };
  }
  return { email: normalized };
}

export function maskEmailAddress(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0) return '***';
  const local = trimmed.slice(0, atIndex);
  const host = trimmed.slice(atIndex + 1);
  const maskedLocal = (local.length <= 2 ? local[0] : local.slice(0, 2)) + '***';
  const dotIndex = host.lastIndexOf('.');
  if (dotIndex <= 0) return `${maskedLocal}@${host[0] || '*'}***`;
  const hostName = host.slice(0, dotIndex);
  const tld = host.slice(dotIndex);
  return `${maskedLocal}@${hostName[0] || '*'}***${tld}`;
}

/**
 * Returns whether the member has Email Management authority.
 *
 * Stage 1 policy: Founder, Manager, and Principal Engineer manage emails across both
 * Staff and Development teams. Delegated management roles (`staffManagementRoleId` and
 * `developmentManagementRoleId`) are intentionally excluded until organizational scaling.
 */
export function isEmailManager(member: GuildMember | null | undefined, guild: { ownerId: string }): boolean {
  if (!member) return false;
  if (member.id === guild.ownerId || hasSupremeAuthority(member, config.guildId)) return true;
  const branches = config.roleBranches;
  if (!branches) return false;
  const managerRoleIds = [
    branches.founder || branches.staff?.[0],
    branches.manager || branches.staff?.[1],
    branches.principal || branches.development?.[0],
  ].filter(Boolean);
  return managerRoleIds.some((id) => member.roles.cache.has(id));
}

export function isEligibleTeamMember(member: GuildMember | null | undefined, guild: { ownerId: string }): boolean {
  if (!member || member.user?.bot) return false;
  if (member.id === guild.ownerId || hasSupremeAuthority(member, config.guildId)) return true;
  const branches = config.roleBranches;
  if (!branches) return false;
  const eligibleIds = [
    ...(branches.staff ?? []),
    ...(branches.development ?? []),
    ...(branches.specialties ?? []),
    branches.founder,
    branches.manager,
    branches.principal,
    branches.developer,
  ].filter(Boolean);
  return eligibleIds.some((id) => member.roles.cache.has(id));
}

function resolveEmailAuditChannelId(): string {
  return config.email?.logChannelId || config.auditLogChannelId || config.modLogChannelId || '';
}

function buildRuleName(sourceEmail: string, userId: string): string {
  return `${OPUS_RULE_PREFIX} ${sourceEmail} (${userId})`;
}

export function parseOpusRuleMetadata(ruleName: string | null | undefined): { email: string; userId: string } | null {
  const match = /^Opus System:\s*([^\s@]+@[^\s@]+)\s+\((\d{17,20})\)$/.exec(String(ruleName || '').trim());
  if (!match) return null;
  return { email: match[1].toLowerCase(), userId: match[2] };
}

function isRuleOwnedByOpus(rule: { id: string; name: string }, account: EmailAccountRecord | null, userId: string): boolean {
  if (account?.cf_rule_id && rule.id === account.cf_rule_id) return true;
  return rule.name.startsWith(OPUS_RULE_PREFIX) && rule.name.includes(`(${userId})`);
}

async function writeEmailAudit({
  guild,
  eventType,
  actorId,
  targetId,
  email,
  previousEmail = null,
  destinationMasked = null,
  result,
  detail = null,
}: {
  guild: Guild;
  eventType: EmailAuditEventType;
  actorId: string;
  targetId: string;
  email: string;
  previousEmail?: string | null;
  destinationMasked?: string | null;
  result: string;
  detail?: string | null;
}): Promise<void> {
  const createdAt = Date.now();
  recordEmailAuditLog({
    guildId: guild.id,
    eventType,
    actorId,
    targetId,
    email,
    previousEmail,
    destinationMasked,
    result,
    detail,
    createdAt,
  });

  const channelId = resolveEmailAuditChannelId();
  if (!channelId) return;

  const lines = [
    quoteLine('Event', `\`${eventType}\``),
    quoteLine('Actor', actorId === 'system' ? 'Opus System (Automatic)' : `<@${actorId}> (\`${actorId}\`)`),
    quoteLine('Member', `<@${targetId}> (\`${targetId}\`)`),
    quoteLine('Opus Email', `\`${email}\``),
    previousEmail ? quoteLine('Previous Email', `\`${previousEmail}\``) : null,
    destinationMasked ? quoteLine('Personal Email', `\`${destinationMasked}\``) : null,
    quoteLine('Result', result),
    detail ? quoteLine('Detail', escapeMarkdown(detail)) : null,
  ].filter(Boolean) as string[];

  const embed = buildAuditEmbed({
    title: `Email Audit · ${eventType}`,
    description: lines.join('\n'),
    color: COLORS.audit,
  });

  await sendChannelLog(guild, channelId, embed).catch(() => {});
}

async function cleanupUnusedDestinationAddress(
  cf: CloudflareEmailClient,
  guildId: string,
  destinationEmail: string | null,
  destinationId: string | null,
  excludeUserId: string | null,
): Promise<void> {
  if (!destinationEmail || !destinationId) return;
  if (findEmailAccountByDestination(guildId, destinationEmail, excludeUserId)) return;

  try {
    const rules = await cf.listRoutingRules();
    if (rules.some((rule) => ruleTargetsDestination(rule, destinationEmail))) return;
    await cf.deleteDestinationAddress(destinationId);
  } catch (error) {
    console.warn(
      '[email] Could not clean up unused destination address:',
      maskEmailAddress(destinationEmail),
      error instanceof Error ? error.message : String(error),
    );
  }
}

function assertCloudflareConfigured(cf: CloudflareEmailClient): { ok: true } | { ok: false; error: string } {
  const missing = cf.missingConfig();
  if (missing.length) {
    return {
      ok: false,
      error: `Cloudflare Email Routing is not configured on this bot yet (missing environment variable(s): \`${missing.join('`, `')}\`).`,
    };
  }
  return { ok: true };
}

function formatCloudflareFailure(prefix: string, error: unknown): string {
  if (error instanceof CloudflareApiError) return `${prefix}: ${error.message}`;
  return `${prefix}: ${error instanceof Error ? error.message : String(error)}`;
}

async function ensureManagedRuleForAccount(
  cf: CloudflareEmailClient,
  account: EmailAccountRecord,
  sourceEmail: string,
  destinationEmail: string | null,
  enabled: boolean,
): Promise<string> {
  const useForward = Boolean(destinationEmail);
  const ruleInput = {
    name: buildRuleName(sourceEmail, account.user_id),
    sourceEmail,
    destinationEmail,
    actionType: useForward ? ('forward' as const) : ('drop' as const),
    enabled: useForward ? enabled : false,
  };

  if (account.cf_rule_id && sourceEmail === account.email) {
    const existing = await cf.getRoutingRule(account.cf_rule_id);
    if (existing && (isRuleOwnedByOpus(existing, account, account.user_id) || ruleMatchesSource(existing, sourceEmail))) {
      const updated = await cf.updateRoutingRule(existing.id, ruleInput);
      return updated.id;
    }
  }

  const conflicting = await cf.findRoutingRuleByEmail(sourceEmail);
  if (conflicting) {
    if (isRuleOwnedByOpus(conflicting, account, account.user_id)) {
      const updated = await cf.updateRoutingRule(conflicting.id, ruleInput);
      return updated.id;
    }
    throw new Error(`A Cloudflare routing rule outside Opus System already exists for \`${sourceEmail}\`.`);
  }

  const created = await cf.createRoutingRule(ruleInput);
  return created.id;
}

export type EmailServiceOutcome<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

export async function assignMemberEmail({
  guild,
  actorId,
  targetMember,
  rawAlias,
  reason = null,
  adopt = false,
}: {
  guild: Guild;
  actorId: string;
  targetMember: GuildMember | null;
  rawAlias: string;
  reason?: string | null;
  adopt?: boolean;
}): Promise<EmailServiceOutcome<{ account: EmailAccountRecord; adopted: boolean }>> {
  if (!targetMember) {
    return { ok: false, error: 'Target member must currently be in this server.' };
  }
  if (targetMember.user.bot) {
    return { ok: false, error: 'Bot accounts cannot be assigned an Opus Client email.' };
  }
  if (!isEligibleTeamMember(targetMember, guild)) {
    return { ok: false, error: `<@${targetMember.id}> does not belong to the Staff Team or Development Team.` };
  }

  const parsed = normalizeAliasInput(rawAlias);
  if ('error' in parsed) return { ok: false, error: parsed.error };

  const cf = getCloudflareClient();
  const cfgCheck = assertCloudflareConfigured(cf);
  if (!cfgCheck.ok) return cfgCheck;

  return withEmailLock(guild.id, targetMember.id, async () => {
    const existingForUser = getEmailAccountByUser(guild.id, targetMember.id);
    if (existingForUser) {
      return {
        ok: false,
        error: `<@${targetMember.id}> is already assigned \`${existingForUser.email}\` (status: \`${existingForUser.status}\`). Use \`/email rename\` or \`/email revoke\` instead.`,
      };
    }

    const existingByAlias = getEmailAccountByEmail(guild.id, parsed.email);
    if (existingByAlias) {
      return {
        ok: false,
        error: `\`${parsed.email}\` is already assigned to <@${existingByAlias.user_id}>.`,
      };
    }

    try {
      const existingRule = await cf.findRoutingRuleByEmail(parsed.email);
      if (existingRule) {
        const currentForward = extractRuleForwardEmail(existingRule);
        const ownedByTarget = isRuleOwnedByOpus(existingRule, null, targetMember.id);
        if (!adopt && !ownedByTarget) {
          const destHint = currentForward ? ` forwarding to \`${maskEmailAddress(currentForward)}\`` : '';
          return {
            ok: false,
            error: `A Cloudflare routing rule already exists for \`${parsed.email}\`${destHint}. Pass \`adopt: Yes\` in \`/email assign\` to bind that Cloudflare record to <@${targetMember.id}>.`,
          };
        }

        if (currentForward) {
          const conflictingOwner = findEmailAccountByDestination(guild.id, currentForward, targetMember.id);
          if (conflictingOwner) {
            return {
              ok: false,
              error: `Cloudflare rule \`${parsed.email}\` forwards to an address already held by <@${conflictingOwner.user_id}>.`,
            };
          }
        }

        const addr = currentForward ? await cf.findDestinationAddressByEmail(currentForward) : null;
        const isForward = extractRuleActionType(existingRule) === 'forward' && Boolean(currentForward);
        const updatedRule = await cf.updateRoutingRule(existingRule.id, {
          name: buildRuleName(parsed.email, targetMember.id),
          sourceEmail: parsed.email,
          destinationEmail: isForward ? currentForward : null,
          actionType: isForward ? 'forward' : 'drop',
          enabled: isForward ? existingRule.enabled : false,
        });

        const now = Date.now();
        const status: EmailLifecycleStatus = isForward && addr?.verified
          ? existingRule.enabled
            ? 'ACTIVE'
            : 'SUSPENDED'
          : isForward
            ? 'PENDING_VERIFICATION'
            : 'UNCLAIMED';

        const account = createEmailAccount({
          guildId: guild.id,
          userId: targetMember.id,
          alias: parsed.alias,
          email: parsed.email,
          assignedBy: actorId,
          assignedAt: now,
          destinationEmail: currentForward,
          cfDestinationId: addr?.id ?? null,
          cfRuleId: updatedRule.id,
          status,
          claimedAt: currentForward ? now : null,
          verifiedAt: addr?.verified ? now : null,
          activatedAt: status === 'ACTIVE' ? now : null,
        });

        await writeEmailAudit({
          guild,
          eventType: 'EMAIL_ASSIGNED',
          actorId,
          targetId: targetMember.id,
          email: parsed.email,
          destinationMasked: maskEmailAddress(currentForward),
          result: 'SUCCESS',
          detail: reason || `Adopted existing Cloudflare routing rule in ${status} state`,
        });

        if (status === 'ACTIVE') {
          await writeEmailAudit({
            guild,
            eventType: 'EMAIL_ACTIVATED',
            actorId,
            targetId: targetMember.id,
            email: parsed.email,
            destinationMasked: maskEmailAddress(currentForward),
            result: 'SUCCESS',
            detail: 'Existing verified Cloudflare routing linked directly to member',
          });
        }

        return { ok: true, account, adopted: true };
      }

      const createdRule = await cf.createRoutingRule({
        name: buildRuleName(parsed.email, targetMember.id),
        sourceEmail: parsed.email,
        actionType: 'drop',
        enabled: false,
      });

      const account = createEmailAccount({
        guildId: guild.id,
        userId: targetMember.id,
        alias: parsed.alias,
        email: parsed.email,
        assignedBy: actorId,
        cfRuleId: createdRule.id,
        status: 'UNCLAIMED',
      });

      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_ASSIGNED',
        actorId,
        targetId: targetMember.id,
        email: parsed.email,
        result: 'SUCCESS',
        detail: reason || 'Email provisioned in UNCLAIMED state and reserved on Cloudflare',
      });

      return { ok: true, account, adopted: false };
    } catch (error) {
      return { ok: false, error: formatCloudflareFailure('Could not provision email on Cloudflare', error) };
    }
  });
}

export async function claimMemberEmail({
  guild,
  member,
  rawPersonalEmail,
}: {
  guild: Guild;
  member: GuildMember;
  rawPersonalEmail: string;
}): Promise<EmailServiceOutcome<{ account: EmailAccountRecord; alreadyVerifiedInCloudflare: boolean }>> {
  if (!isEligibleTeamMember(member, guild)) {
    return { ok: false, error: 'Only Staff Team and Development Team members can claim an email.' };
  }

  const parsed = normalizePersonalEmail(rawPersonalEmail);
  if ('error' in parsed) return { ok: false, error: parsed.error };

  const cf = getCloudflareClient();
  const cfgCheck = assertCloudflareConfigured(cf);
  if (!cfgCheck.ok) return cfgCheck;

  return withEmailLock(guild.id, member.id, async () => {
    const account = getEmailAccountByUser(guild.id, member.id);
    if (!account) {
      return { ok: false, error: 'No `@opusclient.com` email has been assigned to your account yet.' };
    }
    if (account.status === 'SUSPENDED') {
      return { ok: false, error: 'Your email assignment is currently `SUSPENDED` and cannot be claimed right now.' };
    }
    if (account.status !== 'UNCLAIMED') {
      return {
        ok: false,
        error: `Your email (\`${account.email}\`) is already \`${account.status}\`. Use \`/email verify\` or \`/email change\` instead.`,
      };
    }

    const inUse = findEmailAccountByDestination(guild.id, parsed.email, member.id);
    if (inUse) {
      return { ok: false, error: 'This personal email address is already linked to another Opus System member.' };
    }

    try {
      const { address } = await cf.createOrGetDestinationAddress(parsed.email);
      const updated = updateEmailAccount(guild.id, member.id, {
        destination_email: address.email,
        cf_destination_id: address.id,
        status: 'PENDING_VERIFICATION',
        claimed_at: Date.now(),
      });
      if (!updated) throw new Error('Email account vanished during claim update');

      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_CLAIMED',
        actorId: member.id,
        targetId: member.id,
        email: updated.email,
        destinationMasked: maskEmailAddress(address.email),
        result: 'SUCCESS',
        detail: address.verified ? 'Cloudflare destination registered (already verified); awaiting /email verify' : 'Cloudflare verification email sent',
      });

      return { ok: true, account: updated, alreadyVerifiedInCloudflare: Boolean(address.verified) };
    } catch (error) {
      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_CLAIMED',
        actorId: member.id,
        targetId: member.id,
        email: account.email,
        destinationMasked: maskEmailAddress(parsed.email),
        result: 'FAILED',
        detail: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, error: formatCloudflareFailure('Could not register destination email with Cloudflare', error) };
    }
  });
}

export type VerifyEmailResultState = 'verified_activated' | 'verified_changed' | 'pending' | 'already_active';

export type EmailVerificationOutcome = EmailServiceOutcome<{
  state: VerifyEmailResultState;
  account: EmailAccountRecord;
  checkedEmail: string;
}>;

async function checkPendingAndActivateUnlocked(
  cf: CloudflareEmailClient,
  guild: Guild,
  account: EmailAccountRecord,
  actorId: string,
): Promise<EmailVerificationOutcome> {
  const isPendingChange = Boolean(account.pending_destination_email);
  const targetDestEmail = isPendingChange ? account.pending_destination_email : account.destination_email;
  const targetCfDestId = isPendingChange ? account.pending_cf_destination_id : account.cf_destination_id;

  if (!targetDestEmail) {
    return { ok: false, error: 'No destination address is registered for verification. Run `/email claim`.' };
  }

  if (account.status === 'ACTIVE' && !isPendingChange) {
    return { ok: true, state: 'already_active', account, checkedEmail: account.destination_email ?? targetDestEmail };
  }

  try {
    const address =
      (targetCfDestId ? await cf.getDestinationAddress(targetCfDestId) : null) ??
      (await cf.findDestinationAddressByEmail(targetDestEmail));

    if (!address) {
      return {
        ok: false,
        error: 'Cloudflare could not find your pending destination address. Re-submit it using `/email claim` or `/email change`.',
      };
    }

    if (!address.verified) {
      return { ok: true, state: 'pending', account, checkedEmail: address.email };
    }

    const now = Date.now();
    const oldDestEmail = account.destination_email;
    const oldDestId = account.cf_destination_id;

    const ruleId = await ensureManagedRuleForAccount(cf, account, account.email, address.email, true);
    const updated = updateEmailAccount(guild.id, account.user_id, {
      destination_email: address.email,
      cf_destination_id: address.id,
      cf_rule_id: ruleId,
      pending_destination_email: null,
      pending_cf_destination_id: null,
      status: 'ACTIVE',
      verified_at: now,
      activated_at: account.activated_at ?? now,
    });
    if (!updated) throw new Error('Email account vanished during verification');

    await writeEmailAudit({
      guild,
      eventType: 'EMAIL_VERIFIED',
      actorId,
      targetId: account.user_id,
      email: updated.email,
      destinationMasked: maskEmailAddress(address.email),
      result: 'SUCCESS',
      detail: isPendingChange ? 'New destination address verified' : 'Destination address verified',
    });

    if (isPendingChange) {
      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_CHANGED',
        actorId,
        targetId: account.user_id,
        email: updated.email,
        destinationMasked: maskEmailAddress(address.email),
        result: 'SUCCESS',
        detail: 'Forwarding rule updated to verified destination address',
      });
      if (oldDestEmail && oldDestEmail !== address.email) {
        await cleanupUnusedDestinationAddress(cf, guild.id, oldDestEmail, oldDestId, account.user_id);
      }
      return { ok: true, state: 'verified_changed', account: updated, checkedEmail: address.email };
    }

    await writeEmailAudit({
      guild,
      eventType: 'EMAIL_ACTIVATED',
      actorId,
      targetId: account.user_id,
      email: updated.email,
      destinationMasked: maskEmailAddress(address.email),
      result: 'SUCCESS',
      detail: 'Cloudflare routing rule created and enabled',
    });

    return { ok: true, state: 'verified_activated', account: updated, checkedEmail: address.email };
  } catch (error) {
    await writeEmailAudit({
      guild,
      eventType: 'EMAIL_VERIFIED',
      actorId,
      targetId: account.user_id,
      email: account.email,
      destinationMasked: maskEmailAddress(targetDestEmail),
      result: 'FAILED',
      detail: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, error: formatCloudflareFailure('Could not verify or activate email routing', error) };
  }
}

export async function verifyMemberEmail({
  guild,
  member,
}: {
  guild: Guild;
  member: GuildMember;
}): Promise<EmailVerificationOutcome> {
  if (!isEligibleTeamMember(member, guild)) {
    return { ok: false, error: 'Only Staff Team and Development Team members can verify an email.' };
  }

  const cf = getCloudflareClient();
  const cfgCheck = assertCloudflareConfigured(cf);
  if (!cfgCheck.ok) return cfgCheck;

  return withEmailLock(guild.id, member.id, async () => {
    const account = getEmailAccountByUser(guild.id, member.id);
    if (!account) {
      return { ok: false, error: 'No `@opusclient.com` email is assigned to your account.' };
    }
    if (account.status === 'UNCLAIMED') {
      return { ok: false, error: 'Claim your assigned email first using `/email claim`.' };
    }
    if (account.status === 'SUSPENDED') {
      return { ok: false, error: 'Your email assignment is currently `SUSPENDED` and cannot be activated.' };
    }
    return checkPendingAndActivateUnlocked(cf, guild, account, member.id);
  });
}

export async function syncPendingEmailVerification(
  guild: Guild,
  userId: string,
  actorId: string = 'system',
): Promise<EmailVerificationOutcome | null> {
  const cf = getCloudflareClient();
  if (!cf.isConfigured()) return null;

  return withEmailLock(guild.id, userId, async () => {
    const account = getEmailAccountByUser(guild.id, userId);
    if (!account || account.status === 'SUSPENDED') return null;
    if (account.status !== 'PENDING_VERIFICATION' && !account.pending_destination_email) {
      return null;
    }
    return checkPendingAndActivateUnlocked(cf, guild, account, actorId);
  });
}

export async function syncAllPendingEmailVerifications(
  guild: Guild,
  { actorId = 'system' }: { actorId?: string } = {},
): Promise<Array<{ state: 'verified_activated' | 'verified_changed'; account: EmailAccountRecord; checkedEmail: string }>> {
  const cf = getCloudflareClient();
  if (!cf.isConfigured()) return [];

  const pendingRows = listPendingEmailAccounts(guild.id);
  const activated: Array<{ state: 'verified_activated' | 'verified_changed'; account: EmailAccountRecord; checkedEmail: string }> = [];

  for (const row of pendingRows) {
    let member: GuildMember | null = null;
    try {
      member = await guild.members.fetch(row.user_id);
    } catch (error) {
      const code = (error as { code?: number })?.code;
      if (code === 10007) {
        await handleMemberLeaveEmail({ guild, id: row.user_id }).catch(() => {});
      }
      continue;
    }

    if (!isEligibleTeamMember(member, guild)) {
      await syncMemberEmailOnRoleUpdate(member).catch(() => {});
      continue;
    }

    const result = await syncPendingEmailVerification(guild, row.user_id, actorId).catch(() => null);
    if (result?.ok && (result.state === 'verified_activated' || result.state === 'verified_changed')) {
      activated.push({ state: result.state, account: result.account, checkedEmail: result.checkedEmail });
    }
  }
  return activated;
}

export async function changeMemberDestination({
  guild,
  member,
  rawNewEmail,
}: {
  guild: Guild;
  member: GuildMember;
  rawNewEmail: string;
}): Promise<EmailServiceOutcome<{ account: EmailAccountRecord; alreadyVerifiedInCloudflare: boolean; preservedActive: boolean }>> {
  if (!isEligibleTeamMember(member, guild)) {
    return { ok: false, error: 'Only Staff Team and Development Team members can change their forwarding destination.' };
  }

  const parsed = normalizePersonalEmail(rawNewEmail);
  if ('error' in parsed) return { ok: false, error: parsed.error };

  const cf = getCloudflareClient();
  const cfgCheck = assertCloudflareConfigured(cf);
  if (!cfgCheck.ok) return cfgCheck;

  return withEmailLock(guild.id, member.id, async () => {
    const account = getEmailAccountByUser(guild.id, member.id);
    if (!account) {
      return { ok: false, error: 'No `@opusclient.com` email is assigned to your account.' };
    }
    if (account.status === 'UNCLAIMED') {
      return { ok: false, error: 'Your email has not been claimed yet. Run `/email claim` first.' };
    }
    if (account.status === 'SUSPENDED') {
      return { ok: false, error: 'Your email assignment is currently `SUSPENDED` and cannot be modified.' };
    }
    if (account.destination_email?.toLowerCase() === parsed.email) {
      return { ok: false, error: 'That address is already your current destination email.' };
    }

    const inUse = findEmailAccountByDestination(guild.id, parsed.email, member.id);
    if (inUse) {
      return { ok: false, error: 'This personal email address is already linked to another Opus System member.' };
    }

    try {
      const prevPendingEmail = account.pending_destination_email;
      const prevPendingId = account.pending_cf_destination_id;
      const { address } = await cf.createOrGetDestinationAddress(parsed.email);

      // Keep existing ACTIVE routing untouched until the new destination passes /email verify.
      const updated = updateEmailAccount(guild.id, member.id, {
        pending_destination_email: address.email,
        pending_cf_destination_id: address.id,
      });
      if (!updated) throw new Error('Email account vanished during destination change request');

      if (prevPendingEmail && prevPendingEmail !== address.email) {
        await cleanupUnusedDestinationAddress(cf, guild.id, prevPendingEmail, prevPendingId, member.id);
      }

      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_CHANGED',
        actorId: member.id,
        targetId: member.id,
        email: updated.email,
        destinationMasked: maskEmailAddress(address.email),
        result: 'PENDING_VERIFICATION',
        detail:
          updated.status === 'ACTIVE'
            ? 'New destination submitted; existing active forwarding preserved until verified'
            : 'Replacement destination submitted for verification',
      });

      return {
        ok: true,
        account: updated,
        alreadyVerifiedInCloudflare: Boolean(address.verified),
        preservedActive: updated.status === 'ACTIVE',
      };
    } catch (error) {
      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_CHANGED',
        actorId: member.id,
        targetId: member.id,
        email: account.email,
        destinationMasked: maskEmailAddress(parsed.email),
        result: 'FAILED',
        detail: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, error: formatCloudflareFailure('Could not register the new destination email', error) };
    }
  });
}

export async function renameMemberEmail({
  guild,
  actorId,
  targetUserId,
  rawNewAlias,
  reason,
}: {
  guild: Guild;
  actorId: string;
  targetUserId: string;
  rawNewAlias: string;
  reason: string;
}): Promise<EmailServiceOutcome<{ account: EmailAccountRecord; previousEmail: string }>> {
  const parsed = normalizeAliasInput(rawNewAlias);
  if ('error' in parsed) return { ok: false, error: parsed.error };

  const cf = getCloudflareClient();
  const cfgCheck = assertCloudflareConfigured(cf);
  if (!cfgCheck.ok) return cfgCheck;

  return withEmailLock(guild.id, targetUserId, async () => {
    const account = getEmailAccountByUser(guild.id, targetUserId);
    if (!account) {
      return { ok: false, error: `<@${targetUserId}> does not have an assigned Opus Client email.` };
    }
    if (account.email.toLowerCase() === parsed.email) {
      return { ok: false, error: `<@${targetUserId}> already has \`${parsed.email}\`.` };
    }

    const conflictingAccount = getEmailAccountByEmail(guild.id, parsed.email);
    if (conflictingAccount) {
      return { ok: false, error: `\`${parsed.email}\` is already assigned to <@${conflictingAccount.user_id}>.` };
    }

    const oldEmail = account.email;
    const oldRuleId = account.cf_rule_id;

    try {
      const existingNewRule = await cf.findRoutingRuleByEmail(parsed.email);
      if (existingNewRule && !isRuleOwnedByOpus(existingNewRule, null, targetUserId)) {
        return {
          ok: false,
          error: `A Cloudflare routing rule outside Opus System already exists for \`${parsed.email}\`.`,
        };
      }

      let nextRuleId: string | null = null;
      const hasVerifiedForward = Boolean(account.destination_email && account.verified_at);
      if (hasVerifiedForward || oldRuleId) {
        const rulePayload = hasVerifiedForward && account.destination_email
          ? {
              name: buildRuleName(parsed.email, targetUserId),
              sourceEmail: parsed.email,
              destinationEmail: account.destination_email,
              actionType: 'forward' as const,
              enabled: account.status === 'ACTIVE',
            }
          : {
              name: buildRuleName(parsed.email, targetUserId),
              sourceEmail: parsed.email,
              actionType: 'drop' as const,
              enabled: false,
            };
        const rule = existingNewRule
          ? await cf.updateRoutingRule(existingNewRule.id, rulePayload)
          : await cf.createRoutingRule(rulePayload);
        nextRuleId = rule.id;
      }

      if (oldRuleId) {
        const oldRule = await cf.getRoutingRule(oldRuleId);
        if (oldRule && isRuleOwnedByOpus(oldRule, account, targetUserId)) {
          await cf.deleteRoutingRule(oldRule.id);
        }
      }

      const updated = updateEmailAccount(guild.id, targetUserId, {
        alias: parsed.alias,
        email: parsed.email,
        cf_rule_id: nextRuleId,
        rename_count: Number(account.rename_count || 0) + 1,
        last_renamed_at: Date.now(),
      });
      if (!updated) throw new Error('Email account vanished during rename');

      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_RENAMED',
        actorId,
        targetId: targetUserId,
        email: updated.email,
        previousEmail: oldEmail,
        destinationMasked: maskEmailAddress(updated.destination_email),
        result: 'SUCCESS',
        detail: `${reason} (rename #${updated.rename_count}; old rule removed)`,
      });

      return { ok: true, account: updated, previousEmail: oldEmail };
    } catch (error) {
      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_RENAMED',
        actorId,
        targetId: targetUserId,
        email: parsed.email,
        previousEmail: oldEmail,
        destinationMasked: maskEmailAddress(account.destination_email),
        result: 'FAILED',
        detail: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, error: formatCloudflareFailure('Could not rename Opus Client email', error) };
    }
  });
}

async function applySuspendUnlocked(
  guild: Guild,
  account: EmailAccountRecord,
  { actorId, reason, byReview }: { actorId: string; reason: string; byReview: boolean },
): Promise<EmailServiceOutcome<{ account: EmailAccountRecord }>> {
  const cf = getCloudflareClient();
  if (account.cf_rule_id && account.destination_email) {
    const cfgCheck = assertCloudflareConfigured(cf);
    if (!cfgCheck.ok) return cfgCheck;

    const existingRule = await cf.getRoutingRule(account.cf_rule_id);
    if (existingRule) {
      if (!isRuleOwnedByOpus(existingRule, account, account.user_id)) {
        return { ok: false, error: `Refusing to disable unmanaged Cloudflare routing rule for \`${account.email}\`.` };
      }
      if (existingRule.enabled) {
        const currentForward = extractRuleForwardEmail(existingRule);
        const useForward = Boolean(currentForward || account.destination_email);
        await cf.updateRoutingRule(existingRule.id, {
          name: buildRuleName(account.email, account.user_id),
          sourceEmail: account.email,
          destinationEmail: currentForward || account.destination_email,
          actionType: useForward ? 'forward' : 'drop',
          enabled: false,
        });
      }
    }
  }

  const preStatus: EmailLifecycleStatus =
    account.status === 'SUSPENDED' ? (account.pre_suspend_status ?? 'UNCLAIMED') : account.status;
  const updated = updateEmailAccount(guild.id, account.user_id, {
    status: 'SUSPENDED',
    pre_suspend_status: preStatus,
    suspended_reason: reason,
    suspended_by_review: byReview ? 1 : 0,
  });
  if (!updated) return { ok: false, error: 'Email record disappeared during suspension.' };

  await writeEmailAudit({
    guild,
    eventType: 'EMAIL_SUSPENDED',
    actorId,
    targetId: account.user_id,
    email: updated.email,
    destinationMasked: maskEmailAddress(updated.destination_email),
    result: 'SUCCESS',
    detail: reason,
  });

  return { ok: true, account: updated };
}

export async function suspendMemberEmail({
  guild,
  actorId,
  targetUserId,
  reason = 'Temporarily suspended for review',
  byReview = false,
}: {
  guild: Guild;
  actorId: string;
  targetUserId: string;
  reason?: string;
  byReview?: boolean;
}): Promise<EmailServiceOutcome<{ account: EmailAccountRecord }>> {
  return withEmailLock(guild.id, targetUserId, async () => {
    const account = getEmailAccountByUser(guild.id, targetUserId);
    if (!account) {
      return { ok: false, error: `<@${targetUserId}> does not have an assigned Opus Client email.` };
    }
    if (account.status === 'SUSPENDED') {
      return { ok: false, error: `<@${targetUserId}>'s email (\`${account.email}\`) is already \`SUSPENDED\`.` };
    }
    try {
      return await applySuspendUnlocked(guild, account, { actorId, reason, byReview });
    } catch (error) {
      return { ok: false, error: formatCloudflareFailure('Could not suspend email routing', error) };
    }
  });
}

async function applyUnsuspendUnlocked(
  guild: Guild,
  account: EmailAccountRecord,
  { actorId, targetMember, reason }: { actorId: string; targetMember: GuildMember | null; reason: string },
): Promise<EmailServiceOutcome<{ account: EmailAccountRecord }>> {
  if (!targetMember || !isEligibleTeamMember(targetMember, guild)) {
    return {
      ok: false,
      error: `<@${account.user_id}> is not currently on the Staff Team or Development Team. Grant a team role first or revoke the email.`,
    };
  }

  if (account.suspended_by_review === 1 && isMemberUnderAuthorityReview(guild.id, account.user_id)) {
    return { ok: false, error: 'Authority Integrity review is still active.' };
  }

  const restoreStatus: EmailLifecycleStatus =
    account.pre_suspend_status ??
    (account.verified_at && account.destination_email
      ? 'ACTIVE'
      : account.destination_email
        ? 'PENDING_VERIFICATION'
        : 'UNCLAIMED');

  let ruleId = account.cf_rule_id;
  if (restoreStatus === 'ACTIVE' && account.destination_email) {
    const cf = getCloudflareClient();
    const cfgCheck = assertCloudflareConfigured(cf);
    if (!cfgCheck.ok) return cfgCheck;
    ruleId = await ensureManagedRuleForAccount(cf, account, account.email, account.destination_email, true);
  }

  const updated = updateEmailAccount(guild.id, account.user_id, {
    status: restoreStatus,
    pre_suspend_status: null,
    suspended_reason: null,
    suspended_by_review: 0,
    cf_rule_id: ruleId,
  });
  if (!updated) return { ok: false, error: 'Email record disappeared during unsuspend.' };

  if (restoreStatus === 'ACTIVE') {
    await writeEmailAudit({
      guild,
      eventType: 'EMAIL_ACTIVATED',
      actorId,
      targetId: account.user_id,
      email: updated.email,
      destinationMasked: maskEmailAddress(updated.destination_email),
      result: 'SUCCESS',
      detail: reason,
    });
  }

  return { ok: true, account: updated };
}

export async function unsuspendMemberEmail({
  guild,
  actorId,
  targetUserId,
  targetMember,
  reason = 'Suspension lifted by management',
}: {
  guild: Guild;
  actorId: string;
  targetUserId: string;
  targetMember: GuildMember | null;
  reason?: string;
}): Promise<EmailServiceOutcome<{ account: EmailAccountRecord }>> {
  return withEmailLock(guild.id, targetUserId, async () => {
    const account = getEmailAccountByUser(guild.id, targetUserId);
    if (!account) {
      return { ok: false, error: `<@${targetUserId}> does not have an assigned Opus Client email.` };
    }
    if (account.status !== 'SUSPENDED') {
      return { ok: false, error: `<@${targetUserId}>'s email is currently \`${account.status}\`, not \`SUSPENDED\`.` };
    }
    try {
      return await applyUnsuspendUnlocked(guild, account, { actorId, targetMember, reason });
    } catch (error) {
      return { ok: false, error: formatCloudflareFailure('Could not unsuspend email routing', error) };
    }
  });
}

async function applyRevokeUnlocked(
  guild: Guild,
  account: EmailAccountRecord,
  { actorId, reason }: { actorId: string; reason: string },
): Promise<EmailServiceOutcome<{ deletedEmail: string }>> {
  const cf = getCloudflareClient();
  const hasCf = cf.isConfigured();

  if (account.cf_rule_id) {
    if (!hasCf) {
      return {
        ok: false,
        error: 'Cloudflare Email Routing credentials are missing, so the active Cloudflare routing rule cannot be safely removed.',
      };
    }
    const existingRule = await cf.getRoutingRule(account.cf_rule_id);
    if (existingRule) {
      if (!isRuleOwnedByOpus(existingRule, account, account.user_id)) {
        return {
          ok: false,
          error: `Refusing to delete Cloudflare routing rule for \`${account.email}\` because it is managed outside Opus System.`,
        };
      }
      await cf.deleteRoutingRule(existingRule.id);
    }
  }

  if (hasCf) {
    await cleanupUnusedDestinationAddress(cf, guild.id, account.destination_email, account.cf_destination_id, account.user_id);
    if (account.pending_destination_email && account.pending_destination_email !== account.destination_email) {
      await cleanupUnusedDestinationAddress(
        cf,
        guild.id,
        account.pending_destination_email,
        account.pending_cf_destination_id,
        account.user_id,
      );
    }
  }

  deleteEmailAccount(guild.id, account.user_id);

  await writeEmailAudit({
    guild,
    eventType: 'EMAIL_REVOKED',
    actorId,
    targetId: account.user_id,
    email: account.email,
    destinationMasked: maskEmailAddress(account.destination_email),
    result: 'SUCCESS',
    detail: reason,
  });

  return { ok: true, deletedEmail: account.email };
}

export async function revokeMemberEmail({
  guild,
  actorId,
  targetUserId,
  reason = 'Email access revoked permanently by management',
}: {
  guild: Guild;
  actorId: string;
  targetUserId: string;
  reason?: string;
}): Promise<EmailServiceOutcome<{ deletedEmail: string }>> {
  return withEmailLock(guild.id, targetUserId, async () => {
    const account = getEmailAccountByUser(guild.id, targetUserId);
    if (!account) {
      return { ok: false, error: `<@${targetUserId}> does not have an assigned Opus Client email.` };
    }
    try {
      return await applyRevokeUnlocked(guild, account, { actorId, reason });
    } catch (error) {
      await writeEmailAudit({
        guild,
        eventType: 'EMAIL_REVOKED',
        actorId,
        targetId: targetUserId,
        email: account.email,
        destinationMasked: maskEmailAddress(account.destination_email),
        result: 'FAILED',
        detail: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, error: formatCloudflareFailure('Could not revoke email cleanly', error) };
    }
  });
}

export async function syncMemberEmailOnRoleUpdate(member: GuildMember): Promise<'unchanged' | 'suspended' | 'unsuspended' | 'revoked'> {
  if (member.guild.id !== config.guildId) return 'unchanged';
  if (!getEmailAccountByUser(member.guild.id, member.id)) return 'unchanged';

  return withEmailLock(member.guild.id, member.id, async () => {
    const account = getEmailAccountByUser(member.guild.id, member.id);
    if (!account) return 'unchanged';

    const eligible = isEligibleTeamMember(member, member.guild);
    const underReview = isMemberUnderAuthorityReview(member.guild.id, member.id);

    if (!eligible) {
      if (underReview) {
        if (account.status === 'SUSPENDED') return 'unchanged';
        const res = await applySuspendUnlocked(member.guild, account, {
          actorId: 'system',
          reason: 'Temporarily suspended pending Authority Integrity investigation',
          byReview: true,
        });
        if (!res.ok) throw new Error(res.error);
        return 'suspended';
      }

      const res = await applyRevokeUnlocked(member.guild, account, {
        actorId: 'system',
        reason: 'Demoted off Staff and Development teams; rule and record removed permanently',
      });
      if (!res.ok) throw new Error(res.error);
      return 'revoked';
    }

    if (account.status === 'SUSPENDED' && account.suspended_by_review === 1 && !underReview) {
      const res = await applyUnsuspendUnlocked(member.guild, account, {
        actorId: 'system',
        targetMember: member,
        reason: 'Authority Integrity review resolved and team eligibility restored',
      });
      if (!res.ok) throw new Error(res.error);
      return 'unsuspended';
    }

    return 'unchanged';
  });
}

export async function reconcileReviewSuspendedEmails(guild: Guild): Promise<number> {
  if (guild.id !== config.guildId) return 0;
  let recovered = 0;
  for (const account of listEmailAccounts(guild.id)) {
    if (account.status !== 'SUSPENDED' || account.suspended_by_review !== 1 || isMemberUnderAuthorityReview(guild.id, account.user_id)) continue;
    try {
      const member = await guild.members.fetch({ user: account.user_id, force: true, cache: true });
      if (!member || !isEligibleTeamMember(member, guild)) continue;
      if (await syncMemberEmailOnRoleUpdate(member) === 'unsuspended') recovered++;
    } catch (error) {
      console.warn('[email] Review suspension recovery deferred:', account.user_id, error instanceof Error ? error.message : String(error));
    }
  }
  return recovered;
}

export async function handleMemberLeaveEmail(member: GuildMember | { guild: Guild; id: string }): Promise<'unchanged' | 'suspended' | 'revoked'> {
  if (member.guild.id !== config.guildId) return 'unchanged';
  if (!getEmailAccountByUser(member.guild.id, member.id)) return 'unchanged';

  return withEmailLock(member.guild.id, member.id, async () => {
    const account = getEmailAccountByUser(member.guild.id, member.id);
    if (!account) return 'unchanged';

    const underReview = isMemberUnderAuthorityReview(member.guild.id, member.id);
    if (underReview) {
      if (account.status === 'SUSPENDED') return 'unchanged';
      const res = await applySuspendUnlocked(member.guild, account, {
        actorId: 'system',
        reason: 'Member left server while under Authority Integrity investigation',
        byReview: true,
      });
      return res.ok ? 'suspended' : 'unchanged';
    }

    const res = await applyRevokeUnlocked(member.guild, account, {
      actorId: 'system',
      reason: 'Member left the server; rule and record removed permanently',
    });
    return res.ok ? 'revoked' : 'unchanged';
  });
}

export type CloudflareSyncSummary = {
  totalCloudflareRules: number;
  totalDestinations: number;
  verifiedDestinations: number;
  opusAccountsSynced: number;
  recoveredFromCloudflare: number;
  backfilledOnCloudflare: number;
  driftUpdated: number;
  unlinkedCloudflareRules: number;
  autoActivated: Array<{ state: 'verified_activated' | 'verified_changed'; account: EmailAccountRecord; checkedEmail: string }>;
};

const CLOUDFLARE_DISABLED_REASON = 'Disabled directly in Cloudflare Email Routing';
const CLOUDFLARE_DELETED_REASON = 'Routing rule deleted in Cloudflare Dashboard';

export function listSyncedUnlinkedCloudflareRules(guildId: string) {
  return listCloudflareRuleMirror(guildId, { unlinkedOnly: true });
}

/**
 * Synchronizes local SQLite records bidirectionally with Cloudflare Email Routing:
 * 1. Recovers any `Opus System:` rules on Cloudflare missing from SQLite.
 * 2. Activates verified pending destinations and repairs enabled/disabled/destination drift.
 * 3. Backfills disabled placeholder rules for UNCLAIMED/PENDING accounts lacking a Cloudflare rule.
 * 4. Mirrors all zone literal rules (including pre-existing external rules) for visibility without altering external rules.
 */
export async function syncCloudflareEmailRecords(
  guild: Guild,
  { actorId = 'system' }: { actorId?: string } = {},
): Promise<CloudflareSyncSummary | null> {
  if (guild.id !== config.guildId) return null;
  const cf = getCloudflareClient();
  if (!cf.isConfigured()) return null;

  const domain = emailDomain();
  let rules = (await cf.listRoutingRules()).filter((r) => isManagedDomainEmail(extractRuleSourceEmail(r), domain));
  const addresses = await cf.listDestinationAddresses();

  const addressByEmail = new Map(addresses.map((a) => [a.email.toLowerCase(), a]));
  const ruleById = new Map(rules.map((r) => [r.id, r]));
  const ruleBySource = new Map<string, CloudflareRoutingRule>();
  for (const rule of rules) {
    const src = extractRuleSourceEmail(rule);
    if (src) ruleBySource.set(src, rule);
  }

  const summary: CloudflareSyncSummary = {
    totalCloudflareRules: rules.length,
    totalDestinations: 0,
    verifiedDestinations: 0,
    opusAccountsSynced: 0,
    recoveredFromCloudflare: 0,
    backfilledOnCloudflare: 0,
    driftUpdated: 0,
    unlinkedCloudflareRules: 0,
    autoActivated: [],
  };

  let mutatedCloudflare = false;

  // Phase 1: Reconstruct missing Opus-managed accounts directly from @opusclient.com Cloudflare rules.
  for (const rule of rules) {
    const src = extractRuleSourceEmail(rule);
    const meta = parseOpusRuleMetadata(rule.name);
    if (!src || !meta || !isManagedDomainEmail(meta.email, domain) || src !== meta.email) continue;
    if (getEmailAccountByUser(guild.id, meta.userId) || getEmailAccountByEmail(guild.id, src)) continue;

    const member = await guild.members.fetch(meta.userId).catch(() => null);
    if (!member || !isEligibleTeamMember(member, guild)) continue;

    await withEmailLock(guild.id, meta.userId, async () => {
      if (getEmailAccountByUser(guild.id, meta.userId) || getEmailAccountByEmail(guild.id, src)) return;
      const forwardEmail = extractRuleForwardEmail(rule);
      const isForward = extractRuleActionType(rule) === 'forward' && Boolean(forwardEmail);
      const destAddr = forwardEmail ? addressByEmail.get(forwardEmail) ?? null : null;
      const now = Date.now();
      const status: EmailLifecycleStatus = isForward && destAddr?.verified
        ? rule.enabled
          ? 'ACTIVE'
          : 'SUSPENDED'
        : isForward
          ? 'PENDING_VERIFICATION'
          : 'UNCLAIMED';

      createEmailAccount({
        guildId: guild.id,
        userId: meta.userId,
        alias: src.split('@')[0],
        email: src,
        assignedBy: 'system',
        assignedAt: now,
        destinationEmail: forwardEmail,
        cfDestinationId: destAddr?.id ?? null,
        cfRuleId: rule.id,
        status,
        claimedAt: forwardEmail ? now : null,
        verifiedAt: destAddr?.verified ? now : null,
        activatedAt: status === 'ACTIVE' ? now : null,
      });
      summary.recoveredFromCloudflare++;
    });
  }

  // Phase 2: Reconcile existing Opus accounts against Cloudflare state.
  const currentAccounts = listEmailAccounts(guild.id);
  for (const row of currentAccounts) {
    await withEmailLock(guild.id, row.user_id, async () => {
      let account = getEmailAccountByUser(guild.id, row.user_id);
      if (!account) return;
      summary.opusAccountsSynced++;

      // Activate verified pending claims / changes if user still belongs to team.
      if (account.status !== 'SUSPENDED' && (account.status === 'PENDING_VERIFICATION' || Boolean(account.pending_destination_email))) {
        const member = await guild.members.fetch(account.user_id).catch(() => null);
        if (member && isEligibleTeamMember(member, guild)) {
          const outcome = await checkPendingAndActivateUnlocked(cf, guild, account, actorId).catch(() => null);
          if (outcome?.ok && (outcome.state === 'verified_activated' || outcome.state === 'verified_changed')) {
            summary.autoActivated.push({
              state: outcome.state,
              account: outcome.account,
              checkedEmail: outcome.checkedEmail,
            });
            mutatedCloudflare = true;
            account = outcome.account;
            return;
          }
          account = getEmailAccountByUser(guild.id, row.user_id) ?? account;
        }
      }

      const matchedBySource = ruleBySource.get(account.email.toLowerCase());
      const cfRule =
        (account.cf_rule_id ? ruleById.get(account.cf_rule_id) : undefined) ??
        (matchedBySource && isRuleOwnedByOpus(matchedBySource, account, account.user_id) ? matchedBySource : undefined);

      if (account.status === 'UNCLAIMED' || account.status === 'PENDING_VERIFICATION') {
        if (!cfRule && !matchedBySource) {
          try {
            const created = await cf.createRoutingRule({
              name: buildRuleName(account.email, account.user_id),
              sourceEmail: account.email,
              actionType: 'drop',
              enabled: false,
            });
            updateEmailAccount(guild.id, account.user_id, { cf_rule_id: created.id });
            summary.backfilledOnCloudflare++;
            mutatedCloudflare = true;
          } catch (error) {
            console.warn(
              '[email] Failed to backfill Cloudflare reservation rule:',
              account.email,
              error instanceof Error ? error.message : String(error),
            );
          }
        } else if (cfRule && cfRule.id !== account.cf_rule_id) {
          updateEmailAccount(guild.id, account.user_id, { cf_rule_id: cfRule.id });
          summary.driftUpdated++;
        }
        return;
      }

      if (account.status === 'ACTIVE') {
        if (!cfRule) {
          updateEmailAccount(guild.id, account.user_id, {
            cf_rule_id: null,
            status: 'SUSPENDED',
            pre_suspend_status: 'ACTIVE',
            suspended_reason: CLOUDFLARE_DELETED_REASON,
            suspended_by_review: 0,
          });
          await writeEmailAudit({
            guild,
            eventType: 'EMAIL_SUSPENDED',
            actorId: 'system',
            targetId: account.user_id,
            email: account.email,
            destinationMasked: maskEmailAddress(account.destination_email),
            result: 'SUCCESS',
            detail: CLOUDFLARE_DELETED_REASON,
          });
          summary.driftUpdated++;
          return;
        }

        const patch: Parameters<typeof updateEmailAccount>[2] = {};
        if (cfRule.id !== account.cf_rule_id) patch.cf_rule_id = cfRule.id;

        if (!cfRule.enabled) {
          patch.status = 'SUSPENDED';
          patch.pre_suspend_status = 'ACTIVE';
          patch.suspended_reason = CLOUDFLARE_DISABLED_REASON;
          patch.suspended_by_review = 0;
          updateEmailAccount(guild.id, account.user_id, patch);
          await writeEmailAudit({
            guild,
            eventType: 'EMAIL_SUSPENDED',
            actorId: 'system',
            targetId: account.user_id,
            email: account.email,
            destinationMasked: maskEmailAddress(account.destination_email),
            result: 'SUCCESS',
            detail: CLOUDFLARE_DISABLED_REASON,
          });
          summary.driftUpdated++;
          return;
        }

        const liveForward = extractRuleForwardEmail(cfRule);
        const liveAddr = liveForward ? addressByEmail.get(liveForward) : null;
        if (
          liveForward &&
          liveAddr?.verified &&
          liveForward !== account.destination_email?.toLowerCase() &&
          !findEmailAccountByDestination(guild.id, liveForward, account.user_id)
        ) {
          patch.destination_email = liveForward;
          patch.cf_destination_id = liveAddr.id;
          patch.verified_at = Date.now();
          updateEmailAccount(guild.id, account.user_id, patch);
          await writeEmailAudit({
            guild,
            eventType: 'EMAIL_CHANGED',
            actorId: 'system',
            targetId: account.user_id,
            email: account.email,
            destinationMasked: maskEmailAddress(liveForward),
            result: 'SUCCESS',
            detail: 'Forwarding destination synced from Cloudflare Dashboard',
          });
          summary.driftUpdated++;
        } else if (Object.keys(patch).length) {
          updateEmailAccount(guild.id, account.user_id, patch);
          summary.driftUpdated++;
        }
        return;
      }

      // account.status === 'SUSPENDED'
      if (cfRule) {
        if (cfRule.id !== account.cf_rule_id) {
          updateEmailAccount(guild.id, account.user_id, { cf_rule_id: cfRule.id });
          summary.driftUpdated++;
        }
        if (cfRule.enabled && extractRuleActionType(cfRule) === 'forward') {
          const underReview = account.suspended_by_review === 1 || isMemberUnderAuthorityReview(guild.id, account.user_id);
          if (underReview) {
            await cf.updateRoutingRule(cfRule.id, {
              name: buildRuleName(account.email, account.user_id),
              sourceEmail: account.email,
              destinationEmail: extractRuleForwardEmail(cfRule) || account.destination_email,
              actionType: 'forward',
              enabled: false,
            });
            mutatedCloudflare = true;
            summary.driftUpdated++;
          } else if (
            account.suspended_reason === CLOUDFLARE_DISABLED_REASON ||
            account.suspended_reason === CLOUDFLARE_DELETED_REASON
          ) {
            const member = await guild.members.fetch(account.user_id).catch(() => null);
            if (member && isEligibleTeamMember(member, guild)) {
              const liveForward = extractRuleForwardEmail(cfRule);
              const liveAddr = liveForward ? addressByEmail.get(liveForward) : null;
              updateEmailAccount(guild.id, account.user_id, {
                status: 'ACTIVE',
                pre_suspend_status: null,
                suspended_reason: null,
                suspended_by_review: 0,
                cf_rule_id: cfRule.id,
                ...(liveForward && liveAddr?.verified && !findEmailAccountByDestination(guild.id, liveForward, account.user_id)
                  ? { destination_email: liveForward, cf_destination_id: liveAddr.id }
                  : {}),
              });
              await writeEmailAudit({
                guild,
                eventType: 'EMAIL_ACTIVATED',
                actorId: 'system',
                targetId: account.user_id,
                email: account.email,
                destinationMasked: maskEmailAddress(liveForward || account.destination_email),
                result: 'SUCCESS',
                detail: 'Re-enabled directly in Cloudflare Email Routing',
              });
              summary.driftUpdated++;
            }
          }
        }
      }
    });
  }

  // Phase 3: Refresh mirror of @opusclient.com routing rules and domain-scoped destination stats.
  if (mutatedCloudflare) {
    rules = (await cf.listRoutingRules()).filter((r) => isManagedDomainEmail(extractRuleSourceEmail(r), domain));
  }
  const latestAccounts = listEmailAccounts(guild.id);
  const byRuleId = new Map(latestAccounts.filter((a) => a.cf_rule_id).map((a) => [a.cf_rule_id!, a]));
  const byEmail = new Map(latestAccounts.map((a) => [a.email.toLowerCase(), a]));
  const syncedAt = Date.now();

  const mirrorRows = rules
    .map((rule) => {
      const sourceEmail = extractRuleSourceEmail(rule);
      if (!sourceEmail || !isManagedDomainEmail(sourceEmail, domain)) return null;
      const forward = extractRuleForwardEmail(rule);
      const linked = byRuleId.get(rule.id) ?? byEmail.get(sourceEmail) ?? null;
      const parsedMeta = parseOpusRuleMetadata(rule.name);
      const destAddr = forward ? addressByEmail.get(forward) : null;
      return {
        cf_rule_id: rule.id,
        email: sourceEmail,
        action_type: extractRuleActionType(rule),
        destination_email: forward,
        cf_destination_id: destAddr?.id ?? null,
        enabled: rule.enabled ? 1 : 0,
        rule_name: rule.name,
        managed_by_opus: linked || parsedMeta ? 1 : 0,
        linked_user_id: linked?.user_id ?? null,
        last_synced_at: syncedAt,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  replaceCloudflareRuleMirror(guild.id, mirrorRows);
  summary.totalCloudflareRules = mirrorRows.length;
  summary.unlinkedCloudflareRules = mirrorRows.filter((r) => !r.linked_user_id).length;

  const domainDestinationEmails = new Set<string>();
  for (const r of mirrorRows) {
    if (r.destination_email) domainDestinationEmails.add(r.destination_email.toLowerCase());
  }
  for (const a of latestAccounts) {
    if (a.destination_email) domainDestinationEmails.add(a.destination_email.toLowerCase());
    if (a.pending_destination_email) domainDestinationEmails.add(a.pending_destination_email.toLowerCase());
  }
  const scopedAddresses = addresses.filter((a) => domainDestinationEmails.has(a.email.toLowerCase()));
  summary.totalDestinations = scopedAddresses.length;
  summary.verifiedDestinations = scopedAddresses.filter((a) => Boolean(a.verified)).length;

  return summary;
}

export async function reconcileEmailAccounts(guild: Guild): Promise<{
  checked: number;
  revoked: number;
  suspended: number;
  unsuspended: number;
  recoveredFromCloudflare: number;
  backfilledOnCloudflare: number;
  unlinkedCloudflareRules: number;
}> {
  if (guild.id !== config.guildId) {
    return {
      checked: 0,
      revoked: 0,
      suspended: 0,
      unsuspended: 0,
      recoveredFromCloudflare: 0,
      backfilledOnCloudflare: 0,
      unlinkedCloudflareRules: 0,
    };
  }

  const cfSync = await syncCloudflareEmailRecords(guild, { actorId: 'system' }).catch((error) => {
    console.warn('[email] Cloudflare sync failed during reconcile:', error instanceof Error ? error.message : String(error));
    return null;
  });

  const accounts = listEmailAccounts(guild.id);
  const stats = {
    checked: accounts.length,
    revoked: 0,
    suspended: 0,
    unsuspended: 0,
    recoveredFromCloudflare: cfSync?.recoveredFromCloudflare ?? 0,
    backfilledOnCloudflare: cfSync?.backfilledOnCloudflare ?? 0,
    unlinkedCloudflareRules: cfSync?.unlinkedCloudflareRules ?? 0,
  };

  for (const row of accounts) {
    let member: GuildMember | null = null;
    try {
      member = await guild.members.fetch(row.user_id);
    } catch (error) {
      const code = (error as { code?: number })?.code;
      if (code === 10007) {
        const outcome = await handleMemberLeaveEmail({ guild, id: row.user_id }).catch(() => 'unchanged' as const);
        if (outcome === 'revoked') stats.revoked++;
        else if (outcome === 'suspended') stats.suspended++;
      } else {
        console.warn(
          '[email] Skipping startup reconcile for member due to fetch error:',
          row.user_id,
          error instanceof Error ? error.message : String(error),
        );
      }
      continue;
    }
    const outcome = await syncMemberEmailOnRoleUpdate(member).catch(() => 'unchanged' as const);
    if (outcome === 'revoked') stats.revoked++;
    else if (outcome === 'suspended') stats.suspended++;
    else if (outcome === 'unsuspended') stats.unsuspended++;
  }
  return stats;
}
