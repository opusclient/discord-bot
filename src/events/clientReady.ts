import type { Client, ClientEvents } from 'discord.js';
import { initializeAuthorityIntegrity, startAuthorityMonitoring } from '../services/roleIntegrity.js';
import { initializeOsiStructure } from '../services/osiStructure.js';
import { ActivityType, Events } from 'discord.js';
import { config, configuredGuildIds } from '../config.js';
import { reconcileVerifiedMembers } from '../services/accountRoles.js';
import { startAccountLinkWebhook } from '../services/accountLinkWebhook.js';
import { startOverlayBridge } from '../services/overlayBridge.js';
import { refreshAuditLogNotice } from '../services/auditlog.js';
import { buildSetupSummaryEmbed, refreshMutedCmdsNotice, runInstall } from '../services/install.js';
import { sendModLog } from '../services/log.js';
import { initScheduler } from '../services/scheduler.js';
import { AUTO_INSTALL_ENV } from '../services/restart.js';
import { refreshStatusMessage, startStatusLoop } from '../services/status.js';
import { refreshServerStatsMessage, startServerStatsLoop } from '../services/serverstats.js';
import { refreshWebStatusMessage, startWebStatusLoop } from '../services/webstatus.js';
import { refreshTrapMessage } from '../services/trap.js';
import { refreshVerifyMessage } from '../services/verify.js';
import { refreshSelfRolesPanelMessage } from '../services/selfroles.js';
import { refreshTicketPanelMessage } from '../services/tickets.js';
import { reconcileStaffNicknames } from '../services/staffNicknames.js';
import { reconcileAllRoleBranches } from '../services/roleBranchService.js';
import { startRoleSyncMonitor, syncAllConfiguredGuilds } from '../services/roleSync.js';
import { reconcileEmailAccounts } from '../services/emailService.js';
import { runEmailVerificationPoll, startEmailVerificationPoller } from '../services/emailUi.js';
import { syncGuildSlashCommands } from '../services/slashSync.js';
import { inviteTracker } from '../services/inviteTracker.js';
import { initializeLogIntegrity, startLogIntegrityMonitoring } from '../services/logIntegrity.js';
import { startDictateWebServer } from '../services/dictateWeb.js';
import { startAdminMcpServer } from '../services/adminMcpServer.js';

export const name = Events.ClientReady;
export const once = true;

export async function execute(client: Client) {
  if (!client.user) return;
  console.log(`[bot] Logged in as ${client.user.tag} (${client.guilds.cache.size} guild(s)).`);
  const guildIds = configuredGuildIds();
  for (const guildId of guildIds) {
    if (!client.guilds.cache.has(guildId)) {
      console.warn(`[bot] WARNING: the bot is not in the configured guild (${guildId}).`);
    }
  }
  client.user.setPresence({
    status: 'online',
    activities: [{ name: 'Opus Client • Moderation', type: ActivityType.Watching }],
  });
  void initializeLogIntegrity(client).catch(error =>
    console.error('[log-integrity] Initialization failed:', error.message));
  startLogIntegrityMonitoring(client);
  startDictateWebServer(client);
  startAdminMcpServer(client);
  let hasActiveGuild = false;
  for (const guildId of guildIds) {
    const targetGuild = client.guilds.cache.get(guildId);
    if (!targetGuild) continue;
    hasActiveGuild = true;
    await initializeAuthorityIntegrity(targetGuild)
      .then(() => initializeOsiStructure(targetGuild, client))
      .catch(error => console.error(`[OSI] Initialization failed (${guildId}):`, error.message));
    await inviteTracker.initialize(targetGuild)
      .then(count => console.log(`[invites] Initial invite snapshot (${guildId}):`, count))
      .catch(error => console.error(`[invites] Cannot initialize tracking (${guildId}):`, error.message));
  }
  if (hasActiveGuild) {
    startAuthorityMonitoring(client);
  }
  initScheduler(client);
  await syncGuildSlashCommands(client as Parameters<typeof syncGuildSlashCommands>[0]).then(result => console.log('[slash-sync] Guild commands:', JSON.stringify(result))).catch(error => console.error('[slash-sync] Synchronization failed:', error.message));
  const primaryGuild = client.guilds.cache.get(config.guildId);
  if (primaryGuild && config.verify.enabled) {
    await reconcileVerifiedMembers(primaryGuild).then(count => console.log('[verify] Account role reconciliation: ' + count)).catch(error => console.error('[verify] Account role reconciliation failed:', error.message));
  }
  startAccountLinkWebhook(client);
  startOverlayBridge(client);
  for (const guildId of guildIds) {
    const g = client.guilds.cache.get(guildId);
    if (!g) continue;
    await reconcileAllRoleBranches(g).then(result => console.log(`[role-branch] Startup reconciliation (${guildId}):`, JSON.stringify(result))).catch(error => console.error(`[role-branch] Startup reconciliation failed (${guildId}):`, error.message));
    await reconcileStaffNicknames(g).then(result => console.log(`[staff-nicknames] Startup reconciliation (${guildId}):`, JSON.stringify(result))).catch(error => console.error(`[staff-nicknames] Startup reconciliation failed (${guildId}):`, error.message));
  }
  await syncAllConfiguredGuilds(client).then(results => {
    if (results.length) console.log('[role-sync] Startup UID sync:', JSON.stringify(results.map(({ targetGuildId, scanned, updated, unchanged, blocked, failed }) => ({ targetGuildId, scanned, updated, unchanged, blocked, failed }))));
  }).catch(error => console.error('[role-sync] Startup UID sync failed:', error.message));
  startRoleSyncMonitor(client);
  if (primaryGuild) {
    await reconcileEmailAccounts(primaryGuild).then(result => console.log('[email] Startup reconciliation:', JSON.stringify(result))).catch(error => console.error('[email] Startup reconciliation failed:', error.message));
    await runEmailVerificationPoll(client).catch(error => console.warn('[email] Startup verification poll failed:', error instanceof Error ? error.message : String(error)));
    startEmailVerificationPoller(client);
  }

  // Restarted via =restart / restart command: the new instance boots with
  // OPUS_SYSTEM_AUTO_INSTALL=1 and re-runs the full setup automatically. The flag is
  // cleared right away so it can never leak into child processes (deploy, scripts).
  if (process.env[AUTO_INSTALL_ENV] === '1') {
    delete process.env[AUTO_INSTALL_ENV];
    for (const guildId of guildIds) {
      const guild = client.guilds.cache.get(guildId);
      if (!guild) continue;
      console.log(`[install] Auto-install boot flag found - running the full setup (${guildId}).`);
      try {
        const results = await runInstall(client, guild);
        const failed = results.filter((r) => r.status === 'Failed').length;
        console.log(`[install] Auto-install finished (${guildId}): ${results.length} step(s), ${failed} failed.`);
        await sendModLog(
          guild,
          buildSetupSummaryEmbed(results, {
            title: 'Auto-Install (Restart)',
            description: 'The setup was re-run automatically after the restart.',
            report: true,
          }),
        );
      } catch (err) {
        console.error(`[install] Auto-install failed (${guildId}):`, (err instanceof Error ? err.message : String(err)));
      }
    }
  }

  for (const guildId of guildIds) {
    if (!client.guilds.cache.has(guildId)) continue;
    await refreshTrapMessage(client, guildId).catch((err) => console.error(`[trap] Initial refresh failed (${guildId}):`, (err instanceof Error ? err.message : String(err))));
    await refreshVerifyMessage(client, guildId).catch((err) => console.error(`[verify] Initial refresh failed (${guildId}):`, (err instanceof Error ? err.message : String(err))));
    await refreshMutedCmdsNotice(client, guildId).catch((err) =>
      console.error(`[install] Initial muted-commands notice refresh failed (${guildId}):`, (err instanceof Error ? err.message : String(err))),
    );
    await refreshAuditLogNotice(client, guildId).catch((err) =>
      console.error(`[auditlog] Initial audit log notice refresh failed (${guildId}):`, (err instanceof Error ? err.message : String(err))),
    );
    await refreshTicketPanelMessage(client, guildId).catch((err) => console.error(`[tickets] Initial panel refresh failed (${guildId}):`, (err instanceof Error ? err.message : String(err))));
    await refreshSelfRolesPanelMessage(client, guildId).catch((err) =>
      console.error(`[selfroles] Initial refresh failed (${guildId}):`, (err instanceof Error ? err.message : String(err))),
    );
  }
  await refreshStatusMessage(client).catch((err) => console.error('[status] Initial refresh failed:', (err instanceof Error ? err.message : String(err))));
  startStatusLoop(client);
  await refreshServerStatsMessage(client).catch((err) =>
    console.error('[serverStats] Initial refresh failed:', (err instanceof Error ? err.message : String(err))),
  );
  startServerStatsLoop(client);
  await refreshWebStatusMessage(client).catch((err) =>
    console.error('[web-status] Initial refresh failed:', (err instanceof Error ? err.message : String(err))),
  );
  startWebStatusLoop(client);
}
