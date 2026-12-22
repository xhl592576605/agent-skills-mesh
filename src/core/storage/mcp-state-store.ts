import fs from "node:fs/promises";
import path from "node:path";
import { atomicWriteFile, ensureDir, pathExists } from "../../utils/fs.js";
import { getAsmHome } from "../../utils/path.js";
import type { McpState } from "../models/mcp.js";

export class McpStateStore {
  readonly statePath: string;

  constructor(home = getAsmHome()) {
    this.statePath = path.join(home, "mcp-state.json");
  }

  /** 同一个 ASM home 下串行化配置和所有权记录的变更。 */
  async withLock<T>(operation: () => Promise<T>): Promise<T> {
    await ensureDir(path.dirname(this.statePath));
    const lockPath = `${this.statePath}.lock`;
    const lock = await fs.open(lockPath, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error(`MCP operation already in progress (lock: ${lockPath})`);
      throw error;
    });
    try {
      await lock.writeFile(String(process.pid));
      return await operation();
    } finally {
      await lock.close();
      await fs.unlink(lockPath);
    }
  }

  async read(): Promise<McpState> {
    if (!(await pathExists(this.statePath))) return { version: 1, bindings: {}, agents: {} };
    const state = JSON.parse(await fs.readFile(this.statePath, "utf8")) as McpState;
    if (state.version !== 1 || !state.bindings || !state.agents) throw new Error("Invalid MCP state");
    return state;
  }

  async write(state: McpState): Promise<void> {
    await atomicWriteFile(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
  }
}
