# 02: Align the skill and the docs with the operation contract

**What to build:** An agent that follows the built-in automation skill keeps the original operation id after an `unknown` result and starts a new operation after a definite failure. The glossary and the operations guide say the same, so a reader who was not there can explain what the agent will do.

**Blocked by:** 01: Say in the result that a retry is a new operation.

**Status:** complete

- [x] The skill states the retry rule once, by result category, in positive terms, right after the creation paragraph.
- [x] The blanket sentences are gone: every retry keeps the original id, and the unscoped ban on resubmitting or rebuilding under a new id. The one ban that remains is scoped to `unknown`.
- [x] The supersession section points at the single rule instead of restating a different one.
- [x] A retry of a rejected revision selects the rejected revision, not the draft it replaced. The operations guide says the same, and an end-to-end test pins the conflict and the successful retry.
- [x] The `unknown` row of the phrasing table keeps only its user-facing sentence, so each half of the rule is stated once.
- [x] The `execution-failed` row of the phrasing table names the cause and says a retry is possible once it is addressed.
- [x] `CONTEXT.md` defines **definite failure**, and the automation operation entry points at it.
- [x] The operations guide states that a known rejection closes the operation and what a retry is after that.
- [x] Tests keep both branches in the skill, keep the old wording out, keep the rule to one line, and keep the glossary entry and the guide sentence in place.
- [x] The skill text follows the repo's writing guidance for agent-read documents: the target behaviour per branch, one meaning in one place, the rule where it is read.
- [ ] The skill text has been exercised by a live model. Left to the first real rejection after deployment.
