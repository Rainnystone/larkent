import { isAbsolute } from 'node:path';
import { log } from '../core/logger';
import {
  isDefaultBackfillPreferences,
  normalizeBackfillPreferences,
  type AppCredentials,
  type AppPreferences,
  type BackfillNormalizeWarning,
  type MessageReplyMode,
  type SecretsConfig,
  type SecretInput,
} from './schema';
import {
  normalizePermissions,
  permissionsToLegacySandbox,
  type AccessMode,
  type CodexSandboxMode,
  type PermissionConfig,
  type PermissionSource,
} from './permissions';
import { isAgentKind, unknownAgentKindMessage, descriptorFor, type AgentKind } from '../agent/registry';
import { omitEmptyAgentOptions } from '../agent/types';
import { PROFILE_SCHEMA_VERSION, upgradeProfileRecord } from './migrations';
import { isValidTimeZone } from '../automations/zoned-time';

export type { AgentKind } from '../agent/registry';
export type SandboxMode = CodexSandboxMode;
export type { AccessMode, PermissionConfig, PermissionSource };

export interface AccessFenceConfig {
  enabled: boolean;
}

export interface ReliabilityConfig {
  /**
   * @deprecated Notices are always on. Old profiles may still contain
   * `notice`; the loader strips it.
   */
  notice?: boolean;
}

export interface ProfileAccess {
  allowedUsers: string[];
  allowedChats: string[];
  admins: string[];
  requireMentionInGroup: boolean;
  /**
   * Per-chat override of {@link requireMentionInGroup}, keyed by chat_id.
   * `true` = require an @-mention in that chat, `false` = respond to every
   * message. A chat absent from the map follows the global setting. Takes
   * priority over `requireMentionInGroup` for the chats it lists.
   */
  chatRequireMention?: Record<string, boolean>;
  /**
   * Hard allowlist fence. Off by default. When enabled, DM, group, comment,
   * meeting, and card-click entry points all require chat ∈ allowedChats and
   * sender ∈ allowedUsers; owner and admin are not exempt.
   */
  fence?: AccessFenceConfig;
}

export interface SandboxConfig {
  default?: SandboxMode;
  max?: SandboxMode;
  defaultMode: SandboxMode;
  maxMode: SandboxMode;
}

export interface CodexConfig {
  binaryPath: string;
  realpath?: string;
  version?: string;
  sha256?: string;
  owner?: number;
  mode?: number;
  codexHome?: string;
  inheritCodexHome?: boolean;
  ignoreUserConfig?: boolean;
  ignoreRules?: boolean;
}

export interface AttachmentConfig {
  maxCount: number;
  maxBytes: number;
  maxFileBytes: number;
  imageMaxBytes: number;
  cacheTtlMs: number;
  cacheMaxBytes: number;
}

export type CommentConfig = Record<string, never>;

/** Where the agent's answer goes when it responds to meeting content. */
export type MeetingRespondIn = 'meeting' | 'im' | 'both';

/**
 * Where the end-of-meeting summary is delivered.
 *  - `origin`: the chat the bot was told to join from (`/meeting join` there).
 *  - `owner`: the bot owner's direct message.
 * Either way the other one is used as a fallback, so a summary is never
 * silently dropped just because the preferred target isn't available (a
 * console-initiated join has no origin chat; an unresolved owner has no DM).
 */
export type MeetingSummaryTarget = 'origin' | 'owner';

/**
 * In-meeting agent ("智能体入会", path 2 / TAT): the bot joins a Feishu meeting
 * as a real participant, receives in-meeting activity (transcript, chat,
 * participants, doc shares) and can answer in the meeting or over IM.
 *
 * Off by default — the capability is gated by a Feishu allowlist plus the
 * `vc:meeting.bot.join:write` scope, so it must be opted into per profile.
 */
export interface MeetingConfig {
  enabled: boolean;
  /** Auto-join when the bot is invited (needs `vc.bot.meeting_invited_v1` push). */
  autoJoinOnInvite: boolean;
  transcript: {
    /** Rolling transcript lines kept as agent context. */
    keep: number;
    /** Debounce window (ms) before a sentence counts as final; 0 = emit every update. */
    stabilizeMs: number;
  };
  /** Where answers go. */
  respondIn: MeetingRespondIn;
  /**
   * Extra prefix that makes an in-meeting chat message a question for the agent.
   * `@<bot 当前名字>` is always accepted on top of this, so the natural thing to
   * type works without configuring anything.
   */
  trigger: string;
  /** Base interval for the `bots/events` poller (idle rounds back off). */
  pollIntervalMs: number;
  /** Summarize the meeting to IM when it ends. */
  summaryOnEnd: boolean;
  /** Preferred destination for that summary. See {@link MeetingSummaryTarget}. */
  summaryTarget: MeetingSummaryTarget;
}

export type LarkCliIdentityPreset = 'bot-only' | 'user-default';

/** Profile-level automations flags. Off by default; timezone is IANA. */
export interface AutomationsConfig {
  enabled: boolean;
  agentTasks: boolean;
  timezone: string;
  /** Optional larkent-monitor origin. Missing or blank disables status push. */
  statusEndpoint?: string;
  /** Shared HMAC secret for status push. Never logged. Missing disables push. */
  statusSecret?: string;
}

/** Profile-level keep-awake switch. Off by default. */
export interface KeepAwakeConfig {
  /**
   * While the profile is online, ask the OS not to idle-sleep the host
   * (Windows only). Advisory: an explicit sleep still wins.
   */
  enabled: boolean;
}

/** Binding for one qualified MCP server id (<plugin>:<server>). */
export interface McpServerBinding {
  enabled: boolean;
  auth?: SecretInput;
}

/**
 * Profile-level MCP switches and per-server credential bindings.
 * Absent when empty/default; `enabled: false` is the global kill switch.
 */
export interface McpConfig {
  enabled: boolean;
  servers: Record<string, McpServerBinding>;
}

/** IANA zone of this process, or `UTC` when Intl cannot provide a usable one. */
export function resolveLocalTimeZone(): string {
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof timeZone !== 'string' || timeZone.length === 0) return 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone });
    } catch {
      return 'UTC';
    }
    return timeZone;
  } catch {
    return 'UTC';
  }
}

export const DEFAULT_AUTOMATION_TIMEZONE = resolveLocalTimeZone();

export const AUTOMATIONS_DEFAULTS: AutomationsConfig = {
  enabled: false,
  agentTasks: false,
  timezone: DEFAULT_AUTOMATION_TIMEZONE,
};

/**
 * Deployment mode — a single switch that binds two behaviors together
 * (see the "团队版 Bot 权限调整" spec):
 *   - `personal`: only owner + allowlisted users/chats can use the bot.
 *   - `team` (default in this fork): anyone can @-use the bot (no allowlist
 *     gating).
 *
 * Upstream also bound lark-cli identity to this switch (team ⇒ bot-only).
 * This fork decouples them: see {@link effectiveLarkCliIdentity}.
 * Admin/sensitive commands stay owner/admin-gated in both modes.
 */
export type ProfileMode = 'personal' | 'team';

export type LarkCliUserImportStatus =
  | 'not-needed'
  | 'imported'
  | 'skipped-existing-private-user'
  | 'skipped-no-local-user'
  | 'failed';

export interface LarkCliConfig {
  identityPreset: LarkCliIdentityPreset;
  localUserImport?: {
    status: LarkCliUserImportStatus;
    attemptedAt?: string;
    importedAt?: string;
    reason?: string;
  };
}

export interface ProfileAgentConfig {
  kind: AgentKind;
  binaryPath?: string;
  options?: unknown;
}

export type ProfileInstanceKind = 'live' | 'test';

export interface ProfileConfig {
  schemaVersion: 3;
  agent: ProfileAgentConfig;
  agentKind: AgentKind;
  /** Deployment mode switch. Default 'team' in this fork. See {@link ProfileMode}. */
  mode: ProfileMode;
  /** Marks a test instance so it cannot share the live data root. */
  instance?: ProfileInstanceKind;
  accounts: {
    app: AppCredentials;
  };
  secrets?: SecretsConfig;
  preferences: Omit<AppPreferences, 'access' | 'requireMentionInGroup'>;
  access: ProfileAccess;
  workspaces: {
    default?: string;
  };
  sandbox: SandboxConfig;
  permissions: PermissionConfig;
  permissionSource?: PermissionSource;
  codex?: CodexConfig;
  attachments: AttachmentConfig;
  comments: CommentConfig;
  /** In-meeting agent settings. See {@link MeetingConfig}. */
  meeting: MeetingConfig;
  larkCli: LarkCliConfig;
  /** In-group automations. Own normalizer; not nested under reliability. */
  automations: AutomationsConfig;
  /** Keep the host awake while this profile is online. See {@link KeepAwakeConfig}. */
  keepAwake: KeepAwakeConfig;
  /** Plugin-declared MCP server bindings. Omitted when empty/default. */
  mcp?: McpConfig;
  /** Legacy key. Loaders strip it; interruption notices are always on. */
  reliability?: ReliabilityConfig;
}

/**
 * The lark-cli identity preset that takes effect. Upstream forced `bot-only`
 * in team mode; this fork deliberately decouples the two: team mode opens
 * *usage* to everyone, while the stored identityPreset governs which lark-cli
 * identity the agent wields. With the fork's `user-default` default, an
 * owner-completed OAuth login lets the agent read chat history and edit
 * tenant assets on behalf of the owner — including in team mode.
 */
export function effectiveLarkCliIdentity(
  profile: Pick<ProfileConfig, 'mode' | 'larkCli'>,
): LarkCliIdentityPreset {
  return profile.larkCli.identityPreset;
}

export interface RootConfig {
  schemaVersion: 3;
  activeProfile: string;
  preferences: Record<string, never>;
  secrets?: SecretsConfig;
  migrations?: {
    permissionDefaultsV1?: string[];
  };
  profiles: Record<string, ProfileConfig>;
}

export interface CreateDefaultProfileConfigInput {
  agentKind: AgentKind;
  binaryPath?: string;
  /** Deployment mode. Default 'team' in this fork. */
  mode?: ProfileMode;
  accounts: {
    app: AppCredentials;
  };
  preferences?: AppPreferences;
  access?: Partial<ProfileAccess>;
  sandbox?: Partial<SandboxConfig>;
  permissions?: Partial<PermissionConfig>;
  codex?: CodexConfig;
  secrets?: SecretsConfig;
  larkCli?: LarkCliConfig;
  keepAwake?: KeepAwakeConfig;
  mcp?: McpConfig;
  options?: unknown;
  reliability?: ReliabilityConfig;
}

export function createDefaultProfileConfig(
  input: CreateDefaultProfileConfigInput,
): ProfileConfig {
  const { options, ...rest } = input;
  return normalizeProfileConfig({
    ...rest,
    schemaVersion: PROFILE_SCHEMA_VERSION,
    agent: {
      kind: input.agentKind,
      ...(input.binaryPath
        ? { binaryPath: input.binaryPath }
        : input.codex?.binaryPath && isAbsolute(input.codex.binaryPath)
          ? { binaryPath: input.codex.binaryPath }
          : {}),
      ...(options !== undefined ? { options } : {}),
    },
  });
}

export function normalizeProfileConfig(input: unknown): ProfileConfig {
  if (!input || typeof input !== 'object') {
    throw new Error('profile config must be an object');
  }
  const upgraded = upgradeProfileRecord(input).document;
  const raw = upgraded as {
    schemaVersion?: unknown;
    agent?: { kind?: unknown; binaryPath?: unknown; options?: unknown };
    agentKind?: unknown;
    mode?: unknown;
    accounts?: unknown;
    secrets?: SecretsConfig;
    preferences?: (AppPreferences & { access?: Partial<ProfileAccess> }) | undefined;
    access?: Partial<ProfileAccess>;
    workspaces?: {
      default?: unknown;
      // Legacy workspace authorization fields are accepted for config
      // compatibility only; normalizeWorkspaces drops them.
      trusted?: unknown;
      trustedRoots?: unknown;
      riskFlags?: unknown;
    };
    sandbox?: Partial<SandboxConfig>;
    permissions?: Partial<PermissionConfig>;
    codex?: CodexConfig & { flags?: unknown };
    attachments?: Partial<AttachmentConfig>;
    comments?: unknown;
    meeting?: unknown;
    larkCli?: unknown;
    instance?: unknown;
    automations?: unknown;
    keepAwake?: unknown;
    mcp?: unknown;
    reliability?: unknown;
  };

  if (raw.schemaVersion !== PROFILE_SCHEMA_VERSION) {
    throw new Error('profile schemaVersion must be 3');
  }
  const agentKind = isAgentKind(raw.agent?.kind)
    ? raw.agent.kind
    : isAgentKind(raw.agentKind)
      ? raw.agentKind
      : undefined;
  if (!agentKind) {
    throw new Error(unknownAgentKindMessage(raw.agent?.kind ?? raw.agentKind));
  }
  const accounts = normalizeAccounts(raw.accounts);
  if (agentKind === 'codex' && !raw.codex) {
    throw new Error('codex profile requires codex configuration');
  }

  const preferences = normalizePreferences(raw.preferences);
  const access = normalizeAccess(
    raw.access ?? raw.preferences?.access,
    raw.preferences?.requireMentionInGroup,
  );
  const { permissions, source: permissionSource } = normalizePermissions({
    permissions: raw.permissions,
    sandbox: raw.sandbox,
  });
  const sandbox = permissionsToLegacySandbox(permissions);
  const workspaces = normalizeWorkspaces(raw.workspaces);
  const comments = normalizeComments(raw.comments);
  const meeting = normalizeMeeting(raw.meeting);
  const larkCli = normalizeLarkCli(raw.larkCli);
  const automations = normalizeAutomations(raw.automations);
  const keepAwake = normalizeKeepAwake(raw.keepAwake);
  const mcp = normalizeMcp(raw.mcp);
  const reliability = normalizeReliability(raw.reliability);

  const binaryPath =
    typeof raw.agent?.binaryPath === 'string' && raw.agent.binaryPath.trim()
      ? raw.agent.binaryPath
      : agentKind === 'codex' && typeof raw.codex?.binaryPath === 'string' && isAbsolute(raw.codex.binaryPath)
        ? raw.codex.binaryPath
        : undefined;
  const options = omitEmptyAgentOptions(
    descriptorFor(agentKind).agentOptionsSchema.parse(raw.agent?.options ?? {}),
  );
  const agent: ProfileAgentConfig = {
    kind: agentKind,
    ...(binaryPath ? { binaryPath } : {}),
    ...(options !== undefined ? { options } : {}),
  };
  const codex = raw.codex
    ? normalizeCodex(
        agentKind === 'codex' && binaryPath
          ? { ...raw.codex, binaryPath }
          : raw.codex,
      )
    : undefined;

  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    agent,
    agentKind,
    // This fork defaults to 'team': the bot answers anyone without allowlist
    // gating. `personal` is still honored when stored explicitly.
    mode: raw.mode === 'personal' ? 'personal' : 'team',
    ...(raw.instance === 'test' || raw.instance === 'live' ? { instance: raw.instance } : {}),
    accounts,
    ...(raw.secrets ? { secrets: raw.secrets } : {}),
    preferences,
    access,
    workspaces,
    sandbox,
    permissions,
    permissionSource,
    ...(codex ? { codex } : {}),
    attachments: {
      maxCount: numberOr(raw.attachments?.maxCount, 10),
      maxBytes: numberOr(raw.attachments?.maxBytes, 100 * 1024 * 1024),
      maxFileBytes: numberOr(raw.attachments?.maxFileBytes, 25 * 1024 * 1024),
      imageMaxBytes: numberOr(raw.attachments?.imageMaxBytes, 25 * 1024 * 1024),
      cacheTtlMs: numberOr(raw.attachments?.cacheTtlMs, 24 * 60 * 60 * 1000),
      cacheMaxBytes: numberOr(raw.attachments?.cacheMaxBytes, 512 * 1024 * 1024),
    },
    comments,
    meeting,
    larkCli,
    automations,
    keepAwake,
    ...(mcp ? { mcp } : {}),
    ...(reliability ? { reliability } : {}),
  };
}

function normalizeAccounts(input: unknown): ProfileConfig['accounts'] {
  if (!input || typeof input !== 'object') {
    throw new Error('accounts.app is required');
  }
  const accounts = input as { app?: Partial<AppCredentials> };
  const app = accounts.app;
  if (!app?.id || !app.secret || (app.tenant !== 'feishu' && app.tenant !== 'lark')) {
    throw new Error('accounts.app is incomplete');
  }
  return {
    app: {
      id: app.id,
      secret: app.secret,
      tenant: app.tenant,
    },
  };
}

function normalizePreferences(
  preferences: AppPreferences | undefined,
): ProfileConfig['preferences'] {
  const {
    access: _access,
    requireMentionInGroup: _mention,
    messageReply,
    backfill,
    ...rest
  } = preferences ?? {};
  const normalizedBackfill = normalizeBackfillPreferences(backfill, logBackfillWarning);
  const base =
    messageReply !== undefined && isMessageReply(messageReply)
      ? { ...rest, messageReply }
      : rest;
  if (backfill === undefined || isDefaultBackfillPreferences(normalizedBackfill)) {
    return base;
  }
  return { ...base, backfill: normalizedBackfill };
}

function isMessageReply(value: unknown): value is MessageReplyMode {
  return value === 'card' || value === 'markdown' || value === 'text';
}

function logBackfillWarning(warning: BackfillNormalizeWarning): void {
  switch (warning.event) {
    case 'backfill-invalid':
      log.warn('config', warning.event, { field: warning.field, value: warning.value });
      return;
    case 'backfill-dropped-chat':
      log.warn(
        'config',
        warning.event,
        'chatId' in warning ? { chatId: warning.chatId } : { value: warning.value },
      );
      return;
    default: {
      const _exhaustive: never = warning;
      return _exhaustive;
    }
  }
}

function normalizeReliability(_input: unknown): ReliabilityConfig | undefined {
  // Drop the leftover notice toggle and the six match-master flags.
  // Notices are always on; old profiles load and save without the key.
  return undefined;
}

function normalizeAccess(
  access: Partial<ProfileAccess> | undefined,
  legacyRequireMentionInGroup: boolean | undefined,
): ProfileAccess {
  const chatRequireMention = normalizeChatMentionMap(access?.chatRequireMention);
  return {
    allowedUsers: stringArray(access?.allowedUsers),
    allowedChats: stringArray(access?.allowedChats),
    admins: stringArray(access?.admins),
    requireMentionInGroup: access?.requireMentionInGroup ?? legacyRequireMentionInGroup ?? true,
    // Omit when empty so configs without per-chat overrides stay clean.
    ...(Object.keys(chatRequireMention).length > 0 ? { chatRequireMention } : {}),
    ...(access?.fence?.enabled === true ? { fence: { enabled: true } } : {}),
  };
}

/** Keep only string→boolean entries; drop anything malformed. */
function normalizeChatMentionMap(input: unknown): Record<string, boolean> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, boolean> = {};
  for (const [chatId, value] of Object.entries(input as Record<string, unknown>)) {
    if (chatId && typeof value === 'boolean') out[chatId] = value;
  }
  return out;
}

function normalizeWorkspaces(input: {
  default?: unknown;
  trusted?: unknown;
  trustedRoots?: unknown;
  riskFlags?: unknown;
} | undefined): ProfileConfig['workspaces'] {
  const defaultWorkspace = typeof input?.default === 'string' && input.default.trim()
    ? input.default.trim()
    : undefined;
  return defaultWorkspace ? { default: defaultWorkspace } : {};
}

function normalizeCodex(input: CodexConfig & { flags?: unknown }): CodexConfig {
  const codex: CodexConfig = {
    binaryPath: input.binaryPath,
    ...(typeof input.realpath === 'string' ? { realpath: input.realpath } : {}),
    ...(typeof input.version === 'string' ? { version: input.version } : {}),
    ...(typeof input.sha256 === 'string' ? { sha256: input.sha256 } : {}),
    ...(typeof input.owner === 'number' ? { owner: input.owner } : {}),
    ...(typeof input.mode === 'number' ? { mode: input.mode } : {}),
    ...(typeof input.codexHome === 'string' ? { codexHome: input.codexHome } : {}),
    inheritCodexHome: input.inheritCodexHome !== false,
    ignoreUserConfig: input.ignoreUserConfig === true,
    ignoreRules: input.ignoreRules !== false,
  };
  return codex;
}

function normalizeComments(_input: unknown): CommentConfig {
  return {};
}

/** Defaults keep the in-meeting agent off until a profile opts in. */
export const MEETING_DEFAULTS: MeetingConfig = {
  enabled: false,
  autoJoinOnInvite: false,
  transcript: { keep: 200, stabilizeMs: 0 },
  respondIn: 'meeting',
  trigger: '@bot',
  pollIntervalMs: 3000,
  summaryOnEnd: false,
  summaryTarget: 'origin',
};

function normalizeMeeting(input: unknown): MeetingConfig {
  const raw = (input && typeof input === 'object' ? input : {}) as {
    enabled?: unknown;
    autoJoinOnInvite?: unknown;
    transcript?: { keep?: unknown; stabilizeMs?: unknown };
    respondIn?: unknown;
    trigger?: unknown;
    pollIntervalMs?: unknown;
    summaryOnEnd?: unknown;
    summaryTarget?: unknown;
  };
  const trigger = typeof raw.trigger === 'string' && raw.trigger.trim() ? raw.trigger.trim() : MEETING_DEFAULTS.trigger;
  return {
    enabled: raw.enabled === true,
    autoJoinOnInvite: raw.autoJoinOnInvite === true,
    transcript: {
      keep: clampNumber(raw.transcript?.keep, 10, 2000, MEETING_DEFAULTS.transcript.keep),
      // 0 is meaningful here ("no debounce"), so it can't go through numberOr.
      stabilizeMs: clampNumber(raw.transcript?.stabilizeMs, 0, 30_000, MEETING_DEFAULTS.transcript.stabilizeMs),
    },
    respondIn:
      raw.respondIn === 'im' || raw.respondIn === 'both' || raw.respondIn === 'meeting'
        ? raw.respondIn
        : MEETING_DEFAULTS.respondIn,
    trigger,
    pollIntervalMs: clampNumber(raw.pollIntervalMs, 1000, 60_000, MEETING_DEFAULTS.pollIntervalMs),
    summaryOnEnd: raw.summaryOnEnd === true,
    summaryTarget:
      raw.summaryTarget === 'owner' || raw.summaryTarget === 'origin'
        ? raw.summaryTarget
        : MEETING_DEFAULTS.summaryTarget,
  };
}

/** Like {@link numberOr} but keeps 0 and bounds the result. */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

const MCP_SERVER_ID_RE = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

function warnMcpInvalid(field: string): void {
  log.warn('config', 'mcp-invalid', { field });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeMcp(input: unknown): McpConfig | undefined {
  if (input === undefined) return undefined;
  if (!isPlainRecord(input)) {
    warnMcpInvalid('mcp');
    return undefined;
  }
  let enabled = true;
  if (input.enabled !== undefined) {
    if (typeof input.enabled === 'boolean') enabled = input.enabled;
    else warnMcpInvalid('mcp.enabled');
  }
  for (const key of Object.keys(input)) {
    if (key !== 'enabled' && key !== 'servers') warnMcpInvalid('mcp.' + key);
  }
  const servers: Record<string, McpServerBinding> = {};
  if (input.servers !== undefined) {
    if (!isPlainRecord(input.servers)) warnMcpInvalid('mcp.servers');
    else {
      for (const [id, entry] of Object.entries(input.servers).sort(([a], [b]) => a.localeCompare(b))) {
        const binding = normalizeMcpBinding(id, entry);
        if (binding) servers[id] = binding;
      }
    }
  }
  if (enabled && Object.keys(servers).length === 0) return undefined;
  return { enabled, servers };
}

function normalizeMcpBinding(id: string, input: unknown): McpServerBinding | undefined {
  if (!MCP_SERVER_ID_RE.test(id)) {
    warnMcpInvalid('mcp.servers');
    return undefined;
  }
  if (!isPlainRecord(input)) {
    warnMcpInvalid('mcp.servers.' + id);
    return undefined;
  }
  for (const key of Object.keys(input)) {
    if (key !== 'enabled' && key !== 'auth') warnMcpInvalid('mcp.servers.' + id + '.' + key);
  }
  let enabled = true;
  if (input.enabled !== undefined) {
    if (typeof input.enabled === 'boolean') enabled = input.enabled;
    else {
      warnMcpInvalid('mcp.servers.' + id + '.enabled');
      return undefined;
    }
  }
  let auth: SecretInput | undefined;
  if (input.auth !== undefined) {
    auth = normalizeMcpAuth(id, input.auth);
    if (auth === undefined) {
      warnMcpInvalid('mcp.servers.' + id + '.auth');
      return undefined;
    }
  }
  return { enabled, ...(auth !== undefined ? { auth } : {}) };
}

function normalizeMcpAuth(id: string, value: unknown): SecretInput | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (!isPlainRecord(value)) return undefined;
  for (const key of Object.keys(value)) {
    if (!['source', 'provider', 'id'].includes(key)) warnMcpInvalid('mcp.servers.' + id + '.auth.' + key);
  }
  if (value.source !== 'env' && value.source !== 'file' && value.source !== 'exec') return undefined;
  if (typeof value.id !== 'string' || value.id.length === 0) return undefined;
  if (value.provider !== undefined && (typeof value.provider !== 'string' || value.provider.length === 0)) return undefined;
  return {
    source: value.source,
    ...(value.provider !== undefined ? { provider: value.provider as string } : {}),
    id: value.id,
  };
}

function normalizeKeepAwake(input: unknown): KeepAwakeConfig {
  const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as {
    enabled?: unknown;
  };
  return { enabled: raw.enabled === true };
}

function normalizeAutomations(input: unknown): AutomationsConfig {
  const raw = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as {
    enabled?: unknown;
    agentTasks?: unknown;
    timezone?: unknown;
    statusEndpoint?: unknown;
    statusSecret?: unknown;
  };
  const timezone = typeof raw.timezone === 'string'
    && raw.timezone.trim() === raw.timezone
    && isValidTimeZone(raw.timezone)
    ? raw.timezone
    : AUTOMATIONS_DEFAULTS.timezone;
  const statusEndpoint = optionalTrimmed(raw.statusEndpoint);
  const statusSecret = optionalTrimmed(raw.statusSecret);
  return {
    enabled: raw.enabled === true,
    agentTasks: raw.agentTasks === true,
    timezone,
    ...(statusEndpoint ? { statusEndpoint } : {}),
    ...(statusSecret ? { statusSecret } : {}),
  };
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const next = value.trim();
  return next ? next : undefined;
}

function normalizeLarkCli(input: unknown): LarkCliConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    // Fork default: user-default so a first-run profile can act with the
    // owner's authorized user identity once OAuth completes (bot identity
    // remains the fallback when no user auth exists).
    return { identityPreset: 'user-default' };
  }
  const raw = input as {
    identityPreset?: unknown;
    localUserImport?: unknown;
  };
  const identityPreset: LarkCliIdentityPreset =
    raw.identityPreset === 'bot-only' ? 'bot-only' : 'user-default';
  const localUserImport = normalizeLarkCliUserImport(raw.localUserImport);
  return {
    identityPreset,
    ...(localUserImport ? { localUserImport } : {}),
  };
}

function normalizeLarkCliUserImport(input: unknown): LarkCliConfig['localUserImport'] | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as {
    status?: unknown;
    attemptedAt?: unknown;
    importedAt?: unknown;
    reason?: unknown;
  };
  if (!isLarkCliUserImportStatus(raw.status)) return undefined;
  return {
    status: raw.status,
    ...(typeof raw.attemptedAt === 'string' ? { attemptedAt: raw.attemptedAt } : {}),
    ...(typeof raw.importedAt === 'string' ? { importedAt: raw.importedAt } : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
  };
}

function isLarkCliUserImportStatus(value: unknown): value is LarkCliUserImportStatus {
  return (
    value === 'not-needed' ||
    value === 'imported' ||
    value === 'skipped-existing-private-user' ||
    value === 'skipped-no-local-user' ||
    value === 'failed'
  );
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}
