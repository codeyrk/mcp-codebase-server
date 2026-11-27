// src/index.ts — MCP Server entry point
// Wires: config → identity → indexer → audit → tools → stdio transport

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { loadConfig } from "./config/config.js";
import { AuditLogger } from "./audit/audit-logger.js";
import { CppIndexer } from "./indexer/cpp-indexer.js";
import { IncludeGraph } from "./indexer/include-graph.js";
import { CmakeParser } from "./indexer/cmake-parser.js";
import { resolveDeveloperIdentity } from "./security/ldap-identity.js";
import { validateOutput } from "./security/output-validator.js";

import { searchCode, SearchCodeSchema } from "./tools/search-code.js";
import { getSymbol, GetSymbolSchema } from "./tools/get-symbol.js";
import { explainFile, ExplainFileSchema } from "./tools/explain-file.js";
import { indexStats, IndexStatsSchema } from "./tools/index-stats.js";
import { blastRadius, BlastRadiusSchema } from "./tools/blast-radius.js";
import { diffReview, DiffReviewSchema } from "./tools/diff-review.js";
import { runLinter, RunLinterSchema } from "./tools/run-linter.js";
import { formatCheck, FormatCheckSchema } from "./tools/format-check.js";

// Minimal Zod → JSON Schema converter (no extra deps)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function zodTypeToJsonSchema(field: any): Record<string, unknown> {
  const typeName: string = field._def?.typeName ?? "";
  switch (typeName) {
    case "ZodString":  return { type: "string" };
    case "ZodNumber":  return { type: "number" };
    case "ZodBoolean": return { type: "boolean" };
    case "ZodEnum":    return { type: "string", enum: field._def.values };
    case "ZodArray":   return { type: "array", items: zodTypeToJsonSchema(field._def.type) };
    case "ZodOptional":
    case "ZodDefault": return zodTypeToJsonSchema(field._def.innerType ?? field._def.type);
    default:           return { type: "string" };
  }
}

function toJsonSchema(shape: Record<string, { description?: string; _def: { typeName: string } }>): object {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(shape)) {
    const typeName = field._def.typeName;
    const prop: Record<string, unknown> = {
      description: field.description ?? key,
      ...zodTypeToJsonSchema(field),
    };
    properties[key] = prop;
    if (typeName !== "ZodOptional" && typeName !== "ZodDefault") required.push(key);
  }
  return { type: "object", properties, required };
}

const TOOLS = [
  {
    name: "search_code",
    description: "Search the C++ codebase by symbol name, concept, or keyword. Returns structured symbol metadata — never raw code. Use to find functions, classes, methods, or files.",
    schema: SearchCodeSchema,
  },
  {
    name: "get_symbol",
    description: "Full structural profile of a C++ symbol: signature, location, includes, sibling symbols, complexity. Never returns raw source code.",
    schema: GetSymbolSchema,
  },
  {
    name: "explain_file",
    description: "Structural role of a C++ source file: all symbols it defines, #include dependencies, git change history, inferred architectural role. Never returns file contents.",
    schema: ExplainFileSchema,
  },
  {
    name: "index_stats",
    description: "Returns index health: total symbols indexed, total files, and whether the index needs to be rebuilt. Call this first if results seem incomplete.",
    schema: IndexStatsSchema,
  },
  {
    name: "blast_radius",
    description: "Impact analysis: given a file path or symbol name, returns all files that would need recompilation, which CMake build targets are affected, risk level (low/medium/high/critical), and which test suites to run. Essential before committing changes to shared headers or core utilities.",
    schema: BlastRadiusSchema,
  },
  {
    name: "diff_review",
    description: "Branch diff analysis: given a branch name, returns changed C++ files with their symbols, aggregate blast radius across all changes, risk level, and which test suites to run. Use this before code review or merging to understand the full impact of a branch.",
    schema: DiffReviewSchema,
  },
  {
    name: "run_linter",
    description: "Run clang-tidy on specific C++ files inside the build container. Returns structured findings (file, line, severity, rule, message) — never raw code. Pass files from diff_review or blast_radius output. Requires Docker container to be running.",
    schema: RunLinterSchema,
  },
  {
    name: "format_check",
    description: "Check C++ files against the repo's clang-format style rules. Returns structured violations (file, line, col) — never raw diffs or reformatted code. Pass files from diff_review output to ensure formatting is clean before merge. Runs on the host (no Docker needed).",
    schema: FormatCheckSchema,
  },
];

async function main() {
  // ── 1. Config ─────────────────────────────────────────────────────────────
  const config = loadConfig();

  // ── 2. Identity (LDAP → OS fallback) ─────────────────────────────────────
  const identity = await resolveDeveloperIdentity(
    config.ldapUrl, config.ldapBaseDn, config.ldapBindDn, config.ldapBindPassword
  );
  if (identity.degraded) {
    console.error(`[identity] ⚠  Degraded mode — LDAP unavailable. Logging as: ${identity.uid}`);
  } else {
    console.error(`[identity] Authenticated: ${identity.uid} (${identity.source})`);
  }

  // ── 3. Audit logger ───────────────────────────────────────────────────────
  const audit = new AuditLogger(config.auditLogDir, identity.uid);

  // ── 4. C++ indexer + Phase 2 graph services ───────────────────────────────
  const indexer = new CppIndexer(config.indexDbPath, config.repoPath);
  const includeGraph = new IncludeGraph(config.indexDbPath);
  const cmake = new CmakeParser(config.indexDbPath, config.repoPath);
  const stats = indexer.getStats();
  console.error(`[indexer] ${stats.totalSymbols} symbols / ${stats.totalFiles} files / ${stats.totalCmakeTargets} cmake targets / ${stats.totalIncludeEdges} include edges`);
  if (stats.totalSymbols === 0) {
    console.error(`[indexer] ⚠  Empty index. Run: REPO_PATH=${config.repoPath} npm run index`);
  }

  // ── 5. MCP server ─────────────────────────────────────────────────────────
  const server = new Server(
    { name: config.serverName, version: config.serverVersion },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: toJsonSchema(t.schema.shape as Record<string, { description?: string; _def: { typeName: string } }>),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    try {
      let result: object;

      switch (name) {
        case "search_code":  result = await searchCode(SearchCodeSchema.parse(args), indexer, audit); break;
        case "get_symbol":   result = await getSymbol(GetSymbolSchema.parse(args), indexer, audit); break;
        case "explain_file": result = await explainFile(ExplainFileSchema.parse(args), indexer, audit, config.repoPath); break;
        case "index_stats":  result = await indexStats(IndexStatsSchema.parse(args), indexer, audit); break;
        case "blast_radius": result = await blastRadius(BlastRadiusSchema.parse(args), indexer, includeGraph, cmake, audit); break;
        case "diff_review":  result = await diffReview(DiffReviewSchema.parse(args), indexer, includeGraph, cmake, audit, config.repoPath); break;
        case "run_linter":   result = await runLinter(RunLinterSchema.parse(args), audit, config); break;
        case "format_check": result = await formatCheck(FormatCheckSchema.parse(args), audit, config); break;
        default: throw new Error(`Unknown tool: ${name}`);
      }

      // 🔒 Final output validation — defence in depth
      const resultStr = JSON.stringify(result, null, 2);
      const validation = validateOutput(resultStr);
      if (!validation.safe) {
        console.error(`[security] Output blocked — leaked pattern(s): ${validation.violations.join(", ")}`);
        throw new Error("Response blocked by output validator — potential secret leak detected");
      }

      return { content: [{ type: "text", text: resultStr }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
    }
  });

  // ── 6. stdio transport ────────────────────────────────────────────────────
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[server] ${config.serverName} v${config.serverVersion} ready`);
  console.error(`[server] Repo: ${config.repoPath}`);
  console.error(`[server] Audit: ${config.auditLogDir}`);
}

main().catch((err) => { console.error("[fatal]", err); process.exit(1); });
