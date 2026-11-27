// src/tools/run-linter.ts
// Runs clang-tidy inside the build container on a scoped set of files.
// INVARIANT: Returns only structured diagnostic metadata — never raw code or
//            clang-tidy "note" lines that quote source snippets.
//
// Graceful degradation:
//   dockerEnabled=false  → returns { available: false }
//   container not running → returns { available: false }
//   clang-tidy exits 1   → normal (means findings were found); output is parsed
//   clang-tidy exits 2+  → treated as lint error for that file (bad compile DB, etc.)

import { z } from "zod";
import { execFile } from "child_process";
import { promisify } from "util";
import { AuditLogger } from "../audit/audit-logger.js";
import type { Config } from "../config/config.js";

const execFileAsync = promisify(execFile);

// ── Input schema ─────────────────────────────────────────────────────────────

export const RunLinterSchema = z.object({
  files: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe(
      "Repo-relative C++ file paths to lint (max 20), " +
      "e.g. ['src/core/Foo.cpp', 'src/adcore/Bar.hpp']. " +
      "Tip: use changed files from diff_review, or blast_radius output."
    ),
  checks: z
    .string()
    .optional()
    .describe(
      "clang-tidy checks override, e.g. '-*,modernize-*,readability-*'. " +
      "Omit to use the repo's .clang-tidy config file."
    ),
  maxFindingsPerFile: z
    .number()
    .optional()
    .describe("Cap findings per file (default: 20, max: 50)"),
});

// ── Output types ─────────────────────────────────────────────────────────────

interface Finding {
  file: string;         // repo-relative path (container prefix stripped)
  line: number;
  col: number;
  severity: "warning" | "error";
  message: string;      // diagnostic text only — never contains source code
  rule: string | null;  // e.g. "modernize-use-auto", "clang-diagnostic-error"
}

interface FileResult {
  file: string;
  findingCount: number;
  errors: number;
  warnings: number;
}

// Matches lines like:  /repo/src/foo.cpp:10:5: warning: message text [rule]
// Deliberately excludes "note:" lines which may contain quoted source snippets.
const DIAG_REGEX =
  /^([^:\n]+):(\d+):(\d+):\s+(warning|error):\s+(.+?)(?:\s+\[([^\]]+)\])?\s*$/;

/**
 * Parse raw clang-tidy stdout/stderr into structured findings.
 * Only "warning:" and "error:" lines are kept.
 * "note:" lines and code-context lines (^^^~~ markers) are silently dropped
 * to prevent source code from appearing in the response.
 */
function parseTidyOutput(raw: string, containerRepoPath: string): Finding[] {
  const findings: Finding[] = [];
  for (const line of raw.split("\n")) {
    const m = line.match(DIAG_REGEX);
    if (!m) continue;

    const [, filePath, lineStr, colStr, severity, message, rule] = m;

    // Strip container mount prefix → repo-relative path
    const prefix = containerRepoPath.endsWith("/")
      ? containerRepoPath
      : containerRepoPath + "/";
    const repoRelativePath = filePath.startsWith(prefix)
      ? filePath.slice(prefix.length)
      : filePath;

    // Safety: skip messages that are suspiciously long (could be source code leak)
    if (message.length > 300) continue;

    findings.push({
      file: repoRelativePath,
      line: parseInt(lineStr, 10),
      col: parseInt(colStr, 10),
      severity: severity as "warning" | "error",
      message: message.trim(),
      rule: rule ?? null,
    });
  }
  return findings;
}

// ── Main function ─────────────────────────────────────────────────────────────

export async function runLinter(
  input: z.infer<typeof RunLinterSchema>,
  audit: AuditLogger,
  config: Pick<Config,
    | "dockerEnabled"
    | "dockerBin"
    | "dockerContainerName"
    | "compileCommandsPath"
    | "containerRepoPath"
    | "clangTidyBin"
  >
): Promise<object> {
  const queryKey = input.files.join(", ");

  return audit.timed<object>("run_linter", queryKey, {}, async () => {

    // ── Graceful degradation: Docker disabled in config ───────────────────
    if (!config.dockerEnabled) {
      return {
        result: {
          available: false,
          reason:
            "Docker integration is disabled (DOCKER_ENABLED=false). " +
            "Set DOCKER_ENABLED=true and DOCKER_CONTAINER=<container-name> to enable linting.",
        },
        filesAccessed: [],
        resultCount: 0,
      };
    }

    const dockerBin         = config.dockerBin;
    const containerName     = config.dockerContainerName;
    const compileCommands   = config.compileCommandsPath;
    const containerRepoPath = config.containerRepoPath;
    const clangTidyBin      = config.clangTidyBin;
    const maxPerFile        = Math.min(input.maxFindingsPerFile ?? 20, 50);

    // ── Check the container is running ────────────────────────────────────
    try {
      const { stdout } = await execFileAsync(dockerBin, [
        "inspect", "--format={{.State.Running}}", containerName,
      ]);
      if (stdout.trim() !== "true") {
        throw new Error("container not running");
      }
    } catch {
      return {
        result: {
          available: false,
          reason:
            `Docker container '${containerName}' is not running or Docker is not available. ` +
            `Start the build container or set DOCKER_CONTAINER to the correct name.`,
          hint: `docker ps | grep ${containerName}`,
        },
        filesAccessed: [],
        resultCount: 0,
      };
    }

    // ── Per-file clang-tidy runs ──────────────────────────────────────────
    const allFindings:  Finding[]    = [];
    const fileResults:  FileResult[] = [];
    const accessedFiles: string[]    = [];
    const lintErrors: Array<{ file: string; error: string }> = [];

    for (const repoFile of input.files) {
      const containerFile = `${containerRepoPath}/${repoFile}`;

      // Build the clang-tidy command as a shell string so PATH is resolved
      // inside the container (avoids "executable not found in $PATH" when the
      // binary lives at a versioned path like /usr/lib/llvm-17/bin/clang-tidy).
      const tidyShellCmd = [
        clangTidyBin,
        "-p", compileCommands,
        "--quiet",
        ...(input.checks ? [`--checks=${input.checks}`] : []),
        `'${containerFile}'`,   // single-quote the path for the shell
      ].join(" ");

      const dockerArgs = ["exec", containerName, "sh", "-c", tidyShellCmd];

      let rawOutput = "";
      try {
        const { stdout, stderr } = await execFileAsync(dockerBin, dockerArgs, {
          timeout: 90_000,            // 90 s per file — clang-tidy can be slow
          maxBuffer: 2 * 1024 * 1024, // 2 MB
        });
        rawOutput = stdout + stderr;
      } catch (err: unknown) {
        // execFile throws on non-zero exit code.
        // clang-tidy exits 1 when findings exist — normal, still has parseable output.
        // Exit code 2+ means crash / file not in compile DB / binary not found.
        const e = err as { stdout?: string; stderr?: string; code?: number } | undefined;
        if (e && typeof e === "object" && ("stdout" in e || "stderr" in e)) {
          rawOutput = (e.stdout ?? "") + (e.stderr ?? "");
          if (!rawOutput.trim()) {
            lintErrors.push({
              file: repoFile,
              error: e.code != null
                ? `clang-tidy exited ${e.code} with no output — ` +
                  `file may not be in compile_commands.json, or binary '${clangTidyBin}' not found`
                : "No output from clang-tidy",
            });
            continue;
          }
          // Non-empty output on non-zero exit → parse the diagnostics below
        } else {
          lintErrors.push({
            file: repoFile,
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }

      accessedFiles.push(repoFile);
      const findings = parseTidyOutput(rawOutput, containerRepoPath).slice(0, maxPerFile);
      allFindings.push(...findings);
      fileResults.push({
        file: repoFile,
        findingCount: findings.length,
        errors:   findings.filter((f) => f.severity === "error").length,
        warnings: findings.filter((f) => f.severity === "warning").length,
      });
    }

    // ── Aggregate ─────────────────────────────────────────────────────────
    const totalErrors   = allFindings.filter((f) => f.severity === "error").length;
    const totalWarnings = allFindings.filter((f) => f.severity === "warning").length;
    const MAX_TOTAL = 100;
    const truncated = allFindings.length > MAX_TOTAL;

    return {
      result: {
        available: true,
        container: containerName,
        filesRequested: input.files.length,
        filesLinted:    accessedFiles.length,
        fileResults,
        totalFindings: allFindings.length,
        totalErrors,
        totalWarnings,
        findings: allFindings.slice(0, MAX_TOTAL),
        ...(truncated && {
          truncatedNote: `Showing first ${MAX_TOTAL} of ${allFindings.length} findings`,
        }),
        ...(lintErrors.length > 0 && { lintErrors }),
        summary: buildSummary(
          accessedFiles.length, totalErrors, totalWarnings, lintErrors.length
        ),
        suggestedNextTools: totalErrors > 0 || totalWarnings > 0
          ? ["fix the findings, then re-run run_linter to confirm clean"]
          : [],
      },
      filesAccessed: accessedFiles,
      resultCount:   allFindings.length,
    };
  });
}

function buildSummary(
  filesLinted: number,
  errors: number,
  warnings: number,
  failedFiles: number
): string {
  const parts: string[] = [`Linted ${filesLinted} file(s).`];
  if (errors > 0)   parts.push(`${errors} error(s).`);
  if (warnings > 0) parts.push(`${warnings} warning(s).`);
  if (errors === 0 && warnings === 0 && filesLinted > 0) parts.push("No findings — clean!");
  if (failedFiles > 0) parts.push(`${failedFiles} file(s) failed to lint (not in compile DB?).`);
  return parts.join(" ");
}
