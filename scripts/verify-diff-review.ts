// scripts/verify-diff-review.ts
// Quick smoke-test for the diff_review tool.
// NOTE: audit.timed<T> unwraps the inner { result } field — the tool returns result directly.
// Run with: REPO_PATH=... npx tsx scripts/verify-diff-review.ts

import { CppIndexer } from "../src/indexer/cpp-indexer.js";
import { IncludeGraph } from "../src/indexer/include-graph.js";
import { CmakeParser } from "../src/indexer/cmake-parser.js";
import { AuditLogger } from "../src/audit/audit-logger.js";
import { diffReview } from "../src/tools/diff-review.js";
import { loadConfig } from "../src/config/config.js";

type DiffResult = Record<string, unknown>;
type BlastResult = Record<string, unknown>;

const config = loadConfig();
const indexer      = new CppIndexer(config.indexDbPath, config.repoPath);
const includeGraph = new IncludeGraph(config.indexDbPath);
const cmake        = new CmakeParser(config.indexDbPath, config.repoPath);
const audit        = new AuditLogger(config.auditLogDir, "verify-script");

// ── Test 1: bugfix branch vs develop ─────────────────────────────────────
console.log("=== Test 1: diff_review — bugfix/ADS-407-remove-old-logger vs develop ===\n");
const r1 = await diffReview(
  { branch: "origin/bugfix/ADS-407-remove-old-logger", baseBranch: "develop" },
  indexer, includeGraph, cmake, audit, config.repoPath
) as DiffResult;

console.log("summary         :", r1["summary"]);
console.log("changedFileCount:", r1["changedFileCount"]);
console.log("cppFileCount    :", r1["cppFileCount"]);
console.log("riskLevel       :", r1["riskLevel"]);
console.log("suggestedTests  :", r1["suggestedTestSuites"]);

const br1 = r1["aggregateBlastRadius"] as BlastResult | null;
if (br1) {
  console.log("  directIncluders  :", br1["directIncluders"]);
  console.log("  transitiveFiles  :", br1["transitiveFiles"]);
  const targets = br1["allImpactedTargets"] as string[];
  console.log("  impactedTargets  :", targets.slice(0, 8), targets.length > 8 ? `(+${targets.length - 8} more)` : "");
}
const files1 = r1["changedFiles"] as DiffResult[];
console.log("changedFiles    :");
for (const f of files1.slice(0, 6)) {
  console.log(`  [${f["status"]}] ${f["file"]}  (${f["symbolCount"]} symbols)`);
}

// ── Test 2: bigger feature branch ────────────────────────────────────────
console.log("\n=== Test 2: diff_review — feature/ADS-398-JSON-library-usage vs develop ===\n");
const r2 = await diffReview(
  { branch: "origin/feature/ADS-398-JSON-library-usage", baseBranch: "develop" },
  indexer, includeGraph, cmake, audit, config.repoPath
) as DiffResult;

console.log("summary         :", r2["summary"]);
console.log("changedFileCount:", r2["changedFileCount"]);
console.log("cppFileCount    :", r2["cppFileCount"]);
console.log("riskLevel       :", r2["riskLevel"]);
console.log("suggestedTests  :", r2["suggestedTestSuites"]);

const br2 = r2["aggregateBlastRadius"] as BlastResult | null;
if (br2) {
  const targets2 = br2["allImpactedTargets"] as string[];
  console.log("  transitiveFiles  :", br2["transitiveFiles"]);
  console.log("  impactedTargets  :", targets2.slice(0, 8), targets2.length > 8 ? `(+${targets2.length - 8} more)` : "");
}

// ── Test 3: Error path — non-existent branch ──────────────────────────────
console.log("\n=== Test 3: non-existent branch (error path) ===\n");
const r3 = await diffReview(
  { branch: "nonexistent/branch-does-not-exist" },
  indexer, includeGraph, cmake, audit, config.repoPath
) as DiffResult;
console.log("error:", r3["error"] ?? r3["message"]);

console.log("\n✅  diff_review smoke tests complete.");
