# Live OpenCode continuity comparison

This opt-in Playwright run drives the real OpenCode web app and server. It sends one synthetic fixture to the same pinned Synapse model from two clean source revisions. Use the result to compare the app's automatic compaction behavior.

## Run a pair

Install dependencies in the harness, baseline, and candidate checkouts with `bun install --frozen-lockfile`. Install Playwright Chromium in the harness checkout if needed. Use an approved test token through `OPENCODE_LIVE_SYNAPSE_TOKEN`, `SYNAPSE_API_KEY`, or `GPAAS_API_KEY`.

From `packages/app` in the harness checkout, pass the baseline and candidate checkout paths.

```powershell
$env:OPENCODE_LIVE_HARNESS = '1'
bun run e2e/performance/live-continuity/run.ts <baseline-checkout> <candidate-checkout> ornith-1.0-35b
```

Use `qwen3.8-flash-next-iq4` for a second pair. The runner uses four loopback ports starting at `46810`. Set `OPENCODE_LIVE_PORT_BASE` to another free block if necessary. Each arm has a fresh Git fixture, browser profile, OpenCode database, config, and cache. Both arms read the model's advertised limits from the same live catalog preflight. Automatic title generation is disabled to keep auxiliary calls out of the comparison. The launcher limits each arm to five minutes, 20 chat requests, and 192,000 request bytes per call. It never retries a browser scenario. An authenticated loopback relay enforces `local-only` on outbound calls, verifies the served model before streaming, and rejects all other chat routes.

## Read the result

The launcher prints the private scratch path for `comparison.json`, each arm's `result.json`, and the metadata-only `routes.jsonl`. The scratch databases hold only the generated test session. Route records contain no prompt bodies or tokens. Compare the fixture tree, prompt hash, chosen revisions, and route scope before reading outcomes.

- `verifiedRead` proves the hidden file marker appeared in a tool response. `fileAnswer` records the exact assistant reply.
- `pressureHash` identifies the original fixture. The test verifies the same hash on the durable user message admitted from the browser composer.
- `automaticCompaction` records a new completed automatic checkpoint after the pressure prompt. `exactPendingPrompt` checks the first checkpoint-bearing request from the pressure stage for a full, standalone original prompt. `pressureAnswer` records the exact immediate reply.
- `factsAfterReload` counts exact facts in order after reopening the session in the browser. `notes` checks whether a note names the session and actual checkpoint, omits the fixture markers, and is ignored by Git.

The 94% reserved context forces OpenCode's compaction decision. The reported context window is a routing header. This run does not measure the provider's hard limit, throughput, or improvement across real tasks. Use the saved source pair and several repeats before comparing timing. A separate native-limit sweep needs ordinary compaction settings, measured provider input usage, and observed limit evidence. Backend restart, forked-session resume, and a corpus of real tasks need separate cases.

To verify discovery without using Synapse:

```powershell
bun run test:e2e -- --config e2e/performance/live-continuity/playwright.config.ts --list
```
