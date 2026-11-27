// scripts/test-ref-resolve.ts — quick test of bare-branch-name resolution
import { CppIndexer } from "../src/indexer/cpp-indexer.js";
import { IncludeGraph } from "../src/indexer/include-graph.js";
import { CmakeParser } from "../src/indexer/cmake-parser.js";
import { AuditLogger } from "../src/audit/audit-logger.js";
import { diffReview } from "../src/tools/diff-review.js";
import { loadConfig } from "../src/config/config.js";

const config = loadConfig();
const indexer      = new CppIndexer(config.indexDbPath, config.repoPath);
const includeGraph = new IncludeGraph(config.indexDbPath);
const cmake        = new CmakeParser(config.indexDbPath, config.repoPath);
const audit        = new AuditLogger(config.auditLogDir, "test");

// ── Test: bare name that was failing before the fix ───────────────────────
console.log("Testing bare branch name (no origin/ prefix) ...\n");
const r = await diffReview(
  { branch: "feature/PC-101-Servers-keep-storing-outdated-objects", baseBranch: "develop" },
  indexer, includeGraph, cmake, audit, config.repoPath
) as Record<string, unknown>;

if (r["error"]) {
  console.error("FAIL — error:", r["error"]);
  process.exit(1);
}

const q = r["query"] as Record<string, unknown>;
console.log("input branch    :", q["branch"]);
console.log("resolvedBranch  :", q["resolvedBranch"]);
console.log("resolvedBase    :", q["resolvedBase"]);
console.log("mergeBase       :", q["mergeBase"]);
console.log("changedFileCount:", r["changedFileCount"]);
console.log("cppFileCount    :", r["cppFileCount"]);
console.log("riskLevel       :", r["riskLevel"]);
console.log("summary         :", r["summary"]);
console.log("\n✅  Bare branch name resolved and diff worked.");
