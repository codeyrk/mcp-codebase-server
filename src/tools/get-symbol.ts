// src/tools/get-symbol.ts
// Returns full structured profile of a C++ symbol.
// Callers, callees, file context — never raw code.

import { z } from "zod";
import { CppIndexer } from "../indexer/cpp-indexer.js";
import { AuditLogger } from "../audit/audit-logger.js";

export const GetSymbolSchema = z.object({
  name: z.string().min(1).describe("Symbol name or qualified name, e.g. 'MyClass::myMethod'"),
});

export type GetSymbolInput = z.infer<typeof GetSymbolSchema>;

export async function getSymbol(
  input: GetSymbolInput,
  indexer: CppIndexer,
  audit: AuditLogger
): Promise<object> {
  return audit.timed<object>("get_symbol", input.name, {}, async () => {
    const symbol = indexer.getSymbol(input.name);

    if (!symbol) {
      // Try fuzzy — return top candidates
      const candidates = indexer.searchSymbols(input.name, 5);
      return {
        result: {
          found: false,
          query: input.name,
          message: `Symbol '${input.name}' not found in index.`,
          didYouMean: candidates.map((c) => ({
            symbol: c.qualifiedName,
            kind: c.kind,
            location: `${c.filePath}:${c.line}`,
          })),
          hint: "Run the indexer first if the codebase hasn't been indexed yet.",
        },
        filesAccessed: [] as string[],
        resultCount: 0,
      };
    }

    // Find sibling symbols in same file for context
    const siblings = indexer
      .getSymbolsInFile(symbol.filePath)
      .filter((s) => s.id !== symbol.id)
      .slice(0, 10)
      .map((s) => ({ symbol: s.qualifiedName, kind: s.kind, line: s.line }));

    // Find files that include this symbol's file (reverse deps)
    const includes = indexer.getFileIncludes(symbol.filePath);

    return {
      result: {
        found: true,
        symbol: symbol.qualifiedName,
        kind: symbol.kind,
        location: `${symbol.filePath}:${symbol.line}`,
        signature: symbol.signature,
        complexity: symbol.complexity,
        hasTests: symbol.hasTests,
        lastModified: symbol.lastModified ?? "unknown",
        ...(symbol.containingClass && { containingClass: symbol.containingClass }),
        ...(symbol.namespace && { namespace: symbol.namespace }),
        dependencies: {
          includes: includes.slice(0, 20), // headers this file pulls in
          siblingsInFile: siblings,
        },
        ...(symbol.secretsRedacted.length > 0 && {
          securityNote: `This symbol's file had ${symbol.secretsRedacted.length} secret type(s) redacted: ${symbol.secretsRedacted.join(", ")}`,
        }),
        suggestedNextTools: [
          `explain_file("${symbol.filePath}")`,
          `search_code("${symbol.name}")`,
        ],
      },
      filesAccessed: [symbol.filePath],
      resultCount: 1,
    };
  });
}
