// src/tools/explain-file.ts
// Returns structural role of a file: its symbols, dependencies, git context.
// NEVER returns file contents — only structured metadata.

import { z } from "zod";
import { CppIndexer } from "../indexer/cpp-indexer.js";
import { AuditLogger } from "../audit/audit-logger.js";
import { simpleGit } from "simple-git";
import { join } from "path";
import { existsSync } from "fs";

export const ExplainFileSchema = z.object({
  path: z.string().min(1).describe("File path relative to repo root, e.g. 'src/payments/PaymentHandler.cpp'"),
});

export type ExplainFileInput = z.infer<typeof ExplainFileSchema>;

export async function explainFile(
  input: ExplainFileInput,
  indexer: CppIndexer,
  audit: AuditLogger,
  repoRoot: string
): Promise<object> {
  return audit.timed("explain_file", input.path, {}, async () => {
    const symbols = indexer.getSymbolsInFile(input.path);
    const includes = indexer.getFileIncludes(input.path);

    const absolutePath = join(repoRoot, input.path);
    const fileExists = existsSync(absolutePath);

    // Git context — recent changes, author, commit message
    let gitContext: object = { available: false };
    try {
      const git = simpleGit(repoRoot);
      const log = await git.log({ file: input.path, maxCount: 5 });
      const blame = await git.raw(["log", "--follow", "--oneline", "-5", "--", input.path]);

      gitContext = {
        available: true,
        lastCommit: log.latest
          ? {
              hash: log.latest.hash.substring(0, 8),
              message: log.latest.message,
              author: log.latest.author_name,
              date: log.latest.date,
            }
          : null,
        recentChanges: log.all.slice(0, 5).map((c) => ({
          hash: c.hash.substring(0, 8),
          message: c.message,
          author: c.author_name,
          date: c.date,
        })),
        changeFrequency:
          log.all.length >= 5
            ? "frequently changed"
            : log.all.length >= 2
            ? "occasionally changed"
            : "rarely changed",
      };
    } catch {
      gitContext = { available: false, reason: "git not available or file not tracked" };
    }

    // Classify file role based on path and symbol types
    const role = inferFileRole(input.path, symbols);

    // Identify any security notes
    const allRedactedTypes = [...new Set(symbols.flatMap((s) => s.secretsRedacted))];

    return {
      result: {
        path: input.path,
        exists: fileExists,
        role,
        symbolCount: symbols.length,
        symbols: symbols.map((s) => ({
          name: s.qualifiedName,
          kind: s.kind,
          line: s.line,
          signature: s.signature,
          complexity: s.complexity,
          hasTests: s.hasTests,
        })),
        dependencies: {
          includes,
          includeCount: includes.length,
          externalIncludes: includes.filter((i) => !i.startsWith(".") && !i.includes("/")),
          internalIncludes: includes.filter((i) => i.includes("/")),
        },
        gitContext,
        ...(allRedactedTypes.length > 0 && {
          securityNote: `File contains redacted secrets: ${allRedactedTypes.join(", ")}. Raw values not stored.`,
        }),
        suggestedNextTools: symbols.length > 0
          ? [`get_symbol("${symbols[0].qualifiedName}")`]
          : [],
      },
      filesAccessed: [input.path],
      resultCount: symbols.length,
    };
  });
}

function inferFileRole(
  filePath: string,
  symbols: Array<{ kind: string; name: string }>
): string {
  const lower = filePath.toLowerCase();

  if (lower.includes("test") || lower.includes("spec")) return "test file";
  if (lower.includes("mock") || lower.includes("fake") || lower.includes("stub")) return "test double / mock";
  if (lower.includes("benchmark") || lower.includes("bench")) return "benchmark";
  if (lower.endsWith(".h") || lower.endsWith(".hpp")) {
    const hasClasses = symbols.some((s) => s.kind === "class" || s.kind === "struct");
    return hasClasses ? "header — class/struct declarations" : "header — function declarations";
  }
  if (lower.includes("handler")) return "request/event handler";
  if (lower.includes("manager") || lower.includes("controller")) return "manager/controller";
  if (lower.includes("factory")) return "factory";
  if (lower.includes("repository") || lower.includes("repo")) return "data repository";
  if (lower.includes("client")) return "client (outbound integration)";
  if (lower.includes("server")) return "server component";
  if (lower.includes("config")) return "configuration";
  if (lower.includes("util") || lower.includes("helper")) return "utilities/helpers";
  if (lower.includes("dsp")) return "DSP (digital signal processing) component";

  const classCount = symbols.filter((s) => s.kind === "class" || s.kind === "struct").length;
  const fnCount = symbols.filter((s) => s.kind === "function" || s.kind === "method").length;
  if (classCount > 0) return `implementation (${classCount} class(es), ${fnCount} method(s))`;
  if (fnCount > 0) return `implementation (${fnCount} function(s))`;

  return "source file";
}
