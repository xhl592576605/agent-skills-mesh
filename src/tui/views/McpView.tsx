import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useData } from "../context/data.js"
import { useDialog } from "../context/dialog.js"
import { useI18n } from "../context/i18n.js"
import { useTheme } from "../context/theme.js"
import { useViewKey } from "../context/view-key.js"
import { ConfigStore } from "../../core/storage/config-store.js"
import { McpStateStore } from "../../core/storage/mcp-state-store.js"
import { addMcp, listMcp, removeMcp, mcpSsotPath, syncMcp, type McpCatalogRow } from "../../core/services/mcp-service.js"
import type { McpSyncResult } from "../../core/models/mcp.js"
import { MCP_SERVERS_AGENT, mcpDistributionAgents, mcpTarget } from "../../core/services/mcp-adapter.js"
import { DataTable, type Column } from "../components/DataTable.js"
import { Panel } from "../components/Panel.js"
import { ConfirmDialog } from "../dialogs/ConfirmDialog.js"
import { SelectDialog, type SelectOption } from "../dialogs/SelectDialog.js"
import { errorMessage } from "../../i18n/index.js"

export function McpView() {
  const theme = useTheme()
  const i18n = useI18n()
  const data = useData()
  const dialog = useDialog()
  const viewKey = useViewKey()
  const dim = useTerminalDimensions()
  const configStore = new ConfigStore()
  const store = new McpStateStore(configStore.home)
  const [rows, setRows] = createSignal<McpCatalogRow[]>([])
  const [issues, setIssues] = createSignal<string[]>([])
  const [results, setResults] = createSignal<McpSyncResult[]>([])
  const [cursor, setCursor] = createSignal(0)
  const [message, setMessage] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const selected = () => rows()[cursor()]
  let generation = 0

  async function reload() {
    const config = data.snapshot.config
    if (!config) return
    const request = ++generation
    try {
      const [catalog, report] = await Promise.all([listMcp(config, store), syncMcp(config, store, { dryRun: true })])
      if (request !== generation) return
      setRows(catalog.rows)
      setIssues(catalog.issues)
      setResults(report)
      setCursor((index) => Math.min(index, Math.max(0, catalog.rows.length - 1)))
    } catch (error) {
      if (request === generation) setMessage(errorMessage(error, i18n.locale()))
    }
  }

  createEffect(() => {
    // 全局 refresh 重建 index 后，同步重读来源与共享配置。
    data.snapshot.index
    void reload()
  })
  onCleanup(() => { generation++ })

  async function perform(action: () => Promise<void>) {
    if (busy()) return
    setBusy(true)
    try {
      await action()
      await reload()
    } catch (error) {
      setMessage(errorMessage(error, i18n.locale()))
    } finally {
      setBusy(false)
    }
  }

  async function addSelected() {
    const row = selected()
    if (!row?.candidates.length) return
    const candidate = row.candidates.length === 1 ? row.candidates[0] : await SelectDialog.show(dialog, i18n.t("mcp.selectSource"), row.candidates.map((entry) => ({ label: entry.sourceId, description: entry.file, value: entry })))
    if (!candidate || !await ConfirmDialog.show(dialog, i18n.t("mcp.add"), i18n.t("mcp.confirmAdd", { name: row.name }))) return
    await perform(async () => {
      await addMcp(await configStore.read(), store, row.name, { source: candidate.sourceId, file: candidate.file })
      setMessage(i18n.t("mcp.sharedChanged", { name: row.name }))
    })
  }

  async function updateSelected() {
    const row = selected()
    if (!row?.shared || !await ConfirmDialog.show(dialog, i18n.t("mcp.update"), i18n.t("mcp.confirmUpdate", { name: row.name }))) return
    await perform(async () => {
      await addMcp(await configStore.read(), store, row.name, { update: true })
      setMessage(i18n.t("mcp.sharedChanged", { name: row.name }))
    })
  }

  async function removeSelected() {
    const row = selected()
    if (!row?.shared || !await ConfirmDialog.show(dialog, i18n.t("mcp.remove"), i18n.t("mcp.confirmRemove", { name: row.name }))) return
    await perform(async () => {
      await removeMcp(await configStore.read(), store, row.name)
      setMessage(i18n.t("mcp.sharedChanged", { name: row.name }))
    })
  }

  const statusText = (result: McpSyncResult) => `${result.agentId} / ${result.name} · ${i18n.t(`mcp.status.${result.status}`)}${result.detail ? ` · ${result.detail}` : ""}`
  const selectedResults = () => results().filter((result) => result.name === selected()?.name || result.name === "*")

  function showStatus() {
    const report = selectedResults()
    dialog.replace(() => (
      <box flexDirection="column" gap={1}>
        <text fg={theme.text}>{selected()?.name ?? "MCP"}</text>
        <For each={report}>{(result) => <text fg={result.status === "conflict" || result.status === "unsupported" ? theme.warning : theme.textMuted}>{statusText(result)}</text>}</For>
        <For each={issues()}>{(issue) => <text fg={theme.warning}>{issue}</text>}</For>
        <text fg={theme.textMuted}>esc</text>
      </box>
    ))
  }

  async function syncToAgent() {
    try {
      const config = await configStore.read()
      const state = await store.read()
      const allLabel = i18n.t("mcp.syncAllAgents")
      const choices: SelectOption<{ agent?: string; label: string }>[] = [{ label: allLabel, value: { label: allLabel } }]
      for (const [id, agent] of Object.entries(mcpDistributionAgents(config, state))) {
        if (id !== MCP_SERVERS_AGENT && !agent.enabled && !Object.hasOwn(state.agents, id)) continue
        const target = mcpTarget(id, agent)
        const label = agent.name || id
        choices.push({
          label,
          value: { agent: id, label },
          description: target ? `${target.strategy === "native" ? i18n.t("mcp.status.native") : target.strategy} · ${target.path}` : i18n.t("mcp.noConfigPath"),
          disabled: !target
        })
      }
      const choice = await SelectDialog.show(dialog, i18n.t("mcp.selectAgent"), choices)
      if (!choice) return
      const plan = await syncMcp(config, store, { agent: choice.agent, dryRun: true })
      const changes = plan.filter((result) => ["add", "update", "remove", "conflict", "unsupported"].includes(result.status))
      if (!changes.length) {
        setMessage(i18n.t("mcp.noPendingSync", { agent: choice.label }))
        return
      }
      const preview = changes.slice(0, 8).map(statusText).join("\n")
      const message = `${i18n.t("mcp.confirmSync", { agent: choice.label })}\n${preview}${changes.length > 8 ? `\n+${changes.length - 8} …` : ""}`
      if (!await ConfirmDialog.show(dialog, i18n.t("mcp.syncTitle"), message)) return
      await perform(async () => {
        const report = await syncMcp(await configStore.read(), store, { agent: choice.agent })
        const count = report.filter((entry) => entry.status === "conflict" || entry.status === "unsupported").length
        setMessage(i18n.t("mcp.syncDone", { count }))
      })
    } catch (error) {
      setMessage(errorMessage(error, i18n.locale()))
    }
  }

  async function takeover() {
    const row = selected()
    if (!row?.shared) return
    const conflicts = selectedResults().filter((result) => result.name === row.name && result.agentId !== "shared" && (result.status === "external" || result.status === "conflict"))
    if (!conflicts.length) return
    const target = await SelectDialog.show(dialog, i18n.t("mcp.agentTakeover"), conflicts.map((entry) => ({ label: entry.agentId, value: entry.agentId, description: entry.detail })))
    if (!target || !await ConfirmDialog.show(dialog, i18n.t("mcp.agentTakeover"), `${target} / ${row.name}`)) return
    await perform(async () => {
      const report = await syncMcp(await configStore.read(), store, { agent: target, takeover: row.name })
      setMessage(i18n.t("mcp.syncDone", { count: report.filter((entry) => entry.status === "conflict" || entry.status === "unsupported").length }))
    })
  }

  onMount(() => viewKey.setHandler((key) => {
    if (key.ctrl || key.shift || key.meta) return false
    if (key.name === "up" || key.name === "k") setCursor((index) => Math.max(0, index - 1))
    else if (key.name === "down" || key.name === "j") setCursor((index) => Math.min(Math.max(0, rows().length - 1), index + 1))
    else if (key.name === "return") showStatus()
    else if (key.name === "r") void reload()
    else if (key.name === "a") { if (!busy()) void addSelected() }
    else if (key.name === "u") { if (!busy()) void updateSelected() }
    else if (key.name === "d") { if (!busy()) void removeSelected() }
    else if (key.name === "s") { if (!busy()) void syncToAgent() }
    else if (key.name === "t") { if (!busy()) void takeover() }
    else return false
    return true
  }))
  onCleanup(() => viewKey.setHandler(null))

  const columns = (): Column<McpCatalogRow>[] => [
    { key: "name", header: "MCP", width: Math.max(14, dim().width - 59), render: (row) => ({ text: row.name, fg: theme.primary }) },
    { key: "source", header: i18n.t("table.source"), width: 17, render: (row) => ({ text: row.source }) },
    { key: "transport", header: i18n.t("table.type"), width: 16, render: (row) => ({ text: row.transport }) },
    { key: "status", header: i18n.t("table.status"), width: 12, render: (row) => ({ text: i18n.t(`mcp.status.${row.status}`), fg: row.status === "conflict" || row.status === "orphan" ? theme.warning : theme.text }) }
  ]
  const viewport = () => {
    const count = Math.max(1, dim().height - 16)
    return { count, offset: Math.max(0, cursor() - count + 1) }
  }
  return (
    <box flexDirection="column" flexGrow={1} gap={1}>
      <text fg={theme.textMuted} wrapMode="none">{data.snapshot.config ? mcpSsotPath(data.snapshot.config) : ""}</text>
      <DataTable theme={theme} columns={columns()} rows={rows()} cursor={cursor()} viewport={viewport()} flexGrow={1}
        fallback={<box paddingLeft={1}><text fg={theme.textMuted}>{i18n.t("mcp.empty")}</text></box>} />
      <Panel theme={theme} height={6} paddingLeft={1} paddingRight={1}>
        <Show when={selected()}>
          <text fg={theme.text}>{selected()?.name} · {selected()?.source}</text>
          <text fg={theme.textMuted}>{selectedResults().map((entry) => `${entry.agentId}: ${i18n.t(`mcp.status.${entry.status}`)}`).join(" · ")}</text>
        </Show>
        <Show when={issues().length}><text fg={theme.warning}>{issues()[0]}</text></Show>
        <Show when={message() || busy()}><text fg={theme.warning}>{busy() ? i18n.t("common.loading") : message()}</text></Show>
      </Panel>
    </box>
  )
}
