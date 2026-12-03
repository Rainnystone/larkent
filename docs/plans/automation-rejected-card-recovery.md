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
- `plugins/automation/skills/automations/SKILL.md`: one retry rule by result category, placed right after the creation paragraph. The duplicate rule in the supersession section points at it. The blanket sentences are removed. The `execution-failed` row of the phrasing table names the cause and the retry.
- `CONTEXT.md`: **definite failure**; the automation operation entry points at it.
- `docs/operations.md`: the recovery section states what closes an operation and what a retry is after that.
- Tests: `tests/unit/automations/operation-result.test.ts`, `tests/unit/automations/operation-recovery.test.ts` (new), one case in `tests/unit/docs/readme-contract.test.ts`, one expectation in `tests/integration/bot/reminder-tools/persistence-and-retries.test.ts`.

## Execution checklist

- [x] Find the real cause before touching code: the bridge log shows the rejection at 13:21 and no card event at the 15:10 retry.
- [x] Write the failing tests for the result, the schema, the skill text and the docs, then implement.
- [ ] Run Standards and Spec reviews on separate agents. Fix what they find.
- [ ] Answer the automated reviews on the pull request (Codex, Cursor Bugbot, Devin). Fix what they found, each behind a failing test first.
- [ ] Run typecheck, build and the Windows jobs locally, and record what the host cannot run.
- [ ] Hosted CI cannot run now: the Actions quota is exhausted. Its result belongs in the PR, not in this file.

## Acceptance and rollback

Correctness first. The bridge behaves as before: a known rejection is preserved, the same id replays it, and a new operation retries. What changes is what a client reads. An agent that meets a rejected confirm card now finds the next step in the result, in the schema and in the skill, and each says the same thing.

Rollback is a revert. No stored data changes and no migration are involved.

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
