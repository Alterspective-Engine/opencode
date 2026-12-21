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

function admitted(value: unknown, reply: number) {
  return (
    record(value) &&
    value.routed === true &&
    !value.error &&
    record(value.route) &&
    value.route.residency === "onprem" &&
    typeof value.route.instanceId === "string" &&
    value.route.instanceId.length > 0 &&
    typeof value.route.model === "string" &&
    value.route.model.length > 0 &&
    typeof value.estimatedTokens === "number" &&
    Number.isSafeInteger(value.estimatedTokens) &&
    value.estimatedTokens > reply
  )
}

// Use the provider's own authentication and encoding. Do not dispatch chat, run tools,
// chase redirects, or send a request to a destination selected by a model hook.
async function explain(wire: Request, signal: AbortSignal) {
  const url = destination(wire.url)
  const headers = new Headers(wire.headers)
  const bearer = headers.get("authorization")
  if (
    !url ||
    !bearer?.startsWith("Bearer ") ||
    ["Bearer synapse-local", "Bearer oauth-synapse-bearer"].includes(bearer)
  )
    return false
  if (!headers.get("x-session-id") || headers.has("content-encoding")) return false
  if (headers.get("x-privacy-tier") !== "local-only") return false
  const body: unknown = await wire.json()
  if (!record(body) || body.model !== "auto" || !Array.isArray(body.messages)) return false
  const reply = body.max_completion_tokens ?? body.max_tokens
  if (typeof reply !== "number" || !Number.isSafeInteger(reply) || reply <= 0) return false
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
    return false
  }
  return admitted(await response.json(), reply)
}

const probe = Effect.fn("Synapse.explainAuto")(function* (request: LLMRequest) {
  const route = request.model.route
  if (route.transport.id !== "http-json") return
  const headers = Object.fromEntries(
    Object.entries(request.headers ?? {}).filter(([name]) => name.toLowerCase() !== "x-privacy-tier"),
  )
  // The native provider may omit the task hint. Use the same task on both paths.
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "x-task-type")) headers["x-task-type"] = "code"
  const local = { ...request, headers: { ...headers, "x-privacy-tier": "local-only" } }
  const body = yield* route.body.from(local)
  const prepared: unknown = yield* route.prepareTransport(body, local)
  if (!record(prepared) || !HttpClientRequest.isHttpClientRequest(prepared.request)) return
  const wire = yield* HttpClientRequest.toWeb(prepared.request)
  const fits = yield* Effect.tryPromise((signal) => explain(wire, signal))
  if (fits) return local
})

export function fitsLocalRoute(request: LLMRequest) {
  return probe(request).pipe(
    Effect.timeout(timeout),
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.failCause(Cause.fromReasons<never>(cause.reasons.filter(Cause.isInterruptReason)))
        : Effect.succeed(undefined),
    ),
  )
}
