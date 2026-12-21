import { and, desc, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import type { Bus } from "../../bus.js"
import { SessionEvent } from "../event.js"
import { SessionHistory } from "../history.js"
import type { SessionSchema } from "../schema.js"
import { SessionMessageTable } from "../sql.js"

export const settleStaleCompactions = Effect.fn("SessionRunner.settleStaleCompactions")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
) {
  // A process death skips compaction finalizers. Include orphans behind a
  // completed checkpoint, and settle newest first to match event projection.
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'running'`,
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  for (const row of rows) {
    const message = yield* SessionHistory.decodeMessageRow(row)
    if (message.type !== "compaction") continue
    yield* bus.publish(SessionEvent.Compaction.Failed, {
      sessionID,
      reason: message.reason,
      inputID: message.id,
      error: { type: "compaction.interrupted", message: "Compaction was interrupted" },
    })
  }
})

export const settleStaleToolCalls = Effect.fn("SessionRunner.settleStaleToolCalls")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
) {
  for (const message of yield* SessionHistory.incompleteAssistants(db, sessionID)) {
    if (message.type !== "assistant") continue
    for (const tool of message.content) {
      if (tool.type !== "tool" || (tool.state.status !== "streaming" && tool.state.status !== "running")) continue
      const metadata = tool.state.status === "running" ? tool.state.metadata : undefined
      const childID =
        tool.name === "subagent" && typeof metadata?.sessionID === "string" ? metadata.sessionID : undefined
      yield* bus.publish(SessionEvent.Tool.Failed, {
        sessionID,
        assistantMessageID: message.id,
        id: tool.id,
        error: {
          type: "aborted",
          message: `Tool execution interrupted: ${tool.name}${childID ? ` (sessionID: ${childID})` : ""}`,
        },
        ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
        executed: tool.executed === true,
      })
    }
  }
})
