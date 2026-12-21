import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSecret } from '../../../src/config/keystore';
import type { AppConfig, ProviderConfig, SecretInput } from '../../../src/config/schema';
import {
  SecretResolutionError,
  resolveAppSecret,
  resolveSecretInput,
} from '../../../src/config/secret-resolver';

const cleanups: Array<() => Promise<void>> = [];
const savedEnv = new Map<string, string | undefined>();
function setEnv(key: string, value: string | undefined) {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}
afterEach(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  savedEnv.clear();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-secret-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function keystorePaths() {
  const dir = await tempDir();
  return { secretsFile: join(dir, 'secrets.enc'), keystoreSaltFile: join(dir, '.keystore.salt') };
}
async function expectSafeError(promise: Promise<unknown>, code: string, source: string, forbidden: string[] = []) {
  const error = await promise.then(() => undefined, (err: unknown) => err);
  expect(error, 'must reject').toBeInstanceOf(SecretResolutionError);
  const typed = error as SecretResolutionError;
  expect(typed.code).toBe(code);
  expect(typed.source).toBe(source);
  const text = JSON.stringify({ message: typed.message, code: typed.code, source: typed.source });
  for (const value of forbidden) expect(text).not.toContain(value);
  return typed;
}
async function scriptProvider(dir: string, body: string) {
  const script = join(dir, 'provider.cjs');
  await writeFile(script, body);
  return { command: process.execPath, args: [script] } as Pick<ProviderConfig, 'command' | 'args'>;
}
const echoProvider = `let s='';process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>{const r=JSON.parse(s);process.stdout.write(JSON.stringify({values:{[r.ids[0]]:'exec-value-sentinel'}}));});`;

describe('MCP credential secret resolution', () => {
  it('resolves plain strings and ${VAR} env templates without the app-secret path', async () => {
    const paths = await keystorePaths();
    expect(await resolveSecretInput('plain-value', undefined, paths)).toBe('plain-value');
    setEnv('MCP_TEST_TOKEN', 'template-value');
    expect(await resolveSecretInput('${MCP_TEST_TOKEN}', undefined, paths)).toBe('template-value');
    await expectSafeError(resolveSecretInput('', undefined, paths), 'empty', 'plain');
    setEnv('MCP_TEST_UNSET', undefined);
    await expectSafeError(resolveSecretInput('${MCP_TEST_UNSET}', undefined, paths), 'env-missing', 'template', ['MCP_TEST_UNSET']);
  });

  it('resolves env SecretRefs with providers, defaults, and allowlists across shared secrets config', async () => {
    const paths = await keystorePaths();
    setEnv('MCP_ALLOWED', 'env-value-sentinel');
    setEnv('MCP_BLOCKED', 'blocked-sentinel');
    const secrets: AppConfig['secrets'] = {
      providers: {
        strict: { source: 'env', allowlist: ['MCP_ALLOWED'] },
        other: { source: 'env', allowlist: ['MCP_BLOCKED'] },
      },
      defaults: { env: 'strict' },
    };
    expect(await resolveSecretInput({ source: 'env', id: 'MCP_ALLOWED' }, secrets, paths)).toBe('env-value-sentinel');
    expect(await resolveSecretInput({ source: 'env', provider: 'strict', id: 'MCP_ALLOWED' }, secrets, paths)).toBe('env-value-sentinel');
    await expectSafeError(resolveSecretInput({ source: 'env', id: 'MCP_BLOCKED' }, secrets, paths), 'env-not-allowlisted', 'env', ['blocked-sentinel']);
    await expectSafeError(resolveSecretInput({ source: 'env', provider: 'other', id: 'MCP_ALLOWED' }, secrets, paths), 'env-not-allowlisted', 'env', ['env-value-sentinel']);
    setEnv('MCP_MISSING', undefined);
    await expectSafeError(resolveSecretInput({ source: 'env', id: 'MCP_MISSING' }, undefined, paths), 'env-missing', 'env');
  });

  it('resolves file SecretRefs with provider base paths and never echoes contents or paths on failure', async () => {
    const dir = await tempDir();
    const paths = await keystorePaths();
    await writeFile(join(dir, 'token.txt'), '  file-secret-sentinel\n');
    const secrets: AppConfig['secrets'] = { providers: { files: { source: 'file', path: dir } } };
    expect(await resolveSecretInput({ source: 'file', provider: 'files', id: 'token.txt' }, secrets, paths))
      .toBe('file-secret-sentinel');
    await expectSafeError(
      resolveSecretInput({ source: 'file', provider: 'files', id: 'missing-secret-sentinel.txt' }, secrets, paths),
      'file-read-failed', 'file', ['missing-secret-sentinel'],
    );
  });

  it('resolves exec providers and sanitizes failures without provider stderr, stdout or error text', async () => {
    const dir = await tempDir();
    const paths = await keystorePaths();
    const ok = await scriptProvider(dir, echoProvider);
    const secrets: AppConfig['secrets'] = { providers: { exec: { source: 'exec', ...ok } } };
    expect(await resolveSecretInput({ source: 'exec', provider: 'exec', id: 'any-id' }, secrets, paths))
      .toBe('exec-value-sentinel');

    const failScript = join(dir, 'fail.cjs');
    await writeFile(failScript, "process.stderr.write('stderr-secret-sentinel'); process.stdout.write('stdout-secret-sentinel'); process.exit(3);");
    await expectSafeError(
      resolveSecretInput({ source: 'exec', provider: 'exec', id: 'any-id' }, { providers: { exec: { source: 'exec', command: process.execPath, args: [failScript] } } }, paths),
      'exec-failed', 'exec', ['stderr-secret-sentinel', 'stdout-secret-sentinel'],
    );

    const badJson = join(dir, 'bad.cjs');
    await writeFile(badJson, "process.stdout.write('json-secret-sentinel{');");
    await expectSafeError(
      resolveSecretInput({ source: 'exec', provider: 'exec', id: 'any-id' }, { providers: { exec: { source: 'exec', command: process.execPath, args: [badJson] } } }, paths),
      'exec-invalid-json', 'exec', ['json-secret-sentinel'],
    );

    const providerError = join(dir, 'err.cjs');
    await writeFile(providerError, "process.stdout.write(JSON.stringify({errors:{x:{message:'provider-secret-sentinel'}}}));");
    await expectSafeError(
      resolveSecretInput({ source: 'exec', provider: 'exec', id: 'x' }, { providers: { exec: { source: 'exec', command: process.execPath, args: [providerError] } } }, paths),
      'exec-secret-missing', 'exec', ['provider-secret-sentinel'],
    );
  });

  it('short-circuits the self-bridge exec provider to the keystore by exact id and never falls back to the app-secret key', async () => {
    const paths = await keystorePaths();
    await setSecret('app-cli_test', 'app-secret-sentinel', paths);
    await setSecret('mcp-my-plugin-drive', 'mcp-secret-sentinel', paths);
    const selfBridge: ProviderConfig = { source: 'exec', command: process.execPath, args: ['synthetic', 'secrets', 'get'] };
    const secrets: AppConfig['secrets'] = { providers: { bridge: selfBridge }, defaults: { exec: 'bridge' } };
    expect(await resolveSecretInput({ source: 'exec', provider: 'bridge', id: 'mcp-my-plugin-drive' }, secrets, paths))
      .toBe('mcp-secret-sentinel');
    await expectSafeError(
      resolveSecretInput({ source: 'exec', provider: 'bridge', id: 'mcp-missing' }, secrets, paths),
      'keystore-missing', 'exec', ['app-secret-sentinel', 'mcp-secret-sentinel'],
    );
    const cfg = {
      accounts: { app: { id: 'cli_test', secret: { source: 'exec', provider: 'bridge', id: 'missing-app-ref' } as SecretInput, tenant: 'feishu' as const } },
      secrets,
    };
    expect(await resolveAppSecret(cfg, paths)).toBe('app-secret-sentinel');
  });

  it('maps malformed secret forms to safe errors with code and source only', async () => {
    const paths = await keystorePaths();
    await expectSafeError(resolveSecretInput(undefined as unknown as SecretInput, undefined, paths), 'missing', 'plain');
    await expectSafeError(resolveSecretInput({ source: 'bogus', id: 'x' } as unknown as SecretInput, undefined, paths), 'unsupported-form', 'plain', ['bogus']);
  });
});
