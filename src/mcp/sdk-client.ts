import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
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
    content: content as unknown[],
    isError: result.isError === true,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
  };
}

interface PendingCall {
  name: string;
  argsKey: string;
  signal?: AbortSignal;
  matched: boolean;
}

function extractToolCallMessage(message: unknown): { name?: string; argsKey: string } | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const record = message as { method?: unknown; id?: unknown; params?: unknown };
  if (record.method !== 'tools/call' || record.id === undefined) return undefined;
  if (!record.params || typeof record.params !== 'object') return { argsKey: '{}' };
  const params = record.params as { name?: unknown; arguments?: unknown };
  return {
    ...(typeof params.name === 'string' ? { name: params.name } : {}),
    argsKey: JSON.stringify(params.arguments ?? {}),
  };
}

function combineSignals(first: AbortSignal | undefined, second: AbortSignal): AbortSignal {
  if (!first) return second;
  const anySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anySignal === 'function') return anySignal([first, second]);
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (first.aborted || second.aborted) controller.abort();
  else {
    first.addEventListener('abort', abort, { once: true });
    second.addEventListener('abort', abort, { once: true });
  }
  return controller.signal;
}

export function createSdkClientFactory(): McpClientFactory {
  return ({ url, headers }) => {
    const client = new Client(
      { name: 'larkent-mcp-hub', version: '1.0.0' },
      { capabilities: {}, logger: {}, listMaxPages: 64 },
    );
    let toolsChangedHandler: (() => void) | undefined;
    client.onerror = () => {};
    client.setNotificationHandler('notifications/tools/list_changed', () => {
      toolsChangedHandler?.();
    });

    const hasHeaders = Object.keys(headers).length > 0;
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      ...(hasHeaders ? { requestInit: { headers } } : {}),
      redirectPolicy: 'same-origin',
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1.5,
        maxRetries: 0,
      },
    });
    let closed = false;
    const pendingCalls: PendingCall[] = [];
    const originalSend = transport.send.bind(transport);
    transport.send = (message, sendOptions) => {
      const toolCall = extractToolCallMessage(message);
      if (!toolCall) return originalSend(message, sendOptions);
      const entry = pendingCalls.find(candidate => (
        !candidate.matched
        && candidate.name === toolCall.name
        && candidate.argsKey === toolCall.argsKey
      )) ?? pendingCalls.find(candidate => !candidate.matched && candidate.name === toolCall.name);
      if (!entry || !entry.signal) return originalSend(message, sendOptions);
      entry.matched = true;
      const requestSignal = sendOptions?.requestSignal
        ? combineSignals(sendOptions.requestSignal, entry.signal)
        : entry.signal;
      return originalSend(message, { ...sendOptions, requestSignal });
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
        const pending: PendingCall | undefined = options?.signal
          ? { name, argsKey: JSON.stringify(args), signal: options.signal, matched: false }
          : undefined;
        if (pending) pendingCalls.push(pending);
        try {
          const result = await client.callTool({ name, arguments: args });
          return normalizeCallToolResult(result);
        } finally {
          if (pending) {
            const index = pendingCalls.indexOf(pending);
            if (index >= 0) pendingCalls.splice(index, 1);
          }
        }
      },
      async close() {
        if (closed) return;
        closed = true;
        try { await client.close(); } catch { /* ignore */ }
      },
      onToolsChanged(handler) {
        toolsChangedHandler = handler;
      },
    };
  };
}
