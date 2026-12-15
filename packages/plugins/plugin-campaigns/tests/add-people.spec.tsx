// @vitest-environment jsdom
/**
 * Stage 4c screen (plan PAR-9192 rev 2, 5.5): the Add people button. Import a file: map columns, preview counts, say
 * where they came from and why, confirm. Add one. Pick from CRM only for our own campaign. A launched campaign lists
 * the new people with an Enroll button. Pure helpers: the heading row and the column guess.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddPeople, NewPeoplePanel, csvHeaders, guessColumns, type AddPeopleApi, type ApplyResult } from "../src/ui/add-people.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COUNTS = { total: 1000, new: 900, duplicate: 60, suppressed: 20, invalid: 20, noOptIn: 5 };
const DONE: ApplyResult = { counts: COUNTS, rows: [], added: 900, cannotText: 5, crm: null };

function fakeApi(over: Partial<AddPeopleApi> = {}): AddPeopleApi {
  return {
    preview: vi.fn(async () => ({ counts: COUNTS, rows: Array.from({ length: 200 }, (_, line) => ({ line: line + 1, name: `A very long name ${"x".repeat(80)}`, email: `p${line}@example.test`, phone: null, status: "new" as const })) })),
    importFile: vi.fn(async () => DONE),
    addOne: vi.fn(async () => ({ ...DONE, added: 1 })),
    contacts: vi.fn(async () => ({ tag: "expo", tags: ["expo", "vip"], contacts: [{ id: "c1", name: "Dan", email: "dan@x.test", tagged: false }, { id: "c2", name: "Eve", email: null, tagged: true }] })),
    tick: vi.fn(async (ids: string[]) => ({ tag: "expo", count: ids.length, crm: { plugin: "partnersinbiz.crm", action: "crm.bulk-tag-contacts", params: { contactIds: ids } } })),
    runCrm: vi.fn(async () => ({})),
    members: vi.fn(async () => ({ members: [] })),
    ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
});

async function settle() {
  for (let i = 0; i < 4; i++) await act(async () => { for (let j = 0; j < 20; j++) await Promise.resolve(); });
}
const button = (text: RegExp) => [...document.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""));
async function click(text: RegExp) {
  const target = button(text);
  expect(target, String(text)).toBeTruthy();
  await act(async () => { target!.click(); });
  await settle();
}
function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}
async function fill(label: RegExp, value: string) {
  const field = [...document.querySelectorAll("label")].find((l) => label.test(l.textContent ?? ""));
  const el = field?.querySelector("input, select") as HTMLInputElement | HTMLSelectElement | null | undefined;
  expect(el, String(label)).toBeTruthy();
  await act(async () => { setValue(el!, value); });
}
async function chooseFile(text: string, name = "people.csv") {
  const input = document.querySelector<HTMLInputElement>("input[type=file]")!;
  const file = new File([text], name, { type: "text/csv" });
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
}

describe("csv helpers", () => {
  it("reads the heading row with quotes and a byte order mark, and guesses the columns", () => {
    expect(csvHeaders('\uFEFF"Full name",E-mail,"Mobile, work"\nAda,a@b.test,1')).toEqual(["Full name", "E-mail", "Mobile, work"]);
    expect(csvHeaders("")).toEqual([]);
    expect(guessColumns(["Full name", "E-mail", "Mobile, work"])).toEqual({ name: "Full name", email: "E-mail", phone: "Mobile, work" });
    expect(guessColumns(["town"])).toEqual({ name: null, email: null, phone: null });
  });
});

describe("Add people", () => {
  it("imports a file: preview counts first, then confirm needs source and lawful basis", async () => {
    const api = fakeApi();
    const onChanged = vi.fn();
    await act(async () => { root.render(createElement(AddPeople, { api, own: false, onChanged })); });
    await click(/^Add people$/);
    expect(button(/Pick from CRM/)).toBeUndefined();
    await chooseFile("Name,Email\nAda,ada@x.test");
    await click(/Preview the counts/);
    expect(api.preview).toHaveBeenCalledWith({ csv: "Name,Email\nAda,ada@x.test", columns: { name: "Name", email: "Email", phone: null } });
    expect(document.body.textContent).toContain("1000 rows in the file: 900 new");
    expect(document.body.textContent).toContain("20 on the do-not-contact list");
    expect(document.body.textContent).toContain("Showing the first 50 of 200 rows");
    expect(document.body.textContent).toContain("never into our contacts");
    expect((button(/^Add 900 people$/) as HTMLButtonElement).disabled).toBe(true);
    await fill(/Where did these people come from/, "Expo sheet");
    await fill(/Why may we contact them/, "consent");
    await click(/^Add 900 people$/);
    expect(api.importFile).toHaveBeenCalledWith({ csv: "Name,Email\nAda,ada@x.test", columns: { name: "Name", email: "Email", phone: null }, source: "Expo sheet", lawfulBasis: "consent" });
    expect(api.runCrm).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledWith("900 people added. 5 people cannot get texts (no opt-in).");
  });

  it("an empty file is refused before anything is sent", async () => {
    const api = fakeApi();
    await act(async () => { root.render(createElement(AddPeople, { api, own: false, onChanged: vi.fn() })); });
    await click(/^Add people$/);
    await chooseFile("   \n");
    expect(document.body.textContent).toContain("That file is empty");
    expect(button(/Preview the counts/)).toBeUndefined();
    expect(api.preview).not.toHaveBeenCalled();
  });

  it("shows the worker's refusal and keeps the dialog open", async () => {
    const api = fakeApi({ preview: vi.fn(async () => { throw new Error("client lists cannot be sent to yet"); }) });
    await act(async () => { root.render(createElement(AddPeople, { api, own: false, onChanged: vi.fn() })); });
    await click(/^Add people$/);
    await chooseFile("Name,Email\nAda,ada@x.test");
    await click(/Preview the counts/);
    expect(document.querySelector("[role=alert]")?.textContent).toBe("client lists cannot be sent to yet");
  });

  it("our own campaign hands the CRM call to the CRM and may pick from it", async () => {
    const crm = { plugin: "partnersinbiz.crm", action: "crm.import-contacts", params: { csv: "x" } };
    const api = fakeApi({ addOne: vi.fn(async () => ({ ...DONE, added: 0, crm })) });
    const onChanged = vi.fn();
    await act(async () => { root.render(createElement(AddPeople, { api, own: true, onChanged })); });
    await click(/^Add people$/);
    await click(/^Add one$/);
    await fill(/^Name/, "Ada");
    await fill(/^Email/, "ada@x.test");
    await fill(/Where did these people come from/, "Phone call");
    await fill(/Why may we contact them/, "contract");
    await click(/Add this person/);
    expect(api.runCrm).toHaveBeenCalledWith(crm);
    expect(onChanged).toHaveBeenCalledWith("Ada added.");
  });

  it("pick from CRM ticks people who are not yet tagged and tags them through the CRM", async () => {
    const api = fakeApi();
    const onChanged = vi.fn();
    await act(async () => { root.render(createElement(AddPeople, { api, own: true, onChanged })); });
    await click(/^Add people$/);
    await click(/Pick from CRM/);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
    await settle();
    expect(document.body.textContent).toContain("already in");
    await click(/Tick all 1 not yet tagged/);
    await click(/^Add 1 person$/);
    expect(api.tick).toHaveBeenCalledWith(["c1"]);
    expect(api.runCrm).toHaveBeenCalledWith({ plugin: "partnersinbiz.crm", action: "crm.bulk-tag-contacts", params: { contactIds: ["c1"] } });
    expect(onChanged).toHaveBeenCalledWith("1 contact tagged expo.");
  });

  it("a client campaign picks from the client's leads: 200 leads, long names, mixed consent; only leads with consent can be ticked", async () => {
    const blocked = [null, "no_consent", "consent_inactive", "not_reachable"] as const;
    const leads = Array.from({ length: 200 }, (_, i) => {
      const b = blocked[i % 4]!;
      return { leadId: `l${i}`, name: `Lead ${i} ${"Longname".repeat(12)}`, email: b === "not_reachable" ? null : `l${i}@acme.test`, phone: null, handle: b === "not_reachable" ? `@lead${i}` : null, source: "form", pickable: b === null, blocked: b, added: i === 0 };
    });
    const api = fakeApi({
      leads: vi.fn(async () => ({ listName: "Expo", leads, nextCursor: "p2" })),
      pickLeads: vi.fn(async (ids: string[]) => ({ added: ids.length, counts: COUNTS, listName: "Expo" })),
    });
    const onChanged = vi.fn();
    await act(async () => { root.render(createElement(AddPeople, { api, own: false, onChanged })); });
    await click(/^Add people$/);
    await click(/Pick from CRM/);
    expect(api.contacts).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("No consent on record");
    expect(document.body.textContent).toContain("Consent withdrawn or expired");
    expect(document.body.textContent).toContain("Not reachable: social only");
    expect(document.body.textContent).toContain("150 cannot");
    const box = (name: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
    expect(box(leads[1]!.name).disabled).toBe(true);
    expect(box(leads[3]!.name).disabled).toBe(true);
    expect(box(leads[0]!.name)).toMatchObject({ disabled: true, checked: true });
    expect(box(leads[4]!.name).disabled).toBe(false);
    // 50 with consent, one already on the list.
    await click(/Tick all 49 with consent/);
    expect(button(/Show more leads/)).toBeTruthy();
    await click(/^Add 49 leads$/);
    const picked = (api.pickLeads as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string[];
    expect(picked).toHaveLength(49);
    expect(picked.every((id) => Number(id.slice(1)) % 4 === 0 && id !== "l0")).toBe(true);
    expect(onChanged).toHaveBeenCalledWith("49 leads added to Expo.");
  });

  it("a failed lead load shows the error and Try again, never \"no leads\"", async () => {
    const leads = vi.fn()
      .mockRejectedValueOnce(new Error("The CRM did not answer."))
      .mockResolvedValueOnce({ listName: "Expo", leads: [{ leadId: "l1", name: "Ada", email: "a@x.test", phone: null, handle: null, source: "form", pickable: true, blocked: null, added: false }], nextCursor: null });
    const api = fakeApi({ leads, pickLeads: vi.fn(async () => ({ added: 0, counts: COUNTS, listName: "Expo" })) });
    await act(async () => { root.render(createElement(AddPeople, { api, own: false, onChanged: vi.fn() })); });
    await click(/^Add people$/);
    await click(/Pick from CRM/);
    expect(document.body.textContent).toContain("The CRM did not answer.");
    expect(document.body.textContent).not.toContain("no leads");
    expect(button(/Tick all/)).toBeUndefined();
    await click(/^Try again$/);
    expect(leads).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain("The CRM did not answer.");
    expect(button(/Tick all 1 with consent/)).toBeTruthy();
  });
});

describe("new people on a launched campaign", () => {
  it("says how many match and lets a person enroll one", async () => {
    const onEnroll = vi.fn();
    const people = Array.from({ length: 8 }, (_, i) => ({ contactId: `c${i}`, name: i === 0 ? null : `Person ${i}`, email: `p${i}@x.test` }));
    await act(async () => { root.render(createElement(NewPeoplePanel, { count: 8, people, busy: false, onEnroll })); });
    expect(document.body.textContent).toContain("8 new people match this audience");
    expect(document.querySelectorAll("li")).toHaveLength(5);
    await click(/^Enroll$/);
    expect(onEnroll).toHaveBeenCalledWith("c0");
    await click(/Show all/);
    expect(document.querySelectorAll("li")).toHaveLength(8);
  });

  it("renders nothing when nobody is new", async () => {
    await act(async () => { root.render(createElement(NewPeoplePanel, { count: 0, people: [], busy: false, onEnroll: vi.fn() })); });
    expect(container.textContent).toBe("");
  });
});
