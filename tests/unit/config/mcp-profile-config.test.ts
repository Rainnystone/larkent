import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultProfileConfig,
  normalizeProfileConfig,
  type ProfileConfig,
} from '../../../src/config/profile-schema';
import { loadRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { log } from '../../../src/core/logger';

const app = { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' as const };
const roots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function tmpRoot() {
  const root = await mkdtemp(join(tmpdir(), 'bridge-mcp-profile-'));
  roots.push(root);
  return root;
}

function baseProfile(extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    agentKind: 'claude',
    agent: { kind: 'claude' },
    accounts: { app },
    ...extra,
  };
}

describe('profile mcp config', () => {
  it('omits mcp from untouched profiles and leaves persisted config byte-clean', async () => {
    const root = await tmpRoot();
    const configPath = join(root, 'config.json');
    const fresh = createDefaultProfileConfig({ agentKind: 'claude', accounts: { app } });
    expect(fresh).not.toHaveProperty('mcp');
    for (const candidate of [undefined, {}, { enabled: true }, { enabled: true, servers: {} }, { servers: {} }]) {
      const cfg = normalizeProfileConfig(baseProfile(candidate === undefined ? {} : { mcp: candidate }));
      expect(cfg, JSON.stringify(candidate)).not.toHaveProperty('mcp');
    }
    await saveRootConfig({
      schemaVersion: 3, activeProfile: 'claude', preferences: {}, profiles: { claude: fresh },
    }, configPath);
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    expect(saved.profiles.claude).not.toHaveProperty('mcp');
    expect(saved.schemaVersion).toBe(3);
    const loaded = await loadRootConfig(configPath);
    expect(loaded?.profiles.claude).not.toHaveProperty('mcp');
  });

  it('accepts and round-trips mcp enabled, servers, and every SecretInput form', async () => {
    const root = await tmpRoot();
    const configPath = join(root, 'config.json');
    const mcp = {
      enabled: true,
      servers: {
        'my-plugin:drive': { enabled: true, auth: { source: 'exec', provider: 'bridge', id: 'mcp-my-plugin-drive' } },
        'my-plugin:plain': { auth: 'plain-secret-value' },
        'my-plugin:template': { enabled: false, auth: '${MCP_TOKEN}' },
        'my-plugin:env': { auth: { source: 'env', id: 'MCP_ENV_TOKEN' } },
        'my-plugin:file': { auth: { source: 'file', provider: 'files', id: 'token.txt' } },
      },
    };
    const profile = normalizeProfileConfig(baseProfile({ mcp }));
    expect(profile.mcp).toEqual({
      enabled: true,
      servers: {
        'my-plugin:drive': { enabled: true, auth: { source: 'exec', provider: 'bridge', id: 'mcp-my-plugin-drive' } },
        'my-plugin:env': { enabled: true, auth: { source: 'env', id: 'MCP_ENV_TOKEN' } },
        'my-plugin:file': { enabled: true, auth: { source: 'file', provider: 'files', id: 'token.txt' } },
        'my-plugin:plain': { enabled: true, auth: 'plain-secret-value' },
        'my-plugin:template': { enabled: false, auth: '${MCP_TOKEN}' },
      },
    });
    expect(profile.schemaVersion).toBe(3);
    await saveRootConfig({
      schemaVersion: 3, activeProfile: 'claude', preferences: {}, profiles: { claude: profile },
    }, configPath);
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    expect(saved.schemaVersion).toBe(3);
    expect(saved.profiles.claude.mcp).toEqual({
      enabled: true,
      servers: {
        'my-plugin:drive': { enabled: true, auth: { source: 'exec', provider: 'bridge', id: 'mcp-my-plugin-drive' } },
        'my-plugin:env': { enabled: true, auth: { source: 'env', id: 'MCP_ENV_TOKEN' } },
        'my-plugin:file': { enabled: true, auth: { source: 'file', provider: 'files', id: 'token.txt' } },
        'my-plugin:plain': { enabled: true, auth: 'plain-secret-value' },
        'my-plugin:template': { enabled: false, auth: '${MCP_TOKEN}' },
      },
    });
    const loaded = await loadRootConfig(configPath);
    expect(loaded?.profiles.claude?.mcp).toEqual(profile.mcp);
  });

  it('keeps the global kill switch and an empty server map', async () => {
    const root = await tmpRoot();
    const configPath = join(root, 'config.json');
    const profile = normalizeProfileConfig(baseProfile({ mcp: { enabled: false } }));
    expect(profile.mcp).toEqual({ enabled: false, servers: {} });
    await saveRootConfig({
      schemaVersion: 3, activeProfile: 'claude', preferences: {}, profiles: { claude: profile },
    }, configPath);
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    expect(saved.profiles.claude.mcp).toEqual({ enabled: false });
    const loaded = await loadRootConfig(configPath);
    expect(loaded?.profiles.claude?.mcp).toEqual({ enabled: false, servers: {} });
  });

  it('drops invalid entries and fields with warnings that never echo values, keeping unknown ids inert', () => {
    const warnings: unknown[][] = [];
    vi.spyOn(log, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args); });
    const sentinel = 'sentinel-secret-value-123';
    const cfg = normalizeProfileConfig(baseProfile({
      mcp: {
        enabled: 'yes',
        extra: sentinel,
        servers: {
          'my-plugin:drive': { enabled: true, auth: { source: 'exec', provider: 'bridge', id: 'mcp-my-plugin-drive' } },
          'my-plugin:plain': { auth: sentinel },
          'my-plugin:template': { auth: '${MCP_TOKEN}' },
          'my-plugin:extra-auth-key': { auth: { source: 'env', id: 'MCP_TOKEN_2', extra: sentinel } },
          'my-plugin:invalid-auth': { auth: { source: 'bogus', id: sentinel } },
          'my-plugin:bad-enabled': { enabled: 'no', auth: sentinel },
          'my-plugin:empty-auth': { auth: '' },
          'my-plugin:not-object': sentinel,
          'Bad Id': { auth: sentinel },
          'unknown:server': { enabled: false, auth: sentinel },
        },
      },
    } as Record<string, unknown>));
    expect(cfg.mcp).toEqual({
      enabled: true,
      servers: {
        'my-plugin:drive': { enabled: true, auth: { source: 'exec', provider: 'bridge', id: 'mcp-my-plugin-drive' } },
        'my-plugin:extra-auth-key': { enabled: true, auth: { source: 'env', id: 'MCP_TOKEN_2' } },
        'my-plugin:plain': { enabled: true, auth: sentinel },
        'my-plugin:template': { enabled: true, auth: '${MCP_TOKEN}' },
        'unknown:server': { enabled: false, auth: sentinel },
      },
    });
    expect(warnings.length).toBeGreaterThan(0);
    const warningText = JSON.stringify(warnings);
    expect(warningText).not.toContain(sentinel);
    expect(warningText).not.toContain('MCP_TOKEN_2');
    expect(warningText).not.toContain('${MCP_TOKEN}');
  });

  it('drops a non-object mcp block and wrong servers shape with a warning', () => {
    const warnings: unknown[][] = [];
    vi.spyOn(log, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args); });
    expect(normalizeProfileConfig(baseProfile({ mcp: 'secret-ish' }))).not.toHaveProperty('mcp');
    expect(normalizeProfileConfig(baseProfile({ mcp: { enabled: false, servers: ['secret-ish'] } })).mcp)
      .toEqual({ enabled: false, servers: {} });
    expect(warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(warnings)).not.toContain('secret-ish');
  });

  it('preserves existing profile fixtures without adding an mcp block', () => {
    const fixture = baseProfile({ workspaces: { default: '/repo' } }) as unknown as ProfileConfig;
    const normalized = normalizeProfileConfig({ ...fixture, mcp: { enabled: true } });
    expect(normalized).not.toHaveProperty('mcp');
    expect(Object.keys(normalized)).toEqual(Object.keys(normalizeProfileConfig(fixture)));
  });
});
