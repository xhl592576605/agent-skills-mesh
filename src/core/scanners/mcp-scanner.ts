import fs from "node:fs/promises";
import path from "node:path";
import type { AppConfig, SourceConfig } from "../models/config.js";
import type { McpCandidate } from "../models/mcp.js";
import { readMcpFile } from "../storage/mcp-config-store.js";
import { normalizeMcp, validMcpName } from "../services/mcp-adapter.js";
import { pathExists } from "../../utils/fs.js";
import { resolveConfiguredPath } from "../../utils/path.js";

export interface McpSourceScan {
  candidates: McpCandidate[];
  issues: string[];
}

async function sourceFiles(source: SourceConfig): Promise<string[]> {
  const root = resolveConfiguredPath(source.path);
  if (!(await pathExists(root))) return [];
  if (source.type === "mcp-file") return [root];
  if (source.type === "agent-dir" || source.type === "global-dir") return [];
  const files = ["mcp.json", ".mcp.json", ".agents/mcp.json", "mcp/mcp.json"].map((relative) => path.join(root, relative));
  // 常见的多插件 Git 仓库；限定深度，避免读取依赖、示例或缓存里的任意 JSON。
  const plugins = path.join(root, "plugins");
  if (await pathExists(plugins) && (await fs.stat(plugins)).isDirectory()) {
    for (const entry of await fs.readdir(plugins, { withFileTypes: true })) {
      if (entry.isDirectory()) files.push(path.join(plugins, entry.name, "mcp.json"), path.join(plugins, entry.name, ".mcp.json"));
    }
  }
  // PI-Desktop / MiniCode 的独立 server JSON，只扫描约定目录的直接子文件。
  const serverDirs = [path.join(root, "servers"), path.join(root, ".agents", "servers")];
  if (path.basename(root) === "servers") serverDirs.push(root);
  for (const directory of serverDirs) {
    if (!(await pathExists(directory)) || !(await fs.stat(directory)).isDirectory()) continue;
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isFile() && path.extname(entry.name).toLowerCase() === ".json") files.push(path.join(directory, entry.name));
    }
  }
  const existing = await Promise.all([...new Set(files)].map(async (file) => await pathExists(file) ? file : undefined));
  return existing.filter((file): file is string => file !== undefined);
}

/** 来源扫描只读取配置；不连接或启动 MCP Server。 */
export async function scanMcpSources(config: AppConfig): Promise<McpSourceScan> {
  const candidates: McpCandidate[] = [];
  const issues: string[] = [];
  for (const source of config.sources.filter((item) => item.enabled)) {
    try {
      for (const file of await sourceFiles(source)) {
        try {
          const document = await readMcpFile(file);
          for (const [name, raw] of Object.entries(document.entries)) {
            try {
              if (!validMcpName(name)) throw new Error("Invalid MCP server name");
              candidates.push({ name, sourceId: source.id, file, definition: normalizeMcp(raw, document.client) });
            } catch (error) {
              issues.push(`${source.id}/${name}: ${(error as Error).message}`);
            }
          }
        } catch (error) {
          issues.push(`${source.id}: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      issues.push(`${source.id}: ${(error as Error).message}`);
    }
  }
  return { candidates, issues };
}
