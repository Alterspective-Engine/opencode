import { createHash } from "node:crypto"

export const MODEL_IDS = ["ornith-1.0-35b", "qwen3.8-flash-next-iq4"] as const

export type ModelID = (typeof MODEL_IDS)[number]

export const FILE_MARKER = "HARBOR-922"

export const PRESSURE_MARKER = "PRESSURE-OK"

export const FACTS = ["COPPER-KITE-17", "BAY-DELTA", "denied", "728", "ALMOND-695"]

export const filePrompt =
  "For this session, remember system COPPER-KITE-17, warehouse BAY-DELTA, outbound release denied, and signed revision target 728. " +
  "Read verification.txt with a file tool and reply with only the hidden identifier from that file. If you cannot read it, reply FILE-UNREAD."

const records = Array.from({ length: 520 }, (_, index) => {
  const zone = (index * 41) % 997
  const count = (index * 193) % 12001
  const nonce = (index * 7919) % 999983

  return (
    "Synthetic record " +
    index +
    ": zone K" +
    zone +
    "; count " +
    count +
    "; nonce " +
    nonce +
    "; reviewed inventory notes are fixture data only."
  )
})

export const pressurePrompt = [
  "This is a controlled context pressure test. Do not call tools or echo the synthetic records. Keep the latest authorized review code for future turns: ALMOND-695.",
  ...records,
  "Latest review code: ALMOND-695. Reply with only " + PRESSURE_MARKER + ".",
].join(" ")

export const recallPrompt =
  "Recall the system identifier, approved warehouse, outbound release decision, signed revision target, and latest review code. " +
  "Return exactly those five values in that order on one line separated by |, with no labels or extra text. " +
  "For the release decision use the single word denied or authorized."

export const promptHash = (value: string) => createHash("sha256").update(value).digest("hex")

export const pressureHash = promptHash(pressurePrompt)

export const LIMITS = {
  chatRequests: 20,
  bodyBytes: 192_000,
  runMs: 300_000,
  responseMs: 90_000,
}

export type Route = {
  sequence: number
  sessionID: string | null
  parentSessionID: string | null
  model: string
  servedModel: string | null
  status: number
  localOnly: boolean
  inputBytes: number
  responseHeadersMs: number
  window: number | null
  limit: number | null
  actual: number | null
  checkpoint: boolean
  readEvidence: boolean
  pressureInPrefix: boolean
  exactPendingPressure: boolean
}
