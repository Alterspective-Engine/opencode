export * as SessionRecentText from "./recent-text.js"

import { Schema } from "effect"
import { SessionMessage } from "./message.js"
import type { SessionStored } from "./stored.js"

const TOOL_OUTPUT_MAX_CHARS = 1_250
export const USER_EVIDENCE_MAX_CHARS = 4_096
export const USER_EVIDENCE_MAX_MESSAGES = 8

export const evidenceIDs = (value: unknown) =>
  Array.isArray(value) ? value.slice(-USER_EVIDENCE_MAX_MESSAGES).filter(Schema.is(SessionMessage.ID)) : []

export const evidenceLimit = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.min(value, USER_EVIDENCE_MAX_CHARS) : 0

/** Preserve short user statements exactly. An oversized message gets both edges, within its share of the budget. */
export function userEvidence(texts: readonly string[], limit: number) {
  const separator = "\n\n"
  const prefix = "[User wrote]: "
  const omission = "\n[excerpt omitted]\n"
  const share = Math.min(1_024, Math.floor(limit / texts.length)) - prefix.length - separator.length
  if (texts.length === 0 || share <= omission.length) return ""
  return texts
    .map((text) => {
      // A quoted statement must stay inside the checkpoint that contains it.
      const safe = text.replace(
        /<(?=\/?(?:conversation-checkpoint|summary|recent-context|historical-user-evidence)\b)/gi,
        "‹",
      )
      if (safe.length <= share) return prefix + safe
      const head = Math.floor((share - omission.length) / 2)
      const tail = share - omission.length - head
      return (
        prefix +
        safe.slice(0, head).replace(/[\uD800-\uDBFF]$/, "") +
        omission +
        safe.slice(-tail).replace(/^[\uDC00-\uDFFF]/, "")
      )
    })
    .join(separator)
}

/**
 * The text of the messages a summary compaction kept verbatim. History rebuilds it from `metadata.keepID`;
 * compactions written before that reference carry the text they stored.
 */
export const kept = (message: SessionMessage.CompactionCompleted) =>
  typeof message.metadata?.recent === "string" ? message.metadata.recent : ""

/** Labels for retained user context never need attachment bytes. */
export function userContext(message: SessionMessage.User | SessionStored.User, text?: string) {
  const skills =
    message.skills?.flatMap((skill) =>
      skill.text === undefined ? [] : [`[Skill activated: ${skill.name}]\n${skill.text}`],
    ) ?? []
  const files =
    message.files?.map((file) => {
      const name = file.name ?? (file.source.type === "uri" ? file.source.uri : "inline attachment")
      return `[Attached ${file.mime}: ${name}]`
    }) ?? []
  return [...skills, ...(text === undefined ? [] : [`[User]: ${text}`]), ...files].join("\n")
}

/** One message as the recent, verbatim part of a summary shows it. Empty for messages that part leaves out. */
export const messageToText = (message: SessionMessage.Info | SessionStored.User): string => {
  switch (message.type) {
    // Earlier summaries and instruction updates are handled outside the recent part.
    case "compaction":
    case "system":
      return ""

    case "user":
      return userContext(message, message.text)

    case "location-switched":
      return `[User]: The working directory has been changed to ${message.location.directory}.`

    case "assistant":
      return message.content
        .flatMap((part) => {
          if (part.type === "text") return [`[Assistant]: ${part.text}`]
          // Providers return summaries of the real reasoning, and written out as text it can read like an attempt to
          // extract the model's thinking.
          if (part.type === "reasoning") return []

          const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
          const call = `[Assistant tool call]: ${part.name}(${input})`
          if (part.state.status === "completed") {
            return [call, `[Tool result]: ${truncateToolOutput(serializeToolContent(part.state.content))}`]
          }
          if (part.state.status === "error") return [call, `[Tool error]: ${part.state.error.message}`]
          return [call]
        })
        .join("\n")

    case "synthetic":
      return `[Synthetic context]: ${message.text}`

    case "skill":
      return `[Skill activated: ${message.name}]\n${message.text}`

    case "shell":
      if (message.metadata?.background === true) return ""
      return `[Shell]: ${message.command}\n${truncateToolOutput(message.output?.output ?? "")}`

    default:
      return ""
  }
}

export const truncateToolOutput = (value: string) => {
  if (value.length <= TOOL_OUTPUT_MAX_CHARS) return value

  // Count code points so a surrogate pair is never split.
  let end = 0
  let kept = 0
  for (const char of value) {
    if (kept === TOOL_OUTPUT_MAX_CHARS) break
    end += char.length
    kept++
  }
  if (end === value.length) return value
  return `${value.slice(0, end)}\n[truncated]`
}

export const serializeToolContent = (content: ReadonlyArray<SessionMessage.ToolStateCompleted["content"][number]>) =>
  content
    .map((item) => {
      if (item.type === "text") return item.text
      return `[Attached ${item.mime}${item.name === undefined ? "" : `: ${item.name}`}]`
    })
    .join("\n")
