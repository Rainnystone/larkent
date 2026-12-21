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
      // The hub owns reconnection/backoff; disable the transport's own retry loop.
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1.5,
        maxRetries: 0,
      },
    });
    let closed = false;
    // On legacy protocol eras the SDK cancels a request by sending
    // notifications/cancelled instead of aborting its POST; match that exact
    // JSON-RPC request id to the transport-level request signal so the
    // upstream HTTP request is actually torn down. No name/argument heuristics.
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
        try { await client.close(); } catch { /* ignore */ }
      },
      onToolsChanged(handler) {
        toolsChangedHandler = handler;
      },
    };
  };
}
