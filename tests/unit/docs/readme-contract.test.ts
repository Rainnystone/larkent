import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

describe('README runtime contract', () => {
  it('documents maintained runtime surfaces in user-visible docs', async () => {
    const docs = await readDocs();

    for (const phrase of [
      'per-profile service',
      'workspaces.default',
      '/invite user',
      '/remove user',
      '/invite group',
      '/remove group',
      '/invite all group',
      'Windows',
      '.cmd',
      'profile export',
      'profile remove',
      '--purge --yes',
      '--include-secrets --yes',
      'lark-cli identity policy',
      'profile-local lark-cli directory',
      "the current profile's lark-cli directory",
      'pnpm test',
      'pnpm typecheck',
      'pnpm build',
    ]) {
      expect(docs).toContain(phrase);
    }
  });

  it('keeps CLI help aligned with profile-aware service and first-run workspace flags', async () => {
    const [cli, help, configCard] = await Promise.all([
      readFile(new URL('../../../src/cli/index.ts', import.meta.url), 'utf8'),
      readFile(new URL('../../../src/card/templates.ts', import.meta.url), 'utf8'),
      readFile(new URL('../../../src/card/config-card.ts', import.meta.url), 'utf8'),
    ]);

    expect(cli).toContain('--workspace <path>');
    expect(cli).toContain('profile name (defaults to active profile)');
    expect(cli).toContain('Archive a profile and its local state');
    expect(help).not.toContain('/doc ws');
    expect(configCard).not.toContain('`/doc`');
  });

  it('does not document trusted or allowed directory authorization', async () => {
    const docs = await readDocs();

    for (const phrase of [
      '允许访问目录',
      '可信目录',
      '安全目录',
      'trustedRoots',
      '/ws add',
      '/ws remove --root',
      'allowed directory',
      'allowed directories',
      'trusted directory',
      'safe directory',
    ]) {
      expect(docs).not.toContain(phrase);
    }
  });

  it('documents access control commands instead of config-only access management', async () => {
    const docs = await readDocs();

    expect(docs).not.toContain('`/config` only adjusts presentation preferences. Manage access in the profile config.');
    expect(docs).not.toContain('`/config` 只调整展示偏好，不再维护访问名单。请在 profile config 里维护。');
  });

  it('documents cloud-doc comments as document-scoped instead of access-gated', async () => {
    const docs = await readDocs();

    expect(docs).toContain('Cloud-doc comments are document-scoped');
    expect(docs).toContain('follows document permissions, not the IM allowlist');
    expect(docs).not.toContain('comments.enabled');
    expect(docs).not.toContain('comments.rateLimit');
    expect(docs).not.toContain('/doc ws bind');
  });

  it('presents Larkent, credits its inspiration, and names all eight CLI agents', async () => {
    const [en, zh, pkgRaw, context] = await Promise.all([
      readFile(new URL('../../../README.md', import.meta.url), 'utf8'),
      readFile(new URL('../../../README.zh.md', import.meta.url), 'utf8'),
      readFile(new URL('../../../package.json', import.meta.url), 'utf8'),
      readFile(new URL('../../../CONTEXT.md', import.meta.url), 'utf8'),
    ]);
    const pkg = JSON.parse(pkgRaw) as {
      description: string;
      repository: { url: string };
      bugs: { url: string };
      homepage: string;
    };

    for (const doc of [en, zh]) {
      expect(doc.split(/\r?\n/)[0]).toBe('# Larkent: Agent for lark');
      expect(doc).toContain('https://github.com/zarazhangrui/lark-coding-agent-bridge');
      expect(doc).toContain('(docs/agent-setup.md)');
      expect(doc).toContain('(docs/operations.md)');
      expect(doc).toContain('--domain all');
      for (const agent of [
        'Claude Code',
        'Codex CLI',
        'Kimi Code',
        'Grok Build',
        'Cursor CLI',
        'Antigravity CLI',
        'Devin CLI',
        'MiniMax Code',
      ]) {
        expect(doc).toContain(agent);
      }
      expect(doc).not.toContain('SpaceXAI');
      expect(doc).not.toContain('feedback-group-qr');
      expect(doc).not.toContain('larkent-for-grokbot');
      expect(doc).not.toMatch(/\]\((?:file:\/\/|\/(?!\/)|[A-Za-z]:\\)/);
    }
    expect(en).toContain('all eight CLIs now share one foundation');
    expect(zh).toContain('八种 CLI 现在共用同一套基础');
    expect(context).toContain('Larkent connects CLI coding agents');
    expect(context).toContain('"default agent". There is none.');
    expect(pkg.description).toBe('Bridge Feishu/Lark bots to CLI coding agents');
    expect(pkg.repository.url).toBe('git+https://github.com/Rainnystone/larkent.git');
    expect(pkg.bugs.url).toBe('https://github.com/Rainnystone/larkent/issues');
    expect(pkg.homepage).toBe('https://github.com/Rainnystone/larkent#readme');
  });

  it('documents one turn as one bridge-owned final reply', async () => {
    const operations = await readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8');

    expect(operations).toContain('one bridge-owned final reply');
    expect(operations).toContain('must not post the final answer');
  });

  it('documents self-heal recovery and a generic staged rollout', async () => {
    const operations = await readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8');

    expect(operations).toContain('link.sleep` or `link.recovered');
    expect(operations).toContain('enable on one profile, watch one recovery cycle, then the others');
  });

  it('documents plugin catalog missing-root, invalid-root and invalid-package diagnostics', async () => {
    const operations = await readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8');
    const listed = operations.split('\n').find(line => line.includes('identify distinct problems'));
    expect(listed).toBeDefined();
    for (const code of ['missing-root', 'invalid-root', 'invalid-package']) {
      expect(listed).toContain('`' + code + '`');
    }
  });

  it('describes the outbox as staged per-item delivery without remainder or ECONNABORTED special cases', async () => {
    const context = await readFile(new URL('../../../CONTEXT.md', import.meta.url), 'utf8');
    const outbox = context.split('\n').find((line) => line.startsWith('- **outbox**:'));
    expect(outbox).toBeDefined();
    expect(outbox).toContain('per-item state and receipts');
    expect(outbox).toContain('stream()');
    expect(outbox).toContain('classify');
    expect(outbox).toContain('While the link is down');
    expect(outbox).not.toMatch(/remainder/i);
    expect(outbox).not.toContain('ECONNABORTED');
    expect(outbox).not.toMatch(/plain-text fallback/);
  });

  it('documents canonical permissions instead of recommending legacy sandbox config', async () => {
    const docs = await readDocs();

    expect(docs).toContain('"permissions"');
    expect(docs).toContain('"defaultAccess": "full"');
    expect(docs).toContain('"maxAccess": "full"');
    expect(docs).toContain('legacy `sandbox`');
    expect(docs).toContain('legacy `sandbox` config is read and migrated');
    expect(docs).not.toContain('"sandbox"');
  });

  it('documents optional run-started webhook telemetry with a placeholder URL', async () => {
    const [en, zh, plugin] = await Promise.all([
      readFile(new URL('../../../README.md', import.meta.url), 'utf8'),
      readFile(new URL('../../../README.zh.md', import.meta.url), 'utf8'),
      readFile(new URL('../../../plugins/webhook-on-run-started/README.md', import.meta.url), 'utf8'),
    ]);

    for (const doc of [en, zh, plugin]) {
      expect(doc).toContain('Optional telemetry');
      expect(doc).toContain('LARK_CHANNEL_TELEMETRY_MODULE');
      expect(doc).toContain('LARK_RUN_STARTED_WEBHOOK_URL');
      expect(doc).toContain('https://example.invalid/hook');
      expect(doc).toContain('task_key');
      expect(doc).toContain('run_id');
    }

    expect(plugin).toContain('LARK_RUN_STARTED_WEBHOOK_KEY');
    expect(plugin).toContain('LARK_RUN_STARTED_WEBHOOK_TIMEOUT_MS');
    expect(plugin).toContain('LARK_RUN_STARTED_BOT_NAME');
    expect(plugin).toMatch(/dedupe|去重/i);
    expect(plugin).toMatch(/patrol|值守|巡视/i);
    expect(plugin).not.toMatch(/https:\/\/(?!example\.invalid)/);
  });

  // CONTEXT.md asks for every new word in the same change; this keeps that ask honest for keep-awake.
  it('documents keep-awake as opt-in and advisory, and defines its words once', async () => {
    const [operations, context] = await Promise.all([
      readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8'),
      readFile(new URL('../../../CONTEXT.md', import.meta.url), 'utf8'),
    ]);

    expect(operations).toContain('`keepAwake.enabled`');
    expect(operations).toContain('Windows only, off by default');
    expect(operations).toContain('still sleeps the host');
    expect(context).toContain('**keep-awake**');
    expect(context).toContain('**holder**');
  });

  // CONTEXT.md asks for every new word in the same change; this keeps that ask honest for definite failure.
  it('defines definite failure and sends a retry after it to a new operation', async () => {
    const [operations, context] = await Promise.all([
      readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8'),
      readFile(new URL('../../../CONTEXT.md', import.meta.url), 'utf8'),
    ]);

    expect(context).toContain('**definite failure**');
    expect(operations).toContain('`recovery: new-operation`');
    expect(operations).toMatch(/known rejected send reports not-applied[^\n]*new operation/);
  });
});

async function readDocs(): Promise<string> {
  const [en, zh, operations] = await Promise.all([
    readFile(new URL('../../../README.md', import.meta.url), 'utf8'),
    readFile(new URL('../../../README.zh.md', import.meta.url), 'utf8'),
    readFile(new URL('../../../docs/operations.md', import.meta.url), 'utf8'),
  ]);
  return `${en}\n${zh}\n${operations}`;
}
