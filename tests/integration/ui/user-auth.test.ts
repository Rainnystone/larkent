import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig, writeActiveProfile } from '../../../src/config/profile-store';
import { startUiServer } from '../../../src/ui/server';
import type { UiServerHandle, UiSupervisor } from '../../../src/ui/types';
import { installFakeLarkCli, type FakeLarkCli, type FakeLarkCliResponse } from '../../helpers/fake-lark-cli';
import { LIST_AUTH_SCOPES, PULL_AUTH_SCOPES } from '../../../web/src/views/user-auth-flow';

const app = { id: 'cli_test', secret: '${APP_SECRET}', tenant: 'feishu' as const };

const roots: string[] = [];
let handle: UiServerHandle;
let rootDir: string;
let base: string;

let userAuthCompleted: ReturnType<typeof vi.fn>;

function stubSupervisor(): UiSupervisor {
  return {
    isOnline: () => false,
    controlsFor: () => undefined,
    channelFor: () => undefined,
    list: () => [],
    startProfile: async () => {},
    stopProfile: async () => {},
    restartProfile: async () => {},
    userAuthCompleted,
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
  userAuthCompleted = vi.fn(async () => {});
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
      reason: 'scope',
      message: '拉bot进群需要额外授权（添加群成员）',
    });

    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
  });

  it('reports an expired authorization on pull as reauth, never as missing add-member permission', async () => {
    const expiredUser = {
      status: 'missing',
      available: false,
      tokenStatus: 'expired',
      openId: 'ou_owner',
      userName: 'Owner',
      scope: 'im:chat:read im:chat.members:write_only',
      message: 'User identity: missing (refresh token expired)',
    };
    const fake = await useLarkCli([{ json: authStatusJson(expiredUser) }]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      ok: false,
      pending: false,
      needAuth: true,
      reason: 'reauth',
      message: '飞书授权已过期或被撤销，请重新授权',
    });
    expect(body.message).not.toContain('添加群成员');

    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
  });

  it('reports a revoked authorization from the pull call as reauth and never as missing add-member permission', async () => {
    const fake = await useLarkCli([
      { json: authStatusJson(needsRefreshUser) },
      {
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          identity: 'user',
          error: { type: 'authentication', subtype: 'refresh_token_revoked', message: 'refresh token revoked' },
        }),
      },
    ]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      ok: false,
      pending: false,
      needAuth: true,
      reason: 'reauth',
      message: '飞书授权已失效，请重新授权：refresh token revoked',
    });
    expect(body.message).not.toContain('添加群成员');

    const calls = await fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toContain('chat.members');
  });

  it('keeps a transient pull failure as an ordinary error without needAuth', async () => {
    const fake = await useLarkCli([
      { json: authStatusJson(needsRefreshUser) },
      {
        code: 4,
        stderr: JSON.stringify({
          ok: false,
          error: { type: 'network', subtype: 'timeout', message: 'network unreachable', retryable: true },
        }),
      },
    ]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      ok: false,
      pending: false,
      message: '把 bot 拉进群失败：network unreachable',
    });
  });

  it('keeps a failed auth status read on pull as an ordinary error, not reauth or missing scope', async () => {
    await useLarkCli([
      {
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          error: { type: 'config', subtype: 'invalid_config', message: 'malformed config' },
        }),
      },
    ]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      ok: false,
      pending: false,
      message: '读取授权状态失败：malformed config',
    });
  });

  it('keeps an errored user identity with a remembered profile identity out of reauth', async () => {
    const errorUser = {
      status: 'error',
      available: false,
      openId: 'ou_owner',
      userName: 'Owner',
      message: 'User identity: error (keychain unavailable)',
    };
    await useLarkCli([{ json: authStatusJson(errorUser) }]);

    const res = await get('/api/auth/status?profile=claude');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      loggedIn: false,
      userName: 'Owner',
      openId: 'ou_owner',
      scopes: [],
    });
    expect(body).not.toHaveProperty('needsReauth');
  });

  it('keeps an errored user identity on pull as an ordinary retryable error, not auth or missing permission', async () => {
    const errorUser = {
      status: 'error',
      available: false,
      openId: 'ou_owner',
      userName: 'Owner',
      message: 'User identity: error (keychain unavailable)',
    };
    const fake = await useLarkCli([{ json: authStatusJson(errorUser) }]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      ok: false,
      pending: false,
      message: '读取授权状态失败：用户身份暂时不可用，请稍后重试',
    });
    expect(body).not.toHaveProperty('needAuth');
    expect(body).not.toHaveProperty('reason');
    expect(body.message).not.toContain('添加群成员');
    expect(body.message).not.toMatch(/重新授权|过期/);
    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls.some((call) => call.args.includes('login'))).toBe(false);
  });

  it('reports a never-authorized pull as first-time authorization, not reauth', async () => {
    await useLarkCli([
      {
        json: authStatusJson({
          status: 'missing',
          available: false,
          message: 'User identity: missing (no user logged in)',
        }),
      },
    ]);

    const res = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      ok: false,
      pending: false,
      needAuth: true,
      message: '需要先完成飞书用户身份授权',
    });
    expect(body).not.toHaveProperty('reason');
  });

  it('maps list and search auth failures to a reauth reason and keeps CLI/network failures ordinary', async () => {
    const authFailure = {
      code: 3,
      stderr: JSON.stringify({
        ok: false,
        identity: 'user',
        error: { type: 'authentication', subtype: 'refresh_token_expired', message: 'refresh token expired' },
      }),
    };
    const listFake = await useLarkCli([authFailure]);
    const listRes = await get('/api/user-chats?profile=claude');
    expect(listRes.status).toBe(400);
    expect(await json(listRes)).toEqual({ error: '列出群失败：refresh token expired', reason: 'reauth' });
    expect((await listFake.calls()).length).toBe(1);

    const searchFake = await useLarkCli([authFailure]);
    const searchRes = await get(`/api/user-chats?profile=claude&query=${encodeURIComponent('产品')}`);
    expect(searchRes.status).toBe(400);
    expect(await json(searchRes)).toEqual({ error: '搜索群失败：refresh token expired', reason: 'reauth' });
    expect((await searchFake.calls()).length).toBe(1);

    const cliFake = await useLarkCli([
      {
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          error: { type: 'config', subtype: 'invalid_config', message: 'bad config' },
        }),
      },
    ]);
    const cliRes = await get('/api/user-chats?profile=claude');
    expect(cliRes.status).toBe(400);
    expect(await json(cliRes)).toEqual({ error: '列出群失败：bad config' });
    expect((await cliFake.calls()).length).toBe(1);
  });

  it('maps a list missing-scope failure to a scope reason', async () => {
    await useLarkCli([
      {
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          identity: 'user',
          error: {
            type: 'authorization',
            subtype: 'missing_scope',
            message: 'missing scope im:chat:read',
            missing_scopes: ['im:chat:read'],
          },
        }),
      },
    ]);
    const res = await get('/api/user-chats?profile=claude');
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: '列出群失败：missing scope im:chat:read', reason: 'scope' });
  });

  it('requests the union of granted scopes and list-entry scopes on re-authorization, deduplicated', async () => {
    const grantedUser = {
      ...needsRefreshUser,
      scope: 'im:chat:read im:chat.members:write_only docx:document:read',
    };
    const fake = await useLarkCli([
      { json: authStatusJson(grantedUser) },
      {
        json: {
          verification_uri_complete: 'https://open.feishu.cn/verify?code=ABCD',
          user_code: 'ABCD',
          device_code: 'dev-list',
          expires_in: 300,
        },
      },
    ]);

    const res = await post('/api/auth/login/start', { profile: 'claude', scopes: LIST_AUTH_SCOPES });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ deviceCode: 'dev-list' });

    const calls = await fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
    expect(calls[1]?.args).toEqual([
      'auth',
      'login',
      '--no-wait',
      '--json',
      '--scope',
      'im:chat:read im:chat.members:write_only docx:document:read',
    ]);
  });

  it('requests the union of granted scopes and pull-entry scopes on re-authorization, deduplicated', async () => {
    const grantedUser = { ...needsRefreshUser, scope: 'im:chat:read docx:document:read' };
    const fake = await useLarkCli([
      { json: authStatusJson(grantedUser) },
      {
        json: {
          verification_uri_complete: 'https://open.feishu.cn/verify?code=ABCD',
          user_code: 'ABCD',
          device_code: 'dev-pull',
          expires_in: 300,
        },
      },
    ]);

    const res = await post('/api/auth/login/start', {
      profile: 'claude',
      scopes: PULL_AUTH_SCOPES,
    });
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ deviceCode: 'dev-pull' });

    const calls = await fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toEqual([
      'auth',
      'login',
      '--no-wait',
      '--json',
      '--scope',
      'im:chat:read im:chat.members:write_only docx:document:read',
    ]);
  });

  it('falls back to the minimal flow scopes when granted scopes are unavailable', async () => {
    const listFake = await useLarkCli([
      {
        json: authStatusJson({
          status: 'missing',
          available: false,
          message: 'User identity: missing (no user logged in)',
        }),
      },
      {
        json: {
          verification_uri_complete: 'https://open.feishu.cn/verify?code=ABCD',
          user_code: 'ABCD',
          device_code: 'dev-min-list',
          expires_in: 300,
        },
      },
    ]);
    const listRes = await post('/api/auth/login/start', { profile: 'claude', scopes: LIST_AUTH_SCOPES });
    expect(listRes.status).toBe(200);
    let calls = await listFake.calls();
    expect(calls[1]?.args).toEqual([
      'auth',
      'login',
      '--no-wait',
      '--json',
      '--scope',
      'im:chat:read',
    ]);

    const pullFake = await useLarkCli([
      {
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          error: { type: 'config', subtype: 'invalid_config', message: 'bad config' },
        }),
      },
      {
        json: {
          verification_uri_complete: 'https://open.feishu.cn/verify?code=ABCD',
          user_code: 'ABCD',
          device_code: 'dev-min-pull',
          expires_in: 300,
        },
      },
    ]);
    const pullRes = await post('/api/auth/login/start', {
      profile: 'claude',
      scopes: PULL_AUTH_SCOPES,
    });
    expect(pullRes.status).toBe(200);
    calls = await pullFake.calls();
    expect(calls[1]?.args).toEqual([
      'auth',
      'login',
      '--no-wait',
      '--json',
      '--scope',
      'im:chat:read im:chat.members:write_only',
    ]);
  });

  it('returns the no-refresh-token warning on a successful login completion', async () => {
    const detail = {
      message:
        'this login received no refresh_token: the user identity expires at 2026-12-17T12:00:00Z and cannot be renewed automatically, so the user will have to authorize again',
      cause:
        'the app has not enabled "Refresh user_access_token" in its developer-console security settings, or has not published an app version since enabling it (requesting offline_access alone does not issue a refresh_token)',
      fix: 'enable "Refresh user_access_token" in the app\'s security settings, create and publish a new app version, then log in again',
      settings_url: 'https://open.feishu.cn/app/cli_test/safe',
    };
    const fake = await useLarkCli([
      {
        json: {
          event: 'authorization_complete',
          user_open_id: 'ou_owner',
          user_name: 'Owner',
          scope: 'im:chat:read',
          requested: ['im:chat:read'],
          granted: ['im:chat:read'],
          missing: [],
          refresh_token_issued: false,
          expires_at: '2026-12-17T12:00:00Z',
          no_refresh_token: detail,
        },
      },
    ]);

    const res = await post('/api/auth/login/complete', { profile: 'claude', deviceCode: 'dev-1' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      ok: true,
      refreshTokenIssued: false,
      warning: {
        message: detail.message,
        cause: detail.cause,
        settingsUrl: detail.settings_url,
      },
    });
    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'login', '--device-code', 'dev-1', '--json']);
  });

  it('leaves a normal login completion result unchanged and signals renewal reset to the supervisor', async () => {
    await useLarkCli([
      {
        json: {
          event: 'authorization_complete',
          user_open_id: 'ou_owner',
          user_name: 'Owner',
          scope: 'im:chat:read',
          refresh_token_issued: true,
          expires_at: '2026-12-17T12:00:00Z',
        },
      },
    ]);
    const res = await post('/api/auth/login/complete', { profile: 'claude', deviceCode: 'dev-2' });
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true });
    expect(userAuthCompleted).toHaveBeenCalledTimes(1);
    expect(userAuthCompleted).toHaveBeenCalledWith('claude');
  });

  it('does not signal renewal reset when console login completion does not succeed', async () => {
    await useLarkCli([
      {
        code: 1,
        stdout: JSON.stringify({ message: 'authorization_pending' }),
      },
    ]);
    const res = await post('/api/auth/login/complete', { profile: 'claude', deviceCode: 'dev-pending' });
    expect(res.status).toBe(400);
    expect(userAuthCompleted).not.toHaveBeenCalled();
  });

  it('reports an explicit expired status with stored authorization metadata as reauth', async () => {
    const expiredUser = {
      status: 'expired',
      available: false,
      tokenStatus: 'expired',
      openId: 'ou_owner',
      userName: 'Owner',
      scope: 'im:chat:read im:chat.members:write_only',
      expiresAt: '2026-12-17T10:00:00Z',
      refreshExpiresAt: '2026-12-24T10:00:00Z',
      message: 'User identity: expired (refresh token expired)',
    };
    const fake = await useLarkCli([{ json: authStatusJson(expiredUser) }]);

    const res = await get('/api/auth/status?profile=claude');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      loggedIn: false,
      userName: 'Owner',
      openId: 'ou_owner',
      scopes: ['im:chat:read', 'im:chat.members:write_only'],
      needsReauth: true,
    });
    expect(Object.keys(body).sort()).toEqual(['loggedIn', 'needsReauth', 'openId', 'scopes', 'userName']);
    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
  });

  it('keeps a usable no-refresh-token authorization quiet in console status', async () => {
    const noRefreshUser = {
      status: 'ready',
      available: true,
      tokenStatus: 'valid',
      openId: 'ou_owner',
      userName: 'Owner',
      scope: 'im:chat:read im:chat.members:write_only',
    };
    const fake = await useLarkCli([
      { json: authStatusJson(noRefreshUser) },
      { json: { data: { has_more: false, chats: [{ chat_id: 'oc_1', name: '产品群' }] } } },
    ]);

    const res = await get('/api/auth/status?profile=claude');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      loggedIn: true,
      userName: 'Owner',
      openId: 'ou_owner',
      scopes: ['im:chat:read', 'im:chat.members:write_only'],
    });
    expect(body).not.toHaveProperty('needsReauth');
    const listRes = await get('/api/user-chats?profile=claude');
    expect(listRes.status).toBe(200);
    expect(await json(listRes)).toMatchObject({ chats: [{ id: 'oc_1', name: '产品群' }] });
    const calls = await fake.calls();
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
  });

  it('reports an expired stored authorization as reauth without exposing expiry timestamps', async () => {
    const expiredUser = {
      status: 'missing',
      available: false,
      tokenStatus: 'expired',
      openId: 'ou_owner',
      userName: 'Owner',
      scope: 'im:chat:read im:chat.members:write_only',
      expiresAt: '2026-12-17T10:00:00Z',
      refreshExpiresAt: '2026-12-24T10:00:00Z',
      message: 'User identity: missing (refresh token expired)',
    };
    const fake = await useLarkCli([{ json: authStatusJson(expiredUser) }]);

    const res = await get('/api/auth/status?profile=claude');
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      loggedIn: false,
      userName: 'Owner',
      openId: 'ou_owner',
      scopes: ['im:chat:read', 'im:chat.members:write_only'],
      needsReauth: true,
    });
    expect(Object.keys(body).sort()).toEqual(['loggedIn', 'needsReauth', 'openId', 'scopes', 'userName']);
    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
  });

  it('resumes the pending pull after a missing-scope authorization succeeds', async () => {
    const readOnlyUser = {
      status: 'needs_refresh',
      available: true,
      openId: 'ou_owner',
      userName: 'Owner',
      tokenStatus: 'needs_refresh',
      scope: 'im:chat:read',
      message: 'User identity: needs refresh (will auto-refresh on next user API call)',
    };
    const authorizedUser = {
      ...readOnlyUser,
      scope: 'im:chat:read im:chat.members:write_only',
      status: 'ready',
      tokenStatus: 'valid',
      message: 'User identity: ready',
    };
    const fake = await useLarkCli([
      { json: authStatusJson(readOnlyUser) },
      { json: authStatusJson(readOnlyUser) },
      {
        json: {
          verification_uri_complete: 'https://open.feishu.cn/verify?code=ABCD',
          user_code: 'ABCD',
          device_code: 'dev-resume',
          expires_in: 300,
        },
      },
      {
        json: {
          event: 'authorization_complete',
          user_open_id: 'ou_owner',
          user_name: 'Owner',
          scope: 'im:chat:read im:chat.members:write_only',
          refresh_token_issued: true,
        },
      },
      { json: authStatusJson(authorizedUser) },
      { json: authStatusJson(authorizedUser) },
      { json: { data: {} } },
    ]);

    const firstPull = await json(await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' }));
    expect(firstPull).toEqual({
      ok: false,
      pending: false,
      needAuth: true,
      reason: 'scope',
      message: '拉bot进群需要额外授权（添加群成员）',
    });

    const loginStart = await post('/api/auth/login/start', { profile: 'claude', scopes: PULL_AUTH_SCOPES });
    expect(loginStart.status).toBe(200);
    expect(await json(loginStart)).toMatchObject({ deviceCode: 'dev-resume' });

    const loginComplete = await post('/api/auth/login/complete', {
      profile: 'claude',
      deviceCode: 'dev-resume',
    });
    expect(loginComplete.status).toBe(200);
    expect(await json(loginComplete)).toEqual({ ok: true });

    const statusAfterAuth = await json(await get('/api/auth/status?profile=claude'));
    expect(statusAfterAuth.loggedIn).toBe(true);
    expect(statusAfterAuth.scopes).toContain('im:chat.members:write_only');

    const resumedPull = await post('/api/chats/add-bot', { profile: 'claude', chatId: 'oc_1' });
    expect(resumedPull.status).toBe(200);
    expect(await json(resumedPull)).toEqual({ ok: true, pending: false });

    const calls = await fake.calls();
    expect(calls).toHaveLength(7);
    expect(calls[2]?.args).toEqual([
      'auth',
      'login',
      '--no-wait',
      '--json',
      '--scope',
      'im:chat:read im:chat.members:write_only',
    ]);
    expect(calls[6]?.args).toContain('chat.members');
  });
});
