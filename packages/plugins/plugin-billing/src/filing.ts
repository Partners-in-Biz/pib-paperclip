/**
 * Drive filing for paid invoices: when an invoice becomes paid in full, open one filing issue for the
 * Account Manager to save the printable invoice to the client's Contracts & Quotes folder. The rendered
 * invoice rides on the issue as the `invoice` document (printable HTML as-is); no link is in the body.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createWorkIssue, formatMoneyMinor, PIB_PLUGINS, resolveClientProjectId, type ClientKind, type WakeActor } from "@partnersinbiz/pib-plugin-kit";
import { iso } from "./dates.js";
import { isCanaryRef } from "./canary.js";
import type { InvoiceRow } from "./db.js";
import { invoiceHtmlFrom, invoiceView } from "./invoices.js";
import { loadBilling } from "./config.js";
import { WORK_ORIGINS } from "./origins.js";
import { assigneeOf, workRoute } from "./routing.js";

export const INVOICE_TO_FILE_KEY = "invoice";
const TOPIC_MAX = 100;

/** Path separators, control characters and characters that break a file name or the text around it, out of a Drive name part. */
const safe = (text: string) => text.replace(/[/\\:*?"<>|`\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim();

/** The first line of the first invoice line, whole up to 100 characters, else cut after its last whole word. */
function fileTopic(description: string): string {
  const topic = safe(description.split(/\r?\n/)[0] ?? "");
  if (topic.length <= TOPIC_MAX) return topic;
  const space = topic.lastIndexOf(" ", TOPIC_MAX);
  return topic.slice(0, space > 0 ? space : TOPIC_MAX);
}

/** The steps the assignee follows: build the PDF and save it with the CRM Drive tools. */
function filingBody(input: { invoice: InvoiceRow; client: string; total: string; fileName: string; projectId: string | null }): string {
  const { invoice, client, total, fileName, projectId } = input;
  return [
    `Invoice ${invoice.number} for \`${client}\` (${total}) is paid. Save the invoice PDF to Drive.`,
    "",
    projectId
      ? `**Client project id:** \`${projectId}\``
      : `**Client project id:** not found. Find the project with \`partnersinbiz.crm:list-client-projects\` (client ${invoice.customer_kind} \`${safe(invoice.customer_ref)}\`).`,
    `**File name:** \`${fileName}\``,
    "",
    "**What to do:**",
    `1. Build the PDF into \`$PAPERCLIP_TMPDIR\` (\`drive_file_save\` refuses \`$TMPDIR\`): \`bash <pib-drive-saving skill dir>/scripts/drive-file.sh invoice-pdf ${invoice.id} <outFile>\``,
    "2. `partnersinbiz.crm:drive_folder_resolve` {entity_type: \"project\", entity_id: <project id>}. The path must be under `Clients/`. If it is under another branch, use another project of this client. If not_found, stop, comment \"client folder missing\" and hand the issue to the Head of Engineering. Do this before saving: `drive_file_save` creates a missing folder by itself.",
    `3. \`partnersinbiz.crm:drive_files_list\` {projectId, subfolder: "Contracts & Quotes", nameContains: "${invoice.number}"}. If the file name above is there, skip the save and report its id.`,
    `4. \`partnersinbiz.crm:drive_file_save\` {projectId, subfolder: "Contracts & Quotes", fileKind: "client", mimeType: "application/pdf", path: <outFile>, name: <the File name above>}. If it answers with a jobId, poll \`partnersinbiz.crm:drive_transfer_status\` until done.`,
    "5. Run `drive_files_list` again as a read-back, then close with the file name and the Drive id (`driveFileId` from the save, or the id inside the listed file's url), never a link.",
    "",
    "**Filing rules:**",
    "- If a call fails, post the exact error.",
    "- No deletes. Never call any permission or sharing tool. No links.",
    `- The printable HTML is also on this issue as document \`${INVOICE_TO_FILE_KEY}\`.`,
  ].join("\n");
}

/** Open the filing issue once per paid invoice (deduped by origin). Skips canary clients. */
export async function openInvoiceFilingIssue(ctx: PluginContext, invoice: InvoiceRow, paidAt: unknown, cause: WakeActor | null = null): Promise<string | null> {
  if (invoice.status !== "paid" || isCanaryRef(invoice.customer_ref)) return null;
  const originId = `${WORK_ORIGINS.driveFileInvoice}${invoice.id}`;
  const originKind = `plugin:${PIB_PLUGINS.billing}` as const;
  const existing = await ctx.issues.list({ companyId: invoice.company_id, originKind, originId, limit: 1 }).catch(() => []);

  const { settings } = await loadBilling(ctx, invoice.company_id);
  const view = await invoiceView(ctx, invoice, settings);
  const client = safe(String(view.customer.name ?? "")) || "Client";
  const topic = fileTopic(view.lines[0]?.description ?? "");
  const label = [invoice.number, topic].filter(Boolean).join(" ");
  const fileName = `${(iso(paidAt) ?? new Date().toISOString()).slice(0, 10)} ${client} invoice ${label} (paid) v01.pdf`;
  const total = formatMoneyMinor(view.totalMinor, invoice.currency);

  // The CRM's link to the client's project. A failed or empty lookup never stops the issue; the body says how to find it.
  const projectId = existing[0] ? null : await resolveClientProjectId(ctx, invoice.company_id, { kind: invoice.customer_kind as ClientKind, id: invoice.customer_ref })
    .then((choice) => choice.projectId, () => null);

  // On a replay the issue exists; the upsert below re-attaches the document if an earlier attempt failed after creating it.
  const issue = existing[0] ?? await createWorkIssue(ctx, {
    companyId: invoice.company_id,
    wakeActor: cause,
    title: `File paid invoice ${invoice.number} (${client})`.slice(0, 200),
    description: filingBody({ invoice, client, total, fileName, projectId }),
    originKind,
    originId,
    ...assigneeOf(await workRoute(ctx, invoice.company_id)),
    wakeReason: "A paid invoice needs to be saved to Drive",
  });
  await ctx.issues.documents.upsert({
    issueId: issue.id,
    companyId: invoice.company_id,
    key: INVOICE_TO_FILE_KEY,
    title: `Invoice ${invoice.number} for ${client}`,
    // The host stores markdown only; the printable HTML goes in as-is.
    format: "markdown",
    body: invoiceHtmlFrom(invoice, view),
    changeSummary: "Paid invoice for filing",
  });
  return issue.id;
}
