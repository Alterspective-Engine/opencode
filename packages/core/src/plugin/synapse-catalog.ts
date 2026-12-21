import { Effect, FiberHandle } from "effect"
import { readOffers, type Offers } from "./synapse-upgrades.js"
import type { Config } from "@opencode/plugin"
import {
  SYNAPSE_FALLBACK_MODELS,
  SYNAPSE_AUTO_MODEL,
  defaultAutoModel,
  loadSynapseModels,
  type SynapseModelsFetch,
  type SynapseModelEntry,
} from "./synapse-models.js"

type EntryMap = Record<string, SynapseModelEntry>
type Connection = { token?: string; expired: boolean; accountID?: string }
type Status = "live" | "offline" | "sign-in"
type Options = {
  url: string
  userAgent: string
  privacy?: string
  fetch?: SynapseModelsFetch
  interval?: string
}

function intervalMs(value?: string) {
  const seconds = Number(value || "300")
  if (seconds === 0) return 0
  if (!Number.isSafeInteger(seconds) || seconds < 0) return 300_000
  return Math.max(30, Math.min(seconds, 3600)) * 1000
}

export class SynapseCatalog {
  readonly options: Options
  readonly interval: number
  private switching = false
  private failures = 0
  private pending?: Promise<boolean>
  private generation = 0
  private previous?: Connection
  private live?: EntryMap
  offers?: Offers
  status: Status = "offline"
  entries: EntryMap = { [SYNAPSE_AUTO_MODEL]: defaultAutoModel(), ...SYNAPSE_FALLBACK_MODELS }

  constructor(options: Options) {
    this.options = options
    this.interval = intervalMs(options.interval)
  }

  // The switch stream must stay responsive while discovery for the new account is pending.
  switches<R>(activate: Effect.Effect<void, never, R>) {
    const catalog = this
    return Effect.gen(function* () {
      const loading = yield* FiberHandle.make<void, never>()
      return <A = never>(before: Effect.Effect<void, never, A> = Effect.void) => Effect.gen(function* () {
        catalog.disconnect()
        yield* before
        yield* FiberHandle.run(loading, activate)
      })
    })
  }

  get apiKey() {
    return this.previous?.token || "synapse-local"
  }

  // OAuth updates can rotate tokens without emitting a credential switch.
  poll<R>(read: Effect.Effect<Connection>, reload: () => Effect.Effect<void, never, R>, activate = false) {
    const catalog = this
    return Effect.gen(function* () {
      if (catalog.switching && !activate) return false
      const ticket = catalog.generation
      const next = yield* read
      if (ticket !== catalog.generation) return false
      const previous = catalog.previous
      const changed = previous?.token !== next.token || previous?.accountID !== next.accountID
      if (activate) catalog.switching = false
      const request = catalog.refresh(next)
      if ((changed && previous) || (activate && ticket > 0)) yield* reload()
      return yield* Effect.promise(() => request)
    })
  }

  disconnect() {
    this.switching = true
    this.generation++
    this.previous = undefined
    this.pending = undefined
    this.live = undefined
    this.offers = undefined
    this.entries = { ...SYNAPSE_FALLBACK_MODELS }
    this.status = "offline"
    this.failures = 0
  }

  providerName() {
    if (this.status === "sign-in") return "Alterspective Synapse (sign in to refresh)"
    if (this.status === "offline") return "Alterspective Synapse (catalogue offline)"
    return "Alterspective Synapse"
  }

  delay() {
    return Math.min(3_600_000, this.interval * 2 ** Math.min(7, this.failures))
  }

  refresh(credential: Connection) {
    const changed = this.previous?.token !== credential.token || this.previous?.accountID !== credential.accountID
    if (changed || this.previous?.expired !== credential.expired) {
      this.generation++
      this.offers = undefined
      this.pending = undefined
      if (changed) {
        this.live = undefined
        this.entries = { ...SYNAPSE_FALLBACK_MODELS }
        this.status = "offline"
      }
      this.previous = credential
      this.failures = 0
    }
    if (this.pending) return this.pending
    const generation = this.generation
    this.pending = this.read(credential, generation).finally(() => {
      if (generation === this.generation) this.pending = undefined
    })
    return this.pending
  }

  private async read(credential: Connection, generation: number) {
    const { url, privacy, userAgent } = this.options
    const headers = { "x-synapse-model-upgrades": "1", ...(privacy ? { "x-privacy-tier": privacy } : {}) }
    let approvals: unknown
    const cfg: Config = {
      provider: { synapse: { options: { baseURL: url, headers }, models: { ...SYNAPSE_FALLBACK_MODELS } } },
    }
    let login = credential.expired
    // The running provider owns the last good list. Never persist a caller's catalogue or offers.
    const result = await loadSynapseModels(cfg, {
      defaultBaseURL: url,
      userAgent,
      resolveToken: async () => credential,
      cache: {
        read: async () => generation === this.generation ? this.live : undefined,
        write: async (_, entries) => {
          if (generation !== this.generation) return
          this.live = entries
        },
      },
      fetch: async (input, init) => {
        const response = await (this.options.fetch ?? fetch)(input, { ...init, redirect: "error" })
        if (response.status === 401 || response.status === 403) login = true
        if (!response.ok) return response
        const body: unknown = await response.json()
        if (record(body)) approvals = body.upgrades
        return Response.json(filterCatalogue(body, privacy === "local-only"))
      },
    })
    if (generation !== this.generation) return false
    this.failures = result === "live" ? 0 : this.failures + 1
    const previousStatus = this.status
    this.status = login ? "sign-in" : result === "live" ? "live" : "offline"
    const next = cfg.provider?.synapse?.models ?? {}
    const offers = result === "live" ? readOffers(approvals, new Set(Object.keys(next))) : undefined
    const changed =
      previousStatus !== this.status ||
      this.offers?.revision !== offers?.revision ||
      JSON.stringify(this.entries) !== JSON.stringify(next)
    this.offers = offers
    this.entries = next
    return changed
  }
}

function record(item: unknown): item is Record<string, unknown> {
  return typeof item === "object" && item !== null
}

export function filterCatalogue(body: unknown, local: boolean) {
  const rows = Array.isArray(body) ? body : record(body) ? body.data : undefined
  if (!Array.isArray(rows)) throw Error("Invalid Synapse model list")
  const data = rows.filter(
    (row) =>
      record(row) &&
      row.routable !== false &&
      !row.routableUnknownReason &&
      row.loaded !== false &&
      (!local || row.residency === "onprem"),
  )
  return { ...(record(body) && !Array.isArray(body) ? body : {}), data }
}
