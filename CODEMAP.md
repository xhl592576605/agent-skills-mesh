# CODEMAP.md

> Agent Skills Mesh 代码导航地图。按目录/模块组织，仅在真正的入口点标注文件。项目事实（目的/栈/命令/约束）见 [`AGENTS.md`](./AGENTS.md)。

## 入口（Entry Points）

- `bin/asm.js` — npm 全局安装后的 launcher：解析平台子包并 spawn standalone 可执行（cwd = `os.tmpdir()`）
- `src/cli/index.ts` — CLI 命令装配（commander），`asm` 所有子命令入口；`bun run dev` 直跑此文件
- `src/tui/index.tsx` — TUI 启动（由 CLI `tui` 子命令懒加载 + TTY 检测）
- `src/tui/App.tsx` — TUI 根组件（Skill×Agent / Source / Doctor / MCP）

## src/

### cli/ — 文本命令行
- `index.ts` — 命令装配（source / skill / mcp / agent + 顶层 init / refresh / doctor / tui）
- `columns.ts` — 固定列宽 + CJK 双宽对齐的表格渲染
- `skill-format.ts` — 技能行格式化

### core/ — 领域核心（运行时无关）
- `errors.ts` — 领域错误类型（`bizError`）

#### models/ — 类型模型
`skill.ts` · `mcp.ts` · `config.ts` · `state.ts` · `install-plan.ts` · `installation.ts` · `index.ts`

#### scanners/ — 技能发现
- `skill-scanner.ts` — 扫描来源目录（优先级目录、depth-2 嵌套、SKIP_DIRS、不向下递归）
- `plugin-manifest.ts` — plugin 清单解析
- `mcp-scanner.ts` — 扫描来源配置文件，发现 MCP 候选

#### services/ — 业务服务
- `source-service.ts` — 添加 / 更新 / 移除 / 启停来源
- `skill-service.ts` — 搜索 / 添加 / 更新 / 移除 / rebind 技能
- `agent-service.ts` — agent 列表 / 添加 / 移除 / 启停
- `ssot-service.ts` — SSOT 管理
- `refresh-service.ts` — 扫描来源重建索引
- `install-service.ts` — install/uninstall plan 构建与 apply（symlink 建/删）
- `doctor-service.ts` — 健康检查（external / broken-link / orphan / source-missing / conflict）
- `discover-service.ts` — 来源可 adopt 候选发现
- `update-check-service.ts` — 来源 vs SSOT 更新检测
- `mcp-service.ts` — MCP 来源绑定、共享配置收录、同步、冲突检查、接管
- `mcp-adapter.ts` — Agent 原生 MCP 配置字段转换与路径选择

#### storage/ — 持久化（TOML/JSON）
- `config-store.ts` — `~/.agent-skills-mesh/config.toml`
- `index-store.ts` — `~/.agent-skills-mesh/index.json`（技能索引）
- `state-store.ts` — `~/.agent-skills-mesh/state.json`（运行状态）
- `mcp-config-store.ts` — MCP SSOT（`~/.agent-skills-mesh/mcp.json`）、Agent 聚合配置及 `servers/<id>.json` 独立文件的解析和安全写入
- `mcp-state-store.ts` — MCP 来源绑定和 Agent 条目所有权摘要（`mcp-state.json`）

### tui/ — OpenTUI/solid 终端 UI
- `index.tsx` · `App.tsx` — 启动与根组件

#### views/ — 四个视图
- `SkillAgentView.tsx` — skill×agent 矩阵
- `SourceView.tsx` — 来源管理
- `DoctorView.tsx` — 健康检查
- `McpView.tsx` — 共享 MCP、来源候选和 Agent 同步状态

#### components/ — 复用组件
`Matrix.tsx` · `DataTable.tsx` · `Panel.tsx` · `Inspector.tsx` · `SearchBar.tsx` · `TabBar.tsx` · `StatusBar.tsx` · `AppHeader.tsx`

#### dialogs/ — web 风格浮层弹窗
- `Dialog.tsx`（基座）· `ConfirmDialog.tsx` · `PromptDialog.tsx` · `SelectDialog.tsx` · `MultiSelectDialog.tsx`
- `AddSourceDialog.tsx` · `AddAgentDialog.tsx` · `AgentManagerDialog.tsx` · `SkillDetailDialog.tsx` · `SkillMdDialog.tsx`

#### state/ — 状态与键路由
`matrix.ts` · `multi-select-actions.ts` · `projection.ts` · `search.ts` · `app-keys.ts` · `skill-agent-keys.ts` · `source-keys.ts` · `tab-hints.ts` · `update-indicator.ts`

#### context/ — Solid Context providers
`data.tsx` · `dialog.tsx` · `i18n.tsx` · `theme.tsx` · `view-key.tsx`

#### theme/ — 主题
`index.ts`

### i18n/ — 中英双语
- `index.ts` — `resolveLanguage` / `t` / `detectSystemLocale`
- `zh-CN.ts` · `en.ts` · `types.ts`

### utils/ — 跨层工具
- `fs.ts` · `git.ts` · `hash.ts` · `path.ts`（`getAsmHome`）· `safe-path.ts`

## scripts/ — 构建 / 发布
- `build-standalone.ts` — Bun.build 跨平台 standalone 可执行（4 平台子包）
- `release.ts` — npm 发布流程

## tests/ — vitest
- 根级：各 service / scanner / storage / cli 测试（`*-service.test.ts` / `skill-scanner.test.ts` / `storage.test.ts` / `cli-search.test.ts` / `columns.test.ts` 等）
- `tests/tui/` — TUI 单测 + render smoke（`render-smoke.test.tsx` / `matrix.test.ts` / `key-routing.test.ts` / `source-keys.test.ts` 等）

## .trellis/spec/ — 编码规范（改对应层前先读）
- `backend/index.md` — cli/core/utils 规范入口（含 Pre-Development Checklist）
- `frontend/index.md` — tui 规范入口
- `guides/index.md` — 跨包思维指南（code-reuse / cross-layer）

## 配置文件
- `package.json` — scripts（typecheck / build / release / test / dev）+ 平台子包 optionalDependencies
- `tsconfig.json` — strict ESM，`jsx: preserve` + `jsxImportSource: @opentui/solid`
- `vitest.config.ts` — include `tests/**/*.test.{ts,tsx}`
- `bunfig.toml` — `preload = ["@opentui/solid/preload"]`（必需，否则 Solid JSX 不响应式）
- `pnpm-workspace.yaml` — 跨平台 native 架构支持（供 Bun.build 交叉编译）
