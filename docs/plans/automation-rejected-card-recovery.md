# Implement rejected confirm card recovery

Baseline: `1382528505cd1cb6c2598e24e895c11c560c0e5e` (`master` after PR #77). Contract: [spec](../specs/automation-rejected-card-recovery.md). This is a single integration workstream, not dual track: the spec, this plan and the tickets land with the code. No external tracker or new session is required.

The code was written first, test-first. The spec, this plan and the tickets were written afterwards and describe what shipped.

## Local ticket graph

1. [Say in the result that a retry is a new operation](../../.scratch/automation-rejected-card-recovery/issues/01-say-new-operation-in-result.md).
2. [Align the skill and the docs with the operation contract](../../.scratch/automation-rejected-card-recovery/issues/02-align-skill-and-docs.md), blocked by 1.

## Seams

Each behaviour is tested at the widest seam that can observe it, and no wider.

- **Result shape**: the operation query over a store-backed draft whose delivery evidence is seeded in the turn journal (`seedDraftDelivery`). It observes the result a client reads without a channel or a model.
- **Schema**: `automationSchema` with a synthetic context. It is the same object the tool returns.
- **Skill text**: the skill file, read from the repository, as the other skill contract tests do.
- **End to end**: the reminder-tools harness, with a synthetic card rejection at both boundaries and a restart. It already pinned that a known rejection is preserved and that a new operation retries.

## Concrete changes

- `src/automations/operation.ts`: `AUTOMATION_RECOVERY`, the recovery form per result category. The rejected-delivery branch of the operation result carries `recovery`.
- `src/automations/tools.ts`: `operationIds.recovery` in `automation.schema` is that object instead of the single string.
- `plugins/automation/skills/automations/SKILL.md`: one retry rule by result category, placed right after the creation paragraph. The duplicate rule in the supersession section points at it. The blanket sentences are removed. The `execution-failed` row of the phrasing table names the cause and the retry, and its `unknown` row keeps only the user-facing sentence.
- `CONTEXT.md`: **definite failure**; the automation operation entry points at it.
- `docs/operations.md`: the recovery section states what closes an operation and what a retry is after that.
- Tests: `tests/unit/automations/operation-result.test.ts`, `tests/unit/automations/operation-recovery.test.ts` (new), one case in `tests/unit/docs/readme-contract.test.ts`, one expectation in `tests/integration/bot/reminder-tools/persistence-and-retries.test.ts`, and the updated row in `tests/process/bridge-tools.test.ts`, which pins what the packaged delivery carries.

## Execution checklist

- [x] Find the real cause before touching code: the bridge log shows the rejection at 13:21 and no card event at the 15:10 retry.
- [x] Write the failing tests for the result, the schema, the skill text and the docs, then implement.
- [x] Run Standards and Spec reviews on separate agents. Fix what they find.
- [x] Answer the automated reviews on the pull request (Codex, Cursor Bugbot, Devin). Fix what they found, each behind a failing test first.
- [x] Run typecheck, build and the Windows jobs locally, and record what the host cannot run.
- [x] Hosted CI was unavailable on 2026-11-23 and runs again. Read its result per file before changing anything; the result belongs in the PR, not in this file.

## Acceptance and rollback

Correctness first. The bridge behaves as before: a known rejection is preserved, the same id replays it, and a new operation retries. What changes is what a client reads. An agent that meets a rejected confirm card now finds the next step in the result, in the schema and in the skill, and each says the same thing.

Rollback is a revert. No stored data changes and no migration are involved.

## Local verification on the owner's host

Hosted CI had been unavailable since 2026-11-23, the Actions quota being exhausted, so the Windows jobs of `ci.yml` were run on this host instead, with what could be kept the same: Node v20.20.2, a detached checkout, a from-scratch install, the same commands in the same order, three workers and the weighted scheduler. What could not: four vCPUs and the hosted image. The run covered `8e8369ef`, the last commit of the first round. Hosted CI runs again since 2026-12-03; its results are on the pull request.

- Static checks pass: install, web build, typecheck, CLI build.
- Shard 1/3: 1101 passed, 17 skipped, 2 failed. Shard 2/3: 1444 passed, 10 skipped. Shard 3/3: 1595 passed, 13 skipped. No test timed out, and no helper process was left behind.
- The opt-in real-script smoke passes on the same checkout.
- The shards ran two at a time, the heavy ones first, then the third alone. All three at once overloaded this host on an earlier change.
- The 2 failures are the two symlink cases in the plugin catalog suite. They fail with `EPERM` because the host cannot create symlinks. They do not touch this change. They were not skipped or worked around; a host that can create symlinks still needs them red when they break. `pnpm ci:local` cannot pass here for that reason.
- Linux and macOS were not run on this host. It has no WSL or Docker. Hosted CI runs both on the pull request.

## Review before the pull request

Standards and Spec were reviewed on separate agents.

- **Standards** found the skill commit typed `docs` while it carried tests. It is typed `fix` now. It also found two duplications, both taken: the `unknown` row of the phrasing table restated the rule paragraph, and the process test pinned the same skill lines as the unit test. The row keeps its user-facing sentence, and the process test pins the packaged delivery with the row alone.
- **Spec** found all nine contract items of the first round implemented and no scope creep. It found one count in the spec that read as six tests instead of seven; the wording is corrected there.

## Automated reviews on the pull request

- **Devin** found that the skill told an agent to retry a rejected revision with the selector of the draft it had already replaced. That draft was closed when the revision was submitted, card or no card, so the retry reached selector validation again and failed with `draft-supersession-conflict` without a card. The first edit of that line had turned "do not omit the selector" into "retry with the same selector". The skill now says to re-query, retry with a new operation that selects the draft still pending, and omit the selector when none is. An end-to-end test pins the conflict and the successful retry.
- **Codex** and **Cursor Bugbot** reported nothing on the first round.

## Known limits and next steps

- **The skill text has not been run against a live model.** The first real rejection after deployment is the test that matters. The agent should name the cause and wait, then submit a new operation when asked to retry.
- **The owner's operation from the incident stays closed.** It needs a new operation regardless of this change.
- **Other `execution-failed` codes carry no `recovery` hint.** Their next step needs a user decision or points at another operation. Add a hint only where the bridge knows the step without that decision.
- **Deploying this does not reopen the skill for a running agent by itself.** The skill is read from the checkout, so it changes as soon as the working tree changes; the result and schema fields need a build and a profile restart.

## Retrospective

What would have caught each miss before review, as a change to the environment rather than to this code:

- **A rule for one branch was written as the rule for all.** "Keep the id" is right for an unknown result and wrong after a definite failure. The skill said it for both, and the failure result was silent. A contract that branches has to be written per branch, where the branch is read.
- **The schema carried the same one-sided wording.** Aligning only the skill would have left the first thing an agent read saying something else. A test now keeps the schema and the skill on the same rule.
- **The incident was diagnosed three times.** The missing scope, then the replayed result, then the skill. Each was true and none was the whole cause. Reading the retry path before promising that a retry would work would have saved two rounds.
- **A new rule duplicated what sat next to it.** Adding the rule paragraph left the `unknown` row of the phrasing table saying the same thing. A test now keeps each half of the rule to one line, so the next edit cannot restate it unnoticed.
- **One skill line was pinned at two seams.** The unit test reads the file; the process test proves the packaged delivery carries it. Pinning the same new lines at both was redundant. The unit test owns the contract, and the process test keeps one row as its witness.
