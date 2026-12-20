import type { Config, Hooks, PluginInput } from "@opencode/plugin"
import { FSUtil } from "@opencode/util/fs-util"
import { isAbsolute, parse, resolve } from "path"

export const DEFAULT_SMALL_MODEL_CONTEXT_THRESHOLD = 300000
const MAX_READ_LINES = 120
const MAX_SEARCH_MATCHES = 25

export function smallModelDelegationPrompt(limit?: number): string {
  const limitClause = limit ? ` (${limit} tokens)` : ""
  return [
    `CRITICAL CONTEXT LIMIT: Your active model has a small context window${limitClause}.`,
    "Use only the tools offered in this request.",
    `Start with a specific file and read up to ${MAX_READ_LINES} lines at a time. Read another page only when needed.`,
    `Search a specific file or directory and limit the results to ${MAX_SEARCH_MATCHES} matches.`,
  ].join(" ")
}

export function parseThreshold(envValue?: string, configValue?: unknown): number {
  if (envValue !== undefined) {
    const parsed = Number.parseInt(envValue, 10)
    if (!Number.isNaN(parsed)) return parsed
  }
  if (typeof configValue === "number" && !Number.isNaN(configValue)) {
    return configValue
  }
  return DEFAULT_SMALL_MODEL_CONTEXT_THRESHOLD
}

export async function SmallModelDelegationPlugin(pluginInput: PluginInput): Promise<Hooks> {
  const directory = resolve(pluginInput.directory)
  const windowsDirectory = process.platform === "win32" ? FSUtil.normalizePath(directory).toLowerCase() : undefined
  let configuredThreshold: number | undefined
  const activeSessions = new Set<string>()

  return {
    config: async (cfg: Config) => {
      const experimental = (cfg as Record<string, unknown>)["experimental"] as Record<string, unknown> | undefined
      const candidate =
        experimental?.["small_model_threshold"] ??
        experimental?.["small_model_context_threshold"] ??
        (cfg as Record<string, unknown>)["small_model_context_threshold"]
      if (typeof candidate === "number" && !Number.isNaN(candidate)) {
        configuredThreshold = candidate
      }
    },
    "experimental.chat.system.transform": async (input, output) => {
      // Session turns only; skip outside a live session or if running inside a subagent session
      if (!input.sessionID) return
      const meta = input as { sessionID?: string; parentSessionID?: string; agent?: string }
      if (meta.parentSessionID || (meta.agent && meta.agent !== "build")) {
        activeSessions.delete(input.sessionID)
        return
      }

      const delegationEnv = process.env["OPENCODE_SMALL_MODEL_DELEGATION"]?.trim().toLowerCase()
      if (delegationEnv === "0" || delegationEnv === "false") {
        activeSessions.delete(input.sessionID)
        return
      }

      const threshold = parseThreshold(process.env["OPENCODE_SMALL_MODEL_THRESHOLD"], configuredThreshold)
      const contextLimit = input.model?.limit?.context

      const forceActive = delegationEnv === "1" || delegationEnv === "true"
      const limitActive = Boolean(contextLimit && contextLimit > 0 && contextLimit <= threshold)

      if (!forceActive && !limitActive) {
        activeSessions.delete(input.sessionID)
        return
      }

      activeSessions.add(input.sessionID)
      output.system.push(smallModelDelegationPrompt(contextLimit))
    },
    "tool.execute.before": async (input, output) => {
      if (!activeSessions.has(input.sessionID)) return
      if (input.tool !== "read" && input.tool !== "grep") return
      const args: unknown = output.args
      if (typeof args !== "object" || args === null || Array.isArray(args)) return
      const params = args as Record<string, unknown>

      if (input.tool === "read" && typeof params.path !== "string") return
      if (input.tool === "grep") {
        if (typeof params.pattern !== "string" || !params.pattern) return
        if (params.path === undefined || (typeof params.path === "string" && isBroadSearch(params.path))) {
          throw new Error("Context limit protection: Set path to a specific file or directory before searching.")
        }
      }

      const limit = params.limit
      const cap = input.tool === "read" ? MAX_READ_LINES : MAX_SEARCH_MATCHES
      if (limit === undefined || (typeof limit === "number" && Number.isInteger(limit) && limit > cap)) {
        output.args = { ...args, limit: cap }
      }
    },
    event: async ({ event }) => {
      if (event.type === "session.deleted") {
        const id = (event.properties as any)?.sessionID || (event.properties as any)?.info?.id || (event.properties as any)?.id
        if (typeof id === "string") activeSessions.delete(id)
      }
    },
  }

  function isBroadSearch(searchPath: string) {
    const normalized = FSUtil.windowsPath(searchPath)
    const target = resolve(directory, normalized)
    if (target === directory || target === parse(target).root) return true
    // An absolute Windows path may spell the workspace through a mapped drive or junction.
    return (
      windowsDirectory !== undefined &&
      isAbsolute(normalized) &&
      FSUtil.normalizePath(target).toLowerCase() === windowsDirectory
    )
  }
}
