import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ProtocolError } from '@modelcontextprotocol/server';
import { PluginCatalog } from '../../../src/plugins/catalog';
import type { McpConfig } from '../../../src/config/profile-schema';
import { SecretResolutionError } from '../../../src/config/secret-resolver';
import {
  McpCallError,
  createMcpHub,
  type CreateMcpHubOptions,
  type McpClientFactory,
  type McpHub,
  type McpHubLogger,
  type McpHubTimers,
} from '../../../src/mcp/hub';
import {
  startTestMcpServer,
  type TestMcpServer,
  type TestMcpServerOptions,
  type TestMcpTool,
} from '../../helpers/mcp-test-server';

const hubs: McpHub[] = [];
const servers: TestMcpServer[] = [];
const tempRoots: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  for (const hub of hubs.splice(0).reverse()) await hub.close().catch(() => {});
  for (const server of servers.splice(0).reverse()) await server.close().catch(() => {});
  for (const root of tempRoots.splice(0).reverse()) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

async function pluginRoot(name: string, mcpServers: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mcp-hub-plugin-'));
  tempRoots.push(root);
  await mkdir(join(root, '.codex-plugin'));
  await writeFile(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({
    name, version: '1.0.0', description: 'hub fixture', mcpServers,
  }));
  return root;
}

async function startServer(options: TestMcpServerOptions = {}): Promise<TestMcpServer> {
  const server = await startTestMcpServer(options);
  servers.push(server);
  return server;
}

type HubMcpConfig = Omit<McpConfig, 'enabled'> & { enabled?: boolean };

function createHub(catalog: PluginCatalog, mcp: HubMcpConfig | undefined, options: Partial<CreateMcpHubOptions> = {}): McpHub {
  const normalized: McpConfig | undefined = mcp === undefined ? undefined : { enabled: mcp.enabled ?? true, servers: mcp.servers };
  const hub = createMcpHub({ catalog, mcp: normalized, ...options });
  hubs.push(hub);
  return hub;
}

function logSink(): { entries: Array<{ event: string; fields: Record<string, unknown> }>; logger: McpHubLogger } {
  const entries: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const logger: McpHubLogger = {
    info: (event, fields = {}) => { entries.push({ event, fields }); },
  };
  return { entries, logger };
}

interface ManualClock {
  timers: McpHubTimers;
  advance(ms: number): Promise<void>;
  pendingDelays(): number[];
  now(): number;
}

function manualClock(): ManualClock {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { due: number; callback: () => void }>();
  const api: McpHubTimers = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const id = nextId++;
      timers.set(id, { due: now + Math.max(0, ms), callback });
      return id;
    },
    clearTimeout: (handle) => { timers.delete(handle as number); },
  };
  const advance = async (ms: number): Promise<void> => {
    const target = now + ms;
    for (;;) {
      let nextIdEntry: number | undefined;
      let nextEntry: { due: number; callback: () => void } | undefined;
      for (const [id, entry] of timers) {
        if (entry.due <= target && (
          !nextEntry || entry.due < nextEntry.due || (entry.due === nextEntry.due && id < (nextIdEntry ?? Infinity))
        )) {
          nextEntry = entry;
          nextIdEntry = id;
        }
      }
      if (!nextEntry || nextIdEntry === undefined) break;
      now = Math.max(now, nextEntry.due);
      timers.delete(nextIdEntry);
      nextEntry.callback();
      await new Promise(resolve => setImmediate(resolve));
    }
    now = target;
    await new Promise(resolve => setImmediate(resolve));
  };
  return {
    timers: api,
    advance,
    pendingDelays: () => [...timers.values()].map(timer => timer.due - now).sort((a, b) => a - b),
    now: () => now,
  };
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function exposedName(hub: McpHub, upstreamName: string): string {
  const match = hub.listExposedTools().find(tool => tool.name.endsWith('__' + upstreamName.toLowerCase().replace(/[^a-z0-9_-]/g, '_')));
  if (!match) throw new Error('missing exposed tool for ' + upstreamName + ': ' + JSON.stringify(hub.listExposedTools().map(t => t.name)));
  return match.name;
}

describe('MCP hub', () => {
  it('binds declarations to profile switches, credentials and reports unbound, disabled and credential-missing servers', async () => {
    const srv = await startServer({ tools: [{ name: 'ping' }] });
    const root = await pluginRoot('alpha', {
      open: { transport: 'streamable-http', url: srv.url + '/open' },
      needs: { transport: 'streamable-http', url: srv.url + '/needs', auth: { type: 'bearer' } },
      missing: { transport: 'streamable-http', url: srv.url + '/missing', auth: { type: 'bearer' } },
      off: { transport: 'streamable-http', url: srv.url + '/off' },
      unbound: { transport: 'streamable-http', url: srv.url + '/unbound' },
    });
    const catalog = await PluginCatalog.load([root]);
    const sink = logSink();
    const hub = createHub(catalog, {
      enabled: true,
      servers: {
        'alpha:open': { enabled: true, auth: 'ignored-secret-sentinel' },
        'alpha:needs': { enabled: true, auth: 'BearerSecretSentinel' },
        'alpha:missing': { enabled: true },
        'alpha:off': { enabled: false },
      },
    }, { logger: sink.logger });

    expect(hub.openRunEndpoint()).toBeUndefined();
    expect(hub.status().map(entry => entry.id)).toEqual(['alpha:missing', 'alpha:needs', 'alpha:off', 'alpha:open', 'alpha:unbound']);
    await waitFor(() => hub.status().filter(entry => entry.state === 'connected').length === 2, 5000, 'two connected servers');
    const byId = new Map(hub.status().map(entry => [entry.id, entry]));
    expect(byId.get('alpha:open')).toMatchObject({ state: 'connected', toolCount: 1 });
    expect(byId.get('alpha:needs')).toMatchObject({ state: 'connected', toolCount: 1 });
    expect(byId.get('alpha:missing')).toMatchObject({ state: 'credential-missing', toolCount: 0 });
    expect(byId.get('alpha:off')).toMatchObject({ state: 'disabled', reason: 'server-disabled', toolCount: 0 });
    expect(byId.get('alpha:unbound')).toMatchObject({ state: 'disabled', reason: 'unbound', toolCount: 0 });

    const initializePaths = srv.requests.filter(request => request.rpcMethod === 'initialize').map(request => request.path);
    expect(initializePaths).toContain('/mcp/open');
    expect(initializePaths).toContain('/mcp/needs');
    expect(initializePaths).not.toContain('/mcp/missing');
    expect(initializePaths).not.toContain('/mcp/off');
    expect(initializePaths).not.toContain('/mcp/unbound');
    expect(srv.requests.find(request => request.path === '/mcp/open' && request.rpcMethod === 'initialize')?.headers.authorization).toBeUndefined();
    expect(srv.requests.find(request => request.path === '/mcp/needs' && request.rpcMethod === 'initialize')?.headers.authorization).toBe('Bearer BearerSecretSentinel');

    const statusText = JSON.stringify(hub.status());
    expect(statusText).not.toContain('BearerSecretSentinel');
    expect(statusText).not.toContain('ignored-secret-sentinel');
    expect(statusText).not.toContain('127.0.0.1');
    const missingLogs = sink.entries.filter(entry => entry.fields.server === 'alpha:missing');
    expect(missingLogs).toHaveLength(1);
    expect(missingLogs[0]?.fields).toMatchObject({ state: 'credential-missing' });
    const logText = JSON.stringify(sink.entries);
    expect(logText).not.toContain('BearerSecretSentinel');
    expect(logText).not.toContain('ignored-secret-sentinel');
    expect(logText).not.toContain('127.0.0.1');
  });

  it('treats mcp.enabled false as a global kill switch and ignores conflicted plugin declarations', async () => {
    const srv = await startServer({ tools: [{ name: 'ping' }] });
    const solo = await pluginRoot('solo', { drive: { transport: 'streamable-http', url: srv.url + '/solo' } });
    const dupeA = await pluginRoot('dupe', { drive: { transport: 'streamable-http', url: srv.url + '/dupe-a' } });
    const dupeB = await pluginRoot('dupe', { drive: { transport: 'streamable-http', url: srv.url + '/dupe-b' } });
    const catalog = await PluginCatalog.load([solo, dupeA, dupeB]);
    let factoryCalls = 0;
    const hub = createHub(catalog, {
      enabled: false,
      servers: { 'solo:drive': { enabled: true }, 'dupe:drive': { enabled: true } },
    }, { clientFactory: () => { factoryCalls++; throw new Error('must not connect'); } });

    expect(hub.status()).toEqual([{ id: 'solo:drive', state: 'disabled', reason: 'mcp-disabled', toolCount: 0 }]);
    expect(hub.listExposedTools()).toEqual([]);
    await expect(hub.callTool('any')).rejects.toMatchObject({ code: 'mcp-unavailable' });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(factoryCalls).toBe(0);
    expect(srv.requests).toHaveLength(0);
    expect(hub.openRunEndpoint()).toBeUndefined();
  });

  it('reports unbound declarations as disabled and treats nothing bound as unavailable', async () => {
    const srv = await startServer({ tools: [{ name: 'ping' }] });
    const root = await pluginRoot('solo', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    let factoryCalls = 0;
    const hub = createHub(catalog, undefined, { clientFactory: () => { factoryCalls++; throw new Error('no connect'); } });

    expect(hub.status()).toEqual([{ id: 'solo:drive', state: 'disabled', reason: 'unbound', toolCount: 0 }]);
    expect(hub.listExposedTools()).toEqual([]);
    await expect(hub.callTool('solo__drive__ping')).rejects.toMatchObject({ code: 'mcp-unavailable' });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(factoryCalls).toBe(0);
    expect(srv.requests).toHaveLength(0);
    expect(hub.openRunEndpoint()).toBeUndefined();
  });

  it('starts background connects without throwing, retries credential failures safely and recovers on rotation', async () => {
    const srv = await startServer({ tools: [{ name: 'ping' }] });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url, auth: { type: 'bearer' } } });
    const catalog = await PluginCatalog.load([root]);
    const clock = manualClock();
    const sink = logSink();
    let resolutions = 0;
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true, auth: 'placeholder' } } }, {
      logger: sink.logger,
      timers: clock.timers,
      random: () => 0.5,
      slowRetry: { initialMs: 100, maxMs: 400 },
      resolveSecret: async () => {
        resolutions++;
        if (resolutions === 1) throw new SecretResolutionError('env-missing', 'env');
        return 'recovered-token-sentinel';
      },
    });
    expect(hub.status()[0]?.state).toBe('connecting');
    await waitFor(() => hub.status()[0]?.state === 'credential-error', 5000, 'credential-error');
    expect(hub.status()[0]).toMatchObject({ state: 'credential-error', reason: 'env-missing', toolCount: 0 });
    expect(resolutions).toBe(1);
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 75, 2000, 'slow retry scheduled');
    expect(srv.requests).toHaveLength(0);
    await clock.advance(75);
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'recovered');
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 1 });
    expect(resolutions).toBe(2);
    expect(srv.requests.filter(request => request.rpcMethod === 'initialize')).toHaveLength(1);
    expect(srv.requests.find(request => request.rpcMethod === 'initialize')?.headers.authorization).toBe('Bearer recovered-token-sentinel');
    const logText = JSON.stringify(sink.entries);
    expect(logText).not.toContain('recovered-token-sentinel');
    expect(sink.entries.filter(entry => entry.fields.server === 'alpha:drive' && entry.fields.state === 'credential-error')).toHaveLength(1);
  });

  it('maps protocol failures to the error state with slow retry and redacts raw errors', async () => {
    const clock = manualClock();
    const sink = logSink();
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp' } });
    const catalog = await PluginCatalog.load([root]);
    let factoryCalls = 0;
    const factory: McpClientFactory = () => {
      factoryCalls++;
      return {
        async connect() { throw new ProtocolError(-32603, 'protocol-boom-sentinel'); },
        async listTools() { return []; },
        async callTool() { return { content: [], isError: false }; },
        async close() {},
      };
    };
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      clientFactory: factory,
      timers: clock.timers,
      random: () => 0.5,
      slowRetry: { initialMs: 100, maxMs: 400 },
      logger: sink.logger,
    });
    await waitFor(() => hub.status()[0]?.state === 'error', 5000, 'error state');
    expect(hub.status()[0]).toMatchObject({ state: 'error', reason: 'protocol-error', toolCount: 0 });
    expect(factoryCalls).toBe(1);
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 75, 2000, 'slow retry timer');
    await clock.advance(74);
    expect(factoryCalls).toBe(1);
    await clock.advance(1);
    await waitFor(() => factoryCalls === 2, 5000, 'second attempt');
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 150, 2000, 'exponential slow retry');
    expect(JSON.stringify(hub.status())).not.toContain('protocol-boom-sentinel');
    expect(JSON.stringify(sink.entries)).not.toContain('protocol-boom-sentinel');
  });

  it('initializes, paginates tools/list, forwards metadata unchanged and allocates deterministic collision-free names', async () => {
    const longName = 'long-' + 'x'.repeat(80);
    const tools: TestMcpTool[] = [
      {
        name: 'search',
        description: 'Search files',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      { name: 'a.b', description: 'dot tool' },
      { name: 'a_b', description: 'underscore tool' },
      { name: longName, description: 'long tool' },
      { name: 'Get File/Info', description: 'mixed tool' },
    ];
    const srv = await startServer({ tools, pageSize: 2 });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const mcp: McpConfig = { enabled: true, servers: { 'alpha:drive': { enabled: true } } };
    const hub = createHub(catalog, mcp, { logger: logSink().logger });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    expect(hub.status()[0]).toMatchObject({ id: 'alpha:drive', state: 'connected', toolCount: tools.length });
    expect(srv.toolsListCount()).toBe(Math.ceil(tools.length / 2));
    expect(srv.requests.filter(request => request.rpcMethod === 'initialize')).toHaveLength(1);
    const listed = hub.listExposedTools();
    expect(listed).toHaveLength(tools.length);
    expect(new Set(listed.map(tool => tool.name)).size).toBe(listed.length);
    for (const tool of listed) {
      expect(tool.name).toMatch(/^[a-z0-9_-]{1,64}$/);
      expect(tool.name.startsWith('alpha__drive__')).toBe(true);
      expect(tool.server).toBe('alpha:drive');
    }
    const search = listed.find(tool => tool.description === 'Search files');
    expect(search).toEqual({
      name: expect.any(String),
      server: 'alpha:drive',
      description: 'Search files',
      inputSchema: tools[0]!.inputSchema,
      annotations: tools[0]!.annotations,
    });
    const dot = listed.find(tool => tool.description === 'dot tool')!;
    const underscore = listed.find(tool => tool.description === 'underscore tool')!;
    expect(dot.name).not.toBe(underscore.name);
    const long = listed.find(tool => tool.description === 'long tool')!;
    expect(long.name.length).toBeLessThanOrEqual(64);
    expect(listed.find(tool => tool.description === 'mixed tool')?.name).toMatch(/^alpha__drive__get_file_info/);
    const hub2 = createHub(catalog, mcp, { logger: logSink().logger });
    await waitFor(() => hub2.status()[0]?.state === 'connected', 5000, 'second hub connected');
    expect(hub2.listExposedTools().map(tool => [tool.name, tool.description]).sort()).toEqual(listed.map(tool => [tool.name, tool.description]).sort());
  });

  it('keeps exposed names stable when a colliding tool is removed and never reassigns its name', async () => {
    const srv = await startServer({
      tools: [
        { name: 'a.b', description: 'dot tool', handler: () => ({ content: [{ type: 'text', text: 'from-dot' }] }) },
        { name: 'a_b', description: 'underscore tool', handler: () => ({ content: [{ type: 'text', text: 'from-underscore' }] }) },
      ],
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    const nameOf = (description: string) => hub.listExposedTools().find(tool => tool.description === description)?.name;
    const dotName = nameOf('dot tool');
    const underscoreName = nameOf('underscore tool');
    expect(dotName).toBeDefined();
    expect(underscoreName).toBeDefined();
    expect(dotName).not.toBe(underscoreName);
    await waitFor(() => srv.requests.some(request => request.httpMethod === 'GET' && request.status === 200), 3000, 'sse stream open');

    srv.setTools([
      { name: 'a_b', description: 'underscore tool', handler: () => ({ content: [{ type: 'text', text: 'from-underscore' }] }) },
    ]);
    await srv.notifyToolsChanged();
    await waitFor(() => hub.listExposedTools().length === 1, 3000, 'tool removed');
    expect(hub.listExposedTools().map(tool => [tool.name, tool.description])).toEqual([[underscoreName, 'underscore tool']]);
    expect(hub.listExposedTools().find(tool => tool.name === dotName)).toBeUndefined();
    await expect(hub.callTool(dotName!, {})).rejects.toMatchObject({ code: 'unknown-tool' });
    expect((await hub.callTool(underscoreName!, {})).content).toEqual([{ type: 'text', text: 'from-underscore' }]);
  });

  it('keeps an existing tool name when a colliding tool is added and assigns a suffix to the newcomer', async () => {
    const srv = await startServer({
      tools: [
        { name: 'a_b', description: 'underscore tool', handler: () => ({ content: [{ type: 'text', text: 'from-underscore' }] }) },
      ],
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    const underscoreName = hub.listExposedTools().find(tool => tool.description === 'underscore tool')?.name;
    expect(underscoreName).toBeDefined();
    await waitFor(() => srv.requests.some(request => request.httpMethod === 'GET' && request.status === 200), 3000, 'sse stream open');

    srv.setTools([
      { name: 'a_b', description: 'underscore tool', handler: () => ({ content: [{ type: 'text', text: 'from-underscore' }] }) },
      { name: 'a.b', description: 'dot tool', handler: () => ({ content: [{ type: 'text', text: 'from-dot' }] }) },
    ]);
    await srv.notifyToolsChanged();
    await waitFor(() => hub.listExposedTools().length === 2, 3000, 'tool added');
    const listed = hub.listExposedTools();
    const underscore = listed.find(tool => tool.description === 'underscore tool');
    const dot = listed.find(tool => tool.description === 'dot tool');
    expect(underscore?.name).toBe(underscoreName);
    expect(dot?.name).toBeDefined();
    expect(dot?.name).not.toBe(underscoreName);
    expect((await hub.callTool(underscoreName!, {})).content).toEqual([{ type: 'text', text: 'from-underscore' }]);
    expect((await hub.callTool(dot!.name, {})).content).toEqual([{ type: 'text', text: 'from-dot' }]);
  });

  it('forwards tool arguments, returns content and structuredContent, and passes through tool-level isError', async () => {
    const srv = await startServer({
      tools: [
        {
          name: 'echo',
          handler: args => ({
            content: [{ type: 'text', text: 'echo:' + String(args.text) }],
            structuredContent: { echoed: args.text },
          }),
        },
        { name: 'fail', handler: () => ({ content: [{ type: 'text', text: 'tool-failure: result-sentinel' }], isError: true }) },
      ],
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const sink = logSink();
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, { logger: sink.logger });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    const echoName = exposedName(hub, 'echo');
    const failName = exposedName(hub, 'fail');
    const argSentinel = 'ARG-SENTINEL-text';
    const result = await hub.callTool(echoName, { text: argSentinel });
    expect(result).toEqual({
      content: [{ type: 'text', text: 'echo:' + argSentinel }],
      isError: false,
      structuredContent: { echoed: argSentinel },
    });
    expect(srv.toolCalls[0]).toMatchObject({ name: 'echo', arguments: { text: argSentinel } });
    const failed = await hub.callTool(failName, {});
    expect(failed.isError).toBe(true);
    expect(failed.content).toEqual([{ type: 'text', text: 'tool-failure: result-sentinel' }]);
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 2 });
    await expect(hub.callTool('alpha__drive__missing', {})).rejects.toMatchObject({ code: 'unknown-tool' });
    await expect(hub.callTool(echoName, null as unknown as Record<string, unknown>)).rejects.toMatchObject({ code: 'invalid-params' });
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 2 });
    const logText = JSON.stringify(sink.entries);
    expect(logText).not.toContain(argSentinel);
    expect(logText).not.toContain('result-sentinel');
    expect(JSON.stringify(hub.status())).not.toContain('result-sentinel');
    expect(sink.entries.filter(entry => entry.event === 'state' && entry.fields.server === 'alpha:drive' && entry.fields.state === 'connected')).toHaveLength(1);
  });

  it('cancels an in-flight call by aborting the upstream request without dropping the server', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const srv = await startServer({
      tools: [{ name: 'slow', handler: async () => { await gate; return { content: [{ type: 'text', text: 'late' }] }; } }],
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    const controller = new AbortController();
    const call = hub.callTool(exposedName(hub, 'slow'), {}, controller.signal);
    await waitFor(() => srv.toolCalls.length === 1, 3000, 'tool call dispatched');
    const request = srv.requests.find(entry => entry.rpcMethod === 'tools/call');
    expect(request).toBeDefined();
    controller.abort();
    await expect(call).rejects.toMatchObject({ code: 'mcp-call-failed', reason: 'aborted' });
    await waitFor(() => request?.aborted === true, 3000, 'upstream request aborted');
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 1 });
    expect(hub.listExposedTools()).toHaveLength(1);
    release();
  });

  it('bounds a call timeout with a categorized failure, never replays the call and reconnects for the next one', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const srv = await startServer({
      tools: [
        { name: 'hang', handler: async () => { await gate; return { content: [{ type: 'text', text: 'too late' }] }; } },
        { name: 'echo', handler: args => ({ content: [{ type: 'text', text: 'echo:' + String(args.text) }] }) },
      ],
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const clock = manualClock();
    const sink = logSink();
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      logger: sink.logger,
      timers: clock.timers,
      random: () => 0.5,
      callTimeoutMs: 100,
      backoff: { initialMs: 100, maxMs: 400 },
    });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    const call = hub.callTool(exposedName(hub, 'hang'), {});
    const callRejection = expect(call).rejects.toMatchObject({ code: 'mcp-call-failed', reason: 'timeout' });
    await waitFor(() => srv.toolCalls.filter(item => item.name === 'hang').length === 1, 3000, 'hang dispatched');
    const request = srv.requests.find(entry => entry.rpcMethod === 'tools/call');
    await clock.advance(100);
    await callRejection;
    await waitFor(() => hub.status()[0]?.state === 'reconnecting', 3000, 'reconnecting');
    expect(hub.status()[0]).toMatchObject({ state: 'reconnecting', reason: 'timeout', toolCount: 0 });
    expect(hub.listExposedTools()).toEqual([]);
    await waitFor(() => request?.aborted === true, 3000, 'timed out upstream request aborted');
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 75, 2000, 'backoff timer');
    expect(srv.toolCalls.filter(item => item.name === 'hang')).toHaveLength(1);
    await clock.advance(75);
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'reconnected');
    expect(srv.toolCalls.filter(item => item.name === 'hang')).toHaveLength(1);
    const echoName = exposedName(hub, 'echo');
    const result = await hub.callTool(echoName, { text: 'ok' });
    expect(result.content).toEqual([{ type: 'text', text: 'echo:ok' }]);
    release();
  });

  it('re-initializes after session expiry, refreshes tools and never replays the failed call', async () => {
    const tools: TestMcpTool[] = [
      { name: 'echo', handler: args => ({ content: [{ type: 'text', text: 'echo:' + String(args.text) }] }) },
    ];
    const srv = await startServer({ tools });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const clock = manualClock();
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      logger: logSink().logger,
      timers: clock.timers,
      random: () => 0.5,
      backoff: { initialMs: 100, maxMs: 400 },
    });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    const echoName = exposedName(hub, 'echo');
    expect((await hub.callTool(echoName, { text: 'one' })).content).toEqual([{ type: 'text', text: 'echo:one' }]);
    expect(srv.toolCalls.filter(item => item.name === 'echo')).toHaveLength(1);
    srv.setTools([
      ...tools,
      { name: 'added', handler: () => ({ content: [{ type: 'text', text: 'added-result' }] }) },
    ]);
    await srv.expireSessions();
    const initializesBefore = srv.initializeCount();
    const toolsListsBefore = srv.toolsListCount();
    await expect(hub.callTool(echoName, { text: 'two' })).rejects.toMatchObject({ code: 'mcp-call-failed', reason: 'session-expired' });
    expect(srv.toolCalls.filter(item => item.name === 'echo')).toHaveLength(1);
    await waitFor(() => hub.status()[0]?.state === 'reconnecting', 3000, 'reconnecting');
    expect(hub.status()[0]).toMatchObject({ state: 'reconnecting', reason: 'session-expired', toolCount: 0 });
    expect(hub.listExposedTools()).toEqual([]);
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 0, 2000, 'immediate re-init timer');
    await clock.advance(0);
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 're-initialized');
    expect(srv.initializeCount()).toBe(initializesBefore + 1);
    expect(srv.toolsListCount()).toBe(toolsListsBefore + 1);
    expect(hub.listExposedTools().map(tool => tool.name).some(name => name.endsWith('__added'))).toBe(true);
    expect(srv.toolCalls.filter(item => item.name === 'echo')).toHaveLength(1);
    const addedName = exposedName(hub, 'added');
    expect((await hub.callTool(addedName, {})).content).toEqual([{ type: 'text', text: 'added-result' }]);
  });

  it('re-initializes when a tools refresh hits an expired session', async () => {
    let toolsListRequests = 0;
    const srv = await startServer({
      tools: [{ name: 'first', handler: () => ({ content: [{ type: 'text', text: 'first-result' }] }) }],
      authorize: ({ rpcMethod }) => {
        if (rpcMethod === 'tools/list') {
          toolsListRequests += 1;
          if (toolsListRequests === 2) return { ok: false, status: 404, body: JSON.stringify({ error: 'expired-session-sentinel' }) };
        }
        return { ok: true };
      },
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const clock = manualClock();
    const sink = logSink();
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      logger: sink.logger,
      timers: clock.timers,
      random: () => 0.5,
      backoff: { initialMs: 100, maxMs: 400 },
    });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    await waitFor(() => srv.requests.some(request => request.httpMethod === 'GET' && request.status === 200), 3000, 'sse stream open');
    srv.setTools([
      { name: 'first', handler: () => ({ content: [{ type: 'text', text: 'first-result' }] }) },
      { name: 'added', handler: () => ({ content: [{ type: 'text', text: 'added-result' }] }) },
    ]);
    await srv.notifyToolsChanged();
    await waitFor(
      () => hub.status()[0]?.state === 'reconnecting' && hub.status()[0]?.reason === 'session-expired',
      2000,
      'session expiry during refresh reconnects immediately',
    );
    expect(hub.status()[0]).toMatchObject({ state: 'reconnecting', reason: 'session-expired', toolCount: 0 });
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 0, 2000, 'immediate re-init timer');
    await clock.advance(0);
    await waitFor(() => hub.status()[0]?.state === 'connected' && hub.status()[0]?.toolCount === 2, 5000, 're-initialized after refresh expiry');
    expect(srv.initializeCount()).toBe(2);
    expect(hub.listExposedTools().some(tool => tool.name.endsWith('__added'))).toBe(true);
    const addedName = exposedName(hub, 'added');
    expect((await hub.callTool(addedName, {})).content).toEqual([{ type: 'text', text: 'added-result' }]);
    const observed = JSON.stringify({ status: hub.status(), logs: sink.entries });
    expect(observed).not.toContain('expired-session-sentinel');
  });

  it('re-resolves credentials on 401 and reconnects once with the rotated value', async () => {
    setEnv('MCP_ROTATE_TOKEN', 'stale-token-sentinel');
    const seenAuth: Array<string | undefined> = [];
    const srv = await startServer({
      tools: [{ name: 'ping' }],
      authorize: ({ headers }) => {
        const auth = headers.authorization;
        seenAuth.push(auth);
        if (auth === 'Bearer rotated-token-sentinel') return { ok: true };
        setEnv('MCP_ROTATE_TOKEN', 'rotated-token-sentinel');
        return { ok: false, status: 401, body: JSON.stringify({ error: 'unauthorized-body-sentinel' }) };
      },
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url, auth: { type: 'bearer' } } });
    const catalog = await PluginCatalog.load([root]);
    const sink = logSink();
    const hub = createHub(catalog, {
      servers: { 'alpha:drive': { enabled: true, auth: { source: 'env', id: 'MCP_ROTATE_TOKEN' } } },
    }, { logger: sink.logger });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected after rotation');
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 1 });
    const initializes = srv.requests.filter(request => request.rpcMethod === 'initialize').map(request => request.headers.authorization);
    expect(initializes).toEqual(['Bearer stale-token-sentinel', 'Bearer rotated-token-sentinel']);
    expect(JSON.stringify(hub.status())).not.toContain('stale-token-sentinel');
    expect(JSON.stringify(sink.entries)).not.toContain('stale-token-sentinel');
    expect(JSON.stringify(sink.entries)).not.toContain('unauthorized-body-sentinel');
    expect(seenAuth).toContain('Bearer stale-token-sentinel');
  });

  it('allows a fresh single auth retry after a transient reconnect failure', async () => {
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp', auth: { type: 'bearer' } } });
    const catalog = await PluginCatalog.load([root]);
    const clock = manualClock();
    let resolutions = 0;
    let attempts = 0;
    const factory: McpClientFactory = () => {
      const attempt = ++attempts;
      return {
        async connect() {
          if (attempt === 2) throw { status: 503 };
          if (attempt === 3) throw { status: 401 };
        },
        async listTools() { return [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }]; },
        async callTool() {
          if (attempt === 1) throw { status: 401 };
          return { content: [], isError: false };
        },
        async close() {},
      };
    };
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true, auth: 'ignored' } } }, {
      logger: logSink().logger,
      timers: clock.timers,
      random: () => 0.5,
      clientFactory: factory,
      resolveSecret: async () => { resolutions++; return 'token-' + resolutions; },
      backoff: { initialMs: 100, maxMs: 400 },
      slowRetry: { initialMs: 1000, maxMs: 2000 },
    });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'initial connect');
    await expect(hub.callTool(exposedName(hub, 'ping'), {})).rejects.toMatchObject({ code: 'mcp-call-failed', reason: 'http-401' });
    await waitFor(() => hub.status()[0]?.state === 'reconnecting', 3000, 'transient after auth retry');
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 75, 2000, 'backoff timer');
    await clock.advance(75);
    await waitFor(() => hub.status()[0]?.state === 'connected', 2000, 'recovered after second 401');
    expect(attempts).toBe(4);
    expect(resolutions).toBe(4);
  });

  it('enters auth-required after repeated 403s and retries with capped low-frequency jittered backoff', async () => {
    const srv = await startServer({
      tools: [{ name: 'ping' }],
      authorize: () => ({ ok: false, status: 403, body: 'forbidden-body-sentinel' }),
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url, auth: { type: 'bearer' } } });
    const catalog = await PluginCatalog.load([root]);
    const clock = manualClock();
    const sink = logSink();
    let resolutions = 0;
    const hub = createHub(catalog, {
      servers: { 'alpha:drive': { enabled: true, auth: 'ignored' } },
    }, {
      logger: sink.logger,
      timers: clock.timers,
      random: () => 0.5,
      slowRetry: { initialMs: 100, maxMs: 250 },
      resolveSecret: async () => { resolutions++; return 'bad-token-' + resolutions + '-sentinel'; },
    });
    await waitFor(() => hub.status()[0]?.state === 'auth-required', 5000, 'auth-required');
    expect(hub.status()[0]).toMatchObject({ state: 'auth-required', reason: 'http-403', toolCount: 0 });
    expect(resolutions).toBe(2);
    expect(srv.requests.filter(request => request.rpcMethod === 'initialize')).toHaveLength(2);
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 75, 2000, 'first auth retry delay');
    await clock.advance(75);
    await waitFor(() => srv.requests.filter(request => request.rpcMethod === 'initialize').length === 3, 5000, 'third attempt');
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 150, 2000, 'second auth retry delay');
    expect(resolutions).toBe(3);
    await clock.advance(150);
    await waitFor(() => srv.requests.filter(request => request.rpcMethod === 'initialize').length === 4, 5000, 'fourth attempt');
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 188, 2000, 'capped auth retry delay');
    expect(resolutions).toBe(4);
    expect(hub.status()[0]).toMatchObject({ state: 'auth-required', reason: 'http-403' });
    const authStateLogs = sink.entries.filter(entry => entry.fields.server === 'alpha:drive' && entry.fields.state === 'auth-required');
    expect(authStateLogs).toHaveLength(1);
    const text = JSON.stringify(sink.entries) + JSON.stringify(hub.status());
    expect(text).not.toContain('bad-token');
    expect(text).not.toContain('forbidden-body-sentinel');
  });

  it('enters reconnecting on transient failures with jittered exponential backoff and recovers', async () => {
    let attempts = 0;
    const srv = await startServer({
      tools: [{ name: 'ping' }],
      authorize: ({ rpcMethod }) => {
        if (rpcMethod !== 'initialize') return { ok: true };
        attempts++;
        if (attempts === 1) return { ok: false, status: 503, body: 'unavailable-body-sentinel' };
        if (attempts === 2) return { ok: false, status: 503, body: 'unavailable-body-sentinel' };
        if (attempts === 3) return { ok: false, status: 429, body: 'rate-limit-body-sentinel' };
        return { ok: true };
      },
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const clock = manualClock();
    const sink = logSink();
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      logger: sink.logger,
      timers: clock.timers,
      random: () => 0.5,
      backoff: { initialMs: 100, maxMs: 250 },
    });
    await waitFor(() => hub.status()[0]?.state === 'reconnecting', 5000, 'reconnecting');
    expect(hub.status()[0]).toMatchObject({ state: 'reconnecting', reason: 'http-5xx', toolCount: 0 });
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 75, 2000, 'first backoff delay');
    expect(sink.entries.filter(entry => entry.fields.server === 'alpha:drive' && entry.fields.state === 'reconnecting')).toHaveLength(1);
    await clock.advance(75);
    await waitFor(() => attempts === 2, 5000, 'second attempt');
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 150, 2000, 'second backoff delay');
    expect(hub.status()[0]).toMatchObject({ state: 'reconnecting', reason: 'http-5xx' });
    expect(sink.entries.filter(entry => entry.fields.server === 'alpha:drive' && entry.fields.state === 'reconnecting' && entry.fields.reason === 'http-5xx')).toHaveLength(1);
    await clock.advance(150);
    await waitFor(() => attempts === 3, 5000, 'third attempt');
    await waitFor(() => hub.status()[0]?.reason === 'http-429', 3000, 'rate limited reason');
    await waitFor(() => clock.pendingDelays().length === 1 && clock.pendingDelays()[0] === 188, 2000, 'capped backoff delay');
    await clock.advance(188);
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'recovered');
    expect(attempts).toBe(4);
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 1 });
    expect(clock.pendingDelays()).toEqual([]);
    const text = JSON.stringify(sink.entries);
    expect(text).not.toContain('unavailable-body-sentinel');
    expect(text).not.toContain('rate-limit-body-sentinel');
  });

  it('refreshes exposed tools when the server emits notifications/tools/list_changed', async () => {
    const srv = await startServer({ tools: [{ name: 'first' }] });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    expect(hub.listExposedTools()).toHaveLength(1);
    await waitFor(() => srv.requests.some(request => request.httpMethod === 'GET' && request.status === 200), 3000, 'sse stream open');
    srv.setTools([{ name: 'first' }, { name: 'second' }]);
    await srv.notifyToolsChanged();
    await waitFor(() => hub.listExposedTools().length === 2, 3000, 'tools refreshed');
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 2 });
    expect(srv.toolsListCount()).toBe(2);
  });

  it('treats notification stream loss as unhealthy, keeps POST calls working, and reconnects to refresh tools', async () => {
    let getFailuresRemaining = 0;
    const srv = await startServer({
      tools: [{ name: 'first', handler: () => ({ content: [{ type: 'text', text: 'first-ok' }] }) }],
      authorize: ({ httpMethod }) => {
        if (httpMethod === 'GET' && getFailuresRemaining > 0) {
          getFailuresRemaining -= 1;
          return { ok: false, status: 503, body: 'stream-unavailable-sentinel' };
        }
        return { ok: true };
      },
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const sink = logSink();
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      logger: sink.logger,
      backoff: { initialMs: 20, maxMs: 50 },
      random: () => 0.5,
    });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    await waitFor(() => srv.requests.some(request => request.httpMethod === 'GET' && request.status === 200), 3000, 'sse stream open');
    const firstTool = exposedName(hub, 'first');
    srv.setTools([
      { name: 'first', handler: () => ({ content: [{ type: 'text', text: 'first-ok' }] }) },
      { name: 'second', handler: () => ({ content: [{ type: 'text', text: 'second-ok' }] }) },
    ]);
    getFailuresRemaining = 2;
    expect(srv.dropEventStreams()).toBeGreaterThanOrEqual(1);
    // POST remains functional while the notification GET stream is down.
    expect((await hub.callTool(firstTool, {})).content).toEqual([{ type: 'text', text: 'first-ok' }]);
    await waitFor(
      () => hub.status()[0]?.state === 'reconnecting' && hub.status()[0]?.reason === 'notification-stream',
      5000,
      'notification stream loss reported',
    );
    expect(hub.status()[0]).toMatchObject({ state: 'reconnecting', reason: 'notification-stream', toolCount: 0 });
    await waitFor(
      () => hub.status()[0]?.state === 'connected' && hub.status()[0]?.toolCount === 2,
      5000,
      'reconnected with refreshed tools',
    );
    expect(srv.requests.filter(request => request.httpMethod === 'GET' && request.status === 503)).toHaveLength(2);
    expect(srv.initializeCount()).toBeGreaterThanOrEqual(2);
    expect(srv.toolsListCount()).toBeGreaterThanOrEqual(2);
    expect(hub.listExposedTools().some(tool => tool.name.endsWith('__second'))).toBe(true);
    expect(sink.entries.filter(entry => entry.fields.server === 'alpha:drive'
      && entry.fields.state === 'reconnecting' && entry.fields.reason === 'notification-stream')).toHaveLength(1);
    expect(JSON.stringify(sink.entries)).not.toContain('stream-unavailable-sentinel');
  });

  it('moves to the error state when a tools refresh fails unexpectedly', async () => {
    let trigger!: () => void;
    let lists = 0;
    const factory: McpClientFactory = () => ({
      async connect() {},
      async listTools() {
        lists += 1;
        if (lists === 1) return [{ name: 'first', inputSchema: { type: 'object', properties: {} } }];
        return undefined as never;
      },
      async callTool() { return { content: [], isError: false }; },
      async close() {},
      onToolsChanged(handler) { trigger = handler; },
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp' } });
    const catalog = await PluginCatalog.load([root]);
    const sink = logSink();
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      clientFactory: factory,
      logger: sink.logger,
    });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'fake client connected');
    expect(hub.listExposedTools()).toHaveLength(1);
    trigger();
    await waitFor(
      () => hub.status()[0]?.state === 'error' && hub.status()[0]?.reason === 'unexpected',
      2000,
      'unexpected refresh failure surfaced',
    );
    expect(hub.status()[0]).toMatchObject({ state: 'error', reason: 'unexpected', toolCount: 0 });
    expect(hub.listExposedTools()).toEqual([]);
    expect(sink.entries.some(entry => entry.fields.state === 'error' && entry.fields.reason === 'unexpected')).toBe(true);
  });

  it('moves to the error state when an attempt fails unexpectedly after connecting', async () => {
    const factory: McpClientFactory = () => ({
      async connect() {},
      async listTools() { return [{ name: 'first', inputSchema: { type: 'object', properties: {} } }]; },
      async callTool() { return { content: [], isError: false }; },
      async close() {},
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp' } });
    const catalog = await PluginCatalog.load([root]);
    const logger: McpHubLogger = {
      info(event, fields = {}) {
        if (event === 'state' && fields.state === 'connected') throw new Error('synthetic logger failure');
      },
    };
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, {
      clientFactory: factory,
      logger,
    });
    await waitFor(
      () => hub.status()[0]?.state === 'error' && hub.status()[0]?.reason === 'unexpected',
      2000,
      'unexpected attempt failure surfaced',
    );
    expect(hub.status()[0]).toMatchObject({ state: 'error', reason: 'unexpected', toolCount: 0 });
    expect(hub.listExposedTools()).toEqual([]);
  });

  it('closes idempotently, aborts in-flight calls, clears tools and bounds hanging client closes', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const srv = await startServer({
      tools: [{ name: 'hang', handler: async () => { await gate; return { content: [{ type: 'text', text: 'late' }] }; } }],
    });
    const root = await pluginRoot('alpha', { drive: { transport: 'streamable-http', url: srv.url } });
    const catalog = await PluginCatalog.load([root]);
    const hub = createHub(catalog, { servers: { 'alpha:drive': { enabled: true } } }, { callTimeoutMs: 10_000 });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    const call = hub.callTool(exposedName(hub, 'hang'), {});
    const callRejection = expect(call).rejects.toMatchObject({ code: 'mcp-unavailable' });
    await waitFor(() => srv.toolCalls.length === 1, 3000, 'call dispatched');
    const request = srv.requests.find(entry => entry.rpcMethod === 'tools/call');
    const closeA = hub.close();
    const closeB = hub.close();
    await Promise.all([closeA, closeB]);
    await callRejection;
    await waitFor(() => request?.aborted === true, 3000, 'upstream request aborted on close');
    expect(hub.listExposedTools()).toEqual([]);
    await expect(hub.callTool('whatever', {})).rejects.toMatchObject({ code: 'mcp-unavailable' });
    release();

    const root2 = await pluginRoot('beta', { drive: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp' } });
    const catalog2 = await PluginCatalog.load([root2]);
    const hangingFactory: McpClientFactory = () => ({
      async connect() {},
      async listTools() { return [{ name: 't', inputSchema: { type: 'object', properties: {} } }]; },
      async callTool() { return { content: [], isError: false }; },
      close() { return new Promise<void>(() => {}); },
    });
    const hub2 = createHub(catalog2, { servers: { 'beta:drive': { enabled: true } } }, {
      clientFactory: hangingFactory,
      closeTimeoutMs: 25,
      logger: logSink().logger,
    });
    await waitFor(() => hub2.status()[0]?.state === 'connected', 5000, 'fake client connected');
    const started = Date.now();
    await hub2.close();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('never leaks credentials, headers, URLs, arguments or results into logs, status or errors', async () => {
    const credentialSentinel = 'CRED-SENTINEL-12345';
    const argSentinel = 'ARG-SENTINEL-12345';
    const resultSentinel = 'RESULT-SENTINEL-12345';
    const structuredSentinel = 'STRUCTURED-SENTINEL-12345';
    const upstreamErrorSentinel = 'UPSTREAM-BODY-SENTINEL-12345';
    const headerName = 'X-Api-Key';
    const srv = await startServer({
      tools: [
        {
          name: 'leak',
          handler: args => ({
            content: [{ type: 'text', text: resultSentinel + ':' + JSON.stringify(args) }],
            structuredContent: { secret: structuredSentinel },
          }),
        },
        { name: 'boom', handler: () => { throw new ProtocolError(-32603, upstreamErrorSentinel); } },
      ],
    });
    const root = await pluginRoot('alpha', {
      drive: {
        transport: 'streamable-http',
        url: srv.url,
        auth: { type: 'header', headerName, prefix: 'Key ' },
      },
    });
    const catalog = await PluginCatalog.load([root]);
    const sink = logSink();
    const hub = createHub(catalog, {
      servers: { 'alpha:drive': { enabled: true, auth: credentialSentinel } },
    }, { logger: sink.logger });
    await waitFor(() => hub.status()[0]?.state === 'connected', 5000, 'connected');
    expect(srv.requests.find(request => request.rpcMethod === 'initialize')?.headers['x-api-key']).toBe('Key ' + credentialSentinel);
    const leakName = exposedName(hub, 'leak');
    const leaked = await hub.callTool(leakName, { value: argSentinel });
    expect(JSON.stringify(leaked)).toContain(resultSentinel);
    expect(JSON.stringify(leaked)).toContain(structuredSentinel);
    const boomName = exposedName(hub, 'boom');
    const failure = await hub.callTool(boomName, { value: argSentinel }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(McpCallError);
    expect(failure).toMatchObject({ code: 'mcp-call-failed', reason: 'protocol-error' });
    expect(hub.status()[0]).toMatchObject({ state: 'connected', toolCount: 2 });
    const statusText = JSON.stringify(hub.status());
    const logText = JSON.stringify(sink.entries);
    const errorText = JSON.stringify({
      name: (failure as McpCallError).name,
      message: (failure as McpCallError).message,
      code: (failure as McpCallError).code,
      reason: (failure as McpCallError).reason,
      server: (failure as McpCallError).server,
      stack: (failure as Error).stack,
    });
    for (const forbidden of [
      credentialSentinel, argSentinel, resultSentinel, structuredSentinel, upstreamErrorSentinel, headerName, '127.0.0.1', srv.url,
    ]) {
      expect(statusText).not.toContain(forbidden);
      expect(logText).not.toContain(forbidden);
      expect(errorText).not.toContain(forbidden);
    }
    for (const entry of sink.entries) {
      for (const key of Object.keys(entry.fields)) {
        expect(['server', 'state', 'reason', 'toolCount', 'tool', 'durationMs']).toContain(key);
      }
    }
  });
});
