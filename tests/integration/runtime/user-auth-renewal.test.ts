import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { LarkCliExec } from '../../../src/lark-cli/user-im';
import {
  userAuthRenewalIntervalMs,
  type UserAuthRenewalOverrides,
} from '../../../src/lark-cli/user-auth-renewal';
import { createRecordingLarkChannel, type RecordingLarkChannel } from '../../helpers/recording-lark-channel';
import { writeVersionExecutable } from '../../helpers/fake-executable';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema';
import { createRootConfig, saveRootConfig } from '../../../src/config/profile-store';
import { resolveAppPaths } from '../../../src/config/app-paths';
import { Supervisor } from '../../../src/runtime/supervisor';
import { log } from '../../../src/core/logger';

const sdkMock = vi.hoisted(() => ({ channels: new Map<string, RecordingLarkChannel>() }));
vi.mock('@larksuite/channel', async (importOriginal) => ({
  ...await importOriginal<typeof import('@larksuite/channel')>(),
  createLarkChannel: (opts: { appId: string }) => {
    const channel = sdkMock.channels.get(opts.appId);
    if (!channel) throw new Error(`missing recording channel for ${opts.appId}`);
    return channel;
  },
}));

import { startChannel, type BridgeChannel } from '../../../src/bot/channel';

const HOUR_MS = 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 17, 10, 0, 0);
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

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
    return [...this.timers.values()].map((timer) => timer.at).sort((a, b) => a - b);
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

async function waitFor(assertion: () => Promise<void> | void, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await delay(10);
    }
  }
}

function authStatusJson(user: Record<string, unknown>): string {
  return JSON.stringify({
    appId: 'cli_lifecycle',
    identities: {
      bot: { status: 'ready', available: true },
      user,
    },
    identity: 'user',
  });
}

const freshUser = {
  status: 'ready',
  available: true,
  tokenStatus: 'valid',
  openId: 'ou_owner',
  userName: 'Owner',
  scope: 'im:chat:read',
  refreshExpiresAt: '2030-01-01T00:00:00Z',
};

const expiredUser = {
  status: 'missing',
  available: false,
  tokenStatus: 'expired',
  openId: 'ou_owner',
  message: 'User identity: missing (refresh token expired)',
  accessToken: 'secret-access-token',
  refreshToken: 'secret-refresh-token',
};

function captureUserAuthLogs() {
  const calls: Array<{ level: 'info' | 'warn'; event: string; fields: Record<string, unknown> }> = [];
  vi.spyOn(log, 'info').mockImplementation((phase, event, fields) => {
    if (phase === 'user-auth') calls.push({ level: 'info', event, fields: (fields ?? {}) as Record<string, unknown> });
  });
  vi.spyOn(log, 'warn').mockImplementation((phase, event, fields) => {
    if (phase === 'user-auth') calls.push({ level: 'warn', event, fields: (fields ?? {}) as Record<string, unknown> });
  });
  return { calls };
}

async function setupLifecycleFixture(exec: LarkCliExec) {
  vi.stubEnv('USER_AUTH_RENEWAL_TEST_SECRET', 'fake-channel-secret');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'user-auth-renewal-lifecycle-')));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  const paths = resolveAppPaths({ rootDir: root, profile: 'test' });
  await mkdir(paths.profileDir, { recursive: true });
  const binary = await writeVersionExecutable(root, 'fake-claude', '1.0.0');
  const profile = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_lifecycle', secret: '${USER_AUTH_RENEWAL_TEST_SECRET}', tenant: 'feishu' } },
  });
  profile.agent.binaryPath = binary;
  profile.workspaces.default = root;
  await saveRootConfig(createRootConfig('test', profile), paths.configFile);
  const makeSupervisor = (
    clock: ManualClock,
    overrides: UserAuthRenewalOverrides = {},
    onBridge?: (bridge: BridgeChannel) => void,
  ) => {
    const supervisor = new Supervisor({
      configPath: paths.configFile,
      rootDir: root,
      runPreflight: false,
      startChannelFn: async (deps) => {
        const bridge = await startChannel(deps);
        onBridge?.(bridge);
        return bridge;
      },
      userAuthRenewal: {
        exec,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        ...overrides,
      },
    });
    cleanups.push(() => supervisor.shutdown());
    return supervisor;
  };
  return { root, paths, makeSupervisor };
}

it('schedules renewal on profile start, cancels it on supervisor stop, and keeps remaining cadence across restart', async () => {
  vi.stubEnv('USER_AUTH_RENEWAL_TEST_SECRET', 'fake-channel-secret');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'user-auth-renewal-lifecycle-')));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }));
  const paths = resolveAppPaths({ rootDir: root, profile: 'test' });
  await mkdir(paths.profileDir, { recursive: true });
  const binary = await writeVersionExecutable(root, 'fake-claude', '1.0.0');
  const profile = createDefaultProfileConfig({
    agentKind: 'claude',
    accounts: { app: { id: 'cli_lifecycle', secret: '${USER_AUTH_RENEWAL_TEST_SECRET}', tenant: 'feishu' } },
  });
  profile.agent.binaryPath = binary;
  profile.workspaces.default = root;
  await saveRootConfig(createRootConfig('test', profile), paths.configFile);

  const clock = new ManualClock(T0);
  const calls: string[][] = [];
  const exec: LarkCliExec = async (args) => {
    calls.push(args);
    if (args.includes('--verify')) {
      return { code: 0, stdout: authStatusJson({ ...freshUser, verified: true }), stderr: '', timedOut: false };
    }
    return { code: 0, stdout: authStatusJson(freshUser), stderr: '', timedOut: false };
  };

  const supervisor = new Supervisor({
    configPath: paths.configFile,
    rootDir: root,
    runPreflight: false,
    startChannelFn: (deps) => startChannel(deps),
    userAuthRenewal: {
      exec,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    },
  });
  cleanups.push(() => supervisor.shutdown());
  const setChannel = () => {
    sdkMock.channels.set(
      'cli_lifecycle',
      createRecordingLarkChannel({ botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' } }),
    );
  };

  const interval = userAuthRenewalIntervalMs('test');
  expect(paths.userAuthRenewalStateFile).toBe(join(paths.profileDir, 'user-auth-renewal.json'));

  setChannel();
  await supervisor.startProfile('test');
  await waitFor(async () => {
    const state = JSON.parse(await readFile(paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastSuccessAt).toBe(T0);
  });
  expect(calls.length).toBe(2);
  expect(calls[0]).toEqual(['auth', 'status', '--json']);
  expect(calls[1]).toEqual(['auth', 'status', '--json', '--verify']);
  expect(clock.pendingAt()).toEqual([T0 + interval]);

  await supervisor.stopProfile('test');
  expect(clock.pendingAt()).toEqual([]);

  clock.advanceTo(T0 + HOUR_MS);
  setChannel();
  await supervisor.startProfile('test');
  await delay(25);
  expect(calls.length).toBe(2);
  expect(clock.pendingAt()).toEqual([T0 + interval]);

  clock.advanceTo(T0 + interval);
  await waitFor(() => {
    expect(calls.length).toBe(4);
  });
  const restartedAt = T0 + interval;
  await waitFor(async () => {
    const state = JSON.parse(await readFile(paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastSuccessAt).toBe(restartedAt);
  });
  expect(clock.pendingAt()).toEqual([restartedAt + interval]);
});

it('notifies the bot owner by direct message once per definitive failure episode and not again across restart', async () => {
  const clock = new ManualClock(T0);
  const execCalls: string[][] = [];
  const exec: LarkCliExec = async (args) => {
    execCalls.push(args);
    if (args.includes('--verify')) {
      return { code: 0, stdout: authStatusJson({ ...freshUser, verified: true }), stderr: '', timedOut: false };
    }
    return { code: 0, stdout: authStatusJson(expiredUser), stderr: '', timedOut: false };
  };
  const fixture = await setupLifecycleFixture(exec);
  const firstChannel = createRecordingLarkChannel({
    botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' },
  });
  sdkMock.channels.set('cli_lifecycle', firstChannel);
  const supervisor = fixture.makeSupervisor(clock);

  await supervisor.startProfile('test');
  await waitFor(async () => {
    const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastNotifiedEpisodeKey).toBe('reauth');
  });

  expect(execCalls).toEqual([['auth', 'status', '--json']]);
  const sends = firstChannel.callLog.filter((call) => call.op === 'send');
  expect(sends).toHaveLength(1);
  const send = sends[0]!;
  expect(send.chatId).toBe('ou_owner');
  const text = JSON.stringify(send.content);
  expect(text).toContain('test');
  expect(text).toMatch(/控制台/);
  expect(text).toMatch(/重新授权/);
  for (const secret of ['secret-access-token', 'secret-refresh-token']) {
    expect(text).not.toContain(secret);
  }
  expect(sends.every((s) => s.chatId === 'ou_owner')).toBe(true);

  const interval = userAuthRenewalIntervalMs('test');
  clock.advanceTo(T0 + interval);
  await waitFor(async () => {
    const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastAttemptAt).toBe(T0 + interval);
  });
  expect(firstChannel.callLog.filter((call) => call.op === 'send')).toHaveLength(1);

  await supervisor.stopProfile('test');
  const restartClock = new ManualClock(T0 + interval + 60_000);
  const restarted = fixture.makeSupervisor(restartClock);
  const secondChannel = createRecordingLarkChannel({
    botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' },
  });
  sdkMock.channels.set('cli_lifecycle', secondChannel);
  await restarted.startProfile('test');
  expect(execCalls).toHaveLength(2);
  expect(restartClock.pendingAt()).toEqual([T0 + 2 * interval]);
  expect(secondChannel.callLog.filter((call) => call.op === 'send')).toHaveLength(0);
  restartClock.advanceTo(T0 + 2 * interval);
  await waitFor(async () => {
    const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastAttemptAt).toBe(T0 + 2 * interval);
  });
  expect(execCalls).toHaveLength(3);
  expect(secondChannel.callLog.filter((call) => call.op === 'send')).toHaveLength(0);
  expect(execCalls.filter((args) => args.includes('--verify'))).toEqual([]);
});

it('serializes a reconnect handover while a definitive-failure notice is in flight', async () => {
  const clock = new ManualClock(T0);
  const execCalls: string[][] = [];
  const exec: LarkCliExec = async (args) => {
    execCalls.push(args);
    if (args.includes('--verify')) {
      return { code: 0, stdout: authStatusJson({ ...freshUser, verified: true }), stderr: '', timedOut: false };
    }
    return { code: 0, stdout: authStatusJson(expiredUser), stderr: '', timedOut: false };
  };
  let notifyEnteredResolve!: () => void;
  const notifyEntered = new Promise<void>((resolve) => {
    notifyEnteredResolve = resolve;
  });
  let releaseNotifyResolve!: () => void;
  const notifyGate = new Promise<void>((resolve) => {
    releaseNotifyResolve = resolve;
  });
  const notifyOwner = vi.fn(async () => {
    notifyEnteredResolve();
    await notifyGate;
    return true;
  });
  const fixture = await setupLifecycleFixture(exec);
  sdkMock.channels.set(
    'cli_lifecycle',
    createRecordingLarkChannel({ botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' } }),
  );
  const supervisor = fixture.makeSupervisor(clock, { notifyOwner });

  await supervisor.startProfile('test');
  await notifyEntered;
  expect(notifyOwner).toHaveBeenCalledTimes(1);

  const replacement = createRecordingLarkChannel({
    botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' },
  });
  sdkMock.channels.set('cli_lifecycle', replacement);
  let restarted = false;
  const restarting = supervisor.restartProfile('test').then(() => {
    restarted = true;
  });
  await waitFor(() => {
    expect(replacement.handlers.message).toBeDefined();
  });
  expect(restarted).toBe(false);

  releaseNotifyResolve();
  await restarting;
  await waitFor(async () => {
    const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastNotifiedEpisodeKey).toBe('reauth');
    expect(state.nextAttemptAt).toBe(T0 + userAuthRenewalIntervalMs('test'));
  });
  expect(notifyOwner).toHaveBeenCalledTimes(1);
  expect(execCalls.filter((args) => args.includes('--verify'))).toEqual([]);
  expect(clock.pendingAt()).toEqual([T0 + userAuthRenewalIntervalMs('test')]);
});

it('resumes an overdue renewal check when the link recovers after host suspend', async () => {
  const clock = new ManualClock(T0);
  const calls: string[][] = [];
  const exec: LarkCliExec = async (args) => {
    calls.push(args);
    if (args.includes('--verify')) {
      return { code: 0, stdout: authStatusJson({ ...freshUser, verified: true }), stderr: '', timedOut: false };
    }
    return { code: 0, stdout: authStatusJson(freshUser), stderr: '', timedOut: false };
  };
  const fixture = await setupLifecycleFixture(exec);
  sdkMock.channels.set(
    'cli_lifecycle',
    createRecordingLarkChannel({ botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' } }),
  );
  let bridge: BridgeChannel | undefined;
  const supervisor = fixture.makeSupervisor(clock, {}, (next) => {
    bridge = next;
  });

  await supervisor.startProfile('test');
  await waitFor(() => {
    expect(calls).toHaveLength(2);
  });
  const interval = userAuthRenewalIntervalMs('test');
  expect(clock.pendingAt()).toEqual([T0 + interval]);

  // Linux suspend: wall clock advances past the deadline while timers do not fire.
  clock.nowMs = T0 + interval + HOUR_MS;
  await bridge!.recover();
  await waitFor(() => {
    expect(calls).toHaveLength(4);
  });
  expect(clock.pendingAt()).toEqual([clock.nowMs + interval]);
});

it('logs an unresolved bot owner on a definitive failure without sending messages or crashing', async () => {
  const logs = captureUserAuthLogs();
  const clock = new ManualClock(T0);
  const exec: LarkCliExec = async () => ({
    code: 0,
    stdout: authStatusJson(expiredUser),
    stderr: '',
    timedOut: false,
  });
  const fixture = await setupLifecycleFixture(exec);
  const channel = createRecordingLarkChannel({
    botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' },
  });
  channel.getAppInfo = async () => {
    throw new Error('owner lookup failed');
  };
  sdkMock.channels.set('cli_lifecycle', channel);
  const supervisor = fixture.makeSupervisor(clock);

  await supervisor.startProfile('test');
  await waitFor(async () => {
    const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastAttemptAt).toBe(T0);
  });

  expect(channel.callLog.filter((call) => call.op === 'send')).toEqual([]);
  const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
  expect(state).not.toHaveProperty('lastNotifiedEpisodeKey');
  expect(
    logs.calls.some(
      (call) => call.event === 'owner-unresolved' && call.fields.profile === 'test' && call.fields.outcome === 'reauth',
    ),
  ).toBe(true);
  expect(supervisor.isOnline('test')).toBe(true);
  expect(clock.pendingAt()).toHaveLength(1);
});

it('resets renewal state and verifies immediately after a console authorization, and resets offline state', async () => {
  const clock = new ManualClock(T0);
  const calls: string[][] = [];
  const exec: LarkCliExec = async (args) => {
    calls.push(args);
    if (args.includes('--verify')) {
      return { code: 0, stdout: authStatusJson({ ...freshUser, verified: true }), stderr: '', timedOut: false };
    }
    return { code: 0, stdout: authStatusJson(freshUser), stderr: '', timedOut: false };
  };
  const fixture = await setupLifecycleFixture(exec);
  await writeFile(
    fixture.paths.userAuthRenewalStateFile,
    JSON.stringify({
      schemaVersion: 1,
      lastAttemptAt: T0 - HOUR_MS,
      lastSuccessAt: T0 - HOUR_MS,
      consecutiveTransientFailures: 0,
      lastNotifiedEpisodeKey: 'reauth',
    }),
  );
  const channel = createRecordingLarkChannel({
    botIdentity: { openId: 'ou_bot', name: 'Lifecycle Bot' },
  });
  sdkMock.channels.set('cli_lifecycle', channel);
  const supervisor = fixture.makeSupervisor(clock);

  await supervisor.startProfile('test');
  expect(calls).toHaveLength(0);
  expect(clock.pendingAt()).toEqual([T0 - HOUR_MS + userAuthRenewalIntervalMs('test')]);

  await supervisor.userAuthCompleted('test');
  await waitFor(async () => {
    const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
    expect(state.lastSuccessAt).toBe(T0);
  });

  expect(calls).toEqual([
    ['auth', 'status', '--json'],
    ['auth', 'status', '--json', '--verify'],
  ]);
  const state = JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'));
  expect(state).not.toHaveProperty('lastNotifiedEpisodeKey');
  expect(state.consecutiveTransientFailures).toBe(0);
  expect(clock.pendingAt()).toEqual([T0 + userAuthRenewalIntervalMs('test')]);

  await supervisor.stopProfile('test');
  await writeFile(
    fixture.paths.userAuthRenewalStateFile,
    JSON.stringify({ schemaVersion: 1, lastNotifiedEpisodeKey: 'reauth', consecutiveTransientFailures: 2 }),
  );
  await supervisor.userAuthCompleted('test');
  expect(JSON.parse(await readFile(fixture.paths.userAuthRenewalStateFile, 'utf8'))).toEqual({
    schemaVersion: 1,
    consecutiveTransientFailures: 0,
  });
});
