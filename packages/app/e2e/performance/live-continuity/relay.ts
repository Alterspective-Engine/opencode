import { appendFile } from "node:fs/promises"
import { FILE_MARKER, LIMITS, pressureHash, pressurePrompt, promptHash, type ModelID, type Route } from "./workload"

const upstream = "https://synapse2-api.alterspective.com.au"

type Message = { role?: string; content?: string | Array<{ text?: string }> }

type ChatPayload = { model?: string; messages?: Message[] }

type Catalog = {
  data?: Array<{
    id?: string
    contextWindow?: number
    maxOutput?: number
    capabilities?: { ops?: string[]; tools?: boolean }
  }>
}

const messageText = (message: Message | undefined) => {
  const content = message?.content

  if (Array.isArray(content)) return content.map((part) => part?.text ?? "").join("")

  return content ?? ""
}

const sessionID = (input: string | null) => (input && /^ses_[A-Za-z0-9_-]+$/.test(input) ? input : null)

const headerNumber = (headers: Headers, name: string) => {
  const value = headers.get(name)

  return value !== null && /^\d+$/.test(value) ? Number(value) : null
}

const catalogModel = (catalog: Catalog, model: ModelID) =>
  catalog.data?.find(
    (entry) => entry.id === model && entry.capabilities?.ops?.includes("chat") && entry.capabilities.tools,
  )

const upstreamHeaders = (token: string) =>
  new Headers({ authorization: "Bearer " + token, "x-privacy-tier": "local-only" })

export async function verifiedModel(model: ModelID, token: string) {
  const response = await fetch(upstream + "/v1/models", {
    headers: upstreamHeaders(token),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  })

  if (!response.ok) throw new Error("Synapse catalog returned status " + response.status + ".")
  // SAFETY: Use only the pinned model entry and require positive advertised context and output sizes.
  const entry = catalogModel((await response.json()) as Catalog, model)
  const context = entry?.contextWindow
  const output = entry?.maxOutput

  if (
    !context ||
    !output ||
    !Number.isSafeInteger(context) ||
    !Number.isSafeInteger(output) ||
    context < 0 ||
    output < 0
  ) {
    throw new Error("Synapse did not advertise a tool-capable pinned model with context and output limits.")
  }

  return {
    name: model,
    tool_call: true,
    limit: { context, output },
  }
}

export function startRelay(input: { token: string; providerKey: string; model: ModelID; log: string }) {
  let sequence = 0
  let failed = false

  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const catalog = request.method === "GET" && url.pathname === "/v1/models"
      const chat = request.method === "POST" && url.pathname === "/v1/chat/completions"

      if (!catalog && !chat) return new Response("Unsupported harness route", { status: 404 })

      if (request.headers.get("authorization") !== "Bearer " + input.providerKey) {
        return new Response("Unauthorized harness request", { status: 401 })
      }

      const localOnly = request.headers.get("x-privacy-tier") === "local-only"
      const requestSequence = chat ? ++sequence : 0

      if (failed || (chat && (!localOnly || requestSequence > LIMITS.chatRequests))) {
        failed = true
        await appendFile(input.log, JSON.stringify({ violation: "request budget or local-only policy" }) + "\n")

        return new Response("Harness route stopped", { status: 403 })
      }

      const body = chat ? await request.text() : undefined
      const inputBytes = body ? Buffer.byteLength(body) : 0
      let payload: ChatPayload

      try {
        payload = body && inputBytes <= LIMITS.bodyBytes ? JSON.parse(body) : {}
      } catch {
        payload = {}
      }

      if (
        chat &&
        (inputBytes > LIMITS.bodyBytes || payload?.model !== input.model || !Array.isArray(payload.messages))
      ) {
        failed = true
        await appendFile(input.log, JSON.stringify({ violation: "unexpected model or request body" }) + "\n")

        return new Response("Harness request rejected", { status: 400 })
      }

      const headers = upstreamHeaders(input.token)

      if (chat) {
        for (const key of ["content-type", "accept", "x-task-type", "x-quality-tier", "user-agent"]) {
          const value = request.headers.get(key)

          if (value) headers.set(key, value)
        }
      }

      const start = performance.now()
      let response: Response

      try {
        response = await fetch(upstream + url.pathname, {
          method: request.method,
          headers,
          body,
          redirect: "error",
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(LIMITS.responseMs)]),
        })
      } catch {
        failed = true
        await appendFile(input.log, JSON.stringify({ violation: "upstream network failure" }) + "\n")

        return new Response("Harness upstream failed", { status: 502 })
      }

      if (!chat) {
        if (!response.ok) {
          await appendFile(input.log, JSON.stringify({ catalogStatus: response.status, modelAdvertised: false }) + "\n")
          await response.body?.cancel()

          return new Response("Synapse catalog unavailable", { status: response.status })
        }
        // SAFETY: Relay the catalog JSON without stale transport encoding or length on the decoded fetch body.

        const catalog = (await response.json()) as Catalog
        await appendFile(
          input.log,
          JSON.stringify({
            catalogStatus: response.status,
            modelAdvertised: catalogModel(catalog, input.model) !== undefined,
          }) + "\n",
        )

        return Response.json(catalog)
      }

      const messages = payload.messages ?? []
      const last = messages.at(-1)
      const served = response.headers.get("x-synapse-served-model")

      const route: Route = {
        sequence: requestSequence,
        sessionID: sessionID(request.headers.get("x-opencode-session-id")),
        parentSessionID: sessionID(request.headers.get("x-opencode-parent-session-id")),
        model: input.model,
        servedModel: served === input.model ? input.model : null,
        status: response.status,
        localOnly,
        inputBytes,
        responseHeadersMs: Math.round(performance.now() - start),
        window: headerNumber(response.headers, "x-synapse-context-window"),
        limit: headerNumber(response.headers, "x-synapse-context-limit"),
        actual: headerNumber(response.headers, "x-synapse-context-actual"),
        checkpoint: messages.some((message) => messageText(message).startsWith("<conversation-checkpoint>")),
        readEvidence: messages.some((message) => message.role === "tool" && messageText(message).includes(FILE_MARKER)),
        pressureInPrefix: messages.slice(0, -1).some((message) => messageText(message).includes(pressurePrompt)),
        exactPendingPressure: last?.role === "user" && promptHash(messageText(last)) === pressureHash,
      }

      await appendFile(input.log, JSON.stringify(route) + "\n")

      if (!response.ok || served !== input.model) {
        failed = true
        await response.body?.cancel()

        return new Response("Harness could not verify the served model", { status: 502 })
      }

      return response
    },
  })
}
