// src/tools/index-stats.ts
// Returns current index health and statistics.
// Useful for Claude to know if the index is fresh before making queries.

import { z } from "zod";
import { CppIndexer } from "../indexer/cpp-indexer.js";
import { AuditLogger } from "../audit/audit-logger.js";

export const IndexStatsSchema = z.object({});

export async function indexStats(
  _input: z.infer<typeof IndexStatsSchema>,
  indexer: CppIndexer,
  audit: AuditLogger
): Promise<object> {
  return audit.timed("index_stats", "stats", {}, async () => {
    const stats = indexer.getStats();
    return {
      result: {
        ...stats,
        status: stats.totalSymbols === 0 ? "empty — run indexer first" : "ready",
        hint: stats.totalSymbols === 0
          ? "Run: REPO_PATH=/path/to/repo npm run index"
          : `Index contains ${stats.totalSymbols} symbols across ${stats.totalFiles} files`,
      },
      filesAccessed: [],
      resultCount: 1,
    };
  });
}
