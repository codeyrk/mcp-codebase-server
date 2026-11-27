// src/tools/blast-radius.ts
// Answers: "If I change this file or symbol, what else breaks?"
// Combines the include graph (recompilation impact) and CMake target graph
// (link-time impact) to give a full picture of change blast radius.
// INVARIANT: Never returns raw source code — only file paths and target names.

import { z } from "zod";
import { CppIndexer } from "../indexer/cpp-indexer.js";
import { IncludeGraph } from "../indexer/include-graph.js";
import { CmakeParser } from "../indexer/cmake-parser.js";
import { AuditLogger } from "../audit/audit-logger.js";

export const BlastRadiusSchema = z.object({
  path: z
    .string()
    .optional()
    .describe("Repo-relative file path to analyze, e.g. 'src/core/TextLoggerInlet.hpp'"),
  symbol: z
    .string()
    .optional()
    .describe("Symbol name to analyze (resolves to its file, then runs file analysis)"),
  maxDepth: z
    .number()
    .optional()
    .describe("Max #include traversal depth (default: 6)"),
});

// CMake test/executable targets this tool knows how to suggest, and what they map to.
// These are generic defaults — override them for your repo with the TEST_TARGETS env var
// (comma-separated list of CMake target names), e.g. TEST_TARGETS="unittests,e2e,benchmarks".
const KNOWN_TEST_TARGETS: Record<string, string> = {
  "unittests":        "make unittests  (unit tests)",
  "integrationtests": "make integrationtests  (integration tests)",
  "functionaltests":  "make functionaltests  (functional / end-to-end tests)",
  "benchmarks":       "make benchmarks  (performance benchmarks)",
};

// Targets considered runnable test suites for the "tests to run" hint.
// Defaults to the keys above; override with TEST_TARGETS.
const TEST_SUITE_TARGETS: string[] =
  process.env.TEST_TARGETS?.split(",").map((s) => s.trim()).filter(Boolean) ??
  Object.keys(KNOWN_TEST_TARGETS);

export async function blastRadius(
  input: z.infer<typeof BlastRadiusSchema>,
  indexer: CppIndexer,
  includeGraph: IncludeGraph,
  cmake: CmakeParser,
  audit: AuditLogger
): Promise<object> {
  const queryKey = input.path ?? input.symbol ?? "unknown";

  return audit.timed<object>("blast_radius", queryKey, {}, async () => {
    // ── 1. Resolve input to a repo-relative file path ────────────────────
    let resolvedFile: string | null = null;
    let resolution: string;

    if (input.path) {
      // Normalise: strip leading slashes or "./"
      resolvedFile = input.path.replace(/^\.?\//, "");
      resolution = "file path";
    } else if (input.symbol) {
      const sym = indexer.getSymbol(input.symbol);
      if (!sym) {
        return {
          result: {
            error: `Symbol '${input.symbol}' not found in index`,
            hint: "Try search_code to find the correct symbol name",
          },
          filesAccessed: [],
          resultCount: 0,
        };
      }
      resolvedFile = sym.filePath;
      resolution = `symbol '${sym.qualifiedName}' in file`;
    } else {
      return {
        result: { error: "Provide either 'path' or 'symbol'" },
        filesAccessed: [],
        resultCount: 0,
      };
    }

    // ── 2. Include-graph blast radius ────────────────────────────────────
    const depth = input.maxDepth ?? 6;
    const directIncluders = includeGraph.getReverseDeps(resolvedFile);
    const transitiveFiles = includeGraph.getTransitiveReverseDeps(resolvedFile, depth);

    // ── 3. CMake target impact ────────────────────────────────────────────
    // a) Which targets directly own the changed file?
    const owningTargets = cmake.findTargetsForFile(resolvedFile);

    // b) Which targets transitively depend on those owning targets?
    const downstreamTargets = new Set<string>(owningTargets);
    for (const t of owningTargets) {
      for (const dep of cmake.getDependentTargets(t)) {
        downstreamTargets.add(dep);
      }
    }

    // c) Which impacted files belong to additional targets?
    //    (catches shared headers used across module boundaries)
    for (const f of transitiveFiles) {
      for (const t of cmake.findTargetsForFile(f)) {
        downstreamTargets.add(t);
        for (const dep of cmake.getDependentTargets(t)) {
          downstreamTargets.add(dep);
        }
      }
    }

    const allImpactedTargets = [...downstreamTargets].sort();

    // ── 4. Test suite suggestions ─────────────────────────────────────────
    const suggestedTests: string[] = [];
    for (const [testTarget, description] of Object.entries(KNOWN_TEST_TARGETS)) {
      if (allImpactedTargets.includes(testTarget)) {
        suggestedTests.push(description);
      }
    }

    // ── 5. Risk level ─────────────────────────────────────────────────────
    const totalImpact = transitiveFiles.length;
    const riskLevel =
      totalImpact === 0    ? "none" :
      totalImpact < 10     ? "low" :
      totalImpact < 50     ? "medium" :
      totalImpact < 200    ? "high" :
                             "critical";

    // ── 6. Build output (cap at 50 files to keep response readable) ───────
    const MAX_FILES = 50;
    const truncated = transitiveFiles.length > MAX_FILES;

    return {
      result: {
        query: {
          input: queryKey,
          resolvedAs: resolution,
          resolvedFile,
        },
        includeImpact: {
          directIncluders: directIncluders.length,
          transitiveFiles: totalImpact,
          sampleFiles: transitiveFiles.slice(0, MAX_FILES),
          truncated,
          ...(truncated && { truncatedNote: `Showing first ${MAX_FILES} of ${totalImpact} impacted files` }),
        },
        cmakeImpact: {
          owningTargets,
          allImpactedTargets,
        },
        riskLevel,
        suggestedTestSuites: suggestedTests.length > 0
          ? suggestedTests
          : ["No known test executables directly impacted — manual check recommended"],
        summary: buildSummary(resolvedFile, totalImpact, owningTargets, allImpactedTargets, riskLevel),
      },
      filesAccessed: [resolvedFile],
      resultCount: totalImpact,
    };
  });
}

function buildSummary(
  file: string,
  transitiveCount: number,
  owningTargets: string[],
  allTargets: string[],
  risk: string
): string {
  const target = owningTargets.length > 0
    ? `CMake target '${owningTargets[0]}'`
    : "no directly owning CMake target";

  if (transitiveCount === 0) {
    return `'${file}' is a leaf — no other repo files include it. Change impact: isolated.`;
  }

  const executables = allTargets.filter(t => TEST_SUITE_TARGETS.includes(t));

  return (
    `'${file}' belongs to ${target}. ` +
    `A change here triggers recompilation of ${transitiveCount} files transitively, ` +
    `affecting ${allTargets.length} CMake targets (risk: ${risk}). ` +
    (executables.length > 0
      ? `Impacted executables: ${executables.join(", ")}.`
      : "No top-level executables directly impacted.")
  );
}
