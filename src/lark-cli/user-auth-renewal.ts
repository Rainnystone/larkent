import { log } from '../core/logger';
import * as atomicWrite from '../platform/atomic-write';
import { readFile } from 'node:fs/promises';
import {
  classifyCliAuthFailure,
  defaultLarkCliExec,
  inspectUserIdentity,
  isRecord,
  parseCliErrorEnvelope,
  parseJson,
  userImEnv,
  type ExecResult,
  type LarkCliExec,
  type UserImContext,
} from './user-im';

export const USER_AUTH_RENEWAL_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const USER_AUTH_RENEWAL_JITTER_MS = 15 * 60 * 1000;
export const USER_AUTH_RENEWAL_MIN_DELAY_MS = 15 * 60 * 1000;
export const USER_AUTH_BACKOFF_MS = [
  15 * 60 * 1000,
  60 * 60 * 1000,
  6 * 60 * 60 * 1000,
] as const;
export const USER_AUTH_STATUS_TIMEOUT_MS = 15_000;
/** Bounded above lark-cli's internal verify bound; lark-cli owns the network check. */
export const USER_AUTH_VERIFY_TIMEOUT_MS = 30_000;
export const USER_AUTH_SHORT_VALIDITY_MULTIPLIER = 3;

export type UserAuthOutcome = 'ok' | 'reauth' | 'no_refresh_token' | 'transient';

export interface RenewalCheckResult {
  outcome: UserAuthOutcome;
  refreshExpiresAt?: number;
}

export interface LocalUserAuthState {
  state: 'usable' | 'reauth' | 'no_refresh_token' | 'not_authorized' | 'transient';
  refreshExpiresAt?: number;
}

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Deterministic, small per-profile jitter so profiles do not align their daily checks. */
export function userAuthRenewalJitterMs(profile: string): number {
  return fnv1a(profile) % USER_AUTH_RENEWAL_JITTER_MS;
}

export function userAuthRenewalIntervalMs(profile: string): number {
  return USER_AUTH_RENEWAL_INTERVAL_MS + userAuthRenewalJitterMs(profile);
}

function withRefreshExpiresAt<T extends object>(
  result: T,
  refreshExpiresAt?: number,
): T & { refreshExpiresAt?: number } {
  return refreshExpiresAt === undefined ? result : { ...result, refreshExpiresAt };
}

function classifyEnvelopeOutcome(r: ExecResult): 'reauth' | 'transient' {
  return classifyCliAuthFailure(parseCliErrorEnvelope(r)) === 'reauth' ? 'reauth' : 'transient';
}

type StatusPayload =
  | { kind: 'user'; user: Record<string, unknown>; root: Record<string, unknown> }
  | { kind: 'envelope'; outcome: 'reauth' | 'transient' };

/** Parse lark-cli's status JSON under the same rules for local reads and verify. */
function readStatusPayload(r: ExecResult): StatusPayload {
  const json = parseJson(r.stdout);
  if (!isRecord(json)) return { kind: 'envelope', outcome: classifyEnvelopeOutcome(r) };
  if (json.ok === false || isRecord(json.error)) {
    return { kind: 'envelope', outcome: classifyEnvelopeOutcome(r) };
  }
  const user =
    isRecord(json.identities) && isRecord(json.identities.user) ? json.identities.user : undefined;
  if (!user) return { kind: 'envelope', outcome: classifyEnvelopeOutcome(r) };
  return { kind: 'user', user, root: json };
}

/**
 * Read local `lark-cli auth status --json` (plain local read, no --verify) and
 * classify it for background renewal. Never throws.
 */
export async function readLocalUserAuth(
  ctx: UserImContext,
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<LocalUserAuthState> {
  let r: ExecResult;
  try {
    r = await exec(['auth', 'status', '--json'], userImEnv(ctx), USER_AUTH_STATUS_TIMEOUT_MS);
  } catch {
    return { state: 'transient' };
  }
  if (r.timedOut) return { state: 'transient' };
  const payload = readStatusPayload(r);
  if (payload.kind === 'envelope') return { state: payload.outcome };
  const facts = inspectUserIdentity(payload.user, payload.root);
  const refreshExpiresAt = facts.refreshExpiresAt;
  if (facts.verifyFailed) return withRefreshExpiresAt({ state: 'transient' }, refreshExpiresAt);
  if (facts.usable) {
    return withRefreshExpiresAt(
      { state: facts.noRefreshToken ? 'no_refresh_token' : 'usable' },
      refreshExpiresAt,
    );
  }
  if (facts.needsReauth) return withRefreshExpiresAt({ state: 'reauth' }, refreshExpiresAt);
  if (facts.notAuthorized) return withRefreshExpiresAt({ state: 'not_authorized' }, refreshExpiresAt);
  return withRefreshExpiresAt({ state: 'transient' }, refreshExpiresAt);
}

export function classifyVerifyResult(r: ExecResult): RenewalCheckResult {
  if (r.timedOut) return { outcome: 'transient' };
  const payload = readStatusPayload(r);
  if (payload.kind === 'envelope') return { outcome: payload.outcome };
  const facts = inspectUserIdentity(payload.user, payload.root);
  const refreshExpiresAt = facts.refreshExpiresAt;
  const explicitlyUnverified = payload.user.verified === false;
  if (facts.usable && !facts.verifyFailed && !explicitlyUnverified) {
    return withRefreshExpiresAt(
      { outcome: facts.noRefreshToken ? 'no_refresh_token' : 'ok' },
      refreshExpiresAt,
    );
  }
  if (facts.verifyFailed || explicitlyUnverified) {
    return withRefreshExpiresAt({ outcome: classifyEnvelopeOutcome(r) }, refreshExpiresAt);
  }
  if (facts.needsReauth || facts.notAuthorized) {
    return withRefreshExpiresAt({ outcome: 'reauth' }, refreshExpiresAt);
  }
  return withRefreshExpiresAt({ outcome: classifyEnvelopeOutcome(r) }, refreshExpiresAt);
}

const verifyInFlight = new Map<string, Promise<RenewalCheckResult>>();

async function runVerifyUserAuth(
  ctx: UserImContext,
  exec: LarkCliExec,
): Promise<RenewalCheckResult> {
  let r: ExecResult;
  try {
    r = await exec(
      ['auth', 'status', '--json', '--verify'],
      userImEnv(ctx),
      USER_AUTH_VERIFY_TIMEOUT_MS,
    );
  } catch {
    return { outcome: 'transient' };
  }
  return classifyVerifyResult(r);
}

/**
 * Run lark-cli's verify check (lark-cli refreshes and rotates the token under
 * its own locks). Single-flight per profile in this process; never throws.
 */
export function verifyUserAuth(
  ctx: UserImContext,
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<RenewalCheckResult> {
  const key = `${ctx.rootDir ?? ''}\u0000${ctx.profile}`;
  const existing = verifyInFlight.get(key);
  if (existing) return existing;
  const tracked = runVerifyUserAuth(ctx, exec).finally(() => {
    if (verifyInFlight.get(key) === tracked) verifyInFlight.delete(key);
  });
  verifyInFlight.set(key, tracked);
  return tracked;
}

export const USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION = 1 as const;

export interface UserAuthRenewalState {
  schemaVersion: 1;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  consecutiveTransientFailures: number;
  lastNotifiedEpisodeKey?: string;
}

export interface UserAuthRenewalDeps {
  profile: string;
  rootDir?: string;
  statePath: string;
  exec?: LarkCliExec;
  now?: () => number;
  setTimeout?: (fn: () => void, delayMs: number) => unknown;
  clearTimeout?: (id: unknown) => void;
}

export type UserAuthRenewalOverrides = Pick<
  UserAuthRenewalDeps,
  'exec' | 'now' | 'setTimeout' | 'clearTimeout'
>;

export interface UserAuthRenewal {
  start(): Promise<void>;
  stop(): void;
  idle(): Promise<void>;
}

type LogOutcome = UserAuthOutcome | 'not_authorized';
type SettledOutcome = Exclude<LogOutcome, 'transient'>;
const SETTLE_LOGS: Record<SettledOutcome, { level: 'info' | 'warn'; event: string }> = {
  ok: { level: 'info', event: 'renewed' },
  reauth: { level: 'warn', event: 'reauth-required' },
  no_refresh_token: { level: 'warn', event: 'no-refresh-token' },
  not_authorized: { level: 'info', event: 'skipped' },
};

function emptyState(): UserAuthRenewalState {
  return { schemaVersion: USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION, consecutiveTransientFailures: 0 };
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function minDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

class BackgroundUserAuthRenewal implements UserAuthRenewal {
  private readonly profile: string;
  private readonly ctx: UserImContext;
  private readonly statePath: string;
  private readonly exec: LarkCliExec;
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, delayMs: number) => unknown;
  private readonly clearTimeoutFn: (id: unknown) => void;

  private state: UserAuthRenewalState = emptyState();
  private writable = true;
  private started = false;
  private stopped = false;
  private inFlight: Promise<void> | undefined;
  private timer: unknown;
  private timerArmed = false;

  constructor(deps: UserAuthRenewalDeps) {
    this.profile = deps.profile;
    this.ctx = deps.rootDir !== undefined
      ? { profile: deps.profile, rootDir: deps.rootDir }
      : { profile: deps.profile };
    this.statePath = deps.statePath;
    this.exec = deps.exec ?? defaultLarkCliExec;
    this.now = deps.now ?? Date.now;
    this.setTimeoutFn = deps.setTimeout ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.clearTimeoutFn = deps.clearTimeout ?? ((id) => clearTimeout(id as NodeJS.Timeout));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    try {
      await this.loadState();
      if (this.stopped) return;
      const now = this.now();
      const interval = userAuthRenewalIntervalMs(this.profile);
      const failures = this.state.consecutiveTransientFailures;
      if (failures > 0 && this.state.lastAttemptAt !== undefined) {
        const retryAt = this.state.lastAttemptAt + this.backoffDelay(failures);
        if (retryAt > now) {
          this.arm(retryAt - now);
          return;
        }
        this.kick();
        return;
      }
      const lastSuccess = this.state.lastSuccessAt;
      if (lastSuccess === undefined || now - lastSuccess >= interval) {
        this.kick();
        return;
      }
      const remaining = Math.max(0, Math.min(interval, lastSuccess + interval - now));
      this.arm(remaining);
    } catch (error) {
      if (!this.stopped) await this.handleUnexpected(error);
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
  }

  async idle(): Promise<void> {
    while (this.inFlight) await this.inFlight;
  }

  private async loadState(): Promise<void> {
    this.state = emptyState();
    this.writable = true;
    let text: string;
    try {
      text = await readFile(this.statePath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    if (typeof parsed.schemaVersion === 'number' && parsed.schemaVersion > USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION) {
      this.writable = false;
      return;
    }
    if (parsed.schemaVersion !== USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION) return;
    const state = emptyState();
    if (isFiniteTimestamp(parsed.lastAttemptAt)) state.lastAttemptAt = parsed.lastAttemptAt;
    if (isFiniteTimestamp(parsed.lastSuccessAt)) state.lastSuccessAt = parsed.lastSuccessAt;
    if (
      typeof parsed.consecutiveTransientFailures === 'number' &&
      Number.isFinite(parsed.consecutiveTransientFailures) &&
      parsed.consecutiveTransientFailures >= 0
    ) {
      state.consecutiveTransientFailures = Math.floor(parsed.consecutiveTransientFailures);
    }
    if (typeof parsed.lastNotifiedEpisodeKey === 'string' && parsed.lastNotifiedEpisodeKey.trim()) {
      state.lastNotifiedEpisodeKey = parsed.lastNotifiedEpisodeKey;
    }
    this.state = state;
  }

  private kick(): void {
    if (this.stopped || this.inFlight) return;
    const task = (async () => {
      try {
        await this.runTick();
      } catch (error) {
        if (!this.stopped) await this.handleUnexpected(error);
      }
    })();
    const tracked = task.finally(() => {
      if (this.inFlight === tracked) this.inFlight = undefined;
    });
    this.inFlight = tracked;
  }

  private async runTick(): Promise<void> {
    const now = this.now();
    const local = await readLocalUserAuth(this.ctx, this.exec);
    if (this.stopped) return;

    if (local.state === 'transient') {
      await this.finishTransient(now, local.refreshExpiresAt);
      return;
    }
    if (local.state === 'not_authorized') {
      await this.settle('not_authorized', now, undefined);
      return;
    }
    if (local.state === 'reauth') {
      await this.settle('reauth', now, local.refreshExpiresAt);
      return;
    }
    if (local.state === 'no_refresh_token') {
      await this.settle('no_refresh_token', now, local.refreshExpiresAt);
      return;
    }

    const result = await verifyUserAuth(this.ctx, this.exec);
    if (this.stopped) return;
    const at = this.now();
    const observedRefresh = minDefined(local.refreshExpiresAt, result.refreshExpiresAt);
    if (result.outcome === 'transient') {
      await this.finishTransient(at, observedRefresh);
      return;
    }
    await this.settle(result.outcome, at, observedRefresh);
  }

  /** Record a non-transient tick, log it, persist state, and arm the next check. */
  private async settle(
    outcome: SettledOutcome,
    at: number,
    refreshExpiresAt: number | undefined,
  ): Promise<void> {
    const interval = userAuthRenewalIntervalMs(this.profile);
    const nextAt = at + this.guardDelay(interval, at, refreshExpiresAt);
    this.state.lastAttemptAt = at;
    this.state.consecutiveTransientFailures = 0;
    if (outcome === 'ok') {
      this.state.lastSuccessAt = at;
      delete this.state.lastNotifiedEpisodeKey;
    }
    this.warnShortValidity(at, refreshExpiresAt, outcome, nextAt);
    const { level, event } = SETTLE_LOGS[outcome];
    this.logEvent(level, event, outcome, nextAt);
    await this.persist(outcome, nextAt);
    this.armUntil(nextAt);
  }

  private async finishTransient(at: number, refreshExpiresAt: number | undefined): Promise<void> {
    const failures = this.state.consecutiveTransientFailures + 1;
    this.state.lastAttemptAt = at;
    this.state.consecutiveTransientFailures = failures;
    const delay = this.guardDelay(this.backoffDelay(failures), at, refreshExpiresAt);
    const nextAt = at + delay;
    this.warnShortValidity(at, refreshExpiresAt, 'transient', nextAt);
    this.logEvent('warn', 'retry-scheduled', 'transient', nextAt);
    await this.persist('transient', nextAt);
    this.armUntil(nextAt);
  }

  private backoffDelay(failures: number): number {
    const index = Math.min(Math.max(failures, 1), USER_AUTH_BACKOFF_MS.length) - 1;
    return USER_AUTH_BACKOFF_MS[index] ?? USER_AUTH_BACKOFF_MS[USER_AUTH_BACKOFF_MS.length - 1]!;
  }

  private guardDelay(baseDelay: number, at: number, refreshExpiresAt: number | undefined): number {
    if (refreshExpiresAt === undefined) return baseDelay;
    const half = Math.floor((refreshExpiresAt - at) / 2);
    return Math.max(USER_AUTH_RENEWAL_MIN_DELAY_MS, Math.min(baseDelay, half));
  }

  private warnShortValidity(
    at: number,
    refreshExpiresAt: number | undefined,
    outcome: LogOutcome,
    nextAttemptAt: number,
  ): void {
    if (refreshExpiresAt === undefined) return;
    const remaining = refreshExpiresAt - at;
    const threshold = USER_AUTH_SHORT_VALIDITY_MULTIPLIER * userAuthRenewalIntervalMs(this.profile);
    if (remaining >= threshold) return;
    log.warn('user-auth', 'short-refresh-validity', {
      profile: this.profile,
      outcome,
      nextAttemptAt: new Date(nextAttemptAt).toISOString(),
      refreshExpiresAt: new Date(refreshExpiresAt).toISOString(),
      remainingValidityMs: remaining,
    });
  }

  private logEvent(
    level: 'info' | 'warn',
    event: string,
    outcome: LogOutcome,
    nextAttemptAt: number,
  ): void {
    const fields = {
      profile: this.profile,
      outcome,
      nextAttemptAt: new Date(nextAttemptAt).toISOString(),
    };
    if (level === 'info') log.info('user-auth', event, fields);
    else log.warn('user-auth', event, fields);
  }

  private async persist(outcome: LogOutcome, nextAttemptAt: number): Promise<void> {
    if (!this.writable) return;
    const document: UserAuthRenewalState = {
      schemaVersion: USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION,
      ...(this.state.lastAttemptAt !== undefined ? { lastAttemptAt: this.state.lastAttemptAt } : {}),
      ...(this.state.lastSuccessAt !== undefined ? { lastSuccessAt: this.state.lastSuccessAt } : {}),
      consecutiveTransientFailures: this.state.consecutiveTransientFailures,
      ...(this.state.lastNotifiedEpisodeKey !== undefined
        ? { lastNotifiedEpisodeKey: this.state.lastNotifiedEpisodeKey }
        : {}),
    };
    try {
      await atomicWrite.writeFileAtomic(this.statePath, `${JSON.stringify(document, null, 2)}\n`, {
        mode: 0o600,
      });
    } catch (error) {
      log.warn('user-auth', 'state-write-failed', {
        profile: this.profile,
        outcome,
        nextAttemptAt: new Date(nextAttemptAt).toISOString(),
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private safeNow(): number {
    try {
      return this.now();
    } catch {
      return Date.now();
    }
  }

  private async handleUnexpected(error: unknown): Promise<void> {
    const at = this.safeNow();
    const failures = this.state.consecutiveTransientFailures + 1;
    this.state.lastAttemptAt = at;
    this.state.consecutiveTransientFailures = failures;
    const nextAt = at + this.backoffDelay(failures);
    const message = error instanceof Error ? error.message : String(error);
    try {
      log.warn('user-auth', 'error', {
        profile: this.profile,
        outcome: 'transient',
        nextAttemptAt: new Date(nextAt).toISOString(),
        err: message,
      });
    } catch {
      /* logging must not escape the tick */
    }
    await this.persist('transient', nextAt);
    try {
      this.armUntil(nextAt);
    } catch {
      /* a broken timer source must not escape the profile lifecycle */
    }
  }

  private armUntil(nextAt: number): void {
    if (this.stopped) return;
    let delay = nextAt - this.now();
    if (!Number.isFinite(delay) || delay < 0) delay = 0;
    this.arm(delay);
  }

  private arm(delayMs: number): void {
    if (this.stopped) return;
    this.clearTimer();
    const handle = this.setTimeoutFn(() => {
      this.timerArmed = false;
      this.timer = undefined;
      if (!this.stopped) this.kick();
    }, Math.max(0, delayMs));
    this.timer = handle;
    this.timerArmed = true;
    const unref = (handle as { unref?: () => void } | undefined)?.unref;
    if (typeof unref === 'function') unref.call(handle);
  }

  private clearTimer(): void {
    if (!this.timerArmed) return;
    this.clearTimeoutFn(this.timer);
    this.timerArmed = false;
    this.timer = undefined;
  }
}

export function createUserAuthRenewal(deps: UserAuthRenewalDeps): UserAuthRenewal {
  return new BackgroundUserAuthRenewal(deps);
}
