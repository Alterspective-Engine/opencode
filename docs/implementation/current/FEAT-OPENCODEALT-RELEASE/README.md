# FEAT-OPENCODEALT-RELEASE — opencodealt as an installable binary (#90)

**opencodealt** is this fork. Upstream docs (`https://opencode.ai/docs`) cover upstream OpenCode only.

## What ships

| Part | Where | What it does |
|---|---|---|
| Release workflow | `.github/workflows/opencodealt-release.yml` | Runs on code merge to `dev` and manual `workflow_dispatch`. Builds `opencodealt.exe` (Windows x64) on a Windows runner, checks `--version`, publishes release `opencodealt-v<version>` with `opencodealt-windows-x64.zip` and `opencodealt-windows-x64.zip.sha256`. Version is `<packages/cli version>-alt.<run number>` (for example `2.2.5-alt.93`). Not code-signed. |
| Update channel | `packages/core/src/installation/opencodealt.ts`, `packages/cli/src/installation/opencodealt.ts` | On channel `opencodealt` the install method is `aio`. It checks `Alterspective-Engine/opencode` releases (formerly `Alter-Igor/opencode`, #338), sending a GitHub token when one is available, never upstream `opencode-ai`. Auto-update only notifies. "Update now" and `opencodealt upgrade` run `aio opencode install`. |
| `/docs` | `packages/core/src/plugin/opencodealt-docs.ts` | `/docs` links the AI Office guide (`https://aio.alterspective.com.au/app/ai-os/opencodealt`). `/docs <question>` answers from the knowledge base (alterspective-rag tools when connected). Also adds one system line: `opencode.ai/docs` is upstream only. |
| Synapse OOB default & `/connect` | `packages/core/src/plugin/provider/synapse.ts`, `packages/core/src/plugin/synapse.ts`, `packages/core/src/plugin/synapse-models.ts`, `packages/app/src/providers/catalog/order.ts` | Built-in `synapse` provider (`Alterspective Synapse`) with `synapse/auto` set as the default model when no default is configured (unconnected `opencode` free models are restricted). Listed first under **Popular** in `/connect` and `opencodealt auth login` (Keystone SSO or API key), while keeping fallback providers selectable in `/connect` if Synapse is offline (#291). |
| Cold-start catalog retry | `packages/client/src/solid/data.ts`, `packages/app/src/providers/catalog/providers.ts`, `packages/tui/src/context/location.tsx` | Retries `provider.sync` and `model.sync` through `syncWhileBooting` and `location.sync` after the connection status becomes `connected` (`server.connected`, up to 10 attempts excluding `LocationNotFoundError`) for service-unavailable (`503`) errors during cold start (#289). |

## Contract with AI Office (tool-ai-office#499)

- Latest release: `GET https://api.github.com/repos/Alterspective-Engine/opencode/releases/latest`, with `Authorization: Bearer <token>` from `GITHUB_TOKEN`, `GH_TOKEN` or `gh auth token` (the repo is to become internal).
- Asset `opencodealt-windows-x64.zip` holds `opencodealt.exe` at the root. The `.sha256` file is `<hex>  opencodealt-windows-x64.zip`.
- `aio opencode install` must replace a running `opencodealt.exe` (rename it to `.old`, then move the new one in).
- **3-Tier Documentation Matrix (`DEC-002`)**:
  - **Tier 1 (Canonical Knowledge Base)**: `Reference/AI/Capabilities/KB-AI-044-Opencodealt-User-Guide.md` and `Reference/AI/Capabilities/KB-AI-036-OpenCode-Alterspective-Fork-And-CAS-Bridge.md` in `Alterspective-IO/Alterspective-Intelligence`.
  - **Tier 2 (AI Office End-User Portal & CLI Guide)**: `web/views/opencodealt.html` (`/app/ai-os/opencodealt`) and `docs/product/user-guide.md` in `Alterspective-Engine/tool-ai-office`.
  - **Tier 3 (Fork Developer Reference)**: `AGENTS.md` and `docs/implementation/current/FEAT-OPENCODEALT-RELEASE/README.md` in `Alterspective-Engine/opencode`.

## Not in the binary

This repo's `.opencode/` folder (CAS bridge tools, project MCP list, project plugins) loads only when opencodealt runs inside a clone of this repo.

## Channels (#97)

| Channel | What it is | Who gets it |
|---|---|---|
| **edge** | Every code merge to `dev` builds and publishes a GitHub **pre-release** (`opencodealt-release.yml`; docs-only changes are skipped). | People who chose `aio opencode install --edge` |
| **stable** | A published release marked **Latest** after human approval. Promotion uses the existing files and does not rebuild. | Everyone else (the default) |

### Promote or roll back stable

In Actions → `opencodealt-promote`, dispatch on `dev` with the exact release tag and its full commit SHA. `dry_run` defaults to on and uses read-only credentials. Review the workflow summary and clear `dry_run` in a fresh dispatch when the target is ready. A required reviewer approves the `opencodealt-stable` environment for that run.

- **Promote** selects a newer edge release whose commit includes the current stable commit. The release must be at least three days old. An open `release-hold` issue blocks promotion.
- **Rollback** selects an older release that previously reached stable and belongs to the same commit history. It requires the same approval. The soak and `release-hold` apply to forward promotions so an emergency rollback can still proceed.

Moving **Latest** back changes what new stable installs receive. Clients already on a higher version do not offer a downgrade. To deliver a recovery update to those clients, build and promote a new, higher version containing the revert or fix.

The repository owner must configure `opencodealt-stable` with required reviewers, restrict deployments to `dev`, and disallow admin bypass. Add a release credential scoped to this repository with **Contents: write** as the environment secret `OPENCODEALT_STABLE_RELEASE_TOKEN`. Keep that secret at environment scope. Protect `opencodealt-v*` tags from updates and deletion. The workflow's default token is read-only. A missing credential, missing reviewer rule, or missing human approval record all block the write. Dispatch a fresh run after a failure so each write has its own approval record.

Run `bash .github/scripts/opencodealt-promote.test.sh` to exercise the release checks with a fake GitHub CLI and no network requests.

**Inside opencodealt:** the build reads its channel from `<install root>\channel` (AI Office writes it) or `OPENCODEALT_RELEASE_CHANNEL`. Edge checks all releases; stable checks Latest. It only ever offers a strictly newer version, so an edge build is never asked to step back to stable. `opencodealt upgrade` follows the same rule.

## How to release by hand

Code merges publish edge releases automatically. To build a specific commit for edge, run `opencodealt-release` on `dev` with `ref`. The workflow resolves the source ref once and uses that commit for both builds and the release tag. Source and build jobs have read-only repository access. Only the `dev` workflow in `Alterspective-Engine/opencode` can publish Edge, in a separate job that uploads the packaged files without running build code.

## Evidence (2026-10-04, local, before the PR)

- Local build: `OPENCODE_CHANNEL=opencodealt OPENCODE_VERSION=1.18.31-alt.0 bun run --cwd packages/opencode script/build.ts --single --skip-install` → smoke test `1.18.31-alt.0`.
- `opencodealt.exe upgrade` with no release published: "Using method: aio", then "Could not find the latest release", exit without a crash.
- `opencodealt.exe debug config` lists the `docs` command.
- `opencodealt.exe run --command docs "what does /goal do?"` (Synapse `auto`): reply starts with the guide link, used `rag_search` + `rag_get_articles`, cited OPS-004-03.
- The release workflow itself has not run yet; it can only be started once it is on `dev`.
