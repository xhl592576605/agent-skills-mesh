import { createHash } from "node:crypto";
import type { AppConfig } from "../models/config.js";
import type { McpCandidate, McpDefinition, McpSyncResult } from "../models/mcp.js";
import { asObject, canonicalMcpPath, readMcpFile, type McpEntry } from "../storage/mcp-config-store.js";
import type { McpStateStore } from "../storage/mcp-state-store.js";
import { scanMcpSources } from "../scanners/mcp-scanner.js";
import { isCommonMcpAgent, MCP_SERVERS_AGENT, mcpDistributionAgents, mcpTarget, normalizeMcp, projectMcp, validMcpName } from "./mcp-adapter.js";
import { resolveConfiguredPath } from "../../utils/path.js";

export function mcpSsotPath(config: AppConfig): string {
  return resolveConfiguredPath(config.paths.mcp ?? "~/.agent-skills-mesh/mcp.json");
}

/** 键顺序、缩进不影响所有权和变更检测；状态文件只保存摘要，不重复保存密钥。 */
function hash(value: unknown): string {
  const stable = JSON.stringify(value, (_, item: unknown) => {
    const object = asObject(item);
    return object ? Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b))) : item;
  });
  return createHash("sha256").update(stable ?? "undefined").digest("hex");
}

export interface McpCatalogRow {
  name: string;
  source: string;
  status: "available" | "installed" | "update" | "orphan" | "conflict" | "disabled" | "external";
  transport: string;
  shared: boolean;
  candidates: McpCandidate[];
}

export async function listMcp(config: AppConfig, store: McpStateStore): Promise<{ rows: McpCatalogRow[]; issues: string[] }> {
  const [shared, state, scan] = await Promise.all([readMcpFile(mcpSsotPath(config), "shared"), store.read(), scanMcpSources(config)]);
  const names = new Set([...Object.keys(shared.entries), ...scan.candidates.map((candidate) => candidate.name)]);
  const rows: McpCatalogRow[] = [];
  for (const name of [...names].sort()) {
    const candidates = scan.candidates.filter((candidate) => candidate.name === name);
    const binding = Object.hasOwn(state.bindings, name) ? state.bindings[name] : undefined;
    const installed = Object.hasOwn(shared.entries, name);
    const raw = installed ? shared.entries[name] : candidates[0]?.definition;
    let status: McpCatalogRow["status"] = candidates.length > 1 ? "conflict" : "available";
    let transport = "—";
    try {
      const definition = normalizeMcp(raw);
      transport = definition.type;
      if (installed) {
        const original = binding && candidates.find((candidate) => candidate.sourceId === binding.sourceId && candidate.file === binding.file);
        status = !binding ? "external" : !original ? "orphan" : hash(raw) !== binding.hash || hash(original.definition) !== binding.hash ? "update" : "installed";
        if (definition.enabled === false) status = "disabled";
      }
    } catch (error) {
      status = "conflict";
      scan.issues.push(`${name}: ${(error as Error).message}`);
    }
    rows.push({ name, status, source: binding?.sourceId ?? (installed ? "shared" : candidates.map((candidate) => candidate.sourceId).join(", ")), transport, shared: installed, candidates });
  }
  return { rows, issues: scan.issues };
}

export interface McpAddOptions { source?: string; file?: string; update?: boolean; takeover?: boolean }

/** 从来源显式收录或更新一个共享条目。发现多个候选时要求选定来源/文件。 */
export async function addMcp(config: AppConfig, store: McpStateStore, name: string, options: McpAddOptions = {}): Promise<void> {
  if (!validMcpName(name)) throw new Error("Invalid MCP server name");
  await store.withLock(async () => {
    const [shared, state, scan] = await Promise.all([readMcpFile(mcpSsotPath(config), "shared"), store.read(), scanMcpSources(config)]);
    const binding = Object.hasOwn(state.bindings, name) ? state.bindings[name] : undefined;
    const current = Object.hasOwn(shared.entries, name) ? shared.entries[name] : undefined;
    if (options.update && (!binding || current === undefined)) throw new Error(`MCP ${name} has no managed source binding`);
    const source = options.source ?? (options.update ? binding?.sourceId : undefined);
    const file = options.file ? resolveConfiguredPath(options.file) : options.update ? binding?.file : undefined;
    const candidates = scan.candidates.filter((candidate) => candidate.name === name && (!source || source === candidate.sourceId) && (!file || file === candidate.file));
    if (candidates.length !== 1) throw new Error(candidates.length ? `Multiple sources provide MCP ${name}; select --source and, if needed, --file` : `MCP ${name} not found in enabled sources`);
    const candidate = candidates[0];
    if ((await readMcpFile(candidate.file)).path === shared.path) throw new Error("This MCP already belongs to the shared configuration");
    const definition = candidate.definition;
    const nextHash = hash(definition);
    if (current !== undefined && hash(current) !== nextHash && !options.takeover && (!options.update || hash(current) !== binding?.hash)) {
      throw new Error(`Shared MCP ${name} already exists or was modified; use --takeover to replace it`);
    }
    if (current === undefined || hash(current) !== nextHash) await shared.write(new Map([[name, { ...definition }]]));
    state.bindings[name] = { sourceId: candidate.sourceId, file: candidate.file, hash: nextHash };
    await store.write(state);
  });
}

export async function removeMcp(config: AppConfig, store: McpStateStore, name: string): Promise<void> {
  if (!validMcpName(name)) throw new Error("Invalid MCP server name");
  await store.withLock(async () => {
    const shared = await readMcpFile(mcpSsotPath(config), "shared");
    const state = await store.read();
    if (Object.hasOwn(shared.entries, name)) await shared.write(new Map([[name, undefined]]));
    delete state.bindings[name];
    await store.write(state);
  });
}

/** 移除来源收录的共享配置；修改过的共享条目视为冲突，保留用户内容。 */
export async function purgeMcpSource(config: AppConfig, store: McpStateStore, sourceId: string): Promise<{ names: string[]; conflicts: McpSyncResult[] }> {
  const existing = await store.read();
  if (!Object.values(existing.bindings).some((binding) => binding.sourceId === sourceId)) return { names: [], conflicts: [] };
  const names = await store.withLock(async () => {
    const state = await store.read();
    const shared = await readMcpFile(mcpSsotPath(config), "shared");
    const changes = new Map<string, McpEntry | undefined>();
    const removed: string[] = [];
    for (const [name, binding] of Object.entries(state.bindings)) {
      if (binding.sourceId !== sourceId) continue;
      if (Object.hasOwn(shared.entries, name)) {
        if (hash(shared.entries[name]) !== binding.hash) throw new Error(`Shared MCP ${name} was modified externally; remove it explicitly before purging the source`);
        changes.set(name, undefined);
      }
      removed.push(name);
      delete state.bindings[name];
    }
    await shared.write(changes);
    await store.write(state);
    return removed;
  });
  const conflicts = (await syncMcp(config, store, { names: new Set(names) })).filter((result) => result.status === "conflict" || result.status === "unsupported");
  return { names, conflicts };
}

interface SyncOptions {
  agent?: string;
  names?: ReadonlySet<string>;
  dryRun?: boolean;
  /** 仅允许对明确指定的 Agent + MCP 名称接管外部条目。 */
  takeover?: string;
}

export async function syncMcp(config: AppConfig, store: McpStateStore, options: SyncOptions = {}): Promise<McpSyncResult[]> {
  if (options.agent && options.agent !== MCP_SERVERS_AGENT && !Object.hasOwn(config.agents, options.agent)) throw new Error(`Unknown agent: ${options.agent}`);
  if (options.takeover && (!options.agent || !validMcpName(options.takeover))) throw new Error("--takeover requires --agent and a valid MCP name");
  const operation = async () => {
    const shared = await readMcpFile(mcpSsotPath(config), "shared");
    const state = await store.read();
    const results: McpSyncResult[] = [];
    const definitions = new Map<string, McpDefinition>();
    const invalid = new Set<string>();
    const scope = options.takeover ? new Set([options.takeover]) : options.names;
    for (const [name, value] of Object.entries(shared.entries)) {
      if (scope && !scope.has(name)) continue;
      try {
        if (!validMcpName(name)) throw new Error("Invalid MCP server name");
        definitions.set(name, normalizeMcp(value));
      } catch (error) {
        invalid.add(name);
        results.push({ agentId: "shared", name, status: "unsupported", detail: (error as Error).message });
      }
    }
    const distributionAgents = mcpDistributionAgents(config, state);
    if (options.agent === MCP_SERVERS_AGENT) distributionAgents[MCP_SERVERS_AGENT] = { ...distributionAgents[MCP_SERVERS_AGENT], enabled: true };
    const registered = Object.entries(distributionAgents);
    const common = registered.find(([id, agent]) => isCommonMcpAgent(id, agent));
    const commonId = common?.[0] ?? "@agents";
    const nativeSelected = registered.some(([id, agent]) => agent.enabled && (!options.agent || options.agent === id || options.agent === commonId) && mcpTarget(id, agent)?.strategy === "native");
    const commonAgent = common?.[1] ?? { name: "agents", skills_dir: "~/.agents/skills", enabled: false };
    // Native Agent 依赖公共分发文件，先生成此目标，再安全解除其私有重复项。
    const targets = new Map(registered);
    if (common || nativeSelected || Object.hasOwn(state.agents, "@agents")) {
      targets.delete(commonId);
      const commonTarget = { ...commonAgent, enabled: commonAgent.enabled || nativeSelected };
      targets.set(commonId, commonTarget);
      if (common && state.agents["@agents"]) {
        const implicit = state.agents["@agents"];
        const target = mcpTarget(commonId, commonTarget)!;
        const targetPath = await canonicalMcpPath(target.path).catch(() => undefined);
        if (targetPath === implicit.path && !Object.hasOwn(state.agents, commonId) && (!options.agent || options.agent === commonId || nativeSelected)) {
          state.agents[commonId] = implicit;
          delete state.agents["@agents"];
        } else {
          targets.set("@agents", { name: "agents", skills_dir: "~/.agents/skills", enabled: false });
        }
      }
    }
    const orderedTargets = [...targets].sort(([a], [b]) => Number(b === commonId) - Number(a === commonId));
    const commonPath = targets.has(commonId) ? await canonicalMcpPath(mcpTarget(commonId, targets.get(commonId)!)!.path).catch(() => undefined) : undefined;
    const commonAvailable = new Set<string>();
    const pathOwners = new Map<string, string[]>();
    for (const [id, agent] of orderedTargets) {
      const target = mcpTarget(id, agent);
      if (!target || (!agent.enabled && !Object.hasOwn(state.agents, id))) continue;
      // 先检查全部目标（包括 --agent 未选中的目标），避免两个适配器争用同一个文件。
      const canonical = await canonicalMcpPath(target.path).catch(() => undefined);
      if (canonical && !(target.strategy === "native" && canonical === commonPath)) pathOwners.set(canonical, [...(pathOwners.get(canonical) ?? []), id]);
    }
    for (const [id, agent] of orderedTargets) {
      if (options.agent && options.agent !== id && !(nativeSelected && id === commonId)) continue;
      const previous = Object.hasOwn(state.agents, id) ? state.agents[id] : undefined;
      const target = mcpTarget(id, agent);
      if (!agent.enabled && !previous) continue;
      if (!definitions.size && !Object.keys(previous?.entries ?? {}).some((name) => !scope || scope.has(name))) continue;
      if (!target) {
        results.push({ agentId: id, name: "*", status: "unsupported", detail: "No MCP configuration path" });
        continue;
      }
      const reportStart = results.length;
      try {
        const document = await readMcpFile(target.path, target.client);
        if (previous && previous.path !== document.path && Object.keys(previous.entries).length) {
          results.push({ agentId: id, name: "*", status: "conflict", detail: "MCP target path changed; restore the previous path to detach managed entries" });
          continue;
        }
        // 当用户自行把私有配置链接到共享文件时，禁止向同一文件再次投影。
        if (document.path === shared.path) {
          for (const [name, server] of definitions) {
            results.push({ agentId: id, name, status: "native" });
            if (id === commonId && server.enabled !== false) commonAvailable.add(name);
          }
          continue;
        }
        if (target.strategy === "native" && document.path === commonPath) {
          for (const [name, server] of definitions) {
            if (server.enabled === false) continue;
            results.push({ agentId: id, name, status: commonAvailable.has(name) ? "native" : "conflict", detail: commonAvailable.has(name) ? undefined : "MCP is not available in the common agents distribution" });
          }
          continue;
        }
        const owners = pathOwners.get(document.path) ?? [];
        if (owners.length > 1) {
          results.push({ agentId: id, name: "*", status: "conflict", detail: `Configuration path is shared by ${owners.join(", ")}` });
          continue;
        }
        const owned = previous?.path === document.path ? { ...previous.entries } : {};
        const changes = new Map<string, McpEntry | undefined>();
        const available = new Set<string>();
        const report = (name: string, status: McpSyncResult["status"], detail?: string) => results.push({ agentId: id, name, status, detail });
        const names = new Set([...definitions.keys(), ...Object.keys(owned)]);
        for (const name of names) {
          if (scope && !scope.has(name)) continue;
          if (invalid.has(name)) continue; // 共享条目无效时保留上次正常投影，避免意外删除。
          const server = definitions.get(name);
          const current = Object.hasOwn(document.entries, name) ? document.entries[name] : undefined;
          const ownedHash = Object.hasOwn(owned, name) ? owned[name] : undefined;
          const safe = current !== undefined && ownedHash === hash(current);
          const native = target.strategy === "native";
          const active = server && server.enabled !== false && agent.enabled;
          const desired = active && !native;
          if (native && active && !commonAvailable.has(name)) {
            report(name, "conflict", "MCP is not available in the common agents distribution");
            continue;
          }
          if (!desired) {
            const detach = safe || (native && server && options.agent === id && options.takeover === name);
            if (current !== undefined && detach) {
              changes.set(name, undefined);
              delete owned[name];
              report(name, "remove");
            } else if (current !== undefined && (ownedHash || (native && server))) {
              report(name, "conflict", "Private configuration duplicates shared MCP or was modified externally");
            } else if (current === undefined) {
              delete owned[name];
            }
            if (native && server && (current === undefined || detach)) report(name, "native");
            continue;
          }
          try {
            const projected = projectMcp(name, server, target.client);
            // Pi 将 '-' 和 '_' 归一成相同的 tool namespace。
            if (target.client === "pi" || target.client === "servers-dir") {
              const alias = (value: string) => target.client === "pi" ? value.replace(/-/g, "_") : value.toLowerCase();
              const duplicate = [...Object.keys(shared.entries), ...Object.keys(document.entries)].find((otherName) => otherName !== name && alias(otherName) === alias(name));
              if (duplicate) { report(name, "conflict", `Name collides with ${duplicate}`); continue; }
            }
            const nextHash = hash(projected);
            const takeover = options.agent === id && options.takeover === name;
            if (current !== undefined && !safe && !takeover) {
              let equivalent = hash(current) === nextHash;
              if (!equivalent) {
                try {
                  const existing = normalizeMcp(current, target.client);
                  equivalent = existing.enabled !== false && hash(projectMcp(name, existing, target.client)) === nextHash;
                } catch {
                  // 无法归一化的现有配置须由用户确认接管。
                }
              }
              report(name, equivalent ? "external" : "conflict", equivalent ? "Equivalent configuration already exists" : "Existing MCP is not managed or was modified externally");
              if (equivalent) available.add(name);
              continue;
            }
            if (current === undefined || hash(current) !== nextHash) {
              changes.set(name, projected);
              report(name, current === undefined ? "add" : "update");
            } else report(name, "synced");
            owned[name] = nextHash;
            available.add(name);
          } catch (error) {
            report(name, "unsupported", (error as Error).message);
          }
        }
        if (!options.dryRun) {
          // 每个 Agent 独立提交；中途失败仍保留已经成功 Agent 的记录，可安全重试。
          await document.write(changes);
          if (Object.keys(owned).length) state.agents[id] = { path: document.path, entries: owned };
          else delete state.agents[id];
          await store.write(state);
        }
        if (id === commonId) for (const name of available) commonAvailable.add(name);
      } catch (error) {
        results.splice(reportStart);
        results.push({ agentId: id, name: "*", status: "conflict", detail: (error as Error).message });
      }
    }
    for (const id of Object.keys(state.agents)) {
      if (!targets.has(id) && (!options.agent || options.agent === id)) results.push({ agentId: id, name: "*", status: "conflict", detail: "Managed MCP target agent is no longer registered" });
    }
    return results;
  };
  return options.dryRun ? operation() : store.withLock(operation);
}
