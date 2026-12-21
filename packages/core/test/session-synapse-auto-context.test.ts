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
import { Effect, Layer, Schema } from "effect"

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
  expect(kept?.messages).toBe(original.messages)
  expect(kept?.headers?.["x-privacy-tier"]).toBe("local-only")
  expect(new Headers(kept?.headers).get("x-privacy-tier")).toBe("local-only")
  expect(calls).toHaveLength(1)
  const req = calls[0]
  expect(new URL(req.url).pathname).toBe("/v1/route/explain")
  expect(req.headers.get("authorization") === "Bearer " + credential).toBe(true)
  expect(req.headers.get("x-session-id")).toBe("a")
  expect(req.headers.get("x-task-type")).toBe("general")
  expect(new Headers(kept?.headers).get("x-task-type")).toBe("general")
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
  expect(a).toBeDefined()
  expect(b).toBeUndefined()
  available = false
  expect(await run("a")).toBeUndefined()
})

test("unknown, restricted, failed or ambiguous responses cannot defer a checkpoint", async () => {
  const replies = [
    Response.json({ ...route, route: { ...route.route, residency: "cloud" } }),
    Response.json({ ...route, error: { code: "no_route" } }),
    Response.json({ routed: true }),
    Response.json({ ...route, estimatedTokens: 1 }),
    Response.json(route, { status: 401 }),
    new Response(null, { status: 503 }),
    new Response("not JSON"),
    new Response(null, { status: 302, headers: { location: "/v1/chat/completions" } }),
  ]
  using f = setup(() => replies.shift()!)
  for (let i = 0; i < 8; i++) expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBeUndefined()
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
  expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBeUndefined()
  expect(calls).toBe(0)
})

test("a stalled route check returns control to compaction", async () => {
  using f = setup(() => new Promise<Response>(() => {}))
  expect(await Effect.runPromise(fitsLocalRoute(f.request()))).toBeUndefined()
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
  "the runner probes only at the compaction boundary and keeps the full reply allowance",
  () =>
    Effect.gen(function* () {
      let probes = 0
      using f = setup(() => {
        probes++
        return Response.json(route)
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
      const plan = yield* planPrimary(input(235000), 1, request, compaction, true)
      expect(plan.status).toBe("ready")
      if (plan.status !== "ready") return
      expect(probes).toBe(1)
      expect(plan.prepared.request.generation?.maxTokens).toBe(16384)
      expect(JSON.stringify(plan.prepared.request.messages)).toContain("Keep the earlier decision")
      expect(plan.prepared.request.headers?.["x-task-type"]).toBe("code")
      expect(plan.prepared.request.headers?.["x-privacy-tier"]).toBe("local-only")
    }),
  15000,
)
