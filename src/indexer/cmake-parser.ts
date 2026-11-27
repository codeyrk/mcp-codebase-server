// src/indexer/cmake-parser.ts
// Parses CMakeLists.txt files to extract the CMake target dependency graph.
// INVARIANT: File contents are never stored. Only structural metadata (names, deps).

import { readFileSync, existsSync } from "fs";
import { join, relative, dirname } from "path";
import { readdirSync, statSync, mkdirSync } from "fs";
import Database from "better-sqlite3";

export interface CmakeTarget {
  name: string;
  type: "library" | "executable" | "interface" | "object";
  cmakeFile: string;    // relative to repoRoot
  dependencies: string[]; // direct link-time deps (filtered to plausible target names)
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", "build", "dist",
  "cmake-build-debug", "cmake-build-release", ".clangd",
  "__pycache__", ".cache",
]);

// Keywords that appear in target_link_libraries arg list but are not dep names
const LINK_VISIBILITY = new Set(["PUBLIC", "PRIVATE", "INTERFACE", "GENERAL", "DEBUG", "OPTIMIZED"]);

// System/external single-token deps to drop (keeps graph focused on project targets)
const SYSTEM_TOKENS = new Set([
  "gcov", "pthread", "z", "dl", "rt", "m", "stdc++", "c", "util",
  "snappy", "leveldb", "kpitracking",
]);

export class CmakeParser {
  private db: Database.Database;
  private repoRoot: string;

  constructor(dbPath: string, repoRoot: string) {
    this.repoRoot = repoRoot;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cmake_targets (
        name        TEXT PRIMARY KEY,
        type        TEXT NOT NULL,
        cmake_file  TEXT NOT NULL,
        dependencies TEXT NOT NULL DEFAULT '[]',
        indexed_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_cmake_name ON cmake_targets(name);
      CREATE INDEX IF NOT EXISTS idx_cmake_file ON cmake_targets(cmake_file);
    `);
  }

  /** Scan every CMakeLists.txt under repoRoot and populate cmake_targets table. */
  parseRepo(): { targetsFound: number; filesScanned: number } {
    // Wipe previous run
    this.db.prepare("DELETE FROM cmake_targets").run();

    // Phase 1 — collect targets and pending link-library assignments from every file
    const allTargets = new Map<string, CmakeTarget>();
    const allLinkOps: { targetName: string; deps: string[] }[] = [];
    const scanned: string[] = [];

    for (const absPath of this.walkCmakeFiles(this.repoRoot)) {
      scanned.push(absPath);
      const { targets, linkOps } = this.parseOneFile(absPath);
      for (const t of targets) allTargets.set(t.name, t);
      allLinkOps.push(...linkOps);
    }

    // Phase 2 — wire up deps to the targets we know about
    for (const { targetName, deps } of allLinkOps) {
      const t = allTargets.get(targetName);
      if (!t) continue;
      t.dependencies = [...new Set([...t.dependencies, ...deps])];
    }

    // Persist
    const insert = this.db.prepare(
      "INSERT OR REPLACE INTO cmake_targets (name, type, cmake_file, dependencies) VALUES (?, ?, ?, ?)"
    );
    const insertAll = this.db.transaction((targets: CmakeTarget[]) => {
      for (const t of targets) {
        insert.run(t.name, t.type, t.cmakeFile, JSON.stringify(t.dependencies));
      }
    });
    insertAll([...allTargets.values()]);

    return { targetsFound: allTargets.size, filesScanned: scanned.length };
  }

  getStats(): { totalCmakeTargets: number } {
    const c = (this.db.prepare("SELECT COUNT(*) as c FROM cmake_targets").get() as { c: number }).c;
    return { totalCmakeTargets: c };
  }

  /**
   * Find cmake target(s) that "own" a repo-relative file path.
   * Ownership = the target whose CMakeLists.txt directory is the longest
   * prefix of the file's directory (most-specific ancestor wins).
   */
  findTargetsForFile(filePath: string): string[] {
    const rows = this.db
      .prepare("SELECT name, cmake_file FROM cmake_targets")
      .all() as { name: string; cmake_file: string }[];

    const fileDir = filePath.includes("/")
      ? filePath.substring(0, filePath.lastIndexOf("/"))
      : ".";

    let bestLen = -1;
    const winners: string[] = [];

    for (const row of rows) {
      const targetDir = row.cmake_file.includes("/")
        ? row.cmake_file.substring(0, row.cmake_file.lastIndexOf("/"))
        : ".";

      const matches =
        fileDir === targetDir ||
        fileDir.startsWith(targetDir === "." ? "" : targetDir + "/");

      if (matches) {
        const len = targetDir === "." ? 0 : targetDir.length;
        if (len > bestLen) {
          bestLen = len;
          winners.length = 0;
          winners.push(row.name);
        } else if (len === bestLen) {
          winners.push(row.name);
        }
      }
    }
    return winners;
  }

  /**
   * Find all cmake targets that directly or transitively depend on `targetName`.
   * i.e. "if this target changes, which other targets need rebuilding?"
   */
  getDependentTargets(targetName: string, maxDepth = 6): string[] {
    const all = this.db
      .prepare("SELECT name, dependencies FROM cmake_targets")
      .all() as { name: string; dependencies: string }[];

    // Build reverse dep map: target → targets that list it as a dep
    const reverseDeps = new Map<string, string[]>();
    for (const row of all) {
      const deps: string[] = JSON.parse(row.dependencies);
      for (const dep of deps) {
        if (!reverseDeps.has(dep)) reverseDeps.set(dep, []);
        reverseDeps.get(dep)!.push(row.name);
      }
    }

    const visited = new Set<string>();
    let frontier = [targetName];
    for (let d = 0; d < maxDepth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const t of frontier) {
        for (const dependent of reverseDeps.get(t) ?? []) {
          if (!visited.has(dependent)) {
            visited.add(dependent);
            next.push(dependent);
          }
        }
      }
      frontier = next;
    }
    visited.delete(targetName);
    return [...visited];
  }

  // ── private helpers ────────────────────────────────────────────────────────

  private parseOneFile(absPath: string): {
    targets: CmakeTarget[];
    linkOps: { targetName: string; deps: string[] }[];
  } {
    if (!existsSync(absPath)) return { targets: [], linkOps: [] };

    const cmakeFile = relative(this.repoRoot, absPath);
    const content = this.stripComments(readFileSync(absPath, "utf-8"));
    const invocations = this.extractInvocations(content);

    const targets: CmakeTarget[] = [];
    const linkOps: { targetName: string; deps: string[] }[] = [];

    for (const { cmd, args } of invocations) {
      const tokens = this.tokenize(args);
      if (tokens.length === 0) continue;

      switch (cmd) {
        case "add_library": {
          const name = tokens[0];
          if (!this.isCmakeExpr(name)) {
            targets.push({
              name,
              type: this.classifyLibType(tokens),
              cmakeFile,
              dependencies: [],
            });
          }
          break;
        }

        case "add_executable": {
          const name = tokens[0];
          // Skip IMPORTED / ALIAS forms — they're aliases, not real build targets
          const flag = tokens[1]?.toUpperCase();
          if (!this.isCmakeExpr(name) && flag !== "IMPORTED" && flag !== "ALIAS") {
            targets.push({ name, type: "executable", cmakeFile, dependencies: [] });
          }
          break;
        }

        case "target_link_libraries": {
          const name = tokens[0];
          if (!this.isCmakeExpr(name)) {
            const deps = this.extractDeps(tokens.slice(1));
            if (deps.length > 0) linkOps.push({ targetName: name, deps });
          }
          break;
        }
        // add_subdirectory: no-op — we walk subdirs unconditionally
      }
    }

    return { targets, linkOps };
  }

  /** Remove # line comments */
  private stripComments(src: string): string {
    return src.replace(/#[^\n]*/g, "");
  }

  /**
   * Extract all CMake command invocations as (cmd, args) pairs.
   * Works for commands whose arg lists don't contain nested parentheses,
   * which is true for add_library / add_executable / target_link_libraries.
   */
  private extractInvocations(content: string): { cmd: string; args: string }[] {
    const out: { cmd: string; args: string }[] = [];
    const RE = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]*)\)/g;
    let m: RegExpExecArray | null;
    while ((m = RE.exec(content)) !== null) {
      out.push({ cmd: m[1].toLowerCase(), args: m[2] });
    }
    return out;
  }

  private tokenize(args: string): string[] {
    return args.split(/[\s\n\r\t]+/).map((s) => s.trim()).filter((s) => s.length > 0);
  }

  /** True for CMake variable references like ${VAR} or generator expressions $<...> */
  private isCmakeExpr(s: string): boolean {
    return s.includes("${") || s.startsWith("$<");
  }

  private classifyLibType(tokens: string[]): CmakeTarget["type"] {
    for (const t of tokens.slice(1, 5)) {
      switch (t.toUpperCase()) {
        case "INTERFACE": return "interface";
        case "OBJECT":    return "object";
        case "STATIC":
        case "SHARED":
        case "MODULE":    return "library";
      }
    }
    return "library";
  }

  private extractDeps(tokens: string[]): string[] {
    const deps: string[] = [];
    for (const tok of tokens) {
      if (LINK_VISIBILITY.has(tok.toUpperCase())) continue; // PUBLIC/PRIVATE/...
      if (this.isCmakeExpr(tok)) continue;                 // ${VAR}
      if (tok.startsWith("-")) continue;                   // -Wl,... linker flags
      if (tok.endsWith(".a") || tok.endsWith(".so") || tok.endsWith(".dylib")) continue;
      if (tok.startsWith("/")) continue;                   // absolute path
      if (SYSTEM_TOKENS.has(tok)) continue;
      if (/^\d/.test(tok)) continue;                       // starts with digit
      deps.push(tok);
    }
    return deps;
  }

  private *walkCmakeFiles(dir: string): Generator<string> {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry)) continue;
      const full = join(dir, entry);
      try {
        const s = statSync(full);
        if (s.isDirectory()) yield* this.walkCmakeFiles(full);
        else if (entry === "CMakeLists.txt") yield full;
      } catch { /* skip inaccessible */ }
    }
  }
}
