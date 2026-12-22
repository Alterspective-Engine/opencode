import { afterEach, expect, test } from "bun:test"
import { ai, LLMClient, Message, ToolDefinition } from "@opencode/ai/effect"
import { OpenAICompatible } from "@opencode/ai/providers/openai-compatible"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { canProbe, fitsLocalRoute } from "@opencode/core/session/runner/synapse-auto-context"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Bus } from "@opencode/core/bus"
import { Instructions } from "@opencode/core/instructions/index"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Agent } from "@opencode/core/agent"
import { AbsolutePath } from "@opencode/core/schema"
import { testEffect } from "./lib/effect"
import { planPrimary } from "@opencode/core/session/runner/plan-primary"
import { Cause, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { SynapseAuthPlugin } from "../src/plugin/synapse"
import { bindPreflight } from "../src/plugin/synapse-legacy-auth"

const saved = new Map(
  ["SYNAPSE_BASE_URL", "SYNAPSE_PRIVACY_TIER", "OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT"].map(
    (name) => [name, process.env[name]] as const,
  ),
)
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

const credential = crypto.randomUUID()
const route = {
  routed: true,
  estimatedTokens: 254096,
  route: { residency: "onprem", instanceId: "large", model: "q4" },
}

function setup(reply: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: reply })
  const baseURL = server.url.origin + "/v1"
  process.env.SYNAPSE_BASE_URL = baseURL
  process.env.SYNAPSE_PRIVACY_TIER = "local-only"
  process.env.OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT = "1"
  const provider = OpenAICompatible.configure({ provider: "synapse", baseURL, apiKey: credential })
  const request = (session = "a", model = "auto") =>
    ai.request({
      model: provider.model(model),
      messages: [Message.user("Keep history"), Message.assistant("yes"), Message.user("continue")],
      tools: [ToolDefinition.make({ name: "read", description: "Read a file", inputSchema: { type: "object" } })],
      headers: { "X-Session-Id": session, "x-quality-tier": "balanced" },
      generation: { maxTokens: 16384 },
    })
  const resolved = (id: string) =>
    SessionRunnerModel.resolved(provider.model(id), {
      cost: [],
      limit: { context: 128000, output: 16384 },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
    })
  return {
    request,
    resolved,
    [Symbol.dispose]() {
      server.stop(true)
    },
  }
}

test("an authenticated dry run checks the full turn with its output and tools without invoking chat", async () => {
  const calls: Request[] = []
  using f = setup(async (request) => {
    calls.push(
      new Request(request.url, { method: request.method, headers: request.headers, body: await request.text() }),
    )
    return Response.json(route)
  })
  const initial = f.request()
  const original = {
    ...initial,
    headers: { ...initial.headers, "X-Privacy-Tier": "cloud-ok", "X-Task-Type": "general" },
  }
  const kept = await Effect.runPromise(fitsLocalRoute(original))
  if (typeof kept === "string") throw Error(kept)
  expect(kept?.messages).toBe(original.messages)
  expect(kept?.headers?.["x-privacy-tier"]).toBe("local-only")
  expect(new Headers(kept?.headers).get("x-privacy-tier")).toBe("local-only")
  expect(calls).toHaveLength(1)
  const req = calls[0]
  expect(new URL(req.url).pathname).toBe("/v1/route/explain")
  expect(req.headers.get("authorization") === "Bearer " + credential).toBe(true)
  expect(req.headers.get("x-session-id")).toBe("a")
  expect(req.headers.get("x-task-type")).toBe("code")
  expect(new Headers(kept?.headers).get("x-task-type")).toBe("code")
  expect(req.headers.get("x-quality-tier")).toBe("balanced")
  expect(req.headers.get("x-privacy-tier")).toBe("local-only")
  const body = (await req.json()) as {
    messages: unknown[]
    tools: { function: { name: string } }[]
    max_tokens?: number
    max_completion_tokens?: number
    stream: boolean
  }
  expect(body.messages).toHaveLength(3)
  expect(body.tools[0].function.name).toBe("read")
  expect(body.max_tokens ?? body.max_completion_tokens).toBe(16384)
  expect(body.stream).toBe(false)
})

test("a session cannot borrow admission from another session or an earlier turn", async () => {
  let available = true
  using f = setup((req) =>
    Response.json(
      available && req.headers.get("x-session-id") === "a"
        ? route
        : { routed: false, error: { code: "context_overflow" } },
    ),
  )
  const run = (id: string) => Effect.runPromise(fitsLocalRoute(f.request(id)))
  const [a, b] = await Promise.all([run("a"), run("b")])
  expect(typeof a).toBe("object")
  expect(b).toBe("unknown")
  available = false
  expect(await run("a")).toBe("unknown")
})

test("unknown, restricted, failed or ambiguous responses cannot authorise a checkpoint", async () => {
  const replies = [
    Response.json({ ...route, route: { ...route.route, residency: "cloud" } }),
    Response.json({ ...route, error: { code: "no_route" } }),
    Response.json({ routed: true }),
    Response.json({ ...route, estimatedTokens: 1 }),
    Response.json(route, { status: 401 }),
    new Response(null, { status: 403 }),
    new Response("not JSON"),
    new Response("not JSON"),
    new Response(null, { status: 302, headers: { location: "/v1/chat/completions" } }),
    new Response(null, { status: 302, headers: { location: "/v1/chat/completions" } }),
  ]
  using f = setup(() => replies.shift()!)
  for (let i = 0; i < 8; i++) expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBe("unknown")
  expect(replies).toHaveLength(0)
})

test("pins, a changed destination, disabled mode and forced cloud-ok skip the probe", async () => {
  let calls = 0
  using f = setup(() => {
    calls++
    return Response.json(route)
  })
  expect(canProbe(f.resolved("auto"))).toBe(true)
  expect(canProbe(f.resolved("glm-5.3-flash"))).toBe(false)
  process.env.OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT = "0"
  expect(canProbe(f.resolved("auto"))).toBe(false)
  delete process.env.OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT
  expect(canProbe(f.resolved("auto"))).toBe(true)
  delete process.env.SYNAPSE_PRIVACY_TIER
  expect(canProbe(f.resolved("auto"))).toBe(false)
  process.env.OPENCODE_EXPERIMENTAL_SYNAPSE_AUTO_CONTEXT = "1"
  expect(canProbe(f.resolved("auto"))).toBe(true)
  process.env.SYNAPSE_PRIVACY_TIER = "cloud-ok"
  expect(canProbe(f.resolved("auto"))).toBe(false)
  process.env.SYNAPSE_BASE_URL = "https://example.invalid/v1"
  expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBe("unknown")
  expect(calls).toBe(0)
})

test("two stalled route checks preserve unknown capacity", async () => {
  using f = setup(() => new Promise<Response>(() => {}))
  expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBe("unknown")
}, 8000)

const client = Layer.mock(LLMClient.Service)({
  stream: () => {
    throw new Error("unexpected summary generation")
  },
  generate: () => Effect.die("unexpected generation"),
})
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      llmClient.replace(client),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)

const insertSession = (id: Session.ID) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
    const store = yield* SessionStore.Service
    return yield* store
      .get(id)
      .pipe(Effect.flatMap((session) => (session ? Effect.succeed(session) : Effect.die(`session missing: ${id}`))))
  })

it.live(
  "a 300k session pauses after two 503s and preserves its sentinel through a later 503 and recovery",
  () =>
    Effect.gen(function* () {
      let probes = 0
      const replies = [503, 503, 503, 200]
      using f = setup(async (wire) => {
        expect(new URL(wire.url).pathname).toBe("/v1/route/explain")
        expect(await wire.text()).toContain("Keep the earlier decision")
        probes++
        const status = replies.shift()
        return Response.json({ ...route, estimatedTokens: 316384 }, { status })
      })
      const compaction = yield* SessionCompaction.Service
      const request = yield* SessionModelRequest.Service
      const session = yield* insertSession(Session.ID.make("ses_auto_context"))
      const input = (tokens: number) => ({
        session,
        model: f.resolved("auto"),
        messages: [
          Schema.decodeUnknownSync(SessionMessage.Assistant)({
            id: SessionMessage.ID.make("msg_assistant"),
            type: "assistant",
            agent: Agent.defaultID,
            model: { id: "auto", providerID: "synapse" },
            content: [{ type: "text", text: "Keep the earlier decision" }],
            tokens: { input: tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, completed: 0 },
          }),
        ],
        agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
        initial: [{ key: Instructions.Key.make("test/project"), text: "Project instructions." }],
        tools: { definitions: [], execute: () => Effect.die("unexpected tool call") },
      })
      expect((yield* planPrimary(input(100), 1, request, compaction, true)).status).toBe("ready")
      expect(probes).toBe(0)
      const large = input(300000)
      const saved = JSON.stringify(large.messages)
      const blocked = yield* planPrimary(large, 1, request, compaction, true)
      expect(blocked).toMatchObject({ status: "failed", error: { type: "synapse.context-unconfirmed" } })
      expect(probes).toBe(2)
      expect(JSON.stringify(large.messages)).toBe(saved)
      const plan = yield* planPrimary(large, 1, request, compaction, true)
      expect(plan.status).toBe("ready")
      if (plan.status !== "ready") return
      expect(probes).toBe(4)
      expect(plan.prepared.request.generation?.maxTokens).toBe(16384)
      expect(JSON.stringify(plan.prepared.request.messages)).toContain("Keep the earlier decision")
      expect(plan.prepared.request.headers?.["x-task-type"]).toBe("code")
      expect(plan.prepared.request.headers?.["x-privacy-tier"]).toBe("local-only")
    }),
  15000,
)

test("only a consistent Synapse size refusal can release the original automatic checkpoint", async () => {
  const error = {
    code: "context_overflow",
    reason: "context_overflow",
    httpStatus: 400,
    model: "small",
    maxTokens: 200000,
    actualTokens: 316384,
  }
  const refusal = { routed: false, estimatedTokens: error.actualTokens, error }
  const replies = [
    { ...refusal, route: route.route },
    { ...refusal, estimatedTokens: 1 },
    { ...refusal, error: { ...error, maxTokens: 400000 } },
    { ...refusal, error: { ...error, code: "capacity" } },
    refusal,
  ]
  using f = setup(() => Response.json(replies.shift()))
  for (let i = 0; i < 4; i++) expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBe("unknown")
  expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBe("overflow")
  expect(replies).toHaveLength(0)
})

test("interrupting a pending probe never retries or initiates a checkpoint", async () => {
  const sent = Promise.withResolvers<void>()
  let count = 0
  using f = setup(() => {
    count++
    sent.resolve()
    return new Promise<Response>(() => {})
  })
  const fiber = Effect.runFork(fitsLocalRoute(f.request()))
  await sent.promise
  await Effect.runPromise(Fiber.interrupt(fiber))
  const result = await Effect.runPromise(Fiber.await(fiber))
  expect(Exit.isFailure(result) && Cause.hasInterrupts(result.cause)).toBe(true)
  expect(count).toBe(1)
})

test("expired device sign-in renews once and shares the transport's routing headers", async () => {
  let grants = 0
  const fresh = crypto.randomUUID()
  const seen: Headers[] = []
  using f = setup((wire) => {
    seen.push(wire.headers)
    return Response.json(route)
  })
  const provider = await SynapseAuthPlugin(
    {
      directory: "",
      worktree: "",
      project: {},
      serverUrl: new URL("https://example.invalid"),
      $: Bun.$,
      client: { auth: { set: async () => ({}) } },
    },
    {
      refreshLock: (run) => run(),
      tokenUrl: "https://example.invalid/token",
      fetch: Object.assign(
        async () => {
          grants++
          return Response.json({ access_token: fresh, refresh_token: crypto.randomUUID(), expires_in: 3600 })
        },
        { preconnect: fetch.preconnect },
      ),
    },
  )
  if (!provider.auth) throw Error("No auth hook")
  const expired = { type: "oauth", access: credential, refresh: crypto.randomUUID(), expires: 1 }
  const request = f.request()
  if (!request.headers) throw Error("No prepared request headers")
  bindPreflight(request.headers, provider.auth, async () => expired)
  expect(typeof (await Effect.runPromise(fitsLocalRoute(request)))).toBe("object")
  const loaded = await provider.auth.loader?.(async () => expired, { id: "synapse", models: {} })
  if (typeof loaded?.fetch !== "function") throw Error("No chat loader")
  await loaded.fetch(process.env.SYNAPSE_BASE_URL + "/chat/completions", {
    method: "POST",
    headers: { "x-session-id": "a", "x-task-type": "general" },
    body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "test" }] }),
  })
  expect(grants).toBe(1)
  expect(seen).toHaveLength(2)
  for (const headers of seen) {
    expect(headers.get("authorization") === "Bearer " + fresh).toBe(true)
    expect(headers.get("x-api-key") === fresh).toBe(true)
    expect(headers.get("x-task-type")).toBe("code")
    expect(headers.get("x-quality-tier")).toBe("balanced")
    expect(headers.get("x-privacy-tier")).toBe("local-only")
  }
})
