import { expect, test, type Page } from "@playwright/test"
import type {
  SessionInboxUser,
  SessionInfo,
  SessionMessageCompactionCompleted,
  SessionMessageInfo,
} from "@opencode/client/promise"
import { execFile } from "node:child_process"
import { readFile, readdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import {
  FACTS,
  FILE_MARKER,
  PRESSURE_MARKER,
  filePrompt,
  pressureHash,
  pressurePrompt,
  promptHash,
  recallPrompt,
  type Route,
} from "./workload"

import { draftHref, seed } from "../../utils/app"

const runExec = promisify(execFile)

test("forced context pressure in the real browser", async ({ page, request }) => {
  test.skip(process.env.OPENCODE_LIVE_CONTINUITY_RUN !== "1", "requires the opt-in isolated launcher")
  const backend = required("OPENCODE_LIVE_BACKEND_URL")
  const web = required("OPENCODE_LIVE_WEB_URL")
  const password = required("OPENCODE_LIVE_PASSWORD")
  const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")
  const fixture = required("OPENCODE_LIVE_FIXTURE")
  const model = required("OPENCODE_LIVE_MODEL")
  const routesFile = required("OPENCODE_LIVE_ROUTES")

  await expect
    .poll(
      async () => {
        const [api, app] = await Promise.all(
          [backend + "/api/info", web].map((url) =>
            request
              .get(url, { timeout: 5_000, headers: url.startsWith(backend + "/") ? { authorization } : undefined })
              .then(
                async (response) => {
                  const ok = response.ok()
                  await response.dispose()

                  return ok
                },
                () => false,
              ),
          ),
        )

        return api && app
      },
      { timeout: 120_000, message: "isolated API and Vite are ready" },
    )
    .toBe(true)
  console.log("Isolated API and browser UI are ready.")
  await page.goto("/")
  await page.getByRole("button", { name: "Use password", exact: true }).click()
  await page.getByLabel("Server address", { exact: true }).fill(backend)
  await page
    .getByLabel("Password", { exact: true })
    .fill(password)
    .catch(() => {
      throw new Error("Could not fill the isolated backend password.")
    })
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Connect to a server", exact: true })).toBeHidden()

  const draftID = "draft_live_continuity"
  await seed(page, { tabs: [{ draft: draftID, directory: fixture, server: backend }] })
  await page.goto(draftHref(draftID))
  await expect(page.locator('[data-component="new-session"] [data-action="prompt-project"]')).toContainText(
    path.basename(fixture),
  )

  console.log("Opened a new session draft in the scratch project.")

  await page.locator('[data-action="composer-model"]').click()
  await page.getByPlaceholder("Search models", { exact: true }).fill(model)
  await page.locator(`[data-option-key="synapse:${model}"]`).click()
  await expect(page.getByPlaceholder("Search models", { exact: true })).toBeHidden()

  const create = page.waitForResponse((response) => isPost(response.request(), backend, "/api/session"))

  const firstPrompt = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().startsWith(backend + "/api/session/") &&
      response.url().endsWith("/prompt"),
  )

  await submit(page, filePrompt)
  const created = await create
  expect(created.ok()).toBe(true)
  // SAFETY: This successful response came from the actual POST /api/session contract.
  const { data: session } = (await created.json()) as { data: SessionInfo }
  expect(await realpath(session.location.directory)).toBe(await realpath(fixture))
  expect(isPost((await firstPrompt).request(), backend, promptPath(session.id))).toBe(true)
  expect((await firstPrompt).ok()).toBe(true)
  console.log("The first browser prompt was accepted.")
  const first = await settled(page, backend, authorization, session.id)
  const fileIdle = lastIdle(first)
  const fileAnswer = fileIdle?.outcome === "succeeded" && assistantText(first) === FILE_MARKER

  if (fileAnswer)
    await expect(
      page.locator('[data-slot="session-turn-assistant-content"]').getByText(FILE_MARKER, { exact: true }),
    ).toBeVisible()
  const fileRoutes = await readRoutes(routesFile, session.id, model)
  const afterFile = fileRoutes.at(-1)?.sequence ?? 0

  await prompt(page, backend, session.id, pressurePrompt)
  const pressure = await settled(page, backend, authorization, session.id, fileIdle?.id)
  const pressureIdle = lastIdle(pressure)
  const pressureAnswer = pressureIdle?.outcome === "succeeded" && assistantText(pressure) === PRESSURE_MARKER

  if (pressureAnswer)
    await expect(
      page.locator('[data-slot="session-turn-assistant-content"]').getByText(PRESSURE_MARKER, { exact: true }),
    ).toBeVisible()

  const checkpoint = pressure.findLast(
    (message): message is SessionMessageCompactionCompleted =>
      message.type === "compaction" &&
      message.status === "completed" &&
      message.reason === "auto" &&
      !first.some((prior) => prior.id === message.id),
  )

  const pressureRoutes = (await readRoutes(routesFile, session.id, model)).filter((route) => route.sequence > afterFile)
  const reopenedURL = new URL(page.url())
  expect(reopenedURL.pathname.endsWith("/session/" + session.id)).toBe(true)
  await page.reload()
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()
  await prompt(page, backend, session.id, recallPrompt)
  const recalled = await settled(page, backend, authorization, session.id, pressureIdle?.id)
  const recallIdle = lastIdle(recalled)

  const notes = await noteEvidence(fixture, session.id, checkpoint?.id)
  const finalRoutes = await readRoutes(routesFile, session.id, model)
  // The first checkpoint-bearing request proves replay of the new checkpoint only if the file stage had none.
  const firstAfterCompaction =
    checkpoint && !fileRoutes.some((route) => route.checkpoint)
      ? pressureRoutes.find((route) => route.checkpoint)
      : undefined

  const recallFields =
    recallIdle?.outcome === "succeeded"
      ? assistantText(recalled)
          .split("|")
          .map((field) => field.trim().toLowerCase())
      : []

  const result = {
    sessionID: session.id,
    model,
    pressureHash,
    scope: "forced OpenCode compaction boundary",
    advertisedWindows: [...new Set(finalRoutes.map((route) => route.window))],
    rootChatRequests: finalRoutes.length,
    firstStageRequests: fileRoutes.map((route) => route.sequence),
    pressureStageRequests: pressureRoutes.map((route) => route.sequence),
    stageOutcomes: { file: fileIdle?.outcome, pressure: pressureIdle?.outcome, reload: recallIdle?.outcome },
    fileAnswer,
    verifiedRead: fileRoutes.some((route) => route.readEvidence),
    automaticCompaction: checkpoint !== undefined,
    retainedHistoryPointer: String(checkpoint?.metadata?.keepID ?? "").startsWith("msg_"),
    retainedUserPointer: String(checkpoint?.metadata?.replayUserID ?? "").startsWith("msg_"),
    pressureAnswer,
    exactPendingPrompt: firstAfterCompaction?.exactPendingPressure === true && !firstAfterCompaction.pressureInPrefix,
    firstAfterCompactionSequence: firstAfterCompaction?.sequence,
    factsAfterReload: FACTS.filter((fact, index) => recallFields[index] === fact.toLowerCase()).length,
    exactRecall:
      recallFields.length === FACTS.length && FACTS.every((fact, index) => recallFields[index] === fact.toLowerCase()),
    notes,
  }

  await writeFile(required("OPENCODE_LIVE_RESULT"), JSON.stringify(result, null, 2) + "\n")
})

function required(name: string) {
  const value = process.env[name]

  if (!value) throw new Error("Launcher did not set " + name)

  return value
}

const promptPath = (session: string) => "/api/session/" + session + "/prompt"

const isPost = (request: { method(): string; url(): string }, backend: string, pathname: string) =>
  request.method() === "POST" && request.url() === backend + pathname

async function submit(page: Page, text: string) {
  const editor = page.locator('[data-component="composer-editor"]')
  await expect(editor).toBeEditable()
  await editor.fill(text)
  await page.getByRole("button", { name: "Send", exact: true }).click()
}

async function prompt(page: Page, backend: string, session: string, text: string) {
  const ack = page.waitForResponse((response) => isPost(response.request(), backend, promptPath(session)))
  await submit(page, text)
  const response = await ack
  expect(response.ok()).toBe(true)
  // SAFETY: The successful scoped prompt response contains the durably admitted inbox item.
  const { data } = (await response.json()) as { data: SessionInboxUser }
  expect(data.sessionID).toBe(session)
  expect(promptHash(data.payload.text), "the composer admitted the exact fixture").toBe(promptHash(text))
}

async function settled(page: Page, backend: string, authorization: string, session: string, previous?: string) {
  let messages: SessionMessageInfo[] = []
  await expect
    .poll(
      async () => {
        const response = await page.request.get(backend + "/api/session/" + session + "/context", {
          headers: { authorization },
        })

        if (!response.ok()) return false
        // SAFETY: A successful, scoped GET /api/session/:sessionID/context supplies projected session messages.
        messages = ((await response.json()) as { data: SessionMessageInfo[] }).data
        const idle = lastIdle(messages)?.id

        return idle !== undefined && idle !== previous && messages.at(-1)?.id === idle
      },
      { timeout: 85_000, message: "the submitted prompt reached a new durable idle state" },
    )
    .toBe(true)

  return messages
}

const lastIdle = (messages: SessionMessageInfo[]) => messages.findLast((message) => message.type === "idle")

const assistantText = (messages: SessionMessageInfo[]) =>
  messages
    .findLast((message) => message.type === "assistant")
    ?.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim() ?? ""

async function readRoutes(file: string, session: string, model: string) {
  const rows: (Route | { violation: string } | { catalogStatus: number; modelAdvertised: boolean })[] = (
    await readFile(file, "utf8")
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))

  expect(rows.some((route) => "violation" in route)).toBe(false)
  const chats = rows.filter((route): route is Route => "sessionID" in route)
  expect(
    chats.every(
      (route) => route.model === model && route.servedModel === model && route.status === 200 && route.localOnly,
    ),
  ).toBe(true)
  const scoped = chats.filter((route) => route.sessionID === session)
  expect(scoped.length).toBeGreaterThan(0)

  return scoped.sort((left, right) => left.sequence - right.sequence)
}

async function noteEvidence(fixture: string, id: string, checkpointID: string | undefined) {
  const directory = path.join(fixture, ".handovers")
  let notes: string[] = []
  await expect
    .poll(
      async () => {
        notes = (await readdir(directory).catch((): string[] => [])).filter((name) => name.endsWith(".md"))

        return notes.length > 0
      },
      { timeout: 10_000, message: "check for an automatic handover note" },
    )
    .toBe(true)
    .catch(() => {})
  const pointer = checkpointID ? "Session: " + id + " (checkpoint " + checkpointID + ")" : undefined

  const matches = await Promise.all(
    notes.map(async (note) => {
      const content = await readFile(path.join(directory, note), "utf8")

      const ignored = await runExec("git", ["check-ignore", "--quiet", "--", ".handovers/" + note], {
        cwd: fixture,
      }).then(
        () => true,
        () => false,
      )

      return {
        matchesCheckpoint: pointer !== undefined && content.includes(pointer),
        containsFixtureText: [FACTS[0], FACTS[1], FACTS[4], FILE_MARKER, PRESSURE_MARKER].some((marker) =>
          content.includes(marker),
        ),
        ignored,
      }
    }),
  )

  return {
    count: matches.length,
    matchedCheckpoint: matches.filter((note) => note.matchesCheckpoint).length,
    noFixtureText: matches.length > 0 && matches.every((note) => !note.containsFixtureText),
    ignored: matches.length > 0 && matches.every((note) => note.ignored),
  }
}
