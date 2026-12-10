import { config, configuredGuildIds } from '../config.js';
import type { Client, ApplicationCommandData, Guild } from 'discord.js';

type ShapeOption = { name: string; type: number; required?: boolean; options?: ShapeOption[] };
type ShapeCommand = {
  name: string;
  description?: string;
  default_member_permissions?: string | null;
  defaultMemberPermissions?: bigint | string | null;
  options?: ShapeOption[];
};
type RegistryDifference = { missing: string[]; outdated: string[]; extra: string[] };
type SlashClient = Client & { commands: Map<string, { data: { toJSON(): ApplicationCommandData } }> };


export const commandShape = (command: ShapeCommand) => {
  const rawPermissions = command.default_member_permissions ?? command.defaultMemberPermissions ?? null;
  return {
    name:command.name,
    description:command.description,
    default_member_permissions: rawPermissions === null ? null : String(rawPermissions),
    options:(command.options??[]).map(option=>({
      name:option.name,
      type:option.type,
      required:!!option.required,
      options:(option.options??[]).map(sub=>({
        name:sub.name,
        type:sub.type,
        required:!!sub.required
      }))
    }))
  };
};

export function commandDifferences(actual: ShapeCommand[],desired: ShapeCommand[]): RegistryDifference{
  const existing=new Map(actual.map(command=>[command.name,JSON.stringify(commandShape(command))]));
  const expected=new Map(desired.map(command=>[command.name,JSON.stringify(commandShape(command))]));
  return {
    missing:[...expected.keys()].filter(name=>!existing.has(name)),
    outdated:[...expected.keys()].filter(name=>existing.has(name)&&existing.get(name)!==expected.get(name)),
    extra:[...existing.keys()].filter(name=>!expected.has(name))
  };
}

export const registriesMatch = (result: RegistryDifference): boolean =>
  result.missing.length===0&&result.outdated.length===0&&result.extra.length===0;

export async function syncOneGuildSlashCommands(guild: Guild, client: SlashClient) {
  const commandData = [...client.commands.values()].map(command => command.data.toJSON());
  const expected = commandData as ShapeCommand[];
  const current = [...(await guild.commands.fetch()).values()].map(command => command.toJSON()) as ShapeCommand[];
  const differences = commandDifferences(current, expected);
  if (registriesMatch(differences)) {
    return { guildId: guild.id, changed: false, count: current.length, differences };
  }
  await guild.commands.set(commandData);
  const verified = [...(await guild.commands.fetch()).values()].map(command => command.toJSON()) as ShapeCommand[];
  const remaining = commandDifferences(verified, expected);
  if (!registriesMatch(remaining)) {
    throw new Error(`Post-registration slash-command mismatch for ${guild.id}: ` + JSON.stringify(remaining));
  }
  return { guildId: guild.id, changed: true, count: verified.length, differences };
}

export async function syncGuildSlashCommands(client: SlashClient) {
  const guildIds = configuredGuildIds();
  const primary = client.guilds.cache.get(config.guildId);
  if (!primary && !guildIds.length) throw new Error('Configured Discord guild is not in the bot cache');

  const results = [];
  for (const guildId of guildIds) {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      console.warn(`[slash-sync] Configured guild ${guildId} is not in bot cache; skipping sync.`);
      continue;
    }
    results.push(await syncOneGuildSlashCommands(guild, client));
  }
  if (!results.length) throw new Error('Configured Discord guild is not in the bot cache');
  if (results.length === 1) return results[0];
  return {
    changed: results.some(item => item.changed),
    count: results.reduce((sum, item) => sum + item.count, 0),
    guilds: results,
  };
}
