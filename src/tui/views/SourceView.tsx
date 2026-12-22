import { useTerminalDimensions } from "@opentui/solid"
import { Show, createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { TextAttributes } from "@opentui/core"
import { useTheme } from "../context/theme.js"
import { useI18n, type TranslateFn } from "../context/i18n.js"
import { useData } from "../context/data.js"
import { useDialog } from "../context/dialog.js"
import { useViewKey } from "../context/view-key.js"
import { ConfigStore } from "../../core/storage/config-store.js"
import { IndexStore } from "../../core/storage/index-store.js"
import { StateStore } from "../../core/storage/state-store.js"
import {
  addSource,
  listSources,
  removeSource,
  setSourceEnabled,
  sourceUpdate,
  type SourceUpdateReport
} from "../../core/services/source-service.js"
import { refreshIndex } from "../../core/services/refresh-service.js"
import { checkSkillUpdates, checkSources, countUpdatableSources, isSkillUpdatable, isSourceUpdatable } from "../../core/services/update-check-service.js"
import type { SourceConfig } from "../../core/models/config.js"
import { ConfirmDialog } from "../dialogs/ConfirmDialog.js"
import { SelectDialog } from "../dialogs/SelectDialog.js"
import { AddSourceDialog } from "../dialogs/AddSourceDialog.js"
import { MultiSelectDialog } from "../dialogs/MultiSelectDialog.js"
import { SkillMdDialog } from "../dialogs/SkillMdDialog.js"
import { SkillsShSearchDialog, type SkillsShInstallOutcome } from "../dialogs/SkillsShSearchDialog.js"
import type { SkillsShSkillRef } from "../../core/services/skills-sh-service.js"
import { skillAdd, skillUpdate } from "../../core/services/skill-service.js"
import { scanMcpSources } from "../../core/scanners/mcp-scanner.js"
import {
  applySkillsShInstallPlan,
  buildSkillsShInstallPlan
} from "../../core/services/skills-sh-install-service.js"
import { errorMessage, type TKey } from "../../i18n/index.js"
import path from "node:path"
import {
  createSourceKeyHandler,
  type SourceKeyDeps
} from "../state/source-keys.js"
import { Panel } from "../components/Panel.js"
import { DataTable, type Column } from "../components/DataTable.js"
import {
  formatUpdateIndicatorHeader,
  formatUpdateIndicatorName
} from "../state/update-indicator.js"

// re-export 供测试使用，保持「view 导出 key handler 契约」（design §6）。
export { createSourceKeyHandler, type SourceKeyDeps } from "../state/source-keys.js"

/**
 * Source 视图（design §9 `source *` 映射）。
 *
 * source 列表（id/type/enabled/path/meta）+ 写操作链：
 * `a` add（AddSourceDialog）· `u` update（ConfirmDialog + sourceUpdate）·
 * `d` remove（SelectDialog purge 选项 + ConfirmDialog + removeSource）·
 * `e`/`x` enable/disable（setSourceEnabled）· `enter` detail（SelectDialog 选 source 的 skill →
 * SkillDetailDialog）。
 *
 * **键盘路由**（design §6）：经 `useViewKey().setHandler` 注册 `createSourceKeyHandler`，
 * 本视图不自注册 useKeyboard。写操作经弹窗确认 + core service + reload/refresh 回写。
 */
export function SourceView() {
  const theme = useTheme()
  const i18n = useI18n()
  const data = useData()
  const dialog = useDialog()
  const viewKey = useViewKey()
  const dim = useTerminalDimensions()
  const [cursor, setCursor] = createSignal(0)
  const [message, setMessage] = createSignal("")
  const [updating, setUpdating] = createSignal(false)
  const [updatingSkill, setUpdatingSkill] = createSignal(false)
  /** skills.sh 远程安装进行中的技能名（null=空闲）。独占操作，busy guard 防重复触发。 */
  const [installingRemote, setInstallingRemote] = createSignal<string | null>(null)

  const sources = (): SourceConfig[] => {
    const cfg = data.snapshot.config
    return cfg ? listSources(cfg) : []
  }
  const selected = (): SourceConfig | undefined => {
    const rows = sources()
    const i = cursor()
    return i >= 0 && i < rows.length ? rows[i] : undefined
  }

  // 行数变化（数据刷新、reload）时 clamp cursor。
  createEffect(() => {
    const max = Math.max(0, sources().length - 1)
    if (cursor() > max) setCursor(max)
  })

  const handleKey = createSourceKeyHandler({
    cursor,
    rowCount: () => sources().length,
    setCursor,
    onAdd: doAdd,
    onUpdate: doUpdate,
    onRemove: doRemove,
    onEnable: () => doToggle(true),
    onDisable: () => doToggle(false),
    onDetail: doDetail,
    onDiscover: doDiscover
  })
  onMount(() => viewKey.setHandler(handleKey))
  onCleanup(() => viewKey.setHandler(null))

  /** 写操作后重读 config + 重建 index（source 改 config，需 reload 让新 source 进 snapshot）。 */
  async function sync(): Promise<void> {
    await data.reload()
    await data.refresh()
  }

  /**
   * skills.sh 远程发现 → 单选安装（prd R3/R4/R5）。
   *
   * 流程：`/` → 搜索弹窗（内置确认视图：选中→确认→安装，backspace 返回列表保留结果）
   * → 弹窗 `enter` 触发 `onInstall` 回调（此处 fresh buildPlan → 冲突返回消息 → 否则
   * `applySkillsShInstallPlan` → full `data.reload()`）→ 成功关弹窗 / 冲突·失败回列表。
   * 取消确认不再丢失搜索（design §6.3 “先关搜索再开 ConfirmDialog” 的取舍已被内置
   * 确认视图取代）。TUI 不自行操作 config/clone/SSOT。
   */
  async function doDiscover(): Promise<void> {
    if (installingRemote() !== null) return // busy guard
    if (!data.snapshot.config || !data.snapshot.state) {
      setMessage(i18n.t("common.loading"))
      return
    }
    await SkillsShSearchDialog.show(dialog, onInstall)
  }

  /** 搜索弹窗确认后回调：fresh buildPlan → apply → reload，返回 outcome 给弹窗决定关/回列表。 */
  async function onInstall(ref: SkillsShSkillRef): Promise<SkillsShInstallOutcome> {
    const config = data.snapshot.config
    const state = data.snapshot.state
    if (!config || !state) return { outcome: "failed", message: i18n.t("common.loading") }
    setInstallingRemote(ref.name)
    try {
      const plan = buildSkillsShInstallPlan(config, state, ref)
      if (plan.hasConflict) {
        return { outcome: "conflict", message: i18n.t(`err.${plan.conflictCode}` as TKey, plan.conflictParams ?? {}) }
      }
      const configStore = new ConfigStore()
      const stateStore = new StateStore(configStore.home)
      const indexStore = new IndexStore(configStore.home)
      const result = await applySkillsShInstallPlan({ configStore, stateStore, indexStore }, plan)
      // 注册 source 改 config → 必须 full reload（不只 refresh index）。
      await data.reload()
      const actionLabel =
        plan.source.action === "create"
          ? i18n.t("skillsSh.actionCreateLabel")
          : i18n.t("skillsSh.actionReuseLabel")
      setMessage(
        result.indexUpdated
          ? i18n.t("skillsSh.installOk", { name: ref.skillId, action: actionLabel })
          : i18n.t("skillsSh.installIndexWarning", { name: ref.skillId }),
      )
      return { outcome: "installed", message: "" }
    } catch (err) {
      return { outcome: "failed", message: i18n.t("skillsSh.installFailed", { message: errorMessage(err, i18n.locale()) }) }
    } finally {
      setInstallingRemote(null)
    }
  }

  async function doAdd(): Promise<void> {
    const input = await AddSourceDialog.show(dialog, i18n.locale())
    if (!input) return
    try {
      const configStore = new ConfigStore()
      const stateStore = new StateStore(configStore.home)
      const result = await addSource(configStore, stateStore, input.target, {
        branch: input.branch,
        type: input.type
      })
      await sync()
      setMessage(
        i18n.t("sourceView.addOk", { id: result.source.id, type: result.source.type }) +
          (result.reboundOrphans.length ? i18n.t("sourceView.reboundSuffix", { list: result.reboundOrphans.join(", ") }) : "")
      )
    } catch (err) {
      setMessage(i18n.t("sourceView.addFail", { message: errorMessage(err, i18n.locale()) }))
    }
  }

  async function doUpdate(): Promise<void> {
    const src = selected()
    if (!src) {
      setMessage(i18n.t("sourceView.noSource"))
      return
    }
    const ok = await ConfirmDialog.show(
      dialog,
      i18n.t("sourceView.updateTitle"),
      i18n.t("sourceView.updateMsg", { id: src.id, type: src.type, target: src.url ?? src.path }),
      { confirmLabel: i18n.t("btn.update"), cancelLabel: i18n.t("btn.cancel") }
    )
    if (!ok) return
    setUpdating(true)
    try {
      const configStore = new ConfigStore()
      const stateStore = new StateStore(configStore.home)
      const reports = await sourceUpdate(configStore, stateStore, src.id)
      // pull 后联动检测：维度1 重检该 source（hasUpdate 清除）+ 维度2 检测该 source 下 skill（仅检查）。
      await checkSources(configStore, stateStore, src.id)
      await checkSkillUpdates(configStore, stateStore, src.id)
      // sourceUpdate 内部不重建 index；显式 refreshIndex 写回（与 CLI 一致）。
      const config = await configStore.read()
      const state = await stateStore.read()
      const indexStore = new IndexStore(configStore.home)
      await indexStore.write(await refreshIndex(config, state))
      await data.reload()
      setMessage(formatUpdateReport(reports, i18n.t))
    } catch (err) {
      setMessage(i18n.t("sourceView.updateFail", { message: errorMessage(err, i18n.locale()) }))
    } finally {
      setUpdating(false)
    }
  }

  async function doRemove(): Promise<void> {
    const src = selected()
    if (!src) {
      setMessage(i18n.t("sourceView.noSource"))
      return
    }
    // purge 选项（SelectDialog）：keep=保留 SSOT（orphan）/ purge=级联删除。
    const purgeChoice = await SelectDialog.show<"keep" | "purge">(dialog, i18n.t("sourceView.removeTitleKeep", { id: src.id }), [
      { label: i18n.t("sourceView.keepSsot"), value: "keep", description: i18n.t("sourceView.keepDesc") },
      { label: i18n.t("sourceView.purgeOpt"), value: "purge", description: i18n.t("sourceView.purgeDesc") }
    ])
    if (purgeChoice === undefined) return
    const purge = purgeChoice === "purge"
    const ok = await ConfirmDialog.show(
      dialog,
      purge ? i18n.t("sourceView.confirmPurge") : i18n.t("sourceView.confirmRemove"),
      `${src.id}\n${purge ? i18n.t("sourceView.cascadeDelete") : i18n.t("sourceView.becomeOrphan")}`,
      { confirmLabel: purge ? i18n.t("btn.purge") : i18n.t("btn.remove"), cancelLabel: i18n.t("btn.cancel") }
    )
    if (!ok) return
    try {
      const configStore = new ConfigStore()
      const stateStore = new StateStore(configStore.home)
      const result = await removeSource(configStore, stateStore, src.id, { purge })
      await sync()
      setMessage(
        (purge
          ? i18n.t("sourceView.removedPurged", { id: src.id, list: result.purged.join(", ") || i18n.t("common.none") })
          : i18n.t("sourceView.removedOrphaned", { id: src.id, list: result.orphaned.join(", ") || i18n.t("common.none") })) +
          (result.mcpPurged.length ? ` · MCP: ${result.mcpPurged.join(", ")}` : "") +
          (result.mcpConflicts.length ? ` · ${i18n.t("mcp.syncDone", { count: result.mcpConflicts.length })}` : "")
      )
    } catch (err) {
      setMessage(i18n.t("sourceView.removeFail", { message: errorMessage(err, i18n.locale()) }))
    }
  }

  async function doToggle(enabled: boolean): Promise<void> {
    const src = selected()
    if (!src) {
      setMessage(i18n.t("sourceView.noSource"))
      return
    }
    try {
      const configStore = new ConfigStore()
      await setSourceEnabled(configStore, src.id, enabled)
      await data.reload()
      setMessage(i18n.t(enabled ? "sourceView.enabled" : "sourceView.disabled", { id: src.id }))
    } catch (err) {
      setMessage(i18n.t(enabled ? "sourceView.enableFail" : "sourceView.disableFail", { message: errorMessage(err, i18n.locale()) }))
    }
  }

  async function updateInstalledSkill(skillName: string): Promise<void> {
    const ok = await ConfirmDialog.show(
      dialog,
      i18n.t("skillDetail.updateTitle"),
      i18n.t("skillDetail.updateMsg", { name: skillName }),
      { confirmLabel: i18n.t("btn.update"), cancelLabel: i18n.t("btn.cancel") }
    )
    if (!ok) return
    setUpdatingSkill(true)
    try {
      const configStore = new ConfigStore()
      const stateStore = new StateStore(configStore.home)
      await skillUpdate(configStore, stateStore, skillName)
      await sync()
      setMessage(i18n.t("skillView.updated", { name: skillName }))
    } catch (err) {
      setMessage(i18n.t("skillView.updateFail", { message: errorMessage(err, i18n.locale()) }))
    } finally {
      setUpdatingSkill(false)
    }
  }

  /**
   * 展示 source 贡献的 skill 列表（R4 多选）：标记已 add、space 多选、i 看 SKILL.md、
   * u 更新已安装项、return 批量 add。
   */
  async function doDetail(): Promise<void> {
    const src = selected()
    if (!src) return
    const index = data.snapshot.index
    const state = data.snapshot.state
    if (!index || !state) return
    const skillsOfSource = Object.values(index.skills)
      .filter((s) => s.candidates.some((c) => c.sourceId === src.id))
      .sort((a, b) => a.name.localeCompare(b.name))
    if (skillsOfSource.length === 0) {
      const config = data.snapshot.config
      if (config) {
        const { candidates, issues } = await scanMcpSources({ ...config, sources: [src] })
        if (candidates.length) {
          setMessage(i18n.t("mcp.sourceDetail", { count: candidates.length }))
          return
        }
        if (issues.length) {
          setMessage(issues[0])
          return
        }
      }
      setMessage(i18n.t("sourceView.noIndexedSkills", { id: src.id }))
      return
    }
    const options = skillsOfSource.map((s) => {
      const cand = s.candidates.find((c) => c.sourceId === src.id)!
      const rec = state.installedSkills[s.name]
      const updatable = rec ? isSkillUpdatable(rec) : false
      return {
        label: s.name,
        value: { name: s.name, mdPath: path.join(cand.path, "SKILL.md") } as { name: string; mdPath: string },
        description: s.status,
        locked: Boolean(rec),
        updatable
      }
    })
    const chosen = await MultiSelectDialog.show(dialog, i18n.t("sourceView.skillsTitle", { id: src.id }), options, {
      onInspect: (v) => SkillMdDialog.show(dialog, v.name, v.mdPath),
      onUpdate: (v) => updateInstalledSkill(v.name)
    })
    if (!chosen || chosen.length === 0) return
    const configStore = new ConfigStore()
    const stateStore = new StateStore(configStore.home)
    const added: string[] = []
    const failed: string[] = []
    for (const item of chosen) {
      try {
        await skillAdd(configStore, stateStore, index, item.name)
        added.push(item.name)
      } catch (err) {
        failed.push(`${item.name} (${errorMessage(err, i18n.locale())})`)
      }
    }
    await sync()
    setMessage(
      i18n.t("sourceView.addedResult", { list: added.join(", ") || i18n.t("common.none") }) +
        (failed.length ? i18n.t("sourceView.failedSuffix", { list: failed.join(", ") }) : "")
    )
  }

  const updatableCount = () =>
    data.snapshot.state ? countUpdatableSources(data.snapshot.state.sourceSnapshots ?? {}) : 0
  const statusLine = () => {
    if (installingRemote() !== null) return i18n.t("skillsSh.installing", { name: installingRemote()! })
    if (updating()) return i18n.t("common.pulling")
    if (updatingSkill()) return i18n.t("common.updating")
    if (updatableCount() > 0) return i18n.t("status.sourcesUpdatable", { count: updatableCount() })
    return message() || i18n.t("sourceView.sourceCount", { count: sources().length })
  }
  // path 列宽度：总宽(panel 内) - prefix(5) - 前三列(30+22+20) - path 分隔线(2)。
  const pathWidth = () => Math.max(20, dim().width - 81)
  const sourceColumns = (): Column<SourceConfig>[] => [
    {
      key: "id",
      header: formatUpdateIndicatorHeader(i18n.t("sourceView.headerId")),
      width: 28,
      render: (src, ctx) => {
        const content = formatUpdateIndicatorName(
          src.id,
          isSourceUpdatable(data.snapshot.state?.sourceSnapshots ?? {}, src.id)
        )
        return {
          text: content.text,
          segments: [
            { text: content.marker, fg: theme.danger },
            { text: content.name, fg: ctx.isCursorRow ? theme.text : theme.text }
          ]
        }
      }
    },
    { key: "type", header: i18n.t("sourceView.headerType"), width: 20, render: (src) => ({ text: `⌘ ${src.type}`, fg: theme.textMuted }) },
    {
      key: "enabled",
      header: i18n.t("sourceView.headerEnabled"),
      width: 18,
      render: (src) => ({
        text: `● ${src.enabled ? i18n.t("status.enabled") : i18n.t("status.disabled")}`,
        fg: src.enabled ? theme.success : theme.warning
      })
    },
    { key: "path", header: i18n.t("sourceView.headerPathMeta"), width: pathWidth(), render: (src) => ({ text: src.path, fg: theme.primary }) }
  ]

  return (
    <box flexDirection="column" flexGrow={1} width={Math.max(1, dim().width - 2)} gap={1}>
      <Show
        when={!data.snapshot.loading}
        fallback={<Panel theme={theme} flexGrow={1}><box paddingLeft={1}><text fg={theme.textMuted}>{i18n.t("common.loading")}</text></box></Panel>}
      >
        <Show
          when={!data.snapshot.error}
          fallback={<Panel theme={theme} flexGrow={1}><box paddingLeft={1}><text fg={theme.danger}>{i18n.t("common.errorLine", { message: data.snapshot.error?.message ?? "" })}</text></box></Panel>}
        >
          <DataTable
            theme={theme}
            columns={sourceColumns()}
            rows={sources()}
            cursor={cursor()}
            rowHeight={1}
            flexGrow={1}
            fallback={<box paddingLeft={1}><text fg={theme.textMuted}>{i18n.t("sourceView.noSources")}</text></box>}
          />
        </Show>
      </Show>
      <Panel theme={theme} height={8} paddingLeft={1} paddingRight={1}>
        <Show when={selected()} fallback={<text fg={theme.textMuted}>{i18n.t("sourceView.noSource")}</text>}>
          {(src: () => SourceConfig) => (
            <box flexDirection="row" gap={2} alignItems="center" flexGrow={1}>
              <box width={5} height={3} border={true} borderColor={theme.border} backgroundColor={theme.panelMuted} flexDirection="column" alignItems="center" justifyContent="center">
                <text fg={theme.cyan} attributes={TextAttributes.BOLD}>i</text>
              </box>
              <box flexDirection="column" flexGrow={1}>
                <text fg={theme.text} attributes={TextAttributes.BOLD}>{src().id}</text>
                <box flexDirection="row"><text width={12} fg={theme.textMuted}>{i18n.t("sourceView.sourceId")}</text><text fg={theme.primary}>{src().id}</text></box>
                <box flexDirection="row"><text width={12} fg={theme.textMuted}>{i18n.t("table.type")}</text><text fg={theme.primary}>{src().type}</text></box>
                <box flexDirection="row"><text width={12} fg={theme.textMuted}>{i18n.t("table.enabled")}</text><text fg={src().enabled ? theme.success : theme.warning}>{src().enabled ? i18n.t("status.enabled") : i18n.t("status.disabled")}</text></box>
                <box flexDirection="row"><text width={12} fg={theme.textMuted}>{i18n.t("table.path")}</text><text fg={theme.primary} wrapMode="none">{src().path}</text></box>
                <Show when={src().url}><box flexDirection="row"><text width={12} fg={theme.textMuted}>{i18n.t("sourceView.repoUrl")}</text><text fg={theme.primary} wrapMode="none">{src().url}</text></box></Show>
                <Show when={src().branch}><box flexDirection="row"><text width={12} fg={theme.textMuted}>{i18n.t("sourceView.defaultBranch")}</text><text fg={theme.primary}>{src().branch}</text></box></Show>
              </box>
            </box>
          )}
        </Show>
      </Panel>
      <Show when={message() || updatableCount() > 0 || updating() || updatingSkill() || installingRemote() !== null}>
        <box height={1} backgroundColor={theme.panelMuted} paddingLeft={1} paddingRight={1}>
          <text fg={updating() || updatingSkill() || installingRemote() !== null || updatableCount() > 0 ? theme.danger : theme.warning}>{statusLine()}</text>
        </box>
      </Show>
    </box>
  )
}

function formatUpdateReport(reports: SourceUpdateReport[], t: TranslateFn): string {
  if (!reports.length) return t("sourceView.noSourcesUpdated")
  const r = reports[0]
  const detail = r.success
    ? r.updatableSkills.length
      ? t("status.updatable", { list: r.updatableSkills.join(", ") })
      : t("status.upToDate")
    : t("status.failedDetail", { error: r.error ?? "unknown" })
  return t("sourceView.reportLine", { sourceId: r.sourceId, detail })
}
