// src/tools/search-code.ts
// Semantic + name-aware code search.
// Returns structured symbol metadata — NEVER raw code.

import { z } from "zod";
import { CppIndexer } from "../indexer/cpp-indexer.js";
import { AuditLogger } from "../audit/audit-logger.js";

export const SearchCodeSchema = z.object({
  query: z.string().min(1).describe("Symbol name, concept, or keyword to search for"),
  scope: z.string().optional().describe("Limit search to a subdirectory, e.g. 'src/payments'"),
  kind: z
    .enum(["function", "method", "class", "struct", "enum", "any"])
    .default("any")
    .describe("Filter by symbol type"),
  limit: z.number().int().min(1).max(50).default(20),
});

export type SearchCodeInput = z.infer<typeof SearchCodeSchema>;

export async function searchCode(
  input: SearchCodeInput,
  indexer: CppIndexer,
  audit: AuditLogger
): Promise<object> {
  return audit.timed("search_code", input.query, { scope: input.scope, kind: input.kind }, async () => {
    let results = indexer.searchSymbols(input.query, input.limit);

    // Apply scope filter
    if (input.scope) {
      results = results.filter((s) => s.filePath.startsWith(input.scope!));
    }

    // Apply kind filter
    if (input.kind !== "any") {
      results = results.filter((s) => s.kind === input.kind);
    }

    const filesAccessed = [...new Set(results.map((r) => r.filePath))];

    const formatted = results.map((s) => ({
      symbol: s.qualifiedName,
      kind: s.kind,
      location: `${s.filePath}:${s.line}`,
      signature: s.signature,
      complexity: s.complexity,
      hasTests: s.hasTests,
      lastModified: s.lastModified ?? "unknown",
      ...(s.containingClass && { containingClass: s.containingClass }),
      ...(s.namespace && { namespace: s.namespace }),
      ...(s.secretsRedacted.length > 0 && { secretsRedacted: s.secretsRedacted }),
    }));

    return {
      result: {
        query: input.query,
        totalResults: formatted.length,
        results: formatted,
        // Guide the AI on what to do next
        suggestedNextTools: formatted.length > 0
          ? [`get_symbol("${formatted[0].symbol}")`, `explain_file("${results[0].filePath}")`]
          : [],
      },
      filesAccessed,
      resultCount: formatted.length,
    };
  });
}
