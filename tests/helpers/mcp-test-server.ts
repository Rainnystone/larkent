import { randomUUID } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ProtocolError,
  ProtocolErrorCode,
  Server,
  WebStandardStreamableHTTPServerTransport,
  type CallToolResult,
  type Tool,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';

export interface TestMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  handler?: (args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;
}

export interface TestMcpRequestRecord {
  httpMethod: string;
  path: string;
  headers: IncomingHttpHeaders;
  rpcMethod?: string;
  sessionId?: string;
  status?: number;
  aborted: boolean;
}

export interface TestMcpAuthorizeContext {
  headers: IncomingHttpHeaders;
  httpMethod: string;
  rpcMethod?: string;
  path: string;
}

export type TestMcpAuthorizeResult =
  | { ok: true }
  | { ok: false; status: number; body?: string; headers?: Record<string, string> };

export interface TestMcpServerOptions {
  tools?: TestMcpTool[];
  pageSize?: number;
  authorize?: (context: TestMcpAuthorizeContext) => TestMcpAuthorizeResult | Promise<TestMcpAuthorizeResult>;
}

export interface TestMcpServer {
  url: string;
  port: number;
  requests: TestMcpRequestRecord[];
  toolCalls: Array<{ name: string; arguments: Record<string, unknown>; sessionId?: string }>;
  initializeCount(): number;
  toolsListCount(): number;
  setTools(tools: TestMcpTool[]): void;
  expireSessions(): Promise<void>;
  notifyToolsChanged(): Promise<void>;
  dropEventStreams(): number;
  close(): Promise<void>;
}

interface Session {
  id: string;
  server: Server;
  transport: WebStandardStreamableHTTPServerTransport;
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

export async function startTestMcpServer(options: TestMcpServerOptions = {}): Promise<TestMcpServer> {
  let currentTools: TestMcpTool[] = [...(options.tools ?? [])];
  const requests: TestMcpRequestRecord[] = [];
  const toolCalls: TestMcpServer['toolCalls'] = [];
  const sessions = new Map<string, Session>();
  const eventStreams = new Set<ServerResponse>();
  let initializeCount = 0;
  let toolsListCount = 0;
  let port = 0;

  const createSession = async (): Promise<Session> => {
    const sessionId = randomUUID();
    const server = new Server(
      { name: 'test-mcp', version: '1.0.0' },
      { capabilities: { tools: { listChanged: true } } },
    );
    let session: Session;
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      enableJsonResponse: true,
      onsessioninitialized: () => { sessions.set(sessionId, session); },
    });
    server.setRequestHandler('tools/list', async (request) => {
      toolsListCount++;
      const all = currentTools;
      const offset = request.params?.cursor ? Number.parseInt(request.params.cursor, 10) || 0 : 0;
      const page = options.pageSize ? all.slice(offset, offset + options.pageSize) : all;
      const nextOffset = offset + page.length;
      return {
        tools: page.map(tool => ({
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          inputSchema: (tool.inputSchema ?? { type: 'object', properties: {} }) as Tool['inputSchema'],
          ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
        })),
        ...(options.pageSize && nextOffset < all.length ? { nextCursor: String(nextOffset) } : {}),
      };
    });
    server.setRequestHandler('tools/call', async (request) => {
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      toolCalls.push({ name, arguments: args, sessionId });
      const tool = currentTools.find(candidate => candidate.name === name);
      if (!tool) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown tool: ' + name);
      if (tool.handler) return tool.handler(args);
      return { content: [{ type: 'text', text: JSON.stringify({ tool: name, arguments: args }) }] };
    });
    session = { id: sessionId, server, transport };
    await server.connect(transport);
    return session;
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const rawBody = await readBody(req);
    let parsedBody: unknown;
    try { parsedBody = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : undefined; } catch { parsedBody = undefined; }
    const rpcMethod = isRecord(parsedBody) && typeof parsedBody.method === 'string' ? parsedBody.method : undefined;
    const httpMethod = req.method ?? 'GET';
    const path = req.url ?? '/';
    const sessionHeader = header(req.headers, 'mcp-session-id');
    const entry: TestMcpRequestRecord = {
      httpMethod,
      path,
      headers: req.headers,
      ...(rpcMethod !== undefined ? { rpcMethod } : {}),
      ...(sessionHeader !== undefined ? { sessionId: sessionHeader } : {}),
      aborted: false,
    };
    requests.push(entry);
    const markAborted = (): void => { if (!res.writableEnded) entry.aborted = true; };
    req.on('aborted', markAborted);
    res.on('close', markAborted);

    const sendJson = (status: number, body?: string, headers?: Record<string, string>): void => {
      entry.status = status;
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      if (headers) for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
      res.end(body ?? '{}');
    };

    const authz = await (options.authorize?.({
      headers: req.headers,
      httpMethod,
      ...(rpcMethod !== undefined ? { rpcMethod } : {}),
      path,
    }) ?? { ok: true });
    if (!authz.ok) {
      sendJson(authz.status, authz.body, authz.headers);
      return;
    }

    let session: Session | undefined;
    if (rpcMethod === 'initialize') {
      initializeCount++;
      if (sessionHeader !== undefined) {
        session = sessions.get(sessionHeader);
      }
      if (!session) session = await createSession();
    } else if (sessionHeader !== undefined) {
      session = sessions.get(sessionHeader);
      if (!session) {
        sendJson(404, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }));
        return;
      }
    } else {
      sendJson(400, JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Bad Request: No valid session ID provided' } }));
      return;
    }

    const url = new URL(path, `http://127.0.0.1:${port}`);
    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) headers.append(key, item);
      else headers.set(key, value);
    }
    const init: RequestInit = { method: httpMethod, headers };
    if (httpMethod !== 'GET' && httpMethod !== 'HEAD' && rawBody.length > 0) init.body = rawBody.toString('utf8');
    let response: Response;
    try {
      response = await session.transport.handleRequest(new Request(url, init));
    } catch {
      sendJson(500, JSON.stringify({ error: 'handler-failed' }));
      return;
    }
    entry.status = response.status;
    res.statusCode = response.status;
    response.headers.forEach((value, key) => { res.setHeader(key, value); });
    if (!response.body) { res.end(); return; }
    res.flushHeaders();
    if (httpMethod === 'GET') {
      eventStreams.add(res);
      res.on('close', () => eventStreams.delete(res));
    }
    const reader = response.body.getReader();
    res.on('close', () => { void reader.cancel().catch(() => {}); });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.destroyed) res.write(Buffer.from(value));
      }
    } catch { /* client disconnected */ }
    if (!res.writableEnded) res.end();
  };

  const httpServer = createServer((req, res) => { void handleRequest(req, res); });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  port = (httpServer.address() as AddressInfo).port;

  const expireSessions = async (): Promise<void> => {
    const closing = [...sessions.values()];
    sessions.clear();
    for (const session of closing) {
      try { await session.transport.close(); } catch { /* noop */ }
      try { await session.server.close(); } catch { /* noop */ }
    }
  };

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    requests,
    toolCalls,
    initializeCount: () => initializeCount,
    toolsListCount: () => toolsListCount,
    setTools(tools: TestMcpTool[]): void { currentTools = [...tools]; },
    expireSessions,
    async notifyToolsChanged(): Promise<void> {
      for (const session of sessions.values()) {
        try {
          await session.server.notification({ method: 'notifications/tools/list_changed' });
        } catch { /* stream may not be open */ }
      }
    },
    dropEventStreams(): number {
      const dropped = [...eventStreams];
      eventStreams.clear();
      for (const stream of dropped) stream.destroy();
      return dropped.length;
    },
    async close(): Promise<void> {
      await expireSessions();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
}
