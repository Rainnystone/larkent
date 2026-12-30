import { describe, expect, it } from 'vitest';
import { descriptorFor, requireAgentKind } from '../../src/agent/registry.js';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), 'utf8');

const collectTsFiles = (rel: string): string[] => {
  const posixRel = rel.split('\\').join('/');
  const fullPath = join(root, posixRel);
  if (!existsSync(fullPath)) return [];

  if (statSync(fullPath).isFile()) {
    return posixRel.endsWith('.ts') || posixRel.endsWith('.tsx') ? [posixRel] : [];
  }

  return readdirSync(fullPath)
    .flatMap((entry) => collectTsFiles(posix.join(posixRel, entry)))
    .sort();
};

describe('static architecture contracts', () => {
  it('declares image and raw resume behavior for all nine adapters', () => {
    const descriptors = ['claude', 'codex', 'kimi', 'grok', 'cursor', 'antigravity', 'devin', 'minimax-code', 'pi'].map(kind => descriptorFor(requireAgentKind(kind)));
    expect(descriptors.map(d => d.acceptsImagePaths)).toEqual([false, true, false, false, false, false, false, true, false]);
    expect(descriptors.map(d => d.acceptsRawResumeHandle)).toEqual([true, false, true, true, true, true, true, true, true]);
    expect(descriptors.map(d => d.resume.requiresPolicyMatch ?? false)).toEqual([false, false, false, false, false, false, false, true, false]);
    expect(descriptors.map(d => d.maxImageAttachments)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined, 20, undefined]);
  });

  it('routes factories and detection through descriptors without reverse adapter imports', () => {
    expect(read('src/runtime/agent-runtime.ts')).not.toMatch(/\bfactories\b|new \w+Adapter\b/);
    expect(read('src/cli/agent-detection.ts')).not.toMatch(
      /\[\s*['"](?:claude|codex|kimi|grok|cursor|antigravity|devin|minimax-code|pi)['"](?:\s*,\s*['"](?:claude|codex|kimi|grok|cursor|antigravity|devin|minimax-code|pi)['"]){5}\s*,?\s*\]/,
    );
    for (const kind of ['claude', 'codex', 'kimi', 'grok', 'cursor', 'antigravity', 'devin', 'minimax-code', 'pi']) {
      expect(read(`src/agent/${kind}/adapter.ts`)).not.toMatch(/from ['"].*\/(?:registry|cli\/agent-detection)(?:\.js)?['"]/);
    }
  });

  it('keeps shared agent definition types independent of registry modules', () => {
    const definitionPath = 'src/agent/definition.ts';
    expect(existsSync(join(root, definitionPath)), definitionPath).toBe(true);

    const source = read(definitionPath);
    expect(source).not.toMatch(/from ['"].*\/(?:registry|capability|models)(?:\.js)?['"]/);
  });

  it('keeps adapter metadata independent of the central registry', () => {
    for (const kind of ['claude', 'codex', 'kimi', 'grok', 'cursor', 'antigravity', 'devin', 'minimax-code', 'pi'] as const) {
      const metadataPath = `src/agent/${kind}/metadata.ts`;
      expect(existsSync(join(root, metadataPath)), metadataPath).toBe(true);
      expect(read(metadataPath), metadataPath).not.toMatch(
        /from ['"].*\/(?:registry|capability|models)(?:\.js)?['"]|\bdescriptorFor\b|\bAGENT_REGISTRY\b/,
      );
    }
  });

  it('keeps Cursor adapter metadata independent of the central registry', () => {
    const adapterPath = 'src/agent/cursor/adapter.ts';
    expect(read(adapterPath), adapterPath).not.toMatch(
      /from ['"].*\/registry(?:\.js)?['"]|\bdescriptorFor\b|\bAGENT_REGISTRY\b/,
    );
  });

  it('does not route production runs by importing Codex internals in shared bot/card code', () => {
    const sharedFiles = [
      ...collectTsFiles('src/bot'),
      ...collectTsFiles('src/card'),
      ...collectTsFiles('src/commands'),
      ...collectTsFiles('src/user-actions'),
    ];
    for (const file of sharedFiles) {
      expect(read(file), file).not.toMatch(/agent\/codex/);
      expect(read(file), file).not.toMatch(/agent\/grok/);
      expect(read(file), file).not.toMatch(/agent\/kimi/);
      expect(read(file), file).not.toMatch(/agent\/cursor/);
      expect(read(file), file).not.toMatch(/agent\/antigravity/);
      expect(read(file), file).not.toMatch(/agent\/devin/);
      expect(read(file), file).not.toMatch(/agent\/minimax-code/);
      expect(read(file), file).not.toMatch(/agent\/pi/);
    }
  });

  it('does not keep legacy open access semantics in config helpers', () => {
    const schema = read('src/config/schema.ts');
    expect(schema).not.toMatch(/legacy-open|access\.semantics/);

    const legacyOpenAccessPatterns = [
      /Empty\/undefined = allow everyone/,
      /Empty\/undefined =\s*\n\s*\* respond in all chats it's invited to\./,
      /Empty \/\s*\n\s*\* undefined = no admin restriction/,
      /Empty list = allow all/,
      /if \(!list \|\| list\.length === 0\) return true;/,
    ];
    for (const pattern of legacyOpenAccessPatterns) {
      expect(schema).not.toMatch(pattern);
    }
  });

  it('does not keep isCreator in src/; bot owner is isBotOwner', () => {
    for (const file of collectTsFiles('src')) {
      const source = read(file);
      expect(source, file).not.toMatch(/\bisCreator\b/);
    }
    expect(read('src/policy/access.ts')).toMatch(/\bisBotOwner\b/);
  });

  it('persists profile runtime state through atomic 0600 writes', () => {
    for (const file of [
      'src/session/store.ts',
      'src/workspace/store.ts',
      'src/card/callback-store.ts',
      'src/automations/store.ts',
      'src/automations/wake-file.ts',
    ]) {
      const source = read(file);
      expect(source, file).toContain('writeFileAtomic');
      expect(source, file).toContain('mode: 0o600');
      expect(source, file).not.toMatch(/\bwriteFile\(/);
    }
  });

  it('keeps the agent-kind union only in src/agent/registry.ts', () => {
    const files = [
      ...collectTsFiles('src'),
      ...collectTsFiles('web/src'),
    ].filter((file) => file !== 'src/agent/registry.ts' && !file.endsWith('.d.ts'));
    const strayUnion =
      /['"](?:claude|codex|kimi|grok|cursor|antigravity|devin|minimax-code|pi)['"](?:\s*\|\s*['"](?:claude|codex|kimi|grok|cursor|antigravity|devin|minimax-code|pi)['"]){5}/;
    for (const file of files) {
      const source = read(file)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      expect(source, file).not.toMatch(strayUnion);
    }
  });

  it('spawns agent CLIs only from the JSONL runner or the dedicated Devin ACP runner', () => {
    for (const kind of ['claude', 'codex', 'kimi', 'grok', 'cursor', 'antigravity', 'devin', 'minimax-code', 'pi'] as const) {
      for (const file of collectTsFiles(`src/agent/${kind}`)) {
        if (file === 'src/agent/devin/acp.ts') {
          expect(read(file), file).toMatch(/from ['"]\.\.\/\.\.\/platform\/spawn['"]/);
          expect(read(file), file).toMatch(/\bspawnProcess\b/);
          continue;
        }
        expect(read(file), file).not.toMatch(/\bspawnProcess\b/);
      }
    }
    expect(read('src/agent/runner/jsonl-cli-runner.ts')).toMatch(/\bspawnProcess\b/);
  });

  it('does not keep leftover in-process continuation maps on the channel', () => {
    const forbidden = [
      /\bpendingHintByScope\b/,
      /\bcontinueByScope\b/,
      /\bconsecutiveByScope\b/,
      /\btakeContinueRequest\b/,
      /\brebuildPendingHints\b/,
      /\brebuildConsecutive\b/,
    ];
    const stray: string[] = [];
    for (const file of collectTsFiles('src')) {
      const source = read(file);
      for (const pattern of forbidden) {
        if (pattern.test(source)) stray.push(`${file}: ${pattern.source}`);
      }
    }
    expect(stray, stray.join('\n')).toEqual([]);
  });

  it('does not keep journal delivery lock, live-notice set, or streamed staging skip', () => {
    const forbidden = [
      /\bwithDelivery\b/,
      /\bisDelivering\b/,
      /\bnoteDelivery\b/,
      /\bliveNoticeSends\b/,
      /\bstageOnly\b/,
      /\balreadyStreamed\b/,
    ];
    const stray: string[] = [];
    for (const file of collectTsFiles('src')) {
      const source = read(file);
      for (const pattern of forbidden) {
        if (pattern.test(source)) stray.push(`${file}: ${pattern.source}`);
      }
    }
    expect(stray, stray.join('\n')).toEqual([]);
    expect(read('src/bot/turn-journal.ts')).not.toMatch(
      /^\s+(async\s+)?update\s*\(\s*turnId/m,
    );
    expect(read('src/bot/turn-journal.ts')).toMatch(/\bstageReply\b/);
    expect(read('src/bot/turn-journal.ts')).toMatch(/\bredeliver\b/);
  });

  it('does not keep the outbound UUID in-flight guard', () => {
    const forbidden = [
      /\binflightByUuid\b/,
      /\boutboundInFlight\b/,
      /\battachOutboundUuid\b/,
      /\bstripOutboundUuid\b/,
    ];
    const stray: string[] = [];
    for (const file of collectTsFiles('src')) {
      const source = read(file);
      for (const pattern of forbidden) {
        if (pattern.test(source)) stray.push(`${file}: ${pattern.source}`);
      }
    }
    expect(stray, stray.join('\n')).toEqual([]);
    expect(read('src/bot/feishu-link.ts')).toMatch(/wrapChannelOutbound/);
    expect(read('src/bot/channel.ts')).not.toMatch(/wrapChannelOutbound/);
    expect(read('src/bot/self-message.ts')).toMatch(/'getChatMode'/);
    expect(read('src/bot/self-message.ts')).toMatch(/'message\.list'/);
    expect(read('src/bot/self-message.ts')).toMatch(/'cardkit\.card\.update'/);
    expect(read('src/bot/channel.ts')).not.toMatch(/outageEpoch: \(\) => 0/);
    expect(read('src/bot/channel.ts')).toMatch(/getLink: \(\) => feishuLink/);
    expect(read('package.json')).toMatch(/"@larksuite\/channel@0\.7\.1": "patches\/@larksuite__channel@0\.7\.1\.patch"/);
    expect(read('patches/@larksuite__channel@0.7.1.patch')).toMatch(/payload\.uuid = args\.uuid/);
    expect(read('src/bot/feishu-delivery.ts')).toMatch(/\bupdateCard\b/);
    expect(read('src/bot/feishu-delivery.ts')).not.toMatch(/\bupdateCardById\b/);
  });

  it('uses one Feishu error classifier and does not time the stream lifetime', () => {
    const forbidden = [
      /\bisBusiness4xx\b/,
      /\bisLinkFailureError\b/,
      /\bLINK_ERRNO\b/,
      /\bLINK_MESSAGE\b/,
    ];
    const stray: string[] = [];
    for (const file of collectTsFiles('src')) {
      const source = read(file);
      for (const pattern of forbidden) {
        if (pattern.test(source)) stray.push(`${file}: ${pattern.source}`);
      }
    }
    expect(stray, stray.join('\n')).toEqual([]);
    expect(read('src/bot/feishu-error.ts')).toMatch(/\bexport function classify\b/);
    expect(read('src/bot/feishu-link.ts')).toMatch(/\bclassify\b/);
    expect(read('src/bot/channel.ts')).toMatch(/\bclassify\b/);
    expect(read('src/bot/self-message.ts')).not.toMatch(
      /const OUTBOUND_OPS = \[[^\]]*'stream'[^\]]*\] as const/,
    );
  });

  it('does not keep leftover stream remainder or streamFinalized delivery signals', () => {
    const forbidden = [
      /\bdeliverUnseenStreamFallback\b/,
      /\bremainderReplyState\b/,
      /\bstreamedBody\b/,
      /\blastStreamedText\b/,
      /\bvisibleStreamText\b/,
      /\bStreamPatchStatus\b/,
      /\bthrowIfStreamPatchFailed\b/,
      /\bliveStreamFinalize\b/,
      /\blastStreamPatch\b/,
      /\bnoteStreamFinalized\b/,
      /\bstreamFinalized\b/,
      /\bunseenStreamFallback\b/,
      /\bfailStreamPatchesAfterFirst\b/,
    ];
    const files = [
      ...collectTsFiles('src'),
      ...collectTsFiles('tests').filter((file) => file !== 'tests/static/contracts.test.ts'),
    ];
    const stray: string[] = [];
    for (const file of files) {
      const source = read(file);
      for (const pattern of forbidden) {
        if (pattern.test(source)) stray.push(`${file}: ${pattern.source}`);
      }
    }
    expect(stray, stray.join('\n')).toEqual([]);
    expect(existsSync(join(root, 'src/bot/stream-fallback.ts'))).toBe(false);
    expect(existsSync(join(root, 'tests/unit/bot/stream-fallback.test.ts'))).toBe(false);
  });

  it('does not keep leftover usesNativeSessionId or usesFinalAnswerReply wrappers', () => {
    const forbidden = [/\busesNativeSessionId\b/, /\busesFinalAnswerReply\b/];
    const webFiles = collectTsFiles('web/src');
    expect(webFiles.every((file) => file.includes('/') && !file.includes('\\'))).toBe(true);
    expect(webFiles).toContain('web/src/views/OnboardWizard.tsx');
    const files = [...collectTsFiles('src'), ...webFiles];
    const stray: string[] = [];
    for (const file of files) {
      const source = read(file);
      for (const pattern of forbidden) {
        if (pattern.test(source)) stray.push(`${file}: ${pattern.source}`);
      }
    }
    expect(stray, stray.join('\n')).toEqual([]);
  });
});
