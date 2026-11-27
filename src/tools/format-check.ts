// src/tools/format-check.ts
// Checks C++ source files against the repo's clang-format style.
// Runs clang-format --dry-run --Werror on the HOST (no Docker needed —
// clang-format does not require compile_commands.json).
//
// INVARIANT: Returns only structured violation metadata — never raw diffs,
//            never reformatted source, never code snippets.
//
// Graceful degradation:
//   clang-format not found on PATH / clangFormatBin → returns { available: false }
//   file not on disk                                 → skipped with a note
//   clang-format exits 0                             → file is clean
//   clang-format exits non-zero                      → violations parsed from stderr

import { z } from "zod";
import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync } from "fs";
import { join, resolve } from "path";
import { AuditLogger } from "../audit/audit-logger.js";
import type { Config } from "../config/config.js";

const execFileAsync = promisify(execFile);

// ── Input schema ─────────────────────────────────────────────────────────────

export const FormatCheckSchema = z.object({
  files: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe(
      "Repo-relative C++ file paths to check formatting on (max 20), " +
      "e.g. ['src/core/Foo.cpp', 'include/Bar.hpp']. " +
      "Tip: pass the changed files from diff_review output."
    ),
  style: z
    .string()
    .optional()
    .describe(
      "clang-format style override, e.g. 'Google', 'LLVM', 'file'. " +
      "Omit to auto-detect from the repo's .clang-format config file (recommended)."
    ),
  maxViolationsPerFile: z
    .number()
    .optional()
    .describe("Cap violations reported per file (default: 20, max: 50)"),
});

// ── Output types ─────────────────────────────────────────────────────────────

interface Violation {
  file:     string;   // repo-relative path
  line:     number;
  col:      number;
  severity: "warning" | "error";
  message:  string;   // diagnostic text only — never contains source code
  rule:     string | null;
}

interface FileResult {
  file:           string;
  needsFormatting: boolean;
  violationCount:  number;
}

// Matches clang-format --dry-run --Werror output:
//   /abs/path/file.cpp:10:5: warning: code should be clang-formatted [-Wclang-format-violations]
// Same pattern as clang-tidy diagnostics — only warning/error lines.
const DIAG_REGEX =
  /^([^:\n]+):(\d+):(\d+):\s+(warning|error):\s+(.+?)(?:\s+\[([^\]]+)\])?\s*$/;

/**
 * Parse clang-format --dry-run stderr into structured violations.
 * Only "warning:" / "error:" lines are kept.
 * Note-lines and code-context lines are silently dropped.
 */
function parseFormatOutput(raw: string, repoPath: string): Violation[] {
  const violations: Violation[] = [];
  const prefix = repoPath.endsWith("/") ? repoPath : repoPath + "/";

  for (const line of raw.split("\n")) {
    const m = line.match(DIAG_REGEX);
    if (!m) continue;

    const [, filePath, lineStr, colStr, severity, message, rule] = m;

    // Strip repo-absolute prefix → repo-relative path
    const repoRelativePath = filePath.startsWith(prefix)
      ? filePath.slice(prefix.length)
      : filePath;

    // Safety: skip suspiciously long messages (could be source code leak)
    if (message.length > 300) continue;

    violations.push({
      file:     repoRelativePath,
      line:     parseInt(lineStr, 10),
      col:      parseInt(colStr, 10),
      severity: severity as "warning" | "error",
      message:  message.trim(),
      rule:     rule ?? null,
    });
  }
  return violations;
}

// ── Binary availability check ─────────────────────────────────────────────────

async function isBinaryAvailable(bin: string): Promise<boolean> {
  try {
    await execFileAsync(bin, ["--version"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

// ── Main function ─────────────────────────────────────────────────────────────

export async function formatCheck(
  input: z.infer<typeof FormatCheckSchema>,
  audit: AuditLogger,
  config: Pick<Config, "repoPath" | "clangFormatBin">
): Promise<object> {
  const queryKey = input.files.join(", ");

  return audit.timed<object>("format_check", queryKey, {}, async () => {

    const clangFormatBin = config.clangFormatBin;
    const repoPath       = config.repoPath;
    const maxPerFile     = Math.min(input.maxViolationsPerFile ?? 20, 50);

    // ── Graceful degradation: binary not available ─────────────────────────
    const binAvailable = await isBinaryAvailable(clangFormatBin);
    if (!binAvailable) {
      return {
        result: {
          available: false,
          reason:
            `clang-format binary '${clangFormatBin}' not found. ` +
            "Install it and set CLANG_FORMAT_BIN in .env if the binary is at a custom path.",
          installHint: "brew install clang-format   # macOS\n" +
                       "apt-get install clang-format  # Ubuntu/Debian",
        },
        filesAccessed: [],
        resultCount: 0,
      };
    }

    // ── Detect style: prefer repo's .clang-format file ────────────────────
    const dotClangFormat = join(repoPath, ".clang-format");
    const hasStyleFile   = existsSync(dotClangFormat);
    const styleArg       = input.style
      ? `--style=${input.style}`
      : hasStyleFile
        ? "--style=file"
        : "--style=LLVM";   // fallback if no .clang-format

    // ── Per-file format checks ─────────────────────────────────────────────
    const allViolations:  Violation[]    = [];
    const fileResults:    FileResult[]   = [];
    const accessedFiles:  string[]       = [];
    const skippedFiles: Array<{ file: string; reason: string }> = [];

    for (const repoFile of input.files) {
      // Prevent path traversal — repo-relative paths only
      const absPath = resolve(join(repoPath, repoFile));
      if (!absPath.startsWith(repoPath)) {
        skippedFiles.push({ file: repoFile, reason: "path escapes repo root (security)" });
        continue;
      }
      if (!existsSync(absPath)) {
        skippedFiles.push({ file: repoFile, reason: "file not found on disk" });
        continue;
      }

      let rawOutput = "";
      try {
        // clang-format --dry-run exits 0 when file is clean, non-zero when violations found.
        // --Werror: treat format warnings as errors (ensures non-zero exit on violations).
        await execFileAsync(
          clangFormatBin,
          ["--dry-run", "--Werror", styleArg, absPath],
          { timeout: 30_000, maxBuffer: 1 * 1024 * 1024 }   // 30 s / 1 MB
        );
        // Exit 0 → clean
        rawOutput = "";
      } catch (err: unknown) {
        const e = err as { stdout?: string; stderr?: string; code?: number } | undefined;
        if (e && typeof e === "object" && ("stdout" in e || "stderr" in e)) {
          rawOutput = (e.stdout ?? "") + (e.stderr ?? "");
          // Exit code 1 = violations found (normal).
          // Exit code 2+ = crash / bad binary — treat as skip.
          if ((e.code ?? 1) >= 2 && !rawOutput.trim()) {
            skippedFiles.push({ file: repoFile, reason: `clang-format exited ${e.code} with no output` });
            continue;
          }
        } else {
          skippedFiles.push({
            file:   repoFile,
            reason: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }

      accessedFiles.push(repoFile);
      const violations = parseFormatOutput(rawOutput, repoPath).slice(0, maxPerFile);
      allViolations.push(...violations);
      fileResults.push({
        file:            repoFile,
        needsFormatting: violations.length > 0,
        violationCount:  violations.length,
      });
    }

    // ── Aggregate ─────────────────────────────────────────────────────────
    const MAX_TOTAL    = 100;
    const truncated    = allViolations.length > MAX_TOTAL;
    const filesWithViolations = fileResults.filter((f) => f.needsFormatting).length;

    return {
      result: {
        available:          true,
        clangFormatBin,
        styleFile:          hasStyleFile ? ".clang-format" : "(none — using LLVM default)",
        filesRequested:     input.files.length,
        filesChecked:       accessedFiles.length,
        fileResults,
        filesWithViolations,
        totalViolations:    allViolations.length,
        violations:         allViolations.slice(0, MAX_TOTAL),
        ...(truncated && {
          truncatedNote: `Showing first ${MAX_TOTAL} of ${allViolations.length} violations`,
        }),
        ...(skippedFiles.length > 0 && { skippedFiles }),
        summary: buildSummary(
          accessedFiles.length, filesWithViolations, allViolations.length, skippedFiles.length
        ),
        suggestedNextTools: filesWithViolations > 0
          ? ["run clang-format to fix, then re-run format_check to confirm clean"]
          : [],
      },
      filesAccessed: accessedFiles,
      resultCount:   allViolations.length,
    };
  });
}

function buildSummary(
  filesChecked:        number,
  filesWithViolations: number,
  totalViolations:     number,
  skippedFiles:        number
): string {
  const parts: string[] = [`Checked ${filesChecked} file(s).`];
  if (filesWithViolations > 0) {
    parts.push(`${filesWithViolations} file(s) need formatting (${totalViolations} violation(s)).`);
  } else if (filesChecked > 0) {
    parts.push("All files are correctly formatted ✓");
  }
  if (skippedFiles > 0) parts.push(`${skippedFiles} file(s) skipped.`);
  return parts.join(" ");
}
