# 01: Say in the result that a retry is a new operation

**What to build:** A client that reads a rejected confirm-card result learns that the operation is closed and that a retry is a new operation. The schema states the recovery form per result category, so the first thing a client reads agrees with the result it later gets.

**Blocked by:** none.

**Status:** complete

- [x] A rejected confirm-card delivery reports `execution-failed` / `card-send-failed` with `recovery: new-operation` in its data.
- [x] A result that is still open carries no `recovery`. A prepared, unsent draft still reports `unknown` / `card-not-sent` and nothing else.
- [x] `automation.schema` reports `operationIds.recovery` as `{ unknown: 'query-original-id', 'execution-failed': 'new-operation' }`. The single string `query-original-id-before-retry` is gone.
- [x] Bridge behaviour is unchanged: the same id with the same content replays the stored result, and a new operation retries after a known rejection. The existing end-to-end test for that passes with the added expectation, at both rejection boundaries and after a restart.
- [x] The tests were written first and failed before the change.
