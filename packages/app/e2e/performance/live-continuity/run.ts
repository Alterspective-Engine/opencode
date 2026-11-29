import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { startRelay, verifiedModel } from "./relay"
import { FILE_MARKER, LIMITS, MODEL_IDS, type ModelID } from "./workload"

const appRoot = path.resolve(import.meta.dir, "../../..")

const testConfig = "e2e/performance/live-continuity/playwright.config.ts"

const [baseInput, candidateInput, modelInput = MODEL_IDS[0], ...unexpected] = process.argv.slice(2)

if (process.env.OPENCODE_LIVE_HARNESS !== "1" || !baseInput || !candidateInput || unexpected.length > 0) {
  throw new Error(
    "Set OPENCODE_LIVE_HARNESS=1 and pass the baseline and candidate checkout paths, with an optional model ID.",
  )
}

const model = MODEL_IDS.find((id) => id === modelInput)

if (!model) throw new Error("Use one of the two supported pinned on-prem model IDs.")

const token = process.env.OPENCODE_LIVE_SYNAPSE_TOKEN ?? process.env.SYNAPSE_API_KEY ?? process.env.GPAAS_API_KEY

if (!token)
  throw new Error("Set OPENCODE_LIVE_SYNAPSE_TOKEN, SYNAPSE_API_KEY, or GPAAS_API_KEY in the launcher environment.")

const port = Number(process.env.OPENCODE_LIVE_PORT_BASE ?? 46810)

if (!Number.isInteger(port) || port < 1024 || port > 49140)
  throw new Error("Choose four free loopback ports below 49152.")

const [baseline, candidate] = [path.resolve(baseInput), path.resolve(candidateInput)]

const arms = [
  { name: "baseline", checkout: baseline, sha: revision(baseline) },
  { name: "candidate", checkout: candidate, sha: revision(candidate) },
]

if (arms[0].sha === arms[1].sha) throw new Error("Baseline and candidate must have different product revisions.")

for (const arm of arms) {
  if (!(await Bun.file(path.join(arm.checkout, "packages/app/node_modules/vite/bin/vite.js")).exists())) {
    throw new Error("Install the frozen dependencies in both checkouts before running the harness.")
  }
}

const advertisedModel = await verifiedModel(model, token)

const scratch = await realpath(await mkdtemp(path.join(os.tmpdir(), "opencode-live-continuity-")))

console.log("Scratch evidence: " + scratch)

const measurements = []

for (const [index, arm] of arms.entries()) {
  if (revision(arm.checkout) !== arm.sha) throw new Error(arm.name + " revision changed before its run.")

  measurements.push(await measure(arm, index, model, token))
}

if (measurements[0].fixtureTree !== measurements[1].fixtureTree) throw new Error("Fixture revisions did not match.")

await writeFile(path.join(scratch, "comparison.json"), JSON.stringify({ model, arms: measurements }, null, 2) + "\n")

console.log("Paired result: " + path.join(scratch, "comparison.json"))

function revision(checkout: string) {
  const changes = git(
    checkout,
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    "packages",
    "package.json",
    "bun.lock",
    ":(exclude)packages/app/e2e/performance/live-continuity/**",
  )

  if (changes) throw new Error("Product source must be clean before measuring a revision.")

  return git(checkout, "rev-parse", "HEAD")
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore" })

  if (result.exitCode !== 0) throw new Error("Git preflight or fixture setup failed.")

  return result.stdout.toString().trim()
}

async function measure(
  arm: { name: string; checkout: string; sha: string },
  index: number,
  model: ModelID,
  token: string,
) {
  const root = path.join(scratch, arm.name)
  const fixture = path.join(root, "fixture")
  const config = path.join(root, "config")
  const home = path.join(root, "home")
  const routes = path.join(root, "routes.jsonl")
  const resultPath = path.join(root, "result.json")
  await Promise.all([
    mkdir(fixture, { recursive: true }),
    mkdir(config, { recursive: true }),
    mkdir(home, { recursive: true }),
  ])
  await writeFile(path.join(fixture, "verification.txt"), FILE_MARKER + "\n")
  git(fixture, "init", "-q", "-b", "fixture")
  git(fixture, "-c", "core.autocrlf=false", "add", "verification.txt")
  git(
    fixture,
    "-c",
    "user.name=OpenCode Harness",
    "-c",
    "user.email=harness@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=" + path.join(root, "empty-hooks"),
    "commit",
    "-qm",
    "Add fixture",
    "--date=2026-01-01T00:00:00Z",
  )
  // A Git commit also includes its committer time. Compare the identical fixture tree object.
  const fixtureTree = git(fixture, "rev-parse", "HEAD^{tree}")

  const backendPort = port + 2 * index
  const webPort = backendPort + 1
  const backendURL = "http://127.0.0.1:" + backendPort
  const webURL = "http://127.0.0.1:" + webPort

  for (const listenerPort of [backendPort, webPort]) {
    const probe = Bun.serve({
      hostname: "127.0.0.1",
      port: listenerPort,
      fetch: () => new Response(null, { status: 503 }),
    })

    await probe.stop(true)
  }

  const providerKey = randomUUID()
  const relay = startRelay({ model, token, providerKey, log: routes })
  const password = randomUUID()

  const openCodeConfig = {
    enabled_providers: ["synapse"],
    provider: {
      synapse: {
        options: { baseURL: relay.url.origin + "/v1", apiKey: providerKey },
        models: { [model]: advertisedModel },
      },
    },
    permission: { "*": "deny", read: "allow", grep: "allow" },
    model: "synapse/" + model,
    agents: { title: { disabled: true }, compaction: { model: "synapse/" + model } },
    compaction: { auto: true, buffer: "94%", keep: { tokens: 3500 } },
  }

  const env = {
    ...Object.fromEntries(
      [
        "PATH",
        "Path",
        "PATHEXT",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "NODIST_PREFIX",
        "NODIST_X64",
        "LOCALAPPDATA",
        "APPDATA",
        "PLAYWRIGHT_BROWSERS_PATH",
      ].flatMap((key) => {
        const value = process.env[key]

        return value === undefined ? [] : [[key, value]]
      }),
    ),
    HOME: home,
    USERPROFILE: home,
    OPENCODE_TEST_HOME: home,
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_DB: path.join(root, "session.db"),
    OPENCODE_DIAGNOSTICS_DIR: path.join(root, "diagnostics"),
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_SYNAPSE_PINNED_FALLBACK: "0",
    SYNAPSE_PRIVACY_TIER: "local-only",
    VITE_OPENCODE_SERVER_HOST: "127.0.0.1",
    VITE_OPENCODE_SERVER_PORT: String(backendPort),
    OPENCODE_LIVE_CONTINUITY_RUN: "1",
    OPENCODE_LIVE_BACKEND_URL: backendURL,
    OPENCODE_LIVE_PASSWORD: password,
    OPENCODE_LIVE_WEB_URL: webURL,
    OPENCODE_LIVE_FIXTURE: fixture,
    OPENCODE_LIVE_ROUTES: routes,
    OPENCODE_LIVE_RESULT: resultPath,
    OPENCODE_LIVE_OUTPUT: path.join(root, "playwright"),
    OPENCODE_LIVE_MODEL: model,
  }

  const children: Bun.Subprocess[] = []

  try {
    await writeFile(path.join(config, "opencode.json"), JSON.stringify(openCodeConfig) + "\n")
    await writeFile(routes, "")

    const backend = Bun.spawn(
      [
        process.execPath,
        "run",
        "--conditions=browser",
        path.join(arm.checkout, "packages/cli/src/index.alterspective.ts"),
        "serve",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(backendPort),
        "--cors",
        webURL,
      ],
      { cwd: fixture, env: { ...env, OPENCODE_PASSWORD: password }, stdout: "ignore", stderr: "ignore" },
    )

    children.push(backend)

    const frontend = Bun.spawn(
      [
        process.execPath,
        path.join(arm.checkout, "packages/app/node_modules/vite/bin/vite.js"),
        "--host",
        "127.0.0.1",
        "--port",
        String(webPort),
        "--strictPort",
      ],
      { cwd: path.join(arm.checkout, "packages/app"), env, stdout: "ignore", stderr: "ignore" },
    )

    children.push(frontend)

    const playwright = Bun.spawn([process.execPath, "run", "test:e2e", "--", "--config", testConfig], {
      cwd: appRoot,
      env,
      stdout: "inherit",
      stderr: "inherit",
      signal: AbortSignal.timeout(LIMITS.runMs),
    })

    children.push(playwright)

    const exit = await Promise.race([
      playwright.exited.then((status) => ({ process: "Playwright", status })),
      backend.exited.then((status) => ({ process: "OpenCode", status })),
      frontend.exited.then((status) => ({ process: "Vite", status })),
    ])

    if (exit.process !== "Playwright" || exit.status !== 0) {
      throw new Error(
        arm.name + " " + exit.process + " exited with code " + exit.status + ". See the isolated scratch path.",
      )
    }

    return { arm: arm.name, revision: arm.sha, fixtureTree, result: JSON.parse(await readFile(resultPath, "utf8")) }
  } finally {
    for (const child of children.toReversed()) child.kill()
    await Promise.allSettled(children.map((child) => child.exited))
    await relay.stop(true)
  }
}
