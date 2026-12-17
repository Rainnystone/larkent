import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { log } from '../../../src/core/logger';
import * as atomicWrite from '../../../src/platform/atomic-write';
import {
  USER_AUTH_BACKOFF_MS,
  USER_AUTH_RENEWAL_INTERVAL_MS,
  USER_AUTH_VERIFY_TIMEOUT_MS,
  createUserAuthRenewal,
  readLocalUserAuth,
  userAuthRenewalIntervalMs,
  verifyUserAuth,
  type UserAuthRenewalDeps,
} from '../../../src/lark-cli/user-auth-renewal';
import type { LarkCliExec } from '../../../src/lark-cli/user-im';

vi.mock('../../../src/platform/atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/atomic-write')>();
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) };
});

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempCtx(profile = 'claude') {
  const rootDir = await mkdtemp(join(tmpdir(), 'user-auth-renewal-'));
  roots.push(rootDir);
  return { profile, rootDir };
}

interface StubbedResult {
  code?: number | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
}
interface ExecCall {
  args: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

function stubExec(handler: (args: string[]) => StubbedResult = () => ({})) {
  const calls: ExecCall[] = [];
  const exec: LarkCliExec = vi.fn(async (args, env, timeoutMs) => {
    calls.push({ args, env, timeoutMs });
    return { code: 0, stdout: '', stderr: '', timedOut: false, ...handler(args) };
  });
  return { exec, calls };
}

function statusJson(user: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    appId: 'cli_x',
    identities: {
      bot: { status: 'ready', available: true },
      user,
    },
    identity: 'user',
    ...extra,
  });
}

const usableUser = {
  status: 'ready',
  available: true,
  tokenStatus: 'valid',
  openId: 'ou_owner',
  userName: 'Owner',
  scope: 'im:chat:read',
  refreshExpiresAt: '2026-12-24T10:00:00Z',
};

const needsRefreshAfterRefreshUser = {
  status: 'needs_refresh',
  available: true,
  tokenStatus: 'needs_refresh',
  verified: true,
  openId: 'ou_owner',
  userName: 'Owner',
  scope: 'im:chat:read',
  refreshExpiresAt: '2026-12-24T10:00:00Z',
  message: 'User identity: needs refresh (server verification succeeded after refresh)',
};

describe('background authorization renewal helper', () => {
  it('reads local status with plain auth status --json and the profile environment, never verify', async () => {
    const ctx = await tempCtx();
    const { exec, calls } = stubExec(() => ({ stdout: statusJson(usableUser) }));

    const local = await readLocalUserAuth(ctx, exec);

    expect(local).toEqual({
      state: 'usable',
      refreshExpiresAt: Date.parse('2026-12-24T10:00:00Z'),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json']);
    expect(calls[0]?.env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'claude',
      LARK_CHANNEL_HOME: ctx.rootDir,
      LARKSUITE_CLI_CONFIG_DIR: join(ctx.rootDir, 'profiles', 'claude', 'lark-cli'),
    });
  });

  it('classifies local status: not authorized is distinct from reauth, no-refresh-token and transient', async () => {
    const cases: Array<{ name: string; user: Record<string, unknown>; extra?: Record<string, unknown>; state: string }> = [
      {
        name: 'never authorized',
        user: { status: 'missing', available: false, message: 'User identity: missing (no user logged in)' },
        state: 'not_authorized',
      },
      {
        name: 'empty identity',
        user: {},
        state: 'not_authorized',
      },
      {
        name: 'stored authorization expired',
        user: {
          status: 'missing',
          available: false,
          tokenStatus: 'expired',
          openId: 'ou_owner',
          message: 'User identity: missing (refresh token expired)',
        },
        state: 'reauth',
      },
      {
        name: 'expired status',
        user: { status: 'expired', available: false, tokenStatus: 'expired' },
        state: 'reauth',
      },
      {
        name: 'usable but no refresh expiry',
        user: { status: 'ready', available: true, tokenStatus: 'valid', openId: 'ou_owner' },
        state: 'no_refresh_token',
      },
      {
        name: 'usable but refresh_token_issued false',
        user: { ...usableUser },
        extra: { refresh_token_issued: false },
        state: 'no_refresh_token',
      },
      {
        name: 'verify_failed',
        user: { status: 'verify_failed', available: false, verified: false, tokenStatus: 'needs_refresh' },
        state: 'transient',
      },
      {
        name: 'local error',
        user: { status: 'error', available: false, message: 'keychain unavailable' },
        state: 'transient',
      },
      {
        name: 'not configured',
        user: { status: 'not_configured', available: false },
        state: 'transient',
      },
      {
        name: 'unknown shape',
        user: { status: 'something_new', available: false },
        state: 'transient',
      },
    ];
    for (const c of cases) {
      const { exec } = stubExec(() => ({ stdout: statusJson(c.user, c.extra) }));
      const local = await readLocalUserAuth({ profile: 'claude', rootDir: '/tmp/x' }, exec);
      expect(local.state, c.name).toBe(c.state);
    }
  });

  it('treats local CLI failures, timeouts, malformed JSON and definitive error envelopes explicitly', async () => {
    const ctx = { profile: 'claude', rootDir: '/tmp/x' };
    const transientCases: StubbedResult[] = [
      { code: 3, stderr: 'boom' },
      { code: null, timedOut: true },
      { code: 0, stdout: 'not json' },
      { code: 3, stderr: JSON.stringify({ ok: false, error: { type: 'network', subtype: 'timeout', message: 'net' } }) },
    ];
    for (const res of transientCases) {
      const { exec } = stubExec(() => res);
      expect((await readLocalUserAuth(ctx, exec)).state, JSON.stringify(res)).toBe('transient');
    }
    const definitive = stubExec(() => ({
      code: 3,
      stderr: JSON.stringify({
        ok: false,
        error: { type: 'authentication', subtype: 'refresh_token_expired', message: 'expired' },
      }),
    }));
    expect((await readLocalUserAuth(ctx, definitive.exec)).state).toBe('reauth');
    const throwing: LarkCliExec = async () => {
      throw new Error('spawn failed');
    };
    expect((await readLocalUserAuth(ctx, throwing)).state).toBe('transient');
  });

  it('runs auth status --json --verify with a bounded timeout above the internal bound and parses stdout regardless of exit code', async () => {
    const ctx = await tempCtx();
    const { exec, calls } = stubExec(() => ({
      code: 0,
      stdout: statusJson(needsRefreshAfterRefreshUser),
    }));

    const result = await verifyUserAuth(ctx, exec);

    expect(result).toEqual({
      outcome: 'ok',
      refreshExpiresAt: Date.parse('2026-12-24T10:00:00Z'),
    });
    expect(calls[0]?.args).toEqual(['auth', 'status', '--json', '--verify']);
    expect(calls[0]?.timeoutMs).toBe(USER_AUTH_VERIFY_TIMEOUT_MS);
    expect(USER_AUTH_VERIFY_TIMEOUT_MS).toBeGreaterThan(15_000);
    expect(calls[0]?.env).toMatchObject({
      LARK_CHANNEL_PROFILE: 'claude',
      LARKSUITE_CLI_CONFIG_DIR: join(ctx.rootDir, 'profiles', 'claude', 'lark-cli'),
    });

    const nonzero = stubExec(() => ({
      code: 1,
      stdout: statusJson({ ...usableUser, verified: true }),
    }));
    expect((await verifyUserAuth(ctx, nonzero.exec)).outcome).toBe('ok');
  });

  it('never treats exit 0 verify_failed as success and classifies ambiguous failures as transient', async () => {
    const verifyFailed = stubExec(() => ({
      code: 0,
      stdout: statusJson({
        status: 'verify_failed',
        available: false,
        verified: false,
        tokenStatus: 'needs_refresh',
        openId: 'ou_owner',
        refreshExpiresAt: '2026-12-24T10:00:00Z',
        message: 'User identity: verify failed: server rejected token',
      }),
    }));
    expect((await verifyUserAuth({ profile: 'claude', rootDir: '/tmp/x' }, verifyFailed.exec)).outcome).toBe('transient');

    const truncated = stubExec(() => ({ code: 0, stdout: '{"identities":' }));
    expect((await verifyUserAuth({ profile: 'claude', rootDir: '/tmp/x' }, truncated.exec)).outcome).toBe('transient');

    const unknownUser = stubExec(() => ({ code: 0, stdout: statusJson({ status: 'mystery', available: true }) }));
    expect((await verifyUserAuth({ profile: 'claude', rootDir: '/tmp/x' }, unknownUser.exec)).outcome).toBe('transient');

    const timeout = stubExec(() => ({ code: null, timedOut: true }));
    expect((await verifyUserAuth({ profile: 'claude', rootDir: '/tmp/x' }, timeout.exec)).outcome).toBe('transient');
  });

  it('classifies definitive auth failures, expired authorizations and no-refresh-token responses', async () => {
    const ctx = { profile: 'claude', rootDir: '/tmp/x' };
    const reauthStatuses: Array<Record<string, unknown>> = [
      {
        status: 'missing',
        available: false,
        tokenStatus: 'expired',
        openId: 'ou_owner',
        message: 'User identity: missing (refresh token expired)',
      },
      { status: 'expired', available: false, tokenStatus: 'expired' },
      { status: 'missing', available: false, message: 'User identity: missing (no user logged in)' },
    ];
    for (const user of reauthStatuses) {
      const { exec } = stubExec(() => ({ code: 0, stdout: statusJson(user) }));
      expect((await verifyUserAuth(ctx, exec)).outcome, JSON.stringify(user)).toBe('reauth');
    }

    const definitiveEnvelopes = [
      { type: 'authentication', subtype: 'refresh_token_expired', message: 'refresh token expired' },
      { type: 'authentication', subtype: 'refresh_token_revoked', message: 'refresh token revoked' },
      { type: 'authentication', subtype: 'expired', message: 'authorization expired' },
      { type: 'authorization', subtype: 'user_unauthorized', message: 'unauthorized' },
    ];
    for (const error of definitiveEnvelopes) {
      const { exec } = stubExec(() => ({ code: 3, stderr: JSON.stringify({ ok: false, error }) }));
      expect((await verifyUserAuth(ctx, exec)).outcome, error.subtype).toBe('reauth');
    }
    for (const subtype of ['refresh_server_error', 'future_auth_subtype']) {
      const { exec } = stubExec(() => ({ code: 3, stderr: JSON.stringify({ ok: false, error: { type: 'authentication', subtype } }) }));
      expect((await verifyUserAuth(ctx, exec)).outcome, subtype).toBe('transient');
    }

    const noExpiry = stubExec(() => ({
      code: 0,
      stdout: statusJson({ status: 'ready', available: true, tokenStatus: 'valid', openId: 'ou_owner' }),
    }));
    expect((await verifyUserAuth(ctx, noExpiry.exec)).outcome).toBe('no_refresh_token');

    const explicitFalse = stubExec(() => ({
      code: 0,
      stdout: statusJson({ ...usableUser }, { refresh_token_issued: false }),
    }));
    expect((await verifyUserAuth(ctx, explicitFalse.exec)).outcome).toBe('no_refresh_token');
  });

  it('is single-flight per profile in process while a verify is in flight', async () => {
    const ctx = { profile: 'single-flight-profile', rootDir: '/tmp/x' };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const exec: LarkCliExec = async () => {
      calls += 1;
      await gate;
      return { code: 0, stdout: statusJson({ ...usableUser, verified: true }), stderr: '', timedOut: false };
    };

    const first = verifyUserAuth(ctx, exec);
    const second = verifyUserAuth(ctx, exec);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a.outcome).toBe('ok');
    expect(b.outcome).toBe('ok');
  });

  it('derives a deterministic 24h regular interval with per-profile jitter', () => {
    expect(USER_AUTH_RENEWAL_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    const a1 = userAuthRenewalIntervalMs('alpha-profile');
    const a2 = userAuthRenewalIntervalMs('alpha-profile');
    const b = userAuthRenewalIntervalMs('beta-profile');
    expect(a1).toBe(a2);
    expect(a1).toBeGreaterThanOrEqual(USER_AUTH_RENEWAL_INTERVAL_MS);
    expect(a1).toBeLessThan(USER_AUTH_RENEWAL_INTERVAL_MS + 15 * 60 * 1000);
    expect(a1).not.toBe(b);
  });
});

const HOUR_MS = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 17, 10, 0, 0);
const FUTURE_REFRESH_EXPIRY = '2026-12-24T10:00:00Z';

class ManualClock {
  nowMs: number;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  constructor(nowMs: number) {
    this.nowMs = nowMs;
  }

  now = (): number => this.nowMs;

  setTimeout = (fn: () => void, delayMs: number): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { at: this.nowMs + Math.max(0, delayMs), fn });
    return id;
  };

  clearTimeout = (id: unknown): void => {
    if (typeof id === 'number') this.timers.delete(id);
  };

  pendingAt(): number[] {
    return [...this.timers.values()].map((t) => t.at).sort((a, b) => a - b);
  }

  advanceTo(target: number): void {
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      const first = due[0];
      if (!first) {
        this.nowMs = Math.max(this.nowMs, target);
        return;
      }
      this.nowMs = Math.max(this.nowMs, first[1].at);
      this.timers.delete(first[0]);
      first[1].fn();
    }
  }
}

interface CapturedLog {
  level: 'info' | 'warn';
  event: string;
  fields: Record<string, unknown>;
}

function captureUserAuthLogs(): { calls: CapturedLog[] } {
  const calls: CapturedLog[] = [];
  vi.spyOn(log, 'info').mockImplementation((phase, event, fields) => {
    if (phase === 'user-auth') calls.push({ level: 'info', event, fields: (fields ?? {}) as Record<string, unknown> });
  });
  vi.spyOn(log, 'warn').mockImplementation((phase, event, fields) => {
    if (phase === 'user-auth') calls.push({ level: 'warn', event, fields: (fields ?? {}) as Record<string, unknown> });
  });
  return { calls };
}

type TestOwnerNotifier = (notice: {
  profile: string;
  outcome: string;
  message: string;
}) => Promise<boolean | void> | boolean | void;

async function componentHarness(opts: {
  profile?: string;
  nowMs?: number;
  state?: unknown;
  stateRaw?: string;
  exec: LarkCliExec;
  clock?: ManualClock;
  notifyOwner?: TestOwnerNotifier;
}) {
  const dir = await mkdtemp(join(tmpdir(), 'user-auth-renewal-component-'));
  roots.push(dir);
  const statePath = join(dir, 'user-auth-renewal.json');
  if (opts.stateRaw !== undefined) {
    await writeFile(statePath, opts.stateRaw);
  } else if (opts.state !== undefined) {
    await writeFile(statePath, JSON.stringify(opts.state));
  }
  const clock = opts.clock ?? new ManualClock(opts.nowMs ?? T0);
  const profile = opts.profile ?? 'claude';
  const renewal = createUserAuthRenewal({
    profile,
    rootDir: dir,
    statePath,
    exec: opts.exec,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    ...(opts.notifyOwner ? { notifyOwner: opts.notifyOwner } : {}),
  });
  return { dir, statePath, clock, profile, renewal };
}

function isVerifyCall(args: string[]): boolean {
  return args.includes('--verify');
}

describe('background authorization renewal component', () => {
  it('runs a due check immediately on startup, persists state and logs renewed with the regular cadence', async () => {
    const logs = captureUserAuthLogs();
    const { exec, calls } = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const h = await componentHarness({ exec });

    await h.renewal.start();
    await h.renewal.idle();

    expect(calls.map((c) => c.args)).toEqual([
      ['auth', 'status', '--json'],
      ['auth', 'status', '--json', '--verify'],
    ]);
    const state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state).toMatchObject({
      schemaVersion: 1,
      lastAttemptAt: T0,
      lastSuccessAt: T0,
      consecutiveTransientFailures: 0,
    });
    const interval = userAuthRenewalIntervalMs('claude');
    expect(h.clock.pendingAt()).toEqual([T0 + interval]);
    expect(logs.calls.map((c) => c.event)).toEqual(['renewed']);
    expect(logs.calls[0]?.fields).toMatchObject({
      profile: 'claude',
      outcome: 'ok',
      nextAttemptAt: new Date(T0 + interval).toISOString(),
    });
    h.renewal.stop();
  });

  it('waits the remaining interval after a restart with fresh state, then verifies when due', async () => {
    const logs = captureUserAuthLogs();
    const { exec, calls } = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const interval = userAuthRenewalIntervalMs('claude');
    const lastSuccess = T0 - HOUR_MS;
    const h = await componentHarness({
      exec,
      state: { schemaVersion: 1, lastAttemptAt: lastSuccess, lastSuccessAt: lastSuccess, consecutiveTransientFailures: 0 },
    });

    await h.renewal.start();
    await h.renewal.idle();

    expect(calls).toHaveLength(0);
    expect(logs.calls).toEqual([]);
    expect(h.clock.pendingAt()).toEqual([lastSuccess + interval]);

    h.clock.advanceTo(lastSuccess + interval);
    await h.renewal.idle();

    expect(calls.map((c) => c.args)).toEqual([
      ['auth', 'status', '--json'],
      ['auth', 'status', '--json', '--verify'],
    ]);
    const renewed = logs.calls.find((c) => c.event === 'renewed');
    expect(renewed?.fields).toEqual({
      profile: 'claude',
      outcome: 'ok',
      nextAttemptAt: new Date(lastSuccess + 2 * interval).toISOString(),
    });
    h.renewal.stop();
  });

  it('persists the expiry-guarded next check and restores it across restart', async () => {
    captureUserAuthLogs();
    const refreshExpiresAt = new Date(T0 + 20 * HOUR_MS).toISOString();
    const makeExec = () =>
      stubExec((args) =>
        isVerifyCall(args)
          ? { code: 0, stdout: statusJson({ ...usableUser, refreshExpiresAt, verified: true }) }
          : { code: 0, stdout: statusJson({ ...usableUser, refreshExpiresAt }) },
      );
    const firstExec = makeExec();
    const first = await componentHarness({ exec: firstExec.exec });
    await first.renewal.start();
    await first.renewal.idle();

    const expectedNext = T0 + 10 * HOUR_MS;
    expect(firstExec.calls).toHaveLength(2);
    expect(first.clock.pendingAt()).toEqual([expectedNext]);
    expect(JSON.parse(await readFile(first.statePath, 'utf8')).nextAttemptAt).toBe(expectedNext);
    first.renewal.stop();

    const restartClock = new ManualClock(T0 + HOUR_MS);
    const restartExec = makeExec();
    const restarted = createUserAuthRenewal({
      profile: 'claude',
      rootDir: first.dir,
      statePath: first.statePath,
      exec: restartExec.exec,
      now: restartClock.now,
      setTimeout: restartClock.setTimeout,
      clearTimeout: restartClock.clearTimeout,
    });
    await restarted.start();
    await restarted.idle();
    expect(restartExec.calls).toHaveLength(0);
    expect(restartClock.pendingAt()).toEqual([expectedNext]);
    restarted.stop();

    const overdueClock = new ManualClock(expectedNext + HOUR_MS);
    const overdueExec = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const overdue = createUserAuthRenewal({
      profile: 'claude',
      rootDir: first.dir,
      statePath: first.statePath,
      exec: overdueExec.exec,
      now: overdueClock.now,
      setTimeout: overdueClock.setTimeout,
      clearTimeout: overdueClock.clearTimeout,
    });
    await overdue.start();
    await overdue.idle();
    expect(overdueExec.calls.map((c) => c.args)).toEqual([
      ['auth', 'status', '--json'],
      ['auth', 'status', '--json', '--verify'],
    ]);
    expect(overdueClock.pendingAt()).toEqual([overdueClock.nowMs + userAuthRenewalIntervalMs('claude')]);
    overdue.stop();
  });

  it('restores a guarded transient retry deadline across restart and falls back for legacy state', async () => {
    captureUserAuthLogs();
    const refreshExpiresAt = new Date(T0 + 4 * HOUR_MS).toISOString();
    const transients =
      (): StubbedResult => ({
        code: 0,
        stdout: statusJson({
          status: 'verify_failed',
          available: false,
          verified: false,
          tokenStatus: 'needs_refresh',
          openId: 'ou_owner',
          refreshExpiresAt,
          message: 'User identity: verify failed: server rejected token',
        }),
      });
    const makeExec = () =>
      stubExec((args) =>
        isVerifyCall(args) ? transients() : { code: 0, stdout: statusJson({ ...usableUser, refreshExpiresAt }) },
      );
    const firstExec = makeExec();
    const first = await componentHarness({ exec: firstExec.exec });
    await first.renewal.start();
    await first.renewal.idle();
    first.clock.advanceTo(T0 + USER_AUTH_BACKOFF_MS[0]);
    await first.renewal.idle();
    const thirdAt = T0 + USER_AUTH_BACKOFF_MS[0] + USER_AUTH_BACKOFF_MS[1];
    first.clock.advanceTo(thirdAt);
    await first.renewal.idle();

    const guardedNext = thirdAt + Math.floor((Date.parse(refreshExpiresAt) - thirdAt) / 2);
    const stoppedState = JSON.parse(await readFile(first.statePath, 'utf8'));
    expect(stoppedState.consecutiveTransientFailures).toBe(3);
    expect(stoppedState.nextAttemptAt).toBe(guardedNext);
    expect(first.clock.pendingAt()).toEqual([guardedNext]);
    first.renewal.stop();

    const restartClock = new ManualClock(thirdAt + 15 * 60 * 1000);
    const restartExec = makeExec();
    const restarted = createUserAuthRenewal({
      profile: 'claude',
      rootDir: first.dir,
      statePath: first.statePath,
      exec: restartExec.exec,
      now: restartClock.now,
      setTimeout: restartClock.setTimeout,
      clearTimeout: restartClock.clearTimeout,
    });
    await restarted.start();
    await restarted.idle();
    expect(restartExec.calls).toHaveLength(0);
    expect(restartClock.pendingAt()).toEqual([guardedNext]);
    restarted.stop();

    const legacyExec = makeExec();
    const legacy = await componentHarness({
      exec: legacyExec.exec,
      state: {
        schemaVersion: 1,
        lastAttemptAt: T0,
        consecutiveTransientFailures: 1,
        nextAttemptAt: 'invalid',
      },
    });
    await legacy.renewal.start();
    await legacy.renewal.idle();
    expect(legacyExec.calls).toHaveLength(0);
    expect(legacy.clock.pendingAt()).toEqual([T0 + USER_AUTH_BACKOFF_MS[0]]);
    legacy.renewal.stop();
  });

  it('makes no verify call for never-authorized profiles and logs skipped', async () => {
    const logs = captureUserAuthLogs();
    const { exec, calls } = stubExec(() => ({
      code: 0,
      stdout: statusJson({ status: 'missing', available: false, message: 'User identity: missing (no user logged in)' }),
    }));
    const h = await componentHarness({ exec });

    await h.renewal.start();
    await h.renewal.idle();

    expect(calls.map((c) => c.args)).toEqual([['auth', 'status', '--json']]);
    expect(logs.calls.map((c) => c.event)).toEqual(['skipped']);
    expect(logs.calls[0]?.fields).toMatchObject({
      profile: 'claude',
      outcome: 'not_authorized',
      nextAttemptAt: new Date(T0 + userAuthRenewalIntervalMs('claude')).toISOString(),
    });
    expect(h.clock.pendingAt()).toEqual([T0 + userAuthRenewalIntervalMs('claude')]);
    const state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state.lastAttemptAt).toBe(T0);
    expect(state.lastSuccessAt).toBeUndefined();
    h.renewal.stop();
  });

  it('makes no verify call for definitive reauth and no-refresh-token states and does not repeat notifications', async () => {
    const cases = [
      {
        name: 'reauth',
        user: {
          status: 'missing',
          available: false,
          tokenStatus: 'expired',
          openId: 'ou_owner',
          message: 'User identity: missing (refresh token expired)',
        },
        event: 'reauth-required',
        outcome: 'reauth',
      },
      {
        name: 'no refresh token',
        user: { status: 'ready', available: true, tokenStatus: 'valid', openId: 'ou_owner' },
        event: 'no-refresh-token',
        outcome: 'no_refresh_token',
      },
    ];
    for (const c of cases) {
      const logs = captureUserAuthLogs();
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { exec, calls } = stubExec(() => ({ code: 0, stdout: statusJson(c.user) }));
      const h = await componentHarness({ exec });

      await h.renewal.start();
      await h.renewal.idle();

      expect(calls.map((x) => x.args), c.name).toEqual([['auth', 'status', '--json']]);
      expect(logs.calls.map((x) => x.event), c.name).toEqual([c.event]);
      expect(logs.calls[0]?.fields, c.name).toMatchObject({
        profile: 'claude',
        outcome: c.outcome,
      });
      expect(typeof logs.calls[0]?.fields.nextAttemptAt, c.name).toBe('string');
      expect(h.clock.pendingAt(), c.name).toHaveLength(1);
      expect(consoleWarn, c.name).not.toHaveBeenCalled();
      h.renewal.stop();
      vi.restoreAllMocks();
    }
  });

  it('retries transient failures with 15m, 1h, 6h backoff without notifying, then resets after success', async () => {
    const logs = captureUserAuthLogs();
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let verifyOutcome: 'verify_failed' | 'ok' = 'verify_failed';
    const { exec, calls } = stubExec((args) => {
      if (!isVerifyCall(args)) return { code: 0, stdout: statusJson(usableUser) };
      if (verifyOutcome === 'verify_failed') {
        return {
          code: 0,
          stdout: statusJson({
            status: 'verify_failed',
            available: false,
            verified: false,
            tokenStatus: 'needs_refresh',
            openId: 'ou_owner',
            refreshExpiresAt: FUTURE_REFRESH_EXPIRY,
            message: 'User identity: verify failed: server rejected token',
          }),
        };
      }
      return { code: 0, stdout: statusJson({ ...usableUser, verified: true }) };
    });
    const notifyOwner = vi.fn(async () => true);
    const h = await componentHarness({ exec, notifyOwner });

    await h.renewal.start();
    await h.renewal.idle();
    expect(logs.calls.at(-1)?.event).toBe('retry-scheduled');
    expect(logs.calls.at(-1)?.fields).toMatchObject({
      profile: 'claude',
      outcome: 'transient',
      nextAttemptAt: new Date(T0 + USER_AUTH_BACKOFF_MS[0]).toISOString(),
    });
    expect(JSON.parse(await readFile(h.statePath, 'utf8')).consecutiveTransientFailures).toBe(1);

    let at = T0 + USER_AUTH_BACKOFF_MS[0];
    expect(h.clock.pendingAt()).toEqual([at]);
    const expectedDelays = [USER_AUTH_BACKOFF_MS[1], USER_AUTH_BACKOFF_MS[2], USER_AUTH_BACKOFF_MS[2]];
    for (const delay of expectedDelays) {
      h.clock.advanceTo(at);
      await h.renewal.idle();
      at = h.clock.nowMs;
      expect(logs.calls.at(-1)?.event).toBe('retry-scheduled');
      expect(logs.calls.at(-1)?.fields.nextAttemptAt).toBe(new Date(at + delay).toISOString());
      expect(h.clock.pendingAt()).toEqual([at + delay]);
      at += delay;
    }
    expect(JSON.parse(await readFile(h.statePath, 'utf8')).consecutiveTransientFailures).toBe(4);

    verifyOutcome = 'ok';
    h.clock.advanceTo(at);
    await h.renewal.idle();
    const renewed = logs.calls.at(-1);
    expect(renewed?.event).toBe('renewed');
    expect(renewed?.fields).toMatchObject({ profile: 'claude', outcome: 'ok' });
    const state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state.consecutiveTransientFailures).toBe(0);
    expect(state.lastSuccessAt).toBe(h.clock.nowMs);
    expect(h.clock.pendingAt()).toEqual([h.clock.nowMs + userAuthRenewalIntervalMs('claude')]);
    expect(logs.calls.some((c) => c.event === 'reauth-required' || c.event === 'no-refresh-token')).toBe(false);
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(calls.filter((c) => isVerifyCall(c.args))).toHaveLength(5);
    h.renewal.stop();
  });

  it('keeps the remaining transient backoff across a restart instead of verifying immediately', async () => {
    captureUserAuthLogs();
    let verifyOutcome: 'transient' | 'ok' = 'transient';
    const { exec, calls } = stubExec((args) => {
      if (!isVerifyCall(args)) return { code: 0, stdout: statusJson(usableUser) };
      if (verifyOutcome === 'transient') {
        return {
          code: 0,
          stdout: statusJson({
            status: 'verify_failed',
            available: false,
            verified: false,
            tokenStatus: 'needs_refresh',
            openId: 'ou_owner',
            refreshExpiresAt: FUTURE_REFRESH_EXPIRY,
            message: 'User identity: verify failed: server rejected token',
          }),
        };
      }
      return { code: 0, stdout: statusJson({ ...usableUser, verified: true }) };
    });
    const first = await componentHarness({ exec });
    await first.renewal.start();
    await first.renewal.idle();
    expect(calls).toHaveLength(2);
    const retryAt = T0 + USER_AUTH_BACKOFF_MS[0];
    expect(first.clock.pendingAt()).toEqual([retryAt]);
    first.renewal.stop();

    const restartedClock = new ManualClock(T0 + 60_000);
    const restarted = createUserAuthRenewal({
      profile: 'claude',
      rootDir: first.dir,
      statePath: first.statePath,
      exec,
      now: restartedClock.now,
      setTimeout: restartedClock.setTimeout,
      clearTimeout: restartedClock.clearTimeout,
    });
    await restarted.start();
    await restarted.idle();
    expect(calls).toHaveLength(2);
    expect(restartedClock.pendingAt()).toEqual([retryAt]);

    verifyOutcome = 'ok';
    restartedClock.advanceTo(retryAt);
    await restarted.idle();
    expect(calls).toHaveLength(4);
    const state = JSON.parse(await readFile(first.statePath, 'utf8'));
    expect(state.consecutiveTransientFailures).toBe(0);
    expect(state.lastSuccessAt).toBe(retryAt);
    restarted.stop();
  });

  it('caps the next check at half the remaining refresh validity, enforces a 15 minute floor and warns on short validity', async () => {
    const runCase = async (remainingMs: number) => {
      const logs = captureUserAuthLogs();
      const refreshExpiresAt = new Date(T0 + remainingMs).toISOString();
      const { exec } = stubExec((args) =>
        isVerifyCall(args)
          ? { code: 0, stdout: statusJson({ ...usableUser, refreshExpiresAt, verified: true }) }
          : { code: 0, stdout: statusJson({ ...usableUser, refreshExpiresAt }) },
      );
      const h = await componentHarness({ exec });
      await h.renewal.start();
      await h.renewal.idle();
      const result = { logs, h };
      return result;
    };

    const halfDay = await runCase(20 * HOUR_MS);
    const expectedHalf = T0 + 10 * HOUR_MS;
    expect(halfDay.logs.calls.map((c) => c.event)).toEqual(
      expect.arrayContaining(['short-refresh-validity', 'renewed']),
    );
    const warning = halfDay.logs.calls.find((c) => c.event === 'short-refresh-validity');
    expect(warning?.fields).toMatchObject({ profile: 'claude', outcome: 'ok' });
    expect(warning?.fields.nextAttemptAt).toBe(new Date(expectedHalf).toISOString());
    expect(halfDay.logs.calls.find((c) => c.event === 'renewed')?.fields.nextAttemptAt).toBe(
      new Date(expectedHalf).toISOString(),
    );
    expect(halfDay.h.clock.pendingAt()).toEqual([expectedHalf]);
    halfDay.h.renewal.stop();
    vi.restoreAllMocks();

    const shortTenMinutes = await runCase(10 * 60 * 1000);
    const floorAt = T0 + 15 * 60 * 1000;
    expect(shortTenMinutes.logs.calls.find((c) => c.event === 'renewed')?.fields.nextAttemptAt).toBe(
      new Date(floorAt).toISOString(),
    );
    expect(shortTenMinutes.h.clock.pendingAt()).toEqual([floorAt]);
    shortTenMinutes.h.renewal.stop();
    vi.restoreAllMocks();

    const longValidityLogs = captureUserAuthLogs();
    const longExec = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const long = await componentHarness({ exec: longExec.exec });
    await long.renewal.start();
    await long.renewal.idle();
    expect(longValidityLogs.calls.some((c) => c.event === 'short-refresh-validity')).toBe(false);
    long.renewal.stop();
  });

  it('lets a stale pre-refresh refreshExpiresAt only shorten the wait', async () => {
    const logs = captureUserAuthLogs();
    const staleExpiry = new Date(T0 + 8 * HOUR_MS).toISOString();
    const refreshedExpiry = new Date(T0 + 7 * 24 * HOUR_MS).toISOString();
    const { exec } = stubExec((args) =>
      isVerifyCall(args)
        ? {
            code: 0,
            stdout: statusJson({ ...usableUser, refreshExpiresAt: refreshedExpiry, verified: true }),
          }
        : { code: 0, stdout: statusJson({ ...usableUser, refreshExpiresAt: staleExpiry }) },
    );
    const h = await componentHarness({ exec });

    await h.renewal.start();
    await h.renewal.idle();

    const expectedNext = T0 + 4 * HOUR_MS;
    expect(h.clock.pendingAt()).toEqual([expectedNext]);
    const renewed = logs.calls.find((c) => c.event === 'renewed');
    expect(renewed?.fields).toMatchObject({
      profile: 'claude',
      outcome: 'ok',
      nextAttemptAt: new Date(expectedNext).toISOString(),
    });
    expect(logs.calls.some((c) => c.event === 'short-refresh-validity')).toBe(true);
    h.renewal.stop();
  });

  it('treats corrupt state as due and recovers it, and leaves a future schema version untouched', async () => {
    const logs = captureUserAuthLogs();
    const { exec } = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const corrupt = await componentHarness({ exec, stateRaw: '{broken' });
    await corrupt.renewal.start();
    await corrupt.renewal.idle();
    expect(logs.calls.some((c) => c.event === 'renewed')).toBe(true);
    expect(JSON.parse(await readFile(corrupt.statePath, 'utf8'))).toMatchObject({
      schemaVersion: 1,
      lastSuccessAt: T0,
    });
    corrupt.renewal.stop();
    vi.restoreAllMocks();

    const futureLogs = captureUserAuthLogs();
    const futureExec = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const futureRaw = JSON.stringify({ schemaVersion: 2, lastSuccessAt: T0 + 5 * HOUR_MS, marker: 'keep-me' });
    const future = await componentHarness({ exec: futureExec.exec, stateRaw: futureRaw });
    await future.renewal.start();
    await future.renewal.idle();
    expect(futureLogs.calls.some((c) => c.event === 'renewed')).toBe(true);
    expect(await readFile(future.statePath, 'utf8')).toBe(futureRaw);
    expect(future.clock.pendingAt()).toHaveLength(1);
    future.renewal.stop();
  });

  it('logs state-write-failed without failing the profile when the state write fails', async () => {
    const logs = captureUserAuthLogs();
    const { exec } = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const h = await componentHarness({ exec });
    vi.mocked(atomicWrite.writeFileAtomic).mockRejectedValueOnce(new Error('disk full'));

    await h.renewal.start();
    await h.renewal.idle();

    expect(logs.calls.some((c) => c.event === 'renewed')).toBe(true);
    const failed = logs.calls.find((c) => c.event === 'state-write-failed');
    expect(failed?.fields).toMatchObject({ profile: 'claude', outcome: 'ok' });
    expect(typeof failed?.fields.nextAttemptAt).toBe('string');
    expect(String(failed?.fields.err)).toContain('disk full');
    expect(h.clock.pendingAt()).toEqual([T0 + userAuthRenewalIntervalMs('claude')]);
    h.renewal.stop();
  });

  it('cancels the timer on stop and ignores an in-flight result without writing state or overlapping checks', async () => {
    const logs = captureUserAuthLogs();
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseResolve!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    let calls = 0;
    const exec: LarkCliExec = async (args) => {
      calls += 1;
      if (isVerifyCall(args)) {
        enteredResolve();
        await gate;
        return { code: 0, stdout: statusJson({ ...usableUser, verified: true }), stderr: '', timedOut: false };
      }
      return { code: 0, stdout: statusJson(usableUser), stderr: '', timedOut: false };
    };
    const h = await componentHarness({ exec });

    await h.renewal.start();
    await entered;
    expect(calls).toBe(2);
    expect(h.clock.pendingAt()).toEqual([]);

    h.renewal.stop();
    releaseResolve();
    await h.renewal.idle();

    expect(h.clock.pendingAt()).toEqual([]);
    await expect(readFile(h.statePath, 'utf8')).rejects.toThrow();
    expect(logs.calls).toEqual([]);

    const stopped = await componentHarness({ exec: stubExec(() => ({ code: 0, stdout: statusJson(usableUser) })).exec });
    h.renewal.stop();
    stopped.renewal.stop();
  });

  it('re-arms the wall-clock deadline and runs an overdue check after host suspend', async () => {
    captureUserAuthLogs();
    const { exec, calls } = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const h = await componentHarness({ exec });
    await h.renewal.start();
    await h.renewal.idle();
    expect(calls).toHaveLength(2);
    const interval = userAuthRenewalIntervalMs('claude');
    expect(h.clock.pendingAt()).toEqual([T0 + interval]);

    // Linux suspend: wall clock advances while the Node timer does not fire.
    h.clock.nowMs = T0 + 25 * HOUR_MS;
    h.renewal.resume();
    await h.renewal.idle();

    expect(calls).toHaveLength(4);
    expect(calls.slice(2).map((c) => c.args)).toEqual([
      ['auth', 'status', '--json'],
      ['auth', 'status', '--json', '--verify'],
    ]);
    expect(h.clock.pendingAt()).toEqual([T0 + 25 * HOUR_MS + interval]);
    h.renewal.stop();
  });

  it('cancels an armed timer on stop', async () => {
    const { exec, calls } = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const h = await componentHarness({ exec });
    await h.renewal.start();
    await h.renewal.idle();
    expect(h.clock.pendingAt()).toHaveLength(1);
    const callsAfterStart = calls.length;
    h.renewal.stop();
    expect(h.clock.pendingAt()).toEqual([]);
    h.clock.advanceTo(T0 + 30 * 24 * HOUR_MS);
    await h.renewal.idle();
    expect(calls).toHaveLength(callsAfterStart);
  });

  it('catches an unexpected exception inside a tick and logs error without escaping', async () => {
    const logs = captureUserAuthLogs();
    const clock = new ManualClock(T0);
    let nowCalls = 0;
    const flakyNow = (): number => {
      nowCalls += 1;
      if (nowCalls === 2) throw new Error('clock exploded');
      return clock.now();
    };
    const dir = await mkdtemp(join(tmpdir(), 'user-auth-renewal-error-'));
    roots.push(dir);
    const statePath = join(dir, 'user-auth-renewal.json');
    const { exec } = stubExec(() => ({ code: 0, stdout: statusJson(usableUser) }));
    const renewal = createUserAuthRenewal({
      profile: 'claude',
      rootDir: dir,
      statePath,
      exec,
      now: flakyNow,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    });

    await renewal.start();
    await renewal.idle();

    const errorLog = logs.calls.find((c) => c.event === 'error');
    expect(errorLog?.fields).toMatchObject({
      profile: 'claude',
      outcome: 'transient',
      nextAttemptAt: new Date(T0 + USER_AUTH_BACKOFF_MS[0]).toISOString(),
    });
    expect(String(errorLog?.fields.err)).toContain('clock exploded');
    expect(clock.pendingAt()).toEqual([T0 + USER_AUTH_BACKOFF_MS[0]]);
    renewal.stop();
  });

  it('never logs tokens, authorization codes or device codes, and every user-auth log carries profile, outcome and nextAttemptAt', async () => {
    const logs = captureUserAuthLogs();
    const secretJson = statusJson(
      {
        ...usableUser,
        accessToken: 'super-secret-access',
        refreshToken: 'super-secret-refresh',
        device_code: 'secret-device-code',
        authorization_code: 'secret-auth-code',
        openId: 'ou_owner',
      },
      { refresh_token_issued: true, token: 'top-secret-token' },
    );
    const { exec } = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: secretJson }
        : { code: 0, stdout: secretJson },
    );
    const h = await componentHarness({ exec });
    await h.renewal.start();
    await h.renewal.idle();

    expect(logs.calls.length).toBeGreaterThan(0);
    for (const call of logs.calls) {
      expect(call.fields).toHaveProperty('profile', 'claude');
      expect(call.fields).toHaveProperty('outcome');
      expect(typeof call.fields.nextAttemptAt).toBe('string');
    }
    const serialized = JSON.stringify(logs.calls);
    for (const secret of ['super-secret-access', 'super-secret-refresh', 'secret-device-code', 'secret-auth-code', 'top-secret-token']) {
      expect(serialized).not.toContain(secret);
    }
    h.renewal.stop();
  });

  it('persists the last notified episode key across non-success ticks and clears it after success', async () => {
    const reauthLogs = captureUserAuthLogs();
    const reauthExec = stubExec(() => ({
      code: 0,
      stdout: statusJson({
        status: 'missing',
        available: false,
        tokenStatus: 'expired',
        openId: 'ou_owner',
      }),
    }));
    const reauth = await componentHarness({
      exec: reauthExec.exec,
      state: {
        schemaVersion: 1,
        lastAttemptAt: T0 - 2 * 24 * HOUR_MS,
        lastSuccessAt: T0 - 2 * 24 * HOUR_MS,
        consecutiveTransientFailures: 0,
        lastNotifiedEpisodeKey: 'reauth:ou_owner:1',
      },
    });
    await reauth.renewal.start();
    await reauth.renewal.idle();
    expect(reauthLogs.calls.map((c) => c.event)).toEqual(['reauth-required']);
    const preserved = JSON.parse(await readFile(reauth.statePath, 'utf8'));
    expect(preserved.lastNotifiedEpisodeKey).toBe('reauth:ou_owner:1');
    reauth.renewal.stop();
    vi.restoreAllMocks();

    const okLogs = captureUserAuthLogs();
    const okExec = stubExec((args) =>
      isVerifyCall(args)
        ? { code: 0, stdout: statusJson({ ...usableUser, verified: true }) }
        : { code: 0, stdout: statusJson(usableUser) },
    );
    const ok = await componentHarness({
      exec: okExec.exec,
      state: {
        schemaVersion: 1,
        consecutiveTransientFailures: 0,
        lastNotifiedEpisodeKey: 'reauth:ou_owner:1',
      },
    });
    await ok.renewal.start();
    await ok.renewal.idle();
    expect(okLogs.calls.map((c) => c.event)).toEqual(['renewed']);
    const cleared = JSON.parse(await readFile(ok.statePath, 'utf8'));
    expect(cleared).not.toHaveProperty('lastNotifiedEpisodeKey');
    expect(cleared.lastSuccessAt).toBe(T0);
    ok.renewal.stop();
  });

  it('notifies the bot owner once per failure episode for a definitive reauth without leaking secrets', async () => {
    const logs = captureUserAuthLogs();
    const { exec, calls } = stubExec(() => ({
      code: 0,
      stdout: statusJson({
        status: 'missing',
        available: false,
        tokenStatus: 'expired',
        openId: 'ou_owner',
        message: 'User identity: missing (refresh token expired)',
        accessToken: 'secret-access-token',
        refreshToken: 'secret-refresh-token',
        device_code: 'secret-device-code',
        authorization_code: 'secret-auth-code',
      }),
    }));
    const notices: Array<{ profile: string; outcome: string; message: string }> = [];
    const notifyOwner = vi.fn(async (notice: { profile: string; outcome: string; message: string }) => {
      notices.push(notice);
      return true;
    });
    const h = await componentHarness({ exec, notifyOwner });

    await h.renewal.start();
    await h.renewal.idle();

    expect(calls.map((c) => c.args)).toEqual([['auth', 'status', '--json']]);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notices[0]).toMatchObject({ profile: 'claude', outcome: 'reauth' });
    expect(notices[0]?.message).toContain('claude');
    expect(notices[0]?.message).toMatch(/控制台/);
    expect(notices[0]?.message).toMatch(/重新授权/);
    const serialized = JSON.stringify(notices);
    for (const secret of ['secret-access-token', 'secret-refresh-token', 'secret-device-code', 'secret-auth-code']) {
      expect(serialized).not.toContain(secret);
    }
    expect(logs.calls.map((c) => c.event)).toEqual(['reauth-required']);
    expect(JSON.parse(await readFile(h.statePath, 'utf8')).lastNotifiedEpisodeKey).toBe('reauth');

    h.clock.advanceTo(T0 + userAuthRenewalIntervalMs('claude'));
    await h.renewal.idle();
    expect(calls.filter((c) => isVerifyCall(c.args))).toEqual([]);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(h.statePath, 'utf8')).lastNotifiedEpisodeKey).toBe('reauth');
    h.renewal.stop();
  });

  it('notifies once when a usable authorization has no refresh token, with the app-setting fix', async () => {
    captureUserAuthLogs();
    const { exec, calls } = stubExec(() => ({
      code: 0,
      stdout: statusJson(
        { status: 'ready', available: true, tokenStatus: 'valid', openId: 'ou_owner' },
        { refresh_token_issued: false },
      ),
    }));
    const notices: Array<{ profile: string; outcome: string; message: string }> = [];
    const notifyOwner = vi.fn(async (notice: { profile: string; outcome: string; message: string }) => {
      notices.push(notice);
      return true;
    });
    const h = await componentHarness({ exec, notifyOwner });

    await h.renewal.start();
    await h.renewal.idle();

    expect(calls.map((c) => c.args)).toEqual([['auth', 'status', '--json']]);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notices[0]).toMatchObject({ profile: 'claude', outcome: 'no_refresh_token' });
    expect(notices[0]?.message).toContain('claude');
    expect(notices[0]?.message).toMatch(/Refresh user_access_token/);
    expect(notices[0]?.message).toMatch(/发布/);
    expect(notices[0]?.message).toMatch(/重新授权/);
    expect(JSON.parse(await readFile(h.statePath, 'utf8')).lastNotifiedEpisodeKey).toBe('no_refresh_token');

    h.clock.advanceTo(T0 + userAuthRenewalIntervalMs('claude'));
    await h.renewal.idle();
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    h.renewal.stop();
  });

  it('serializes handover to a replacement component so a failure notice is sent once', async () => {
    captureUserAuthLogs();
    let notifyEnteredResolve!: () => void;
    const notifyEntered = new Promise<void>((resolve) => {
      notifyEnteredResolve = resolve;
    });
    let releaseNotifyResolve!: () => void;
    const notifyGate = new Promise<void>((resolve) => {
      releaseNotifyResolve = resolve;
    });
    const failure = {
      status: 'missing',
      available: false,
      tokenStatus: 'expired',
      openId: 'ou_owner',
    };
    const firstExec = stubExec(() => ({ code: 0, stdout: statusJson(failure) }));
    const firstNotify = vi.fn(async () => {
      notifyEnteredResolve();
      await notifyGate;
      return true;
    });
    const first = await componentHarness({ exec: firstExec.exec, notifyOwner: firstNotify });
    await first.renewal.start();
    await notifyEntered;

    const secondClock = new ManualClock(T0 + 60_000);
    const secondExec = stubExec(() => ({ code: 0, stdout: statusJson(failure) }));
    const secondNotify = vi.fn(async () => true);
    const second = createUserAuthRenewal({
      profile: 'claude',
      rootDir: first.dir,
      statePath: first.statePath,
      exec: secondExec.exec,
      now: secondClock.now,
      setTimeout: secondClock.setTimeout,
      clearTimeout: secondClock.clearTimeout,
      notifyOwner: secondNotify,
    });
    let secondStarted = false;
    const secondStarting = second.start().then(() => {
      secondStarted = true;
    });
    await Promise.resolve();
    expect(secondStarted).toBe(false);
    expect(secondExec.calls).toHaveLength(0);
    expect(secondNotify).not.toHaveBeenCalled();

    releaseNotifyResolve();
    await secondStarting;
    await second.idle();
    expect(firstNotify).toHaveBeenCalledTimes(1);
    expect(secondNotify).not.toHaveBeenCalled();
    expect(secondExec.calls).toHaveLength(0);
    const state = JSON.parse(await readFile(first.statePath, 'utf8'));
    expect(state.lastNotifiedEpisodeKey).toBe('reauth');
    expect(state.lastAttemptAt).toBe(T0);
    expect(secondClock.pendingAt()).toEqual([T0 + userAuthRenewalIntervalMs('claude')]);
    first.renewal.stop();
    second.stop();
  });

  it('commits a delivered owner notice before flush when stop lands mid-notification, so restart does not repeat it', async () => {
    captureUserAuthLogs();
    let notifyEnteredResolve!: () => void;
    const notifyEntered = new Promise<void>((resolve) => {
      notifyEnteredResolve = resolve;
    });
    let releaseNotifyResolve!: () => void;
    const notifyGate = new Promise<void>((resolve) => {
      releaseNotifyResolve = resolve;
    });
    const failure = {
      status: 'missing',
      available: false,
      tokenStatus: 'expired',
      openId: 'ou_owner',
    };
    const firstExec = stubExec(() => ({ code: 0, stdout: statusJson(failure) }));
    const firstNotify = vi.fn(async () => {
      notifyEnteredResolve();
      await notifyGate;
      return true;
    });
    const first = await componentHarness({ exec: firstExec.exec, notifyOwner: firstNotify });
    await first.renewal.start();
    await notifyEntered;
    expect(firstNotify).toHaveBeenCalledTimes(1);

    first.renewal.stop();
    let flushed = false;
    const flushing = first.renewal.flush().then(() => {
      flushed = true;
    });
    await Promise.resolve();
    expect(flushed).toBe(false);

    releaseNotifyResolve();
    await flushing;
    expect(flushed).toBe(true);

    const interval = userAuthRenewalIntervalMs('claude');
    const state = JSON.parse(await readFile(first.statePath, 'utf8'));
    expect(state.lastNotifiedEpisodeKey).toBe('reauth');
    expect(state.lastAttemptAt).toBe(T0);
    expect(state.nextAttemptAt).toBe(T0 + interval);

    const restartedClock = new ManualClock(T0 + 60_000);
    const secondExec = stubExec(() => ({ code: 0, stdout: statusJson(failure) }));
    const secondNotify = vi.fn(async () => true);
    const second = createUserAuthRenewal({
      profile: 'claude',
      rootDir: first.dir,
      statePath: first.statePath,
      exec: secondExec.exec,
      now: restartedClock.now,
      setTimeout: restartedClock.setTimeout,
      clearTimeout: restartedClock.clearTimeout,
      notifyOwner: secondNotify,
    });
    await second.start();
    await second.idle();
    expect(secondExec.calls).toHaveLength(0);
    expect(restartedClock.pendingAt()).toEqual([T0 + interval]);
    restartedClock.advanceTo(T0 + interval);
    await second.idle();
    expect(secondNotify).not.toHaveBeenCalled();
    second.stop();
  });

  it('does not notify again after a process restart on the same failure episode', async () => {
    captureUserAuthLogs();
    const user = {
      status: 'missing',
      available: false,
      tokenStatus: 'expired',
      openId: 'ou_owner',
    };
    const firstExec = stubExec(() => ({ code: 0, stdout: statusJson(user) }));
    const firstNotifier = vi.fn(async () => true);
    const first = await componentHarness({ exec: firstExec.exec, notifyOwner: firstNotifier });
    await first.renewal.start();
    await first.renewal.idle();
    expect(firstNotifier).toHaveBeenCalledTimes(1);
    first.renewal.stop();

    const restartedClock = new ManualClock(T0 + 60_000);
    const secondExec = stubExec(() => ({ code: 0, stdout: statusJson(user) }));
    const secondNotifier = vi.fn(async () => true);
    const second = createUserAuthRenewal({
      profile: 'claude',
      rootDir: first.dir,
      statePath: first.statePath,
      exec: secondExec.exec,
      now: restartedClock.now,
      setTimeout: restartedClock.setTimeout,
      clearTimeout: restartedClock.clearTimeout,
      notifyOwner: secondNotifier,
    });
    const interval = userAuthRenewalIntervalMs('claude');
    await second.start();
    await second.idle();

    expect(secondExec.calls).toHaveLength(0);
    expect(restartedClock.pendingAt()).toEqual([T0 + interval]);
    restartedClock.advanceTo(T0 + interval);
    await second.idle();
    expect(secondExec.calls.map((c) => c.args)).toEqual([['auth', 'status', '--json']]);
    expect(secondNotifier).not.toHaveBeenCalled();
    second.stop();
  });

  it('clears the episode after a successful renewal so a later failure notifies again', async () => {
    captureUserAuthLogs();
    const failure = {
      status: 'missing',
      available: false,
      tokenStatus: 'expired',
      openId: 'ou_owner',
    };
    let mode: 'failure' | 'ok' = 'failure';
    const { exec } = stubExec((args) => {
      if (mode === 'failure') return { code: 0, stdout: statusJson(failure) };
      return { code: 0, stdout: statusJson({ ...usableUser, verified: isVerifyCall(args) }) };
    });
    const notifyOwner = vi.fn(async () => true);
    const h = await componentHarness({ exec, notifyOwner });
    await h.renewal.start();
    await h.renewal.idle();
    expect(notifyOwner).toHaveBeenCalledTimes(1);

    const interval = userAuthRenewalIntervalMs('claude');
    mode = 'ok';
    h.clock.advanceTo(T0 + interval);
    await h.renewal.idle();
    let state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state.lastSuccessAt).toBe(T0 + interval);
    expect(state).not.toHaveProperty('lastNotifiedEpisodeKey');

    mode = 'failure';
    h.clock.advanceTo(T0 + 2 * interval);
    await h.renewal.idle();
    expect(notifyOwner).toHaveBeenCalledTimes(2);
    state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state.lastNotifiedEpisodeKey).toBe('reauth');
    h.renewal.stop();
  });

  it('resets renewal state and checks immediately after a console authorization, and notifies on a later failure', async () => {
    captureUserAuthLogs();
    let mode: 'ok' | 'failure' = 'ok';
    const { exec, calls } = stubExec((args) => {
      if (mode === 'failure') {
        return {
          code: 0,
          stdout: statusJson({ status: 'missing', available: false, tokenStatus: 'expired', openId: 'ou_owner' }),
        };
      }
      return {
        code: 0,
        stdout: statusJson({ ...usableUser, verified: isVerifyCall(args) }),
      };
    });
    const notifyOwner = vi.fn(async () => true);
    const h = await componentHarness({
      exec,
      notifyOwner,
      state: {
        schemaVersion: 1,
        lastAttemptAt: T0 - 60_000,
        lastSuccessAt: T0 - HOUR_MS,
        consecutiveTransientFailures: 1,
        lastNotifiedEpisodeKey: 'reauth',
      },
    });
    await h.renewal.start();
    await h.renewal.idle();
    expect(calls).toHaveLength(0);
    expect(h.clock.pendingAt()).toEqual([T0 + USER_AUTH_BACKOFF_MS[0] - 60_000]);

    await h.renewal.reauthorized();
    await h.renewal.idle();

    expect(calls.map((c) => c.args)).toEqual([
      ['auth', 'status', '--json'],
      ['auth', 'status', '--json', '--verify'],
    ]);
    let state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state.lastSuccessAt).toBe(T0);
    expect(state.consecutiveTransientFailures).toBe(0);
    expect(state).not.toHaveProperty('lastNotifiedEpisodeKey');
    expect(h.clock.pendingAt()).toEqual([T0 + userAuthRenewalIntervalMs('claude')]);
    expect(notifyOwner).not.toHaveBeenCalled();

    mode = 'failure';
    h.clock.advanceTo(T0 + userAuthRenewalIntervalMs('claude'));
    await h.renewal.idle();
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state.lastNotifiedEpisodeKey).toBe('reauth');
    h.renewal.stop();
  });

  it('logs an unresolved bot owner without throwing and leaves the episode unnotified', async () => {
    const logs = captureUserAuthLogs();
    const { exec } = stubExec(() => ({
      code: 0,
      stdout: statusJson({ status: 'missing', available: false, tokenStatus: 'expired', openId: 'ou_owner' }),
    }));
    const notifyOwner = vi.fn(async () => false);
    const h = await componentHarness({ exec, notifyOwner });

    await h.renewal.start();
    await h.renewal.idle();

    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(logs.calls.map((c) => c.event)).toEqual(['reauth-required', 'owner-unresolved']);
    expect(logs.calls[1]?.fields).toMatchObject({ profile: 'claude', outcome: 'reauth' });
    expect(typeof logs.calls[1]?.fields.nextAttemptAt).toBe('string');
    expect(JSON.parse(await readFile(h.statePath, 'utf8'))).not.toHaveProperty('lastNotifiedEpisodeKey');
    expect(h.clock.pendingAt()).toHaveLength(1);
    h.renewal.stop();
  });

  it('catches an owner notification failure without escaping the tick', async () => {
    const logs = captureUserAuthLogs();
    const { exec } = stubExec(() => ({
      code: 0,
      stdout: statusJson({ status: 'missing', available: false, tokenStatus: 'expired', openId: 'ou_owner' }),
    }));
    const notifyOwner = vi.fn(async () => {
      throw new Error('owner send failed');
    });
    const h = await componentHarness({ exec, notifyOwner });

    await h.renewal.start();
    await h.renewal.idle();

    expect(logs.calls.map((c) => c.event)).toEqual(['reauth-required', 'notify-failed']);
    expect(logs.calls[1]?.fields).toMatchObject({ profile: 'claude', outcome: 'reauth' });
    expect(String(logs.calls[1]?.fields.err)).toContain('owner send failed');
    expect(JSON.parse(await readFile(h.statePath, 'utf8'))).not.toHaveProperty('lastNotifiedEpisodeKey');
    expect(h.clock.pendingAt()).toHaveLength(1);
    h.renewal.stop();
  });

  it('drops a stale in-flight failure result when a console authorization completes mid-notification', async () => {
    captureUserAuthLogs();
    let mode: 'failure' | 'ok' = 'failure';
    let notifyEnteredResolve!: () => void;
    const notifyEntered = new Promise<void>((resolve) => {
      notifyEnteredResolve = resolve;
    });
    let releaseNotifyResolve!: () => void;
    const notifyGate = new Promise<void>((resolve) => {
      releaseNotifyResolve = resolve;
    });
    const { exec, calls } = stubExec((args) => {
      if (mode === 'failure') {
        return {
          code: 0,
          stdout: statusJson({ status: 'missing', available: false, tokenStatus: 'expired', openId: 'ou_owner' }),
        };
      }
      return { code: 0, stdout: statusJson({ ...usableUser, verified: isVerifyCall(args) }) };
    });
    const notifyOwner = vi.fn(async () => {
      notifyEnteredResolve();
      await notifyGate;
      return true;
    });
    const h = await componentHarness({ exec, notifyOwner });

    await h.renewal.start();
    await notifyEntered;
    mode = 'ok';
    await h.renewal.reauthorized();

    expect(JSON.parse(await readFile(h.statePath, 'utf8'))).toEqual({
      schemaVersion: 1,
      consecutiveTransientFailures: 0,
    });
    releaseNotifyResolve();
    await h.renewal.idle();

    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.args)).toEqual([
      ['auth', 'status', '--json'],
      ['auth', 'status', '--json'],
      ['auth', 'status', '--json', '--verify'],
    ]);
    const state = JSON.parse(await readFile(h.statePath, 'utf8'));
    expect(state.lastSuccessAt).toBe(T0);
    expect(state).not.toHaveProperty('lastNotifiedEpisodeKey');
    h.renewal.stop();
  });

  it('does not let a stale in-flight state write overwrite a re-authorization reset', async () => {
    captureUserAuthLogs();
    const actualAtomic = await vi.importActual<typeof import('../../../src/platform/atomic-write')>(
      '../../../src/platform/atomic-write',
    );
    const writeMock = vi.mocked(atomicWrite.writeFileAtomic);
    let persistEnteredResolve!: () => void;
    const persistEntered = new Promise<void>((resolve) => {
      persistEnteredResolve = resolve;
    });
    let releasePersistResolve!: () => void;
    const persistGate = new Promise<void>((resolve) => {
      releasePersistResolve = resolve;
    });
    writeMock.mockImplementationOnce(async (...args) => {
      persistEnteredResolve();
      await persistGate;
      return actualAtomic.writeFileAtomic(...args);
    });
    const { exec } = stubExec(() => ({
      code: 0,
      stdout: statusJson({ status: 'missing', available: false, tokenStatus: 'expired', openId: 'ou_owner' }),
    }));
    const h = await componentHarness({ exec, notifyOwner: vi.fn(async () => true) });

    await h.renewal.start();
    await persistEntered;
    const reset = h.renewal.reauthorized();
    h.renewal.stop();
    releasePersistResolve();
    await reset;
    await h.renewal.idle();

    expect(JSON.parse(await readFile(h.statePath, 'utf8'))).toEqual({
      schemaVersion: 1,
      consecutiveTransientFailures: 0,
    });
  });

  it('stays silent for transient local and verify failures', async () => {
    const cases: Array<{ name: string; exec: LarkCliExec }> = [
      {
        name: 'local timeout',
        exec: stubExec(() => ({ code: null, timedOut: true })).exec,
      },
      {
        name: 'local lock contention envelope',
        exec: stubExec(() => ({
          code: 3,
          stderr: JSON.stringify({
            ok: false,
            error: { type: 'network', subtype: 'lock_busy', message: 'lock busy', retryable: true },
          }),
        })).exec,
      },
      {
        name: 'ambiguous verify failure',
        exec: stubExec((args) =>
          isVerifyCall(args)
            ? {
                code: 0,
                stdout: statusJson({
                  status: 'verify_failed',
                  available: false,
                  verified: false,
                  tokenStatus: 'needs_refresh',
                  openId: 'ou_owner',
                  refreshExpiresAt: FUTURE_REFRESH_EXPIRY,
                }),
              }
            : { code: 0, stdout: statusJson(usableUser) },
        ).exec,
      },
    ];
    for (const c of cases) {
      const logs = captureUserAuthLogs();
      const notifyOwner = vi.fn(async () => true);
      const h = await componentHarness({ exec: c.exec, notifyOwner });
      await h.renewal.start();
      await h.renewal.idle();
      expect(notifyOwner, c.name).not.toHaveBeenCalled();
      expect(logs.calls.map((x) => x.event), c.name).toEqual(['retry-scheduled']);
      h.renewal.stop();
      vi.restoreAllMocks();
    }
  });
});
