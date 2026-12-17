import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface FakeLarkCliResponse {
  /** Exit code; defaults to 0. */
  code?: number;
  /** JSON value printed on stdout as one line (ignored when `stdout` is set). */
  json?: unknown;
  stdout?: string;
  stderr?: string;
}

export interface FakeLarkCliCall {
  args: string[];
  env: {
    LARK_CHANNEL?: string;
    LARK_CHANNEL_PROFILE?: string;
    LARK_CHANNEL_HOME?: string;
    LARK_CHANNEL_CONFIG?: string;
    LARKSUITE_CLI_CONFIG_DIR?: string;
  };
}

export interface FakeLarkCli {
  directory: string;
  calls(): Promise<FakeLarkCliCall[]>;
}

/**
 * Install a fake `lark-cli` on PATH. Each invocation records its argv and
 * profile environment, then consumes the next planned response; an unexpected
 * call fails loudly instead of reaching a real installation.
 */
export async function installFakeLarkCli(
  root: string,
  responses: readonly FakeLarkCliResponse[],
): Promise<FakeLarkCli> {
  const directory = join(root, 'fake-lark-cli');
  await mkdir(directory, { recursive: true });
  const script = join(directory, 'lark-cli.cjs');
  const planPath = join(directory, 'plan.json');
  const callsPath = join(directory, 'calls.jsonl');
  await writeFile(planPath, JSON.stringify(responses));
  await writeFile(callsPath, '');
  const source = [
    "const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');",
    "const { join } = require('node:path');",
    'const directory = __dirname;',
    'const args = process.argv.slice(2);',
    'const env = {};',
    "const keys = ['LARK_CHANNEL', 'LARK_CHANNEL_PROFILE', 'LARK_CHANNEL_HOME', 'LARK_CHANNEL_CONFIG', 'LARKSUITE_CLI_CONFIG_DIR'];",
    'for (const key of keys) env[key] = process.env[key];',
    "appendFileSync(join(directory, 'calls.jsonl'), JSON.stringify({ args, env }) + '\\n');",
    "const planPath = join(directory, 'plan.json');",
    "const plan = JSON.parse(readFileSync(planPath, 'utf8'));",
    'const next = Array.isArray(plan) ? plan.shift() : undefined;',
    'writeFileSync(planPath, JSON.stringify(plan));',
    "if (!next) { console.error('unexpected lark-cli call: ' + args.join(' ')); process.exit(97); }",
    "const stdout = next.stdout ?? (next.json !== undefined ? JSON.stringify(next.json) : '');",
    "if (stdout) process.stdout.write(stdout.endsWith('\\n') ? stdout : stdout + '\\n');",
    'if (next.stderr) process.stderr.write(next.stderr);',
    'process.exit(next.code ?? 0);',
  ].join('\n');
  await writeFile(script, source);
  if (process.platform === 'win32') {
    await writeFile(join(directory, 'lark-cli.CMD'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    await writeFile(join(directory, 'lark-cli'), `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
    await chmod(join(directory, 'lark-cli'), 0o755);
  }
  return {
    directory,
    async calls() {
      const text = await readFile(callsPath, 'utf8');
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeLarkCliCall);
    },
  };
}
