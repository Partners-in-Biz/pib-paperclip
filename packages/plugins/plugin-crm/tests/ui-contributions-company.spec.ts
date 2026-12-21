/**
 * PAR-21663: the CRM pages ask the host's `ui-contributions` for the company being viewed, not the cross-company
 * intersection. The CRM package has no React in its own dependencies, so this spec reads the shipped UI source (as
 * access.spec.ts does) and requires the company at every pib-plugin-ui reader: `useUiContributions(<company>)`,
 * `useGroupedNav("<key>", <company>)` and `<ClientWorkspaceBar companyId=...>`. A call site that drops the company,
 * or a new one added without it, fails here. The request URL itself is tested in pib-plugin-ui.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const UI = join(import.meta.dirname, "..", "src", "ui");

function sources(dir: string): Array<{ file: string; text: string }> {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) ? [{ file: path, text: readFileSync(path, "utf8") }] : [];
  });
}

/** The text between the call's opening and matching closing parenthesis. */
function callArgs(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")" && --depth === 0) return text.slice(from + 1, i);
  }
  throw new Error("unclosed call");
}

function calls(name: string): Array<{ file: string; args: string }> {
  return sources(UI).flatMap(({ file, text }) =>
    [...text.matchAll(new RegExp(`\\b${name}\\(`, "g"))].map((m) => ({ file, args: callArgs(text, m.index! + name.length).trim() })),
  );
}

/** Each JSX opening tag of `name`, up to its closing `>` at the top level of braces. */
function tags(name: string): string[] {
  return sources(UI).flatMap(({ text }) =>
    [...text.matchAll(new RegExp(`<${name}\\b`, "g"))].map((m) => {
      let depth = 0;
      for (let i = m.index!; i < text.length; i += 1) {
        if (text[i] === "{") depth += 1;
        else if (text[i] === "}") depth -= 1;
        else if (text[i] === ">" && depth === 0) return text.slice(m.index!, i + 1);
      }
      throw new Error("unclosed tag");
    }),
  );
}

describe("CRM reads ui-contributions for the viewed company (PAR-21663)", () => {
  it("every useUiContributions call passes the host company", () => {
    const found = calls("useUiContributions");
    expect(found.length).toBeGreaterThanOrEqual(4); // CRM list, client workspace, company and contact details
    for (const call of found) expect(call.args, call.file).toMatch(/companyId/i);
  });

  it("the sidebar row asks useGroupedNav with the host company", () => {
    const found = calls("useGroupedNav");
    expect(found).toHaveLength(1);
    expect(found[0]!.args).toMatch(/^"partnersinbiz\.crm",\s*context\.companyId$/);
  });

  it("the client workspace tab bar gets the company", () => {
    const found = tags("ClientWorkspaceBar");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/\bcompanyId=\{companyId\}/);
  });
});
