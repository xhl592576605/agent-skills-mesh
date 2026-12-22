import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ConfigStore, createDefaultConfig } from "../src/core/storage/config-store.js";
import { StateStore } from "../src/core/storage/state-store.js";
import { McpStateStore } from "../src/core/storage/mcp-state-store.js";
import { readMcpFile } from "../src/core/storage/mcp-config-store.js";
import { addSource, removeSource, setSourceEnabled } from "../src/core/services/source-service.js";
import { refreshIndex } from "../src/core/services/refresh-service.js";
import { checkSources } from "../src/core/services/update-check-service.js";
import { addMcp, listMcp, removeMcp, syncMcp } from "../src/core/services/mcp-service.js";
import { mcpTarget } from "../src/core/services/mcp-adapter.js";
import type { AppConfig } from "../src/core/models/config.js";

let home: string;
let config: AppConfig;
let store: McpStateStore;
let shared: string;
let source: string;
const stdio = { command: "npx", args: ["-y", "example-mcp"], env: { API_KEY: "${API_KEY}" } };
const remote = { type: "streamable-http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${ACCESS_TOKEN}" } };

async function writeShared(entries: Record<string, unknown>) {
  await fs.writeFile(shared, JSON.stringify({ mcpServers: entries }));
}
function addCommonTarget() {
  config.agents.agents = { name: "agents", enabled: true, skills_dir: "~/.agents/skills", mcp_path: path.join(home, "common", "mcp.json") };
  return config.agents.agents.mcp_path!;
}
async function privateEntries(id: string) {
  const target = mcpTarget(id, config.agents[id])!;
  return (await readMcpFile(target.path, target.client)).entries;
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "asm-mcp-"));
  config = createDefaultConfig();
  shared = path.join(home, "shared.json");
  source = path.join(home, "source.json");
  config.paths.mcp = shared;
  config.paths.skills = path.join(home, "skills");
  config.agents = Object.fromEntries(Object.entries(config.agents).map(([id, agent]) => [id, { ...agent, enabled: true, skills_dir: path.join(home, id, "skills"), mcp_path: path.join(home, id, id === "codex" ? "config.toml" : id === "hermes" ? "config.yaml" : "mcp.json") }]));
  await fs.writeFile(source, JSON.stringify({ mcpServers: { tools: stdio } }));
  config.sources = [{ id: "team", name: "Team", type: "mcp-file", enabled: true, path: source }];
  store = new McpStateStore(home);
});

afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

describe("MCP sources and shared configuration", () => {
  test("registers a file source without interfering with skill scanning, detects updates and disabled sources", async () => {
    const configStore = new ConfigStore(home);
    const stateStore = new StateStore(home);
    config.sources = [];
    await configStore.write(config);
    const added = await addSource(configStore, stateStore, source, { id: "team" });
    config = await configStore.read();
    expect(added.source.type).toBe("mcp-file");
    expect(Object.keys((await refreshIndex(config, await stateStore.read())).skills)).toEqual([]);
    expect((await listMcp(config, store)).rows[0].status).toBe("available");
    await checkSources(configStore, stateStore);
    await addMcp(config, store, "tools");
    expect((await listMcp(config, store)).rows[0].status).toBe("installed");
    await fs.writeFile(source, JSON.stringify({ mcpServers: { tools: { ...stdio, args: ["next"] } } }));
    expect((await checkSources(configStore, stateStore))[0].snapshot.hasUpdate).toBe(true);
    expect((await listMcp(config, store)).rows[0].status).toBe("update");
    await addMcp(config, store, "tools", { update: true });
    expect((await readMcpFile(shared)).entries.tools).toMatchObject({ args: ["next"] });
    await setSourceEnabled(configStore, "team", false);
    expect((await listMcp(await configStore.read(), store)).rows[0].status).toBe("orphan");
  });

  test("purging a source removes only its shared and managed MCP entries", async () => {
    const configStore = new ConfigStore(home);
    const stateStore = new StateStore(home);
    await configStore.write(config);
    await writeShared({ unrelated: remote });
    await addMcp(config, store, "tools");
    await syncMcp(config, store, { agent: "pi" });
    const result = await removeSource(configStore, stateStore, "team", { purge: true });
    expect(result.mcpPurged).toEqual(["tools"]);
    expect((await readMcpFile(shared)).entries).toEqual({ unrelated: remote });
    expect(await privateEntries("pi")).not.toHaveProperty("tools");
    expect(await privateEntries("pi")).toHaveProperty("unrelated");
  });

  test("preserves disabled Pi servers and normalizes timeout units", async () => {
    await fs.writeFile(source, JSON.stringify({ mcpServers: { tools: { ...stdio, timeout: 300, enabled: false } } }));
    await addMcp(config, store, "tools");
    expect((await readMcpFile(shared)).entries.tools).toMatchObject({ timeout: 300, enabled: false });
    expect((await listMcp(config, store)).rows[0].status).toBe("disabled");
    await writeShared({ tools: { ...stdio, timeout: 300 } });
    await syncMcp(config, store, { agent: "pi" });
    await syncMcp(config, store, { agent: "gemini" });
    expect((await privateEntries("pi")).tools).toMatchObject({ timeout: 300 });
    expect((await privateEntries("gemini")).tools).toMatchObject({ timeout: 300000 });
  });

  test("discovers one-server JSON definitions under agents/servers", async () => {
    const configStore = new ConfigStore(home);
    const stateStore = new StateStore(home);
    const directory = path.join(home, "team", ".agents", "servers");
    await fs.mkdir(directory, { recursive: true });
    const file = path.join(directory, "context7.json");
    await fs.writeFile(file, JSON.stringify({ id: "context7", label: "Context7", transport: "http", url: remote.url, description: null, command: null, timeoutSeconds: 120 }));
    config.sources = [];
    await configStore.write(config);
    await addSource(configStore, stateStore, path.join(home, "team"), { id: "team" });
    config = await configStore.read();
    await addMcp(config, store, "context7");
    expect((await readMcpFile(shared)).entries.context7).toMatchObject({ type: "streamable-http", url: remote.url, timeout: 120 });
    const explicit = await addSource(configStore, stateStore, file, { id: "single" });
    expect(explicit.source.type).toBe("mcp-file");
  });

  test("scans skills + MCP in the same directory and requires disambiguation", async () => {
    const repo = path.join(home, "repo");
    await fs.mkdir(repo);
    await fs.writeFile(path.join(repo, "mcp.json"), JSON.stringify({ mcpServers: { tools: remote } }));
    config.sources.push({ id: "repo", name: "repo", type: "git-repo", path: repo, enabled: true });
    expect((await listMcp(config, store)).rows[0].status).toBe("conflict");
    await expect(addMcp(config, store, "tools")).rejects.toThrow(/Multiple sources/);
    await addMcp(config, store, "tools", { source: "repo" });
    expect((await readMcpFile(shared)).entries.tools).toMatchObject(remote);
  });
});

describe("MCP sync", () => {
  test("previews without writing, projects to all seven clients, and removes only managed entries", async () => {
    await writeShared({ local: stdio, remote });
    const claude = config.agents.claude.mcp_path!;
    await fs.mkdir(path.dirname(claude));
    await fs.writeFile(claude, JSON.stringify({ theme: "dark", mcpServers: { personal: { command: "private" } } }));
    const plan = await syncMcp(config, store, { dryRun: true });
    expect(plan.filter((entry) => entry.status === "add")).toHaveLength(14);
    await expect(fs.stat(config.agents.codex.mcp_path!)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await syncMcp(config, store);
    expect(applied.filter((entry) => entry.status === "conflict" || entry.status === "unsupported")).toEqual([]);
    expect(await privateEntries("codex")).toMatchObject({ local: { command: "npx", env_vars: ["API_KEY"] }, remote: { bearer_token_env_var: "ACCESS_TOKEN" } });
    expect(await privateEntries("opencode")).toMatchObject({ local: { type: "local", command: ["npx", "-y", "example-mcp"], environment: { API_KEY: "{env:API_KEY}" } }, remote: { type: "remote" } });
    expect(await privateEntries("gemini")).toMatchObject({ remote: { httpUrl: remote.url } });
    expect(await privateEntries("openclaw")).toMatchObject({ remote: { transport: "streamable-http" } });
    expect(await privateEntries("hermes")).toMatchObject({ local: { command: "npx" }, remote: { url: remote.url } });
    expect(await privateEntries("pi")).toMatchObject({ local: stdio, remote: { url: remote.url } });
    expect((await syncMcp(config, store)).filter((entry) => entry.status === "synced")).toHaveLength(14);
    await removeMcp(config, store, "local");
    await syncMcp(config, store);
    for (const id of Object.keys(config.agents)) expect(await privateEntries(id)).not.toHaveProperty("local");
    expect(JSON.parse(await fs.readFile(claude, "utf8"))).toMatchObject({ theme: "dark", mcpServers: { personal: { command: "private" } } });
    expect(await fs.readFile(store.statePath, "utf8")).not.toContain("ACCESS_TOKEN");
  });

  test("preserves external entries and detects manual edits, supports explicit takeover and native migration", async () => {
    await writeShared({ tools: stdio });
    const pi = config.agents.pi.mcp_path!;
    await fs.mkdir(path.dirname(pi));
    await fs.writeFile(pi, JSON.stringify({ mcpServers: { tools: { command: "personal" }, other: { command: "other" } } }));
    expect(await syncMcp(config, store, { agent: "pi" })).toMatchObject([{ name: "tools", status: "conflict" }]);
    expect(await privateEntries("pi")).toMatchObject({ tools: { command: "personal" } });
    await syncMcp(config, store, { agent: "pi", takeover: "tools" });
    expect(await privateEntries("pi")).toMatchObject({ tools: stdio });
    const document = await readMcpFile(pi, "pi");
    await document.write(new Map([["tools", { command: "manually-changed" }]]));
    expect(await syncMcp(config, store, { agent: "pi" })).toMatchObject([{ name: "tools", status: "conflict" }]);
    addCommonTarget();
    config.agents.pi.mcp_strategy = "native";
    expect(await syncMcp(config, store, { agent: "pi" })).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: "pi", name: "tools", status: "conflict" })]));
    await syncMcp(config, store, { agent: "pi", takeover: "tools" });
    expect(await privateEntries("pi")).toEqual({ other: { command: "other" } });
    expect(await syncMcp(config, store, { agent: "pi" })).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: "pi", name: "tools", status: "native" })]));
  });

  test("distributes the common agents configuration separately from the SSOT", async () => {
    const commonPath = addCommonTarget();
    await addMcp(config, store, "tools");
    await expect(fs.stat(commonPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(mcpTarget("agents", config.agents.agents)).toEqual({ path: commonPath, client: "shared", strategy: "sync" });
    expect(await syncMcp(config, store, { agent: "agents" })).toMatchObject([{ agentId: "agents", name: "tools", status: "add" }]);
    expect(await privateEntries("agents")).toEqual((await readMcpFile(shared)).entries);
    await removeMcp(config, store, "tools");
    expect(await privateEntries("agents")).toHaveProperty("tools");
    await syncMcp(config, store, { agent: "agents" });
    expect(await privateEntries("agents")).toEqual({});
  });

  test("distributes PI-Desktop and MiniCode individual files, keeping other configs intact", async () => {
    const directory = path.join(home, "servers");
    config.paths.mcp_servers_dir = directory;
    await fs.mkdir(directory);
    const unrelated = { id: "personal", label: "Personal", transport: "stdio", command: "personal" };
    const aggregate = JSON.stringify({ mcpServers: { legacy: stdio } });
    await fs.writeFile(path.join(directory, "personal.json"), JSON.stringify(unrelated));
    await fs.writeFile(path.join(directory, "mcp.json"), aggregate);
    await writeShared({ local: stdio, remote: { ...remote, timeout: 120 }, disabled: { ...stdio, enabled: false } });
    expect((await syncMcp(config, store, { agent: "agents-servers", dryRun: true })).map((item) => [item.name, item.status])).toEqual([["local", "add"], ["remote", "add"]]);
    await expect(fs.stat(path.join(directory, "local.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await syncMcp(config, store, { agent: "agents-servers" });
    const doc = await readMcpFile(directory, "servers-dir");
    expect(doc.entries.local).toEqual({ id: "local", label: "local", transport: "stdio", ...stdio });
    expect(doc.entries.remote).toMatchObject({ id: "remote", label: "remote", transport: "http", url: remote.url, timeoutSeconds: 120 });
    expect(doc.entries.personal).toEqual(unrelated);
    expect(await fs.readFile(path.join(directory, "mcp.json"), "utf8")).toBe(aggregate);
    await expect(fs.stat(config.agents.pi.mcp_path!)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await syncMcp(config, store, { agent: "agents-servers" })).map((item) => item.status)).toEqual(["synced", "synced"]);
    await writeShared({ local: { ...stdio, args: ["next"] }, remote });
    await syncMcp(config, store, { agent: "agents-servers" });
    expect((await readMcpFile(directory, "servers-dir")).entries.local).toMatchObject({ args: ["next"] });
    await removeMcp(config, store, "local");
    await syncMcp(config, store, { agent: "agents-servers" });
    await expect(fs.stat(path.join(directory, "local.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readMcpFile(directory, "servers-dir")).entries.personal).toEqual(unrelated);
  });

  test("reports conflicts and unsupported individual server definitions without overwriting files", async () => {
    const directory = path.join(home, "servers");
    config.paths.mcp_servers_dir = directory;
    await fs.mkdir(directory);
    const original = JSON.stringify({ id: "tools", label: "tools", transport: "stdio", command: "external" });
    await fs.writeFile(path.join(directory, "tools.json"), original);
    await writeShared({ tools: stdio, stream: { type: "sse", url: remote.url }, bad: { ...stdio, cwd: "/other" } });
    const result = await syncMcp(config, store, { agent: "agents-servers" });
    expect(result).toMatchObject([{ name: "tools", status: "conflict" }, { name: "stream", status: "unsupported" }, { name: "bad", status: "unsupported" }]);
    expect(await fs.readFile(path.join(directory, "tools.json"), "utf8")).toBe(original);
    await syncMcp(config, store, { agent: "agents-servers", takeover: "tools" });
    expect((await readMcpFile(directory, "servers-dir")).entries.tools).toMatchObject({ command: "npx" });
  });

  test("recognizes equivalent existing Pi configuration while preserving external ownership", async () => {
    await writeShared({ tools: stdio });
    const pi = config.agents.pi.mcp_path!;
    await fs.mkdir(path.dirname(pi));
    const original = JSON.stringify({ mcpServers: { tools: { type: "stdio", ...stdio } } });
    await fs.writeFile(pi, original);
    expect(await syncMcp(config, store, { agent: "pi" })).toMatchObject([{ name: "tools", status: "external" }]);
    expect(await fs.readFile(pi, "utf8")).toBe(original);
    expect((await store.read()).agents.pi).toBeUndefined();
  });

  test("switches owned entries from sync to native without creating duplicates", async () => {
    await writeShared({ tools: stdio });
    await syncMcp(config, store, { agent: "pi" });
    addCommonTarget();
    config.agents.pi.mcp_strategy = "native";
    expect(await syncMcp(config, store, { agent: "pi" })).toMatchObject([{ agentId: "agents", name: "tools", status: "add" }, { agentId: "pi", name: "tools", status: "remove" }, { agentId: "pi", name: "tools", status: "native" }]);
    expect(await privateEntries("agents")).toHaveProperty("tools");
    expect(await privateEntries("pi")).toEqual({});
    expect((await readMcpFile(shared)).entries).toMatchObject({ tools: stdio });
  });

  test("retains native agent private entries when the common distribution conflicts", async () => {
    await writeShared({ tools: stdio });
    await syncMcp(config, store, { agent: "pi" });
    const common = addCommonTarget();
    await fs.mkdir(path.dirname(common));
    await fs.writeFile(common, JSON.stringify({ mcpServers: { tools: { command: "external" } } }));
    config.agents.pi.mcp_strategy = "native";
    const result = await syncMcp(config, store, { agent: "pi" });
    expect(result).toMatchObject([{ agentId: "agents", name: "tools", status: "conflict" }, { agentId: "pi", name: "tools", status: "conflict" }]);
    expect(await privateEntries("pi")).toMatchObject({ tools: stdio });
    expect(await privateEntries("agents")).toMatchObject({ tools: { command: "external" } });
  });

  test("leaves malformed files untouched and skips unsupported transports", async () => {
    await writeShared({ tools: stdio, stream: { type: "sse", url: remote.url } });
    const pi = config.agents.pi.mcp_path!;
    await fs.mkdir(path.dirname(pi));
    await fs.writeFile(pi, "{ invalid");
    expect(await syncMcp(config, store, { agent: "pi" })).toMatchObject([{ status: "conflict" }]);
    expect(await fs.readFile(pi, "utf8")).toBe("{ invalid");
    expect(await syncMcp(config, store, { agent: "codex" })).toEqual(expect.arrayContaining([expect.objectContaining({ name: "stream", status: "unsupported" })]));
    expect(await privateEntries("codex")).not.toHaveProperty("stream");
  });

  test("refuses to sync two agents into the same private file, and recognizes an already shared path", async () => {
    await writeShared({ tools: stdio });
    config.agents.claude.mcp_path = config.agents.pi.mcp_path;
    expect(await syncMcp(config, store, { agent: "pi" })).toMatchObject([{ status: "conflict" }]);
    await expect(fs.stat(config.agents.pi.mcp_path!)).rejects.toMatchObject({ code: "ENOENT" });
    config.agents.pi.mcp_path = shared;
    expect(await syncMcp(config, store, { agent: "pi" })).toMatchObject([{ name: "tools", status: "native" }]);
    expect((await readMcpFile(shared)).entries).toEqual({ tools: stdio });
  });

  test("keeps JSONC comments and unrelated OpenCode v2 configuration", async () => {
    await writeShared({ tools: stdio });
    const target = config.agents.opencode.mcp_path!;
    await fs.mkdir(path.dirname(target));
    await fs.writeFile(target, '{\n  // existing comment\n  "mcp": { "timeout": 12, "servers": {} },\n  "theme": "dark",\n}\n');
    await syncMcp(config, store, { agent: "opencode" });
    expect(await fs.readFile(target, "utf8")).toContain("// existing comment");
    expect(await privateEntries("opencode")).toHaveProperty("tools");
    expect(await fs.readFile(target, "utf8")).toContain('"timeout": 12');
  });
});
