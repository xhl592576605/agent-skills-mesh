import path from "node:path";
import type { AgentConfig, AppConfig } from "../models/config.js";
import type { McpState } from "../models/mcp.js";
import type { McpDefinition } from "../models/mcp.js";
import { asObject, validServerId, type McpClient, type McpEntry } from "../storage/mcp-config-store.js";
import { resolveConfiguredPath } from "../../utils/path.js";

const CLIENT_PATHS: Record<string, [McpClient, string]> = {
  claude: ["claude", "~/.claude.json"],
  codex: ["codex", "~/.codex/config.toml"],
  pi: ["pi", "~/.pi/agent/mcp.json"],
  gemini: ["gemini", "~/.gemini/settings.json"],
  opencode: ["opencode", "~/.config/opencode/opencode.json"],
  openclaw: ["openclaw", "~/.openclaw/openclaw.json"],
  hermes: ["hermes", "~/.hermes/config.yaml"]
};

export function isCommonMcpAgent(id: string, agent: AgentConfig): boolean {
  return id !== MCP_SERVERS_AGENT && !Object.hasOwn(CLIENT_PATHS, id) && resolveConfiguredPath(agent.skills_dir) === resolveConfiguredPath("~/.agents/skills");
}

export const MCP_SERVERS_AGENT = "agents-servers";

/** MCP 独立分发目标不占用 Skills 矩阵的 Agent 列。 */
export function mcpDistributionAgents(config: AppConfig, state?: McpState): Record<string, AgentConfig> {
  const common = Object.entries(config.agents).find(([id, agent]) => isCommonMcpAgent(id, agent));
  const commonPath = common ? mcpTarget(common[0], common[1])?.path : undefined;
  return {
    ...config.agents,
    [MCP_SERVERS_AGENT]: config.agents[MCP_SERVERS_AGENT] ?? {
      name: "PI-Desktop / MiniCode",
      skills_dir: "",
      enabled: Boolean(config.paths.mcp_servers_dir || common?.[1].enabled || state?.agents[MCP_SERVERS_AGENT]),
      mcp_path: config.paths.mcp_servers_dir ?? (commonPath ? path.join(path.dirname(commonPath), "servers") : "~/.agents/servers")
    }
  };
}

export function mcpTarget(id: string, agent: AgentConfig): { path: string; client: McpClient; strategy: "native" | "sync" } | undefined {
  if (id === MCP_SERVERS_AGENT) return { path: resolveConfiguredPath(agent.mcp_path ?? "~/.agents/servers"), client: "servers-dir", strategy: "sync" };
  const builtin = Object.hasOwn(CLIENT_PATHS, id) ? CLIENT_PATHS[id] : undefined;
  const common = isCommonMcpAgent(id, agent);
  const configured = agent.mcp_path ?? (common ? "~/.agents/mcp.json" : builtin?.[1]);
  if (!configured) return undefined;
  return { path: resolveConfiguredPath(configured), client: builtin?.[0] ?? "shared", strategy: common ? "sync" : agent.mcp_strategy ?? "sync" };
}

export function validMcpName(name: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(name) && !["__proto__", "constructor", "prototype"].includes(name);
}

function string(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new Error(`Invalid MCP ${field}`);
  return value;
}
function strings(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(`Invalid MCP ${field}`);
  return value;
}
function stringMap(value: unknown, field: string): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const object = asObject(value);
  if (!object || Object.values(object).some((item) => typeof item !== "string")) throw new Error(`Invalid MCP ${field}`);
  return object as Record<string, string>;
}

/** 将来源里的主流客户端字段归一化为 Agent Plugins 的 transport + 公共连接字段。 */
export function normalizeMcp(value: unknown, client: McpClient = "shared"): McpDefinition {
  const object = asObject(value);
  if (!object) throw new Error("Invalid MCP server definition");
  // PI-Desktop 序列化的可选字段可能为 null，等价于未配置。
  const entry = client === "servers-dir" ? Object.fromEntries(Object.entries(object).filter(([, item]) => item !== null)) : object;
  const supported = new Set(["type", "transport", "command", "args", "env", "environment", "cwd", "url", "httpUrl", "headers", "http_headers", "env_http_headers", "bearer_token_env_var", "env_vars", "enabled", "description", "timeout", "tool_timeout_sec", "requestTimeoutMs"]);
  if (client === "servers-dir") for (const key of ["id", "label", "timeoutSeconds", "timeout_s"]) supported.add(key);
  const extra = Object.keys(entry).filter((key) => !supported.has(key));
  if (extra.length) throw new Error(`Unsupported MCP fields: ${extra.join(", ")}`);
  const enabled = entry.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("Invalid MCP enabled");
  const description = string(entry.description, "description");
  const rawTimeout = entry.tool_timeout_sec ?? entry.requestTimeoutMs ?? entry.timeoutSeconds ?? entry.timeout_s ?? entry.timeout;
  if (rawTimeout !== undefined && (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) throw new Error("Invalid MCP timeout");
  const milliseconds = entry.requestTimeoutMs !== undefined || (entry.tool_timeout_sec === undefined && ["gemini", "opencode"].includes(client));
  const timeout = typeof rawTimeout === "number" ? (milliseconds ? rawTimeout / 1000 : rawTimeout) : undefined;
  const common = { ...(enabled !== undefined ? { enabled } : {}), ...(description ? { description } : {}), ...(timeout !== undefined ? { timeout } : {}) };
  const kind = string(entry.type ?? entry.transport, "transport");
  const url = string(entry.httpUrl ?? entry.url, "url");
  const command = Array.isArray(entry.command) ? strings(entry.command, "command") : undefined;
  const executable = string(command ? command[0] : entry.command, "command");
  if (Boolean(executable) === Boolean(url)) throw new Error("MCP requires exactly one command or URL");
  if (executable) {
    if (kind && !["stdio", "local"].includes(kind)) throw new Error("Invalid MCP stdio transport");
    const args = command ? command.slice(1) : strings(entry.args, "args");
    const env = stringMap(entry.env ?? entry.environment, "env");
    const envVars = strings(entry.env_vars, "env_vars");
    const mergedEnv = { ...Object.fromEntries((envVars ?? []).map((key) => [key, `\${${key}}`])), ...env };
    const cwd = string(entry.cwd, "cwd");
    return { type: "stdio", command: executable, ...(args?.length ? { args } : {}), ...(Object.keys(mergedEnv).length ? { env: normalizeVariables(mergedEnv) } : {}), ...(cwd ? { cwd } : {}), ...common };
  }
  if (!url || !/^https?:\/\//i.test(url)) throw new Error("MCP URL must use HTTP or HTTPS");
  if (kind && !["http", "streamable-http", "remote", "sse"].includes(kind)) throw new Error("Invalid MCP HTTP transport");
  const headers = stringMap(entry.headers ?? entry.http_headers, "headers");
  const envHeaders = stringMap(entry.env_http_headers, "env_http_headers");
  const bearer = string(entry.bearer_token_env_var, "bearer_token_env_var");
  const mergedHeaders = { ...headers, ...Object.fromEntries(Object.entries(envHeaders ?? {}).map(([key, variable]) => [key, `\${${variable}}`])), ...(bearer ? { Authorization: `Bearer \${${bearer}}` } : {}) };
  const type = kind === "sse" || (client === "gemini" && entry.url !== undefined && entry.httpUrl === undefined) ? "sse" : "streamable-http";
  return { type, url, ...(Object.keys(mergedHeaders).length ? { headers: normalizeVariables(mergedHeaders) } : {}), ...common };
}

function normalizeVariables(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.replace(/\{env:([A-Za-z_][\w]*)\}/g, (_, name: string) => `\${${name}}`)]));
}

function mapVariables(values: Record<string, string> | undefined, client: McpClient): Record<string, string> | undefined {
  if (!values) return undefined;
  if (client !== "opencode") return values;
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.replace(/\$\{([A-Za-z_][\w]*)\}/g, (_, name: string) => `{env:${name}}`)]));
}

/** 将共享定义投影到 Agent 配置。无法表达的传输或凭据引用作为 unsupported 报告。 */
export function projectMcp(name: string, server: McpDefinition, client: McpClient): McpEntry {
  if (client === "shared") return { ...server };
  if (client === "servers-dir") {
    if (!validServerId(name)) throw new Error("PI-Desktop MCP id must start with a letter and use up to 64 letters, digits, _ or -");
    if (server.timeout !== undefined && (!Number.isInteger(server.timeout) || server.timeout < 1 || server.timeout > 600)) throw new Error("PI-Desktop timeoutSeconds must be an integer from 1 to 600");
    const base = { id: name, label: name, ...(server.description ? { description: server.description } : {}), ...(server.timeout !== undefined ? { timeoutSeconds: server.timeout, timeout_s: server.timeout } : {}) };
    if (server.type === "stdio") {
      if (server.cwd || server.command.includes("..")) throw new Error("PI-Desktop cannot express this MCP cwd or command");
      return { ...base, transport: "stdio", command: server.command, ...(server.args ? { args: server.args } : {}), ...(server.env ? { env: server.env } : {}) };
    }
    if (server.type === "sse") throw new Error("PI-Desktop supports Streamable HTTP but not legacy SSE");
    return { ...base, transport: "http", url: server.url, ...(server.headers ? { headers: server.headers } : {}) };
  }
  let timeoutFields: McpEntry = {};
  if (server.timeout !== undefined) {
    if (client === "claude") throw new Error("Claude Code does not support portable per-server MCP timeout");
    if (client === "codex") timeoutFields = { tool_timeout_sec: server.timeout };
    else if (client === "openclaw") timeoutFields = { requestTimeoutMs: server.timeout * 1000 };
    else if (client === "gemini" || client === "opencode") timeoutFields = { timeout: server.timeout * 1000 };
    else timeoutFields = { timeout: server.timeout };
  }
  if (client === "pi" && !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error("Pi requires MCP names containing letters, digits, _ or -");
  if (server.type === "stdio") {
    const { command, args, env, cwd } = server;
    if (client === "opencode") {
      if (cwd) throw new Error("OpenCode does not support portable MCP cwd");
      return { type: "local", command: [command, ...(args ?? [])], ...(env ? { environment: mapVariables(env, client) } : {}), ...timeoutFields };
    }
    if (client === "codex") {
      const envVars: string[] = [];
      const literals: Record<string, string> = {};
      for (const [key, value] of Object.entries(env ?? {})) {
        if (value === `\${${key}}`) envVars.push(key);
        else if (value.includes("${")) throw new Error("Codex cannot express this MCP environment variable reference");
        else literals[key] = value;
      }
      return { command, ...(args ? { args } : {}), ...(cwd ? { cwd } : {}), ...(envVars.length ? { env_vars: envVars } : {}), ...(Object.keys(literals).length ? { env: literals } : {}), ...timeoutFields };
    }
    if (client === "claude" && cwd) throw new Error("Claude Code does not support portable MCP cwd");
    return { ...(client === "claude" ? { type: "stdio" } : {}), command, ...(args ? { args } : {}), ...(env ? { env } : {}), ...(cwd ? { cwd } : {}), ...(client === "pi" && server.description ? { description: server.description } : {}), ...timeoutFields };
  }
  const { type, url, headers } = server;
  if (type === "sse" && ["pi", "codex", "hermes"].includes(client)) throw new Error("SSE transport is not supported by this Agent");
  if (client === "codex") {
    const staticHeaders: Record<string, string> = {};
    const envHeaders: Record<string, string> = {};
    let bearer: string | undefined;
    for (const [key, value] of Object.entries(headers ?? {})) {
      const token = /^Bearer \$\{([A-Za-z_][\w]*)\}$/.exec(value);
      const variable = /^\$\{([A-Za-z_][\w]*)\}$/.exec(value);
      if (key.toLowerCase() === "authorization" && token) bearer = token[1];
      else if (variable) envHeaders[key] = variable[1];
      else if (value.includes("${")) throw new Error("Codex cannot express this MCP HTTP header reference");
      else staticHeaders[key] = value;
    }
    return { url, ...(bearer ? { bearer_token_env_var: bearer } : {}), ...(Object.keys(staticHeaders).length ? { http_headers: staticHeaders } : {}), ...(Object.keys(envHeaders).length ? { env_http_headers: envHeaders } : {}), ...timeoutFields };
  }
  const headerFields = { ...(headers ? { headers: mapVariables(headers, client) } : {}), ...timeoutFields };
  if (client === "gemini") return { [type === "sse" ? "url" : "httpUrl"]: url, ...headerFields };
  if (client === "openclaw") return { transport: type, url, ...headerFields };
  if (client === "opencode") return { type: "remote", url, ...headerFields };
  if (client === "claude") return { type: type === "sse" ? "sse" : "http", url, ...headerFields };
  return { url, ...headerFields, ...(client === "pi" && server.description ? { description: server.description } : {}) };
}
