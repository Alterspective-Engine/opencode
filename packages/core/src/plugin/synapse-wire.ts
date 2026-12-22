import { InstallationVersion } from "../installation/version.js"
import { sanitizeJsonSchemaForOpenAI } from "./observer.js"
import { baseQualityTier } from "./synapse-escalation.js"
import type { SynapseVirtualModelResolution } from "./synapse-models.js"

// vLLM-based on-prem backends reject any system message that is not at index 0
// ("System message must be at the beginning."). opencode emits the provider header
// and plugin system blocks as separate leading system messages — collapse every
// system/developer message into exactly one message at the front.
export function normalizeSystemMessages(
  messages: Array<{ role?: unknown; content?: unknown }>,
): Array<{ role?: unknown; content?: unknown }> {
  const systemTexts: string[] = []
  const rest: Array<{ role?: unknown; content?: unknown }> = []
  let systemTemplate: { role?: unknown; content?: unknown } | undefined

  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") {
      systemTemplate ??= m
      const text =
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content
                .map((c: unknown) =>
                  typeof c === "string" ? c : c && typeof c === "object" && "text" in c ? c.text || "" : "",
                )
                .join("\n")
            : String(m.content ?? "")
      if (text.trim()) systemTexts.push(text)
    } else {
      rest.push(m)
    }
  }

  if (systemTexts.length === 0) return messages
  if (systemTexts.length === 1 && messages[0] === systemTemplate) return messages
  return [{ ...systemTemplate, role: "system", content: systemTexts.join("\n\n") }, ...rest]
}

/** The serialized inference body and its dry run must account for exactly the same tools and system blocks. */
export function normalizeSynapseBody(body: Record<string, unknown>) {
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (tool.function?.parameters) tool.function.parameters = sanitizeJsonSchemaForOpenAI(tool.function.parameters)
    }
  }
  if (Array.isArray(body.messages)) body.messages = normalizeSystemMessages(body.messages)
}

/** Local-only requests never escalate. Other callers still apply the session tracker to the returned base tier. */
export function applySynapseHeaders(
  headers: Headers,
  token: string,
  model: string | undefined,
  privacy?: string,
  virtual?: SynapseVirtualModelResolution,
) {
  if (token && token !== "synapse-local") {
    headers.set("authorization", `Bearer ${token}`)
    headers.set("x-api-key", token)
  } else {
    headers.delete("authorization")
    headers.delete("x-api-key")
  }
  headers.set("x-task-type", virtual?.taskType ?? "code")
  if (virtual?.role) headers.set("x-synapse-role", virtual.role)
  if (virtual?.qualityTier && !headers.has("x-quality-tier")) headers.set("x-quality-tier", virtual.qualityTier)
  headers.set("User-Agent", `opencode/${InstallationVersion}`)
  if (privacy) headers.set("x-privacy-tier", privacy)
  return baseQualityTier(headers.get("x-quality-tier"), model)
}
