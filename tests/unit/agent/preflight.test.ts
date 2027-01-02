import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentPreflightError,
  checkAgentVersion,
  formatAgentPreflightError,
} from '../../../src/agent/preflight.js';

describe('agent preflight diagnostics', () => {
  afterEach(() => {
    vi.doUnmock('../../../src/platform/spawn');
    vi.resetModules();
  });

  it('classifies version checks killed by a signal without exposing code null', async () => {
    vi.resetModules();
    vi.doMock('../../../src/platform/spawn', () => ({
      spawnProcess: vi.fn(() => fakeSignaledChild()),
    }));
    const { checkAgentVersion } = await import('../../../src/agent/preflight.js');

    await expect(
      checkAgentVersion({
        agentId: 'codex',
        agentName: 'Codex CLI',
        command: 'codex',
        binaryPath: '/virtual/codex',
      }),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'agent-version-check-signaled',
        agentId: 'codex',
        agentName: 'Codex CLI',
        command: 'codex',
        binaryPath: '/virtual/codex',
        args: ['--version'],
        exitCode: null,
        signal: 'SIGTERM',
      },
    });
  });

  it('renders a concise user-facing message for signaled version checks', () => {
    const err = new AgentPreflightError({
      code: 'agent-version-check-signaled',
      agentId: 'codex',
      agentName: 'Codex CLI',
      command: 'codex',
      binaryPath: '/opt/homebrew/bin/codex',
      args: ['--version'],
      exitCode: null,
      signal: 'SIGKILL',
    });

    expect(formatAgentPreflightError(err)).toBe(
      [
        '✗ 本地 Codex CLI 不可用：执行 `codex --version` 时被系统终止（SIGKILL）。',
        '',
        '请先在终端确认：',
        '  codex --version',
        '',
        '修复本地 Codex CLI 后，再重新运行 bridge。',
        '错误码：agent-version-check-signaled',
      ].join('\n'),
    );
    expect(formatAgentPreflightError(err)).not.toContain('code null');
  });

  it('classifies non-zero, empty, and missing version checks', async () => {
    const missing = join(tmpdir(), `missing-agent-${Date.now()}`);

    await expect(
      checkAgentVersion({
        agentId: 'codex',
        agentName: 'Codex CLI',
        command: 'codex',
        binaryPath: process.execPath,
        args: ['-e', 'process.stderr.write("boom\\n"); process.exit(42);'],
      }),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'agent-version-check-nonzero-exit',
        exitCode: 42,
        stderrExcerpt: 'boom',
      },
    });

    await expect(
      checkAgentVersion({
        agentId: 'claude',
        agentName: 'Claude Code',
        command: 'claude',
        binaryPath: process.execPath,
        args: ['-e', 'process.exit(0);'],
      }),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'agent-version-check-empty-output',
        agentId: 'claude',
      },
    });

    await expect(
      checkAgentVersion({
        agentId: 'claude',
        agentName: 'Claude Code',
        command: 'claude',
        binaryPath: missing,
      }),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'agent-binary-not-found',
        errno: 'ENOENT',
      },
    });
  });

  it('renders concise messages for each diagnostic category', () => {
    const cases = [
      ['agent-binary-not-found', '✗ 未找到本地 Codex CLI。'],
      ['agent-binary-not-executable', '✗ 本地 Codex CLI 不可执行。'],
      ['agent-binary-resolve-failed', '✗ 本地 Codex CLI 路径解析失败。'],
      ['agent-binary-not-readable', '✗ 本地 Codex CLI 二进制不可读取。'],
      ['agent-version-check-spawn-failed', '✗ 本地 Codex CLI 不可用：无法执行 `codex --version`。'],
      ['agent-version-check-timeout', '✗ 本地 Codex CLI 不可用：`codex --version` 超时未返回。'],
      ['agent-version-check-nonzero-exit', '✗ 本地 Codex CLI 不可用：`codex --version` 退出码为 42。'],
      ['agent-version-check-empty-output', '✗ 本地 Codex CLI 不可用：`codex --version` 没有返回版本信息。'],
      ['agent-access-unsupported', '✗ 本地 Codex CLI 不支持请求的访问档位。'],
      ['agent-options-invalid', '✗ 本地 Codex CLI 配置无效。'],
      ['agent-binary-launcher-unsupported', '✗ 本地 Codex CLI 的启动器无法解析，已拒绝回退到 shell shim。'],
    ] as const;

    for (const [code, firstLine] of cases) {
      const err = new AgentPreflightError({
        code,
        agentId: 'codex',
        agentName: 'Codex CLI',
        command: 'codex',
        binaryPath: '/opt/homebrew/bin/codex',
        args: ['--version'],
        exitCode: 42,
        signal: 'SIGKILL',
      });
      const message = formatAgentPreflightError(err);

      expect(message.split('\n')[0]).toBe(firstLine);
      expect(message).toContain(`错误码：${code}`);
      expect(message).not.toContain('/opt/homebrew');
    }
  });

  it('formats agent-options-invalid with field, expected, actual, paste-ready detail, and error code', () => {
    const err = new AgentPreflightError({
      code: 'agent-options-invalid',
      agentId: 'pi',
      agentName: 'Pi',
      command: 'pi',
      field: 'agent.options.model',
      expected: 'provider/model',
      actual: 'missing',
      detail: '缺少 Pi 模型配置。\n请在 profile 的 "agent" 对象内补上：\n"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }',
    });
    const message = formatAgentPreflightError(err);
    expect(message).toContain('agent-options-invalid');
    expect(message).toContain('字段：agent.options.model');
    expect(message).toContain('期望：provider/model');
    expect(message).toContain('当前：missing');
    expect(message).toContain('"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }');
  });

  it('formats agent-binary-launcher-unsupported with the launcher detail', () => {
    const err = new AgentPreflightError({
      code: 'agent-binary-launcher-unsupported',
      agentId: 'pi',
      agentName: 'Pi',
      command: 'pi',
      detail: '未能从 shim 解析出 cli.js。请在 profile 的 agent.binaryPath 中填写 dist/bundle/cli.js 绝对路径。',
    });
    const message = formatAgentPreflightError(err);
    expect(message).toContain('agent-binary-launcher-unsupported');
    expect(message).toContain('dist/bundle/cli.js');
    expect(message).toContain('拒绝回退');
  });

  it('preserves CLI stderr and stdout verbatim on version-check failures', () => {
    const err = new AgentPreflightError({
      code: 'agent-version-check-nonzero-exit',
      agentId: 'pi',
      agentName: 'Pi',
      command: '/usr/bin/node',
      binaryPath: '/usr/bin/node',
      args: ['/opt/pi/cli.js', '--version'],
      exitCode: 1,
      includeRawOutput: true,
      stderrExcerpt: 'Error: Pi requires Node.js >= 22.19.0 (current: v22.12.0)',
      stdoutExcerpt: 'engine check failed',
    });
    const message = formatAgentPreflightError(err);
    expect(message).toContain('Error: Pi requires Node.js >= 22.19.0 (current: v22.12.0)');
    expect(message).toContain('engine check failed');
    expect(message).toContain('错误码：agent-version-check-nonzero-exit');
  });

  it('keeps legacy diagnostics free of raw excerpts unless includeRawOutput opts in', () => {
    const err = new AgentPreflightError({
      code: 'agent-version-check-nonzero-exit',
      agentId: 'codex',
      agentName: 'Codex CLI',
      command: 'codex',
      binaryPath: '/usr/bin/codex',
      exitCode: 1,
      stderrExcerpt: 'legacy stderr excerpt',
      stdoutExcerpt: 'legacy stdout excerpt',
    });
    const message = formatAgentPreflightError(err);
    expect(message).not.toContain('legacy stderr excerpt');
    expect(message).not.toContain('legacy stdout excerpt');
    expect(message).not.toContain('原始 stderr');
  });
});

function fakeSignaledChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  queueMicrotask(() => child.emit('exit', null, 'SIGTERM'));
  return child;
}
