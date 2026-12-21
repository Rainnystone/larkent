import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { NormalizedMessage } from '@larksuite/channel';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { AgentAdapter, AgentEvent, AgentRunOptions } from '../../../src/agent/types';
import { AutomationsStore } from '../../../src/automations/store';
import { formatFireKey } from '../../../src/automations/schedule';
import { TurnJournal } from '../../../src/bot/turn-journal';
import { createDefaultProfileConfig, type McpConfig } from '../../../src/config/profile-schema';
import { PluginCatalog } from '../../../src/plugins/catalog';
import { SessionStore } from '../../../src/session/store';
import { WorkspaceStore } from '../../../src/workspace/store';
import { buildToolProcess } from '../../helpers/bridge-tool-process';
import { startTestMcpServer, type TestMcpServer, type TestMcpServerOptions } from '../../helpers/mcp-test-server';
import { writeMcpPlugin } from '../../helpers/mcp-plugin';
import { createRecordingLarkChannel } from '../../helpers/recording-lark-channel';
import { createTmpProfile } from '../../helpers/tmp-profile';

const sdk = vi.hoisted(() => ({ channel: undefined as ReturnType<typeof createRecordingLarkChannel> | undefined }));
vi.mock('@larksuite/channel', async (original) => ({
  ...await original<typeof import('@larksuite/channel')>(),
  createLarkChannel: () => sdk.channel,
}));
import { startChannel } from '../../../src/bot/channel';

const NOW = Date.parse('2026-10-19T00:00:00Z');
const EFFECT_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 20_000;
const TEST_TIMEOUT_MS = process.platform === 'win32' ? 180_000 : 60_000;
let client: Awaited<ReturnType<typeof buildToolProcess>>;
const cleanup: Array<() => Promise<unknown>> = [];

beforeAll(async () => { client = await buildToolProcess(); }, process.platform === 'win32' ? 120_000 : 30_000);
afterAll(async () => { await client.cleanup(); });
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  sdk.channel = undefined;
  vi.restoreAllMocks();
});

async function createFixture(options: { mcp?: McpConfig; authorize?: TestMcpServerOptions['authorize'] } = {}) {
  const tmp = await createTmpProfile('mcp-bridge-'); cleanup.push(tmp.cleanup);
  const server: TestMcpServer = await startTestMcpServer({
    ...(options.authorize ? { authorize: options.authorize } : {}),
    tools: [{
      name: 'echo',
      description: 'Echo synthetic input',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      handler: (args) => ({
        content: [{ type: 'text', text: 'mcp-echo:' + String(args.text) }],
        isError: false,
        structuredContent: { echoed: args.text },
      }),
    }, {
      name: 'slow',
      description: 'Slow synthetic tool',
      inputSchema: { type: 'object', properties: { delayMs: { type: 'number' } }, required: ['delayMs'] },
      handler: async (args) => {
        await new Promise(resolve => setTimeout(resolve, Number(args.delayMs)));
        return { content: [{ type: 'text', text: 'mcp-slow:' + String(args.delayMs) }], isError: false };
      },
    }],
  });
  cleanup.push(() => server.close());
  const pluginRoot = join(tmp.root, 'mcp plugin & fixture');
  await writeMcpPlugin(pluginRoot, { echo: { transport: 'streamable-http', url: server.url } }, { name: 'fixture-mcp' });
  await writeFile(join(tmp.root, 'plugins.json'), JSON.stringify({ schemaVersion: 1, packages: [pluginRoot] }));
  let now = NOW;
  const clock = () => now;
  const cfg = createDefaultProfileConfig({
    agentKind: 'codex',
    codex: { binaryPath: '/synthetic/codex', inheritCodexHome: false },
    accounts: { app: { id: 'cli_synthetic', secret: 'synthetic', tenant: 'feishu' } },
    access: { allowedUsers: ['ou_synthetic', 'ou_other'], allowedChats: ['oc_synthetic'] },
    preferences: { requireMentionInGroup: true, messageReply: 'text', messageReplyMigrated: true, cotMessages: 'off' },
  });
  cfg.automations = { enabled: true, agentTasks: true, timezone: 'UTC' };
  cfg.workspaces.default = tmp.workspace;
  if (options.mcp) cfg.mcp = options.mcp;
  const journal = new TurnJournal(join(tmp.profile, 'journal.json'), { now: clock });
  await journal.load();
  const store = new AutomationsStore({
    journal,
    path: join(tmp.profile, 'automations.json'),
    logPath: join(tmp.profile, 'automations.log'),
    statusPath: join(tmp.profile, 'status.json'),
    now: clock,
  });
  await store.load();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const channel = createRecordingLarkChannel({
    chats: [{ id: 'oc_synthetic', name: 'Synthetic' }],
    chatMode: 'group',
    botIdentity: { openId: 'ou_bot', name: 'Synthetic Bot' },
  });
  sdk.channel = channel;
  async function start(agent: AgentAdapter) {
    const bridge = await startChannel({
      cfg,
      agent,
      sessions,
      automations: store,
      journal,
      workspaces,
      now: clock,
      probe: async () => true,
      appPaths: {
        mediaDir: join(tmp.profile, 'media'),
        secretsFile: join(tmp.profile, 'secrets.enc'),
        keystoreSaltFile: join(tmp.profile, 'salt'),
      },
      controls: {
        profile: 'synthetic',
        profileConfig: cfg,
        cfg,
        botOwnerId: 'ou_synthetic',
        ownerRefreshState: 'ok',
        async refreshOwner() {},
        async restart() {},
        async exit() {},
        configPath: join(tmp.root, 'config.json'),
        processId: 'synthetic-mcp',
      },
    });
    let disconnected = false;
    cleanup.push(async () => { if (!disconnected) await bridge.disconnect(); });
    return {
      bridge,
      async disconnect() {
        if (disconnected) return;
        disconnected = true;
        await bridge.disconnect();
      },
    };
  }
  return {
    tmp, server, cfg, journal, store, channel, start,
    setNow(value: number) { now = value; },
  };
}

function mcpAgent(onRun: (opts: AgentRunOptions) => Promise<void>, onError: (error: unknown) => void): AgentAdapter {
  return {
    id: 'codex',
    displayName: 'Controlled MCP agent',
    isAvailable: async () => true,
    run(opts) {
      return {
        runId: opts.runId,
        stop: async () => {},
        waitForExit: async () => true,
        events: (async function* (): AsyncIterable<AgentEvent> {
          try {
            await onRun(opts);
            yield { type: 'text', delta: 'mcp turn complete' };
          } catch (err) {
            onError(err);
            yield { type: 'text', delta: 'mcp turn failed' };
          }
          yield { type: 'done', terminationReason: 'normal' };
        })(),
      };
    },
  };
}

function toolEnvOf(opts: AgentRunOptions): NodeJS.ProcessEnv {
  const env = (opts as AgentRunOptions & { toolEnv?: NodeJS.ProcessEnv }).toolEnv;
  expect(env?.LARK_BRIDGE_TOOL_ENDPOINT).toMatch(/^http:\/\/127\.0\.0\.1:/);
  return env!;
}

async function callTool(env: NodeJS.ProcessEnv, operation: string, params: Record<string, unknown> = {}) {
  const child = await client.call({ version: 1, operation, params }, env);
  expect(child.code).toBe(0);
  expect(child.stderr).toBe('');
  return JSON.parse(child.stdout);
}

function instructionsOf(prompt: string): string[] {
  const match = /<bridge_instructions>\n(.*?)\n<\/bridge_instructions>/s.exec(prompt);
  if (!match) throw new Error('missing bridge_instructions prompt block');
  return JSON.parse(match[1]!) as string[];
}

function sendIm(channel: ReturnType<typeof createRecordingLarkChannel>, content: string) {
  return channel.handlers.message?.({
    messageId: 'om_mcp_im', content, chatId: 'oc_synthetic', chatType: 'group',
    senderId: 'ou_synthetic', senderName: 'Synthetic', rawContentType: 'text', resources: [],
    mentionedBot: true, createTime: NOW, raw: { sender: { sender_type: 'user' } },
  } as unknown as NormalizedMessage);
}

it('runs an IM MCP discover-then-call round trip and closes the hub with the profile channel', { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await createFixture({ mcp: { enabled: true, servers: { 'fixture-mcp:echo': { enabled: true } } } });
  let error: unknown;
  let prompt = '';
  let toolName = '';
  let toolEnv: NodeJS.ProcessEnv = {};
  const agent = mcpAgent(async (opts) => {
    prompt = opts.prompt;
    const env = toolEnvOf(opts);
    toolEnv = env;
    const forged = await client.call({ version: 1, operation: 'mcp.list' }, { ...env, LARK_BRIDGE_TOOL_TOKEN: 'forged-token' });
    expect(JSON.parse(forged.stdout)).toMatchObject({ category: 'unauthorized', code: 'invalid-run-credential' });
    const listed = await callTool(env, 'mcp.list');
    expect(listed).toMatchObject({ version: 1, category: 'ok', code: 'tools' });
    const tool = listed.data.tools.find((entry: { server: string }) => entry.server === 'fixture-mcp:echo');
    expect(tool).toMatchObject({
      server: 'fixture-mcp:echo',
      description: 'Echo synthetic input',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    });
    toolName = tool.name;
    expect(toolName).toMatch(/^[a-z0-9_-]+$/);
    const result = await callTool(env, 'mcp.call', { tool: toolName, arguments: { text: 'from-im' } });
    expect(result).toMatchObject({
      version: 1, category: 'ok', code: 'result',
      data: { isError: false, content: [{ type: 'text', text: 'mcp-echo:from-im' }], structuredContent: { echoed: 'from-im' } },
    });
  }, (err) => { error = err; });
  const { disconnect } = await fixture.start(agent);
  await sendIm(fixture.channel, 'Use the MCP tool');
  await vi.waitFor(() => expect(fixture.channel.sent.some(row => JSON.stringify(row.content).includes('mcp turn complete')) || error).toBeTruthy(), { timeout: EFFECT_TIMEOUT_MS });
  if (error) throw error;
  expect(toolName).not.toBe('');
  expect(prompt).toContain('mcp.list');
  expect(prompt).toContain('mcp.call');
  expect(prompt).not.toContain(toolName);
  expect(fixture.server.toolCalls).toContainEqual(expect.objectContaining({ name: 'echo', arguments: { text: 'from-im' } }));
  const stale = await client.call({ version: 1, operation: 'mcp.list' }, toolEnv);
  expect(JSON.parse(stale.stdout)).toMatchObject({ category: 'unavailable', code: 'run-connection-closed' });
  await vi.waitFor(() => expect(fixture.server.requests.some(request => request.httpMethod === 'GET')).toBe(true), { timeout: 10_000 });
  const sseRequests = fixture.server.requests.filter(request => request.httpMethod === 'GET');
  expect(sseRequests.every(request => request.aborted)).toBe(false);
  await disconnect();
  // Closing the hub terminates the upstream session with DELETE; the server
  // ends the notification stream normally instead of leaving it aborted.
  await vi.waitFor(() => expect(fixture.server.requests.some(request => request.httpMethod === 'DELETE' && request.status === 200)).toBe(true), { timeout: 10_000 });
  expect(sseRequests.every(request => request.aborted)).toBe(false);
});

it('allows an MCP call to run longer than the generic 10-second tool budget', { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await createFixture({ mcp: { enabled: true, servers: { 'fixture-mcp:echo': { enabled: true } } } });
  let error: unknown;
  let result: any;
  let elapsedMs = 0;
  const agent = mcpAgent(async (opts) => {
    const env = toolEnvOf(opts);
    expect(env.LARK_BRIDGE_TOOL_TIMEOUT_MS).toBeUndefined();
    const listed = await callTool(env, 'mcp.list');
    const tool = listed.data.tools.find((entry: { description?: string }) => entry.description === 'Slow synthetic tool');
    expect(tool).toBeDefined();
    const started = Date.now();
    result = await callTool(env, 'mcp.call', { tool: tool.name, arguments: { delayMs: 11_000 } });
    elapsedMs = Date.now() - started;
  }, (err) => { error = err; });
  const { disconnect } = await fixture.start(agent);
  await sendIm(fixture.channel, 'Run the slow MCP tool');
  await vi.waitFor(() => expect(fixture.channel.sent.some(row => JSON.stringify(row.content).includes('mcp turn complete')) || error).toBeTruthy(), { timeout: EFFECT_TIMEOUT_MS + 15_000 });
  if (error) throw error;
  expect(elapsedMs).toBeGreaterThanOrEqual(10_500);
  expect(result).toMatchObject({
    version: 1, category: 'ok', code: 'result',
    data: { isError: false, content: [{ type: 'text', text: 'mcp-slow:11000' }] },
  });
  expect(fixture.server.toolCalls).toContainEqual(expect.objectContaining({ name: 'slow', arguments: { delayMs: 11_000 } }));
  await disconnect();
});

it('carries the MCP accessor into scheduled automation agent fires', { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await createFixture({ mcp: { enabled: true, servers: { 'fixture-mcp:echo': { enabled: true } } } });
  const fireAt = NOW + 3_600_000;
  const item = await fixture.store.create({
    taskType: 'agent',
    schedule: { kind: 'interval' as const, timezone: 'UTC', everyMs: 3_600_000, startAt: NOW, endAt: NOW + 86_400_000 },
    startAt: NOW,
    nextFireAt: fireAt,
    timezone: 'UTC',
    chatId: 'oc_synthetic',
    createdBy: 'ou_synthetic',
    name: 'MCP scheduled task',
    taskText: 'Run the MCP task',
    cwd: fixture.tmp.workspace,
  });
  let error: unknown;
  let prompt = '';
  let toolName = '';
  const agent = mcpAgent(async (opts) => {
    prompt = opts.prompt;
    const env = toolEnvOf(opts);
    const listed = await callTool(env, 'mcp.list');
    expect(listed).toMatchObject({ version: 1, category: 'ok', code: 'tools' });
    const tool = listed.data.tools.find((entry: { server: string }) => entry.server === 'fixture-mcp:echo');
    toolName = tool.name;
    const result = await callTool(env, 'mcp.call', { tool: toolName, arguments: { text: 'from-fire' } });
    expect(result).toMatchObject({
      version: 1, category: 'ok', code: 'result',
      data: { isError: false, content: [{ type: 'text', text: 'mcp-echo:from-fire' }], structuredContent: { echoed: 'from-fire' } },
    });
  }, (err) => { error = err; });
  const { bridge, disconnect } = await fixture.start(agent);
  fixture.setNow(fireAt);
  await bridge.tickLink();
  bridge.noteLinkFrame();
  await bridge.tickLink();
  await bridge.wakeAutomation(formatFireKey(item.id, fireAt));
  await vi.waitFor(() => expect(fixture.channel.sent.some(row => JSON.stringify(row.content).includes('mcp turn complete')) || error).toBeTruthy(), { timeout: EFFECT_TIMEOUT_MS });
  if (error) throw error;
  const instructions = instructionsOf(prompt).join('\n');
  expect(instructions).toContain('"runType":"automation"');
  expect(instructions).toContain('mcp.list');
  expect(instructions).toContain('mcp.call');
  expect(instructions).not.toContain(toolName);
  expect(fixture.server.toolCalls).toContainEqual(expect.objectContaining({ name: 'echo', arguments: { text: 'from-fire' } }));
  await disconnect();
});

it.each([
  ['disabled', { enabled: false, servers: { 'fixture-mcp:echo': { enabled: true } } }],
  ['unbound', { enabled: true, servers: {} }],
] as const)('keeps prompts and MCP connections inactive when MCP is %s', { timeout: TEST_TIMEOUT_MS }, async (_label, mcp) => {
  const fixture = await createFixture({ mcp: { enabled: mcp.enabled, servers: mcp.servers } });
  let error: unknown;
  let prompt = '';
  let listed: any;
  const agent = mcpAgent(async (opts) => {
    prompt = opts.prompt;
    const env = toolEnvOf(opts);
    listed = await callTool(env, 'mcp.list');
  }, (err) => { error = err; });
  const { disconnect } = await fixture.start(agent);
  await sendIm(fixture.channel, 'No MCP here');
  await vi.waitFor(() => expect(fixture.channel.sent.some(row => JSON.stringify(row.content).includes('mcp turn complete')) || error).toBeTruthy(), { timeout: EFFECT_TIMEOUT_MS });
  if (error) throw error;
  expect(listed).toEqual({ version: 1, category: 'unavailable', code: 'mcp-unavailable' });
  const instructions = instructionsOf(prompt);
  expect(instructions.join('\n')).toContain('<bridge_plugins>');
  expect(instructions.some(entry => entry.includes('mcp.list') || entry.includes('mcp.call'))).toBe(false);
  expect(fixture.server.initializeCount()).toBe(0);
  await disconnect();
});

it('closes the MCP hub when channel connect fails so no upstream retries remain', { timeout: TEST_TIMEOUT_MS }, async () => {
  let initializeAttempts = 0;
  const fixture = await createFixture({
    mcp: { enabled: true, servers: { 'fixture-mcp:echo': { enabled: true } } },
    authorize: (context) => {
      if (context.rpcMethod === 'initialize') {
        initializeAttempts += 1;
        return { ok: false, status: 503, body: 'synthetic-unavailable' };
      }
      return { ok: true };
    },
  });
  fixture.channel.connect = async () => {
    await vi.waitFor(() => expect(initializeAttempts).toBeGreaterThan(0), { timeout: 5000 });
    throw new Error('synthetic connect failure');
  };
  await expect(fixture.start(mcpAgent(async () => {}, () => {}))).rejects.toThrow('synthetic connect failure');
  const attemptsAtFailure = initializeAttempts;
  expect(attemptsAtFailure).toBeGreaterThan(0);
  await new Promise(resolve => setTimeout(resolve, 1400));
  expect(initializeAttempts).toBe(attemptsAtFailure);
});

it('starts the Feishu channel when hub creation fails', { timeout: TEST_TIMEOUT_MS }, async () => {
  const fixture = await createFixture({ mcp: { enabled: true, servers: { 'fixture-mcp:echo': { enabled: true } } } });
  let error: unknown;
  let prompt = '';
  let listed: any;
  const agent = mcpAgent(async (opts) => {
    prompt = opts.prompt;
    listed = await callTool(toolEnvOf(opts), 'mcp.list');
  }, (err) => { error = err; });
  const spy = vi.spyOn(PluginCatalog.prototype, 'mcpDeclarations').mockImplementation(() => {
    throw new Error('synthetic hub failure');
  });
  let started: Awaited<ReturnType<typeof fixture.start>>;
  try {
    started = await fixture.start(agent);
  } finally {
    spy.mockRestore();
  }
  expect(started.bridge.channel).toBe(fixture.channel);
  await sendIm(fixture.channel, 'Hub failure should not block');
  await vi.waitFor(() => expect(fixture.channel.sent.some(row => JSON.stringify(row.content).includes('mcp turn complete')) || error).toBeTruthy(), { timeout: EFFECT_TIMEOUT_MS });
  if (error) throw error;
  expect(listed).toEqual({ version: 1, category: 'unavailable', code: 'mcp-unavailable' });
  expect(prompt).not.toContain('mcp.list');
  expect(fixture.server.initializeCount()).toBe(0);
  await started.disconnect();
});
