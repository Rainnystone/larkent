import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { PiAdapter } from '../../../src/agent/pi/adapter.js';
import type { AgentAdapter } from '../../../src/agent/types.js';
import { ActiveRuns } from '../../../src/bot/active-runs.js';
import { ProcessPool } from '../../../src/bot/process-pool.js';
import { tryHandleCommand, type Controls, type UserActionContext } from '../../../src/commands/index.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { RunExecutor } from '../../../src/runtime/run-executor.js';
import { ResumeCandidates } from '../../../src/session/resume-candidates.js';
import { SessionStore } from '../../../src/session/store.js';
import { WorkspaceStore } from '../../../src/workspace/store.js';
import { FakeAgentAdapter } from '../../helpers/fake-agent.js';
import { createFakeChannel, type FakeChannel } from '../../helpers/fake-channel.js';
import { createTmpProfile } from '../../helpers/tmp-profile.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe('Pi /doctor and /status diagnostics', () => {
  it('shows the paste-ready agent.options snippet in /doctor when Pi options are missing', async () => {
    const adapter = new PiAdapter({ binary: join(tmpdir(), 'missing-pi-cli.mjs') });
    const h = await createHarness(adapter);

    await expect(h.run('/doctor')).resolves.toBe(true);

    const output = lastMarkdownOrText(h.channel);
    expect(output).toContain('agent preflight check:');
    expect(output).toContain('agent-options-invalid');
    expect(output).toContain('agent.options.model');
    expect(output).toContain('请在 profile 的 "agent" 对象内补上');
    expect(output).toContain('"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }');
  });

  it('explains the Pi --session-id cross-cwd caveat in /status', async () => {
    const h = await createHarness(new FakeAgentAdapter({ id: 'pi', displayName: 'Pi' }));

    await expect(h.run('/status')).resolves.toBe(true);

    const output = JSON.stringify(h.channel.sent.at(-1)?.content);
    expect(output).toContain('跨 cwd');
    expect(output).toContain('旧上下文');
    expect(output).toContain('stderr');
  });

  it('sends Pi preflight diagnostics privately to the operator in groups', async () => {
    const adapter = new PiAdapter({ binary: join(tmpdir(), 'missing-pi-cli.mjs') });
    const h = await createHarness(adapter, { chatMode: 'group' });

    await expect(h.run('/doctor')).resolves.toBe(true);

    const groupMessages = h.channel.sent.filter((message) => message.chatId === 'chat-1');
    expect(groupMessages).toHaveLength(1);
    expect(JSON.stringify(groupMessages[0]?.content)).toContain('已收到诊断请求');
    expect(JSON.stringify(groupMessages)).not.toContain('agent-options-invalid');
    expect(JSON.stringify(groupMessages)).not.toContain('agent preflight check');

    const dm = h.channel.sent.find((message) => message.chatId === 'ou-admin');
    const dmText = (dm?.content as { markdown?: string } | undefined)?.markdown ?? '';
    expect(dmText).toContain('agent preflight check:');
    expect(dmText).toContain('agent-options-invalid');
    expect(dmText).toContain('"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }');
  });
});

async function createHarness(
  agent: AgentAdapter,
  options: { chatMode?: 'p2p' | 'group' } = {},
): Promise<{
  channel: FakeChannel;
  run(content: string): Promise<boolean>;
}> {
  const chatMode = options.chatMode ?? 'p2p';
  const tmp = await createTmpProfile('pi-doctor-status-');
  const channel = createFakeChannel();
  const sessions = new SessionStore(join(tmp.profile, 'sessions.json'));
  const workspaces = new WorkspaceStore(join(tmp.profile, 'workspaces.json'));
  const resumeCandidates = new ResumeCandidates();
  const activeRuns = new ActiveRuns();
  const pool = new ProcessPool(() => 1);
  const profileConfig = createDefaultProfileConfig({
    agentKind: 'pi',
    accounts: { app: { id: 'app-id', secret: 'secret', tenant: 'feishu' } },
    access: { admins: ['ou-admin'] },
  });
  profileConfig.workspaces.default = tmp.workspace;
  const controls = {
    profile: 'pi',
    profileConfig,
    botOwnerId: 'ou-owner',
    ownerRefreshState: 'ok',
    ownerRefreshedAt: 1_700_000_000_000,
    async refreshOwner() {},
    restart: vi.fn(async () => {}),
    exit: vi.fn(async () => {}),
    configPath: join(tmp.profile, 'config.json'),
    cfg: profileConfig,
    processId: 'proc-1',
  } satisfies Controls;
  workspaces.setCwd('chat-1', tmp.workspace);
  const executor = new RunExecutor({
    agent,
    pool,
    activeRuns,
    createRunId: () => 'doctor-run-1',
    now: () => 1_700_000_000_000,
    postDoneExitGraceMs: 10,
  });
  cleanups.push(async () => {
    await Promise.all([sessions.flush(), workspaces.flush()]);
    await tmp.cleanup();
  });
  return {
    channel,
    run: (content: string) =>
      tryHandleCommand({
        origin: 'slash',
        resumeCandidates,
        channel: channel as unknown as UserActionContext['channel'],
        msg: message(content, chatMode),
        scope: 'chat-1',
        chatMode,
        sessions,
        workspaces,
        agent,
        activeRuns,
        processPool: pool,
        runExecutor: executor,
        controls,
      }),
  };
}

function message(content: string, chatMode: 'p2p' | 'group'): NormalizedMessage {
  return {
    messageId: `om-${content.replace(/\W+/g, '-').slice(0, 20)}`,
    chatId: 'chat-1',
    chatType: chatMode === 'p2p' ? 'p2p' : 'group',
    senderId: 'ou-admin',
    senderName: 'Admin',
    content,
    resources: [],
    mentionedBot: false,
  } as unknown as NormalizedMessage;
}

function lastMarkdownOrText(channel: FakeChannel): string {
  const content = channel.sent.at(-1)?.content as Record<string, unknown> | undefined;
  const value = content?.markdown ?? content?.text;
  expect(value).toBeTypeOf('string');
  return value as string;
}
