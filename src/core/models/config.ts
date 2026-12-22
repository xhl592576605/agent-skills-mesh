export type SourceType = "git-repo" | "local-dir" | "single-skill" | "global-dir" | "agent-dir" | "mcp-file";

export interface SourceConfig {
  id: string;
  name: string;
  type: SourceType;
  path: string;
  enabled: boolean;
  readonly?: boolean;
  url?: string;
  branch?: string;
}

export interface AgentConfig {
  name: string;
  enabled: boolean;
  skills_dir: string;
  mcp_strategy?: "native" | "sync";
  mcp_path?: string;
}

export interface AppConfig {
  version: 1;
  settings: {
    install_strategy: "symlink";
    default_agent: string;
    auto_refresh_on_start: boolean;
    language: "auto" | "zh-CN" | "en";
  };
  paths: {
    home: string;
    repos: string;
    local: string;
    cache: string;
    skills: string;
    mcp?: string;
    mcp_servers_dir?: string;
  };
  sources: SourceConfig[];
  agents: Record<string, AgentConfig>;
}
