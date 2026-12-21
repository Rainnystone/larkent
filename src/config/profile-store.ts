import { chmod, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import * as lockfile from 'proper-lockfile';
import { writeFileAtomic } from '../platform/atomic-write';
import { isAgentKind, unknownAgentKindMessage, type AgentKind } from '../agent/registry';
import { resolveAppPaths } from './app-paths';
import {
  normalizeProfileConfig,
  type McpConfig,
  type ProfileConfig,
  type RootConfig,
} from './profile-schema';
import type { AppConfig } from './schema';
import {
  PROFILE_SCHEMA_VERSION,
  assertSupportedProfileSchemaVersion,
  isKnownProfileSchemaVersion,
  isLegacyProfileSchemaVersion,
  profileSchemaVersionOf,
  upgradeRootConfigDocument,
} from './migrations';

export interface LoadedRootConfig {
  root: RootConfig;
  upgraded: boolean;
}

export async function loadRootConfigWithMeta(path: string): Promise<LoadedRootConfig | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    const version = profileSchemaVersionOf(parsed);
    assertSupportedProfileSchemaVersion(version);
    if (isLegacyProfileSchemaVersion(version)) {
      // Only a recognized v1 app document belongs to migrateV1ToV2. A
      // damaged current document must never look like a missing config.
      const legacy = parsed as Partial<AppConfig> & { app?: AppConfig['accounts']['app'] } | null;
      const app = legacy?.accounts?.app ?? legacy?.app;
      if (!app?.id || !app.secret || (app.tenant !== 'feishu' && app.tenant !== 'lark')) {
        throw new Error('legacy config is missing accounts.app');
      }
      return undefined;
    }
    const upgraded = upgradeRootConfigDocument(parsed);
    return {
      root: normalizeRootConfig(upgraded.document as unknown as RootConfig),
      upgraded: upgraded.upgraded,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function loadRootConfig(path: string): Promise<RootConfig | undefined> {
  return (await loadRootConfigWithMeta(path))?.root;
}

function normalizeRootConfig(root: RootConfig): RootConfig {
  const profiles: RootConfig['profiles'] = {};
  for (const [name, profile] of Object.entries(root.profiles)) {
    profiles[name] = normalizeProfileConfig(profile);
  }
  const migrations = normalizeRootMigrations(root.migrations);
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    activeProfile: root.activeProfile,
    preferences: {},
    ...(root.secrets ? { secrets: root.secrets } : {}),
    ...(migrations ? { migrations } : {}),
    profiles,
  };
}

export async function saveRootConfig(root: RootConfig, path: string): Promise<void> {
  await writeFileAtomic(path, formatRootConfig(root), { mode: 0o600 });
}

export function formatRootConfig(root: RootConfig): string {
  return `${JSON.stringify(serializeRootConfig(root), null, 2)}\n`;
}

/** On-disk MCP shape: empty `servers` is omitted instead of written as `{}`. */
type StoredMcpConfig = Omit<McpConfig, 'servers'> & {
  servers?: McpConfig['servers'];
};

type StoredProfileConfig = Pick<
  ProfileConfig,
  | 'schemaVersion'
  | 'agent'
  | 'agentKind'
  | 'mode'
  | 'instance'
  | 'accounts'
  | 'secrets'
  | 'preferences'
  | 'access'
  | 'workspaces'
  | 'permissions'
  | 'codex'
  | 'attachments'
  | 'comments'
  | 'meeting'
  | 'larkCli'
  | 'automations'
  | 'keepAwake'
> & {
  mcp?: StoredMcpConfig;
};

type StoredRootConfig = Omit<RootConfig, 'preferences' | 'profiles'> & {
  preferences: Record<string, never>;
  profiles: Record<string, StoredProfileConfig>;
};

function serializeRootConfig(root: RootConfig): StoredRootConfig {
  const profiles: StoredRootConfig['profiles'] = {};
  for (const [name, profile] of Object.entries(root.profiles)) {
    profiles[name] = serializeProfileConfig(profile);
  }
  const migrations = normalizeRootMigrations(root.migrations);
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    activeProfile: root.activeProfile,
    preferences: {},
    ...(root.secrets ? { secrets: root.secrets } : {}),
    ...(migrations ? { migrations } : {}),
    profiles,
  };
}

function serializeProfileConfig(profile: ProfileConfig): StoredProfileConfig {
  return {
    schemaVersion: profile.schemaVersion,
    agent: profile.agent,
    agentKind: profile.agentKind,
    mode: profile.mode,
    ...(profile.instance ? { instance: profile.instance } : {}),
    accounts: profile.accounts,
    ...(profile.secrets ? { secrets: profile.secrets } : {}),
    preferences: profile.preferences,
    access: profile.access,
    workspaces: profile.workspaces,
    permissions: profile.permissions,
    ...(profile.codex ? { codex: profile.codex } : {}),
    attachments: profile.attachments,
    comments: {},
    meeting: profile.meeting,
    larkCli: profile.larkCli,
    automations: profile.automations,
    keepAwake: profile.keepAwake,
    ...(profile.mcp ? { mcp: serializeMcp(profile.mcp) } : {}),
  };
}

function serializeMcp(mcp: McpConfig): StoredMcpConfig {
  const servers = Object.entries(mcp.servers).sort(([a], [b]) => a.localeCompare(b));
  return {
    enabled: mcp.enabled,
    ...(servers.length
      ? {
          servers: Object.fromEntries(servers.map(([id, binding]) => [
            id,
            { enabled: binding.enabled, ...(binding.auth !== undefined ? { auth: binding.auth } : {}) },
          ])),
        }
      : {}),
  };
}

export async function withConfigFileLock<T>(configPath: string, fn: () => Promise<T>): Promise<T> {
  const lockTarget = `${configPath}.lock`;
  await mkdir(dirname(lockTarget), { recursive: true });
  await writeFile(lockTarget, '', { flag: 'a', mode: 0o600 });
  await chmod(lockTarget, 0o600).catch(() => {});
  const release = await lockfile.lock(lockTarget, {
    realpath: false,
    stale: 30_000,
    update: 10_000,
    retries: {
      retries: 10,
      minTimeout: 10,
      maxTimeout: 100,
    },
  });
  try {
    return await fn();
  } finally {
    await release();
  }
}

export async function readActiveProfile(rootDir?: string): Promise<string | undefined> {
  const activeProfileFile = join(
    rootDir ?? process.env.LARK_CHANNEL_HOME ?? resolveAppPaths().rootDir,
    'active-profile',
  );
  try {
    const text = await readFile(activeProfileFile, 'utf8');
    const profile = text.trim();
    return profile || undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function writeActiveProfile(rootDir: string, profile: string): Promise<void> {
  const activeProfileFile = join(rootDir, 'active-profile');
  await writeFileAtomic(activeProfileFile, `${profile}\n`, { mode: 0o600 });
}

export function runtimeProfileConfig(root: RootConfig, profile: string): AppConfig & ProfileConfig {
  const cfg = root.profiles[profile];
  if (!cfg) {
    throw new Error(`profile not found: ${profile}`);
  }
  return {
    ...cfg,
    ...(cfg.secrets ?? root.secrets ? { secrets: cfg.secrets ?? root.secrets } : {}),
  };
}

export function createRootConfig(profile: string, cfg: ProfileConfig, secrets = cfg.secrets): RootConfig {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    activeProfile: profile,
    preferences: {},
    ...(secrets ? { secrets } : {}),
    migrations: { permissionDefaultsV1: [profile] },
    profiles: {
      [profile]: {
        ...cfg,
        secrets: undefined,
      },
    },
  };
}

export function isRootConfig(value: unknown): value is RootConfig {
  if (!value || typeof value !== 'object') return false;
  const root = value as Partial<RootConfig>;
  return (
    isKnownProfileSchemaVersion(profileSchemaVersionOf(value)) &&
    Boolean(root.profiles && typeof root.profiles === 'object')
  );
}

export function hasPermissionDefaultsMigration(root: RootConfig, profile: string): boolean {
  return root.migrations?.permissionDefaultsV1?.includes(profile) ?? false;
}

export function markPermissionDefaultsMigration(root: RootConfig, profile: string): RootConfig {
  const permissionDefaultsV1 = uniqueSortedStrings([
    ...(root.migrations?.permissionDefaultsV1 ?? []),
    profile,
  ]);
  return {
    ...root,
    migrations: {
      ...root.migrations,
      permissionDefaultsV1,
    },
  };
}

function normalizeRootMigrations(input: RootConfig['migrations'] | undefined): RootConfig['migrations'] | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const permissionDefaultsV1 = uniqueSortedStrings(input.permissionDefaultsV1);
  return permissionDefaultsV1.length > 0 ? { permissionDefaultsV1 } : undefined;
}

function uniqueSortedStrings(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => value.length > 0))]
    .sort();
}

export interface RemoveProfileOptions {
  purge?: boolean;
  now?: () => Date;
}

export interface RemoveProfileResult {
  root: RootConfig;
  archivedTo?: string;
  purged?: boolean;
  restore?: () => Promise<void>;
  cleanup?: () => Promise<void>;
}

export async function removeProfile(
  root: RootConfig,
  profile: string,
  rootDir: string,
  opts: RemoveProfileOptions = {},
): Promise<RemoveProfileResult> {
  if (!root.profiles[profile]) throw new Error(`profile not found: ${profile}`);
  const next: RootConfig = {
    ...root,
    profiles: { ...root.profiles },
  };
  delete next.profiles[profile];
  if (root.activeProfile === profile) {
    next.activeProfile = Object.keys(next.profiles).sort((a, b) => a.localeCompare(b))[0] ?? '';
  }
  const profileDir = resolveAppPaths({ rootDir, profile }).profileDir;
  if (opts.purge) {
    if (!(await pathExists(profileDir))) return { root: next, purged: true };
    const trashDir = join(rootDir, '.trash');
    await mkdir(trashDir, { recursive: true });
    const stagedTo = await nextArchivePath(trashDir, profile, opts.now?.() ?? new Date());
    await rename(profileDir, stagedTo);
    return {
      root: next,
      archivedTo: stagedTo,
      purged: true,
      restore: async () => {
        await rename(stagedTo, profileDir);
      },
      cleanup: async () => {
        await rm(stagedTo, { recursive: true, force: true });
        await rmdir(trashDir).catch(() => {});
      },
    };
  }

  const trashDir = join(rootDir, '.trash');
  await mkdir(trashDir, { recursive: true });
  const archivedTo = await nextArchivePath(trashDir, profile, opts.now?.() ?? new Date());
  await rename(profileDir, archivedTo);
  return {
    root: next,
    archivedTo,
    restore: async () => {
      await rename(archivedTo, profileDir);
    },
  };
}

async function nextArchivePath(trashDir: string, profile: string, now: Date): Promise<string> {
  const base = join(trashDir, `${profile}-${archiveTimestamp(now)}`);
  for (let suffix = 0; ; suffix++) {
    const candidate = suffix === 0 ? base : `${base}-${suffix}`;
    if (!(await pathExists(candidate))) return candidate;
  }
}

function archiveTimestamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export function agentKindFromString(value: string | undefined): AgentKind | undefined {
  if (value === undefined || value === '') return undefined;
  if (isAgentKind(value)) return value;
  throw new Error(`unsupported agent: ${value}. ${unknownAgentKindMessage(value)}`);
}
