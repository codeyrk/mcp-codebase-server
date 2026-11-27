// src/config/config.ts
// All configuration loaded from environment variables or config file.
// Never hardcode paths, credentials, or secrets here.

import { z } from "zod";
import { readFileSync, existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const ConfigSchema = z.object({
  // Repo
  repoPath: z.string().min(1, "REPO_PATH must be set to your monorepo root"),
  repoName: z.string().default("monorepo"),

  // Server
  serverName: z.string().default("mcp-codebase-server"),
  serverVersion: z.string().default("0.1.0"),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),

  // Index storage (SQLite, lives on host)
  indexDbPath: z.string().default(() => join(homedir(), ".mcp-server", "index.db")),

  // Audit log directory
  auditLogDir: z.string().default(() => join(homedir(), ".mcp-server", "audit")),

  // LDAP (optional — degrades gracefully if not configured)
  ldapUrl: z.string().optional(),
  ldapBaseDn: z.string().optional(),
  ldapBindDn: z.string().optional(),
  ldapBindPassword: z.string().optional(),

  // Docker integration (for build/test execution)
  dockerEnabled: z.boolean().default(true),
  // Full path to docker binary — needed when MCP is launched by Claude Desktop
  // which uses a stripped PATH that may not include /opt/homebrew/bin
  dockerBin: z.string().default("docker"),
  dockerContainerName: z.string().default("build-env"),
  // Path to compile_commands.json *inside* the container (clang-tidy needs it)
  compileCommandsPath: z.string().default("/build/compile_commands.json"),
  // Path where the repo is mounted *inside* the container (used to strip container-absolute paths)
  containerRepoPath: z.string().default("/repo"),
  // clang-tidy binary path inside container — use full path if not on container PATH
  clangTidyBin: z.string().default("clang-tidy"),
  // clang-format binary on the HOST (not in Docker — format check runs locally)
  clangFormatBin: z.string().default("clang-format"),

  // Local LLM (optional — features degrade gracefully if not available)
  ollamaUrl: z.string().default("http://localhost:11434"),
  ollamaModel: z.string().default("qwen2.5-coder:7b"),
  ollamaEnabled: z.boolean().default(false), // off until team decides

  // Secret scanning
  gitleaksEnabled: z.boolean().default(true),
  gitleaksConfigPath: z.string().default(".gitleaks.toml"),
});

export type Config = z.infer<typeof ConfigSchema>;

function loadConfigFile(): Partial<Record<string, string>> {
  const configPath = join(homedir(), ".mcp-server", "config.json");
  if (existsSync(configPath)) {
    try {
      return JSON.parse(readFileSync(configPath, "utf-8"));
    } catch {
      console.warn(`[config] Could not parse ${configPath}, using env vars only`);
    }
  }
  return {};
}

export function loadConfig(): Config {
  const fileConfig = loadConfigFile();

  const raw = {
    repoPath: process.env.REPO_PATH ?? fileConfig.repoPath,
    repoName: process.env.REPO_NAME ?? fileConfig.repoName,
    logLevel: process.env.LOG_LEVEL ?? fileConfig.logLevel,
    indexDbPath: process.env.INDEX_DB_PATH ?? fileConfig.indexDbPath,
    auditLogDir: process.env.AUDIT_LOG_DIR ?? fileConfig.auditLogDir,
    ldapUrl: process.env.LDAP_URL ?? fileConfig.ldapUrl,
    ldapBaseDn: process.env.LDAP_BASE_DN ?? fileConfig.ldapBaseDn,
    ldapBindDn: process.env.LDAP_BIND_DN ?? fileConfig.ldapBindDn,
    ldapBindPassword: process.env.LDAP_BIND_PASSWORD ?? fileConfig.ldapBindPassword,
    dockerEnabled: process.env.DOCKER_ENABLED !== "false",
    dockerBin: process.env.DOCKER_BIN ?? fileConfig.dockerBin,
    dockerContainerName: process.env.DOCKER_CONTAINER ?? fileConfig.dockerContainerName,
    compileCommandsPath: process.env.COMPILE_COMMANDS_PATH ?? fileConfig.compileCommandsPath,
    containerRepoPath: process.env.CONTAINER_REPO_PATH ?? fileConfig.containerRepoPath,
    clangTidyBin: process.env.CLANG_TIDY_BIN ?? fileConfig.clangTidyBin,
    clangFormatBin: process.env.CLANG_FORMAT_BIN ?? fileConfig.clangFormatBin,
    ollamaUrl: process.env.OLLAMA_URL ?? fileConfig.ollamaUrl,
    ollamaModel: process.env.OLLAMA_MODEL ?? fileConfig.ollamaModel,
    ollamaEnabled: (process.env.OLLAMA_ENABLED ?? fileConfig.ollamaEnabled) === "true",
    gitleaksEnabled: process.env.GITLEAKS_ENABLED !== "false",
    gitleaksConfigPath: process.env.GITLEAKS_CONFIG ?? fileConfig.gitleaksConfigPath,
  };

  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  • ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`[config] Invalid configuration:\n${issues}\n\nSet REPO_PATH to your monorepo root to get started.`);
  }

  return result.data;
}
