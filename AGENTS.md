# Agent Skills Mesh

> AI 协作事实来源（Single Source of Truth for AI assistants）。本文件描述项目目的、技术栈、命令、质量门、架构与约束；代码导航见 [`CODEMAP.md`](./CODEMAP.md)，分层编码规范见 [`.trellis/spec/`](./.trellis/spec/)。

## 项目简介

Agent Skills Mesh（命令名 `asm`）是一个**三层技能管理器**：用单一可信源（SSOT）集中存储每一份 AI agent 技能，再通过 symlink（Windows 上为 directory junction）分发到启用的 agent。一份技能只维护一次，所有 agent 共享，告别多副本漂移。

三层领域模型：

- **source（来源）**：技能从哪来 —— git 仓库 / 本地 folder / 单个 skill（自动推断）
- **skill（SSOT）**：技能存在哪 —— `~/.agent-skills-mesh/skills/<name>`，只存一份
- **agent（分发）**：分发给谁 —— symlink 到各 agent 的 skills 目录

MCP 复用 source 来源管理（Git、本地目录、独立 MCP 配置文件）。MCP SSOT 存放于 `~/.agent-skills-mesh/mcp.json`（可配置 `paths.mcp`）。通用 Agents 通过 `sync` 分发到 `~/.agents/mcp.json`；PI-Desktop / MiniCode 通过 `agents-servers` MCP 专属目标分发到 `~/.agents/servers/<id>.json`，每个 MCP 独立文件。其它 Agent 按各自配置格式分发，支持通用配置的 Agent 可选 `native` 策略。`~/.agent-skills-mesh/mcp-state.json` 仅记录来源绑定和分发条目摘要，用于安全更新、移除及冲突检测。

## 技术栈

- **语言**：TypeScript 5.8（strict），ESM（`type: module`），target ES2022
- **运行时**：开发用 Bun 1.3+；发布为 Bun.build 编译的跨平台 standalone 可执行
- **CLI**：commander v15
- **TUI**：SolidJS + `@opentui/solid` + `@opentui/core` + `@opentui/keymap`（locked `^0.4.3`）
- **技能元数据**：gray-matter 解析 SKILL.md frontmatter
- **持久化**：本地 TOML/JSON（ASM_HOME = `~/.agent-skills-mesh`），**无 HTTP 服务器、无数据库**
- **构建/发布**：Bun.build（standalone）+ esbuild；npm `optionalDependencies` 分发平台子包（darwin/linux/win32 × x64/arm64）
- **测试**：vitest（node 环境）

## 常用命令

```bash
bun install                  # 安装依赖（需 Bun 1.3+）
bun run dev                  # 开发：bun run src/cli/index.ts（等同 asm CLI 入口）
bun run typecheck            # tsc --noEmit
bun run test                 # vitest run
bun run build                # 构建 standalone 可执行（scripts/build-standalone.ts）
bun run release              # 发布流程（scripts/release.ts）
```

ASM_HOME 与用户配置：`~/.agent-skills-mesh/`（`config.toml` / `index.json` / `state.json`）。

## 质量门（Quality Gates）

提交前确保：

1. `bun run typecheck` 通过（strict 模式，零 error）
2. `bun run test` 全绿（vitest）
3. 改 TUI 额外检查：颜色无关性、弹窗确认模型、core 零变更约束（见 `.trellis/spec/frontend/quality-guidelines.md`）
4. 改存储/symlink 遵守 `.trellis/spec/backend/quality-guidelines.md` 的安全契约
5. 改对应层前先读 `.trellis/spec/{backend,frontend}/index.md` 的 Pre-Development Checklist

## 架构

源码分层（`src/`）：

| 层 | 路径 | 职责 |
|---|---|---|
| **CLI** | `src/cli/` | commander 命令装配 + 文本表格输出（`columns.ts` / `skill-format.ts`） |
| **Core** | `src/core/` | 领域核心，与运行时/TUI 解耦 |
| └ models | `src/core/models/` | 类型模型：config / skill / state / install-plan / installation |
| └ scanners | `src/core/scanners/` | skill-scanner 发现 + plugin-manifest 解析 |
| └ services | `src/core/services/` | 业务服务：source / skill / agent / ssot / refresh / install / doctor / discover / update-check |
| └ storage | `src/core/storage/` | ConfigStore / IndexStore / StateStore（TOML/JSON 读写） |
| └ errors | `src/core/errors.ts` | 领域错误类型（bizError） |
| **TUI** | `src/tui/` | OpenTUI/solid 终端 UI（App / views / components / dialogs / state / context / theme） |
| **i18n** | `src/i18n/` | 中英双语（zh-CN / en），默认跟随系统 locale |
| **utils** | `src/utils/` | 跨层工具：fs / git / hash / path / safe-path |

**关键数据流**（backend spec 的 Core Local Pattern）：

1. CLI 经 stores 读 config / index / state
2. services 接收 typed 输入，返回 typed 输出或 install/uninstall plan
3. CLI 格式化人类可读输出（columns.ts 对齐）
4. apply 函数在冲突检查通过后执行显式文件系统变更（建/删 symlink）

**TUI 懒加载**：`src/cli/index.ts` 的 `tui` 命令内 `await import("../tui/index.js")`，并做 TTY 检测，非 TTY 降级为文本输出。TUI 复用同一套 core services，是 typed 输出之上的薄交互层。

**发布 launcher**：`bin/asm.js` 解析平台子包并 spawn standalone 可执行（cwd 设为 `os.tmpdir()` 以避开用户 bunfig 冲突）。

## 约束（Constraints）

- **SSOT 原则**：技能在 SSOT 只存一份；agent 通过 symlink 引用，永不复制。MCP 使用共享配置定义，私有配置是按 Agent 格式生成的分发结果，避免覆盖非 ASM 管理的条目。
- **Core 与运行时解耦**：`src/core/**` 不依赖 TUI；TUI 是 typed service 输出之上的薄交互层
- **无 HTTP/DB 抽象**：所有数据来自本地 ConfigStore / IndexStore / StateStore，不得虚构 HTTP/cache 层
- **跨平台 symlink**：macOS/Linux symlink，Windows directory junction
- **APFS 命名约束**：TUI 文件命名注意（见 `.trellis/spec/frontend/directory-structure.md`）
- **bunfig preload 必需**：`@opentui/solid/preload` 缺失则 Solid signal 驱动的 JSX 不响应式更新
- **i18n 优先级**：`--lang` flag > `ASM_LANG` > config.language > 系统 locale > `en`
- 项目通用规则：不使用 git worktree；未经明确要求不执行 `git commit` / `git push`

## 文档地图（Documentation Map）

| 文档 | 角色 |
|---|---|
| **`AGENTS.md`**（本文件） | 项目事实来源：目的、栈、命令、质量门、架构、约束 |
| **[`CODEMAP.md`](./CODEMAP.md)** | 树形导航地图：目录/模块/入口，用于快速定位代码 |
| **[`CLAUDE.md`](./CLAUDE.md)** | Claude Code 适配器：仅指示先读根 `AGENTS.md` |
| **`.trellis/spec/backend/`** | backend（cli/core/utils）编码规范，改这些层前先读其 `index.md` |
| **`.trellis/spec/frontend/`** | frontend（tui）编码规范，改 TUI 前先读其 `index.md` |
| **`.trellis/spec/guides/`** | 跨包思维指南（code-reuse / cross-layer） |
| **`README.md`** / `README.en.md` | 面向最终用户的使用文档（中/英），非 AI 协作事实来源 |

**本地 `AGENTS.md` 继承**：本项目 `src/` 下为技术分层，**不设本地 `AGENTS.md`**；分层职责与编码规范由 `.trellis/spec/{backend,frontend}` 承载。改动某层前先读对应 spec 的 `index.md`。

---


