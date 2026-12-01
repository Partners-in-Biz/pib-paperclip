/**
 * Which stored grants change under PAR-15255 3.4 (G7): a grant that holds, under scope `linked`, an item with no
 * company to limit by is refused from now on. Pure: the read-only script
 * (`scripts/count-access-grant-changes.ts`) feeds it every company's stored rows.
 */
import { clean, nonScopableLinkedKeys } from "../permissions.js";

export interface StoredGrantRow {
  companyId: string;
  /** The row's `state_key`, `u:<userId>`. */
  stateKey: string;
  value: unknown;
}

export interface CompanyGrantChanges {
  companyId: string;
  grants: number;
  /** Grants that change, with the keys the guard now refuses. */
  changed: Array<{ userId: string; keys: string[] }>;
}

export function grantChangesByCompany(rows: readonly StoredGrantRow[]): CompanyGrantChanges[] {
  const out = new Map<string, CompanyGrantChanges>();
  for (const row of rows) {
    if (!row.stateKey.startsWith("u:")) continue;
    const userId = row.stateKey.slice(2);
    const entry = out.get(row.companyId) ?? { companyId: row.companyId, grants: 0, changed: [] };
    out.set(row.companyId, entry);
    const grant = clean(row.value, userId);
    if (!grant) continue;
    entry.grants += 1;
    const keys = nonScopableLinkedKeys(grant);
    if (keys.length) entry.changed.push({ userId, keys });
  }
  return [...out.values()].sort((a, b) => a.companyId.localeCompare(b.companyId));
}
