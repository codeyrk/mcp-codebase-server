// src/tools/diff-review.ts
// Reviews a branch diff: changed C++ files → symbols → aggregate blast radius → test suite suggestions.
// INVARIANT: Never returns raw source code — only file paths, symbol names, and aggregate metadata.

import { z } from "zod";
import { CppIndexer } from "../indexer/cpp-indexer.js";
import { IncludeGraph } from "../indexer/include-graph.js";
import { CmakeParser } from "../indexer/cmake-parser.js";
import { AuditLogger } from "../audit/audit-logger.js";
import { simpleGit, SimpleGit } from "simple-git";

export const DiffReviewSchema = z.object({
  branch: z
    .string()
    .min(1)
    .describe("Branch name to review, e.g. 'feature/my-change'"),
  baseBranch: z
    .string()
    .optional()
    .describe("Base branch to diff against (default: 'main')"),
  maxDepth: z
    .number()
    .optional()
    .describe("Max #include traversal depth for blast radius (default: 6)"),
});

// CMake test executables we know about and what they map to
const KNOWN_TEST_TARGETS: Record<string, string> = {
  "unittests":           "make unittests  (gtest unit tests)",
  "dsp-unittests":       "make dsp-unittests  (DSP gtest unit tests)",
  "functionaltests":     "make functionaltests  (robot functional tests)",
  "dsp-functionaltests": "make dsp-functionaltests  (DSP robot functional tests)",
  "benchmarks":          "make benchmarks  (performance benchmarks)",
};

const CPP_EXTENSIONS = new Set([".cpp", ".cc", ".cxx", ".c", ".h", ".hpp", ".hxx"]);

function isCppFile(filePath: string): boolean {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return false;
  return CPP_EXTENSIONS.has(filePath.substring(dot).toLowerCase());
}

/**
 * Parse `git diff --name-status A...B` output into structured file entries.
 * Handles M/A/D/T/U/R/C status codes including renames with similarity scores (R85).
 */
function parseNameStatus(raw: string): Array<{ file: string; status: string }> {
  const out: Array<{ file: string; status: string }> = [];
  const STATUS_MAP: Record<string, string> = {
    A: "added",
    M: "modified",
    D: "deleted",
    T: "type-changed",
    U: "unmerged",
  };
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const code = parts[0];

    if (code.startsWith("R") || code.startsWith("C")) {
      // Rename or copy: R85<TAB>old_path<TAB>new_path — track destination
      if (parts.length >= 3) {
        out.push({ file: parts[2], status: code.startsWith("R") ? "renamed" : "copied" });
      }
    } else {
      out.push({ file: parts[1], status: STATUS_MAP[code[0]] ?? "modified" });
    }
  }
  return out;
}

/**
 * Resolve a branch/ref name to an actual git ref that exists in the repo.
 * Tries in order:
 *   1. The ref as-is              (already prefixed: "origin/feature/foo", "develop")
 *   2. "origin/<ref>"             (bare branch name: "feature/foo" → "origin/feature/foo")
 *   3. "refs/remotes/origin/<ref>" (fully qualified remote ref)
 * Returns the first resolvable form, or the original string if none resolve
 * (the subsequent git command will then produce a meaningful error message).
 */
async function resolveRef(git: SimpleGit, ref: string): Promise<string> {
  const candidates = [
    ref,
    `origin/${ref}`,
    `refs/remotes/origin/${ref}`,
  ];
  for (const candidate of candidates) {
    try {
      await git.raw(["rev-parse", "--verify", candidate]);
      return candidate;
    } catch { /* try next */ }
  }
  return ref; // fall through — let the caller surface the git error
}

export async function diffReview(
  input: z.infer<typeof DiffReviewSchema>,
  indexer: CppIndexer,
  includeGraph: IncludeGraph,
  cmake: CmakeParser,
  audit: AuditLogger,
  repoRoot: string
): Promise<object> {
  const base = input.baseBranch ?? "main";
  const queryKey = `${input.branch}...${base}`;

  return audit.timed<object>("diff_review", queryKey, {}, async () => {
    const depth = input.maxDepth ?? 6;

    // ── 1. Git: changed file list ─────────────────────────────────────────
    let allFiles: Array<{ file: string; status: string }> = [];
    let mergeBase = "unknown";
    let resolvedBranch = input.branch;
    let resolvedBase   = base;

    try {
      const git = simpleGit(repoRoot);

      // Resolve branch refs: "feature/foo" → "origin/feature/foo" if needed
      resolvedBranch = await resolveRef(git, input.branch);
      resolvedBase   = await resolveRef(git, base);

      // Best-effort: resolve the merge-base commit hash for context
      try {
        const mb = await git.raw(["merge-base", resolvedBase, resolvedBranch]);
        mergeBase = mb.trim().substring(0, 8);
      } catch { /* not critical — just informational */ }

      const nameStatusRaw = await git.raw([
        "diff", "--name-status", `${resolvedBase}...${resolvedBranch}`,
      ]);
      allFiles = parseNameStatus(nameStatusRaw);
    } catch (err) {
      return {
        result: {
          error: `Git error: ${err instanceof Error ? err.message : String(err)}`,
          hint: `Branch '${input.branch}' not found. Try without 'origin/' prefix — e.g. 'feature/my-branch' instead of 'origin/feature/my-branch'. The server auto-resolves remote refs.`,
        },
        filesAccessed: [],
        resultCount: 0,
      };
    }

    if (allFiles.length === 0) {
      return {
        result: {
          query: { branch: input.branch, baseBranch: base, resolvedBranch, resolvedBase, mergeBase },
          message: `No differences found between '${base}' and '${input.branch}'`,
          changedFiles: [],
          changedFileCount: 0,
          cppFileCount: 0,
          aggregateBlastRadius: null,
          riskLevel: "none",
          suggestedTestSuites: ["No changes — nothing to test"],
          summary: `Branch '${input.branch}' is identical to '${base}'.`,
        },
        filesAccessed: [],
        resultCount: 0,
      };
    }

    // ── 2. Partition: C++ files vs other files ────────────────────────────
    const cppFiles  = allFiles.filter((f) => isCppFile(f.file));
    const otherFiles = allFiles.filter((f) => !isCppFile(f.file));

    // ── 3. Per-file: symbols defined in each changed C++ file ─────────────
    const changedFileDetails = allFiles.map((f) => {
      if (!isCppFile(f.file)) {
        return { file: f.file, status: f.status, isCpp: false, symbols: [], symbolCount: 0 };
      }
      const syms = indexer.getSymbolsInFile(f.file);
      return {
        file: f.file,
        status: f.status,
        isCpp: true,
        symbols: syms.map((s) => s.qualifiedName),
        symbolCount: syms.length,
      };
    });

    // ── 4. Aggregate blast radius across all changed C++ files ─────────────
    const unionTransitive     = new Set<string>();
    const unionDirectIncluders = new Set<string>();
    const unionTargets        = new Set<string>();

    for (const { file } of cppFiles) {
      // Include-graph: direct + transitive reverse deps
      for (const d of includeGraph.getReverseDeps(file)) {
        unionDirectIncluders.add(d);
      }
      const transitive = includeGraph.getTransitiveReverseDeps(file, depth);
      for (const t of transitive) unionTransitive.add(t);

      // CMake targets owning this changed file
      const owning = cmake.findTargetsForFile(file);
      for (const t of owning) {
        unionTargets.add(t);
        for (const dep of cmake.getDependentTargets(t)) unionTargets.add(dep);
      }

      // CMake targets owning transitively-impacted files (cross-module shared headers)
      for (const tf of transitive) {
        for (const t of cmake.findTargetsForFile(tf)) {
          unionTargets.add(t);
          for (const dep of cmake.getDependentTargets(t)) unionTargets.add(dep);
        }
      }
    }

    // ── 5. Risk level ─────────────────────────────────────────────────────
    const totalImpact = unionTransitive.size;
    const riskLevel =
      totalImpact === 0  ? "none"     :
      totalImpact < 10   ? "low"      :
      totalImpact < 50   ? "medium"   :
      totalImpact < 200  ? "high"     :
                           "critical";

    // ── 6. Test suite suggestions ─────────────────────────────────────────
    const allTargetList = [...unionTargets].sort();
    const suggestedTests: string[] = [];

    // CMake-target-based (canonical)
    for (const [testTarget, description] of Object.entries(KNOWN_TEST_TARGETS)) {
      if (allTargetList.includes(testTarget)) suggestedTests.push(description);
    }

    // Path-based fallback heuristics (supplement the cmake-based set)
    const hasDspChange = cppFiles.some((f) => /\/dsp[_/]|\/dsp$/.test(f.file) || f.file.startsWith("dsp/"));
    const hasApiChange = cppFiles.some((f) => /\/(api|robot|functional)/.test(f.file));

    if (hasDspChange && !suggestedTests.some((t) => t.includes("dsp-unittests"))) {
      suggestedTests.push("make dsp-unittests  (DSP gtest unit tests — path heuristic)");
    }
    if (hasApiChange && !suggestedTests.some((t) => t.includes("functionaltests"))) {
      suggestedTests.push("make functionaltests  (robot functional tests — path heuristic)");
    }

    // ── 7. Cap transitive file list for response readability ──────────────
    const MAX_TRANSITIVE = 50;
    const transitiveArray = [...unionTransitive];
    const truncated = transitiveArray.length > MAX_TRANSITIVE;

    // ── 8. Compose response ───────────────────────────────────────────────
    return {
      result: {
        query: {
          branch: input.branch,
          baseBranch: base,
          resolvedBranch,
          resolvedBase,
          mergeBase,
        },
        changedFiles: changedFileDetails,
        changedFileCount: allFiles.length,
        cppFileCount: cppFiles.length,
        otherFileCount: otherFiles.length,
        ...(otherFiles.length > 0 && { otherFiles: otherFiles.map((f) => f.file) }),
        aggregateBlastRadius: cppFiles.length > 0
          ? {
              directIncluders: unionDirectIncluders.size,
              transitiveFiles: totalImpact,
              sampleTransitiveFiles: transitiveArray.slice(0, MAX_TRANSITIVE),
              truncated,
              ...(truncated && {
                truncatedNote: `Showing first ${MAX_TRANSITIVE} of ${totalImpact} impacted files`,
              }),
              allImpactedTargets: allTargetList,
            }
          : null,
        riskLevel,
        suggestedTestSuites: suggestedTests.length > 0
          ? suggestedTests
          : ["No known test executables directly impacted — manual check recommended"],
        summary: buildSummary(
          input.branch, base,
          cppFiles.length, allFiles.length,
          totalImpact, allTargetList.length,
          riskLevel,
        ),
        suggestedNextTools: cppFiles.length > 0
          ? [`blast_radius("${cppFiles[0].file}")`]
          : [],
      },
      filesAccessed: cppFiles.map((f) => f.file),
      resultCount: allFiles.length,
    };
  });
}

function buildSummary(
  branch: string,
  base: string,
  cppCount: number,
  totalCount: number,
  transitiveImpact: number,
  targetCount: number,
  risk: string
): string {
  if (cppCount === 0) {
    return (
      `Branch '${branch}' has ${totalCount} non-C++ change(s) vs '${base}'. ` +
      `No C++ recompilation impact.`
    );
  }
  return (
    `Branch '${branch}' vs '${base}': ${cppCount} C++ file(s) changed (${totalCount} total). ` +
    `Aggregate blast radius: ${transitiveImpact} files across ${targetCount} CMake targets ` +
    `(risk: ${risk}).`
  );
}
