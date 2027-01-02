# pi (Pi 1.12.0)

Package: `@earendil-works/pi-coding-agent` 1.12.0. Real captures used the
`deepseek/deepseek-flash` model with max thinking (except where noted).

Spawn: the Windows npm shim `pi` resolves to
`<bridge node> <npm>/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`
with argv:

```
--mode json --model deepseek/deepseek-flash --thinking <level>
--append-system-prompt <TMP> --no-approve --offline
--tools read,grep,find,ls --no-extensions --no-mcp
```

The user prompt travels on stdin; `--append-system-prompt` is a temporary
file holding the bridge system prompt. `--session-id` is added only when
resuming.

Captured scenarios: `answer-only`, `stop-mid-answer`, `error-unknown-model`.
All three are real runs of the locally installed, logged-in CLI.

Observed:

- The first record is `{"type":"session","version":3,"id":...,"timestamp":...,"cwd":...}`.
  Its `id` is the resume handle; the bridge emits it once as `system`.
- `agent_start`, `turn_start`, `turn_end` and `agent_end` bracket the run.
  `message_start`/`message_end` for `system`, `user` and `toolResult` roles
  are present but ignored; the system message carries the full Pi prompt and
  available tools/skills metadata.
- Assistant output streams as `message_update` records with
  `assistantMessageEvent.type` in `thinking_start|thinking_delta|thinking_end`,
  `text_start|text_delta|text_end`, `toolcall_start|toolcall_delta|toolcall_end`.
  `message_end` for `role:"assistant"` carries the authoritative `content`
  blocks, `stopReason`, `provider`, `model`, `usage` (`input`, `output`,
  `cacheRead`, `reasoning`, `cost.total`) and, on failure, `errorMessage`.
- `answer-only` exited 0 with `message_end.stopReason:"stop"` and
  `{"type":"agent_settled","aborted":false}`; the translator emits
  `final_text` and `done` with the session `resumeHandle`.
- `error-unknown-model` used `--model deepseek/lark-nonexistent-model-0`. Pi
  warned on stderr (`Model "lark-nonexistent-model-0" not found for provider
  "deepseek". Using custom model id.`), then the provider returned a 400
  `errorMessage`; the assistant message ended with `stopReason:"error"`,
  `agent_settled.aborted` was false, and **the process still exited 0**.
  The translator must therefore decide errors from the event stream, not the
  exit code.
- `stop-mid-answer` used `--thinking off` so the stop lands during visible
  answer text. The harness sent SIGTERM to the process group 800 ms after the
  first `text_delta` (around the middle of the count); Pi exited with code 1
  without emitting `agent_settled`, leaving the streamed partial answer as
  pending text that `finish('interrupted')` releases with `heldBack: true`.

Not captured:

- `narration-tool-answer`, `two-tools` and `long-tool` are **absent**: no
  committed real tool-call transcript exists for this kind. A local `ls` probe
  confirmed the `tool_execution_start`/`tool_execution_end` shape
  (`toolCallId`, `toolName`, `args`, `result.content`, `isError`), and tool
  pairing / serialization is covered by `tests/unit/agent/pi-jsonl.test.ts`
  and the synthetic boundary sequences, which are characterization inputs and
  not evidence of CLI behaviour. `toolCaptureKinds` excludes `pi`.

Record format follows the shared `transcripts/README.md`; `t` is milliseconds
since spawn. The command header masks the model, temporary system-prompt path,
and cwd. No credentials or user secrets are included; home paths, local skill
lists and ids are sanitized by `tests/helpers/capture-transcripts.ts`.
