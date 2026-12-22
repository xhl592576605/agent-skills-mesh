import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parseDocument } from "yaml";
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser";
import JSON5 from "json5";
import { ensureDir, pathExists } from "../../utils/fs.js";
import { assertSafeSkillName } from "../../utils/safe-path.js";

export type McpEntry = Record<string, unknown>;
export type McpEntries = Record<string, unknown>;
export type McpClient = "shared" | "servers-dir" | "claude" | "codex" | "pi" | "gemini" | "opencode" | "openclaw" | "hermes";

export function validServerId(name: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || ["constructor", "prototype"].includes(name)) return false;
  try {
    assertSafeSkillName(name);
    return true;
  } catch {
    return false;
  }
}

export function asObject(value: unknown): McpEntry | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as McpEntry : undefined;
}

function objectAt(root: McpEntry, keys: string[]): McpEntry {
  let current = root;
  for (const key of keys) {
    if (!Object.hasOwn(current, key)) return {};
    const next = asObject(current[key]);
    if (!next) throw new Error(`MCP configuration node ${keys.join(".")} must be an object`);
    current = next;
  }
  return current;
}

/** Canonicalize missing files through their nearest existing parent (e.g. macOS /var → /private/var). */
export async function canonicalMcpPath(filePath: string): Promise<string> {
  if (await pathExists(filePath)) return fs.realpath(filePath);
  const parent = path.dirname(filePath);
  if (parent === filePath) throw new Error(`MCP configuration path is unreachable: ${filePath}`);
  return path.join(await canonicalMcpPath(parent), path.basename(filePath));
}

export interface McpConfigFile {
  path: string;
  entries: McpEntries;
  client: McpClient;
  hasSection: boolean;
  write(changes: ReadonlyMap<string, McpEntry | undefined>): Promise<void>;
}

/** 更新已扫描的文件；拒绝覆盖外部修改，凭据文件使用私有权限。 */
async function writeMcpConfigFile(target: string, original: string | undefined, next: string | undefined): Promise<void> {
  if (await pathExists(target)) {
    if ((await fs.lstat(target)).isSymbolicLink() || await fs.readFile(target, "utf8") !== original) throw new Error(`MCP configuration changed during operation: ${target}`);
  } else if (original !== undefined) throw new Error(`MCP configuration changed during operation: ${target}`);
  if (next === undefined) {
    if (original !== undefined) await fs.unlink(target);
    return;
  }
  await ensureDir(path.dirname(target));
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, next, { encoding: "utf8", mode: 0o600, flag: "wx" });
    // 新文件使用独占链接，避免其它进程在预检后创建文件时被重命名覆盖。
    if (original === undefined) await fs.link(temporary, target);
    else await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** 读取原始配置并仅修改指定 MCP 条目。保留其它配置，解析失败时拒绝写入。 */
export async function readMcpFile(filePath: string, client?: McpClient): Promise<McpConfigFile> {
  if (client === "servers-dir") return readMcpDirectory(filePath);
  const exists = await pathExists(filePath);
  // 保留已有 symlink 本身，写入其真实目标；断链和非法文件由 readFile/realpath 报错。
  const target = await canonicalMcpPath(path.resolve(filePath));
  const original = exists ? await fs.readFile(target, "utf8") : undefined;
  const extension = path.extname(filePath).toLowerCase();
  const format = extension === ".toml" ? "toml" : [".yaml", ".yml"].includes(extension) ? "yaml" : "json";
  const content = original ?? (format === "json" ? "{}\n" : "");
  let root: McpEntry;
  let json5 = false;
  try {
    let value: unknown;
    if (format === "toml") value = parseToml(content);
    else if (format === "yaml") {
      const doc = parseDocument(content);
      if (doc.errors.length) throw new Error("Invalid YAML");
      value = doc.toJS() ?? {};
    } else if (client && client !== "opencode" && client !== "openclaw") value = JSON.parse(content);
    else {
      const errors: ParseError[] = [];
      value = parseJsonc(content, errors, { allowTrailingComma: true });
      if (errors.length) {
        if (client === "opencode") throw new Error("Invalid JSONC");
        value = JSON5.parse(content);
        json5 = true;
      }
    }
    const object = asObject(value);
    if (!object) throw new Error("Expected an object");
    root = object;
  } catch {
    // 解析器的异常可能含配置原文（包括 token）。
    throw new Error(`Invalid MCP configuration: ${filePath}`);
  }

  if (!client && typeof root.id === "string" && validServerId(root.id) && typeof root.label === "string" && typeof root.transport === "string") {
    // PI-Desktop 单文件 MCP 来源。分发写入由 servers/ 目录管理，来源始终只读。
    return { path: target, client: "servers-dir", hasSection: true, entries: { [root.id]: root }, async write() { throw new Error("MCP source is read-only"); } };
  }
  const mcp = asObject(root.mcp);
  const detected = client ?? (
    Object.hasOwn(root, "mcp_servers") ? (format === "yaml" ? "hermes" : "codex") :
    Object.hasOwn(root, "mcpServers") ? (target.split(path.sep).includes(".gemini") ? "gemini" : "shared") :
    Object.hasOwn(root, "mcp") ? (path.basename(target) === "openclaw.json" ? "openclaw" : "opencode") :
    "shared"
  );
  const keys = detected === "codex" || detected === "hermes" ? ["mcp_servers"] :
    detected === "openclaw" ? ["mcp", "servers"] :
    detected === "opencode" ? (mcp && ((Object.hasOwn(mcp, "servers") && !asObject(mcp.servers)?.type) || typeof mcp.timeout === "number") ? ["mcp", "servers"] : ["mcp"]) :
    ["mcpServers"];
  const entries = objectAt(root, keys);

  return {
    path: target,
    entries,
    client: detected,
    hasSection: keys.length === 1 ? Object.hasOwn(root, keys[0]) : Boolean(mcp && Object.hasOwn(mcp, keys[1])),
    async write(changes) {
      if (!changes.size) return;
      let next: string;
      if (format === "yaml") {
        const doc = parseDocument(content);
        for (const [name, entry] of changes) {
          if (entry === undefined) doc.deleteIn([...keys, name]);
          else doc.setIn([...keys, name], entry);
        }
        next = doc.toString();
      } else if (format === "json" && !json5) {
        next = content;
        for (const [name, entry] of changes) {
          next = applyEdits(next, modify(next, [...keys, name], entry, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
        }
        if (!next.endsWith("\n")) next += "\n";
      } else {
        // TOML / JSON5 采用解析后的原对象，保留其它配置项及数据类型。
        let parent = root;
        for (const key of keys) {
          if (!Object.hasOwn(parent, key)) parent[key] = {};
          parent = asObject(parent[key])!;
        }
        for (const [name, entry] of changes) {
          if (entry === undefined) delete parent[name];
          else Object.defineProperty(parent, name, { value: entry, enumerable: true, writable: true, configurable: true });
        }
        next = format === "toml" ? stringifyToml(root) : JSON5.stringify(root, null, 2) + "\n";
      }
      await writeMcpConfigFile(target, original, next);
    }
  };
}

/** PI-Desktop / MiniCode: 每个 MCP 一个独立 JSON，按 id 管理，保留无关文件。 */
async function readMcpDirectory(directory: string): Promise<McpConfigFile> {
  const target = await canonicalMcpPath(path.resolve(directory));
  const entries: McpEntries = Object.create(null);
  const files = new Map<string, { path: string; original?: string; valid: boolean }>();
  const seen = new Set<string>();
  if (await pathExists(target)) {
    for (const file of await fs.readdir(target, { withFileTypes: true })) {
      if (path.extname(file.name).toLowerCase() !== ".json") continue;
      const filePath = path.join(target, file.name);
      const stem = path.basename(file.name, path.extname(file.name));
      const original = file.isFile() ? await fs.readFile(filePath, "utf8") : undefined;
      let entry: McpEntry | undefined;
      try {
        if (original !== undefined) entry = asObject(JSON.parse(original));
      } catch {
        // 未识别的 JSON（包括聚合配置）保留，仅在文件名冲突时阻止写入。
      }
      const valid = typeof entry?.id === "string" && validServerId(entry.id) && typeof entry.label === "string" && typeof entry.transport === "string";
      const name = valid ? entry!.id as string : stem;
      if (!validServerId(name)) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) throw new Error(`Duplicate MCP server id in ${directory}: ${name}`);
      seen.add(key);
      entries[name] = valid ? entry : {};
      files.set(name, { path: filePath, original, valid });
    }
  }
  return {
    path: target,
    client: "servers-dir",
    entries,
    hasSection: true,
    async write(changes) {
      const pending: Array<{ path: string; original?: string; next?: string }> = [];
      // 全部检查后再修改，避免文件名冲突或非法文件造成部分同步。
      for (const [name, entry] of changes) {
        if (!validServerId(name)) throw new Error(`Invalid individual MCP server id: ${name}`);
        const record = files.get(name);
        if (record && !record.valid) throw new Error(`Existing file is not an individual MCP definition: ${record.path}`);
        const file = record?.path ?? path.join(target, `${name}.json`);
        if (!record && await pathExists(file)) throw new Error(`Existing MCP file: ${file}`);
        if (entry && entry.id !== name) throw new Error(`MCP server id does not match file: ${name}`);
        pending.push({ path: file, original: record?.original, next: entry === undefined ? undefined : `${JSON.stringify(entry, null, 2)}\n` });
      }
      const applied: typeof pending = [];
      try {
        for (const file of pending) {
          await writeMcpConfigFile(file.path, file.original, file.next);
          applied.push(file);
        }
      } catch (error) {
        const failed: string[] = [];
        for (const file of applied.reverse()) {
          try { await writeMcpConfigFile(file.path, file.next, file.original); }
          catch { failed.push(file.path); }
        }
        if (failed.length) throw new Error(`MCP sync failed; could not restore ${failed.join(", ")}`);
        throw error;
      }
    }
  };
}
