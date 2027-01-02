import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatAgentPreflightDiagnostic, getAgentPreflightDiagnostic } from '../../../src/agent/preflight.js';
import { runStart } from '../../../src/cli/commands/start.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Pi foreground startup option diagnostics', () => {
  it('surfaces a structured agent-options-invalid diagnostic for a malformed saved profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pi-invalid-options-'));
    roots.push(root);
    const configPath = join(root, 'config.json');
    await writeFile(configPath, JSON.stringify({
      schemaVersion: 3,
      activeProfile: 'pi',
      profiles: {
        pi: {
          schemaVersion: 3,
          agentKind: 'pi',
          agent: {
            kind: 'pi',
            options: { model: 'deepseek/deepseek-flash', thinking: 'turbo' },
          },
          accounts: {
            app: { id: 'cli_test', secret: 'secret', tenant: 'feishu' },
          },
        },
      },
    }, null, 2) + '\n');

    let caught: unknown;
    try {
      await runStart({ config: configPath, profile: 'pi' });
    } catch (err) {
      caught = err;
    }

    const diagnostic = getAgentPreflightDiagnostic(caught);
    expect(diagnostic).toMatchObject({
      code: 'agent-options-invalid',
      agentId: 'pi',
      agentName: 'Pi',
      field: 'agent.options.thinking',
      expected: 'off|minimal|low|medium|high|xhigh|max',
      actual: 'turbo',
    });
    expect(diagnostic?.detail).toContain('支持的 thinking 级别');
    const formatted = formatAgentPreflightDiagnostic(diagnostic!);
    expect(formatted).toContain('agent-options-invalid');
    expect(formatted).toContain('请在 profile 的 "agent" 对象内补上');
    expect(formatted).toContain('"options": { "model": "deepseek/deepseek-flash", "thinking": "max" }');
  });
});
