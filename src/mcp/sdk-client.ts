import {
  Client,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type FetchLike,
} from '@modelcontextprotocol/client';

export interface McpUpstreamTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: unknown[];
  isError: boolean;
  structuredContent?: unknown;
}

export interface McpUpstreamClient {
  connect(options?: { signal?: AbortSignal }): Promise<void>;
  listTools(options?: { signal?: AbortSignal; refresh?: boolean }): Promise<McpUpstreamTool[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<McpToolCallResult>;
  close(): Promise<void>;
  onToolsChanged?(handler: () => void): void;
  onConnectionUnhealthy?(handler: (reason: string) => void): void;
}

export interface McpClientFactoryContext {
  serverId: string;
  url: string;
  headers: Record<string, string>;
}

export type McpClientFactory = (context: McpClientFactoryContext) => McpUpstreamClient;

function normalizeCallToolResult(result: CallToolResult): McpToolCallResult {
  const content = Array.isArray(result.content) ? result.content : [];
  return {
    content,
    isError: result.isError === true,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
  };
}

class NotificationStreamFetchError extends Error {
  constructor(cause: unknown) {
    super('notification-stream-fetch-failed', { cause });
    this.name = 'NotificationStreamFetchError';
  }
}

// The SDK owns the reconnect loop for the GET notification stream. Keep it
// bounded and fast: when these attempts fail the hub takes over with its full
// reconnect/backoff path (which also re-fetches the tool catalog).
const NOTIFICATION_RECONNECT_OPTIONS = {
  initialReconnectionDelay: 250,
  maxReconnectionDelay: 2_000,
  reconnectionDelayGrowFactor: 1.5,
  maxRetries: 2,
};

// Best-effort upstream session termination on close; a server that ignores or
// rejects DELETE must never delay local shutdown.
const TERMINATE_SESSION_TIMEOUT_MS = 1_000;

// The pinned @modelcontextprotocol/client 2.6.0 reports notification-stream
// failures through these messages instead of a dedicated error code.
function isNotificationStreamFailure(error: unknown, reconnecting: boolean): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message.startsWith('Maximum reconnection attempts (')) return true;
  if (reconnecting) return false;
  if (error instanceof NotificationStreamFetchError) return true;
  if (error instanceof SdkError && error.code === SdkErrorCode.ClientHttpFailedToOpenStream) return true;
  return error.message.startsWith('Failed to open SSE stream:');
}

export function createSdkClientFactory(): McpClientFactory {
  return ({ url, headers }) => {
    const client = new Client(
      { name: 'larkent-mcp-hub', version: '1.0.0' },
      { capabilities: {}, logger: {}, listMaxPages: 64 },
    );
    let toolsChangedHandler: (() => void) | undefined;
    let connectionUnhealthyHandler: ((reason: string) => void) | undefined;
    let connectionUnhealthyReported = false;
    let notificationReconnecting = false;
    let closed = false;
    client.onerror = (error) => {
      if (closed || connectionUnhealthyReported) return;
      if (!isNotificationStreamFailure(error, notificationReconnecting)) return;
      const handler = connectionUnhealthyHandler;
      if (!handler) return;
      connectionUnhealthyReported = true;
      handler('notification-stream');
    };
    client.setNotificationHandler('notifications/tools/list_changed', () => {
      toolsChangedHandler?.();
    });

    const hasHeaders = Object.keys(headers).length > 0;
    const notificationAwareFetch: FetchLike = async (input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      try {
        const response = await fetch(input, init);
        // A 2xx GET means the notification stream is open again; arm early
        // failure reporting for the next drop.
        if (method === 'GET' && response.ok) notificationReconnecting = false;
        return response;
      } catch (error) {
        if (method === 'GET') throw new NotificationStreamFetchError(error);
        throw error;
      }
    };
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      ...(hasHeaders ? { requestInit: { headers } } : {}),
      redirectPolicy: 'same-origin',
      fetch: notificationAwareFetch,
      reconnectionOptions: NOTIFICATION_RECONNECT_OPTIONS,
      reconnectionScheduler: (reconnect, delay) => {
        notificationReconnecting = true;
        const handle = setTimeout(reconnect, delay);
        return () => clearTimeout(handle);
      },
    });
    // On legacy protocol eras the SDK cancels a request by sending
    // notifications/cancelled instead of aborting its POST; match that exact
    // JSON-RPC request id to the transport-level request signal so the
    // upstream HTTP request is actually torn down. No name/argument heuristics.
    // Relies on transport.send's requestSignal surface in the pinned SDK 2.6.0.
    const inFlightToolCalls = new Map<string | number, AbortController>();
    const originalSend = transport.send.bind(transport);
    transport.send = (message, sendOptions) => {
      const items = Array.isArray(message) ? message : [message];
      let adjustedOptions = sendOptions;
      const registered: Array<{ id: string | number; controller: AbortController }> = [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const frame = item as { method?: unknown; id?: unknown; params?: unknown };
        if (frame.method === 'notifications/cancelled') {
          const requestId = (frame.params as { requestId?: unknown } | undefined)?.requestId;
          if (typeof requestId === 'string' || typeof requestId === 'number') {
            const controller = inFlightToolCalls.get(requestId);
            if (controller) {
              controller.abort();
              inFlightToolCalls.delete(requestId);
            }
          }
        } else if (frame.method === 'tools/call' && (typeof frame.id === 'string' || typeof frame.id === 'number')) {
          const controller = new AbortController();
          inFlightToolCalls.set(frame.id, controller);
          registered.push({ id: frame.id, controller });
          const requestSignal = adjustedOptions?.requestSignal
            ? AbortSignal.any([adjustedOptions.requestSignal, controller.signal])
            : controller.signal;
          adjustedOptions = { ...adjustedOptions, requestSignal };
        }
      }
      const result = originalSend(message, adjustedOptions);
      if (registered.length === 0) return result;
      return result.finally(() => {
        for (const { id, controller } of registered) {
          if (inFlightToolCalls.get(id) === controller) inFlightToolCalls.delete(id);
        }
      });
    };

    return {
      async connect(options) {
        await client.connect(transport, options?.signal ? { signal: options.signal } : undefined);
      },
      async listTools(options) {
        const result = await client.listTools(undefined, {
          ...(options?.signal ? { signal: options.signal } : {}),
          cacheMode: options?.refresh ? 'refresh' : 'use',
        });
        return result.tools.map(tool => {
          const mapped: McpUpstreamTool = {
            name: tool.name,
            inputSchema: tool.inputSchema as Record<string, unknown>,
          };
          if (tool.description !== undefined) mapped.description = tool.description;
          if (tool.annotations !== undefined) mapped.annotations = tool.annotations as Record<string, unknown>;
          return mapped;
        });
      },
      async callTool(name, args, options) {
        const result = await client.callTool(
          { name, arguments: args },
          options?.signal ? { signal: options.signal } : undefined,
        );
        return normalizeCallToolResult(result);
      },
      async close() {
        if (closed) return;
        closed = true;
        let timerHandle: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(() => transport.terminateSession()).catch(() => {}),
            new Promise<void>(resolve => {
              timerHandle = setTimeout(resolve, TERMINATE_SESSION_TIMEOUT_MS);
            }),
          ]);
        } finally {
          if (timerHandle !== undefined) clearTimeout(timerHandle);
        }
        try { await client.close(); } catch { /* ignore */ }
      },
      onToolsChanged(handler) {
        toolsChangedHandler = handler;
      },
      onConnectionUnhealthy(handler) {
        connectionUnhealthyHandler = handler;
      },
    };
  };
}
