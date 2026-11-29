---
project_id: opencodealt
project_name: OpenCode Alt
status: active
maturity: productized
classification: cli-tool
tier: 3
relations:
  depends_on: []
  integrates_with: [Synapse]
  consumers: []
evolution:
  generation: 2
  pivots:
    - date: 2026-11-29
      action: Make long-running local agent sessions recoverable and measurable.
---

# OpenCode Alt

OpenCode Alt helps developers use local and hosted AI models to work through real coding tasks with clear control over their work.

## Why This Exists

Long coding sessions span decisions, source files, tool runs, and feedback. Developers lose time when a model reaches its limit or a session interrupts and they have to explain the work again. OpenCode Alt helps them carry a task through that interruption, including when they choose to run a smaller model locally.

## Who It Serves

| Audience | Their pain | What we give them |
| --- | --- | --- |
| Developers working with local models | A model spends its limited context reading or repeating work | Useful file access, clear progress, and saved session state |
| Developers handing off longer tasks | The next session may miss a constraint or unfinished step | A checkpoint and a clear path to resume in the right checkout |
| Operators of local model capacity | A fast response may still burn time on retries and rework | Measurable results by task, model, and outcome |

## What Success Looks Like

| Signal | How we know |
| --- | --- |
| Sessions continue through context pressure | An independent check confirms the correct next action and retained constraints |
| Local models complete more useful work | Matched benchmark runs measure task milestones, elapsed time, and token use |
| Developers stay in control | Tests verify routing, permissions, and recovery in the selected checkout |

## Principles

1. **Keep active work intact.** Preserve the person's goal, current instruction, and constraints as the session grows.
2. **Keep choices visible.** Show what was saved, what failed, and what the user can do next.
3. **Respect the selected model and permissions.** Apply the user's privacy and approval settings throughout a task.
4. **Measure real work.** Judge improvements by correct outcomes on representative tasks.

## Scope Boundaries

The fork owns the coding agent experience and its local integration with model providers. Provider capacity, account management, and fleet policy belong to their respective services.

## North Star

Complete more independently verified milestones per long local session within the same time and token budget.

## Roadmap Themes

1. Preserve work through compaction, interruption, and restart.
2. Make file access and delegation efficient on smaller models.
3. Use repeatable web and packaged-build evidence to guide releases.
