// src/indexer/include-graph.ts
// Builds and queries a file-level #include dependency graph.
// Input:  `file_includes` table (populated by CppIndexer).
// Output: `file_include_edges` table — resolved internal include edges only.
//
// Resolution strategy: suffix matching.
//   "#include <adcore/Foo.hpp>" → find repo file whose path ends with "adcore/Foo.hpp"
//   "#include <vector>"         → no repo match → skip (external/system)
//
// INVARIANT: File contents are never read. Only the already-stored include strings are used.

import { mkdirSync } from "fs";
import { dirname } from "path";
import Database from "better-sqlite3";

export class IncludeGraph {
  private db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS file_include_edges (
        from_file  TEXT NOT NULL,
        to_file    TEXT NOT NULL,
        PRIMARY KEY (from_file, to_file)
      );
      CREATE INDEX IF NOT EXISTS idx_include_from ON file_include_edges(from_file);
      CREATE INDEX IF NOT EXISTS idx_include_to   ON file_include_edges(to_file);
    `);
  }

  /**
   * Build the include edge table from `file_includes`.
   * Call after CppIndexer has finished indexing.
   */
  buildGraph(): { internalEdges: number; filesProcessed: number } {
    this.db.prepare("DELETE FROM file_include_edges").run();

    // Load all indexed files (paths are repo-relative)
    const rows = this.db
      .prepare("SELECT file_path, includes FROM file_includes")
      .all() as { file_path: string; includes: string }[];

    // Build suffix → file-path resolution map
    const allFiles = rows.map((r) => r.file_path);
    const resolveMap = buildResolveMap(allFiles);

    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO file_include_edges (from_file, to_file) VALUES (?, ?)"
    );

    let internalEdges = 0;
    const build = this.db.transaction(() => {
      for (const row of rows) {
        const includes: string[] = JSON.parse(row.includes);
        for (const inc of includes) {
          const resolved = resolveInclude(inc, resolveMap);
          if (resolved && resolved !== row.file_path) {
            insert.run(row.file_path, resolved);
            internalEdges++;
          }
        }
      }
    });
    build();

    return { internalEdges, filesProcessed: rows.length };
  }

  /** Direct files that `filePath` includes */
  getForwardDeps(filePath: string): string[] {
    return (
      this.db
        .prepare("SELECT to_file FROM file_include_edges WHERE from_file = ?")
        .all(filePath) as { to_file: string }[]
    ).map((r) => r.to_file);
  }

  /** Files that directly include `filePath` */
  getReverseDeps(filePath: string): string[] {
    return (
      this.db
        .prepare("SELECT from_file FROM file_include_edges WHERE to_file = ?")
        .all(filePath) as { from_file: string }[]
    ).map((r) => r.from_file);
  }

  /**
   * All files that transitively include `filePath` (i.e. would need recompilation
   * if `filePath` changes). BFS up to maxDepth to bound cost.
   */
  getTransitiveReverseDeps(filePath: string, maxDepth = 6): string[] {
    const visited = new Set<string>();
    let frontier = [filePath];

    for (let d = 0; d < maxDepth && frontier.length > 0; d++) {
      const next: string[] = [];
      for (const f of frontier) {
        for (const rev of this.getReverseDeps(f)) {
          if (!visited.has(rev)) {
            visited.add(rev);
            next.push(rev);
          }
        }
      }
      frontier = next;
    }

    visited.delete(filePath); // don't include the seed itself
    return [...visited];
  }

  getStats(): { totalIncludeEdges: number } {
    const c = (
      this.db
        .prepare("SELECT COUNT(*) as c FROM file_include_edges")
        .get() as { c: number }
    ).c;
    return { totalIncludeEdges: c };
  }
}

// ── resolution helpers (module-level, no state) ───────────────────────────────

/**
 * Build a map: every trailing path suffix → list of repo-relative file paths.
 *
 * For "src/adcore/Foo.hpp" we add keys:
 *   "Foo.hpp"              → ["src/adcore/Foo.hpp"]
 *   "adcore/Foo.hpp"       → ["src/adcore/Foo.hpp"]
 *   "src/adcore/Foo.hpp"   → ["src/adcore/Foo.hpp"]
 */
function buildResolveMap(files: string[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join("/");
      const existing = map.get(suffix);
      if (existing) existing.push(f);
      else map.set(suffix, [f]);
    }
  }
  return map;
}

/**
 * Try to resolve an include string to a repo-relative file path.
 * Returns null for system/external headers that aren't in the repo.
 *
 * Strategy: try progressively shorter suffixes of the include string until
 * we find an unambiguous (or best-guess) match.
 */
function resolveInclude(
  inc: string,
  resolveMap: Map<string, string[]>
): string | null {
  const parts = inc.split("/");
  for (let i = 0; i < parts.length; i++) {
    const suffix = parts.slice(i).join("/");
    const matches = resolveMap.get(suffix);
    if (!matches || matches.length === 0) continue;

    if (matches.length === 1) return matches[0]; // unambiguous

    // Multiple candidates — prefer the one whose path ends with the full include string
    const exact = matches.find((m) => m.endsWith("/" + inc) || m === inc);
    if (exact) return exact;

    // Fall back to first candidate (conservative — may over-report in blast radius)
    return matches[0];
  }
  return null; // external / system header
}
