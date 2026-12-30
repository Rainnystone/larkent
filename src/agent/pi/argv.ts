import type { EffectiveAccess } from '../types';
import {
  piToolsForAccess,
  type PiThinkingLevel,
} from './options';

export interface BuildPiArgsInput {
  /** Explicit provider/id model; never omitted so Pi cannot fall back to its global default. */
  model: string;
  thinking: PiThinkingLevel;
  /** Absolute path to the temporary system-prompt file passed to --append-system-prompt. */
  systemPromptFile: string;
  /** Present only when resuming a Pi session. */
  sessionId?: string;
  /** Decides the tool whitelist; missing access is treated as read-only by the adapter. */
  access: EffectiveAccess;
}

/**
 * Prompt travels on stdin and the script pins --mode json with --no-approve and
 * --offline. No positional prompt and no -p/--print: --mode json runs headless
 * in one shot and exits after agent_settled (verified against Pi 1.12.0).
 */
export function buildPiArgs(input: BuildPiArgsInput): string[] {
  const args = [
    '--mode',
    'json',
    '--model',
    input.model,
    '--thinking',
    input.thinking,
    '--append-system-prompt',
    input.systemPromptFile,
    '--no-approve',
    '--offline',
  ];
  if (input.sessionId) {
    args.push('--session-id', input.sessionId);
  }
  const tools = piToolsForAccess(input.access);
  if (tools) {
    args.push('--tools', tools.join(','), '--no-extensions', '--no-mcp');
  }
  return args;
}
