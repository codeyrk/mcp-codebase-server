// src/indexer/index-runner.ts
// Run with: REPO_PATH=/path/to/repo npm run index
// Walks the monorepo, scrubs secrets, indexes all C++ files into SQLite.

import { readdirSync, statSync } from "fs";
import { join, extname } from "path";
import { CppIndexer } from "./cpp-indexer.js";
import { CmakeParser } from "./cmake-parser.js";
import { IncludeGraph } from "./include-graph.js";
import { loadConfig } from "../config/config.js";

const CPP_EXTENSIONS = new Set([".cpp", ".cc", ".cxx", ".c", ".h", ".hpp", ".hxx"]);
const SKIP_DIRS = new Set(["node_modules", ".git", "build", "dist", "cmake-build-debug",
  "cmake-build-release", ".clangd", "__pycache__", ".cache"]);

function* walkFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) yield* walkFiles(full);
    else if (CPP_EXTENSIONS.has(extname(entry).toLowerCase())) yield full;
  }
}

async function main() {
  const config = loadConfig();
  console.log(`\n🔍 Indexing: ${config.repoPath}`);
  console.log(`📦 Index DB: ${config.indexDbPath}\n`);

  const indexer = new CppIndexer(config.indexDbPath, config.repoPath);
  const start = Date.now();

  let filesIndexed = 0;
  let symbolsFound = 0;
  let secretsRedacted = 0;
  const errors: string[] = [];

  for (const filePath of walkFiles(config.repoPath)) {
    try {
      const result = await indexer.indexFile(filePath);
      filesIndexed++;
      symbolsFound += result.symbols.length;
      secretsRedacted += result.secretsRedacted;

      if (result.secretsRedacted > 0) {
        const rel = filePath.replace(config.repoPath + "/", "");
        console.log(`  🔒 Redacted ${result.secretsRedacted} secret(s) in: ${rel}`);
      }

      if (filesIndexed % 100 === 0) {
        process.stdout.write(`  ⏳ ${filesIndexed} files...`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${filePath}: ${msg}`);
    }
  }

  const duration = ((Date.now() - start) / 1000).toFixed(1);

  console.log(`\n✅ Indexing complete in ${duration}s`);
  console.log(`   Files indexed:    ${filesIndexed}`);
  console.log(`   Symbols found:    ${symbolsFound}`);
  console.log(`   Secrets redacted: ${secretsRedacted}`);

  if (errors.length > 0) {
    console.log(`\n⚠️  ${errors.length} errors:`);
    errors.slice(0, 10).forEach((e) => console.log(`   ${e}`));
  }

  if (secretsRedacted > 0) {
    console.log(`\n🔐 Security note: ${secretsRedacted} secret occurrences were redacted before indexing.`);
    console.log(`   Review the known secrets list and consider rotating production credentials.`);
  }

  // ── Phase 2a: CMake target graph ─────────────────────────────────────────
  console.log(`\n🏗️  Parsing CMake target graph...`);
  const cmakeParser = new CmakeParser(config.indexDbPath, config.repoPath);
  const cmakeResult = cmakeParser.parseRepo();
  console.log(`   CMake targets found: ${cmakeResult.targetsFound}`);
  console.log(`   CMake files scanned: ${cmakeResult.filesScanned}`);

  // ── Phase 2b: Include dependency graph ───────────────────────────────────
  console.log(`\n🔗  Building include graph...`);
  const includeGraph = new IncludeGraph(config.indexDbPath);
  const graphResult = includeGraph.buildGraph();
  console.log(`   Internal include edges: ${graphResult.internalEdges}`);
  console.log(`   Files processed:        ${graphResult.filesProcessed}`);
}

main().catch((err) => { console.error("Index runner failed:", err); process.exit(1); });
