import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export type PiLaunchErrorCode =
  | 'agent-binary-not-found'
  | 'agent-binary-not-executable'
  | 'agent-binary-launcher-unsupported';

export class PiLaunchError extends Error {
  readonly code: PiLaunchErrorCode;
  readonly detail?: string;

  constructor(code: PiLaunchErrorCode, message: string, detail?: string) {
    super(message);
    this.name = 'PiLaunchError';
    this.code = code;
    this.detail = detail;
  }
}

export interface PiLaunchFs {
  exists(path: string): boolean;
  isFile(path: string): boolean;
  isExecutable(path: string): boolean;
  readFile(path: string): string;
}

export interface PiLaunchPath {
  join(...parts: string[]): string;
  resolve(...parts: string[]): string;
  dirname(path: string): string;
  basename(path: string): string;
  extname(path: string): string;
  isAbsolute(path: string): boolean;
}

export interface PiLaunchInput {
  binary?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  cwd?: string;
  /** Injectable for cross-platform unit tests; defaults to node:fs. */
  fs?: Partial<PiLaunchFs>;
  /** Injectable for cross-platform unit tests; defaults to node:path for the target platform. */
  path?: PiLaunchPath;
}

export interface PiLaunch {
  /** Executable to spawn: bridge node.exe for scripts, or the native Pi executable. */
  command: string;
  /** Arguments preceding the Pi CLI args: [cli.js] for scripts, [] for native executables. */
  argsPrefix: string[];
  /** Resolved cli.js / executable, used for display and diagnostics. */
  resolvedPath: string;
  via: 'node-script' | 'direct-exe';
}

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const WINDOWS_DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
const CLI_JS_REMEDY =
  '请在 profile 的 agent.binaryPath 中填写 Pi 的 dist/bundle/cli.js 绝对路径'
  + '（例如 C:/Users/<user>/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js）。';

const defaultFs: PiLaunchFs = {
  exists: (path) => existsSync(path),
  isFile: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  isExecutable: (path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  readFile: (path) => readFileSync(path, 'utf8'),
};

export function resolvePiLaunch(input: PiLaunchInput = {}): PiLaunch {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const execPath = input.execPath ?? process.execPath;
  const path = input.path ?? (platform === 'win32' ? win32 : posix);
  const fs: PiLaunchFs = { ...defaultFs, ...input.fs };
  const cwd = input.cwd ?? process.cwd();
  const requested = input.binary && input.binary.trim() ? input.binary : 'pi';

  const candidatePaths = locateCandidates(requested, platform, env, path, cwd);
  const existing = candidatePaths.filter((candidate) => fs.exists(candidate) && fs.isFile(candidate));
  if (existing.length === 0) {
    throw new PiLaunchError(
      'agent-binary-not-found',
      'Pi executable not found: ' + requested,
      '未找到 Pi 可执行文件：' + requested
        + '（已查找：' + (candidatePaths.join(', ') || '无候选路径') + '）',
    );
  }

  const failures: Array<{ candidate: string; reason: string }> = [];
  for (const candidate of existing) {
    const ext = path.extname(candidate).toLowerCase();
    if (JS_EXTENSIONS.has(ext)) {
      return nodeScript(execPath, candidate);
    }
    if (platform === 'win32') {
      if (ext === '.exe' || ext === '.com') {
        return directExe(candidate);
      }
      let content: string;
      try {
        content = fs.readFile(candidate);
      } catch (err) {
        failures.push({ candidate, reason: '无法读取 shim 文本：' + errorMessage(err) });
        continue;
      }
      const script = resolveShimScript(content, candidate, path, fs);
      if (script) return nodeScript(execPath, script);
      failures.push({ candidate, reason: '未能从 shim 文本解析出 .js/.mjs/.cjs 入口' });
      continue;
    }
    if (!fs.isExecutable(candidate)) {
      failures.push({ candidate, reason: '文件存在但缺少执行权限（不可执行）' });
      continue;
    }
    return directExe(candidate);
  }

  if (platform !== 'win32' && failures.length > 0) {
    const detail = failures
      .map((failure) => failure.candidate + '（' + failure.reason + '）')
      .join('; ') + '。请检查文件执行权限（例如 chmod +x），或配置可执行的 agent.binaryPath。';
    throw new PiLaunchError(
      'agent-binary-not-executable',
      'pi executable is not executable: ' + (failures[0]?.candidate ?? existing[0] ?? requested),
      detail,
    );
  }

  const detail = failures
    .map((failure) => failure.candidate + '（' + failure.reason + '）')
    .join('; ') + '。' + CLI_JS_REMEDY;
  throw new PiLaunchError(
    'agent-binary-launcher-unsupported',
    'unsupported pi launcher: cannot resolve the Node script from '
      + (failures[0]?.candidate ?? existing[0] ?? requested)
      + '; configure agent.binaryPath to Pi dist/bundle/cli.js',
    detail,
  );
}

function nodeScript(execPath: string, script: string): PiLaunch {
  return {
    command: execPath,
    argsPrefix: [script],
    resolvedPath: script,
    via: 'node-script',
  };
}

function directExe(executable: string): PiLaunch {
  return {
    command: executable,
    argsPrefix: [],
    resolvedPath: executable,
    via: 'direct-exe',
  };
}

function locateCandidates(
  requested: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  path: PiLaunchPath,
  cwd: string,
): string[] {
  const hasSeparator = requested.includes('/') || requested.includes('\\');
  if (path.isAbsolute(requested) || hasSeparator) {
    return [path.resolve(cwd, requested)];
  }
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue.split(platform === 'win32' ? ';' : ':');
  const names = candidateNames(requested, platform, env, path);
  const candidates: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      candidates.push(path.resolve(cwd, dir, name));
    }
  }
  return candidates;
}

function candidateNames(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  path: PiLaunchPath,
): string[] {
  if (platform !== 'win32' || path.extname(command)) return [command];
  const names = [command];
  const pathext = env.PATHEXT ?? env.Pathext ?? WINDOWS_DEFAULT_PATHEXT;
  for (const rawExt of pathext.split(';')) {
    const ext = rawExt.trim();
    if (!ext) continue;
    const name = command + ext;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function resolveShimScript(
  content: string,
  shimPath: string,
  path: PiLaunchPath,
  fs: PiLaunchFs,
): string | undefined {
  const text = content.replace(/^\uFEFF/, '');
  const tokens = tokenizeShim(text);
  const shimDir = path.dirname(shimPath);
  const found: Array<{ script: string; score: number }> = [];
  for (const token of tokens) {
    if (!/\.(?:c|m)?js$/i.test(token)) continue;
    const expanded = expandShimVariables(token, shimDir);
    if (hasUnresolvedVariable(expanded)) continue;
    const absolute = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(shimDir, expanded);
    if (!fs.exists(absolute) || !fs.isFile(absolute)) continue;
    if (found.some((item) => item.script === absolute)) continue;
    found.push({ script: absolute, score: scriptScore(absolute, path) });
  }
  const best = found.sort((a, b) => b.score - a.score)[0];
  return best?.script;
}

function tokenizeShim(text: string): string[] {
  const tokens: string[] = [];
  const quoted = /"([^"\r\n]+)"|'([^'\r\n]+)'/g;
  let stripped = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(text)) !== null) {
    tokens.push(match[1] ?? match[2] ?? '');
    stripped += text.slice(lastIndex, match.index) + ' ';
    lastIndex = quoted.lastIndex;
  }
  stripped += text.slice(lastIndex);
  for (const raw of stripped.split(/\s+/)) {
    const token = raw.replace(/^[(){};,]+/, '').replace(/[(){};,]+$/, '');
    if (token) tokens.push(token);
  }
  return tokens;
}

function expandShimVariables(token: string, shimDir: string): string {
  return token
    .replace(/\$\(\s*\$PSScriptRoot\s*\)/gi, shimDir)
    .replace(/\$\{(?:basedir|PSScriptRoot)\}/gi, shimDir)
    .replace(/\$(?:basedir|PSScriptRoot)\b/gi, shimDir)
    .replace(/%~dp0/gi, shimDir)
    .replace(/%dp0%/gi, shimDir);
}

function hasUnresolvedVariable(value: string): boolean {
  return /%[^%\s]+%/.test(value) || /\$(?:\{|\(|[A-Za-z_])/.test(value);
}

function scriptScore(script: string, path: PiLaunchPath): number {
  const base = path.basename(script).toLowerCase();
  if (base === 'cli.js' || base === 'cli.mjs' || base === 'cli.cjs') return 2;
  if (script.toLowerCase().includes('pi-coding-agent')) return 1;
  return 0;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
