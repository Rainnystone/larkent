import { defineDescriptor } from '../definition';
import { resolveExecutablePath, resolveFirstAvailableBinary } from '../../platform/executable';
import { MinimaxCodeAdapter } from './adapter';
import { MAX_MINIMAX_CODE_FILES } from './argv';
import { minimaxCodeMetadata } from './metadata';
import { minimaxCodeStderrSignatures } from './stderr-signatures';

export const minimaxCodeDescriptor = defineDescriptor({
  ...minimaxCodeMetadata,
  // `mcode exec --file` accepts absolute paths (verified against mcode 0.8.3).
  acceptsImagePaths: true,
  // Excess images are rejected during media normalization instead of failing
  // the whole turn in the adapter.
  maxImageAttachments: MAX_MINIMAX_CODE_FILES,
  acceptsRawResumeHandle: true,
  listResumeHistory: async () => [],
  detectionOrder: 7,
  stderrSignatures: minimaxCodeStderrSignatures,
  resolveProfileBinary: (profile) => profile.agent.binaryPath,
  detectBinary: (command) => command
    ? resolveExecutablePath(command)
    : resolveFirstAvailableBinary(minimaxCodeMetadata.binaryNames),
  create: ({ profile, larkChannel }) => new MinimaxCodeAdapter({
    binary: profile.agent.binaryPath ?? minimaxCodeMetadata.binaryNames[0],
    agentOptions: profile.agent.options,
    larkChannel,
  }),
});
