import type { Hooks } from "@opencode/plugin"
import type { Credential } from "../credential.js"
import {
  isSynapseRefreshSuccessor,
  readStoredSynapseCredential,
  SYNAPSE_PROVIDER_ID,
  type SynapseStoredCredential,
} from "./synapse-models.js"

function fileAuth(stored: SynapseStoredCredential) {
  return {
    type: stored.refreshToken ? "oauth" : "api",
    key: stored.token,
    access: stored.token,
    refresh: stored.refreshToken ?? "",
    expires: stored.expiresAt ?? 0,
    metadata: {
      refreshToken: stored.refreshToken,
      expiresAt: stored.expiresAt ? String(stored.expiresAt) : undefined,
      clientId: stored.clientId,
      clientSecret: stored.clientSecret,
      issuer: stored.issuer,
    },
  }
}

/** Shared credential precedence for the V1 chat transport and the Auto dry run. */
export async function readLegacyAuth(provider: string, fallback?: string, list?: () => Promise<Credential.Info[]>) {
  const stored = await readStoredSynapseCredential().catch(() => undefined)
  const envKey = process.env.SYNAPSE_API_KEY?.trim() || process.env.GPAAS_API_KEY?.trim()
  if (provider === SYNAPSE_PROVIDER_ID && list) {
    const active = (await list().catch(() => [])).at(-1)?.value
    if (active?.type === "key" && active.key.trim()) return { type: "api", key: active.key.trim() }
    if (active?.type === "oauth" && active.access.trim()) {
      if (isSynapseRefreshSuccessor(stored, active)) return fileAuth(stored)
      return {
        type: "oauth",
        key: active.access.trim(),
        access: active.access.trim(),
        refresh: active.refresh,
        expires: active.expires,
        metadata: {
          refreshToken: active.refresh || undefined,
          expiresAt: active.expires ? String(active.expires) : undefined,
          ...active.metadata,
        },
      }
    }
  }
  if (stored?.token) return fileAuth(stored)
  if (envKey) return { type: "api", key: envKey }
  if (provider === SYNAPSE_PROVIDER_ID) return { type: "api", key: fallback || "synapse-local" }
  return undefined
}

// Scope the loader to the original model.request event. No callback, bearer or marker goes into serialized headers.
const auth = new WeakMap<object, (fallback: string) => Promise<string | undefined>>()

export function bindPreflight(
  headers: object,
  hook: NonNullable<Hooks["auth"]>,
  read: (fallback: string) => Promise<unknown>,
) {
  auth.set(headers, async (fallback) => {
    const loaded = await hook.loader?.(() => read(fallback), { id: SYNAPSE_PROVIDER_ID, models: {} })
    if (typeof loaded?.preflightBearer !== "function") return
    const active: unknown = await loaded.preflightBearer()
    return typeof active === "string" ? active : undefined
  })
}

export function preflightBearer(headers: object | undefined, fallback: string) {
  const read = headers && auth.get(headers)
  return read ? read(fallback) : fallback
}
