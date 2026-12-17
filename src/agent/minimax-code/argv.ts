import type { MinimaxCodePermission, MinimaxCodePromptMode } from './options';

/**
 * `mcode exec --file` accepts at most 20 attachments per run and 100 MB in
 * total; the 21st file fails the whole invocation with "You can attach up to
 * 20 files." (verified against mcode 0.8.3).
 */
export const MAX_MINIMAX_CODE_FILES = 20;

export interface BuildMinimaxCodeArgsInput {
  cwd: string;
  /** Bridge system prompt, appended after mcode's own agent identity prompt. */
  systemPrompt: string;
  permission: MinimaxCodePermission;
  /** PTC wraps tools in `run_code`, which hides real shell commands from the bridge. */
  ptc?: boolean;
  sessionId?: string;
  model?: string;
  promptMode?: MinimaxCodePromptMode;
  effort?: string;
  maxSteps?: number;
  timeout?: string;
  /** Absolute attachment paths; mcode resolves `--file` against `--cwd`. */
  files?: readonly string[];
}

/**
 * `--input -` must stay last: the prompt travels on stdin so it never lands on
 * the process argv, and the scripted test CLIs detect stdin mode by the
 * trailing `-`.
 */
export function buildMinimaxCodeArgs(input: BuildMinimaxCodeArgsInput): string[] {
  const args = [
    'exec',
    '--output-format',
    'stream-json',
    '--permission',
    input.permission,
    input.ptc === true ? '--ptc' : '--no-ptc',
    '--cwd',
    input.cwd,
  ];
  if (input.sessionId) args.push('--session', input.sessionId);
  if (input.model) args.push('--model', input.model);
  args.push('--append-system-prompt', input.systemPrompt);
  if (input.promptMode) args.push('--prompt-mode', input.promptMode);
  if (input.effort) args.push('--effort', input.effort);
  if (input.maxSteps !== undefined) args.push('--max-steps', String(input.maxSteps));
  if (input.timeout) args.push('--timeout', input.timeout);
  for (const file of input.files ?? []) args.push('--file', file);
  args.push('--input', '-');
  return args;
}
