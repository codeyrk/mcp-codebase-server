// src/security/secret-scrubber.ts
// Scrubs secrets from file content BEFORE indexing.
// INVARIANT: Raw secret values never enter the index or any tool response.
// All matches are replaced with [REDACTED:<type>] placeholders.

export interface ScrubResult {
  content: string;                  // Sanitized content safe for indexing
  redactions: RedactionRecord[];    // What was found and replaced
  hasSecrets: boolean;
}

export interface RedactionRecord {
  type: string;       // e.g. "internal_ip", "api_key", "pem_key"
  file: string;       // File path where secret was found
  line: number;       // Approximate line number
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
}

// Each rule: pattern to match → replacement placeholder + metadata
interface ScrubRule {
  id: string;
  type: string;
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
  pattern: RegExp;
  placeholder: string;
}

const SCRUB_RULES: ScrubRule[] = [
  // ── CRITICAL: Known production secrets from audit ──────────────────────────
  {
    id: "internal-ip-172-20",
    type: "internal_ip",
    severity: "CRITICAL",
    pattern: /172\.20\.\d{1,3}\.\d{1,3}/g,
    placeholder: "[REDACTED:internal_ip]",
  },
  {
    id: "debug-secret-param",
    type: "debug_token",
    severity: "CRITICAL",
    pattern: /debug=secret/gi,
    placeholder: "[REDACTED:debug_token]",
  },
  {
    id: "flask-secret-key",
    type: "flask_secret",
    severity: "CRITICAL",
    pattern: /(SECRET_KEY|WTF_CSRF_SECRET_KEY)\s*=\s*['"][^'"]{3,}['"]/g,
    placeholder: "[REDACTED:flask_secret]",
  },

  // ── HIGH: Private keys and certificates ───────────────────────────────────
  {
    id: "pem-private-key",
    type: "pem_private_key",
    severity: "HIGH",
    pattern: /-----BEGIN (EC |RSA |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (EC |RSA |DSA |OPENSSH )?PRIVATE KEY-----/g,
    placeholder: "[REDACTED:pem_private_key]",
  },
  {
    id: "pem-certificate",
    type: "pem_certificate",
    severity: "HIGH",
    pattern: /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
    placeholder: "[REDACTED:pem_certificate]",
  },

  // ── HIGH: Auth tokens and credentials ─────────────────────────────────────
  {
    id: "x-auth-token",
    type: "auth_token",
    severity: "HIGH",
    pattern: /X_AUTH_TOKEN\s*=\s*['"][^'"]+['"]/g,
    placeholder: "[REDACTED:auth_token]",
  },
  {
    id: "hardcoded-password-field",
    type: "hardcoded_password",
    severity: "HIGH",
    pattern: /password\s*=\s*["'][^"']{3,}["']/gi,
    placeholder: "[REDACTED:hardcoded_password]",
  },
  {
    id: "hardcoded-username-password-json",
    type: "credential_pair",
    severity: "HIGH",
    pattern: /"(username|password)"\s*:\s*"[^"]+"/gi,
    placeholder: "[REDACTED:credential_pair]",
  },

  // ── MEDIUM: Base64-encoded keys and tokens ────────────────────────────────
  {
    id: "base64-key-assignment",
    type: "base64_key",
    severity: "MEDIUM",
    // Base64 strings >40 chars assigned to key/token/secret variables
    pattern: /(key|token|secret|partner)\s*[=:]\s*["']([A-Za-z0-9+/=]{40,})["']/gi,
    placeholder: "[REDACTED:base64_key]",
  },

  // ── LOW: Test/mock credentials (still redact) ─────────────────────────────
  {
    id: "ssl-cert-password-arg",
    type: "ssl_cert_password",
    severity: "LOW",
    pattern: /load_cert_chain\([^)]*password\s*=\s*["'][^"']+["'][^)]*\)/g,
    placeholder: "[REDACTED:ssl_cert_password]",
  },
];

export class SecretScrubber {
  scrub(content: string, filePath: string): ScrubResult {
    let sanitized = content;
    const redactions: RedactionRecord[] = [];

    for (const rule of SCRUB_RULES) {
      // Reset lastIndex for global regexes
      rule.pattern.lastIndex = 0;

      const matches = [...sanitized.matchAll(rule.pattern)];
      if (matches.length === 0) continue;

      for (const match of matches) {
        const lineNumber = this.getLineNumber(sanitized, match.index ?? 0);
        redactions.push({
          type: rule.type,
          file: filePath,
          line: lineNumber,
          severity: rule.severity,
        });
      }

      // Replace all matches
      rule.pattern.lastIndex = 0;
      sanitized = sanitized.replace(rule.pattern, rule.placeholder);
    }

    return {
      content: sanitized,
      redactions,
      hasSecrets: redactions.length > 0,
    };
  }

  private getLineNumber(content: string, index: number): number {
    return content.substring(0, index).split("\n").length;
  }

  // Returns a summary safe for logging (no secret values)
  summarizeRedactions(redactions: RedactionRecord[]): string {
    if (redactions.length === 0) return "No secrets found";
    const counts = redactions.reduce<Record<string, number>>((acc, r) => {
      acc[r.type] = (acc[r.type] ?? 0) + 1;
      return acc;
    }, {});
    return Object.entries(counts)
      .map(([type, count]) => `${type}×${count}`)
      .join(", ");
  }
}
