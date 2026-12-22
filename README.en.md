<div align="center">
  <h1>Agent Skills Mesh</h1>
  <p><strong>A three-layer skill manager</strong> · single source of truth + symlink distribution</p>
  <p>Unified skill management for all your AI agents (Claude / Codex / Cursor / Pi …)</p>
  <p>
    <img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square">
    <img alt="runtime" src="https://img.shields.io/badge/runtime-Bun-f9f1e1?style=flat-square&logo=bun">
    <img alt="typescript" src="https://img.shields.io/badge/TypeScript-5.8-3178c6?style=flat-square&logo=typescript&logoColor=white">
    <img alt="tui" src="https://img.shields.io/badge/TUI-OpenTUI-fuchsia?style=flat-square">
  </p>
  <p>English · <a href="README.md">简体中文</a></p>
</div>

---

Agent Skills Mesh (`asm`) splits skill management into three layers — **where skills come from, where they live, and which agents receive them**. A **single source of truth (SSOT)** stores each skill once; **symlinks** (directory junctions on Windows) distribute it to the agents you enable. Maintain a skill once, share it everywhere — no more duplicate drift.

<p align="center">
  <img src="docs/image/preview.gif" alt="Agent Skills Mesh TUI preview" width="820">
</p>

> TUI preview (loop): Skill×Agent matrix → skill details → Source management → Doctor health checks

### Features

- **Three-layer model** — `source` (origin) / `skill` (SSOT library) / `agent` (distribution), with clear separation of concerns
- **Single source of truth (SSOT)** — each skill stored once; change it once and every enabled agent stays in sync
- **Symlink / junction distribution** — enable/disable just creates/removes a link (symlink on macOS/Linux, directory junction on Windows): zero-copy, instant
- **Multiple source types** — git repo / local folder / single skill, auto-inferred
- **skills.sh discovery** — search GitHub skills directly from the TUI Source page via `/` (top-50 relevance, `owner/repo` only); after confirmation the source is registered/reused and the skill is added to SSOT without auto-enabling any agent; if the endpoint is unavailable you can still press `a` to add a source manually
- **Full lifecycle** — search, add, update, remove, rebind orphans, batch operations
- **Interactive TUI** — built on [@opentui/solid](https://opentui.com): skill×agent matrix + web-style modal dialogs + fuzzy search
- **Health checks (doctor)** — external / broken-link / orphan / source-missing / conflict, with one-key locate & repair
- **Cross-agent unification** — one skill, enabled into any number of agents on demand
- **Smart + custom agent enablement** — `init` auto-enables agents by install detection; custom agents (any `skills_dir`) with centralized enable/disable/add/remove (built-ins cannot be removed)
- **Bilingual (zh/en)** — defaults to system locale (reads `AppleLanguages` on macOS, handling `$LANG` mismatch); full CLI/TUI coverage; switch via `--lang` / `ASM_LANG` / config / TUI `Shift+L`

### Installation

> [!NOTE]
> `agent-skills-mesh@0.1.2` has been published to npm. The main package installs the matching standalone platform package via `optionalDependencies` (darwin-arm64 / darwin-x64 / linux-x64 / win32-x64).

**npm global install (recommended)**

```bash
npm i -g agent-skills-mesh
asm --help
```

**From source for development**

```bash
git clone https://github.com/xhl592576605/agent-skills-mesh.git
cd agent-skills-mesh
bun install            # requires Bun 1.3+
bun run src/cli/index.ts --help
```

### Quick Start

```bash
asm init                                  # initialize ~/.agent-skills-mesh
asm source add <git-repo-or-folder>       # add a skill source (repo/folder/skill auto-inferred)
asm refresh                               # scan sources, build the index
asm skill search <keyword>                # search indexable skills
asm skill add <name>                      # copy a skill from source into the SSOT
asm skill enable <name> --agent claude    # enable: SSOT → agent symlink
asm tui                                   # open the interactive TUI
```

### Usage

#### CLI (three layers)

| Layer | Command | Description |
|---|---|---|
| Top | `init` | Initialize home (config / index / state) |
| | `refresh` | Scan sources, rebuild the index |
| | `doctor` | Health checks + repair hints |
| | `tui` | Interactive TUI |
| **source** | `add <target>` | Add a source (repo/folder/skill/MCP file auto-inferred; `--branch`/`--type` optional) |
| | `update [id]` | Pull/rescan sources, report updatable skills (does not overwrite SSOT) |
| | `remove <id>` | Remove a source (keeps orphans by default; `--purge` cascades) |
| | `list` | List sources |
| | `enable` / `disable <id>` | Enable / disable a source |
| **skill** | `search [query]` | Fuzzy search (name / displayName / description / tags) |
| | `add <name>` | Copy from source into the SSOT (`--source <id>` when multiple sources provide it) |
| | `list` / `info <name>` | List / show details |
| | `update [name]` | Update to the source's latest version (`--all` for all) |
| | `remove <name>` | Remove from SSOT + detach all agent symlinks |
| | `rebind <name> --source <id>` | Re-associate an orphan/existing skill with a source |
| | `enable` / `disable <name> --agent <id>` | Enable / disable: create / remove an agent symlink |

#### MCP management

MCP and Skills share a source list. Git repositories and local directories can provide skills alongside `mcp.json` / `.mcp.json`. You can also register an existing Agent JSON, TOML or YAML configuration file directly.

```bash
asm source add ~/team-tools/mcp.json --id team
asm mcp list                               # shared servers, source candidates and updates
asm mcp add playwright --source team       # add to ~/.agent-skills-mesh/mcp.json
asm mcp sync --dry-run                     # preview distribution
asm mcp sync                               # sync to enabled agents
asm mcp update playwright                  # update from the bound source
asm mcp remove playwright                  # remove from shared config, then sync to detach
asm mcp doctor                             # check conflicts and pending sync
```

The MCP collection defaults to `~/.agent-skills-mesh/mcp.json`. Override `mcp` in the `[paths]` section of `config.toml` to use another file. Sync distributes the selected definitions to the common Agents configuration at `~/.agents/mcp.json`. Basic stdio and HTTP configuration conversion is supported for Claude Code, Codex, Pi, Gemini CLI, OpenCode, OpenClaw, and Hermes. Unsupported fields or transports are reported. OAuth login is handled by each agent.

`asm mcp agent` lists agent paths and distribution strategies. The common Agents target uses `sync` to distribute the MCP collection to `~/.agents/mcp.json`. Other built-in agents use `sync` by default. After confirming an agent reads that common configuration natively, run `asm mcp agent pi --strategy native` and `asm mcp sync`. Sync distributes the common configuration first, then detaches previously managed private entries. Use `--path` to override the private configuration path. Run `sync` after shared configuration changes to apply them to agents using the sync strategy.

PI-Desktop and MiniCode use the individual-file target `agents-servers`. Each MCP is distributed to `~/.agents/servers/<id>.json` with `id`, `label`, `transport`, and connection fields. Run `asm mcp sync --agent agents-servers` to sync it separately, or `asm mcp agent agents-servers --path <directory>` to change the destination. A `servers/` directory containing individual server JSON files can also be used as a source. Activation preferences remain managed by each client.

External entries and manual changes are preserved. To explicitly take over an entry, run `asm mcp sync --agent pi --takeover playwright`. TOML and JSON5 files may be reformatted when written. Environment variable references are recommended for credentials.

#### TUI

```bash
asm tui
```

Four tabs (`1`/`2`/`3`/`4` to switch):

| Tab | Content | Key actions |
|---|---|---|
| **Skill×Agent** | skill×agent matrix, cells `[on]`/`[off]`/`[!]` | `space` toggle · `a`/`d` batch row · `enter` review · `i` details |
| **Source** | source list | `/` search skills.sh · `a` add · `u` update · `d` remove · `e`/`x` enable/disable |
| **Doctor** | health issues + adoptable candidates | `f` fix selected · `F` fix all |
| **MCP** | shared configuration, source candidates, and agent sync status | `a` add · `u` update · `d` remove · `s` select sync target · `enter` status · `t` take over |

| Key | Action |
|---|---|
| `1` / `2` / `3` / `4` / `Tab` | Switch / cycle tab |
| `↑` `↓` `←` `→` / `h j k l` | Move cursor |
| `space` | Toggle cell (install / uninstall) |
| `enter` | Review pending (apply after dialog confirms) |
| `a` | Install whole row (all agents) |
| `A` (Shift+a) | Open agent manager dialog |
| `d` | Delete current skill (SSOT + symlinks) |
| `i` | Skill details |
| `/` | Fuzzy search |
| `L` (Shift+l) | Toggle zh / en |
| `ctrl + r` | Global refresh (rescan) |
| `?` | Help |
| `ESC` / `ctrl + c` | Close dialog / quit |

> Inside the agent manager dialog: `space` enable/disable agent · `a` add custom agent · `d` remove agent (built-ins cannot be removed)

> [!TIP]
> Every write operation (add / remove / enable / repair) pops up a **web-style modal confirmation** (semi-transparent overlay); cancel with `ESC`, clicking the overlay, or `ctrl+c`.

### How It Works

```
┌─────────── source (origin) ─────────┐
│ git repo / folder / skill            │
└───────────────┬──────────────────────┘
                │ refresh scans
                ▼
┌─────────── skill (SSOT) ────────────┐
│ ~/.agent-skills-mesh/skills/<name>   │   ← single source of truth, stored once
└───────────────┬──────────────────────┘
                │ enable (creates a symlink)
                ▼
┌─────────── agent (distribution) ────┐
│ claude / codex / pi …                │   ← symlink points to the SSOT
│ ~/.agent/skills/<name>               │
└──────────────────────────────────────┘
```

- **source** = where skills come from (remote repos, local dirs)
- **skill** = where they live (SSOT, centrally managed)
- **agent** = who receives them (symlinked into each agent's skills dir)

Each skill lives once in the SSOT; agents reference it via symlink and always see the latest version. Update the SSOT and every enabled agent picks it up.

### Configuration

`~/.agent-skills-mesh/config.toml`:

```toml
[agents.claude]
name = "Claude"
skills_dir = "~/.agent/skills"      # symlink target
enabled = true

[agents.codex]
name = "Codex"
skills_dir = "~/.codex/skills"
enabled = true

# configure as many agents as you need …
```

#### Language

The UI supports Chinese (zh-CN) and English (en), defaulting to system locale (Chinese system → zh-CN, others → en).

- **CLI**: `asm --lang zh skill list` (or `--lang en` / `--lang auto`); or set `ASM_LANG=zh`
- **TUI**: press `L` (Shift+l) at runtime to toggle zh/en instantly; preference is persisted to config
- **config**: `settings.language = "zh-CN" | "en" | "auto"` (default `auto`; manual setting takes precedence)

Priority: `--lang` flag > `ASM_LANG` > `config.language` > system locale > `en`

### License

MIT
