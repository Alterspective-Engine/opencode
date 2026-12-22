import { z } from "zod"
import { applySynapseHeaders, normalizeSynapseBody } from "../../plugin/synapse-wire.js"
import { preflightBearer } from "../../plugin/synapse-legacy-auth.js"
import type { LLMRequest } from "@opencode/ai/effect"
import { Cause, Effect } from "effect"
import { HttpClientRequest } from "effect/http"
import { forcedPrivacyTier, SYNAPSE_DEFAULT_INFERENCE_URL } from "../../plugin/synapse.js"
import type { SessionRunnerModel } from "./model.js"

const timeout = 3000
const mode = () => process.env.OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT

export function canProbe(model: SessionRunnerModel.Resolved) {
  if (model.ref.providerID !== "synapse" || model.ref.id !== "auto" || model.compaction?.type === "native") return false
  if (model.transport === "websocket" || model.model.id !== "auto") return false
  const privacy = forcedPrivacyTier()
  if (privacy === "cloud-ok" || mode() === "0") return false
  return privacy === "local-only" || mode() === "1"
}

function destination(url: string) {
  const configured = process.env.SYNAPSE_BASE_URL?.trim() || SYNAPSE_DEFAULT_INFERENCE_URL
  const base = new URL(configured)
  if (base.username || base.password || base.search || base.hash) return
  if (
    base.protocol !== "https:" &&
    !(base.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(base.hostname))
  )
    return
  const root = base.href.replace(/\/+$/, "")
  if (url !== root + "/chat/completions") return
  return root + "/route/explain"
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const verdict = z.discriminatedUnion("routed", [
  z.object({
    routed: z.literal(true),
    error: z.never().optional(),
    route: z.object({
      residency: z.literal("onprem"),
      instanceId: z.string().trim().min(1),
      model: z.string().trim().min(1),
    }),
    estimatedTokens: z.number().int().positive(),
  }),
  z.object({
    routed: z.literal(false),
    route: z.never().optional(),
    ladder: z.never().optional(),
    estimatedTokens: z.number().int().positive(),
    error: z.object({
      code: z.literal("context_overflow"),
      reason: z.literal("context_overflow"),
      httpStatus: z.literal(400),
      model: z.string().trim().min(1),
      maxTokens: z.number().int().positive(),
      actualTokens: z.number().int().positive(),
    }),
  }),
])

function classify(value: unknown, reply: number) {
  const parsed = verdict.safeParse(value)
  if (!parsed.success) return "unknown"
  const result = parsed.data
  if (result.routed) return result.estimatedTokens > reply ? "admitted" : "unknown"
  if (result.error.actualTokens !== result.estimatedTokens || result.error.maxTokens >= result.estimatedTokens)
    return "unknown"
  return "overflow"
}

// Always validate the prepared destination and session before resolving any credential. Never invoke chat.
async function explain(wire: Request, owner: object | undefined, signal: AbortSignal) {
  const url = destination(wire.url)
  const headers = new Headers(wire.headers)
  const bearer = headers.get("authorization")
  if (!url || !bearer?.startsWith("Bearer ") || !headers.get("x-session-id") || headers.has("content-encoding"))
    return "unknown"
  if (headers.get("x-privacy-tier") !== "local-only") return "unknown"
  const body: unknown = await wire.json()
  if (!record(body) || body.model !== "auto" || !Array.isArray(body.messages)) return "unknown"
  const reply = body.max_completion_tokens ?? body.max_tokens
  if (typeof reply !== "number" || !Number.isSafeInteger(reply) || reply <= 0) return "unknown"

  const token = await preflightBearer(owner, bearer.slice(7))
  if (!token || token === "synapse-local" || token === "oauth-synapse-bearer" || signal.aborted) return "unknown"
  normalizeSynapseBody(body)
  headers.set("x-quality-tier", applySynapseHeaders(headers, token, "auto", "local-only"))
  headers.delete("content-length")
  headers.set("content-type", "application/json")
  headers.set("accept", "application/json")
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ ...body, stream: false }),
    redirect: "error",
    signal,
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    return response.status >= 500 || response.status === 408 ? "retry" : "unknown"
  }
  return classify(await response.json(), reply)
}

const probe = Effect.fn("Synapse.explainAuto")(function* (request: LLMRequest) {
  const route = request.model.route
  if (route.transport.id !== "http-json") return "unknown" as const
  const headers = Object.fromEntries(
    Object.entries(request.headers ?? {}).filter(
      ([name]) => !["x-task-type", "x-privacy-tier"].includes(name.toLowerCase()),
    ),
  )
  const local = { ...request, headers: { ...headers, "x-task-type": "code", "x-privacy-tier": "local-only" } }
  const body = yield* route.body.from(local)
  const prepared: unknown = yield* route.prepareTransport(body, local)
  if (!record(prepared) || !HttpClientRequest.isHttpClientRequest(prepared.request)) return "unknown" as const
  const wire = yield* HttpClientRequest.toWeb(prepared.request)
  const result = yield* Effect.tryPromise((signal) => explain(wire, request.headers, signal))
  return result === "admitted" ? local : result
})

export const fitsLocalRoute = Effect.fn("Synapse.checkCapacity")(function* (request: LLMRequest) {
  const attempt = probe(request).pipe(
    Effect.timeout(timeout),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)))
        : Effect.succeed("retry" as const),
    ),
  )
  const first = yield* attempt
  const result = first === "retry" ? yield* Effect.sleep(100).pipe(Effect.andThen(attempt)) : first
  return result === "retry" ? ("unknown" as const) : result
})
