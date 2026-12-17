import { describe, expect, it, vi } from 'vitest';
import {
  addBotToChat,
  completeDeviceLogin,
  getUserAuthStatus,
  listUserChats,
  mergeDeviceLoginScopes,
  searchUserChats,
  startDeviceLogin,
  UserImError,
  type LarkCliExec,
} from '../../../src/lark-cli/user-im';

const ctx = { profile: 'claude', rootDir: '/tmp/lark-home' };

/** Build a stub exec that returns canned output based on the args. */
function stub(map: (args: string[]) => { code?: number | null; stdout?: string; stderr?: string; timedOut?: boolean }): LarkCliExec {
  return vi.fn(async (args: string[]) => ({
    code: 0,
    stdout: '',
    stderr: '',
    timedOut: false,
    ...map(args),
  }));
}

describe('user-im lark-cli helpers', () => {
  it('parses auth status (logged-in user + scopes)', async () => {
    const exec = stub(() => ({
      stdout: JSON.stringify({
        appId: 'cli_x',
        identities: {
          bot: { status: 'ready', available: true },
          user: {
            status: 'ready',
            available: true,
            tokenStatus: 'valid',
            userName: '测试用户',
            openId: 'ou_abc',
            scope: 'im:chat:read im:chat.members:write_only im:message',
          },
        },
        identity: 'user',
      }),
    }));
    const status = await getUserAuthStatus(ctx, exec);
    expect(status.loggedIn).toBe(true);
    expect(status.userName).toBe('测试用户');
    expect(status.openId).toBe('ou_abc');
    expect(status.scopes).toContain('im:chat.members:write_only');
  });

  it('reports not-logged-in when the user identity is unavailable', async () => {
    const exec = stub(() => ({
      stdout: JSON.stringify({ identities: { user: { status: 'not_authorized', available: false } } }),
    }));
    const status = await getUserAuthStatus(ctx, exec);
    expect(status.loggedIn).toBe(false);
    expect(status.scopes).toEqual([]);
  });

  it('treats needs_refresh as usable and keeps user name, open id and scopes', async () => {
    const exec = stub(() => ({
      stdout: JSON.stringify({
        appId: 'cli_x',
        identities: {
          bot: { status: 'ready', available: true },
          user: {
            status: 'needs_refresh',
            available: true,
            tokenStatus: 'needs_refresh',
            userName: '测试用户',
            openId: 'ou_abc',
            scope: 'im:chat:read im:chat.members:write_only',
            message: 'User identity: needs refresh (will auto-refresh on next user API call)',
          },
        },
        identity: 'user',
      }),
    }));
    const status = await getUserAuthStatus(ctx, exec);
    expect(status).toEqual({
      loggedIn: true,
      userName: '测试用户',
      openId: 'ou_abc',
      scopes: ['im:chat:read', 'im:chat.members:write_only'],
    });
  });

  const authStatusFixtures: Array<{ name: string; user: Record<string, unknown>; loggedIn: boolean; needsReauth?: boolean; transient?: boolean }> = [
    {
      name: 'ready/valid',
      user: {
        status: 'ready',
        available: true,
        tokenStatus: 'valid',
        userName: '测试用户',
        openId: 'ou_abc',
        scope: 'im:chat:read',
      },
      loggedIn: true,
    },
    {
      name: 'needs_refresh',
      user: {
        status: 'needs_refresh',
        available: true,
        tokenStatus: 'needs_refresh',
        scope: 'im:chat:read',
      },
      loggedIn: true,
    },
    {
      name: 'needs_refresh status field only',
      user: { status: 'needs_refresh', available: true },
      loggedIn: true,
    },
    {
      name: 'needs_refresh tokenStatus field only',
      user: { available: true, tokenStatus: 'needs_refresh' },
      loggedIn: true,
    },
    {
      name: 'valid tokenStatus field only',
      user: { available: true, tokenStatus: 'valid' },
      loggedIn: true,
    },
    {
      name: 'missing',
      user: { status: 'missing', available: false, message: 'User identity: missing (no user logged in)' },
      loggedIn: false,
    },
    {
      name: 'expired',
      user: {
        status: 'missing',
        available: false,
        tokenStatus: 'expired',
        message: 'User identity: missing (refresh token expired)',
      },
      loggedIn: false,
      needsReauth: true,
    },
    {
      name: 'expired status',
      user: {
        status: 'expired',
        available: false,
        tokenStatus: 'expired',
        message: 'User identity: expired (refresh token expired)',
      },
      loggedIn: false,
      needsReauth: true,
    },
    {
      name: 'verify_failed',
      user: {
        status: 'verify_failed',
        available: false,
        verified: false,
        tokenStatus: 'needs_refresh',
        message: 'User identity: verify failed: server rejected token',
      },
      loggedIn: false,
      transient: true,
    },
    {
      name: 'error',
      user: { status: 'error', available: false, message: 'User identity: could not be read' },
      loggedIn: false,
      transient: true,
    },
    {
      name: 'error with remembered profile identity',
      user: {
        status: 'error',
        available: false,
        openId: 'ou_abc',
        userName: '测试用户',
        message: 'User identity: error (keychain unavailable)',
      },
      loggedIn: false,
      transient: true,
    },
    {
      name: 'not_configured carrying stale profile identity',
      user: {
        status: 'not_configured',
        available: false,
        openId: 'ou_abc',
        userName: '测试用户',
        message: 'User identity: not configured (missing app config)',
      },
      loggedIn: false,
      transient: true,
    },
    {
      name: 'never authorized (empty user identity)',
      user: {},
      loggedIn: false,
    },
    {
      name: 'not_configured',
      user: {
        status: 'not_configured',
        available: false,
        message: 'User identity: not configured (missing app config)',
      },
      loggedIn: false,
      transient: true,
    },
    {
      name: 'ready status but unavailable',
      user: { status: 'ready', available: false, tokenStatus: 'valid' },
      loggedIn: false,
      transient: true,
    },
  ];

  for (const fixture of authStatusFixtures) {
    it(`classifies auth status fixture ${fixture.name} as ${fixture.loggedIn ? 'usable' : 'not usable'}`, async () => {
      const exec = stub(() => ({
        stdout: JSON.stringify({
          appId: 'cli_x',
          identities: { bot: { status: 'ready', available: true }, user: fixture.user },
          identity: fixture.loggedIn ? 'user' : 'bot',
        }),
      }));
      const status = await getUserAuthStatus(ctx, exec);
      expect(status.loggedIn).toBe(fixture.loggedIn);
      if (fixture.needsReauth) expect(status.needsReauth).toBe(true);
      else expect(status).not.toHaveProperty('needsReauth');
      if (fixture.transient) expect(status.transient).toBe(true);
      else expect(status).not.toHaveProperty('transient');
    });
  }

  it('marks a stored authorization that is missing from the keychain as needing re-authorization', async () => {
    const exec = stub(() => ({
      stdout: JSON.stringify({
        identities: {
          user: {
            status: 'missing',
            available: false,
            openId: 'ou_abc',
            userName: '测试用户',
            message: 'User identity: missing (no token in keychain for ou_abc)',
          },
        },
      }),
    }));
    const status = await getUserAuthStatus(ctx, exec);
    expect(status).toEqual({
      loggedIn: false,
      userName: '测试用户',
      openId: 'ou_abc',
      scopes: [],
      needsReauth: true,
    });
  });

  it('does not mark a profile that never authorized as needing re-authorization', async () => {
    const exec = stub(() => ({
      stdout: JSON.stringify({
        identities: {
          user: { status: 'missing', available: false, message: 'User identity: missing (no user logged in)' },
        },
      }),
    }));
    const status = await getUserAuthStatus(ctx, exec);
    expect(status).toEqual({ loggedIn: false, scopes: [] });
  });

  it('throws an ordinary error when auth status CLI fails, times out or returns unknown output', async () => {
    const configFailure = stub(() => ({
      code: 3,
      stderr: JSON.stringify({
        ok: false,
        error: { type: 'config', subtype: 'invalid_config', message: 'malformed config' },
      }),
    }));
    await expect(getUserAuthStatus(ctx, configFailure)).rejects.toThrow('读取授权状态失败：malformed config');

    const timeout = stub(() => ({ code: null, timedOut: true }));
    await expect(getUserAuthStatus(ctx, timeout)).rejects.toThrow('读取授权状态失败：命令超时');

    const garbage = stub(() => ({ code: 0, stdout: 'not json' }));
    await expect(getUserAuthStatus(ctx, garbage)).rejects.toThrow('读取授权状态失败：not json');
  });

  it('requests the deduplicated union of flow scopes and currently granted scopes', () => {
    expect(
      mergeDeviceLoginScopes(
        ['im:chat:read', 'im:chat.members:write_only'],
        ['im:chat:read', 'docx:document:read', 'im:chat.members:write_only'],
      ),
    ).toEqual(['im:chat:read', 'im:chat.members:write_only', 'docx:document:read']);
    expect(
      mergeDeviceLoginScopes(['im:chat:read'], ['im:chat:read', 'im:chat.members:write_only', 'im:doc:read']),
    ).toEqual(['im:chat:read', 'im:chat.members:write_only', 'im:doc:read']);
  });

  it('falls back to the minimal flow scopes when granted scopes are unavailable', () => {
    expect(mergeDeviceLoginScopes(['im:chat:read'], undefined)).toEqual(['im:chat:read']);
    expect(mergeDeviceLoginScopes(['im:chat:read', 'im:chat.members:write_only'], [])).toEqual([
      'im:chat:read',
      'im:chat.members:write_only',
    ]);
  });

  it('normalizes whitespace and deduplicates requested scopes', () => {
    expect(mergeDeviceLoginScopes([' im:chat:read ', '', 'im:chat:read'], [' docx:document:read ', 'im:chat:read'])).toEqual([
      'im:chat:read',
      'docx:document:read',
    ]);
  });

  it('starts the device flow with explicit --scope (never --domain im) and extracts URL + code', async () => {
    const exec = stub((args) => {
      // Must request specific scopes, not the whole im domain (which pulls in
      // im:message.send_as_user and fails).
      expect(args).toContain('--scope');
      expect(args).not.toContain('--domain');
      expect(args.join(' ')).toContain('im:chat:read');
      return {
        stdout: JSON.stringify({
          verification_uri_complete: 'https://open.feishu.cn/verify?code=ABCD',
          user_code: 'ABCD',
          device_code: 'dev-123',
          expires_in: 300,
        }),
      };
    });
    const dl = await startDeviceLogin(ctx, ['im:chat:read'], exec);
    expect(dl.verificationUrl).toContain('open.feishu.cn');
    expect(dl.deviceCode).toBe('dev-123');
    expect(dl.userCode).toBe('ABCD');
    expect(dl.expiresIn).toBe(300);
  });

  it('throws a clear error when device login yields no URL', async () => {
    const exec = stub(() => ({ code: 1, stderr: 'app not bound' }));
    await expect(startDeviceLogin(ctx, ['im:chat:read'], exec)).rejects.toThrow(/app not bound|验证链接/);
  });

  it('completes device login (ok on exit 0, error otherwise)', async () => {
    const okExec = stub(() => ({ code: 0, stdout: '{"ok":true}' }));
    expect(await completeDeviceLogin(ctx, 'dev-123', okExec)).toEqual({ ok: true });

    const pendingExec = stub(() => ({ code: 1, stdout: JSON.stringify({ message: 'authorization_pending' }) }));
    const r = await completeDeviceLogin(ctx, 'dev-123', pendingExec);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('authorization_pending');
  });

  it('returns warning details on a successful login that received no refresh token', async () => {
    const detail = {
      message:
        'this login received no refresh_token: the user identity expires at 2026-12-17T12:00:00Z and cannot be renewed automatically, so the user will have to authorize again',
      cause:
        'the app has not enabled "Refresh user_access_token" in its developer-console security settings, or has not published an app version since enabling it',
      fix: 'enable "Refresh user_access_token" in the app\'s security settings, create and publish a new app version, then log in again',
      settings_url: 'https://open.feishu.cn/app/cli_x/safe',
    };
    const exec = stub(() => ({
      code: 0,
      stdout: JSON.stringify({
        event: 'authorization_complete',
        user_open_id: 'ou_user',
        user_name: 'Owner',
        scope: 'im:chat:read',
        requested: ['im:chat:read'],
        granted: ['im:chat:read'],
        missing: [],
        refresh_token_issued: false,
        expires_at: '2026-12-17T12:00:00Z',
        no_refresh_token: detail,
      }),
    }));
    expect(await completeDeviceLogin(ctx, 'dev-123', exec)).toEqual({
      ok: true,
      refreshTokenIssued: false,
      warning: {
        message: detail.message,
        cause: detail.cause,
        settingsUrl: detail.settings_url,
      },
    });
  });

  it('still reports refreshTokenIssued false when the detail block is absent', async () => {
    const exec = stub(() => ({
      code: 0,
      stdout: JSON.stringify({ event: 'authorization_complete', refresh_token_issued: false }),
    }));
    const r = await completeDeviceLogin(ctx, 'dev-123', exec);
    expect(r.ok).toBe(true);
    expect(r.refreshTokenIssued).toBe(false);
    expect(r.warning?.message).toBeTruthy();
    expect(r.warning?.cause).toBeTruthy();
    expect(r.warning).not.toHaveProperty('settingsUrl');
  });

  it('leaves a normal login result unchanged when a refresh token was issued', async () => {
    const exec = stub(() => ({
      code: 0,
      stdout: JSON.stringify({
        event: 'authorization_complete',
        user_open_id: 'ou_user',
        scope: 'im:chat:read',
        refresh_token_issued: true,
        expires_at: '2026-12-17T12:00:00Z',
      }),
    }));
    expect(await completeDeviceLogin(ctx, 'dev-123', exec)).toEqual({ ok: true });
  });

  it('lists the user chats (page of 8) with pagination token from data.has_more/page_token', async () => {
    const exec = stub((args) => {
      expect(args).toContain('--as');
      expect(args).toContain('user');
      expect(args).toContain('--page-size');
      expect(args[args.indexOf('--page-size') + 1]).toBe('8');
      // Mirror lark-cli's actual `im +chat-list` output shape.
      return {
        stdout: JSON.stringify({
          ok: true,
          identity: 'user',
          data: {
            has_more: true,
            page_token: 'tok-2',
            chats: [
              { chat_id: 'oc_1', name: '产品群', chat_mode: 'group' },
              { chat_id: 'oc_2', name: '' },
              { id: 'oc_3', name: '技术群' },
            ],
          },
        }),
      };
    });
    const page = await listUserChats(ctx, {}, exec);
    expect(page.chats).toEqual([
      { id: 'oc_1', name: '产品群' },
      { id: 'oc_2', name: '(无名群)' },
      { id: 'oc_3', name: '技术群' },
    ]);
    expect(page.nextPageToken).toBe('tok-2');
  });

  it('has no nextPageToken when has_more is false, and forwards --page-token', async () => {
    const exec = stub((args) => {
      expect(args).toContain('--page-token');
      expect(args[args.indexOf('--page-token') + 1]).toBe('tok-2');
      return { stdout: JSON.stringify({ data: { has_more: false, page_token: '', chats: [{ chat_id: 'oc_9', name: 'g' }] } }) };
    });
    const page = await listUserChats(ctx, { pageToken: 'tok-2' }, exec);
    expect(page.chats).toEqual([{ id: 'oc_9', name: 'g' }]);
    expect(page.nextPageToken).toBeUndefined();
  });

  it('searches the user chats by query via +chat-search', async () => {
    const exec = stub((args) => {
      expect(args).toContain('+chat-search');
      expect(args).toContain('--query');
      expect(args[args.indexOf('--query') + 1]).toBe('产品');
      expect(args).toContain('--as');
      expect(args).toContain('user');
      return { stdout: JSON.stringify({ data: { chats: [{ chat_id: 'oc_p', name: '产品群' }] } }) };
    });
    const page = await searchUserChats(ctx, { query: '产品' }, exec);
    expect(page.chats).toEqual([{ id: 'oc_p', name: '产品群' }]);
  });

  it('adds the bot to a chat with member-id-type app_id (no --yes flag)', async () => {
    const exec = stub((args) => {
      expect(args).toContain('--member-id-type');
      expect(args).toContain('app_id');
      expect(args.join(' ')).toContain('cli_bot');
      // chat.members create is a plain write — it rejects --yes.
      expect(args).not.toContain('--yes');
      return { stdout: JSON.stringify({ data: {} }) };
    });
    const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', exec);
    expect(r).toEqual({ ok: true, pending: false });
  });

  it('surfaces lark-cli validation errors cleanly (from stderr JSON), not the raw blob', async () => {
    const exec = stub(() => ({
      code: 1,
      stderr: JSON.stringify({
        ok: false,
        error: { type: 'validation', message: 'unknown flag "--yes"' },
        _notice: { update: { message: 'lark-cli 1.0.73 available' } },
      }),
    }));
    const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', exec);
    expect(r.ok).toBe(false);
    expect(r.message).toContain('unknown flag');
    expect(r.message).not.toContain('_notice');
  });

  it('reports pending when the group needs owner/admin approval', async () => {
    const exec = stub(() => ({
      stdout: JSON.stringify({ data: { pending_approval_id_list: ['cli_bot'] } }),
    }));
    const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', exec);
    expect(r.ok).toBe(true);
    expect(r.pending).toBe(true);
  });

  it('reports failure when the bot ends up in the invalid list', async () => {
    const exec = stub(() => ({
      code: 0,
      stdout: JSON.stringify({ data: { invalid_id_list: ['cli_bot'] } }),
    }));
    const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', exec);
    expect(r.ok).toBe(false);
  });

  it('reports an expired, revoked or missing authorization as reauth and never as missing add-member permission', async () => {
    for (const subtype of ['refresh_token_expired', 'refresh_token_revoked', 'token_missing']) {
      const exec = stub(() => ({
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          identity: 'user',
          error: { type: 'authentication', subtype, message: 'user authorization is no longer usable' },
        }),
      }));
      const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', exec);
      expect(r).toMatchObject({ ok: false, pending: false, needAuth: true, reason: 'reauth' });
      expect(r.message).toContain('重新授权');
      expect(r.message).not.toContain('添加群成员');
    }
  });

  it('reports a missing add-member scope as the scope reason while keeping the needAuth shape', async () => {
    const exec = stub(() => ({
      code: 3,
      stderr: JSON.stringify({
        ok: false,
        identity: 'user',
        error: {
          type: 'authorization',
          subtype: 'missing_scope',
          message: 'missing scope im:chat.members:write_only',
          missing_scopes: ['im:chat.members:write_only'],
        },
      }),
    }));
    const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', exec);
    expect(r).toEqual({
      ok: false,
      pending: false,
      needAuth: true,
      reason: 'scope',
      message: '拉bot进群需要额外授权（添加群成员）',
    });
  });

  it('keeps network, retryable, CLI, timeout and unknown pull failures as ordinary errors without needAuth', async () => {
    const cases: Array<{ name: string; response: { code?: number | null; stdout?: string; stderr?: string; timedOut?: boolean } }> = [
      {
        name: 'network timeout',
        response: {
          code: 4,
          stderr: JSON.stringify({
            ok: false,
            error: { type: 'network', subtype: 'timeout', message: 'request timed out', retryable: true },
          }),
        },
      },
      {
        name: 'retryable refresh server error',
        response: {
          code: 3,
          stderr: JSON.stringify({
            ok: false,
            error: { type: 'authentication', subtype: 'refresh_server_error', message: 'refresh server error', retryable: true },
          }),
        },
      },
      {
        name: 'CLI config failure',
        response: {
          code: 3,
          stderr: JSON.stringify({
            ok: false,
            error: { type: 'config', subtype: 'invalid_config', message: 'bad config' },
          }),
        },
      },
      { name: 'process timeout', response: { code: null, timedOut: true } },
      { name: 'unknown non-JSON failure', response: { code: 1, stderr: 'unexpected crash' } },
    ];
    for (const c of cases) {
      const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', stub(() => c.response));
      expect(r.ok, c.name).toBe(false);
      expect(r, c.name).not.toHaveProperty('needAuth');
      expect(r, c.name).not.toHaveProperty('reason');
      expect(r.message, c.name).toContain('把 bot 拉进群失败');
    }
  });

  it('keeps non-definitive authentication subtypes as ordinary errors without needAuth', async () => {
    for (const subtype of ['refresh_server_error', 'dpop_required', 'future_auth_subtype']) {
      const exec = stub(() => ({
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          identity: 'user',
          error: { type: 'authentication', subtype, message: `authentication failure ${subtype}` },
        }),
      }));
      const r = await addBotToChat(ctx, 'oc_1', 'cli_bot', exec);
      expect(r, subtype).toMatchObject({ ok: false, pending: false });
      expect(r, subtype).not.toHaveProperty('needAuth');
      expect(r, subtype).not.toHaveProperty('reason');
      expect(r.message, subtype).toContain('把 bot 拉进群失败');
    }
  });

  it('classifies list and search auth failures as reauth, scope failures as scope and ordinary failures without a reason', async () => {
    const authResponse = {
      code: 3,
      stderr: JSON.stringify({
        ok: false,
        identity: 'user',
        error: { type: 'authentication', subtype: 'refresh_token_expired', message: 'refresh token expired' },
      }),
    };
    const scopeResponse = {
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
    };
    const ordinaryResponses = [
      {
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          error: { type: 'authentication', subtype: 'future_auth_subtype', message: 'unknown auth failure' },
        }),
      },
      {
        code: 4,
        stderr: JSON.stringify({
          ok: false,
          error: { type: 'network', subtype: 'transport', message: 'network unreachable', retryable: true },
        }),
      },
      {
        code: 3,
        stderr: JSON.stringify({
          ok: false,
          error: { type: 'config', subtype: 'invalid_config', message: 'bad config' },
        }),
      },
      { code: null, timedOut: true },
      { code: 1, stderr: 'unexpected crash' },
    ];
    const entries: Array<{ prefix: string; run: (exec: LarkCliExec) => Promise<unknown> }> = [
      { prefix: '列出群失败', run: (exec) => listUserChats(ctx, {}, exec) },
      { prefix: '搜索群失败', run: (exec) => searchUserChats(ctx, { query: 'x' }, exec) },
    ];
    for (const entry of entries) {
      await expect(entry.run(stub(() => authResponse))).rejects.toSatisfy((err: unknown) => {
        return err instanceof UserImError && err.reason === 'reauth' && err.message.includes(entry.prefix);
      });
      await expect(entry.run(stub(() => scopeResponse))).rejects.toSatisfy((err: unknown) => {
        return err instanceof UserImError && err.reason === 'scope' && err.message.includes(entry.prefix);
      });
      for (const response of ordinaryResponses) {
        await expect(entry.run(stub(() => response))).rejects.toSatisfy((err: unknown) => {
          return err instanceof UserImError && err.reason === undefined && err.message.includes(entry.prefix);
        });
      }
    }
  });
});
