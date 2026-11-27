// src/security/output-validator.ts
// Final safety net — validates that no tool response accidentally contains
// raw secret values before it is sent to the external AI.
// This is a defence-in-depth layer: the scrubber runs at index time,
// this runs at response time.

const LEAK_PATTERNS: Array<{ id: string; pattern: RegExp }> = [
  { id: "internal_ip",    pattern: /172\.20\.\d{1,3}\.\d{1,3}/ },
  { id: "debug_token",    pattern: /debug=secret/i },
  { id: "pem_key",        pattern: /-----BEGIN .{0,20}PRIVATE KEY-----/ },
  { id: "flask_secret",   pattern: /(WTF_CSRF_SECRET_KEY|SECRET_KEY)\s*=\s*['"][^'"]{3,}['"]/ },
  { id: "auth_token_val", pattern: /X_AUTH_TOKEN\s*=\s*['"][^'"]+['"]/ },
];

export interface ValidationResult {
  safe: boolean;
  violations: string[];
}

export function validateOutput(output: string): ValidationResult {
  const violations: string[] = [];

  for (const { id, pattern } of LEAK_PATTERNS) {
    if (pattern.test(output)) {
      violations.push(id);
    }
  }

  return { safe: violations.length === 0, violations };
}
