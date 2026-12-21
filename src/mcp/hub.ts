import {
  InsufficientScopeError,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import type { KeystorePaths } from '../config/keystore';
import { paths as defaultSecretPaths } from '../config/paths';
import type { McpConfig, McpServerBinding } from '../config/profile-schema';
import type { SecretInput, SecretsConfig } from '../config/schema';
import { resolveSecretInput, SecretResolutionError } from '../config/secret-resolver';
import { log } from '../core/logger';
import type { McpAuthDeclaration, McpServerDeclaration, PluginCatalog } from '../plugins/catalog';
import { allocateExposedNames } from './naming';
import {
  createSdkClientFactory,
  type McpClientFactory,
  type McpToolCallResult,
  type McpUpstreamClient,
  type McpUpstreamTool,
} from './sdk-client';

export type { McpClientFactory, McpToolCallResult, McpUpstreamClient, McpUpstreamTool } from './sdk-client';

export type McpServerState =
  | 'disabled'
  | 'credential-missing'
  | 'credential-error'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth-required'
  | 'error';

export interface McpServerStatus {
  id: string;
  state: McpServerState;
  reason?: string;
  toolCount: number;
}

export interface McpExposedTool {
  name: string;
  server: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface RunMcpEndpoint {
  name: string;
  command: string;
  args: string[];
}

export type McpCallErrorCode =
  | 'mcp-unavailable'
  | 'mcp-server-unavailable'
  | 'unknown-tool'
  | 'invalid-params'
  | 'mcp-call-failed';

const CALL_ERROR_MESSAGES: Record<McpCallErrorCode, string> = {
  'mcp-unavailable': 'MCP is unavailable',
  'mcp-server-unavailable': 'MCP server is unavailable',
  'unknown-tool': 'Unknown MCP tool',
  'invalid-params': 'Invalid MCP tool arguments',
  'mcp-call-failed': 'MCP tool call failed',
};

export class McpCallError extends Error {
  readonly code: McpCallErrorCode;
  readonly reason?: string;
  readonly server?: string;

  constructor(code: McpCallErrorCode, reason?: string, server?: string) {
    super(CALL_ERROR_MESSAGES[code]);
    this.name = 'McpCallError';
    this.code = code;
    this.reason = reason;
    this.server = server;
  }
}

export interface McpHub {
  status(): McpServerStatus[];
  listExposedTools(): McpExposedTool[];
  callTool(exposedName: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolCallResult>;
  openRunEndpoint(): RunMcpEndpoint | undefined;
  close(): Promise<void>;
}

export interface McpHubLogger {
  info(event: string, fields?: Record<string, unknown>): void;
}

export interface McpHubTimers {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface CreateMcpHubOptions {
  catalog: Pick<PluginCatalog, 'mcpDeclarations'>;
  mcp?: McpConfig;
  secrets?: SecretsConfig;
  secretPaths?: KeystorePaths;
  resolveSecret?: (input: SecretInput | undefined, context: { serverId: string }) => Promise<string>;
  clientFactory?: McpClientFactory;
  timers?: McpHubTimers;
  random?: () => number;
  logger?: McpHubLogger;
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
  closeTimeoutMs?: number;
  backoff?: Partial<{ initialMs: number; maxMs: number }>;
  slowRetry?: Partial<{ initialMs: number; maxMs: number }>;
}

interface RetryPolicy {
  initialMs: number;
  maxMs: number;
}

type AbortReason = 'external' | 'timeout' | 'close' | 'disconnect';

interface ActiveCall {
  controller: AbortController;
  abortReason?: AbortReason;
  abort(reason: AbortReason): void;
}

interface ServerRuntime {
  id: string;
  declaration: McpServerDeclaration;
  binding?: McpServerBinding;
  state: McpServerState;
  reason?: string;
  toolCount: number;
  neverConnects: boolean;
  attemptSeq: number;
  client?: McpUpstreamClient;
  clientAttempt: number;
  inFlightClient?: McpUpstreamClient;
  connectionAbort?: AbortController;
  attemptRunning: boolean;
  authRetryUsed: boolean;
  retryAttempt: number;
  slowRetryAttempt: number;
  retryTimer?: unknown;
  tools: McpUpstreamTool[];
  knownNames: Set<string>;
  refreshing: boolean;
  refreshQueued: boolean;
  activeCalls: Set<ActiveCall>;
  lastLoggedKey?: string;
}

class AttemptTimeoutError extends Error {
  constructor() {
    super('attempt-timeout');
    this.name = 'AttemptTimeoutError';
  }
}

class CallInterruptedError extends Error {
  constructor() {
    super('call-interrupted');
    this.name = 'CallInterruptedError';
  }
}

type AttemptOutcome =
  | { kind: 'connected'; tools: McpUpstreamTool[] }
  | { kind: 'credential-error'; reason: string }
  | { kind: 'failure'; error: unknown }
  | { kind: 'aborted' };

type FailureCategory = 'auth' | 'transient' | 'protocol';

interface FailureClassification {
  category: FailureCategory;
  reason: string;
  status?: number;
}

const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_BACKOFF: RetryPolicy = { initialMs: 1_000, maxMs: 30_000 };
const DEFAULT_SLOW_RETRY: RetryPolicy = { initialMs: 300_000, maxMs: 1_800_000 };

const defaultTimers: McpHubTimers = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const defaultLogger: McpHubLogger = {
  info: (event, fields) => log.info('mcp', event, fields),
};

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function buildAuthHeaders(auth: McpAuthDeclaration, secret: string): Record<string, string> {
  if (auth.type === 'bearer') return { Authorization: 'Bearer ' + secret };
  return { [auth.headerName]: (auth.prefix ?? '') + secret };
}

function computeRetryDelay(policy: RetryPolicy, attempt: number, random: () => number): number {
  const exponential = policy.initialMs * (2 ** Math.max(0, attempt - 1));
  const capped = Math.min(policy.maxMs, exponential);
  const sample = random();
  const clamped = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const jittered = capped * (0.5 + 0.5 * clamped);
  return Math.max(0, Math.round(jittered));
}

function httpStatusOf(error: unknown): number | undefined {
  if (error instanceof SdkHttpError) return error.status;
  if (error && typeof error === 'object') {
    const record = error as { status?: unknown; data?: unknown };
    if (typeof record.status === 'number') return record.status;
    if (record.data && typeof record.data === 'object') {
      const status = (record.data as { status?: unknown }).status;
      if (typeof status === 'number') return status;
    }
  }
  return undefined;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error) return error.name === 'AbortError' || error.name === 'TimeoutError';
  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name;
    return name === 'AbortError' || name === 'TimeoutError';
  }
  return false;
}

function classifyFailure(error: unknown, context: { timedOut: boolean }): FailureClassification {
  if (context.timedOut || error instanceof AttemptTimeoutError) {
    return { category: 'transient', reason: 'timeout' };
  }
  if (error instanceof UnauthorizedError) {
    return { category: 'auth', reason: 'http-401', status: 401 };
  }
  if (error instanceof InsufficientScopeError) {
    return { category: 'auth', reason: 'http-403', status: 403 };
  }
  const status = httpStatusOf(error);
  if (status !== undefined) {
    if (status === 401 || status === 403) return { category: 'auth', reason: 'http-' + status, status };
    if (status === 429) return { category: 'transient', reason: 'http-429', status };
    if (status >= 500) return { category: 'transient', reason: 'http-5xx', status };
    return { category: 'protocol', reason: 'http-' + status, status };
  }
  if (error instanceof ProtocolError) {
    return { category: 'protocol', reason: 'protocol-error' };
  }
  if (error instanceof SdkError) {
    if (error.code === SdkErrorCode.ClientHttpAuthentication) {
      return { category: 'auth', reason: 'http-401', status: 401 };
    }
    if (error.code === SdkErrorCode.ClientHttpForbidden) {
      return { category: 'auth', reason: 'http-403', status: 403 };
    }
    if (error.code === SdkErrorCode.RequestTimeout) {
      return { category: 'transient', reason: 'timeout' };
    }
    if (
      error.code === SdkErrorCode.ConnectionClosed
      || error.code === SdkErrorCode.NotConnected
      || error.code === SdkErrorCode.SendFailed
      || error.code === SdkErrorCode.ClientHttpFailedToOpenStream
    ) {
      return { category: 'transient', reason: 'network' };
    }
    if (
      error.code === SdkErrorCode.InvalidResult
      || error.code === SdkErrorCode.ClientHttpUnexpectedContent
      || error.code === SdkErrorCode.CapabilityNotSupported
      || error.code === SdkErrorCode.NotInitialized
      || error.code === SdkErrorCode.AlreadyConnected
      || error.code === SdkErrorCode.EraNegotiationFailed
    ) {
      return { category: 'protocol', reason: 'protocol-error' };
    }
    return { category: 'protocol', reason: 'unexpected' };
  }
  if (error instanceof TypeError) {
    return { category: 'transient', reason: 'network' };
  }
  if (isAbortError(error)) {
    return { category: 'transient', reason: 'network' };
  }
  return { category: 'protocol', reason: 'unexpected' };
}

function hasActiveBindings(
  declarations: readonly McpServerDeclaration[],
  servers?: Record<string, McpServerBinding>,
): boolean {
  return declarations.some(declaration => {
    const binding = servers?.[declaration.id];
    return binding !== undefined && binding.enabled !== false;
  });
}

export function isMcpHubActive(
  catalog: Pick<PluginCatalog, 'mcpDeclarations'>,
  mcp?: McpConfig,
): boolean {
  if (mcp?.enabled === false) return false;
  return hasActiveBindings(catalog.mcpDeclarations(), mcp?.servers);
}

export function createMcpHub(options: CreateMcpHubOptions): McpHub {
  const timers = options.timers ?? defaultTimers;
  const random = options.random ?? Math.random;
  const logger = options.logger ?? defaultLogger;
  const clientFactory = options.clientFactory ?? createSdkClientFactory();
  const callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const backoff: RetryPolicy = {
    initialMs: options.backoff?.initialMs ?? DEFAULT_BACKOFF.initialMs,
    maxMs: options.backoff?.maxMs ?? DEFAULT_BACKOFF.maxMs,
  };
  const slowRetry: RetryPolicy = {
    initialMs: options.slowRetry?.initialMs ?? DEFAULT_SLOW_RETRY.initialMs,
    maxMs: options.slowRetry?.maxMs ?? DEFAULT_SLOW_RETRY.maxMs,
  };
  const resolveSecretFn = options.resolveSecret
    ?? ((input: SecretInput | undefined) => resolveSecretInput(
      input,
      options.secrets,
      options.secretPaths ?? defaultSecretPaths,
    ));

  const mcpEnabled = options.mcp?.enabled !== false;
  const mcpServers = options.mcp?.servers ?? {};
  const declarations = [...options.catalog.mcpDeclarations()].sort((a, b) => compareStrings(a.id, b.id));

  const servers = new Map<string, ServerRuntime>();
  const exposedTools = new Map<string, {
    record: McpExposedTool;
    serverId: string;
    upstreamName: string;
    server: ServerRuntime;
  }>();
  const knownTools = new Map<string, { serverId: string; upstreamName: string }>();
  const assignedExposedNames = new Map<string, string>();

  let closed = false;
  let closePromise: Promise<void> | undefined;

  const active = mcpEnabled && hasActiveBindings(declarations, mcpServers);

  function rebuildExposed(): void {
    const requests: Array<{
      serverId: string;
      plugin: string;
      serverName: string;
      upstreamName: string;
      tool: McpUpstreamTool;
      server: ServerRuntime;
    }> = [];
    for (const server of servers.values()) {
      if (server.state !== 'connected') continue;
      for (const tool of server.tools) {
        requests.push({
          serverId: server.id,
          plugin: server.declaration.plugin,
          serverName: server.declaration.name,
          upstreamName: tool.name,
          tool,
          server,
        });
      }
    }
    const allocated = allocateExposedNames(requests, assignedExposedNames);

    for (const server of servers.values()) {
      if (server.state !== 'connected') continue;
      for (const oldName of server.knownNames) {
        const known = knownTools.get(oldName);
        if (known && known.serverId === server.id) knownTools.delete(oldName);
      }
      server.knownNames.clear();
    }
    exposedTools.clear();
    for (const entry of allocated) {
      assignedExposedNames.set(entry.serverId + '\0' + entry.upstreamName, entry.exposedName);
      const record: McpExposedTool = {
        name: entry.exposedName,
        server: entry.serverId,
        ...(entry.tool.description !== undefined ? { description: entry.tool.description } : {}),
        inputSchema: entry.tool.inputSchema,
        ...(entry.tool.annotations !== undefined ? { annotations: entry.tool.annotations } : {}),
      };
      exposedTools.set(entry.exposedName, {
        record,
        serverId: entry.serverId,
        upstreamName: entry.upstreamName,
        server: entry.server,
      });
      knownTools.set(entry.exposedName, { serverId: entry.serverId, upstreamName: entry.upstreamName });
      entry.server.knownNames.add(entry.exposedName);
    }
  }

  function writeStateLog(server: ServerRuntime, durationMs?: number): void {
    const key = server.state + '\0' + (server.reason ?? '');
    if (server.lastLoggedKey === key) return;
    server.lastLoggedKey = key;
    const fields: Record<string, unknown> = { server: server.id, state: server.state };
    if (server.reason !== undefined) fields.reason = server.reason;
    fields.toolCount = server.toolCount;
    if (durationMs !== undefined) fields.durationMs = Math.max(0, Math.round(durationMs));
    logger.info('state', fields);
  }

  function setServerState(
    server: ServerRuntime,
    state: McpServerState,
    reason?: string,
    durationMs?: number,
  ): void {
    server.state = state;
    server.reason = reason;
    server.toolCount = state === 'connected' ? server.tools.length : 0;
    rebuildExposed();
    writeStateLog(server, durationMs);
  }

  function logCall(serverId: string, tool: string, durationMs: number, reason?: string): void {
    const fields: Record<string, unknown> = {
      server: serverId,
      tool,
      durationMs: Math.max(0, Math.round(durationMs)),
    };
    if (reason !== undefined) fields.reason = reason;
    logger.info('call', fields);
  }

  function clearRetryTimer(server: ServerRuntime): void {
    if (server.retryTimer !== undefined) {
      timers.clearTimeout(server.retryTimer);
      server.retryTimer = undefined;
    }
  }

  function scheduleRetry(server: ServerRuntime, delayMs: number, slow: boolean): void {
    if (closed) return;
    clearRetryTimer(server);
    const handle = timers.setTimeout(() => {
      if (server.retryTimer !== handle) return;
      server.retryTimer = undefined;
      if (closed) return;
      startAttempt(server, { fromSlowRetry: slow });
    }, Math.max(0, delayMs));
    server.retryTimer = handle;
  }

  function disposeClientQuietly(client: McpUpstreamClient | undefined): void {
    if (!client) return;
    try {
      const result = client.close();
      if (result && typeof result.catch === 'function') void result.catch(() => {});
    } catch {
      /* ignore */
    }
  }

  async function closeClientBounded(client: McpUpstreamClient): Promise<void> {
    let timerHandle: unknown;
    const closePromiseLocal = Promise.resolve().then(() => client.close()).catch(() => {});
    const timeoutPromise = new Promise<void>(resolve => {
      timerHandle = timers.setTimeout(() => resolve(), Math.max(0, closeTimeoutMs));
    });
    try {
      await Promise.race([closePromiseLocal, timeoutPromise]);
    } finally {
      if (timerHandle !== undefined) timers.clearTimeout(timerHandle);
    }
  }

  function abortActiveCalls(server: ServerRuntime, reason: AbortReason, exclude?: ActiveCall): void {
    for (const call of [...server.activeCalls]) {
      if (exclude && call === exclude) continue;
      call.abort(reason);
    }
  }

  function dropConnectedClient(server: ServerRuntime, excludeCall?: ActiveCall): void {
    const client = server.client;
    server.client = undefined;
    server.clientAttempt = 0;
    server.tools = [];
    server.toolCount = 0;
    const abort = server.connectionAbort;
    server.connectionAbort = undefined;
    if (abort) abort.abort();
    abortActiveCalls(server, 'disconnect', excludeCall);
    disposeClientQuietly(client);
  }

  function cleanupFailedAttempt(
    server: ServerRuntime,
    controller: AbortController,
    client: McpUpstreamClient | undefined,
  ): void {
    if (server.connectionAbort === controller) server.connectionAbort = undefined;
    if (client && server.inFlightClient === client) server.inFlightClient = undefined;
    disposeClientQuietly(client);
  }

  function resetRetryCounters(server: ServerRuntime): void {
    server.retryAttempt = 0;
    server.slowRetryAttempt = 0;
  }

  function reconnectAfterAuth(server: ServerRuntime, reason: string, excludeCall?: ActiveCall): void {
    dropConnectedClient(server, excludeCall);
    server.authRetryUsed = true;
    resetRetryCounters(server);
    setServerState(server, 'connecting', reason);
    startAttempt(server, { fromSlowRetry: true });
  }

  function reconnectAfterSessionExpiry(server: ServerRuntime, excludeCall?: ActiveCall): void {
    dropConnectedClient(server, excludeCall);
    resetRetryCounters(server);
    server.authRetryUsed = false;
    setServerState(server, 'reconnecting', 'session-expired');
    scheduleRetry(server, 0, false);
  }

  function enterTransientFailure(server: ServerRuntime, reason: string): void {
    server.retryAttempt += 1;
    server.slowRetryAttempt = 0;
    server.authRetryUsed = false;
    setServerState(server, 'reconnecting', reason);
    scheduleRetry(server, computeRetryDelay(backoff, server.retryAttempt, random), false);
  }

  function enterSlowFailure(
    server: ServerRuntime,
    state: 'credential-error' | 'auth-required' | 'error',
    reason: string,
    durationMs?: number,
  ): void {
    server.slowRetryAttempt += 1;
    server.retryAttempt = 0;
    setServerState(server, state, reason, durationMs);
    scheduleRetry(server, computeRetryDelay(slowRetry, server.slowRetryAttempt, random), true);
  }

  function handleUnexpectedFailure(server: ServerRuntime, stillCurrent?: () => boolean): void {
    try {
      if (closed) return;
      if (stillCurrent && !stillCurrent()) return;
      dropConnectedClient(server);
      resetRetryCounters(server);
      enterSlowFailure(server, 'error', 'unexpected');
    } catch {
      // Recording a failure must never become another unhandled rejection;
      // server state is updated best-effort before any log call.
    }
  }

  function handleToolsChanged(server: ServerRuntime, client: McpUpstreamClient, attemptId: number): void {
    if (closed || server.state !== 'connected' || server.client !== client || server.clientAttempt !== attemptId) return;
    if (server.refreshing) {
      server.refreshQueued = true;
      return;
    }
    void refreshTools(server, client, attemptId).catch(() => {
      handleUnexpectedFailure(
        server,
        () => server.state === 'connected' && server.client === client && server.clientAttempt === attemptId,
      );
    });
  }

  function handleConnectionUnhealthy(
    server: ServerRuntime,
    client: McpUpstreamClient,
    attemptId: number,
    reason: string,
  ): void {
    if (closed || server.state !== 'connected' || server.client !== client || server.clientAttempt !== attemptId) return;
    dropConnectedClient(server);
    resetRetryCounters(server);
    enterTransientFailure(server, reason);
  }

  async function refreshTools(server: ServerRuntime, client: McpUpstreamClient, attemptId: number): Promise<void> {
    server.refreshing = true;
    try {
      for (;;) {
        server.refreshQueued = false;
        if (closed || server.state !== 'connected' || server.client !== client || server.clientAttempt !== attemptId) return;
        const startedAt = timers.now();
        let tools: McpUpstreamTool[];
        try {
          tools = await client.listTools({
            ...(server.connectionAbort ? { signal: server.connectionAbort.signal } : {}),
            refresh: true,
          });
        } catch (error) {
          if (closed || server.state !== 'connected' || server.client !== client || server.clientAttempt !== attemptId) return;
          const classification = classifyFailure(error, { timedOut: false });
          if (classification.category === 'auth') {
            const status = classification.status ?? 401;
            reconnectAfterAuth(server, 'http-' + status);
            return;
          }
          if (classification.status === 404) {
            reconnectAfterSessionExpiry(server);
            return;
          }
          dropConnectedClient(server);
          resetRetryCounters(server);
          if (classification.category === 'transient') {
            enterTransientFailure(server, classification.reason);
          } else {
            enterSlowFailure(server, 'error', classification.reason, timers.now() - startedAt);
          }
          return;
        }
        if (closed || server.state !== 'connected' || server.client !== client || server.clientAttempt !== attemptId) return;
        server.tools = tools;
        server.toolCount = tools.length;
        rebuildExposed();
        if (!server.refreshQueued) return;
      }
    } finally {
      server.refreshing = false;
    }
  }

  async function runAttempt(server: ServerRuntime, attemptOptions: { fromSlowRetry?: boolean } = {}): Promise<void> {
    if (closed || server.neverConnects || server.attemptRunning) return;
    server.attemptRunning = true;
    clearRetryTimer(server);
    try {
      let fromSlow = attemptOptions.fromSlowRetry === true;
      for (;;) {
        if (closed) return;
        const attemptId = ++server.attemptSeq;
        const controller = new AbortController();
        server.connectionAbort = controller;
        const startedAt = timers.now();
        let createdClient: McpUpstreamClient | undefined;
        let timedOut = false;
        let timeoutHandle: unknown;

        const attempt = async (): Promise<AttemptOutcome> => {
          let headers: Record<string, string> = {};
          if (server.declaration.auth) {
            let secret: string;
            try {
              secret = await resolveSecretFn(server.binding?.auth, { serverId: server.id });
            } catch (error) {
              return {
                kind: 'credential-error',
                reason: error instanceof SecretResolutionError ? error.code : 'resolve-failed',
              };
            }
            if (controller.signal.aborted) return { kind: 'aborted' };
            if (typeof secret !== 'string' || secret.length === 0) {
              return { kind: 'credential-error', reason: 'empty' };
            }
            headers = buildAuthHeaders(server.declaration.auth, secret);
          }
          if (controller.signal.aborted) return { kind: 'aborted' };
          let client: McpUpstreamClient;
          try {
            client = clientFactory({ serverId: server.id, url: server.declaration.url, headers });
          } catch (error) {
            return { kind: 'failure', error };
          }
          createdClient = client;
          server.inFlightClient = client;
          client.onToolsChanged?.(() => handleToolsChanged(server, client, attemptId));
          client.onConnectionUnhealthy?.(reason => handleConnectionUnhealthy(server, client, attemptId, reason));
          try {
            await client.connect({ signal: controller.signal });
            if (controller.signal.aborted) return { kind: 'aborted' };
            const tools = await client.listTools({ signal: controller.signal });
            if (controller.signal.aborted) return { kind: 'aborted' };
            return { kind: 'connected', tools };
          } catch (error) {
            return { kind: 'failure', error };
          }
        };

        const deadlinePromise = new Promise<never>((_resolve, reject) => {
          timeoutHandle = timers.setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new AttemptTimeoutError());
          }, Math.max(0, connectTimeoutMs));
        });

        let outcome: AttemptOutcome;
        try {
          outcome = await Promise.race([attempt(), deadlinePromise]);
        } catch (error) {
          outcome = { kind: 'failure', error };
        } finally {
          if (timeoutHandle !== undefined) timers.clearTimeout(timeoutHandle);
        }

        if (closed) {
          cleanupFailedAttempt(server, controller, createdClient);
          return;
        }
        if (outcome.kind === 'aborted') {
          cleanupFailedAttempt(server, controller, createdClient);
          return;
        }
        if (outcome.kind === 'connected') {
          const client = createdClient;
          if (!client) {
            cleanupFailedAttempt(server, controller, createdClient);
            enterSlowFailure(server, 'error', 'unexpected', timers.now() - startedAt);
            return;
          }
          if (server.inFlightClient === client) server.inFlightClient = undefined;
          server.client = client;
          server.clientAttempt = attemptId;
          server.connectionAbort = controller;
          server.tools = outcome.tools;
          resetRetryCounters(server);
          server.authRetryUsed = false;
          server.refreshing = false;
          server.refreshQueued = false;
          setServerState(server, 'connected', undefined, timers.now() - startedAt);
          return;
        }
        if (outcome.kind === 'credential-error') {
          cleanupFailedAttempt(server, controller, createdClient);
          if (closed) return;
          server.authRetryUsed = false;
          enterSlowFailure(server, 'credential-error', outcome.reason, timers.now() - startedAt);
          return;
        }

        cleanupFailedAttempt(server, controller, createdClient);
        if (closed) return;
        const classification = classifyFailure(outcome.error, { timedOut });
        if (classification.category === 'auth') {
          const status = classification.status ?? 401;
          const reason = 'http-' + status;
          if (!server.authRetryUsed && !fromSlow) {
            server.authRetryUsed = true;
            fromSlow = false;
            continue;
          }
          server.authRetryUsed = true;
          enterSlowFailure(server, 'auth-required', reason, timers.now() - startedAt);
          return;
        }
        if (classification.category === 'transient') {
          enterTransientFailure(server, classification.reason);
          return;
        }
        enterSlowFailure(server, 'error', classification.reason, timers.now() - startedAt);
        return;
      }
    } finally {
      server.attemptRunning = false;
    }
  }

  function startAttempt(server: ServerRuntime, attemptOptions: { fromSlowRetry?: boolean } = {}): void {
    if (closed || server.attemptRunning) return;
    void runAttempt(server, attemptOptions).catch(() => {
      handleUnexpectedFailure(server);
    });
  }

  for (const declaration of declarations) {
    const binding = mcpServers[declaration.id];
    let state: McpServerState;
    let reason: string | undefined;
    let neverConnects = false;
    if (!mcpEnabled) {
      state = 'disabled';
      reason = 'mcp-disabled';
      neverConnects = true;
    } else if (binding === undefined) {
      state = 'disabled';
      reason = 'unbound';
      neverConnects = true;
    } else if (binding.enabled === false) {
      state = 'disabled';
      reason = 'server-disabled';
      neverConnects = true;
    } else if (declaration.auth && binding.auth === undefined) {
      state = 'credential-missing';
      neverConnects = true;
    } else {
      state = 'connecting';
    }
    const server: ServerRuntime = {
      id: declaration.id,
      declaration,
      ...(binding !== undefined ? { binding } : {}),
      state,
      ...(reason !== undefined ? { reason } : {}),
      toolCount: 0,
      neverConnects,
      attemptSeq: 0,
      clientAttempt: 0,
      attemptRunning: false,
      authRetryUsed: false,
      retryAttempt: 0,
      slowRetryAttempt: 0,
      tools: [],
      knownNames: new Set<string>(),
      refreshing: false,
      refreshQueued: false,
      activeCalls: new Set<ActiveCall>(),
    };
    servers.set(server.id, server);
    writeStateLog(server);
  }

  for (const server of servers.values()) {
    if (!server.neverConnects) startAttempt(server);
  }

  function listExposedTools(): McpExposedTool[] {
    if (closed) return [];
    return [...exposedTools.values()]
      .map(entry => ({ ...entry.record }))
      .sort((a, b) => compareStrings(a.name, b.name));
  }

  async function callTool(
    exposedName: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    if (closed || !active) {
      throw new McpCallError('mcp-unavailable', closed ? 'closed' : undefined);
    }
    const exposed = exposedTools.get(exposedName);
    let server: ServerRuntime | undefined;
    let upstreamName: string;
    if (exposed) {
      server = servers.get(exposed.serverId);
      upstreamName = exposed.upstreamName;
    } else {
      const known = knownTools.get(exposedName);
      if (known) {
        throw new McpCallError('mcp-server-unavailable', undefined, known.serverId);
      }
      throw new McpCallError('unknown-tool');
    }
    if (!server || server.state !== 'connected' || !server.client) {
      throw new McpCallError('mcp-server-unavailable', undefined, exposed.serverId);
    }
    if (!isPlainObject(args)) {
      throw new McpCallError('invalid-params', undefined, server.id);
    }
    if (signal?.aborted) {
      throw new McpCallError('mcp-call-failed', 'aborted', server.id);
    }

    const client = server.client;
    const startedAt = timers.now();
    const callController = new AbortController();
    let rejectAbort: (error: Error) => void = () => {};
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const activeCall: ActiveCall = {
      controller: callController,
      abortReason: undefined,
      abort(reason: AbortReason) {
        activeCall.abortReason = reason;
        try { callController.abort(); } catch { /* ignore */ }
        rejectAbort(new CallInterruptedError());
      },
    };
    server.activeCalls.add(activeCall);
    const onExternalAbort = (): void => activeCall.abort('external');
    if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });
    const timeoutHandle = timers.setTimeout(() => {
      activeCall.abort('timeout');
    }, Math.max(0, callTimeoutMs));

    let outcome: { ok: true; result: McpToolCallResult } | { ok: false; error: unknown };
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => client.callTool(upstreamName, args, { signal: callController.signal })),
        abortPromise,
      ]);
      outcome = { ok: true, result };
    } catch (error) {
      outcome = { ok: false, error };
    } finally {
      timers.clearTimeout(timeoutHandle);
      if (signal) signal.removeEventListener('abort', onExternalAbort);
      server.activeCalls.delete(activeCall);
    }

    if (outcome.ok) {
      const durationMs = timers.now() - startedAt;
      if (closed) {
        logCall(server.id, exposedName, durationMs, 'closed');
        throw new McpCallError('mcp-unavailable', 'closed', server.id);
      }
      logCall(server.id, exposedName, durationMs);
      return outcome.result;
    }

    const durationMs = timers.now() - startedAt;
    if (closed || activeCall.abortReason === 'close') {
      logCall(server.id, exposedName, durationMs, 'closed');
      throw new McpCallError('mcp-unavailable', 'closed', server.id);
    }
    if (activeCall.abortReason === 'external' || activeCall.abortReason === 'disconnect' || signal?.aborted) {
      logCall(server.id, exposedName, durationMs, 'aborted');
      throw new McpCallError('mcp-call-failed', 'aborted', server.id);
    }
    if (activeCall.abortReason === 'timeout') {
      dropConnectedClient(server, activeCall);
      resetRetryCounters(server);
      enterTransientFailure(server, 'timeout');
      logCall(server.id, exposedName, durationMs, 'timeout');
      throw new McpCallError('mcp-call-failed', 'timeout', server.id);
    }

    const status = httpStatusOf(outcome.error);
    if (status === 404) {
      reconnectAfterSessionExpiry(server, activeCall);
      logCall(server.id, exposedName, durationMs, 'session-expired');
      throw new McpCallError('mcp-call-failed', 'session-expired', server.id);
    }

    const classification = classifyFailure(outcome.error, { timedOut: false });
    if (classification.category === 'auth') {
      const authStatus = classification.status ?? 401;
      const reason = 'http-' + authStatus;
      reconnectAfterAuth(server, reason, activeCall);
      logCall(server.id, exposedName, durationMs, reason);
      throw new McpCallError('mcp-call-failed', reason, server.id);
    }
    if (classification.category === 'transient') {
      dropConnectedClient(server, activeCall);
      resetRetryCounters(server);
      enterTransientFailure(server, classification.reason);
      logCall(server.id, exposedName, durationMs, classification.reason);
      throw new McpCallError('mcp-call-failed', classification.reason, server.id);
    }
    logCall(server.id, exposedName, durationMs, classification.reason);
    throw new McpCallError('mcp-call-failed', classification.reason, server.id);
  }

  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      const clients: McpUpstreamClient[] = [];
      for (const server of servers.values()) {
        clearRetryTimer(server);
        const abort = server.connectionAbort;
        server.connectionAbort = undefined;
        if (abort) abort.abort();
        for (const call of [...server.activeCalls]) call.abort('close');
        server.activeCalls.clear();
        const client = server.client;
        server.client = undefined;
        if (client) clients.push(client);
        if (server.inFlightClient) {
          clients.push(server.inFlightClient);
          server.inFlightClient = undefined;
        }
        server.tools = [];
        server.toolCount = 0;
        server.knownNames.clear();
      }
      exposedTools.clear();
      knownTools.clear();
      assignedExposedNames.clear();
      await Promise.allSettled(clients.map(client => closeClientBounded(client)));
    })();
    return closePromise;
  }

  return {
    status() {
      return [...servers.values()]
        .sort((a, b) => compareStrings(a.id, b.id))
        .map(server => ({
          id: server.id,
          state: server.state,
          ...(server.reason !== undefined ? { reason: server.reason } : {}),
          toolCount: server.state === 'connected' ? server.toolCount : 0,
        }));
    },
    listExposedTools,
    callTool,
    openRunEndpoint() {
      // Native exposure (run-scoped stdio proxy and credential) lands with
      // the adapter tickets; the baseline hub keeps the interface stable.
      return undefined;
    },
    close,
  };
}
