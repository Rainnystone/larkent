# Rejected confirm card: say that the retry is a new operation

Status: implemented, awaiting review. No merge authorization. Baseline: `master` at `1382528` (PR #77 merged).

## Problem and outcome

An agent asked through the automation tool for a new agent task in a group. The bridge built the confirm card and Feishu rejected it: error `99991672`, the app had not been granted the CardKit scope. The bridge did what it is built to do with a known rejection. It reported `execution-failed` / `card-send-failed`, kept the receipt, and never sent that draft again.

The owner granted the scope and restarted the profile. The agent then retried with the original operation id, because that is what the built-in automation skill told it to do: "重试必须保留原编号和同一语义参数", followed by "禁止盲目重发或换编号重建". The same id with the same content replays the stored result, so the agent got the old failure back and no card was attempted. It told the owner the card had failed again. Two more rounds followed before anyone read the bridge log and saw that the last retry had made no card attempt at all.

Two halves of one contract disagreed:

- The bridge keeps a known rejection and expects a **new operation** to retry. Its integration test says so in its title.
- The skill tells the agent to keep the original id on every retry, and the failure result carries no next step. `automation.schema`, the first thing an agent reads, said `recovery: 'query-original-id-before-retry'` for every result.

Outcome: the rejected-card result now says what to do next (`recovery: new-operation`), the schema states the recovery form per result category, the skill states one rule by result category instead of one rule for all, and the glossary names the concept: **definite failure**. The bridge's behaviour is unchanged.

## User stories

1. As an agent, I want a failed confirm card to tell me whether to keep the operation id or start a new one, so that a retry after the cause is fixed does not replay the old failure.
2. As an agent, I want the retry rule stated by result category, so that an unknown result and a definite failure do not share one instruction.
3. As an agent, I want the schema to state the recovery form next to the operation-id contract, so that the first thing I read does not contradict the result I later get.
4. As an owner, I want an unknown result to keep me on the original id, so that a retry never produces a duplicate confirm card or a duplicate task.
5. As an owner, I want the agent to report the cause and wait instead of resubmitting in the same turn, so that a permanent rejection does not leave a trail of closed operations.
6. As an owner, I want the bridge's receipt handling left as it is, so that the retry semantics I can already rely on keep holding after an upgrade.
7. As a reviewer, I want a test that keeps the blanket "keep the id on every retry" wording out of the skill, so that the fix cannot be reverted by a well-meant edit.
8. As a reviewer, I want a test that keeps the retry rule to one statement, so that two paragraphs cannot drift apart again.
9. As a maintainer, I want the words written down, so that code, schema, skill and guide say the same thing and the next person can find the reasoning.
10. As a deployer, I want no data change and no migration, so that rolling this back is a revert and nothing else.
11. As a reader of the operations guide, I want the recovery section to say what happens after a known rejection, so that I can explain an agent's behaviour without reading the source.
12. As an agent that revises a pending draft, I want the supersession section to point at the one retry rule, so that I do not get a second, different rule for the same id.

## Contract

1. A rejected confirm-card delivery keeps reporting `execution-failed` with code `card-send-failed`, `applied: false` and `state: not-applied`. Its data now also carries `recovery: 'new-operation'`.
2. `recovery` appears only where the bridge knows the next step without a user decision. Today that is one result. Results that are still open (`unknown`, `needs-input`, `waiting-confirmation`) and `applied` carry none.
3. `automation.schema` reports `operationIds.recovery` as an object keyed by result category: `unknown` maps to `query-original-id`, `execution-failed` maps to `new-operation`. The single string `query-original-id-before-retry` is gone.
4. Bridge behaviour does not change. The same id with the same content replays the stored result. A rejected operation-bound draft is not flushed. A new operation is the only retry after a definite failure. The tests that pinned this before the change still pass unmodified apart from the added field.
5. The built-in automation skill states the retry rule once, by result category. `unknown`: query with the original id, resubmit with the same id and the same parameters, and stay on that id until the result is known. `execution-failed`: the attempt is over, the original id does not send the card again, and a retry is a new operation with a new id once the cause is addressed. A changed meaning also takes a new id.
6. The skill keeps one prohibition, scoped to `unknown`, where a duplicate card or task is the real risk. The unscoped sentences are gone.
7. The phrasing table of the skill tells the agent to name the cause and to say that a retry is possible once it is addressed.
8. `CONTEXT.md` defines **definite failure**, and the automation operation entry points at it.
9. No stored data changes. No migration. Nothing to undo on a profile.
10. A retry of a rejected revision selects the rejected revision. Submitting a revision closes the draft it replaced before its card is sent, so that draft is not a target again: a new operation that selects it fails with `draft-supersession-conflict` and sends nothing. The skill says so, and its supersession section no longer tells an agent to retry with the same selector.

## Evidence and validation

- **Test-first.** Six new tests failed before the change: the hint on the rejected branch, the schema object, the two branches in the skill, the absent wording, the rule stated once, and the docs contract. A seventh new test, that an open result carries no hint, passed before the change by construction. All seven pass after it.
- **Second round, one finding, two tests.** The new skill-text test failed against the text it replaced. The new end-to-end test pins bridge behaviour that already existed and changed nothing in the bridge, so it passed on its first run.
- **Result shape**, through the operation query with journal-seeded delivery evidence: a rejected delivery reports the hint; a prepared, unsent draft reports none.
- **Schema**, through `automationSchema` with a synthetic context.
- **Skill text**, read from the repository like the other skill contract tests: both branches present, the three old sentences absent, the retry rule on exactly one line.
- **End to end**, through the reminder-tools harness with a synthetic card rejection at both boundaries, before and after a restart: the existing test that preserves a known rejection and lets a new operation retry now also expects the hint. A second test revises a pending draft, rejects the revision's card, and retries: a new operation that selects the superseded original conflicts, and one that selects the rejected revision reaches `waiting-confirmation` with one draft and one new card.
- **Docs contract**: the glossary entry and the guide sentence cannot be dropped silently.
- **Incident evidence**, from the owner's host on 2026-12-03: the bridge log shows the rejection at the card create step with code `99991672`; the tool result of the later retry carries the same operation id and the same draft id as the first attempt; the bridge log around that retry holds no card event.
- **Not verified**: no live model run against the new skill text. The owner's profiles run the previous build until this is deployed. The first real rejection after deployment is the test that matters.
- **Two-axis review before the pull request** (Standards and Spec, on separate agents). Standards found the skill commit typed `docs` while it carried tests, and two duplications: the `unknown` row of the phrasing table restated the rule paragraph, and the process test pinned the same skill lines as the unit test. The commit is typed `fix` now, the row keeps only its user-facing sentence, and the process test pins the packaged delivery with the row alone. Spec found all nine contract items of the first round implemented and no scope creep, and one count in this section that read as six tests instead of seven; fixed here.
- **Automated reviews on the pull request** (Codex, Cursor Bugbot, Devin). Devin found that the skill told an agent to retry a rejected revision with the selector of the draft it had already replaced. That draft is closed, so the retry conflicts and sends no card. The skill now points that retry at the rejected revision, and an end-to-end test pins both the conflict and the successful retry. Codex and Cursor reported nothing.
- **Windows jobs on the owner's host**, as a local stand-in while hosted CI was unavailable: the same Node as CI, a fresh checkout, three shards and the static checks, on `8e8369ef`. Everything passed except the two symlink cases the host cannot run. Details are in the plan.
- **Hosted CI** runs on the pull request. Its result, file by file, is recorded there.

## Out of scope

- Re-sending the card when the same id is resubmitted after a rejection. See the rejected alternative below.
- A `recovery` hint on other `execution-failed` codes: expired draft, superseded draft, same-name confirmed, target gone, chat unavailable. Their next step needs a user decision or points at another operation, and the skill's rule already covers them.
- A `recovery` hint on `unknown` results. Their handling is correct and the skill states it.
- The agent system prompt.
- The owner's operation from the incident. It is closed and needs a new operation regardless of this change.

## Methodology

The code was built test-first. The spec, this plan and the tickets land with the code, as the repo's single integration workstream. Ask Matt's `writing-for-agents` shaped the skill text: give each branch its target behaviour instead of a prohibition, keep one meaning in one place, and put the rule where it is read. `to-spec`, `to-tickets`, `code-review` and `pr` shaped the documents and the review.

## Resolved implementation details

- **Align the skill to the code, and make the result say it too.** The owner asked whether the skill alone should move. It must: the code and its tests define the behaviour, and the skill described a different one. But an agent reads the result at the moment of failure, while the skill paragraph sits far back in its context by then. So the result carries the next step as well, and the schema, which had the same one-sided wording, changed with it.
- **Rejected: let the same id re-send after a rejection.** It would make the natural retry work. It would also reverse a tested decision for every model-initiated draft, and a permanent rejection would then cost a card attempt on every retry. Nothing in the incident shows that decision wrong; only the wording was.
- **Rejected: a `recovery` hint on every result.** Most results do not need one, and on `unknown` results it would repeat what the category already says.
- **Positive wording over prohibition.** The old text steered by banning a new id. A ban keeps the banned behaviour in view and gives the failure branch nothing to aim at. The new text gives each result category its action and keeps one ban, scoped to `unknown`.
- **One rule, stated once.** The retry rule appeared in two paragraphs and both said "keep the id". The supersession paragraph now points at the single rule, and a test keeps the rule to one line.
- **The hint is a token, not a sentence.** `new-operation` is the same token in the schema and in the result, so an agent links the two without parsing prose.
