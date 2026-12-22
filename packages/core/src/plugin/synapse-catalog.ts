import { Effect, FiberHandle } from "effect"
import { readOffers, type Offers } from "./synapse-upgrades.js"
import { z } from "zod"
import {
  SYNAPSE_FALLBACK_MODELS,
  SYNAPSE_AUTO_MODEL,
  defaultAutoModel,
  parseSynapseModelList,
  SYNAPSE_MODELS_TIMEOUT_MS,
  synapseModelsUrl,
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
      return <A = never>(before: Effect.Effect<void, never, A> = Effect.void) =>
        Effect.gen(function* () {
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
    const snapshot = credential.expired
      ? { status: "sign-in" as const }
      : await this.discover(credential.token).catch(() => ({ status: "offline" as const }))
    if (generation !== this.generation) return false

    // A validated snapshot is authoritative even when it withdraws the last eligible model.
    if (snapshot.status === "live") this.live = snapshot.models
    this.failures = snapshot.status === "live" ? 0 : this.failures + 1
    const next = { ...SYNAPSE_FALLBACK_MODELS, ...this.live, [SYNAPSE_AUTO_MODEL]: defaultAutoModel() }
    const offers =
      snapshot.status === "live" ? readOffers(snapshot.upgrades, new Set(Object.keys(this.live ?? {}))) : undefined
    const changed =
      this.status !== snapshot.status ||
      this.offers?.revision !== offers?.revision ||
      JSON.stringify(this.entries) !== JSON.stringify(next)
    this.status = snapshot.status
    this.offers = offers
    this.entries = next
    return changed
  }

  private async discover(token?: string) {
    const { url, privacy, userAgent } = this.options
    const headers = new Headers({
      accept: "application/json",
      "user-agent": userAgent,
      "x-synapse-model-upgrades": "1",
    })
    if (privacy) headers.set("x-privacy-tier", privacy)
    if (token) {
      headers.set("authorization", "Bearer " + token)
      headers.set("x-api-key", token)
    }
    const response = await (this.options.fetch ?? fetch)(synapseModelsUrl(url), {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(SYNAPSE_MODELS_TIMEOUT_MS),
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      return {
        status: response.status === 401 || response.status === 403 ? ("sign-in" as const) : ("offline" as const),
      }
    }
    const snapshot = filterCatalogue(await response.json(), privacy === "local-only")
    return { status: "live" as const, models: parseSynapseModelList(snapshot), upgrades: snapshot.upgrades }
  }
}

const row = z.object({
  id: z.string().trim().min(1),
  capabilities: z
    .object({
      // The gateway reports an empty array when the adapter has no operations.
      ops: z.array(z.string().min(1)).optional(),
      tools: z.boolean(),
      reasoning: z.union([z.string(), z.boolean()]).optional(),
      suitability: z.record(z.string(), z.number()).optional(),
    })
    .refine((caps) => !caps.tools || !!caps.ops),
  loaded: z.boolean().optional(),
  routable: z.boolean().optional(),
  routableUnknownReason: z.string().min(1).optional(),
  residency: z.enum(["onprem", "elastic", "cloud"]),
  contextWindow: z.number().int().positive().optional(),
  maxOutput: z.number().int().positive().optional(),
})

const envelope = z.object({
  object: z.literal("list").optional(),
  data: z.array(row),
  upgrades: z.unknown().optional(),
  error: z.never().optional(),
})

export function filterCatalogue(body: unknown, local: boolean) {
  const parsed = envelope.parse(Array.isArray(body) ? { data: body } : body)
  if (new Set(parsed.data.map((item) => item.id)).size !== parsed.data.length) throw Error("Duplicate Synapse model ID")
  const data = parsed.data.filter(
    (item) =>
      item.routable !== false &&
      !item.routableUnknownReason &&
      item.loaded !== false &&
      (!local || item.residency === "onprem"),
  )
  return { ...parsed, data }
}
