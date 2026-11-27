// scripts/verify-format-check.ts
// Smoke-tests for format_check: graceful degradation (no binary) + live run if available.
// Run with: npx tsx --env-file=.env scripts/verify-format-check.ts

import { AuditLogger } from "../src/audit/audit-logger.js";
import { formatCheck } from "../src/tools/format-check.js";
import { loadConfig } from "../src/config/config.js";

const config = loadConfig();
const audit  = new AuditLogger(config.auditLogDir, "verify-format");

console.log("clang-format bin:", config.clangFormatBin);
console.log("repo path       :", config.repoPath);
console.log();

// ── Test 1: graceful degradation when binary is a fake path ───────────────────
console.log("=== Test 1: Graceful degradation (fake binary) ===\n");

// audit.timed() unwraps { result, filesAccessed, resultCount } and returns result directly
const r1 = await formatCheck(
  { files: ["src/XMLDaemonApp.cpp"] },
  audit,
  { ...config, clangFormatBin: "/no/such/clang-format" }
) as Record<string, unknown>;

console.log("available :", r1["available"]);   // should be false
console.log("reason    :", r1["reason"]);
console.log("installHint:\n", r1["installHint"]);
console.log();

// ── Test 2: live run (only if clang-format is actually installed) ─────────────
console.log("=== Test 2: Live run (skipped if binary absent) ===\n");

const r2 = await formatCheck(
  {
    files: [
      "src/XMLDaemonApp.hpp",
      "src/XMLDaemonApp.cpp",
    ],
    maxViolationsPerFile: 10,
  },
  audit,
  config
) as Record<string, unknown>;

console.log("available           :", r2["available"]);

if (r2["available"]) {
  console.log("styleFile           :", r2["styleFile"]);
  console.log("filesChecked        :", r2["filesChecked"]);
  console.log("filesWithViolations :", r2["filesWithViolations"]);
  console.log("totalViolations     :", r2["totalViolations"]);
  console.log("summary             :", r2["summary"]);

  const fileResults = r2["fileResults"] as Array<Record<string, unknown>>;
  if (fileResults?.length) {
    console.log("\nPer-file results:");
    for (const fr of fileResults) {
      console.log(`  ${fr["file"]}: needsFormatting=${fr["needsFormatting"]} (${fr["violationCount"]} violations)`);
    }
  }

  const violations = r2["violations"] as Array<Record<string, unknown>>;
  if (violations?.length) {
    console.log(`\nFirst 5 violations:`);
    for (const v of violations.slice(0, 5)) {
      console.log(`  [${v["severity"]}] ${v["file"]}:${v["line"]}:${v["col"]}  ${v["rule"]}`);
      console.log(`           ${v["message"]}`);
    }
  }

  const skipped = r2["skippedFiles"] as unknown[];
  if (skipped?.length) {
    console.log("\nskippedFiles:", skipped);
  }
} else {
  console.log("reason:", r2["reason"]);
  console.log("installHint:\n", r2["installHint"]);
}

console.log("\n✅  format_check verification complete.");
