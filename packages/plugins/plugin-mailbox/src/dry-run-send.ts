/**
 * The send path of a company in dry run (`dry-run.ts`): the same checks around a send (a problem, the client scope,
 * the do-not-email list, the idempotent claim), then the mock outbox records the message instead of Gmail or the email
 * provider. Nothing goes over the network: no Gmail token, no attachment download, no provider call. The send row is
 * stored as sent with provider `mock`, so `mail-status` and the result carry `dryRun: true`, and the plugin that asked
 * goes on with its flow as it would after a real send.
 */
import { OWN_SENDER, type MailSendRequested } from "@partnersinbiz/pib-plugin-kit";
import { MailboxError } from "./domain.js";
import { DRY_RUN_PROVIDER, dryRunOutbox } from "./dry-run.js";
import { errorMessage, type Env } from "./gmail/env.js";
import { toMailAddress } from "./gmail/headers.js";
import type { SendRecordInput } from "./gmail/types.js";
import type { PickedSender } from "./pick-sender.js";
import { failed, resultFromRow, type SendOptions, type SendResult } from "./send-shared.js";
import { accountScopeProblem, accountSenderKey } from "./sender.js";
import { checkSuppression } from "./suppression.js";

export async function performDryRunSend(env: Env, companyId: string, picked: PickedSender, request: MailSendRequested, options: SendOptions, problem: string | null): Promise<SendResult> {
  const account = picked.account;
  const fromAddress = picked.fromAddress ?? account?.address ?? toMailAddress(request.from ?? "")?.email ?? null;
  const record: SendRecordInput = {
    key: request.key,
    companyId,
    sourcePlugin: options.sourcePlugin,
    accountId: account?.id ?? null,
    fromAddress,
    to: request.to,
    subject: request.subject,
    context: request.context,
    request,
  };
  const scopeProblem = account && !problem ? accountScopeProblem(account, request) : null;
  const check = problem || scopeProblem ? null : await checkSuppression(env.store, companyId, request, account ? accountSenderKey(account) : OWN_SENDER);
  const permanentProblem = problem ?? scopeProblem ?? (check?.blocked ? (check.error ?? "Not sent: every recipient is on the do-not-email list.") : null);
  if (permanentProblem) {
    const skipped = check?.blocked ? check.skipped : [];
    await env.store.recordSendFailure(record, permanentProblem, true, skipped);
    return failed(request, permanentProblem, skipped);
  }
  const outgoing = check!.request;
  const skipped = check!.skipped;
  if (!(await env.store.claimSend(record, Boolean(options.force)))) {
    const row = await env.store.getSend(companyId, request.key);
    if (row && (row.status === "sent" || (row.status === "failed" && row.permanent && !options.force))) return resultFromRow(row);
    throw new MailboxError("This message is already being sent");
  }
  const addresses = (list: MailSendRequested["to"] | undefined) => (list ?? []).map((a) => a.email);
  const outcome = await dryRunOutbox(companyId).send({
    from: fromAddress ?? "dry-run@mailbox.invalid",
    to: addresses(outgoing.to),
    cc: addresses(outgoing.cc),
    bcc: addresses(outgoing.bcc),
    subject: outgoing.subject,
    html: outgoing.html ?? null,
    text: outgoing.text ?? null,
    // Attachments are only named: downloading them would be a network call.
    headers: outgoing.attachments?.length ? { "X-Dry-Run-Attachments": outgoing.attachments.map((a) => a.filename).join(", ").slice(0, 500) } : {},
    tags: [{ name: "pib_dry_run", value: "1" }],
    idempotencyKey: `${companyId}:${request.key}`.slice(0, 256),
  });
  if (!outcome.ok) {
    // The mock refuses only when a test scripts it; a real refusal would never come from it.
    await env.store.markRetrying(record, outcome.error).catch(() => undefined);
    throw new MailboxError(`Dry run outbox refused the message: ${outcome.error}`);
  }
  const sentAt = new Date(env.now()).toISOString();
  await env.store.markSendSentProvider(request.key, { provider: DRY_RUN_PROVIDER, providerMessageId: outcome.id, accountId: account?.id ?? null, fromAddress: fromAddress ?? "", skipped });
  if (options.draftRowId) {
    await env.store
      .markDraftSentProvider(companyId, options.draftRowId, { context: request.context, sendKey: request.key, fromAddress: fromAddress ?? "" })
      .catch((error: unknown) => env.ctx.logger.info("Draft row not updated after dry-run send", { key: request.key, error: errorMessage(error) }));
  }
  env.ctx.logger.info("Dry run: message recorded, not sent", { companyId, key: request.key, via: picked.via ?? null });
  return {
    key: request.key,
    status: "sent",
    messageId: `${DRY_RUN_PROVIDER}:${outcome.id}`,
    threadId: null,
    sentAt,
    error: null,
    permanent: false,
    context: request.context,
    provider: DRY_RUN_PROVIDER,
    dryRun: true,
    ...(skipped.length ? { suppressed: skipped } : {}),
  };
}
