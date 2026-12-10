import { REST, Routes } from 'discord.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { assertConfig, config, configuredGuildIds } from './config.js';
import { loadCommands } from './utils/loaders.js';

type OptionDefinition = {
  name: string;
  type: number;
  required?: boolean;
  options?: OptionDefinition[];
};

type CommandDefinition = {
  name: string;
  description?: string;
  options?: OptionDefinition[];
};

type CommandDifference = {
  missing: string[];
  outdated: string[];
  extra: string[];
};

type CommandRegistry = {
  global: CommandDefinition[];
  guild: CommandDefinition[];
};

function requireCommandList(value: unknown): CommandDefinition[] {
  if (!Array.isArray(value) || !value.every(
    item => item && typeof item === 'object' && typeof item.name === 'string'
  )) {
    throw new TypeError('Invalid Discord application command registry response');
  }
  return value as CommandDefinition[];
}

function shape(command: CommandDefinition) {
  return {
    name: command.name,
    description: command.description,
    options: (command.options ?? []).map(option => ({
      name: option.name,
      type: option.type,
      required: !!option.required,
      options: (option.options ?? []).map(sub => ({
        name: sub.name,
        type: sub.type,
        required: !!sub.required,
      })),
    })),
  };
}

function signatures(commands: CommandDefinition[]): Map<string, string> {
  return new Map(commands.map(command => [command.name, JSON.stringify(shape(command))]));
}

function diff(actual: CommandDefinition[], expected: CommandDefinition[]): CommandDifference {
  const left = signatures(actual);
  const right = signatures(expected);
  return {
    missing: [...right.keys()].filter(key => !left.has(key)),
    outdated: [...right.keys()].filter(key => left.has(key) && left.get(key) !== right.get(key)),
    extra: [...left.keys()].filter(key => !right.has(key)),
  };
}

function empty(result: CommandDifference): boolean {
  return result.missing.length === 0 &&
    result.outdated.length === 0 &&
    result.extra.length === 0;
}

if (!process.argv.includes('--check') && process.env.OPUS_TS_ALLOW_COMMAND_DEPLOY !== '1') {
  throw new Error('The TypeScript slash-command registry is read-only until OPUS_TS_ALLOW_COMMAND_DEPLOY=1 is explicitly set.');
}

assertConfig({ requireGuild: true });

const root = path.dirname(fileURLToPath(import.meta.url));
const commands = await loadCommands(path.join(root, 'commands'), new Map());
const desired = requireCommandList([...commands.values()].map(command => command.data.toJSON()));
const rest = new REST({ version: '10' }).setToken(config.token);

const guildFlag = process.argv.find(arg => arg.startsWith('--guild='))?.split('=')[1] ?? '';
const targetGuildIds = guildFlag ? [guildFlag] : configuredGuildIds();

async function readRemote(guildId: string): Promise<CommandRegistry> {
  const [global, guild] = await Promise.all([
    rest.get(Routes.applicationCommands(config.clientId)),
    rest.get(Routes.applicationGuildCommands(config.clientId, guildId)),
  ]);
  return { global: requireCommandList(global), guild: requireCommandList(guild) };
}

try {
  const self = await rest.get(Routes.user('@me')) as { bot?: boolean; id?: string };
  if (!self.bot || self.id !== config.clientId) {
    throw new Error('Token belongs to a different Discord application');
  }

  for (const guildId of targetGuildIds) {
    const current = await readRemote(guildId);
    console.log(JSON.stringify({
      stage: 'audit',
      guildId,
      expected: desired.length,
      guild: current.guild.length,
      global: current.global.length,
      guildDifferences: diff(current.guild, desired),
      globalCommandNames: current.global.map(command => command.name),
    }));

    if (process.argv.includes('--check')) continue;

    const dir = path.join(root, '../data/backups');
    await mkdir(dir, { recursive: true });
    const backup = path.join(
      dir,
      `slash-commands-before-migration-${guildId}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    );
    await writeFile(backup, JSON.stringify({
      guildId,
      applicationId: config.clientId,
      previousGuild: current.guild,
      previousGlobal: current.global,
      desired,
    }, null, 2), { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({ stage: 'backup', guildId, path: backup }));

    await rest.put(Routes.applicationGuildCommands(config.clientId, guildId), { body: desired });
    const staged = await readRemote(guildId);
    const guildDiff = diff(staged.guild, desired);
    if (!empty(guildDiff)) {
      throw new Error(`Guild slash command verification failed (${guildId}): ` + JSON.stringify(guildDiff));
    }
    console.log(JSON.stringify({ stage: 'guild-updated', guildId, count: staged.guild.length }));

    if (staged.global.length) {
      await rest.put(Routes.applicationCommands(config.clientId), { body: [] });
    }

    const final = await readRemote(guildId);
    const differences = diff(final.guild, desired);
    const complete = empty(differences) && final.global.length === 0;
    console.log(JSON.stringify({
      stage: 'verified',
      complete,
      guildId,
      guildCount: final.guild.length,
      globalCount: final.global.length,
      differences,
      names: final.guild.map(command => command.name).sort(),
    }));
    if (!complete) process.exitCode = 2;
  }
} catch (error) {
  console.error('[slash-deploy]', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
