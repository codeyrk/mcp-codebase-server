// scripts/verify-include-graph.ts
// Quick smoke-test for the IncludeGraph class.
// Run: REPO_PATH=.../adserver npx tsx scripts/verify-include-graph.ts

import { IncludeGraph } from "../src/indexer/include-graph.js";
import { loadConfig } from "../src/config/config.js";

const config = loadConfig();
const g = new IncludeGraph(config.indexDbPath);

// ── Test 1: forward deps ─────────────────────────────────────────────────
const file1 = "src/DSPStrategyBroker.hpp";
const fwd = g.getForwardDeps(file1);
console.log(`\n✅ Test 1 — Forward deps of ${file1}`);
console.log(`   Includes ${fwd.length} repo files:`);
fwd.forEach(f => console.log(`     -> ${f}`));

// ── Test 2: reverse deps (direct) ───────────────────────────────────────
const file2 = "src/adcore/BannerRequest.hpp";
const rev = g.getReverseDeps(file2);
console.log(`\n✅ Test 2 — Who directly includes ${file2}?`);
console.log(`   ${rev.length} direct includers (first 6):`);
rev.slice(0, 6).forEach(f => console.log(`     <- ${f}`));

// ── Test 3: transitive blast radius (wide header) ────────────────────────
const file3 = "src/core/TextLoggerInlet.hpp";
const blast3 = g.getTransitiveReverseDeps(file3);
console.log(`\n✅ Test 3 — Blast radius of ${file3}`);
console.log(`   Transitively impacted: ${blast3.length} files`);
console.log(`   Sample: ${blast3.slice(0, 4).join(", ")}`);

// ── Test 4: blast radius (narrow / leaf header) ──────────────────────────
const file4 = "lib/http-parser/http_parser.h";
const blast4 = g.getTransitiveReverseDeps(file4);
console.log(`\n✅ Test 4 — Blast radius of ${file4}`);
console.log(`   Transitively impacted: ${blast4.length} files`);
blast4.slice(0, 6).forEach(f => console.log(`     <- ${f}`));

// ── Test 5: file with no reverse deps (top-level .cpp) ──────────────────
const file5 = "src/BusinessObjectsLoadManager.cpp";
const blast5 = g.getTransitiveReverseDeps(file5);
console.log(`\n✅ Test 5 — Blast radius of ${file5} (a .cpp — should be 0)`);
console.log(`   Transitively impacted: ${blast5.length} files`);

// ── Stats ────────────────────────────────────────────────────────────────
console.log(`\n📊 Stats:`, g.getStats());
console.log();
