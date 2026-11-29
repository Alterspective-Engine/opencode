# OpenCode harness improvement

The program tracks [#313](https://github.com/Alter-Igor/opencode/issues/313), [#315](https://github.com/Alter-Igor/opencode/issues/315) for session continuity, and [#314](https://github.com/Alter-Igor/opencode/issues/314) for small-context tool access.

The pre-build review chose to extend `SessionCompaction`, `SessionHistory`, and the existing tool hooks. It classified the work as Standard under `ARCH-GATE-01`. The review covered the original user-message role, background summary reuse, and an exporter that observes saved checkpoints.

## First delivery

In the browser baseline, Synapse Ornith 35B and Flash-Next both recalled five retained facts after restart. Both missed an exact instruction at the end of a 55,677-character prompt that triggered automatic compaction. Both attempted an unavailable delegation tool when trying to confirm a file.

The first delivery gives the latest unanswered prompt its original role and identity after textual automatic compaction, if it fits the active model's usable window. It exports only a private reference to a completed checkpoint. Small-model sessions can read a specific file in bounded pages and search a specific path within a capped number of results. Existing session permissions still apply.

A matched follow-up exposed a separate historical recall failure. Ornith returned the correct immediate reply, then recalled one of five facts and reversed a recorded denial. Its first summary omitted four facts. OpenCode now uses references to bounded original user text so the model can check earlier wording against the summary. The text stays historical and cannot authorize a new action. The handover note stays a private checkpoint reference. [Historical recall regression](https://github.com/Alter-Igor/opencode/issues/320)

## Verification

- From `packages/core`, run `bun test test/session-runner.test.ts test/session-compaction.test.ts test/session-compaction-transport.test.ts test/session-native-compaction.test.ts test/plugin/handover-compaction.test.ts test/plugin/small-model-delegation.test.ts`.
- Run `bun run check` from the repository root and `bun run typecheck` from `packages/core`.
- Through the real web app and a disposable server, pin each on-prem model with `local-only` enforced. Ask for a value held only in a fixture file. Trigger automatic compaction, inspect the next provider request, and score the final instruction separately from later recall. Open the same session after a backend restart and verify the note and checkout reference.

On 29 November 2026, Ornith 35B and Flash-Next both retrieved the fixture's hidden marker and returned `PRESSURE-OK` after automatic compaction. The relay verified the served model and the complete unresolved prompt in the first user request after compaction. Both sessions returned all five facts after the test server restarted. The two synthetic notes were moved aside before restart. OpenCode recreated both original filenames when the sessions ran again. The recreated notes excluded the test transcript, and Git reported a clean fixture.

## Program measures

Track independently verified work milestones before the first context failure. Compare paired runs of the same tasks with the same served model, toolchain, time and token budgets. Report correctness, interruption, human intervention, repeated work, and elapsed time alongside the primary result.

The tenfold target requires a representative task set with hidden checks and repeatable baseline comparisons. The synthetic compaction fixture establishes a regression test for a specific failure.
