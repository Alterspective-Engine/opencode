import { expect, test } from "bun:test"
import { SynapseCatalog } from "../../src/plugin/synapse-catalog"
import { SessionUpgrade } from "../../src/plugin/synapse-upgrades"
import example from "./fixtures/model-upgrades.json"

const now = Date.parse("2026-12-22T00:00:00Z")
const auth = { token: "example", expired: false }

async function boot() {
  let reply = Response.json(example)
  const catalog = new SynapseCatalog({
    url: "https://example.invalid/v1",
    userAgent: "test",
    privacy: "local-only",
    fetch: async (_, init) => {
      expect(new Headers(init.headers).get("x-synapse-model-upgrades")).toBe("1")
      return reply
    },
  })
  await catalog.refresh(auth)
  if (!catalog.offers) throw Error("Expected offers")
  return {
    catalog,
    offers: catalog.offers,
    respond: (r: Response) => {
      reply = r
    },
  }
}

test("two sessions keep separate pins and dismissals until an explicit turn boundary", async () => {
  const { catalog, offers } = await boot()
  const first = new SessionUpgrade()
  const second = new SessionUpgrade()
  const pin = "flash-1"
  const offer = first.suggestion(pin, offers, now)
  if (!offer) throw Error("Expected eligible upgrade")
  expect(offer.family).toBe("flash-latest")
  first.dismiss(offer)
  expect(first.suggestion(pin, offers, now)).toBeUndefined()
  expect(second.select(pin, offers, now)).toBe(true)
  expect(catalog.entries[pin]?.name).toBe(pin)
  expect(first.nextTurn(pin, offers, now)).toBe(pin)
  expect(second.nextTurn(pin, offers, now)).toBe("flash-2")
  expect(second.revert("flash-2")).toBe(pin)
  expect(catalog.entries.offline).toBeUndefined()
})

test("a more expensive alternative needs confirmation and withdrawal cancels pending changes", async () => {
  const { catalog, offers, respond } = await boot()
  const session = new SessionUpgrade()
  expect(session.select("budget-1", offers, now)).toBe(false)
  expect(session.select("budget-1", offers, now, true)).toBe(true)
  respond(Response.json({ ...example, upgrades: { revision: "rollback", successors: [] } }))
  await catalog.refresh(auth)
  expect(session.nextTurn("budget-1", catalog.offers, now)).toBe("budget-1")
  expect(session.suggestion("flash-1", catalog.offers, now)).toBeUndefined()
})

test("offline, expiry, incompatible tools or a changed pin invalidate consent", async () => {
  const { catalog, offers, respond } = await boot()
  const session = new SessionUpgrade()
  expect(session.select("flash-1", offers, now)).toBe(true)
  expect(session.nextTurn("manual", offers, now)).toBe("manual")
  expect(session.select("flash-1", offers, Date.parse("2027-01-01T00:00:00Z"))).toBe(false)
  expect(session.select("flash-1", offers, now)).toBe(true)
  respond(new Response(null, { status: 503 }))
  await catalog.refresh(auth)
  expect(session.nextTurn("flash-1", catalog.offers, now)).toBe("flash-1")
  respond(
    Response.json({
      ...example,
      data: example.data.map((item) => (item.id === "flash-2" ? { ...item, capabilities: { tools: false } } : item)),
    }),
  )
  await catalog.refresh(auth)
  expect(session.suggestion("flash-1", catalog.offers, now)).toBeUndefined()
})
