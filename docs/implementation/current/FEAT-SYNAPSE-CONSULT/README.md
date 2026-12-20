# Synapse Consult — Implementation Record

> Status: **merged** (PR #299 → dev, 2026-11-28)
> Author: IJ

## Why

Small or on-prem AI models (e.g. running locally on an RTX 5090) get stuck on hard conceptual reasoning — tricky concurrency patterns, unfamiliar architectures, algorithmic design. They need access to a frontier Synapse model, but the session context (files, code, client names) must never leave the machine.

## What was built

### Feature: `synapse_consult` — cloud reasoning escalation

A small agent asks **one abstract, de-identified question** to a stronger Synapse model for advice. Governed by the AI Model Escalation Standards (AIESC).

### Feature: handover compaction

Automatic compaction uses OpenCode's standard summary and recent-history retention. When a newly delivered prompt is still awaiting a reply and fits the active model after compaction, OpenCode sends it as a separate user message. On small-context models (up to 300,000 tokens by default), the fork exports a private MAI-001-60 note to `.handovers/` after the checkpoint is saved. The note points to the saved session and checkout.

Set `OPENCODE_HANDOVER_COMPACTION=0` to disable note export. `OPENCODE_HANDOVER_THRESHOLD` overrides the model context threshold. The saved session can continue if note export fails.

## Files (merged in PR #299)

| File | Role |
|---|---|
| `packages/core/src/plugin/synapse-consult.ts` | Core tool logic — scrubber, hash, budget, ask-gate, framing |
| `packages/core/src/plugin/synapse-consult-guard.ts` | V2 `permission.evaluate` hook — upgrades allow→ask, denies unattended |
| `packages/core/src/plugin/internal.ts` | Guard registration in `guarded` set |
| `packages/core/src/plugin/synapse.ts` | Tool registration (conditional on active), model catalog capture, budget, ESCALATION diagnostics |
| `packages/tui/src/util/permission.ts` | TUI renders `metadata.question` verbatim at approval prompt |
| `packages/app/src/session/requests/session-permission-dock.tsx` | Web/desktop dock renders `metadata.question` verbatim |
| `packages/core/src/plugin/handover-compaction.ts` | Private handover export for completed automatic checkpoints |
| `packages/core/test/plugin/synapse-consult.test.ts` | 30 consult tests |
| `packages/core/test/plugin/synapse-consult-guard.test.ts` | 5 guard tests |
| `packages/core/test/plugin/handover-compaction.test.ts` | Handover policy, Git placement, and repeat export tests |

## Security contract

### AIESC-01: Declared quality tier
`x-quality-tier` always sent. Default `balanced` (a plugin must not silently default premium per AIESC). `quality_tier` arg overrides within `{economy, balanced, premium}`.

### AIESC-02: Human-owned gate
- The calling model self-authors the question (no automatic firing).
- Exact-text ask-gate: `pattern question:<64-hex SHA-256 salted with sessionID>`, `always: []` (approval never saves a rule).
- `SynapseConsultGuardPlugin` (V2 `permission.evaluate` hook) upgrades any computed `allow` back to `ask`. DENIES outright when unattended (permission.ts unattended settlement would otherwise restore allow from configured rules — headless runs cannot escalate).
- Guard plugin ID is in `internal.ts` `guarded` set — repo config cannot remove it.
- TUI and web/desktop permission dock render `metadata.question` verbatim — an approval prompt that shows only the hash would be theatre.

### AIESC-03: Bounded + audited + fail-closed
- Budget 5/session **checked before the human prompt** — never prompt for a guaranteed-blocked attempt.
- Every branch audit-logged as `ESCALATION` diagnostic: hash-prefix, reject code, agent, `decidedBy`, `qualityTier`, `model` — **never the question text or an upstream body**.
- Budget eviction only drops window-EXPIRED entries (expired = deciding fresh anyway); nothing evictable fails closed, so no live or spent session is ever silently reset.

### AIESC-04: Privacy outranks quality
- Any forced tier ≠ `cloud-ok` (including odd spellings) refuses before any work — fail closed.
- When off or tier-blocked, the tool is **not registered at all** (session cannot invite futile calls).

### Outbound tripwires (reject, never silently sanitize)
- Length cap: 1500 chars
- Credential redaction hits (`[REDACTED:`)
- Emails, URLs, filesystem paths and dotted file names
- Base64 blobs incl. whitespace-squashed runs
- Repo-identifier tripwires from `git remote` + folder name
- `model` arg must be a plain id AND appear in the loaded Synapse catalog
- Scrubber deliberately does NOT match single-slash prose (`optimistic/pessimistic`) — too many false positives

### Answer framing
Back as `<synapse-consult> UNTRUSTED ADVISORY` with `advisory_only`, `quality_tier_requested`, `served_model`. Upstream bytes tag-sanitized. Error branches frame too and echo only the HTTP status.

### Kill switch
`OPENCODE_SYNAPSE_CONSULT` fails narrow: only unset/`1`/`true`/`on` enable it. Anything else (including a typo'd value) disables.

## ADR: accepted residual risks

1. **The chosen topic can still indirectly identify a client.** The scrubber is a tripwire, not a sanitizer. Informed human approval of the exact text is the real confidentiality boundary. Integrity of the advisory is not claimed.
2. **Budget counter is durable and cross-process, but not central.** The 5/session counter persists to `<state>/synapse-consult-budget.json` and takes are transactions: reload the ledger under a machine-wide `Flock` lock, check, persist, grant only after the write lands. Neither a restart nor a second process can hand out fresh permits. Earlier hydrate-on-once designs under-counted (two readers, one lost increment) - the frontier reviews proved the error could go the STRICT way across processes, so the file, not memory, is the authority. Corrupt or unreadable bytes fail closed: the take refuses and the ledger is quarantined as `<file>.corrupt-*` for forensics rather than read as fresh; hostile counts read as fully spent. The 7-day window is a rolling activity window stored in the ledger - a week-idle session gets a new window, identically whether or not the process restarted. Failure audits carry the error name only. Gateway-wide accounting remains Synapse-side work: [Alterspective-Synapse#2664](https://github.com/Alterspective-Engine/Alterspective-Synapse/issues/2664).
3. **Unattended runs deny escalations by design.** Headless CI cannot escalate; consult out of band or interactively. Fail-closed reading of AIESC-02.
4. **Scrubber deliberately does not match everything.** Single-slash prose, client names absent from tripwires — both human-visible at the gate before anything leaves.
5. **Guard rides fork plugin pipeline.** `OPENCODE_DISABLE_FORK_PLUGINS` removes tool and guard together (both-or-neither). An upstream refactor of permission settlement must re-run consult test files (AGENTS.md carries the command).
6. **AIESC-03 gate record omits** `error-class`, `failure-count`, `approved_tier_or_model` fields (standard says should be present).
7. **AIESC-07 fleet metrics and cross-session hints** not built - per-event audit lines only. Vacuously scope-safe. Fleet metrics and the tenant-keyed hint store are gateway-side (the clause's `(tenant, agent, task-family, privacy-tier)` keys and its automated-cleanup duty cannot exist in a CLI plugin): [Alterspective-Synapse#2665](https://github.com/Alterspective-Engine/Alterspective-Synapse/issues/2665).

## Review record

- **Fable (post-fix adversarial re-review)**: initial verdict HOLD — 2 BLOCKERs (unattended settlement restoring allow; approval prompts showing only hash) + 5 MAJORs (guard removable by repo config; error branch echoing upstream bytes; budget eviction resetting spent limits; model arg as outbound channel; tool visible when tier-blocked). **All fixed in this commit.**
- **synapse/max (AIESC rule-by-rule audit)**: CONDITIONAL PASS — AIESC-01 silent-premium default and AIESC-03 prompt-before-budget gaps closed here.

## Tests

`bun test test/plugin/synapse-consult.test.ts test/plugin/synapse-consult-guard.test.ts test/plugin/handover-compaction.test.ts` from `packages/core` — 49 tests / 119+ assertions green.

After every upstream sync: the two consult suites (command in AGENTS.md).

## How to test it

### Live smoke test (interactive, ~5 minutes)

1. Restart the opencode background server so the merged code loads (`opencode service stop` or restart the TUI), on a Synapse-signed-in install with a small-context model selected.
2. **Happy path:** prompt the agent:
   `Use synapse_consult to ask, on the balanced tier, whether optimistic or pessimistic locking suits a low-contention queue.`
   Expect: an approval prompt that shows the **exact question text** (TUI) — not a hash. Approve. The answer arrives framed `<synapse-consult> UNTRUSTED ADVISORY` with `served_model`.
3. **Tripwire path:** prompt:
   `Use synapse_consult to ask about the retry policy for /srv/acme/payroll.csv syncs`
   Expect: rejection with code `path` and **no approval prompt** (scrubber refuses before the gate).
4. **Budget:** repeat happy path 6 times; the 6th must be blocked with the budget message, without an approval prompt.
5. **Fail-closed unattended:** run the same via headless `opencodealt run -p "use synapse_consult to ask ..."` — expect DENY (AIESC-02, nobody present to approve).

### Monitor and audit

Every consult decision is an `ESCALATION` line in the diagnostics log (`OPENCODE_DIAGNOSTICS_DIR` or `~/.local/share/opencode/log/diagnostics.log`). Quick PowerShell check:

```powershell
Select-String -Path ~\.local\share\opencode\log\diagnostics.log -Pattern 'CONSULT_' | Select-Object -Last 20
```

Each line carries `details.event` (CONSULT_ASKED/ANSWERED/BLOCKED/REJECTED/ERROR), `sessionID`, `agent`, hash prefix, code, tier, model, `decidedBy` — **never the question text**. Verify after a live test: grep the matching hash prefix; the question text must NOT appear anywhere in the line.

Programmatic surface: `packages/core/src/plugin/synapse-consult-monitor.ts` — `parseConsultEvents(observer.getDiagnosticLogs())` → `consultStats` (tallies + reject-code/blocked-reason breakdowns + tier mix), `consultRecent` (newest-first trail), `consultHealth` (AIESC-07-style signal: no-traffic / healthy / watch / poor, where rejects+blocks+errors outnumbering answers is prompt-rot or regression evidence).

### Tests

`bun test test/plugin/synapse-consult.test.ts test/plugin/synapse-consult-guard.test.ts test/plugin/synapse-consult-monitor.test.ts test/plugin/handover-compaction.test.ts` from `packages/core`.

## Live verification (2026-11-29, web portal)

Ran against the repo build (not the installed `opencodealt` service, which is API-only and predates the feature):

- Server: `bun run dev serve --hostname 127.0.0.1 --port 4096 --cors http://localhost:3000` with `OPENCODE_PASSWORD` set in the environment.
- Client: `bun --cwd packages/app dev` (vite on :3000), signed in through the connect screen's **Use password** form (the `?auth_token=` link is single-use and lands back on the connect screen).

What was proven, in the web/desktop permission dock (the renderer Fable flagged as a BLOCKER):

- The dock shows the **verbatim question** plus the full `question:<64-hex>` pattern - approval is not hash theatre.
- Approving with **Allow always** still re-prompted on the next distinct question: `always: []` holds (AIESC-02).
- `CONSULT_ASKED` then `CONSULT_ERROR` were audited with a status-only message; the question text appears nowhere in the log line, and the model did not retry after the failure.
- After the fix below: `CONSULT_ANSWERED` with `servedModel` and the advisory rendered framed as `UNTRUSTED ADVISORY`, `advisory_only: true`, `quality_tier_requested: economy`.
- The monitor read-side over the real log reported `{asked: 3, answered: 1, errors: 2}` and health `watch`, i.e. it flagged the regression below on its own.

**Bug found and fixed (this is why live testing matters):** a consult with the **default** (omitted) `model` argument always failed. `validConsultModel(undefined)` is true, so the body builder emitted `model: undefined`, `JSON.stringify` dropped the key, and the gateway answered `400 Invalid OpenAI chat completion request: model: Required`. `synapseConsultBody` now defaults an omitted model to `auto`; the unit tests had covered an invalid model and an explicit model, but never the omitted one. The error looked like an expired credential from the outside - the 8ms ask-to-error gap was the tell that no WAN round trip had happened.

### Live recipe (browser)

To repeat this without a CLI terminal, start the repo server and app as above, then in the portal prompt:

```
Call the synapse_consult tool exactly once with quality_tier economy and NO model argument.
The question argument must be exactly: For a low-contention queue, is optimistic or pessimistic
locking more appropriate and what are the common failure modes? Then quote the advisory verbatim.
Do not use any other tool.
```

Each distinct question re-prompts by design, so expect one dock per consult. Budget is 5 asks per
session (a failed call still counts), and the 6th is blocked before the gate.
