import { log } from '../core/logger';
import * as atomicWrite from '../platform/atomic-write';
import { readFile } from 'node:fs/promises';
import { resolve as resolvePath } from 'node:path';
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
export type DefinitiveUserAuthOutcome = 'reauth' | 'no_refresh_token';

export interface UserAuthOwnerNotice {
  profile: string;
  outcome: DefinitiveUserAuthOutcome;
  message: string;
}

/** Delivers one owner direct message; false means no owner was resolved. */
export type UserAuthOwnerNotifier = (
  notice: UserAuthOwnerNotice,
) => Promise<boolean | void> | boolean | void;

/** Actionable owner-facing text for a definitive failure; never includes token material. */
export function formatUserAuthOwnerMessage(
  profile: string,
  outcome: DefinitiveUserAuthOutcome,
): string {
  if (outcome === 'no_refresh_token') {
    return (
      `飞书用户身份授权缺少 refresh_token（profile：${profile}），当前授权到期后无法自动续期。` +
      '请在飞书开发者后台开启「Refresh user_access_token」并发布应用版本，然后在 larkent 控制台重新授权。'
    );
  }
  return `飞书用户身份授权已失效（profile：${profile}），需要重新授权后才能恢复自动续期。请在 larkent 控制台「我的群」中重新授权。`;
}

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
  /** Absolute wall-clock time of the next scheduled check, including expiry guards. */
  nextAttemptAt?: number;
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
  /** Existing owner DM path; returning false means the bot owner could not be resolved. */
  notifyOwner?: UserAuthOwnerNotifier;
}

export type UserAuthRenewalOverrides = Pick<
  UserAuthRenewalDeps,
  'exec' | 'now' | 'setTimeout' | 'clearTimeout' | 'notifyOwner'
>;

export interface UserAuthRenewal {
  start(): Promise<void>;
  stop(): void;
  idle(): Promise<void>;
  /** Wait for state writes already queued during connection teardown. */
  flush(): Promise<void>;
  /** Link recovered or host woke: re-evaluate the wall-clock next-check deadline. */
  resume(): void;
  /** Console authorization succeeded: reset failure state and schedule a check now. */
  reauthorized(): Promise<void>;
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

function isNewerStateSchema(parsed: Record<string, unknown>): boolean {
  return (
    typeof parsed.schemaVersion === 'number' && parsed.schemaVersion > USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION
  );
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
  private readonly notifyOwner: UserAuthOwnerNotifier | undefined;

  private state: UserAuthRenewalState = emptyState();
  private writable = true;
  private started = false;
  private stopped = false;
  private retired = false;
  private nextAttemptAt: number | undefined;
  private readonly registrationKey: string;
  private authorizationEpoch = 0;
  private pendingKick = false;
  private inFlight: Promise<void> | undefined;
  private timer: unknown;
  private timerArmed = false;
  private writeQueue: Promise<void> = Promise.resolve();
  /** Definitive-outcome notification + commit owned by the current tick. */
  private pendingCommit: Promise<void> | undefined;

  constructor(deps: UserAuthRenewalDeps) {
    this.profile = deps.profile;
    this.ctx = deps.rootDir !== undefined
      ? { profile: deps.profile, rootDir: deps.rootDir }
      : { profile: deps.profile };
    this.statePath = deps.statePath;
    this.registrationKey = `${resolvePath(deps.statePath)}\u0000${deps.profile}`;
    this.exec = deps.exec ?? defaultLarkCliExec;
    this.now = deps.now ?? Date.now;
    this.setTimeoutFn = deps.setTimeout ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.clearTimeoutFn = deps.clearTimeout ?? ((id) => clearTimeout(id as NodeJS.Timeout));
    this.notifyOwner = deps.notifyOwner;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.retired = false;
    for (;;) {
      const previous = activeRenewals.get(this.registrationKey);
      if (!previous || previous === this) break;
      await previous.retireForHandover();
      if (this.stopped) return;
    }
    activeRenewals.set(this.registrationKey, this);
    try {
      await this.loadState();
      if (this.stopped || this.retired) return;
      const now = this.now();
      const scheduled = this.state.nextAttemptAt;
      if (scheduled !== undefined) {
        if (scheduled <= now) {
          this.kick();
          return;
        }
        this.armUntil(scheduled);
        return;
      }
      const interval = userAuthRenewalIntervalMs(this.profile);
      const failures = this.state.consecutiveTransientFailures;
      if (failures > 0 && this.state.lastAttemptAt !== undefined) {
        const retryAt = this.state.lastAttemptAt + this.backoffDelay(failures);
        if (retryAt > now) {
          this.armUntil(retryAt);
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
      this.armUntil(lastSuccess + interval);
    } catch (error) {
      if (!this.stopped && !this.retired) await this.handleUnexpected(error);
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.nextAttemptAt = undefined;
    const key = this.registrationKey;
    if (activeRenewals.get(key) === this) {
      void this.idle()
        .finally(() => {
          if (activeRenewals.get(key) === this) activeRenewals.delete(key);
        })
        .catch(() => {});
    }
  }

  async idle(): Promise<void> {
    while (this.inFlight) await this.inFlight;
    await this.writeQueue;
  }

  async flush(): Promise<void> {
    // A definitive notice may finish after stop(); wait for its state commit
    // so an already-delivered owner DM is never repeated after restart.
    while (this.pendingCommit) await this.pendingCommit;
    await this.writeQueue;
  }

  private async retireForHandover(): Promise<void> {
    this.retired = true;
    this.pendingKick = false;
    this.clearTimer();
    await this.idle();
    if (activeRenewals.get(this.registrationKey) === this) {
      activeRenewals.delete(this.registrationKey);
    }
  }

  /**
   * A console authorization just succeeded. Clear the failure episode and
   * cadence state, drop any stale in-flight tick result, and schedule an
   * immediate check so recovery does not wait for the next interval.
   */
  async reauthorized(): Promise<void> {
    const active = activeRenewals.get(this.registrationKey);
    if (active && active !== this) {
      await active.reauthorized();
      return;
    }
    this.authorizationEpoch += 1;
    this.clearTimer();
    this.nextAttemptAt = undefined;
    this.pendingKick = false;
    this.state = emptyState();
    if (this.writable) {
      const now = this.safeNow();
      await this.persist('ok', now + userAuthRenewalIntervalMs(this.profile));
    }
    if (this.stopped || this.retired || !this.started) return;
    if (this.inFlight) {
      this.pendingKick = true;
      return;
    }
    this.kick();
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
    if (isNewerStateSchema(parsed)) {
      this.writable = false;
      return;
    }
    if (parsed.schemaVersion !== USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION) return;
    const state = emptyState();
    if (isFiniteTimestamp(parsed.lastAttemptAt)) state.lastAttemptAt = parsed.lastAttemptAt;
    if (isFiniteTimestamp(parsed.lastSuccessAt)) state.lastSuccessAt = parsed.lastSuccessAt;
    if (isFiniteTimestamp(parsed.nextAttemptAt)) state.nextAttemptAt = parsed.nextAttemptAt;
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
    if (this.stopped || this.retired || this.inFlight) return;
    const epoch = this.authorizationEpoch;
    const task = (async () => {
      try {
        await this.runTick(epoch);
      } catch (error) {
        if (!this.stopped && epoch === this.authorizationEpoch) await this.handleUnexpected(error);
      }
    })();
    const tracked = task.finally(() => {
      if (this.inFlight === tracked) this.inFlight = undefined;
      if (this.pendingKick && !this.stopped && !this.retired) {
        this.pendingKick = false;
        this.kick();
      }
    });
    this.inFlight = tracked;
  }

  private cancelled(epoch: number): boolean {
    return this.stopped || epoch !== this.authorizationEpoch;
  }

  private async runTick(epoch: number): Promise<void> {
    const now = this.now();
    const local = await readLocalUserAuth(this.ctx, this.exec);
    if (this.cancelled(epoch)) return;

    if (local.state === 'transient') {
      await this.finishTransient(now, local.refreshExpiresAt, epoch);
      return;
    }
    if (local.state === 'not_authorized') {
      await this.settle('not_authorized', now, undefined, epoch);
      return;
    }
    if (local.state === 'reauth') {
      await this.settle('reauth', now, local.refreshExpiresAt, epoch);
      return;
    }
    if (local.state === 'no_refresh_token') {
      await this.settle('no_refresh_token', now, local.refreshExpiresAt, epoch);
      return;
    }

    const result = await verifyUserAuth(this.ctx, this.exec);
    if (this.cancelled(epoch)) return;
    const at = this.now();
    const observedRefresh = minDefined(local.refreshExpiresAt, result.refreshExpiresAt);
    if (result.outcome === 'transient') {
      await this.finishTransient(at, observedRefresh, epoch);
      return;
    }
    await this.settle(result.outcome, at, observedRefresh, epoch);
  }

  /** Record a non-transient tick, log it, persist state, and arm the next check. */
  private async settle(
    outcome: SettledOutcome,
    at: number,
    refreshExpiresAt: number | undefined,
    epoch: number,
  ): Promise<void> {
    const interval = userAuthRenewalIntervalMs(this.profile);
    const nextAt = at + this.guardDelay(interval, at, refreshExpiresAt);
    this.state.lastAttemptAt = at;
    this.state.consecutiveTransientFailures = 0;
    this.state.nextAttemptAt = nextAt;
    if (outcome === 'ok') {
      this.state.lastSuccessAt = at;
      delete this.state.lastNotifiedEpisodeKey;
    }
    this.warnShortValidity(at, refreshExpiresAt, outcome, nextAt);
    const { level, event } = SETTLE_LOGS[outcome];
    this.logEvent(level, event, outcome, nextAt);
    if (outcome === 'reauth' || outcome === 'no_refresh_token') {
      const commit = this.commitDefinitiveOutcome(outcome, nextAt, epoch);
      this.pendingCommit = commit;
      try {
        await commit;
      } finally {
        if (this.pendingCommit === commit) this.pendingCommit = undefined;
      }
      if (this.cancelled(epoch)) return;
      this.armUntil(nextAt);
      return;
    }
    await this.persist(outcome, nextAt);
    if (this.cancelled(epoch)) return;
    this.armUntil(nextAt);
  }

  /**
   * Notify first, then persist the delivered episode and schedule. A stop while
   * the notice is in flight still commits it so a restart does not repeat the
   * direct message; a console re-authorization (new epoch) discards the stale
   * tick instead of overwriting its reset state.
   */
  private async commitDefinitiveOutcome(
    outcome: DefinitiveUserAuthOutcome,
    nextAt: number,
    epoch: number,
  ): Promise<void> {
    await this.notifyDefinitiveFailure(outcome, nextAt, epoch);
    if (epoch !== this.authorizationEpoch) return;
    await this.persist(outcome, nextAt);
  }

  /**
   * Definitive failures notify the bot owner once per episode. The episode key
   * is persisted only after delivery; an unresolved owner or send failure logs
   * and leaves the console entry as the fallback without crashing the tick.
   */
  private async notifyDefinitiveFailure(
    outcome: DefinitiveUserAuthOutcome,
    nextAttemptAt: number,
    epoch: number,
  ): Promise<void> {
    if (!this.notifyOwner) return;
    const episodeKey = outcome;
    if (this.state.lastNotifiedEpisodeKey === episodeKey) return;
    const message = formatUserAuthOwnerMessage(this.profile, outcome);
    const fields = {
      profile: this.profile,
      outcome,
      nextAttemptAt: new Date(nextAttemptAt).toISOString(),
    };
    let delivered: boolean | void;
    try {
      delivered = await this.notifyOwner({ profile: this.profile, outcome, message });
    } catch (error) {
      if (epoch !== this.authorizationEpoch) return;
      log.warn('user-auth', 'notify-failed', {
        ...fields,
        err: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (epoch !== this.authorizationEpoch) return;
    if (delivered === false) {
      log.warn('user-auth', 'owner-unresolved', fields);
      return;
    }
    this.state.lastNotifiedEpisodeKey = episodeKey;
  }

  private async finishTransient(
    at: number,
    refreshExpiresAt: number | undefined,
    epoch: number,
  ): Promise<void> {
    const failures = this.state.consecutiveTransientFailures + 1;
    this.state.lastAttemptAt = at;
    this.state.consecutiveTransientFailures = failures;
    const delay = this.guardDelay(this.backoffDelay(failures), at, refreshExpiresAt);
    const nextAt = at + delay;
    this.state.nextAttemptAt = nextAt;
    this.warnShortValidity(at, refreshExpiresAt, 'transient', nextAt);
    this.logEvent('warn', 'retry-scheduled', 'transient', nextAt);
    await this.persist('transient', nextAt);
    if (this.cancelled(epoch)) return;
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

  /**
   * Persist one state snapshot, serialized with earlier writes so a stale tick
   * cannot overwrite a re-authorization reset that was queued after it.
   */
  private persist(outcome: LogOutcome, nextAttemptAt: number): Promise<void> {
    if (!this.writable) return Promise.resolve();
    const document: UserAuthRenewalState = {
      schemaVersion: USER_AUTH_RENEWAL_STATE_SCHEMA_VERSION,
      ...(this.state.lastAttemptAt !== undefined ? { lastAttemptAt: this.state.lastAttemptAt } : {}),
      ...(this.state.lastSuccessAt !== undefined ? { lastSuccessAt: this.state.lastSuccessAt } : {}),
      ...(this.state.nextAttemptAt !== undefined ? { nextAttemptAt: this.state.nextAttemptAt } : {}),
      consecutiveTransientFailures: this.state.consecutiveTransientFailures,
      ...(this.state.lastNotifiedEpisodeKey !== undefined
        ? { lastNotifiedEpisodeKey: this.state.lastNotifiedEpisodeKey }
        : {}),
    };
    const run = this.writeQueue.then(() => this.writeStateDocument(document, outcome, nextAttemptAt));
    this.writeQueue = run;
    return run;
  }

  private async writeStateDocument(
    document: UserAuthRenewalState,
    outcome: LogOutcome,
    nextAttemptAt: number,
  ): Promise<void> {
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
    this.state.nextAttemptAt = nextAt;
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

  resume(): void {
    if (!this.started || this.stopped || this.retired) return;
    const scheduled = this.nextAttemptAt;
    if (scheduled === undefined) return;
    const now = this.now();
    if (scheduled <= now) {
      this.clearTimer();
      this.kick();
      return;
    }
    this.armUntil(scheduled);
  }

  private armUntil(nextAt: number): void {
    if (this.stopped || this.retired) return;
    this.nextAttemptAt = nextAt;
    let delay = nextAt - this.now();
    if (!Number.isFinite(delay) || delay < 0) delay = 0;
    this.arm(delay);
  }

  private arm(delayMs: number): void {
    if (this.stopped || this.retired) return;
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

/** In-process owner per profile state file, so reconnects hand over serially. */
const activeRenewals = new Map<string, BackgroundUserAuthRenewal>();

/**
 * Reset the persisted renewal record for a profile whose renewal component is
 * not running (console authorization for an offline profile). A newer schema
 * version is left untouched, matching the component's own write guard.
 */
export async function resetUserAuthRenewalState(statePath: string, profile: string): Promise<void> {
  let existing: unknown;
  try {
    existing = JSON.parse(await readFile(statePath, 'utf8'));
  } catch {
    existing = undefined;
  }
  if (isRecord(existing) && isNewerStateSchema(existing)) return;
  try {
    await atomicWrite.writeFileAtomic(statePath, `${JSON.stringify(emptyState(), null, 2)}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    log.warn('user-auth', 'state-write-failed', {
      profile,
      outcome: 'ok',
      nextAttemptAt: new Date().toISOString(),
      err: error instanceof Error ? error.message : String(error),
    });
  }
}

export function createUserAuthRenewal(deps: UserAuthRenewalDeps): UserAuthRenewal {
  return new BackgroundUserAuthRenewal(deps);
}
