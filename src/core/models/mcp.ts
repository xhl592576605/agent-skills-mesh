export type McpTransport = "stdio" | "streamable-http" | "sse";

interface McpCommon {
  enabled?: boolean;
  description?: string;
  /** 每次请求的超时时间（秒），分发时按 Agent 的单位转换。 */
  timeout?: number;
}

export type McpDefinition = McpCommon & (
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { type: "streamable-http" | "sse"; url: string; headers?: Record<string, string> }
);

export interface McpCandidate {
  name: string;
  sourceId: string;
  file: string;
  definition: McpDefinition;
}

export interface McpBinding {
  sourceId: string;
  file: string;
  hash: string;
}

export interface McpState {
  version: 1;
  bindings: Record<string, McpBinding>;
  agents: Record<string, { path: string; entries: Record<string, string> }>;
}

export interface McpSyncResult {
  agentId: string;
  name: string;
  status: "add" | "update" | "remove" | "synced" | "native" | "external" | "conflict" | "unsupported";
  detail?: string;
}
