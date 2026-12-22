# Keeping OpenCodeAlt history intact on Synapse Auto

[Initial support](https://github.com/Alterspective-Engine/opencode/issues/341) · [Recovery when capacity is unknown](https://github.com/Alterspective-Engine/opencode/issues/346)

## Why sessions summarise early

The default Auto entry gives OpenCodeAlt a 128,000-token window. With its 15% reserve the usual automatic summary threshold is 108,800 estimated tokens. A long turn can cross it in a single step. The next GPU can change even within one session.

Synapse can route successive turns to different instances with different effective windows. The active gateway policy and the reply allowance determine what fits. The client has no table of GPU names or limits.

## How this change works

1. Let the existing compaction service decide when an automatic summary is due. Ordinary short turns incur no extra request.
2. For eligible `synapse/auto` HTTP chat turns, prepare the intact conversation once with the requested reply allowance, tool definitions, system instructions, session affinity and provider authentication. Send a non-streaming copy to the configured Synapse endpoint at `POST /v1/route/explain`. This uploads the prompt again to the same authenticated Synapse gateway without requesting a completion. The gateway uses the chat request body to estimate size. A token count alone cannot represent this request. Redirects are refused.
3. Keep the prepared turn only when Synapse confirms an on-premises route with a named model, instance and credible token estimate. Send it as Auto with local-only privacy. The gateway still chooses the serving instance and enforces spend controls on the real chat request. A dry run confers no reservation. No other session or subsequent turn inherits the admission.
4. A valid size refusal names the model and reports an estimated token count above the limit. Only that result authorises ordinary automatic summarisation for an eligible turn. A transient transport error, server error or three-second timeout allows one further check. The client stops the step if capacity remains unknown, preserving the conversation for retry. A cancellation stops the check immediately.
5. The first-party Synapse plugin uses the same active credential, token renewal, tool and system-message preparation, code task and local-only routing for the dry run and the actual turn. A missing credential, an untrusted endpoint or an ambiguous route response leaves capacity unknown. Check the connection and retry the turn.
6. Explicit pins, manual summaries, disabled automatic compaction, native compaction and actual overflow recovery keep their existing behavior.

This leaves the model picker and its displayed limit unchanged. The client cannot restore history already summarised in earlier turns.

## Running a local trial

Use an isolated test profile with an existing Synapse credential and synthetic messages. From the checkout root, run the following in a fresh PowerShell window.

```powershell
$env:SYNAPSE_PRIVACY_TIER = "local-only"
bun run --conditions=browser packages/cli/src/index.alterspective.ts --standalone
```

Select **Alterspective Synapse / auto**. For a custom endpoint, the provider's chat URL must match `SYNAPSE_BASE_URL` plus `/chat/completions`. Use HTTPS except on loopback. A missing bearer token or session identifier prevents a probe. The check never authorises chat through a proxy that supplies credentials only after transport preparation.

| Process setting | Effect |
| --- | --- |
| Forced local-only, experiment unset | Enable checks at the automatic threshold |
| Privacy unset, experiment unset | Keep the previous behavior |
| `OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT=1` | Allow checks when privacy is unset. Both the check and any admitted extended turn use local-only |
| Forced `cloud-ok` | Keep the previous behavior even with the experiment enabled |
| `OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT=0` | Disable the change for this process |

For rollback, set the last option and restart the test process. The gateway, installed client, existing user profiles and spend limits need no changes.

## Regression checks

Run `bun run test:fast` from the repository root. Run `bun test --rerun-each 10 test/session-synapse-auto-context.test.ts` from `packages/core` to exercise the runner boundary, reply budget, tool preservation, independent sessions, lost capacity, pins, privacy, authentication failure, redirects, malformed replies, timeout and rollback. The tests use a loopback fixture and require no live provider credentials.

For a live trial, compare a synthetic conversation across two sessions, one on Auto and one with a fixed model. Verify early answers and tool results survive a route change. Record probe latency and time to first token separately. A successful route explanation does not measure generation performance or recall.
