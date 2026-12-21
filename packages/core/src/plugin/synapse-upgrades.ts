import { z } from "zod"

const edge = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  kind: z.enum(["compatible", "alternative"]),
  cost: z.enum(["same", "lower", "higher", "unknown"]),
  fromTier: z.string().min(1),
  toTier: z.string().min(1),
  effectiveAt: z.string().datetime(),
  expiresAt: z.string().datetime().optional(),
  family: z.string().optional(),
})

const schema = z.object({ revision: z.string().min(1), successors: z.array(edge) })
type Approval = z.infer<typeof edge>
export type Offers = { revision: string; successors: Approval[] }

export function readOffers(value: unknown, ids: Set<string>): Offers | undefined {
  const parsed = schema.safeParse(value)
  if (!parsed.success) return
  const successors = parsed.data.successors.filter(
    (item) => item.from !== item.to && ids.has(item.from) && ids.has(item.to),
  )
  return { revision: parsed.data.revision, successors }
}

// Each owner keeps one instance per session. No changes to an active turn or global default.
export class SessionUpgrade {
  private readonly dismissed = new Set<string>()
  private pending?: { revision: string; edge: Approval }
  private previous?: { from: string; to: string }

  suggestion(pin: string, offers: Offers | undefined, now: number) {
    const choices = offers?.successors.filter(
      (item) =>
        item.from === pin &&
        Date.parse(item.effectiveAt) <= now &&
        (!item.expiresAt || Date.parse(item.expiresAt) > now),
    )
    if (choices?.length !== 1 || this.dismissed.has(JSON.stringify(choices[0]))) return
    return choices[0]
  }

  dismiss(item: Approval) {
    this.pending = undefined
    this.dismissed.add(JSON.stringify(item))
  }

  select(pin: string, offers: Offers, now: number, confirmAlternative = false) {
    const item = this.suggestion(pin, offers, now)
    if (!item) return false
    const changesTier =
      item.kind !== "compatible" || item.fromTier !== item.toTier || !["same", "lower"].includes(item.cost)
    if (changesTier && !confirmAlternative) return false
    this.pending = { revision: offers.revision, edge: item }
    return true
  }

  nextTurn(pin: string, offers: Offers | undefined, now: number) {
    const pending = this.pending
    this.pending = undefined
    if (!pending || pending.revision !== offers?.revision) return pin
    const item = this.suggestion(pin, offers, now)
    if (!item || JSON.stringify(item) !== JSON.stringify(pending.edge)) return pin
    this.previous = item
    return item.to
  }

  revert(pin: string) {
    this.pending = undefined
    const previous = this.previous
    this.previous = undefined
    return previous?.to === pin ? previous.from : pin
  }
}
