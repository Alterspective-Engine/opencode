import { expect, test } from "bun:test"
import { Bus } from "@opencode/core/bus"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { Session } from "@opencode/core/session"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Schedule } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import {
  HandoverCompactionPlugin,
  exportCommittedHandover,
  handoverForModel,
} from "../../src/plugin/handover-compaction.js"
import { git, initRepo } from "../fixture/git"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

test("handover options preserve existing overrides and require a known model limit by default", () => {
  expect(handoverForModel({ contextLimit: 300_000 })).toBe(true)
  expect(handoverForModel({ contextLimit: 300_001 })).toBe(false)
  expect(handoverForModel({})).toBe(false)
  expect(handoverForModel({ env: { OPENCODE_HANDOVER_COMPACTION: "0" }, options: { enabled: true } })).toBe(false)
  expect(handoverForModel({ env: { OPENCODE_HANDOVER_COMPACTION: "1" }, contextLimit: 1_000_000 })).toBe(true)
  expect(handoverForModel({ contextLimit: 110_000, env: { OPENCODE_HANDOVER_THRESHOLD: "100000" } })).toBe(false)
  expect(handoverForModel({ contextLimit: 110_000, options: { threshold: 120_000 } })).toBe(true)
})

const checkpoint = (directory: string) => ({
  location: { directory: AbsolutePath.make(directory) },
  metadata: { handoverContextLimit: 70_000, handoverExportID: SessionMessage.ID.create() },
  data: {
    sessionID: Session.ID.make("ses_0123456789ab-first"),
    reason: "auto" as const,
    text: "PRIVATE_TRANSCRIPT_CANARY",
  },
})

test("exports a private note for a completed automatic checkpoint from a nested directory", async () => {
  await using directory = await tmpdir()
  const repository = path.join(directory.path, "repository")
  const nested = path.join(repository, "nested")
  await initRepo(repository)
  await fs.mkdir(nested)
  await fs.writeFile(path.join(nested, "changed.txt"), "PRIVATE_GIT_STATUS_CANARY")
  const event = checkpoint(nested)
  const input = { event, location: event.location, now: 0 }

  const note = await exportCommittedHandover(input)
  expect(note).toBeDefined()
  if (!note) return
  expect(path.dirname(note)).toBe(path.join(repository, ".handovers"))
  expect(path.basename(note)).toMatch(/^topic-opencode-[0-9a-f]{64}\.md$/)
  expect(await fs.readFile(note, "utf8")).toContain("status: open")
  expect(await fs.readFile(note, "utf8")).toContain("written: 1970-01-01T00:00:00.000Z")
  expect(await fs.readFile(note, "utf8")).toContain(
    `Session: ${event.data.sessionID} (checkpoint ${event.metadata.handoverExportID})`,
  )
  expect(await fs.readFile(note, "utf8")).toContain("Worktree changes: 1 status entries")
  expect(await fs.readFile(note, "utf8")).not.toContain("PRIVATE_")
  expect(await fs.readFile(note, "utf8")).not.toContain("changed.txt")
  await git(repository, "check-ignore", "--", path.relative(repository, note))
  expect(await fs.readdir(path.dirname(note))).toEqual([path.basename(note)])

  await fs.writeFile(note, "status: claimed")
  await exportCommittedHandover({ ...input, now: 1 })
  expect(await fs.readFile(note, "utf8")).toBe("status: claimed")

  const differentSession = await exportCommittedHandover({
    ...input,
    event: { ...event, data: { ...event.data, sessionID: Session.ID.make("ses_0123456789ab-second") } },
  })
  expect(differentSession).toBeDefined()
  expect(differentSession).not.toBe(note)
  const nextCheckpoint = await exportCommittedHandover({
    ...input,
    event: { ...event, metadata: { ...event.metadata, handoverExportID: SessionMessage.ID.create() } },
  })
  expect(nextCheckpoint).toBeDefined()
  expect(nextCheckpoint).not.toBe(note)
})

test("skips unrelated locations, manual compaction and unknown model limits", async () => {
  await using directory = await tmpdir()
  await initRepo(directory.path)
  const event = checkpoint(directory.path)
  const input = { event, location: event.location, now: 0 }
  expect(
    await exportCommittedHandover({
      ...input,
      location: { directory: AbsolutePath.make(path.dirname(directory.path)) },
    }),
  ).toBeUndefined()
  expect(
    await exportCommittedHandover({ ...input, event: { ...event, data: { ...event.data, reason: "manual" } } }),
  ).toBeUndefined()
  expect(await exportCommittedHandover({ ...input, event: { ...event, metadata: undefined } })).toBeUndefined()
  expect(
    await exportCommittedHandover({
      ...input,
      env: { OPENCODE_HANDOVER_COMPACTION: "1" },
      event: { ...event, metadata: { handoverContextLimit: 70_000 } },
    }),
  ).toBeUndefined()
  expect(await fs.readdir(directory.path)).toEqual([".git"])
})

testEffect(PluginTestLayer).live("the activated plugin exports a saved checkpoint and recovers a missed export", () =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const location = yield* Location.Service
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    yield* Effect.promise(() => initRepo(location.directory))
    const directory = path.join(location.directory, ".handovers")
    const ref = Location.Ref.make({ directory: location.directory })
    const notes = (count: number) =>
      Effect.promise(() => fs.readdir(directory).catch(() => [])).pipe(
        Effect.map((entries) => entries.filter((entry) => entry.endsWith(".md"))),
        Effect.repeat({ schedule: Schedule.spaced("25 millis"), until: (entries) => entries.length >= count }),
        Effect.timeout("10 seconds"),
      )

    const recovered = yield* sessions.create({ location: ref })
    const recoveryStarted = yield* bus.publish(SessionEvent.Compaction.Started, {
      sessionID: recovered.id,
      reason: "auto",
    })
    const recoveryID = SessionMessage.ID.fromEvent(recoveryStarted.id)
    yield* bus.publish(
      SessionEvent.Compaction.Ended,
      { sessionID: recovered.id, reason: "auto", text: "PRIVATE_RECOVERY_CANARY" },
      { metadata: { handoverContextLimit: 70_000, handoverExportID: recoveryID } },
    )
    expect(yield* Effect.promise(() => fs.readdir(location.directory))).not.toContain(".handovers")

    yield* plugins.activate([{ ...HandoverCompactionPlugin.Plugin, revision: "1" }])
    yield* plugins.awaitActivation
    const step = yield* bus.publish(SessionEvent.Step.Started, {
      sessionID: recovered.id,
      assistantMessageID: SessionMessage.ID.create(),
      agent: Agent.ID.make("build"),
      model: Model.Ref.parse("test/fixture"),
      started: 0,
    })
    expect(step.location).toMatchObject({ directory: location.directory })
    const recoveredFiles = yield* notes(1)
    expect(recoveredFiles).toHaveLength(1)
    const missed = yield* Effect.promise(() => fs.readFile(path.join(directory, recoveredFiles[0]), "utf8"))
    expect(missed).toContain(`Session: ${recovered.id} (checkpoint ${recoveryID})`)
    expect(missed).not.toContain("PRIVATE_RECOVERY_CANARY")

    const session = yield* sessions.create({ location: ref })
    const started = yield* bus.publish(SessionEvent.Compaction.Started, { sessionID: session.id, reason: "auto" })
    const exportID = SessionMessage.ID.fromEvent(started.id)
    expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual(recoveredFiles)
    const event = yield* bus.publish(
      SessionEvent.Compaction.Ended,
      { sessionID: session.id, reason: "auto", text: "PRIVATE_SUMMARY_CANARY" },
      { metadata: { handoverContextLimit: 70_000, handoverExportID: exportID } },
    )
    expect(event.location).toMatchObject({ directory: location.directory })
    expect(yield* sessions.context(session.id)).toMatchObject([
      { id: exportID, type: "compaction", status: "completed", summary: "PRIVATE_SUMMARY_CANARY" },
    ])
    const files = yield* notes(2)
    expect(files).toHaveLength(2)
    const file = files.find((entry) => !recoveredFiles.includes(entry))
    if (!file) throw new Error("Live handover note was not written")
    const content = yield* Effect.promise(() => fs.readFile(path.join(directory, file), "utf8"))
    expect(content).toContain(`Session: ${session.id} (checkpoint ${exportID})`)
    expect(content).not.toContain("PRIVATE_SUMMARY_CANARY")
  }),
)
