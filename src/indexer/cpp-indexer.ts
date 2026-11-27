// src/indexer/cpp-indexer.ts
// Parses C++ source files to extract structured symbol metadata.
// INVARIANT: Raw code content is never stored. Only structural metadata.
// Phase 2: Uses tree-sitter-cpp AST parser with regex fallback.

import { readFileSync, existsSync } from "fs";
import { relative, extname, dirname } from "path";
import { mkdirSync } from "fs";
import { createRequire } from "module";
import { SecretScrubber } from "../security/secret-scrubber.js";
import Database from "better-sqlite3";

// tree-sitter is CommonJS — must use createRequire in ESM context
const require = createRequire(import.meta.url);

export interface CppSymbol {
  id: string;
  name: string;
  qualifiedName: string;
  kind: "function" | "method" | "class" | "struct" | "enum" | "typedef" | "namespace";
  filePath: string;
  line: number;
  signature: string;
  containingClass?: string;
  namespace?: string;
  includes: string[];
  hasTests: boolean;
  complexity: "low" | "medium" | "high";
  lastModified?: string;
  secretsRedacted: string[];
}

interface ParseContext {
  currentNamespace?: string;
  currentClass?: string;
}

const CPP_EXTENSIONS = new Set([".cpp", ".cc", ".cxx", ".c", ".h", ".hpp", ".hxx"]);
const SKIP_KEYWORDS = new Set(["if", "while", "for", "switch", "catch", "return", "else"]);

export class CppIndexer {
  private db: Database.Database;
  private scrubber: SecretScrubber;
  private repoRoot: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private parser: any = null;

  constructor(dbPath: string, repoRoot: string) {
    this.repoRoot = repoRoot;
    this.scrubber = new SecretScrubber();
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.initSchema();
    this.initParser();
  }

  private initParser(): void {
    try {
      const Parser = require("tree-sitter");
      const Cpp = require("tree-sitter-cpp");
      this.parser = new Parser();
      this.parser.setLanguage(Cpp);
    } catch (err) {
      console.warn("[indexer] tree-sitter unavailable, using regex fallback:", err);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS symbols (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        qualified_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        file_path TEXT NOT NULL,
        line INTEGER NOT NULL,
        signature TEXT NOT NULL,
        containing_class TEXT,
        namespace TEXT,
        includes TEXT NOT NULL DEFAULT '[]',
        has_tests INTEGER NOT NULL DEFAULT 0,
        complexity TEXT NOT NULL DEFAULT 'low',
        last_modified TEXT,
        secrets_redacted TEXT NOT NULL DEFAULT '[]',
        indexed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);
      CREATE INDEX IF NOT EXISTS idx_symbols_kind ON symbols(kind);

      CREATE TABLE IF NOT EXISTS file_includes (
        file_path TEXT PRIMARY KEY,
        includes TEXT NOT NULL DEFAULT '[]',
        cmake_target TEXT,
        indexed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS index_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  async indexFile(absolutePath: string): Promise<{ symbols: CppSymbol[]; secretsRedacted: number }> {
    if (!existsSync(absolutePath)) return { symbols: [], secretsRedacted: 0 };
    if (!CPP_EXTENSIONS.has(extname(absolutePath).toLowerCase())) return { symbols: [], secretsRedacted: 0 };

    const rawContent = readFileSync(absolutePath, "utf-8");
    const filePath = relative(this.repoRoot, absolutePath);

    // 🔒 SCRUB FIRST — never parse or index raw secrets
    const { content, redactions } = this.scrubber.scrub(rawContent, filePath);
    const secretTypes = [...new Set(redactions.map((r) => r.type))];

    const includes = this.extractIncludes(content);
    const symbols = this.extractSymbolsFromAst(content, filePath, includes, secretTypes);

    this.persistSymbols(symbols);
    this.persistFileIncludes(filePath, includes);

    return { symbols, secretsRedacted: redactions.length };
  }

  private extractIncludes(content: string): string[] {
    const results: string[] = [];
    for (const match of content.matchAll(/^#include\s*[<"]([^>"]+)[>"]/gm)) {
      results.push(match[1]);
    }
    return results;
  }

  // ── AST-based extraction (tree-sitter-cpp) ─────────────────────────────────

  private extractSymbolsFromAst(
    content: string,
    filePath: string,
    includes: string[],
    secretTypes: string[]
  ): CppSymbol[] {
    if (!this.parser) {
      return this.extractSymbolsRegex(content, filePath, includes, secretTypes);
    }
    try {
      const tree = this.parser.parse(content);
      const symbols: CppSymbol[] = [];
      this.visitNode(tree.rootNode, {}, filePath, includes, secretTypes, symbols, content);
      return symbols;
    } catch {
      return this.extractSymbolsRegex(content, filePath, includes, secretTypes);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private visitNode(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    node: any,
    ctx: ParseContext,
    filePath: string,
    includes: string[],
    secretTypes: string[],
    symbols: CppSymbol[],
    content: string
  ): void {
    switch (node.type) {
      case "namespace_definition": {
        const nameNode = node.childForFieldName("name");
        const bodyNode = node.childForFieldName("body");
        if (bodyNode) {
          const newCtx: ParseContext = { ...ctx, currentNamespace: nameNode?.text ?? ctx.currentNamespace };
          for (const child of bodyNode.namedChildren) {
            this.visitNode(child, newCtx, filePath, includes, secretTypes, symbols, content);
          }
        }
        break;
      }

      case "class_specifier":
      case "struct_specifier": {
        const nameNode = node.childForFieldName("name");
        const bodyNode = node.childForFieldName("body");
        if (!nameNode || !bodyNode) break; // skip forward declarations

        const className = nameNode.text;
        const qualifiedName = ctx.currentNamespace ? `${ctx.currentNamespace}::${className}` : className;
        const line = node.startPosition.row + 1;
        const sigLine = content.split("\n")[node.startPosition.row] ?? "";

        symbols.push({
          id: `${filePath}:${line}:${qualifiedName}`,
          name: className,
          qualifiedName,
          kind: node.type === "struct_specifier" ? "struct" : "class",
          filePath,
          line,
          signature: sigLine.trim().replace(/\s*\{.*$/, "").trim(),
          namespace: ctx.currentNamespace,
          includes,
          hasTests: false,
          complexity: "low",
          secretsRedacted: secretTypes,
        });

        // Recurse into class body with class context
        const newCtx: ParseContext = { ...ctx, currentClass: qualifiedName };
        for (const child of bodyNode.namedChildren) {
          this.visitNode(child, newCtx, filePath, includes, secretTypes, symbols, content);
        }
        break;
      }

      case "enum_specifier": {
        const nameNode = node.childForFieldName("name");
        if (!nameNode) break;
        const enumName = nameNode.text;
        const qualifiedName = ctx.currentNamespace ? `${ctx.currentNamespace}::${enumName}` : enumName;
        const line = node.startPosition.row + 1;
        symbols.push({
          id: `${filePath}:${line}:${qualifiedName}`,
          name: enumName,
          qualifiedName,
          kind: "enum",
          filePath,
          line,
          signature: `enum ${enumName}`,
          namespace: ctx.currentNamespace,
          containingClass: ctx.currentClass,
          includes,
          hasTests: false,
          complexity: "low",
          secretsRedacted: secretTypes,
        });
        break;
      }

      case "template_declaration": {
        // Unwrap template — process the inner class or function definition
        for (const child of node.namedChildren) {
          if (child.type !== "template_parameter_list") {
            this.visitNode(child, ctx, filePath, includes, secretTypes, symbols, content);
          }
        }
        break;
      }

      case "function_definition": {
        const sym = this.extractFunctionSymbol(node, ctx, filePath, includes, secretTypes, content);
        if (sym) symbols.push(sym);
        // Do NOT recurse into function body
        break;
      }

      default: {
        // Recurse into all other named children
        for (const child of node.namedChildren) {
          this.visitNode(child, ctx, filePath, includes, secretTypes, symbols, content);
        }
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private extractFunctionSymbol(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    node: any,
    ctx: ParseContext,
    filePath: string,
    includes: string[],
    secretTypes: string[],
    content: string
  ): CppSymbol | null {
    const declaratorNode = node.childForFieldName("declarator");
    if (!declaratorNode) return null;

    const fnDeclarator = this.findFunctionDeclarator(declaratorNode);
    if (!fnDeclarator) return null;

    const innerDeclarator = fnDeclarator.childForFieldName("declarator");
    if (!innerDeclarator) return null;

    const { name, qualifiedScope } = this.extractDeclaratorName(innerDeclarator);
    if (!name || SKIP_KEYWORDS.has(name)) return null;

    // Determine qualified name, kind, and containingClass
    let qualifiedName: string;
    let kind: CppSymbol["kind"];
    let containingClass = ctx.currentClass;

    if (qualifiedScope) {
      // e.g., MyClass::myMethod defined outside the class body
      qualifiedName = `${qualifiedScope}::${name}`;
      kind = "method";
      containingClass = qualifiedScope;
    } else if (ctx.currentClass) {
      qualifiedName = `${ctx.currentClass}::${name}`;
      kind = "method";
    } else if (ctx.currentNamespace) {
      qualifiedName = `${ctx.currentNamespace}::${name}`;
      kind = "function";
    } else {
      qualifiedName = name;
      kind = "function";
    }

    const line = node.startPosition.row + 1;

    // Signature: from function start up to (but not including) the opening brace
    const bodyNode = node.childForFieldName("body");
    const endRow = bodyNode ? bodyNode.startPosition.row : node.endPosition.row;
    const sigLines = content.split("\n").slice(node.startPosition.row, endRow + 1);
    let signature = sigLines.join(" ").replace(/\s+/g, " ").replace(/\s*\{.*$/, "").trim();
    if (signature.length > 200) signature = signature.substring(0, 200) + "...";

    // Complexity: count parameters
    const paramsNode = fnDeclarator.childForFieldName("parameters");
    const paramCount = paramsNode
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? paramsNode.namedChildren.filter((c: any) => c.type === "parameter_declaration").length
      : 0;

    return {
      id: `${filePath}:${line}:${qualifiedName}`,
      name,
      qualifiedName,
      kind,
      filePath,
      line,
      signature,
      containingClass,
      namespace: ctx.currentNamespace,
      includes,
      hasTests: false,
      complexity: paramCount <= 2 ? "low" : paramCount <= 5 ? "medium" : "high",
      secretsRedacted: secretTypes,
    };
  }

  // Navigate through pointer/reference/cv-qualified declarators to find function_declarator
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private findFunctionDeclarator(node: any): any | null {
    if (node.type === "function_declarator") return node;
    for (const child of node.namedChildren) {
      const found = this.findFunctionDeclarator(child);
      if (found) return found;
    }
    return null;
  }

  // Extract the function name and optional qualifying scope from a declarator node
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private extractDeclaratorName(node: any): { name: string; qualifiedScope?: string } {
    switch (node.type) {
      case "identifier":
      case "field_identifier":
        return { name: node.text };

      case "destructor_name":
        return { name: node.text }; // e.g. ~MyClass

      case "operator_name":
        return { name: node.text }; // e.g. operator==

      case "qualified_identifier": {
        const nameNode = node.childForFieldName("name");
        const scopeNode = node.childForFieldName("scope");
        if (!nameNode) return { name: "" };
        const { name } = this.extractDeclaratorName(nameNode);
        return { name, qualifiedScope: scopeNode?.text };
      }

      default:
        // Best-effort: grab text before first '('
        return { name: (node.text ?? "").split("(")[0].trim() };
    }
  }

  // ── Regex fallback (Phase 1 parser) ────────────────────────────────────────

  private extractSymbolsRegex(
    content: string,
    filePath: string,
    includes: string[],
    secretTypes: string[]
  ): CppSymbol[] {
    const symbols: CppSymbol[] = [];
    const lines = content.split("\n");
    let currentNamespace: string | undefined;
    let currentClass: string | undefined;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNum = i + 1;

      const nsMatch = line.match(/^namespace\s+(\w+)\s*\{?/);
      if (nsMatch) currentNamespace = nsMatch[1];

      const classMatch = line.match(/^(?:class|struct)\s+(\w+)(?:\s*[:{][^{]*)?(?:\s*\{)?/);
      if (classMatch && !line.includes(";")) {
        currentClass = classMatch[1];
        symbols.push({
          id: `${filePath}:${lineNum}:${classMatch[1]}`,
          name: classMatch[1],
          qualifiedName: currentNamespace ? `${currentNamespace}::${classMatch[1]}` : classMatch[1],
          kind: line.trimStart().startsWith("struct") ? "struct" : "class",
          filePath,
          line: lineNum,
          signature: line.trim().replace(/\s*\{.*$/, "").trim(),
          namespace: currentNamespace,
          includes,
          hasTests: false,
          complexity: "low",
          secretsRedacted: secretTypes,
        });
      }

      const fnMatch = line.match(
        /^[\w:*&<>\s]+\s+(\w+)\s*\(([^)]*)\)\s*(?:const|override|noexcept|final|\s)*\s*(?:\{|;|=\s*(?:0|default|delete))/
      );
      if (fnMatch) {
        const fnName = fnMatch[1];
        if (SKIP_KEYWORDS.has(fnName)) continue;
        if (line.trimStart().startsWith("//") || line.trimStart().startsWith("*")) continue;

        const qualifiedName = currentClass
          ? `${currentClass}::${fnName}`
          : currentNamespace
          ? `${currentNamespace}::${fnName}`
          : fnName;

        symbols.push({
          id: `${filePath}:${lineNum}:${qualifiedName}`,
          name: fnName,
          qualifiedName,
          kind: currentClass ? "method" : "function",
          filePath,
          line: lineNum,
          signature: line.trim().replace(/\s*\{.*$/, "").trim(),
          containingClass: currentClass,
          namespace: currentNamespace,
          includes,
          hasTests: false,
          complexity: this.estimateComplexity(fnMatch[2]),
          secretsRedacted: secretTypes,
        });
      }
    }
    return symbols;
  }

  private estimateComplexity(params: string): "low" | "medium" | "high" {
    const count = params.split(",").filter((p) => p.trim()).length;
    if (count <= 2) return "low";
    if (count <= 5) return "medium";
    return "high";
  }

  // ── Persistence ────────────────────────────────────────────────────────────

  private persistSymbols(symbols: CppSymbol[]): void {
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO symbols
        (id, name, qualified_name, kind, file_path, line, signature,
         containing_class, namespace, includes, has_tests, complexity,
         last_modified, secrets_redacted)
      VALUES
        (@id, @name, @qualifiedName, @kind, @filePath, @line, @signature,
         @containingClass, @namespace, @includes, @hasTests, @complexity,
         @lastModified, @secretsRedacted)
    `);
    this.db.transaction((syms: CppSymbol[]) => {
      for (const s of syms) {
        insert.run({
          ...s,
          qualifiedName: s.qualifiedName,
          filePath: s.filePath,
          containingClass: s.containingClass ?? null,
          namespace: s.namespace ?? null,
          includes: JSON.stringify(s.includes),
          hasTests: s.hasTests ? 1 : 0,
          secretsRedacted: JSON.stringify(s.secretsRedacted),
          lastModified: s.lastModified ?? null,
        });
      }
    })(symbols);
  }

  private persistFileIncludes(filePath: string, includes: string[]): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO file_includes (file_path, includes) VALUES (?, ?)
    `).run(filePath, JSON.stringify(includes));
  }

  // ── Query API ──────────────────────────────────────────────────────────────

  searchSymbols(query: string, limit = 20): CppSymbol[] {
    const rows = this.db.prepare(`
      SELECT * FROM symbols
      WHERE name LIKE ? OR qualified_name LIKE ? OR signature LIKE ?
      ORDER BY
        CASE WHEN name = ? THEN 0 WHEN name LIKE ? THEN 1 ELSE 2 END, file_path
      LIMIT ?
    `).all(`%${query}%`, `%${query}%`, `%${query}%`, query, `${query}%`, limit) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSymbol(r));
  }

  getSymbol(name: string): CppSymbol | null {
    const row = this.db.prepare(`
      SELECT * FROM symbols WHERE qualified_name = ? OR name = ? LIMIT 1
    `).get(name, name) as Record<string, unknown> | undefined;
    return row ? this.rowToSymbol(row) : null;
  }

  getSymbolsInFile(filePath: string): CppSymbol[] {
    const rows = this.db.prepare(
      `SELECT * FROM symbols WHERE file_path = ? ORDER BY line`
    ).all(filePath) as Record<string, unknown>[];
    return rows.map((r) => this.rowToSymbol(r));
  }

  getFileIncludes(filePath: string): string[] {
    const row = this.db.prepare(
      `SELECT includes FROM file_includes WHERE file_path = ?`
    ).get(filePath) as { includes: string } | undefined;
    return row ? JSON.parse(row.includes) : [];
  }

  getStats(): { totalSymbols: number; totalFiles: number; totalCmakeTargets: number; totalIncludeEdges: number } {
    const s = (this.db.prepare("SELECT COUNT(*) as c FROM symbols").get() as { c: number }).c;
    const f = (this.db.prepare("SELECT COUNT(*) as c FROM file_includes").get() as { c: number }).c;
    let t = 0, ie = 0;
    try {
      t = (this.db.prepare("SELECT COUNT(*) as c FROM cmake_targets").get() as { c: number }).c;
    } catch { /* cmake_targets not yet created — run indexer first */ }
    try {
      ie = (this.db.prepare("SELECT COUNT(*) as c FROM file_include_edges").get() as { c: number }).c;
    } catch { /* file_include_edges not yet created — run indexer first */ }
    return { totalSymbols: s, totalFiles: f, totalCmakeTargets: t, totalIncludeEdges: ie };
  }

  private rowToSymbol(row: Record<string, unknown>): CppSymbol {
    return {
      id: row.id as string,
      name: row.name as string,
      qualifiedName: row.qualified_name as string,
      kind: row.kind as CppSymbol["kind"],
      filePath: row.file_path as string,
      line: row.line as number,
      signature: row.signature as string,
      containingClass: row.containing_class as string | undefined,
      namespace: row.namespace as string | undefined,
      includes: JSON.parse(row.includes as string),
      hasTests: (row.has_tests as number) === 1,
      complexity: row.complexity as CppSymbol["complexity"],
      lastModified: row.last_modified as string | undefined,
      secretsRedacted: JSON.parse(row.secrets_redacted as string),
    };
  }
}
