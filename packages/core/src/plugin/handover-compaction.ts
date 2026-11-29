export * as HandoverCompactionPlugin from "./handover-compaction.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Clock, Effect, Schema, Stream } from "effect"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"

const runExec = promisify(execFile)
const DEFAULT_THRESHOLD = 300_000
const NOTE_DIR = ".handovers"
const RECONCILED_SESSION_LIMIT = 256

type Compaction = Pick<SessionEvent.Compaction.Ended, "location" | "metadata"> & {
  readonly data: Pick<SessionEvent.Compaction.Ended["data"], "sessionID" | "reason" | "native">
  readonly durable?: Pick<SessionEvent.Compaction.Ended["durable"], "seq">
}

export const Plugin = define({
  id: "opencode.fork.handover-compaction",
  effect: Effect.fn("HandoverCompactionPlugin")(function* (ctx) {
    const reconciled = new Set<Compaction["data"]["sessionID"]>()
    const recover = Effect.fnUntraced(function* (event: SessionEvent.Step.Started) {
      const sessionID = event.data.sessionID
      if (reconciled.has(sessionID)) return
      if (reconciled.size >= RECONCILED_SESSION_LIMIT) {
        const oldest = reconciled.values().next().value
        if (oldest !== undefined) reconciled.delete(oldest)
      }
      reconciled.add(sessionID)
      // A first step after restart can recover an export interrupted after the database commit.
      const messages = yield* ctx.session.context({ sessionID })
      const latest = messages.findLast((message) => message.type === "compaction" && message.status === "completed")
      if (!latest || !Schema.is(SessionMessage.ID)(latest.metadata?.["handoverExportID"])) return
      return {
        location: event.location,
        data: { sessionID, reason: latest.reason, native: latest.native },
        metadata: latest.metadata,
      }
    })
    yield* ctx.event.subscribe({ types: ["session.compaction.ended", "session.step.started"] }).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (!ownsLocation(event.location, ctx.location)) return
          const checkpoint = event.type === "session.compaction.ended" ? event : yield* recover(event)
          if (!checkpoint) return
          const now = yield* Clock.currentTimeMillis
          yield* Effect.tryPromise(() =>
            exportCommittedHandover({
              event: checkpoint,
              location: ctx.location,
              env: process.env,
              options: ctx.options,
              now,
            }),
          )
        }).pipe(
          // A missing note must not interrupt the already committed session.
          Effect.catch(() => {
            reconciled.delete(event.data.sessionID)
            return Effect.logWarning("handover-compaction: local note export failed", { sessionID: event.data.sessionID })
          }),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})

export function handoverForModel(input: {
  env?: Readonly<Record<string, string | undefined>>
  options?: Readonly<Record<string, unknown>>
  contextLimit?: number
}): boolean {
  const env = input.env?.["OPENCODE_HANDOVER_COMPACTION"]?.trim().toLowerCase()
  if (env === "0" || env === "false") return false
  if (env === "1" || env === "true") return true
  if (input.options?.["enabled"] === true) return true
  if (input.options?.["enabled"] === false) return false
  const threshold =
    numberOption(input.options?.["threshold"]) ??
    numberOption(input.env?.["OPENCODE_HANDOVER_THRESHOLD"]) ??
    DEFAULT_THRESHOLD
  const limit = input.contextLimit
  return limit !== undefined && limit > 0 && limit <= threshold
}

export async function exportCommittedHandover(input: {
  readonly event: Compaction
  readonly location: NonNullable<Compaction["location"]>
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly options?: Readonly<Record<string, unknown>>
  readonly now: number
}) {
  const event = input.event
  const location = input.location
  if (event.data.reason !== "auto" || event.data.native !== undefined) return
  if (!ownsLocation(event.location, location)) return
  if (
    !handoverForModel({
      env: input.env,
      options: input.options,
      contextLimit: numberOption(event.metadata?.["handoverContextLimit"]),
    })
  )
    return

  const exportID = event.metadata?.["handoverExportID"]
  const checkpoint = Schema.is(SessionMessage.ID)(exportID) ? exportID : event.durable?.seq
  if (checkpoint === undefined) return

  const repo = await git(location.directory, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
  ])
  if (!repo) return
  const [root, common] = repo.split(/\r?\n/)
  // A separate Git directory does not identify a main checkout by its parent.
  if (!root || !path.isAbsolute(root) || !common || !path.isAbsolute(common) || path.basename(common) !== ".git") return
  const main = path.dirname(common)
  if (path.relative(root, main) !== "") {
    const discoveredMain = await git(main, ["rev-parse", "--path-format=absolute", "--show-toplevel"])
    if (!discoveredMain || path.relative(discoveredMain, main) !== "") return
  }
  const commonPath = await fs.realpath(common)
  const mainPath = await fs.realpath(main)
  if (path.relative(mainPath, path.dirname(commonPath)) !== "") return

  const key = createHash("sha256")
    .update(JSON.stringify([event.data.sessionID, checkpoint]))
    .digest("hex")
  const filename = `topic-opencode-${key}.md`
  const note = path.join(mainPath, NOTE_DIR, filename)
  const noteDir = await localDirectory(mainPath, NOTE_DIR, 0o700)
  if (await fs.lstat(note).catch(missing)) return

  const [branch, head, status, divergence] = await Promise.all([
    git(root, ["symbolic-ref", "--short", "HEAD"]),
    git(root, ["rev-parse", "--verify", "HEAD"]),
    git(root, ["status", "--porcelain=v1"]),
    git(root, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]),
  ])
  const info = await localDirectory(commonPath, "info")
  const exclude = path.join(info, "exclude")
  const exclusion = await fs.lstat(exclude).catch(missing)
  if (exclusion && !exclusion.isFile()) throw new Error("Invalid Git exclude file")
  const ignore = exclusion ? await fs.readFile(exclude, "utf8") : ""
  if (!ignore.split(/\r?\n/).includes(`/${NOTE_DIR}/`) && !ignore.split(/\r?\n/).includes(`${NOTE_DIR}/`)) {
    await fs.appendFile(exclude, `\n/${NOTE_DIR}/\n`, "utf8")
  }
  if ((await git(mainPath, ["check-ignore", "--quiet", "--", `${NOTE_DIR}/${filename}`])) === undefined) {
    throw new Error("Handover note is not ignored by Git")
  }

  const [behind, ahead] = divergence?.match(/^(\d+)\s+(\d+)$/)?.slice(1) ?? []
  const content = [
    "---",
    "kind: topic",
    "worktree: none",
    `branch: ${branch ?? ""}`,
    "issue:",
    `written: ${new Date(input.now).toISOString()}`,
    "status: open",
    "claimedBy:",
    "claimedAt:",
    "related:",
    "---",
    "",
    "## Where it stopped",
    "OpenCode finished automatic compaction and saved a checkpoint.",
    `Session: ${event.data.sessionID} (checkpoint ${checkpoint})`,
    `Checkout: ${root}`,
    `HEAD: ${head ?? "unknown"}`,
    `Worktree changes: ${status === undefined ? "unknown" : status.split(/\r?\n/).filter(Boolean).length + " status entries"}`,
    `Ahead/behind upstream: ${ahead === undefined ? "unknown" : `${ahead}/${behind}`}`,
    "",
    "## Next, in order",
    "1. Open the saved OpenCode session in the recorded checkout.",
    "2. Check current Git state and resume from the saved checkpoint.",
    "",
    "## Needs the owner",
    "Review the saved session for pending decisions or approvals.",
    "",
    "## Traps",
    "This is a local checkpoint pointer. Git state may have changed since it was written.",
    "",
  ].join("\n")
  const temporary = path.join(noteDir, `.${randomUUID()}.tmp`)
  await fs.writeFile(temporary, content, { encoding: "utf8", flag: "wx", mode: 0o600 })
  await fs
    .link(temporary, note)
    .catch((error: unknown) => {
      if (!hasCode(error, "EEXIST")) throw error
    })
    .finally(() => fs.unlink(temporary))
  return note
}

function numberOption(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Number.parseInt(value, 10)
    if (Number.isFinite(parsed)) return parsed
  }
}

function ownsLocation(actual: Compaction["location"], expected: NonNullable<Compaction["location"]>) {
  // Typed subscriptions share the process bus. Only the owning Location may export.
  return actual?.directory === expected.directory && actual.workspaceID === expected.workspaceID
}

const git = (cwd: string, args: string[]) =>
  runExec("git", args, { cwd, windowsHide: true, timeout: 8_000, maxBuffer: 1_048_576 }).then(
    (result) => result.stdout.trim(),
    () => undefined,
  )

function hasCode(error: unknown, code: string) {
  return error instanceof Error && "code" in error && error.code === code
}

function missing(error: unknown) {
  if (!hasCode(error, "ENOENT")) throw error
}

async function localDirectory(parent: string, name: string, mode?: number) {
  const directory = path.join(parent, name)
  await fs.mkdir(directory, { mode }).catch((error: unknown) => {
    if (!hasCode(error, "EEXIST")) throw error
  })
  if (!(await fs.lstat(directory)).isDirectory() || path.relative(await fs.realpath(directory), directory) !== "") {
    throw new Error("Invalid local handover directory")
  }
  return directory
}
