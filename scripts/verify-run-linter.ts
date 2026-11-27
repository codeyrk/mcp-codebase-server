// scripts/verify-run-linter.ts
// Smoke tests for the run_linter tool.
// Run with: REPO_PATH=... npx tsx scripts/verify-run-linter.ts

import { AuditLogger } from "../src/audit/audit-logger.js";
import { runLinter } from "../src/tools/run-linter.js";
import { loadConfig } from "../src/config/config.js";

const config = loadConfig();
const audit  = new AuditLogger(config.auditLogDir, "verify-script");

// ── Test 1: Docker disabled → graceful degradation ────────────────────────
console.log("=== Test 1: Docker disabled (graceful degradation) ===\n");
const r1 = await runLinter(
  { files: ["src/adcore/LookupPolicy.hpp"] },
  audit,
  { ...config, dockerEnabled: false }
) as Record<string, unknown>;
console.log("available:", r1["available"]);
console.log("reason   :", r1["reason"]);
console.assert(r1["available"] === false, "should be unavailable");

// ── Test 2: Container not running → graceful degradation ─────────────────
console.log("\n=== Test 2: Container not found (graceful degradation) ===\n");
const r2 = await runLinter(
  { files: ["src/adcore/LookupPolicy.hpp"] },
  audit,
  { ...config, dockerEnabled: true, dockerContainerName: "nonexistent-container-xyz" }
) as Record<string, unknown>;
console.log("available:", r2["available"]);
console.log("reason   :", r2["reason"]);
console.assert(r2["available"] === false, "should be unavailable");

// ── Test 3: Real Docker run (only if container is running) ────────────────
console.log("\n=== Test 3: Real Docker run (skipped if container not running) ===\n");

// Check if the configured container is actually running
import { execFile } from "child_process";
import { promisify } from "util";
const execFileAsync = promisify(execFile);

let containerRunning = false;
try {
  const { stdout } = await execFileAsync("docker", [
    "inspect", "--format={{.State.Running}}", config.dockerContainerName,
  ]);
  containerRunning = stdout.trim() === "true";
} catch { /* docker not available */ }

if (containerRunning) {
  const r3 = await runLinter(
    { files: ["src/adcore/LookupPolicy.hpp"], maxFindingsPerFile: 5 },
    audit,
    config
  ) as Record<string, unknown>;
  console.log("available    :", r3["available"]);
  console.log("filesLinted  :", r3["filesLinted"]);
  console.log("totalFindings:", r3["totalFindings"]);
  console.log("summary      :", r3["summary"]);
  const findings = r3["findings"] as Array<Record<string, unknown>>;
  if (findings?.length > 0) {
    console.log("First finding:", JSON.stringify(findings[0], null, 2));
  }
} else {
  console.log(`Container '${config.dockerContainerName}' is not running — skipping live lint test.`);
  console.log("To test live linting: start your build container and re-run this script.");
}

console.log("\n✅  run_linter smoke tests complete.");
