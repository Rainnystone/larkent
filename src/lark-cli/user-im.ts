import { resolveAppPaths } from '../config/app-paths';
import { buildLarkChannelEnv } from '../agent/lark-channel-env';
import { mergeProcessEnv, spawnProcess } from '../platform/spawn';
import { log } from '../core/logger';

/**
 * User-identity IM helpers that drive the bridge's managed `lark-cli` under a
 * profile's config dir. This is the one path to act as the *owner* (list the
 * user's groups, add the bot to a group the user is in) — the bot/app token
 * can't do either (bots can't self-join, and the app token only sees the bot's
 * own chats). Auth is lark-cli's OAuth device flow, scoped per profile via
 * `LARKSUITE_CLI_CONFIG_DIR`.
 */
export interface UserImContext {
  profile: string;
  /** LARK_CHANNEL_HOME root; undefined = default. */
  rootDir?: string;
}

export interface UserAuthStatus {
  /** User identity is usable: lark-cli reports it ready, valid, or needs_refresh (refreshed lazily on use). */
  loggedIn: boolean;
  userName?: string;
  openId?: string;
  /** Granted scope names (space-split from lark-cli). */
  scopes: string[];
  /** True when a previously stored authorization is expired, revoked or rejected and must be re-authorized. */
  needsReauth?: boolean;
}

export interface DeviceLogin {
  /** URL the user opens to authorize (prefer the *_complete variant). */
  verificationUrl: string;
  /** Short code shown to the user (device flow user_code), if provided. */
  userCode?: string;
  /** Opaque code passed back to complete the flow. */
  deviceCode: string;
  expiresIn?: number;
}

export interface LoginWarning {
  message: string;
  cause: string;
  settingsUrl?: string;
}

export interface CompleteDeviceLoginResult {
  ok: boolean;
  message?: string;
  refreshTokenIssued?: boolean;
  warning?: LoginWarning;
}

export interface UserChat {
  id: string;
  name: string;
}

export type UserImFailureReason = 'reauth' | 'scope';

/** Ordinary user-identity failure with an optional authorization reason. */
export class UserImError extends Error {
  constructor(
    message: string,
    readonly reason?: UserImFailureReason,
  ) {
    super(message);
    this.name = 'UserImError';
  }
}

export interface AddBotResult {
  ok: boolean;
  /** True when the group requires owner/admin approval and it's now pending. */
  pending: boolean;
  /** True when the user must authorize before pulling (missing scope or unusable authorization). */
  needAuth?: boolean;
  /** Structured reason for needAuth: a missing add-member scope or a definitive auth failure. */
  reason?: UserImFailureReason;
  message?: string;
}

/**
 * Minimal scopes, verified grantable via `lark-cli auth check`. We request
 * ONLY these (never `--domain im`, which drags in `im:message.send_as_user`
 * and other un-grantable message scopes that fail the whole authorization).
 * Note `im:chat` / `im:chat:readonly` are NOT grantable here — the granular
 * `im:chat:read` / `im:chat.members:write_only` are the operative ones.
 */
export const LIST_CHAT_SCOPES = ['im:chat:read'];
export const ADD_BOT_SCOPES = ['im:chat.members:write_only'];
export const ADD_BOT_SCOPE_MESSAGE = '拉bot进群需要额外授权（添加群成员）';

/**
 * Scopes to request for re-authorization: the flow's minimal scopes plus every
 * scope currently granted for this profile, deduplicated. When granted scopes
 * are unavailable this is just today's minimal flow scope set.
 */
export function mergeDeviceLoginScopes(needed: readonly string[], granted?: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...needed, ...(granted ?? [])]) {
    const scope = raw.trim();
    if (!scope || seen.has(scope)) continue;
    seen.add(scope);
    result.push(scope);
  }
  return result;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** Runs `lark-cli` and captures stdout/stderr separately. Injectable for tests. */
export type LarkCliExec = (
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<ExecResult>;

export const defaultLarkCliExec: LarkCliExec = (args, env, timeoutMs) =>
  new Promise<ExecResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawnProcess('lark-cli', args, {
      env: mergeProcessEnv(process.env, env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
    child.stderr?.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || String(err), timedOut });
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });

export function userImEnv(ctx: UserImContext): NodeJS.ProcessEnv {
  const appPaths = resolveAppPaths({ rootDir: ctx.rootDir, profile: ctx.profile });
  return buildLarkChannelEnv({
    profile: appPaths.profile,
    rootDir: appPaths.rootDir,
    configPath: appPaths.configFile,
    larkCliConfigDir: appPaths.larkCliConfigDir,
    larkCliSourceConfigFile: appPaths.larkCliSourceConfigFile,
  });
}

/** First JSON value found in `text` (lark-cli prints JSON on stdout). */
export function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall back to the first {...} / [...] block if extra lines slipped in.
    const start = trimmed.search(/[[{]/);
    if (start >= 0) {
      try {
        return JSON.parse(trimmed.slice(start));
      } catch {
        /* give up */
      }
    }
    return undefined;
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** Recursively find a string value under one of `keys` (checked in order). */
function pickString(obj: unknown, keys: string[], depth = 0): string | undefined {
  if (depth > 4 || !isRecord(obj)) return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  for (const v of Object.values(obj)) {
    const nested = pickString(v, keys, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

/** Recursively find the first string field whose key matches `re`. */
function findString(obj: unknown, re: RegExp, depth = 0): string | undefined {
  if (depth > 4 || !isRecord(obj)) return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string' && re.test(k) && v.trim()) return v;
  }
  for (const v of Object.values(obj)) {
    const nested = findString(v, re, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

const USABLE_IDENTITY_STATUSES = new Set(['ready', 'valid', 'needs_refresh']);

function isUsableIdentityStatus(value: unknown): boolean {
  return typeof value === 'string' && USABLE_IDENTITY_STATUSES.has(value);
}

/**
 * lark-cli reports `needs_refresh` while the access token is inside its
 * refresh window or already expired but the refresh token is still alive;
 * lark-cli refreshes lazily on the next `--as user` call, so the authorization
 * is usable. Only `available: true` with a usable status counts.
 */
function isUsableUserAuthorization(user: Record<string, unknown>): boolean {
  return (
    user.available === true &&
    (isUsableIdentityStatus(user.status) || isUsableIdentityStatus(user.tokenStatus))
  );
}

const STORED_AUTH_HINT_KEYS = [
  'openId',
  'userName',
  'tokenStatus',
  'scope',
  'expiresAt',
  'refreshExpiresAt',
  'grantedAt',
] as const;

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export interface UserIdentityClassification {
  usable: boolean;
  needsReauth: boolean;
  notAuthorized: boolean;
  /** Usable authorization that carries no refresh token (cannot renew). */
  noRefreshToken: boolean;
  verifyFailed: boolean;
  refreshExpiresAt?: number;
}

/**
 * Shared classification of lark-cli's `identities.user` object. Used by the
 * console status adapter and background renewal so both agree on usable,
 * definitive re-authorization and no-refresh-token states.
 */
export function inspectUserIdentity(
  user: Record<string, unknown>,
  root?: Record<string, unknown>,
): UserIdentityClassification {
  const status = typeof user.status === 'string' ? user.status : undefined;
  const usable = isUsableUserAuthorization(user);
  const verifyFailed = status === 'verify_failed';
  const hasStoredHints = STORED_AUTH_HINT_KEYS.some((key) => {
    const value = user[key];
    return typeof value === 'string' && value.trim().length > 0;
  });
  // A stored authorization that is missing with remembered metadata, or that
  // lark-cli reports as `expired`, cannot recover without re-authorization.
  // `error`, `not_configured` and `verify_failed` are not definitive.
  const needsReauth = !usable && (status === 'expired' || (status === 'missing' && hasStoredHints));
  const knownUnauthorized =
    status === 'missing' || status === 'not_authorized' || Object.keys(user).length === 0;
  const notAuthorized = !usable && !needsReauth && !verifyFailed && knownUnauthorized && !hasStoredHints;
  const refreshExpiresAt =
    parseTimestampMs(user.refreshExpiresAt) ?? parseTimestampMs(root?.refreshExpiresAt);
  const issuedFalse = user.refresh_token_issued === false || root?.refresh_token_issued === false;
  const issuedTrue = user.refresh_token_issued === true || root?.refresh_token_issued === true;
  const noRefreshToken = usable && (issuedFalse || (!issuedTrue && refreshExpiresAt === undefined));
  return {
    usable,
    needsReauth,
    notAuthorized,
    noRefreshToken,
    verifyFailed,
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
  };
}

/**
 * Whether an unusable user identity is a definitive re-authorization state
 * rather than a first-time profile or an ordinary failure. A lark-cli
 * `missing` identity that still carries remembered user or stored-token
 * metadata counts, and so does an explicit `expired` status; `error`,
 * `not_configured` and `verify_failed` do not.
 */
function requiresReauth(user: Record<string, unknown>): boolean {
  return inspectUserIdentity(user).needsReauth;
}

export async function getUserAuthStatus(
  ctx: UserImContext,
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<UserAuthStatus> {
  const r = await exec(['auth', 'status', '--json'], userImEnv(ctx), 15_000);
  const json = r.timedOut || r.code !== 0 ? undefined : parseJson(r.stdout);
  if (json === undefined) {
    throw new Error(cliError(r, '读取授权状态失败'));
  }
  const user = isRecord(json) && isRecord(json.identities) ? json.identities.user : undefined;
  if (!isRecord(user)) {
    throw new Error('读取授权状态失败：lark-cli 返回了无法识别的授权状态');
  }
  const loggedIn = isUsableUserAuthorization(user);
  const scopes = typeof user.scope === 'string' ? user.scope.split(/\s+/).filter(Boolean) : [];
  const needsReauth = !loggedIn && requiresReauth(user);
  return {
    loggedIn,
    userName: typeof user.userName === 'string' ? user.userName : undefined,
    openId: typeof user.openId === 'string' ? user.openId : undefined,
    scopes,
    ...(needsReauth ? { needsReauth: true } : {}),
  };
}

export function hasScope(status: UserAuthStatus, anyOf: string[]): boolean {
  return anyOf.some((s) => status.scopes.includes(s));
}

/**
 * Start the OAuth device flow. Returns immediately with a verification URL +
 * device code; the caller shows the URL/QR, the user authorizes in a browser,
 * then {@link completeDeviceLogin} finishes it.
 */
export async function startDeviceLogin(
  ctx: UserImContext,
  scopes: string[] = LIST_CHAT_SCOPES,
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<DeviceLogin> {
  // Request exactly the scopes we need (not `--domain im`) so authorization
  // isn't rejected for unrelated un-grantable scopes like im:message.send_as_user.
  const r = await exec(
    ['auth', 'login', '--no-wait', '--json', '--scope', scopes.join(' ')],
    userImEnv(ctx),
    30_000,
  );
  const json = parseJson(r.stdout);
  // Prefer the known device-flow field names (both snake_case and camelCase),
  // then fall back to a fuzzy match so a minor lark-cli rename won't break it.
  const verificationUrl =
    pickString(json, [
      'verification_uri_complete',
      'verificationUriComplete',
      'verification_url',
      'verificationUrl',
      'verification_uri',
      'verificationUri',
      'url',
      'uri',
    ]) ??
    findString(json, /verification.*(uri|url)|url|uri/i) ??
    '';
  const deviceCode = pickString(json, ['device_code', 'deviceCode']) ?? findString(json, /device.?code/i) ?? '';
  const userCode = pickString(json, ['user_code', 'userCode']) ?? findString(json, /user.?code/i);
  if (!verificationUrl || !deviceCode) {
    throw new Error(
      `无法开始授权：${r.stderr.trim() || r.stdout.trim() || 'lark-cli auth login 未返回验证链接'}`,
    );
  }
  const expiresIn =
    isRecord(json) && typeof json.expiresIn === 'number'
      ? json.expiresIn
      : isRecord(json) && typeof json.expires_in === 'number'
        ? json.expires_in
        : undefined;
  return { verificationUrl, deviceCode, ...(userCode ? { userCode } : {}), ...(expiresIn ? { expiresIn } : {}) };
}

const DEFAULT_NO_REFRESH_MESSAGE = '本次登录没有拿到 refresh_token，用户身份无法自动续期。';
const DEFAULT_NO_REFRESH_CAUSE = '应用未开启「Refresh user_access_token」，或开启后还没有发布版本。';

/** Extract the structured no-refresh-token warning from lark-cli login JSON. */
function parseLoginRefreshInfo(json: unknown): { refreshTokenIssued?: boolean; warning?: LoginWarning } {
  if (!isRecord(json)) return {};
  if (json.refresh_token_issued === true) return {};
  const detail = isRecord(json.no_refresh_token) ? json.no_refresh_token : undefined;
  if (json.refresh_token_issued !== false && !detail) return {};
  const settingsUrl =
    pickString(detail, ['settings_url', 'settingsUrl', 'settings_link', 'settingsLink']) ??
    findString(detail, /settings.*(url|link)/i);
  return {
    refreshTokenIssued: false,
    warning: {
      message: pickString(detail, ['message']) ?? DEFAULT_NO_REFRESH_MESSAGE,
      cause: pickString(detail, ['cause']) ?? DEFAULT_NO_REFRESH_CAUSE,
      ...(settingsUrl ? { settingsUrl } : {}),
    },
  };
}

/** Complete the device flow after the user authorized in the browser. */
export async function completeDeviceLogin(
  ctx: UserImContext,
  deviceCode: string,
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<CompleteDeviceLoginResult> {
  const r = await exec(
    ['auth', 'login', '--device-code', deviceCode, '--json'],
    userImEnv(ctx),
    30_000,
  );
  if (r.code === 0) {
    return { ok: true, ...parseLoginRefreshInfo(parseJson(r.stdout)) };
  }
  const json = parseJson(r.stdout);
  const message =
    findString(json, /message|error|reason/i) ??
    r.stderr.trim() ??
    '授权尚未完成，请先在浏览器里确认授权后重试';
  return { ok: false, message };
}

export interface UserChatsPage {
  chats: UserChat[];
  /** Present when there are more results; pass back as `pageToken`. */
  nextPageToken?: string;
}

const DEFAULT_PAGE_SIZE = 8;

export interface CliErrorEnvelope {
  type?: string;
  subtype?: string;
  message?: string;
  missingScopes: string[];
  retryable: boolean;
}

/** Parse lark-cli's typed error envelope from stderr (or stdout as a fallback). */
export function parseCliErrorEnvelope(r: ExecResult): CliErrorEnvelope | undefined {
  for (const text of [r.stderr, r.stdout]) {
    const json = parseJson(text);
    if (!isRecord(json)) continue;
    const error = isRecord(json.error) ? json.error : undefined;
    if (!error && json.ok !== false) continue;
    const source = error ?? json;
    const type = typeof source.type === 'string' ? source.type : undefined;
    const subtype = typeof source.subtype === 'string' ? source.subtype : undefined;
    const message = typeof source.message === 'string' ? source.message : undefined;
    const missingScopes = Array.isArray(source.missing_scopes)
      ? source.missing_scopes.filter((s): s is string => typeof s === 'string')
      : [];
    if (!type && !subtype && !message) continue;
    return { type, subtype, message, missingScopes, retryable: source.retryable === true };
  }
  return undefined;
}

/**
 * lark-cli authentication subtypes that mean the stored authorization itself
 * is missing, expired, revoked or rejected. Everything else in the category
 * (transient refresh/DPoP failures, local DPoP prerequisites and unknown
 * future subtypes) stays an ordinary error.
 */
const DEFINITIVE_AUTH_SUBTYPES = new Set([
  'token_missing',
  'token_invalid',
  'token_expired',
  'expired',
  'refresh_token_invalid',
  'refresh_token_expired',
  'refresh_token_revoked',
  'refresh_token_reused',
  'dpop_key_missing',
  'dpop_token_rejected',
  'dpop_binding_mismatch',
]);

/**
 * Classify a lark-cli error envelope for a user-identity action. Only
 * definitive authentication/authorization failures get a reason; network,
 * timeout, CLI, policy, retryable and unknown failures stay ordinary.
 */
export function classifyCliAuthFailure(env: CliErrorEnvelope | undefined): UserImFailureReason | undefined {
  if (!env || env.retryable) return undefined;
  if (env.type === 'authentication') {
    return env.subtype && DEFINITIVE_AUTH_SUBTYPES.has(env.subtype) ? 'reauth' : undefined;
  }
  if (env.type === 'authorization') {
    if (env.subtype === 'user_unauthorized') return 'reauth';
    if (env.subtype === 'missing_scope' || env.subtype === 'token_scope_insufficient') return 'scope';
  }
  return undefined;
}

function toChats(items: unknown[]): UserChat[] {
  const chats: UserChat[] = [];
  for (const it of items) {
    if (!isRecord(it)) continue;
    const id = typeof it.chat_id === 'string' ? it.chat_id : typeof it.id === 'string' ? it.id : '';
    if (!id) continue;
    const name = typeof it.name === 'string' && it.name.trim() ? it.name : '(无名群)';
    chats.push({ id, name });
  }
  return chats;
}

/** Parse a `+chat-list` / `+chat-search` page: `{ data: { chats, has_more, page_token } }`. */
function parseChatsPage(r: ExecResult, prefix: string): UserChatsPage {
  if (r.code !== 0) {
    throw new UserImError(cliError(r, prefix), classifyCliAuthFailure(parseCliErrorEnvelope(r)));
  }
  const json = parseJson(r.stdout);
  const data: Record<string, unknown> =
    isRecord(json) && isRecord(json.data) ? json.data : isRecord(json) ? json : {};
  const hasMore = data.has_more === true;
  const pageToken = typeof data.page_token === 'string' ? data.page_token : undefined;
  return {
    chats: toChats(extractArray(json)),
    ...(hasMore && pageToken ? { nextPageToken: pageToken } : {}),
  };
}

/** One page of the user's groups (defaults to {@link DEFAULT_PAGE_SIZE}). */
export async function listUserChats(
  ctx: UserImContext,
  opts: { pageSize?: number; pageToken?: string } = {},
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<UserChatsPage> {
  // active_time (descending) → most recently active groups first, which is far
  // more useful in a picker than the default create_time (oldest first).
  const args = [
    'im',
    '+chat-list',
    '--as',
    'user',
    '--json',
    '--sort',
    'active_time',
    '--page-size',
    String(opts.pageSize ?? DEFAULT_PAGE_SIZE),
  ];
  if (opts.pageToken) args.push('--page-token', opts.pageToken);
  return parseChatsPage(await exec(args, userImEnv(ctx), 30_000), '列出群失败');
}

/** Search the user's visible groups by name (one page). */
export async function searchUserChats(
  ctx: UserImContext,
  opts: { query: string; pageSize?: number; pageToken?: string },
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<UserChatsPage> {
  const args = [
    'im',
    '+chat-search',
    '--as',
    'user',
    '--json',
    '--query',
    opts.query,
    '--page-size',
    String(opts.pageSize ?? DEFAULT_PAGE_SIZE),
  ];
  if (opts.pageToken) args.push('--page-token', opts.pageToken);
  return parseChatsPage(await exec(args, userImEnv(ctx), 30_000), '搜索群失败');
}

export async function addBotToChat(
  ctx: UserImContext,
  chatId: string,
  botAppId: string,
  exec: LarkCliExec = defaultLarkCliExec,
): Promise<AddBotResult> {
  const r = await exec(
    [
      'im',
      'chat.members',
      'create',
      '--chat-id',
      chatId,
      '--member-id-type',
      'app_id',
      '--data',
      JSON.stringify({ id_list: [botAppId] }),
      '--as',
      'user',
      '--json',
    ],
    userImEnv(ctx),
    30_000,
  );
  const json = parseJson(r.stdout);
  const data = isRecord(json) && isRecord(json.data) ? json.data : isRecord(json) ? json : {};
  const invalid = extractArray(isRecord(data) ? data.invalid_id_list : undefined);
  const notExisted = extractArray(isRecord(data) ? data.not_existed_id_list : undefined);
  const pendingList = extractArray(isRecord(data) ? data.pending_approval_id_list : undefined);
  const inList = (arr: unknown[]) =>
    arr.some((x) => (typeof x === 'string' ? x === botAppId : isRecord(x) && x.id === botAppId));

  if (r.code === 0 && (inList(invalid) || inList(notExisted))) {
    // The API succeeded but rejected the bot id — usually the app isn't
    // available to this tenant/group, or lacks the add-member scope.
    return {
      ok: false,
      pending: false,
      message: '把 bot 拉进群失败：应用对该群不可用，或缺少 im:chat 权限（去开发者后台确认应用可见范围与权限）',
    };
  }
  if (r.code !== 0) {
    const env = parseCliErrorEnvelope(r);
    const reason = classifyCliAuthFailure(env);
    if (reason === 'reauth') {
      return {
        ok: false,
        pending: false,
        needAuth: true,
        reason: 'reauth',
        message: cliError(r, '飞书授权已失效，请重新授权'),
      };
    }
    if (
      reason === 'scope' &&
      (!env || env.missingScopes.length === 0 || env.missingScopes.some((s) => ADD_BOT_SCOPES.includes(s)))
    ) {
      return { ok: false, pending: false, needAuth: true, reason: 'scope', message: ADD_BOT_SCOPE_MESSAGE };
    }
    return { ok: false, pending: false, message: cliError(r, '把 bot 拉进群失败') };
  }
  if (inList(pendingList) || pendingList.length > 0) {
    return { ok: true, pending: true, message: '已发送，等待群主/管理员通过' };
  }
  return { ok: true, pending: false };
}

/**
 * Pull the result array out of lark-cli's envelope. The real shape is
 * `{ ok, data: { chats: [...] } }` (or `data.items` / a top-level array); we
 * check the top level and one level under `data` for common list keys.
 */
function extractArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (!isRecord(v)) return [];
  const keys = ['items', 'chats', 'list', 'invalid_id_list', 'not_existed_id_list', 'pending_approval_id_list'];
  for (const container of [v, v.data]) {
    if (Array.isArray(container)) return container;
    if (isRecord(container)) {
      for (const key of keys) {
        if (Array.isArray(container[key])) return container[key] as unknown[];
      }
    }
  }
  return [];
}

function cliError(r: ExecResult, prefix: string): string {
  if (r.timedOut) return `${prefix}：命令超时`;
  // lark-cli's error JSON can land on stdout OR stderr; parse whichever has it
  // and pull the nested error message rather than dumping the raw blob.
  const json = parseJson(r.stdout) ?? parseJson(r.stderr);
  const firstLine = (s: string): string | undefined => s.trim().split('\n')[0]?.trim() || undefined;
  const detail =
    findString(json, /message|reason/i) ?? firstLine(r.stderr) ?? firstLine(r.stdout) ?? `退出码 ${r.code}`;
  log.warn('user-im', 'lark-cli-error', { detail });
  return `${prefix}：${detail}`;
}
