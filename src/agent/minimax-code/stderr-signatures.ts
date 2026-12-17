import type { CliSignature } from '../cli-signatures';

/**
 * No classified mcode stderr signature yet: the only observed failures are the
 * cancellation notice, an invalid `--model` argument and a runtime model
 * fallback warning, none of which needs a user-facing card rewrite.
 */
export const minimaxCodeStderrSignatures: readonly CliSignature[] = Object.freeze([]);
