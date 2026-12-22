import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { Effect } from "effect"
import { SessionRunnerModel } from "../../src/session/runner/model"
import { describe, expect, test } from "bun:test"
import { SynapseCatalog } from "../../src/plugin/synapse-catalog"

const defaults = { url: "https://example.invalid/v1", privacy: "local-only", userAgent: "fixture" }
const auth = { token: "test", expired: false }
const item = { id: "a", capabilities: { tools: true, ops: ["chat"] }, residency: "onprem", routable: true }
const live = (id = "a") => Response.json({ data: [{ ...item, id }] })

describe("Synapse refresh", () => {
  test("one read for simultaneous windows, only eligible on-prem rows, no reload for unchanged lists", async () => {
    let count = 0
    const catalog = new SynapseCatalog({
      ...defaults,
      fetch: async (_, init) => {
        expect(new Headers(init.headers).get("x-privacy-tier")).toBe("local-only")
        count++
        return Response.json({
          data: [
            item,
            { ...item, id: "b", routable: false },
            { ...item, id: "c", residency: "cloud" },
            { ...item, id: "d", capabilities: { tools: false } },
          ],
        })
      },
    })
    await Promise.all([catalog.refresh(auth), catalog.refresh(auth)])
    expect(count).toBe(1)
    expect(catalog.entries.a).toBeDefined()
    for (const id of ["b", "c", "d"]) expect(catalog.entries[id]).toBeUndefined()
    expect(await catalog.refresh(auth)).toBe(false)
  })
  test("bounded backoff, expired login, last good cache, recovery and withdrawal", async () => {
    let reply = live()
    const catalog = new SynapseCatalog({ ...defaults, interval: "1", fetch: async () => reply })
    await catalog.refresh(auth)
    expect(catalog.delay()).toBe(30_000)
    reply = new Response(null, { status: 503 })
    await catalog.refresh(auth)
    expect(catalog.status).toBe("offline")
    expect(catalog.delay()).toBe(60_000)
    await catalog.refresh({ ...auth, expired: true })
    expect(catalog.status).toBe("sign-in")
    expect(catalog.entries.a).toBeDefined()
    reply = live("b")
    await catalog.refresh(auth)
    expect(catalog.status).toBe("live")
    expect(catalog.entries.a).toBeUndefined()
    expect(catalog.entries.b).toBeDefined()
    expect(catalog.delay()).toBe(30_000)
  })
  test("a slow reply from another credential cannot overwrite the active list", async () => {
    const late = Promise.withResolvers<Response>()
    const catalog = new SynapseCatalog({
      ...defaults,
      interval: "0",
      fetch: async (_, init) =>
        new Headers(init.headers).get("authorization") === "Bearer test" ? late.promise : live("other"),
    })
    const pending = catalog.refresh(auth)
    await catalog.refresh({ token: "other", expired: false })
    late.resolve(live())
    await pending
    expect(catalog.entries.other).toBeDefined()
    expect(catalog.entries.a).toBeUndefined()
    expect(catalog.delay()).toBe(0)
  })
})

test("status changes publish even when a cached list and its replacement are identical", async () => {
  let status = 200
  const catalog = new SynapseCatalog({
    ...defaults,
    fetch: async () => (status === 200 ? live() : new Response(null, { status })),
  })
  await catalog.refresh(auth)
  expect(catalog.providerName()).toBe("Alterspective Synapse")
  status = 503
  expect(await catalog.refresh(auth)).toBe(true)
  expect(catalog.providerName()).toContain("offline")
  expect(await catalog.refresh(auth)).toBe(false)
  status = 401
  expect(await catalog.refresh(auth)).toBe(true)
  expect(catalog.providerName()).toContain("sign in")
  expect(catalog.entries.a).toBeDefined()
  status = 200
  expect(await catalog.refresh(auth)).toBe(true)
  expect(catalog.providerName()).toBe("Alterspective Synapse")
  expect(await catalog.refresh(auth)).toBe(false)
})

test("a credential switch drops visible and pending account-specific entries immediately", async () => {
  const pending = Promise.withResolvers<Response>()
  let calls = 0
  const catalog = new SynapseCatalog({ ...defaults, fetch: async () => (++calls === 1 ? live() : pending.promise) })
  await catalog.refresh(auth)
  expect(catalog.entries.a).toBeDefined()
  const old = catalog.refresh(auth)
  catalog.disconnect()
  expect(catalog.entries.a).toBeUndefined()
  expect(catalog.entries.auto).toBeDefined()
  pending.resolve(live("stale"))
  await old
  expect(catalog.entries.stale).toBeUndefined()
})

test("poll rereads rotating OAuth credentials even without a switch, changes chat and scopes the cache", async () => {
  const tokens: (string | null)[] = []
  const catalog = new SynapseCatalog({
    ...defaults,
    fetch: async (_, init) => {
      tokens.push(new Headers(init.headers).get("authorization"))
      return tokens.length === 2 || tokens.length === 4 ? new Response(null, { status: 503 }) : live()
    },
  })
  let next = { ...auth, accountID: "one" }
  const reloaded: string[] = []
  const poll = catalog.poll(
    Effect.sync(() => next),
    () =>
      Effect.sync(() => {
        reloaded.push(catalog.apiKey)
      }),
  )
  await Effect.runPromise(poll)
  next = { ...next, token: "rotated" }
  await Effect.runPromise(poll)
  expect(catalog.entries.a).toBeUndefined()
  expect(catalog.status).toBe("offline")
  await Effect.runPromise(poll)
  expect(tokens).toEqual(["Bearer test", "Bearer rotated", "Bearer rotated"])
  expect(reloaded).toEqual(["rotated"])
  next = { ...next, accountID: "two", token: "other" }
  await Effect.runPromise(poll)
  expect(catalog.entries.a).toBeUndefined()
  await Effect.runPromise(poll)
  expect(catalog.entries.a).toBeDefined()
  catalog.disconnect()
  expect(catalog.entries.a).toBeUndefined()
})

test("switch discards a slow credential lookup and pauses polling through sign-out", async () => {
  const started = Promise.withResolvers<void>()
  const late = Promise.withResolvers<typeof auth>()
  const catalog = new SynapseCatalog({ ...defaults, fetch: async () => live("current") })
  const read = Effect.promise(() => {
    started.resolve()
    return late.promise
  })
  const reload = () => Effect.void
  const old = Effect.runPromise(catalog.poll(read, reload))
  await started.promise
  catalog.disconnect()
  expect(await Effect.runPromise(catalog.poll(Effect.succeed(auth), reload))).toBe(false)
  await Effect.runPromise(catalog.poll(Effect.succeed({ ...auth, token: "new" }), reload, true))
  late.resolve(auth)
  expect(await old).toBe(false)
  expect(catalog.apiKey).toBe("new")
  expect(catalog.entries.current).toBeDefined()
})

test("rotation under the same login discards an outstanding reply even on offline recovery", async () => {
  const late = Promise.withResolvers<Response>()
  const catalog = new SynapseCatalog({
    ...defaults,
    fetch: async (_, init) =>
      new Headers(init.headers).get("authorization") === "Bearer old"
        ? late.promise
        : new Response(null, { status: 503 }),
  })
  const pending = catalog.refresh({ token: "old", expired: false, accountID: "same" })
  await catalog.refresh({ token: "new", expired: false, accountID: "same" })
  late.resolve(live("stale"))
  expect(await pending).toBe(false)
  expect(catalog.entries.stale).toBeUndefined()
  expect(catalog.status).toBe("offline")
  expect(catalog.apiKey).toBe("new")
})

test("a second switch starts discovery while the previous response is still held", async () => {
  const old = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  const published = Promise.withResolvers<void>()
  const catalog = new SynapseCatalog({
    ...defaults,
    fetch: async (_, init) => {
      if (new Headers(init.headers).get("authorization") === "Bearer second") {
        started.resolve()
        return old.promise
      }
      return live("third")
    },
  })
  let token = "second"
  const seen: string[] = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = Effect.sync(() => ({ token, expired: false }))
        const change = yield* catalog.switches(
          Effect.gen(function* () {
            yield* catalog.poll(read, () => Effect.void, true)
            seen.push(catalog.apiKey)
            if (catalog.entries.third) published.resolve()
          }),
        )
        yield* change()
        yield* Effect.promise(() => started.promise)
        token = "third"
        yield* change()
        yield* Effect.promise(() => published.promise)
        old.resolve(live("second"))
        yield* Effect.yieldNow
        expect(seen).toEqual(["third"])
        expect(catalog.entries.second).toBeUndefined()
      }),
    ),
  )
})

test("a valid empty or fully filtered snapshot retires dynamic models immediately", async () => {
  let reply = live()
  const catalog = new SynapseCatalog({ ...defaults, fetch: async () => reply })
  for (const data of [
    [],
    [{ ...item, routable: false }],
    [{ ...item, loaded: false }],
    [{ ...item, residency: "cloud" }],
    [{ ...item, capabilities: { ...item.capabilities, tools: false } }],
  ]) {
    reply = live()
    await catalog.refresh(auth)
    expect(catalog.entries.a).toBeDefined()
    reply = Response.json({ object: "list", data })
    expect(await catalog.refresh(auth)).toBe(true)
    expect(catalog.status).toBe("live")
    expect(catalog.delay()).toBe(300_000)
    expect(catalog.entries.a).toBeUndefined()
    expect(catalog.entries.auto).toBeDefined()
    reply = new Response(null, { status: 503 })
    await catalog.refresh(auth)
    expect(catalog.entries.a).toBeUndefined()
    reply = live("b")
    await catalog.refresh(auth)
    expect(catalog.entries.b).toBeDefined()
  }
})

test("empty operations withdraw a model without blocking other live choices", async () => {
  let reply = live()
  const catalog = new SynapseCatalog({ ...defaults, fetch: async () => reply })
  const withdrawn = { ...item, capabilities: { tools: false, ops: [] } }
  await catalog.refresh(auth)
  expect(catalog.entries.a).toBeDefined()

  reply = Response.json({ object: "list", data: [withdrawn] })
  expect(await catalog.refresh(auth)).toBe(true)
  expect(catalog.status).toBe("live")
  expect(catalog.delay()).toBe(300_000)
  expect(catalog.entries.a).toBeUndefined()

  const noChat = { ...item, capabilities: { tools: true, ops: [] } }
  reply = Response.json({ object: "list", data: [noChat, { ...item, id: "b" }] })
  expect(await catalog.refresh(auth)).toBe(true)
  expect(catalog.status).toBe("live")
  expect(catalog.entries.a).toBeUndefined()
  expect(catalog.entries.b).toBeDefined()
})

test("malformed or partial responses cannot revoke the last valid snapshot", async () => {
  let reply = live()
  const catalog = new SynapseCatalog({ ...defaults, fetch: async () => reply })
  await catalog.refresh(auth)
  for (const invalid of [
    { data: null },
    { object: "error", data: [] },
    { error: {}, data: [] },
    { data: [{}] },
    { data: [item, item] },
    { data: [{ ...item, loaded: "no" }] },
    { data: [{ ...item, capabilities: { tools: false, ops: [""] } }] },
    {
      data: [
        { ...item, id: "b" },
        { ...item, capabilities: null },
      ],
    },
  ]) {
    reply = Response.json(invalid)
    await catalog.refresh(auth)
    expect(catalog.status).toBe("offline")
    expect(catalog.entries.a).toBeDefined()
    expect(catalog.entries.b).toBeUndefined()
  }
})

test("an unavailable exact pin keeps the requested identity and explains the selection", () => {
  const error = new SessionRunnerModel.ModelUnavailableError({
    providerID: Provider.ID.make("synapse"),
    modelID: Model.ID.make("withdrawn-model"),
  })
  expect(error.message).toContain("synapse/withdrawn-model")
  expect(error.message).toContain("pin is unchanged")
})
