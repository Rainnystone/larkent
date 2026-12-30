import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import {
  buildBridgeSystemPrompt,
  prefixBridgeSystemPrompt,
} from '../../../src/agent/bridge-system-prompt';
import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import { CodexAdapter } from '../../../src/agent/codex/adapter';
import { AntigravityAdapter } from '../../../src/agent/antigravity/adapter';
import { CursorAdapter } from '../../../src/agent/cursor/adapter';
import { GrokAdapter } from '../../../src/agent/grok/adapter';
import { KimiAdapter } from '../../../src/agent/kimi/adapter';
import { PiAdapter } from '../../../src/agent/pi/adapter';

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = 0;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('ClaudeAdapter system prompt wiring', () => {
  it('appends the identity-aware bridge system prompt via a temp file after setBotIdentity', async () => {
    const child = fakeChild();
    child.exitCode = null;
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    const run = adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });
    let promptPath: string | undefined;
    try {
      promptPath = systemPromptFilePath();
      // Keep the child alive while checking its input; exit owns prompt cleanup.
      // The prompt goes via stdin, never argv (cmd.exe would mangle it on Windows).
      expect(await readAll(child.stdin)).toBe('hi');
      expect(readFileSync(promptPath, 'utf8')).toBe(
        buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
      );
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.stdout.end();
      child.stderr.end();
      expect(await run.waitForExit(1000)).toBe(true);
      if (promptPath) expect(existsSync(promptPath)).toBe(false);
    }
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    child.exitCode = null;
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    const run = adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });
    let promptPath: string | undefined;
    try {
      promptPath = systemPromptFilePath();
      expect(await readAll(child.stdin)).toBe('hi');
      expect(readFileSync(promptPath, 'utf8')).toBe(buildBridgeSystemPrompt(undefined));
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.stdout.end();
      child.stderr.end();
      expect(await run.waitForExit(1000)).toBe(true);
      if (promptPath) expect(existsSync(promptPath)).toBe(false);
    }
  });

  function systemPromptFilePath(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    const flagIndex = args.indexOf('--append-system-prompt-file');
    expect(flagIndex).toBeGreaterThan(-1);
    expect(args).not.toContain('--append-system-prompt');
    return args[flagIndex + 1] as string;
  }
});

describe('CodexAdapter system prompt wiring', () => {  function codexAdapter(): CodexAdapter {
    return new CodexAdapter({
      binary: '/usr/local/bin/codex',
      profileStateDir: '/tmp/codex-profile',
    });
  }

  it('prefixes stdin with the identity-aware bridge system prompt after setBotIdentity', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = codexAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const stdin = await readAll(child.stdin);
    expect(stdin).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
  });

  it('falls back to the base system prompt when no identity was set', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = codexAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const stdin = await readAll(child.stdin);
    expect(stdin).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });
});

describe('KimiAdapter system prompt wiring', () => {
  function kimiAdapter(): KimiAdapter {
    return new KimiAdapter({ binary: '/usr/local/bin/kimi' });
  }

  function argvPrompt(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    expect(args[0]).toBe('-p');
    return args[1] as string;
  }

  it('prefixes the argv prompt with the identity-aware bridge system prompt after setBotIdentity', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = kimiAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(argvPrompt()).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
    // stdin is closed without content: kimi reads the prompt from argv only.
    expect(child.stdin.readableEnded || child.stdin.writableEnded).toBe(true);
  });

  it('falls back to the base system prompt when no identity was set', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = kimiAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(argvPrompt()).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });
});

describe('GrokAdapter system prompt wiring', () => {
  function grokAdapter(): GrokAdapter {
    return new GrokAdapter({ binary: '/usr/local/bin/grok' });
  }

  function argv(): string[] {
    return spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
  }

  it('sends the identity-aware bridge prompt via --rules and keeps the user prompt clean', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = grokAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const args = argv();
    expect(args[0]).toBe('--prompt-file');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('hi');
    expect(readFileSync(args[1]!, 'utf8')).toBe('hi');
    expect(args[args.indexOf('--rules') + 1]).toBe(
      buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
    );
    expect(child.stdin.readableEnded || child.stdin.writableEnded).toBe(true);
  });

  it('falls back to the base system prompt when no identity was set', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = grokAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    const args = argv();
    expect(args[0]).toBe('--prompt-file');
    expect(args).not.toContain('-p');
    expect(args).not.toContain('hi');
    expect(readFileSync(args[1]!, 'utf8')).toBe('hi');
    expect(args[args.indexOf('--rules') + 1]).toBe(buildBridgeSystemPrompt(undefined));
  });
});

describe('AntigravityAdapter system prompt wiring', () => {
  function antigravityAdapter(): AntigravityAdapter {
    return new AntigravityAdapter({ binary: '/usr/local/bin/agy' });
  }

  function argvPrompt(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    expect(args[0]).toBe('-p');
    return args[1] as string;
  }

  it('prefixes the argv prompt with the identity-aware bridge system prompt after setBotIdentity', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = antigravityAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(argvPrompt()).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
    expect(child.stdin.readableEnded || child.stdin.writableEnded).toBe(true);
  });

  it('falls back to the base system prompt when no identity was set', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = antigravityAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(argvPrompt()).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });
});

describe('CursorAdapter system prompt wiring', () => {
  function cursorAdapter(): CursorAdapter {
    return new CursorAdapter({ binary: '/usr/local/bin/cursor-agent' });
  }

  function argvPrompt(): string {
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    expect(args[0]).toBe('-p');
    return args.at(-1) as string;
  }

  it('prefixes the positional prompt with the identity-aware bridge system prompt after setBotIdentity', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = cursorAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(argvPrompt()).toBe(
      prefixBridgeSystemPrompt('hi', { openId: 'ou_bot_self', name: 'Bridge' }),
    );
    expect(child.stdin.readableEnded || child.stdin.writableEnded).toBe(true);
  });

  it('falls back to the base system prompt when no identity was set', () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = cursorAdapter();

    adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });

    expect(argvPrompt()).toBe(prefixBridgeSystemPrompt('hi', undefined));
  });
});

describe('PiAdapter system prompt wiring', () => {
  let fakeBinaryDir: string | undefined;

  afterEach(() => {
    if (fakeBinaryDir) rmSync(fakeBinaryDir, { recursive: true, force: true });
    fakeBinaryDir = undefined;
  });

  function piAdapter(profileOptions: unknown = {
    model: 'deepseek/deepseek-flash',
    thinking: 'max',
  }): { adapter: PiAdapter; binary: string } {
    const dir = mkdtempSync(join(tmpdir(), 'lark-pi-wiring-'));
    fakeBinaryDir = dir;
    const binary = join(dir, 'cli.mjs');
    writeFileSync(binary, '// fake pi entry\n', 'utf8');
    return { adapter: new PiAdapter({ binary, agentOptions: profileOptions }), binary };
  }

  it('writes the identity-aware bridge prompt to a temp file and uses argv + stdin for read-only runs', async () => {
    const child = fakeChild();
    child.exitCode = null;
    spawnMock.spawnProcess.mockReturnValue(child);
    const { adapter, binary } = piAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    const run = adapter.run({ runId: 'r1', prompt: 'hi', cwd: '/tmp' });
    let promptPath: string | undefined;
    try {
      const call = spawnMock.spawnProcess.mock.calls[0];
      expect(call?.[0]).toBe(process.execPath);
      const args = call?.[1] as string[];
      expect(args[0]).toBe(resolve(binary));
      expect(args.slice(1, 8)).toEqual([
        '--mode', 'json',
        '--model', 'deepseek/deepseek-flash',
        '--thinking', 'max',
        '--append-system-prompt',
      ]);
      const promptFile = args[8]!;
      promptPath = promptFile;
      expect(promptFile).toContain('lark-pi-');
      expect(promptFile.endsWith('append-system-prompt.md')).toBe(true);
      expect(args.slice(9)).toEqual([
        '--no-approve',
        '--offline',
        '--tools', 'read,grep,find,ls',
        '--no-extensions',
        '--no-mcp',
      ]);
      expect(args).not.toContain('-p');
      expect(args).not.toContain('--print');
      expect(args).not.toContain('hi');
      expect(await readAll(child.stdin)).toBe('hi');
      expect(readFileSync(promptPath!, 'utf8')).toBe(
        buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }),
      );
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.stdout.end();
      child.stderr.end();
      expect(await run.waitForExit(1000)).toBe(true);
      if (promptPath) expect(existsSync(promptPath)).toBe(false);
    }
  });

  it('adds --session-id, workspace tools, and the automation prompt variant on resume', async () => {
    const child = fakeChild();
    child.exitCode = null;
    spawnMock.spawnProcess.mockReturnValue(child);
    const { adapter, binary } = piAdapter();
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'Bridge' });

    const run = adapter.run({
      runId: 'r2',
      prompt: 'next',
      cwd: '/tmp',
      resumeHandle: 'sess-123',
      promptVariant: 'automation',
      agentOptions: { access: 'workspace' },
    });
    let promptPath: string | undefined;
    try {
      const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
      expect(args[0]).toBe(resolve(binary));
      promptPath = args[args.indexOf('--append-system-prompt') + 1];
      expect(args.slice(args.indexOf('--offline') + 1)).toEqual([
        '--session-id', 'sess-123',
        '--tools', 'read,grep,find,ls,edit,write',
        '--no-extensions',
        '--no-mcp',
      ]);
      expect(readFileSync(promptPath!, 'utf8')).toBe(
        buildBridgeSystemPrompt({ openId: 'ou_bot_self', name: 'Bridge' }, 'automation'),
      );
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.stdout.end();
      child.stderr.end();
      expect(await run.waitForExit(1000)).toBe(true);
      if (promptPath) expect(existsSync(promptPath)).toBe(false);
    }
  });

  it('omits tool and extension flags for full access', async () => {
    const child = fakeChild();
    child.exitCode = null;
    spawnMock.spawnProcess.mockReturnValue(child);
    const { adapter } = piAdapter();

    const run = adapter.run({
      runId: 'r3',
      prompt: 'full',
      cwd: '/tmp',
      agentOptions: { access: 'full' },
    });
    let promptPath: string | undefined;
    try {
      const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
      promptPath = args[args.indexOf('--append-system-prompt') + 1];
      expect(args.slice(args.indexOf('--append-system-prompt') + 2)).toEqual(['--no-approve', '--offline']);
      expect(args).not.toContain('--tools');
      expect(args).not.toContain('--no-extensions');
      expect(args).not.toContain('--no-mcp');
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.stdout.end();
      child.stderr.end();
      expect(await run.waitForExit(1000)).toBe(true);
      if (promptPath) expect(existsSync(promptPath)).toBe(false);
    }
  });

  it('cleans the temp system prompt file when runJsonlCli throws synchronously', () => {
    spawnMock.spawnProcess.mockImplementation(() => {
      throw new Error('spawn boom');
    });
    const { adapter } = piAdapter();
    expect(() => adapter.run({
      runId: 'r4',
      prompt: 'hi',
      cwd: '/tmp',
      agentOptions: { access: 'full' },
    })).toThrow('spawn boom');
    const args = spawnMock.spawnProcess.mock.calls[0]?.[1] as string[];
    const promptPath = args[args.indexOf('--append-system-prompt') + 1]!;
    expect(existsSync(promptPath)).toBe(false);
  });
});
async function readAll(stream: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
