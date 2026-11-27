// scripts/verify-run-linter-live.ts
// Live test against actual build container.
// Run with: REPO_PATH=... npx tsx scripts/verify-run-linter-live.ts

import { AuditLogger } from "../src/audit/audit-logger.js";
import { runLinter } from "../src/tools/run-linter.js";
import { loadConfig } from "../src/config/config.js";

const config = loadConfig();
const audit  = new AuditLogger(config.auditLogDir, "verify-live");

console.log("Container :", config.dockerContainerName);
console.log("clang-tidy:", config.clangTidyBin);
console.log("compile_db:", config.compileCommandsPath);
console.log("container path:", config.containerRepoPath);
console.log();

// ── Test: two files, specific checks that are known to produce warnings ───
console.log("=== Live lint: src/XMLDaemonApp.hpp + src/XMLDaemonApp.cpp ===\n");

const result = await runLinter(
  {
    files: ["src/XMLDaemonApp.hpp", "src/XMLDaemonApp.cpp"],
    checks: "modernize-use-nullptr,modernize-use-override",
    maxFindingsPerFile: 10,
  },
  audit,
  config
) as Record<string, unknown>;

console.log("available      :", result["available"]);
console.log("filesLinted    :", result["filesLinted"]);
console.log("totalFindings  :", result["totalFindings"]);
console.log("totalErrors    :", result["totalErrors"]);
console.log("totalWarnings  :", result["totalWarnings"]);
console.log("summary        :", result["summary"]);

const fileResults = result["fileResults"] as Array<Record<string, unknown>>;
console.log("\nPer-file results:");
for (const fr of fileResults) {
  console.log(`  ${fr["file"]}: ${fr["findingCount"]} findings (${fr["errors"]} errors, ${fr["warnings"]} warnings)`);
}

const findings = result["findings"] as Array<Record<string, unknown>>;
if (findings?.length > 0) {
  console.log(`\nFirst 5 findings:`);
  for (const f of findings.slice(0, 5)) {
    console.log(`  [${f["severity"]}] ${f["file"]}:${f["line"]}:${f["col"]}  ${f["rule"]}`);
    console.log(`           ${f["message"]}`);
  }
}

const lintErrors = result["lintErrors"] as unknown[];
if (lintErrors?.length > 0) {
  console.log("\nlintErrors:", lintErrors);
}

console.log("\n✅  Live run_linter test complete.");
