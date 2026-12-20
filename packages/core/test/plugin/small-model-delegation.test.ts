import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Tool } from "@opencode/core/tool"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Effect, Schema } from "effect"
import type { Config, Hooks, PluginInput } from "@opencode/plugin"
import { realpathSync } from "fs"
import { parse, resolve } from "path"

import { fromLegacyV1Plugin } from "../../src/plugin/v1-adapter"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"
import {
  DEFAULT_SMALL_MODEL_CONTEXT_THRESHOLD,
  SmallModelDelegationPlugin,
  parseThreshold,
  smallModelDelegationPrompt,
} from "../../src/plugin/small-model-delegation"

type LegacyModel = Parameters<NonNullable<Hooks["experimental.chat.system.transform"]>>[0]["model"]

const it = testEffect(PluginTestLayer)
const createPlugin = () => SmallModelDelegationPlugin({ directory: process.cwd() } as PluginInput)

describe("small model delegation plugin", () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    delete process.env["OPENCODE_SMALL_MODEL_THRESHOLD"]
    delete process.env["OPENCODE_SMALL_MODEL_DELEGATION"]
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  test("parses threshold with fallback to default", () => {
    expect(parseThreshold(undefined, undefined)).toBe(DEFAULT_SMALL_MODEL_CONTEXT_THRESHOLD)
    expect(parseThreshold("16384", undefined)).toBe(16384)
    expect(parseThreshold(undefined, 8192)).toBe(8192)
    expect(parseThreshold("65536", 8192)).toBe(65536)
  })

  test("injects delegation prompt when model context <= default threshold (300000)", async () => {
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 16384 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_main", model, agent: "build" },
      output,
    )

    expect(output.system.length).toBe(2)
    expect(output.system[1]).toBe(smallModelDelegationPrompt(16384))
    expect(output.system[1]).toContain("Use only the tools offered in this request")
    expect(output.system[1]).not.toMatch(/\b(subagent|task)\b/)
  })

  test("does not inject prompt when model context exceeds threshold", async () => {
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 500000 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_main", model, agent: "build" },
      output,
    )

    expect(output.system).toEqual(["base prompt"])
  })

  test("does not inject prompt outside a session", async () => {
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 8192 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { model, agent: "build" },
      output,
    )

    expect(output.system).toEqual(["base prompt"])
  })

  test("does not inject prompt when inside a subagent session (parentSessionID set)", async () => {
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 8192 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_sub", parentSessionID: "ses_main", model, agent: "build" },
      output,
    )

    expect(output.system).toEqual(["base prompt"])
  })

  test("does not inject prompt for non-build subagents like explore", async () => {
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 8192 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_main", model, agent: "explore" },
      output,
    )

    expect(output.system).toEqual(["base prompt"])
  })

  test("respects OPENCODE_SMALL_MODEL_THRESHOLD env override", async () => {
    process.env["OPENCODE_SMALL_MODEL_THRESHOLD"] = "8192"
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 16384 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_main", model, agent: "build" },
      output,
    )

    // 16384 > 8192 threshold, so it should not trigger
    expect(output.system).toEqual(["base prompt"])
  })

  test("respects OPENCODE_SMALL_MODEL_DELEGATION=0 to disable", async () => {
    process.env["OPENCODE_SMALL_MODEL_DELEGATION"] = "0"
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 8192 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_main", model, agent: "build" },
      output,
    )

    expect(output.system).toEqual(["base prompt"])
  })

  test("respects OPENCODE_SMALL_MODEL_DELEGATION=1 to force enable even with large context", async () => {
    process.env["OPENCODE_SMALL_MODEL_DELEGATION"] = "1"
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 500000 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_main", model, agent: "build" },
      output,
    )

    expect(output.system.length).toBe(2)
    expect(output.system[1]).toContain("CRITICAL CONTEXT LIMIT")
  })

  test("respects experimental.small_model_threshold in config", async () => {
    const hooks = await createPlugin()
    const cfg = {
      experimental: {
        small_model_threshold: 65536,
      },
    } as unknown as Config
    await hooks.config?.(cfg)

    const output = { system: ["base prompt"] }
    const model = {
      limit: { context: 49152 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_main", model, agent: "build" },
      output,
    )

    expect(output.system.length).toBe(2)
    expect(output.system[1]).toContain("49152 tokens")
  })

  test("small model main sessions can directly read a policy file without a limit", async () => {
    const hooks = await createPlugin()
    const model = { limit: { context: 16384 } } as unknown as LegacyModel
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_small", model, agent: "build" },
      { system: [] },
    )

    const read = { tool: "read", sessionID: "ses_small", callID: "read" }
    const policy: { args: { path: string; limit?: number } } = { args: { path: "docs/POLICY.md" } }
    await hooks["tool.execute.before"]?.(read, policy)
    expect(policy.args).toEqual({ path: "docs/POLICY.md", limit: 120 })

    const page = { args: { path: "docs/POLICY.md", offset: 121, limit: 12 } }
    await hooks["tool.execute.before"]?.(read, page)
    expect(page.args).toEqual({ path: "docs/POLICY.md", offset: 121, limit: 12 })

    const oversized = { args: { path: "docs/POLICY.md", offset: 121, limit: 1000 } }
    await hooks["tool.execute.before"]?.(read, oversized)
    expect(oversized.args).toEqual({ path: "docs/POLICY.md", offset: 121, limit: 120 })
  })

  test("small model main sessions can search a specific path with bounded output", async () => {
    const hooks = await createPlugin()
    const model = { limit: { context: 16384 } } as unknown as LegacyModel
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_small", model, agent: "build" },
      { system: [] },
    )

    const grep = { tool: "grep", sessionID: "ses_small", callID: "grep" }
    const scoped = { args: { pattern: "policy", path: "docs", limit: 400 } }
    await hooks["tool.execute.before"]?.(grep, scoped)
    expect(scoped.args).toEqual({ pattern: "policy", path: "docs", limit: 25 })

    const targeted = { args: { pattern: "policy", path: "docs/POLICY.md", limit: 4 } }
    await hooks["tool.execute.before"]?.(grep, targeted)
    expect(targeted.args).toEqual({ pattern: "policy", path: "docs/POLICY.md", limit: 4 })

    const directory = resolve(process.cwd())
    const aliases =
      process.platform === "win32" ? [directory.toLowerCase().replaceAll("\\", "/"), realpathSync.native(directory)] : []
    for (const path of [undefined, "", ".", "./", "docs/..", "./docs/..", directory, parse(directory).root, ...aliases]) {
      await expect(hooks["tool.execute.before"]?.(grep, { args: { pattern: "policy", path } })).rejects.toThrow(
        "Set path to a specific file or directory",
      )
    }
  })

  it.live("the real V1 adapter carries the small-model read limit to the tool", () =>
    Effect.gen(function* () {
      process.env["OPENCODE_SMALL_MODEL_DELEGATION"] = "1"
      const plugins = yield* Plugin.Service
      const hooks = yield* PluginHooks.Service
      const tools = yield* Tool.Service
      const id = "opencode.fork.small-model-delegation"
      const plugin = fromLegacyV1Plugin(id, SmallModelDelegationPlugin)
      yield* plugin.effect(yield* PluginHost.make(plugins, id))

      yield* tools.transform((editor) => {
        editor.add({
          name: "read",
          description: "Show the inputs that reach the read tool.",
          options: { codemode: false },
          input: Schema.Struct({ path: Schema.String, limit: Schema.optionalKey(Schema.Number) }),
          execute: (input) => Effect.succeed({ content: [{ type: "text", text: JSON.stringify(input) }] }),
        })
      })
      const sessionID = Session.ID.make("ses_small_model_delegation")
      const event = yield* hooks.trigger("session", "context", {
        sessionID,
        agent: Agent.defaultID,
        model: { id: Model.ID.make("auto"), providerID: Provider.ID.make("synapse") },
        system: [],
        messages: [],
        tools: { read: { description: "Read a file.", input: {} } },
        options: {},
      })
      const system = event.system.map((part) => part.text).join(" ")
      expect(system).toContain("Use only the tools offered in this request")
      expect(system).not.toMatch(/\b(subagent|task)\b/)
      const snapshot = yield* tools.snapshot()
      const result = yield* snapshot.execute({
        sessionID,
        agent: Agent.defaultID,
        messageID: SessionMessage.ID.make("msg_small_model_delegation"),
        call: { type: "tool-call", id: "call_read_policy", name: "read", input: { path: "docs/POLICY.md" } },
      })
      expect(result.content).toEqual([{ type: "text", text: '{"path":"docs/POLICY.md","limit":120}' }])
    }),
  )

  test("tool guard allows grep and read for large models and subagents", async () => {
    const hooks = await createPlugin()
    const output = { system: ["base prompt"] }
    const largeModel = {
      limit: { context: 500000 },
    } as unknown as LegacyModel

    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_large", model: largeModel, agent: "build" },
      output,
    )

    const smallModel = { limit: { context: 16384 } } as unknown as LegacyModel
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID: "ses_child", parentSessionID: "ses_main", model: smallModel, agent: "build" },
      output,
    )

    for (const sessionID of ["ses_large", "ses_child"]) {
      const read = { args: { path: "docs/POLICY.md" } }
      const grep = { args: { pattern: "policy" } }
      await hooks["tool.execute.before"]?.({ tool: "read", sessionID, callID: "read" }, read)
      await hooks["tool.execute.before"]?.({ tool: "grep", sessionID, callID: "grep" }, grep)
      expect(read.args).toEqual({ path: "docs/POLICY.md" })
      expect(grep.args).toEqual({ pattern: "policy" })
    }
  })
})
