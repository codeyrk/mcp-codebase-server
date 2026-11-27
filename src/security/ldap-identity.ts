// src/security/ldap-identity.ts
// Resolves current developer identity via LDAP/AD.
// Falls back to OS username in degraded mode — server always starts.

import { execSync } from "child_process";

export interface DeveloperIdentity {
  uid: string;
  displayName?: string;
  email?: string;
  groups?: string[];
  source: "ldap" | "os" | "unknown";
  degraded: boolean;
}

export async function resolveDeveloperIdentity(
  ldapUrl?: string,
  ldapBaseDn?: string,
  ldapBindDn?: string,
  ldapBindPassword?: string
): Promise<DeveloperIdentity> {
  // Try LDAP if configured
  if (ldapUrl && ldapBaseDn) {
    try {
      const { Client } = await import("ldapts");
      const client = new Client({ url: ldapUrl, timeout: 3000 });

      if (ldapBindDn && ldapBindPassword) {
        await client.bind(ldapBindDn, ldapBindPassword);
      }

      const osUser = getOsUsername();
      const { searchEntries } = await client.search(ldapBaseDn, {
        filter: `(uid=${osUser})`,
        attributes: ["uid", "cn", "mail", "memberOf"],
      });
      await client.unbind();

      if (searchEntries.length > 0) {
        const entry = searchEntries[0];
        return {
          uid: String(entry.uid ?? osUser),
          displayName: String(entry.cn ?? ""),
          email: String(entry.mail ?? ""),
          groups: Array.isArray(entry.memberOf)
            ? entry.memberOf.map(String)
            : entry.memberOf
            ? [String(entry.memberOf)]
            : [],
          source: "ldap",
          degraded: false,
        };
      }
    } catch (err) {
      console.warn(`[identity] LDAP unavailable, falling back to OS user: ${err}`);
    }
  }

  // Degraded mode — use OS username
  const osUser = getOsUsername();
  return {
    uid: osUser,
    source: ldapUrl ? "os" : "unknown",
    degraded: !!ldapUrl, // only degraded if LDAP was configured but failed
  };
}

function getOsUsername(): string {
  try {
    return execSync("whoami", { encoding: "utf-8" }).trim();
  } catch {
    return "unknown";
  }
}
