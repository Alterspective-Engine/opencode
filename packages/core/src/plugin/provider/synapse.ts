import { SynapseCatalog } from "../synapse-catalog.js"
import type { IntegrationOAuthMethodRegistration } from "@opencode/plugin/effect/integration"
import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Stream } from "effect"
import { Bus } from "../../bus.js"
import { Credential } from "../../credential.js"
import { InstallationVersion } from "../../installation/version.js"
import { Integration } from "../../integration.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import type { PluginInternal } from "../internal.js"
import { isDeviceClient, revokeKeystoneToken } from "../keystone-device.js"
import {
  SYNAPSE_AUTO_MODEL,
  SYNAPSE_PROVIDER_ID,
  isSynapseRefreshSuccessor,
  readStoredSynapseCredential,
  writeAuthJsonEntry,
  type SynapseStoredCredential,
} from "../synapse-models.js"
import {
  SYNAPSE_DEFAULT_INFERENCE_URL,
  forcedPrivacyTier,
  synapseModelsToken,
} from "../synapse.js"

const DEFAULT_SYNAPSE_URL = SYNAPSE_DEFAULT_INFERENCE_URL
const ssoMethodID = Integration.MethodID.make("keystone-sso")
const integrationID = Integration.ID.make(SYNAPSE_PROVIDER_ID)

const keystoneOAuth: IntegrationOAuthMethodRegistration = {
  integrationID,
  method: {
    id: ssoMethodID,
    type: "oauth",
    label: "Sign in with Keystone (Alterspective SSO)",
  },
  authorize: () =>
    Effect.tryPromise({
      try: async () => {
        const { SynapseAuthPlugin } = await import("../synapse.js")
        // #334: the toast stub below shows nothing here, so keep Keystone's reason for the thrown error,
        // and stop the device-code polling when the person cancels the attempt.
        let failure: string | undefined
        const cancelled = new AbortController()
        const hooks = await SynapseAuthPlugin({
          directory: process.cwd(),
          client: {
            auth: {
              set: async (req: { path?: { id?: string }; body?: unknown }) => {
                await writeAuthJsonEntry(req?.path?.id || SYNAPSE_PROVIDER_ID, req?.body)
                return {}
              },
            },
            tui: { showToast: async () => ({}) },
            app: { log: async () => ({}) },
          },
        } as any, {
          notify: (message) => {
            failure = message
          },
          signal: cancelled.signal,
        })
        const oauthMethod = hooks.auth?.methods.find((m) => m.type === "oauth")
        if (!oauthMethod || oauthMethod.type !== "oauth") {
          throw new Error("Synapse OAuth method unavailable")
        }
        const flow = await oauthMethod.authorize()
        if (!flow.url) throw new Error(failure ?? flow.instructions)
        return {
          mode: "auto" as const,
          url: flow.url,
          instructions: flow.instructions,
          callback: Effect.tryPromise({
            try: async (signal) => {
              signal.addEventListener("abort", () => cancelled.abort(), { once: true })
              const res = await (flow.callback as (code?: string) => Promise<any>)()
              if (res.type !== "success") throw new Error(failure ?? "Keystone SSO sign-in failed")
              return signInCredential(res)
            },
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }),
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
}

/** The V2 credential for a successful legacy sign-in result (`key` + string `metadata`). */
function signInCredential(res: { key?: unknown; metadata?: unknown }) {
  const meta = (res.metadata ?? {}) as Record<string, string>
  return Credential.OAuth.make({
    type: "oauth",
    methodID: ssoMethodID,
    access: typeof res.key === "string" ? res.key : "",
    refresh: meta.refreshToken || "",
    expires: Number(meta.expiresAt || Date.now() + 3600_000),
    metadata: meta,
  })
}

/**
 * #334: after the legacy plugin refreshes the stored sign-in (auth.json), move the active V2
 * credential to the rotated tokens as well, so both stores agree and nothing later starts from a
 * spent refresh token. Device access tokens live about an hour, so this runs at least hourly. Only a
 * refresh successor of the active credential is copied; a different login is left alone.
 */
export const syncRefreshedSynapseCredential = Effect.fn("SynapseProvider.syncRefreshed")(function* (
  credentials: Credential.Interface,
) {
  const active = (yield* credentials.list(integrationID)).at(-1)
  if (active?.value.type !== "oauth") return
  const stored = yield* Effect.promise(() => readStoredSynapseCredential().catch(() => undefined))
  if (!isSynapseRefreshSuccessor(stored, active.value)) return
  const expires = Math.floor(stored.expiresAt ?? active.value.expires)
  yield* credentials.update(active.id, {
    value: Credential.OAuth.make({
      type: "oauth",
      methodID: active.value.methodID,
      access: stored.token,
      refresh: stored.refreshToken,
      expires,
      metadata: { ...active.value.metadata, refreshToken: stored.refreshToken, expiresAt: String(expires) },
    }),
  })
})

/**
 * #334: clears the stored Synapse sign-in. For a device sign-in it also starts the revoke of its
 * refresh token family at Keystone and returns it unawaited (wrapped, so clearing never waits on Keystone).
 */
export async function clearStoredSynapseSignIn(revoke: typeof revokeKeystoneToken = revokeKeystoneToken) {
  const removed = await readStoredSynapseCredential().catch(() => undefined)
  await writeAuthJsonEntry(SYNAPSE_PROVIDER_ID, undefined).catch(() => undefined)
  if (!removed?.refreshToken || !isDeviceClient(removed.clientId)) return undefined
  return { revoked: revoke({ issuer: removed.issuer, clientId: removed.clientId, token: removed.refreshToken }) }
}

export const SynapseProviderPlugin = define({
  id: "opencode.provider.synapse",
  effect: Effect.fn(function* (ctx) {
    const baseURL = process.env.SYNAPSE_BASE_URL?.trim() || DEFAULT_SYNAPSE_URL
    const privacyTier = forcedPrivacyTier()
    const credentials = yield* Effect.serviceOption(Credential.Service)
    const bus = yield* Effect.serviceOption(Bus.Service)
    const persistAuthFile = !process.env.OPENCODE_AUTH_CONTENT && process.env.OPENCODE_DB !== ":memory:"

    // Seed V2 Credential.Service from existing auth.json on first run so /connect shows the existing connection.
    if (Option.isSome(credentials) && persistAuthFile) {
      const existing = yield* credentials.value.list(integrationID)
      if (existing.length === 0) {
        const seeded = yield* Effect.promise(() => readStoredSynapseCredential().catch(() => undefined))
        if (seeded?.token) {
          const value = seeded.refreshToken
            ? Credential.OAuth.make({
                type: "oauth",
                methodID: ssoMethodID,
                access: seeded.token,
                refresh: seeded.refreshToken,
                expires: seeded.expiresAt ?? Date.now() + 3600_000,
                metadata: {
                  refreshToken: seeded.refreshToken,
                  ...(seeded.expiresAt ? { expiresAt: String(seeded.expiresAt) } : {}),
                  ...(seeded.clientId ? { clientId: seeded.clientId } : {}),
                },
              })
            : Credential.Key.make({
                type: "key",
                key: seeded.token,
              })
          yield* credentials.value
            .create({
              integrationID,
              label: "Alterspective Synapse",
              value,
            })
            .pipe(Effect.ignore)
        }
      }
    }

    type Stored = SynapseStoredCredential & { accountID?: string }
    const readActiveCredential = (persist: boolean) => Effect.gen(function* (): Effect.fn.Return<Stored | undefined> {
      if (Option.isSome(credentials)) {
        const saved = yield* credentials.value.list(integrationID)
        const activeInfo = saved.at(-1)
        if (activeInfo?.value.type === "key") {
          const key = activeInfo.value.key.trim()
          if (key) {
            if (persist && persistAuthFile) {
              const fileCred = yield* Effect.promise(() => readStoredSynapseCredential().catch(() => undefined))
              if (fileCred?.token !== key) {
                yield* Effect.promise(() =>
                  writeAuthJsonEntry(SYNAPSE_PROVIDER_ID, { type: "api", key }).catch(() => undefined),
                )
              }
            }
            return { token: key }
          }
        }
        if (activeInfo?.value.type === "oauth") {
          const oauthValue = activeInfo.value
          const token = oauthValue.access.trim()
          if (token) {
            const fileCred = yield* Effect.promise(() => readStoredSynapseCredential().catch(() => undefined))
            if (isSynapseRefreshSuccessor(fileCred, oauthValue)) {
              return { ...fileCred, accountID: activeInfo.id }
            }
            if (persist && persistAuthFile && fileCred?.token !== token) {
              yield* Effect.promise(() =>
                writeAuthJsonEntry(SYNAPSE_PROVIDER_ID, {
                  type: "api",
                  key: token,
                  metadata: {
                    ...(oauthValue.refresh ? { refreshToken: oauthValue.refresh } : {}),
                    ...(oauthValue.expires ? { expiresAt: String(oauthValue.expires) } : {}),
                    ...oauthValue.metadata,
                  },
                }).catch(() => undefined),
              )
            }
            return {
              accountID: activeInfo.id,
              token,
              refreshToken: oauthValue.refresh || undefined,
              expiresAt: oauthValue.expires || undefined,
              clientId:
                typeof oauthValue.metadata?.clientId === "string" ? oauthValue.metadata.clientId : fileCred?.clientId,
              clientSecret:
                typeof oauthValue.metadata?.clientSecret === "string"
                  ? oauthValue.metadata.clientSecret
                  : fileCred?.clientSecret,
            }
          }
        }
      }
      return yield* Effect.promise(() => readStoredSynapseCredential().catch(() => undefined))
    })

    const catalog = new SynapseCatalog({
      url: baseURL,
      userAgent: `opencode/${InstallationVersion}`,
      privacy: privacyTier,
      interval: process.env.OPENCODE_SYNAPSE_CATALOG_INTERVAL_SECONDS,
    })
    const resolveConnection = (persist: boolean) => Effect.gen(function* () {
      const stored = yield* readActiveCredential(persist)
      if (stored) {
        const accountID = stored.accountID ?? (stored.refreshToken ? "device" : undefined)
        return { ...synapseModelsToken(stored), accountID }
      }
      return { token: process.env.SYNAPSE_API_KEY?.trim() || process.env.GPAAS_API_KEY?.trim(), expired: false }
    })
    const loadCatalog = (persist: boolean) => catalog.poll(resolveConnection(persist), () => ctx.provider.reload(), persist)

    yield* Effect.addFinalizer(() => Effect.sync(() => catalog.disconnect()))
    yield* loadCatalog(true)

    if (catalog.interval > 0) {
      yield* Effect.gen(function* () {
        yield* Effect.sleep(catalog.delay())
        const updated = yield* loadCatalog(false).pipe(
          Effect.catchCause(() => Effect.logWarning("Synapse catalogue refresh failed").pipe(Effect.as(false))),
        )
        if (!updated) return
        yield* ctx.provider.reload()
        yield* ctx.model.reload()
      }).pipe(Effect.forever, Effect.forkScoped)
    }

    yield* ctx.integration.transform((integrations) => {
      integrations.update(SYNAPSE_PROVIDER_ID, (integration) => {
        integration.name = "Alterspective Synapse"
      })
      integrations.method.update(keystoneOAuth)
      integrations.method.update({
        integrationID: SYNAPSE_PROVIDER_ID,
        method: { type: "key", label: "Paste Synapse API Key" },
      })
      integrations.method.update({
        integrationID: SYNAPSE_PROVIDER_ID,
        method: { type: "env", names: ["SYNAPSE_API_KEY", "GPAAS_API_KEY"] },
      })
    })

    yield* ctx.provider.transform((providers) => {
      // Restrict unconnected OOB public/free fallback on opencode unless connected via /connect or OPENCODE_API_KEY.
      if (process.env.OPENCODE_ALLOW_UNCONNECTED_FREE_MODELS !== "1") {
        const opencode = providers.get(Provider.ID.opencode)
        if (opencode?.provider.settings?.apiKey === "public" && opencode.provider.activation === "enabled") {
          providers.update(Provider.ID.opencode, (provider) => {
            provider.activation = "auto"
          })
        }
      }
      providers.update(SYNAPSE_PROVIDER_ID, (provider) => {
        provider.name = catalog.providerName()
        provider.activation = "enabled"
        provider.package = "@opencode/ai/providers/openai-compatible"
        provider.settings = {
          baseURL,
          provider: SYNAPSE_PROVIDER_ID,
          apiKey: catalog.apiKey,
          ...(privacyTier ? { headers: { "x-privacy-tier": privacyTier } } : {}),
        }
        provider.integrationID = integrationID
      })
      for (const [id, entry] of Object.entries(catalog.entries)) {
        providers.models.update(SYNAPSE_PROVIDER_ID, id, (model) => {
          model.modelID = Model.ID.make(id)
          model.name = entry.name || id
          model.family = Model.Family.make("synapse")
          model.capabilities = {
            tools: entry.tool_call ?? true,
            input: ["text"],
            output: entry.reasoning ? ["text", "reasoning"] : ["text"],
          }
          if (entry.limit?.context) model.limit.context = entry.limit.context
          if (entry.limit?.output) model.limit.output = entry.limit.output
        })
      }
    })

    yield* ctx.model.transform((models) => {
      if (!models.default.get()) {
        models.default.set(Provider.ID.make(SYNAPSE_PROVIDER_ID), Model.ID.make(SYNAPSE_AUTO_MODEL))
      }
    })

    if (Option.isSome(bus)) {
      yield* bus.value
        .subscribe(Credential.Event.Switched)
        .pipe(
          Stream.filter((event) => event.data.integrationID === SYNAPSE_PROVIDER_ID),
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              catalog.disconnect()
              if (event.data.credentialID === null && persistAuthFile) {
                const revoking = yield* Effect.promise(() => clearStoredSynapseSignIn())
                // The revoke runs on (10 s cap) while the provider reloads; its outcome is logged.
                if (revoking) {
                  yield* Effect.promise(() => revoking.revoked).pipe(
                    Effect.flatMap((revoked) =>
                      revoked
                        ? Effect.logInfo("synapse sign-out: Keystone revoked the device refresh token")
                        : Effect.logWarning("synapse sign-out: Keystone did not confirm the device refresh token revoke"),
                    ),
                    Effect.forkScoped,
                  )
                }
              }
              yield* loadCatalog(true)
              yield* ctx.provider.reload()
              yield* ctx.model.reload()
            }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )
    }
  }),
} satisfies PluginInternal.InternalPlugin)
