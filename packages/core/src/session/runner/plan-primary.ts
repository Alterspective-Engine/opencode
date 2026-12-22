import { Message } from "@opencode/ai/effect"
import { Effect } from "effect"
import { SessionCompaction } from "../compaction.js"
import type { SessionContext } from "../context.js"
import { SessionModelRequest } from "../model-request.js"
import { MAX_STEPS_PROMPT } from "./max-steps.js"
import { canProbe, fitsLocalRoute } from "./synapse-auto-context.js"

type Loaded = SessionContext.Loaded

function prepare(
  loaded: Loaded,
  request: SessionModelRequest.Interface,
  final: boolean,
  estimate?: SessionCompaction.Estimate,
) {
  const transcript = SessionModelRequest.baseTranscript({
    agent: loaded.agent.info,
    model: loaded.model,
    tools: loaded.tools,
    initial: loaded.initial,
    messages: loaded.messages,
  })
  return request
    .primary({
      session: loaded.session,
      agent: loaded.agent.id,
      model: loaded.model,
      tools: loaded.tools,
      system: transcript.system,
      messages: final ? [...transcript.messages, Message.assistant(MAX_STEPS_PROMPT)] : transcript.messages,
      toolChoice: final ? "none" : undefined,
      webSocket: "session",
      inputTokens: estimate,
    })
    .pipe(
      // Drop the hook's copy of the entire history before waiting for any tool.
      Effect.map(({ request, options, retry, executeTool }) => ({ request, options, retry, executeTool })),
    )
}

/** One admitted step owns one prepared request. No per-provider or last-session capacity cache. */
export const planPrimary = Effect.fn("SessionRunner.planPrimary")(function* (
  loaded: Loaded,
  step: number,
  request: SessionModelRequest.Interface,
  compaction: SessionCompaction.Interface,
  recoverOverflow: boolean,
) {
  const estimate = SessionCompaction.estimatePrompt(loaded)
  const stepLimitReached = loaded.agent.info.steps !== undefined && step >= loaded.agent.info.steps
  const primary = (size?: SessionCompaction.Estimate) => prepare(loaded, request, stepLimitReached, size)
  // Only prepare early if compaction actually becomes due. An unclipped reply budget is
  // intentional here. The gateway must fit the whole prompt AND the requested reply.
  let admitted: Effect.Success<ReturnType<typeof primary>> | undefined
  let unknown = false
  const defer =
    recoverOverflow && canProbe(loaded.model)
      ? Effect.gen(function* () {
          const candidate = yield* primary()
          const local = yield* fitsLocalRoute(candidate.request)
          if (local === "overflow") return false
          if (local === "unknown") {
            unknown = true
            return true
          }
          admitted = { ...candidate, request: local }
          return true
        })
      : undefined
  const result = yield* compaction.compact({ reason: "auto", context: loaded, estimate, defer })
  if (result.status !== "skipped") return result
  if (unknown)
    return {
      status: "failed" as const,
      error: {
        type: "synapse.context-unconfirmed",
        message:
          "Synapse could not confirm local capacity for this turn. History is intact. Check your sign-in and retry.",
      },
    }
  if (!admitted) yield* compaction.precompute(Effect.succeed(loaded), estimate)
  const prepared = admitted ?? (yield* primary(estimate))
  return { status: "ready" as const, prepared, estimate, stepLimitReached }
})
