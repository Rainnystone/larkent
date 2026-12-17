# minimax-code (mcode 0.8.3)

Spawn: `mcode exec --output-format stream-json --permission full --no-ptc --cwd <CWD> --append-system-prompt <SYSTEM_PROMPT> [--timeout <d>] --input -`
(prompt on stdin, bridge system prompt appended after mcode's own agent identity prompt).

Captured scenarios: `answer-only`, `stop-mid-answer`, `error-unknown-model`. All three are real
runs of the locally installed, logged-in CLI.

Observed:

- Every record carries `schemaVersion`/`sequence`/`timestampMs`/`runId`/`sessionId`/`turnId`.
  `exec.started`, `session.started` (or `session.resumed` with `--session`) and `turn.started`
  are projected before the first item.
- Answer text arrives as `item.started`/`item.updated` records with `item.type: "agent_message"`
  and `contentDelta`; the matching `item.completed` carries the whole text in `content`.
  Reasoning uses the same shape with `item.type: "reasoning"`.
- `turn.completed` carries `model` and `usage` (`inputTokens`/`outputTokens`/`cacheReadTokens`/
  `reasoningTokens`/`totalTokens`, `usageSource`, `usageIncomplete`); `exec.completed` repeats them
  inside `result` and adds `status` plus `output`, which is mcode's own answer selection.
- `error-unknown-model`: mcode requires `provider/model`, so `--model lark-nonexistent-model-0`
  fails with exit code 2 and **no** stdout records — only
  `mcode exec failed: --model must use provider/model or provider/model#variant.` on stderr.
  A slash-shaped unknown model instead succeeds and emits `model.replaced` plus a stderr warning,
  which is why the bridge offers no explicit model for this kind.
- `stop-mid-answer`: SIGTERM after the first `agent_message` item produced `turn.failed`
  (`status: "cancelled"`) and `exec.completed` (`result.status: "cancelled"`, no `output`),
  stderr `mcode exec cancelled: The run was cancelled.` and exit code 130.

Not captured:

- `narration-tool-answer`, `two-tools` and `long-tool` are **absent**: the authorized probe scope
  forbade tool-calling prompts, so no real tool-call transcript exists for this kind. Tool pairing,
  tool-result serialization and shell exit handling are covered by
  `tests/unit/agent/minimax-code-jsonl.test.ts` and by the synthetic boundary sequences in
  `tests/fixtures/transcripts/synthetic-boundaries.ts`, which are characterization inputs and not
  evidence of CLI behaviour. The `tool_call` item shape used there follows mcode 0.8.3's own
  event projector (`item.toolCall` with `id`/`name`/`status`/`input`/`output`/`error`, status
  `1`/`2`/`3` or `started`/`finished`/`failed`); the built-in shell tool is `bash` with
  `{command, timeout}` input.
- `t` is derived from each record's `timestampMs` relative to the first record: the probe captured
  raw stdout, so there is no harness wall clock for the spawn itself.
