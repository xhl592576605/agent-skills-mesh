import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parseDocument } from "yaml";
import { applyEdits, modify, parse as parseJsonc, type ParseError } from "jsonc-parser";
import JSON5 from "json5";
import { ensureDir, pathExists } from "../../utils/fs.js";

export type McpEntry = Record<string, unknown>;
export type McpEntries = Record<string, unknown>;
export type McpClient = "shared" | "claude" | "codex" | "pi" | "gemini" | "opencode" | "openclaw" | "hermes";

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

/** 读取原始配置并仅修改指定 MCP 条目。保留其它配置，解析失败时拒绝写入。 */
export async function readMcpFile(filePath: string, client?: McpClient): Promise<McpConfigFile> {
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
      // 避免覆盖扫描后被其它进程修改的文件；新文件和临时文件均以私有权限创建。
      const current = await pathExists(target) ? await fs.readFile(target, "utf8") : undefined;
      if (current !== original) throw new Error(`MCP configuration changed during operation: ${filePath}`);
      await ensureDir(path.dirname(target));
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, next, { encoding: "utf8", mode: 0o600, flag: "wx" });
        await fs.rename(temporary, target);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    }
  };
}
