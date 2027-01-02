import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { spawnProcess, type SpawnedProcessByStdio } from '../platform/spawn';
import { getSecret, type KeystorePaths } from './keystore';
import { paths } from './paths';
import type { AppConfig, ProviderConfig, SecretInput, SecretRef } from './schema';
import { secretKeyForApp } from './schema';

/**
 * Bridge runtime secret resolver. Mirrors the lark-cli `ResolveSecretInput`
 * contract so secrets can stay out of `config.json` via:
 *
 *   - plain string                              → as-is
 *   - "${VAR_NAME}" template                    → process.env[VAR_NAME]
 *   - { source: "env", id: "VAR", ... }         → process.env[VAR] (+ allowlist)
 *   - { source: "file", id: "/path", ... }      → contents of file
 *   - { source: "exec", id, provider, ... }     → spawn provider command, JSON RPC
 *
 * The same pipeline resolves the account app secret and MCP `auth` inputs.
 * Only the account app secret passes `appSecretId` so the self-bridge exec
 * short-circuit may fall back to the keystore's `app-<appId>` key; every
 * other credential (MCP) reads the exact `id` only.
 *
 * Errors are classified with `code` and `source` only and never echo secret
 * values, file contents, or exec-provider stdout/stderr.
 */

const ENV_TEMPLATE_RE = /^\$\{([A-Z][A-Z0-9_]{0,127})\}$/;

const DEFAULT_PROVIDER = 'default';

const DEFAULT_EXEC_TIMEOUT_MS = 5_000;
const DEFAULT_EXEC_MAX_OUTPUT = 64 * 1024;

export type SecretSource = 'plain' | 'template' | 'env' | 'file' | 'exec';
export type SecretErrorCode =
  | 'missing'
  | 'empty'
  | 'env-missing'
  | 'env-not-allowlisted'
  | 'file-read-failed'
  | 'exec-provider-no-command'
  | 'exec-failed-to-start'
  | 'exec-timeout'
  | 'exec-output-too-large'
  | 'exec-failed'
  | 'exec-invalid-json'
  | 'exec-secret-missing'
  | 'keystore-missing'
  | 'keystore-error'
  | 'unsupported-form';

export class SecretResolutionError extends Error {
  readonly code: SecretErrorCode;
  readonly source: SecretSource;
  constructor(code: SecretErrorCode, source: SecretSource) {
    super(code + ' (' + source + ')');
    this.name = 'SecretResolutionError';
    this.code = code;
    this.source = source;
  }
}

export interface ResolveSecretOptions {
  /** Account app-secret lookup only: the self-bridge exec path may fall back to app-<id>. */
  appSecretId?: string;
}

export async function resolveAppSecret(
  cfg: AppConfig,
  secretPaths: KeystorePaths = paths,
): Promise<string> {
  const appId = cfg.accounts.app.id;
  return resolveSecretInput(cfg.accounts.app.secret, cfg.secrets, secretPaths, { appSecretId: appId });
}

export async function resolveSecretInput(
  input: SecretInput | undefined,
  secretsCfg: AppConfig['secrets'],
  secretPaths: KeystorePaths = paths,
  options: ResolveSecretOptions = {},
): Promise<string> {
  if (input === undefined || input === null) throw new SecretResolutionError('missing', 'plain');
  if (typeof input === 'string') return resolvePlainOrTemplate(input);
  if (typeof input !== 'object' || Array.isArray(input)) throw new SecretResolutionError('unsupported-form', 'plain');
  const ref = input as Partial<SecretRef>;
  if ((ref.source !== 'env' && ref.source !== 'file' && ref.source !== 'exec')
    || typeof ref.id !== 'string' || ref.id.length === 0
    || (ref.provider !== undefined && (typeof ref.provider !== 'string' || ref.provider.length === 0))) {
    throw new SecretResolutionError('unsupported-form', 'plain');
  }
  const parsed = ref as SecretRef;
  switch (parsed.source) {
    case 'env':
      return resolveEnvRef(parsed, lookupProvider(secretsCfg, parsed));
    case 'file':
      return resolveFileRef(parsed, lookupProvider(secretsCfg, parsed));
    case 'exec':
      return resolveExecRef(parsed, lookupProvider(secretsCfg, parsed), secretPaths, options.appSecretId);
  }
}

function resolvePlainOrTemplate(value: string): string {
  if (!value) throw new SecretResolutionError('empty', 'plain');
  const m = ENV_TEMPLATE_RE.exec(value);
  if (m) {
    const name = m[1] as string;
    const v = process.env[name];
    if (!v) throw new SecretResolutionError('env-missing', 'template');
    return v;
  }
  return value;
}

function lookupProvider(
  secretsCfg: AppConfig['secrets'],
  ref: SecretRef,
): ProviderConfig | undefined {
  if (!secretsCfg?.providers) return undefined;
  const name = ref.provider ?? secretsCfg.defaults?.[ref.source] ?? DEFAULT_PROVIDER;
  return secretsCfg.providers[name];
}

function resolveEnvRef(ref: SecretRef, pc: ProviderConfig | undefined): string {
  if (pc?.allowlist && pc.allowlist.length > 0 && !pc.allowlist.includes(ref.id)) {
    throw new SecretResolutionError('env-not-allowlisted', 'env');
  }
  const v = process.env[ref.id];
  if (!v) throw new SecretResolutionError('env-missing', 'env');
  return v;
}

async function resolveFileRef(ref: SecretRef, pc: ProviderConfig | undefined): Promise<string> {
  const path = pc?.path ? join(pc.path, ref.id) : ref.id;
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    throw new SecretResolutionError('file-read-failed', 'file');
  }
  return text.trim();
}

async function resolveExecRef(
  ref: SecretRef,
  pc: ProviderConfig | undefined,
  secretPaths: KeystorePaths,
  appSecretId: string | undefined,
): Promise<string> {
  if (!pc?.command) {
    throw new SecretResolutionError('exec-provider-no-command', 'exec');
  }

  if (isSelfBridgeCommand(pc.command, pc.args)) {
    let candidate: string | undefined;
    try { candidate = await getSecret(ref.id, secretPaths); }
    catch { throw new SecretResolutionError('keystore-error', 'exec'); }
    if (candidate !== undefined) return candidate;
    if (appSecretId !== undefined) {
      let fallback: string | undefined;
      try { fallback = await getSecret(secretKeyForApp(appSecretId), secretPaths); }
      catch { throw new SecretResolutionError('keystore-error', 'exec'); }
      if (fallback !== undefined) return fallback;
    }
    throw new SecretResolutionError('keystore-missing', 'exec');
  }

  return spawnExecProvider(pc, ref);
}

function isSelfBridgeCommand(command: string, args: string[] | undefined): boolean {
  if (command === paths.secretsGetterScript) return true;
  if (command === `${paths.secretsGetterScript}.cmd`) return true;
  if (args && args.length >= 2) {
    const a = args[args.length - 2];
    const b = args[args.length - 1];
    if (a === 'secrets' && b === 'get') return true;
  }
  return false;
}

async function spawnExecProvider(pc: ProviderConfig, ref: SecretRef): Promise<string> {
  const timeoutMs = pc.noOutputTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
  const maxOutput = pc.maxOutputBytes ?? DEFAULT_EXEC_MAX_OUTPUT;
  const providerName = ref.provider ?? DEFAULT_PROVIDER;

  return new Promise<string>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {};
    if (pc.passEnv) {
      for (const k of pc.passEnv) {
        const v = process.env[k];
        if (v) env[k] = v;
      }
    }
    if (pc.env) Object.assign(env, pc.env);

    const child = spawnProcess(pc.command!, pc.args ?? [], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as SpawnedProcessByStdio<Writable, Readable, Readable>;

    let stdout = '';
    let truncated = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new SecretResolutionError('exec-timeout', 'exec'));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated) return;
      if (stdout.length + chunk.length > maxOutput) {
        truncated = true;
        child.kill('SIGKILL');
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', () => {
      // Drain provider stderr without retaining or echoing it.
    });

    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new SecretResolutionError('exec-failed-to-start', 'exec'));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (truncated) {
        reject(new SecretResolutionError('exec-output-too-large', 'exec'));
        return;
      }
      if (code !== 0) {
        reject(new SecretResolutionError('exec-failed', 'exec'));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as {
          values?: Record<string, string>;
          errors?: Record<string, { message?: string }>;
        };
        const value = parsed.values?.[ref.id];
        if (typeof value === 'string') {
          resolve(value);
          return;
        }
        reject(new SecretResolutionError('exec-secret-missing', 'exec'));
      } catch {
        reject(new SecretResolutionError('exec-invalid-json', 'exec'));
      }
    });

    const request = JSON.stringify({
      protocolVersion: 1,
      provider: providerName,
      ids: [ref.id],
    });
    child.stdin.end(request);
  });
}
