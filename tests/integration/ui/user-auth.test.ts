import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig, writeActiveProfile } from '../../../src/config/profile-store';
import { startUiServer } from '../../../src/ui/server';
import type { UiServerHandle, UiSupervisor } from '../../../src/ui/types';
import { installFakeLarkCli, type FakeLarkCli, type FakeLarkCliResponse } from '../../helpers/fake-lark-cli';

const app = { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' as const };

const roots: string[] = [];
let handle: UiServerHandle;
let rootDir: string;
let base: string;

function stubSupervisor(): UiSupervisor {
  return {
    isOnline: () => false,
    controlsFor: () => undefined,
    channelFor: () => undefined,
    list: () => [],
    startProfile: async () => {},
    stopProfile: async () => {},
    restartProfile: async () => {},
  };
}

function get(path: string, token = handle.token) {
  return fetch(`${base}${path}`, { headers: { 'x-ui-token': token } });
}
function post(path: string, body: unknown, token = handle.token) {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'x-ui-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function json(res: Response): Promise<any> {
  return res.json();
}

function authStatusJson(user: Record<string, unknown>) {
  return {
    appId: 'cli_test',
    brand: 'feishu',
    defaultAs: 'auto',
    identities: {
      bot: { status: 'ready', available: true, message: 'Bot identity: ready' },
      user,
    },
    identity: 'user',
  };
}

/** Mirrors lark-cli 1.0.100 auth status output for a token in its refresh window. */
const needsRefreshUser = {
  status: 'needs_refresh',
  available: true,
  openId: 'ou_owner',
  userName: 'Owner',
  tokenStatus: 'needs_refresh',
  scope: 'im:chat:read im:chat.members:write_only',
  message: 'User identity: needs refresh (will auto-refresh on next user API call)',
};

async function useLarkCli(responses: readonly FakeLarkCliResponse[]): Promise<FakeLarkCli> {
  const fake = await installFakeLarkCli(rootDir, responses);
  vi.stubEnv('PATH', `${fake.directory}${delimiter}${process.env.PATH ?? ''}`);
  return fake;
}

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'bridge-ui-user-auth-'));
  roots.push(rootDir);
  await mkdir(join(rootDir, 'profiles', 'claude'), { recursive: true });
  await saveRootConfig(
    createRootConfig('claude', createDefaultProfileConfig({ agentKind: 'claude', mode: 'personal', accounts: { app } })),
    join(rootDir, 'config.json'),
  );
  await writeActiveProfile(rootDir, 'claude');
  handle = await startUiServer({ supervisor: stubSupervisor(), version: 'test', rootDir });
  base = `http://127.0.0.1:${handle.port}`;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await handle.close();
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe('console user authorization with a needs_refresh authorization', () => {
  it('reports needs_refresh as usable and runs plain auth status with the profile environment', async () => {
    const fake = await useLarkCli([{ json: authStatusJson(needsRefreshUser) }]);

    const res = await get('/api/auth/status?profile=claude');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      loggedIn: true,
      userName: 'Owner',
      openId: 'ou_owner',
      scopes: ['im:chat:read', 'im:chat.members:write_only'],
    });
    // No expiry timestamp, pending-refresh flag or other refresh state is exposed to the console.
    expect(Object.keys(body).sort()).toEqual(['loggedIn', 'openId', 'scopes', 'userName']);

    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
    expect(calls[0]?.env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'claude',
      LARK_CHANNEL_HOME: rootDir,
      LARK_CHANNEL_CONFIG: join(rootDir, 'profiles', 'claude', 'lark-cli-source', 'config.json'),
      LARKSUITE_CLI_CONFIG_DIR: join(rootDir, 'profiles', 'claude', 'lark-cli'),
    });
  });

  it('keeps a verify_failed authorization not logged in on the status endpoint', async () => {
    const fake = await useLarkCli([
      {
        json: authStatusJson({
          status: 'verify_failed',
          available: false,
          verified: false,
          tokenStatus: 'needs_refresh',
          message: 'User identity: verify failed: server rejected token',
        }),
      },
    ]);

    const res = await get('/api/auth/status?profile=claude');
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ loggedIn: false, scopes: [] });
    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
  });

  it('lists chats for a needs_refresh authorization without starting the device flow', async () => {
    const fake = await useLarkCli([
      { json: authStatusJson(needsRefreshUser) },
      { json: { ok: true, identity: 'user', data: { has_more: false, chats: [{ chat_id: 'oc_1', name: '产品群' }] } } },
    ]);

    const status = await json(await get('/api/auth/status?profile=claude'));
    expect(status.loggedIn).toBe(true);
    expect(status.scopes).toContain('im:chat:read');

    const res = await get('/api/user-chats?profile=claude');
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      botKnown: false,
      chats: [{ id: 'oc_1', name: '产品群', botInIt: false }],
    });

    const calls = await fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
    expect(calls[1]?.args).toEqual([
      'im',
      '+chat-list',
      '--as',
      'user',
      '--json',
      '--sort',
      'active_time',
      '--page-size',
      '8',
    ]);
    expect(calls.some((call) => call.args.includes('login'))).toBe(false);
    expect(calls.some((call) => call.args.includes('--verify'))).toBe(false);
  });

  it('searches chats for a needs_refresh authorization without starting the device flow', async () => {
    const fake = await useLarkCli([
      { json: authStatusJson(needsRefreshUser) },
      { json: { data: { chats: [{ chat_id: 'oc_2', name: '产品研发群' }] } } },
    ]);

    const status = await json(await get('/api/auth/status?profile=claude'));
    expect(status.loggedIn).toBe(true);

    const res = await get(`/api/user-chats?profile=claude&query=${encodeURIComponent('产品')}`);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      botKnown: false,
      chats: [{ id: 'oc_2', name: '产品研发群', botInIt: false }],
    });

    const calls = await fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toEqual([
      'im',
      '+chat-search',
      '--as',
      'user',
      '--json',
      '--query',
      '产品',
      '--page-size',
      '8',
    ]);
    expect(calls.some((call) => call.args.includes('login'))).toBe(false);
  });

  it('shows the ordinary error when listing chats fails for a needs_refresh authorization', async () => {
    const fake = await useLarkCli([
      { json: authStatusJson(needsRefreshUser) },
      {
        code: 1,
        stderr: JSON.stringify({ ok: false, error: { type: 'api', message: 'network unreachable' } }),
      },
    ]);

    const status = await json(await get('/api/auth/status?profile=claude'));
    expect(status.loggedIn).toBe(true);

    const res = await get('/api/user-chats?profile=claude');
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: '列出群失败：network unreachable' });

    const calls = await fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toContain('+chat-list');
    expect(calls.some((call) => call.args.includes('login'))).toBe(false);
  });

  it('pulls a bot into a chat for a needs_refresh authorization when the add-member scope is granted', async () => {
    const fake = await useLarkCli([
      { json: authStatusJson(needsRefreshUser) },
      { json: { data: {} } },
    ]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true, pending: false });

    const calls = await fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
    expect(calls[1]?.args).toEqual([
      'im',
      'chat.members',
      'create',
      '--chat-id',
      'oc_1',
      '--member-id-type',
      'app_id',
      '--data',
      JSON.stringify({ id_list: ['cli_test'] }),
      '--as',
      'user',
      '--json',
    ]);
    expect(calls.some((call) => call.args.includes('login'))).toBe(false);
  });

  it('keeps the incremental authorization retry for a genuinely missing add-member scope', async () => {
    const readOnlyUser = { ...needsRefreshUser, scope: 'im:chat:read' };
    const fake = await useLarkCli([{ json: authStatusJson(readOnlyUser) }]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      ok: false,
      pending: false,
      needAuth: true,
      message: '拉bot进群需要额外授权（添加群成员）',
    });

    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
  });
});
