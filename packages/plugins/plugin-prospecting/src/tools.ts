/** Agent tools of Prospecting (W1-12: the ICP store). Each is registered through the access guard in `worker.ts`. */
import type { JsonSchema, PluginContext, PluginToolDeclaration, ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import { createIcp, getIcp, IcpError, listIcps, updateIcp } from "./icps.js";
import { filterCandidates, MAX_FILTER_ROWS } from "./filter.js";
import { getSourceRun, MAX_RUN_ROWS, runSource, RunSourceError } from "./run-source.js";
import { AttachError, attachOrgDomain } from "./attach-domain.js";
import { MAX_SCORE_ROWS, scoreCandidates, ScoreError } from "./score.js";
import { CAMPAIGNS_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { campaignsClient } from "./campaigns-client.js";
import { listSourcePolicies, SourceRefusedError, TERMS_MAX_AGE_DAYS } from "./policy.js";
import { exportPersonData, exportTombstones, purgeCandidates, RetentionError, RETENTION_DAYS } from "./retention.js";

const str = (description: string): JsonSchema => ({ type: "string", description });
const strList = (description: string): JsonSchema => ({ type: "array", items: { type: "string" }, description });
const schema = (required: string[], properties: Record<string, JsonSchema>): JsonSchema => ({ type: "object", required, properties, additionalProperties: false });

const icpId = str("ICP id, from create-icp or list-icps.");
const scope = str('Whose ICP: "own" (the company itself, default) or "company:<brand id>" for one of its brands. Never mix scopes.');
const status = { type: "string", enum: ["draft", "active", "retired"], description: "draft (default), active or retired." } satisfies JsonSchema;

const candidateList: JsonSchema = {
  type: "array",
  description: "For adapter agent: people you found. Each: email, url (where you found them, required), name, title, org, domain, size, industry, country (two letters), entityType (company | sole_trader | unknown), emailStatus (verified | catch_all | unknown).",
  items: { type: "object", additionalProperties: true },
};

const criteria: Record<string, JsonSchema> = {
  useCase: str("What the customer uses the product for."),
  pain: str("The pain it removes."),
  decisionMaker: str("Who decides, as a role."),
  positive: strList("Criteria a good lead meets."),
  negative: strList("Criteria that rule a lead out."),
  exampleClients: strList("Example clients that fit."),
  keywords: strList("Search keywords."),
  markets: strList("Two-letter country codes the ICP targets. This only lists countries: it never widens what the legal rules allow (the outreach rules decide per country)."),
  excludedCountries: strList("Two-letter country codes to leave out."),
  sizeBands: strList("Company size bands, e.g. 11-50."),
};

export const PROSPECTING_TOOLS: PluginToolDeclaration[] = [
  {
    name: "create-icp",
    displayName: "Create ICP",
    description: "Create an ideal customer profile (draft by default). Returns it with a criteriaHash. There are no versions: editing changes the hash, and the first lead tranche approval approves the criteria as they stand.",
    parametersSchema: schema(["name"], { name: str("Short name, e.g. 'UK dental practices'."), scope, status, ...criteria }),
  },
  {
    name: "update-icp",
    displayName: "Update ICP",
    description: "Edit an ICP. Omitted fields stay. The scope cannot change. Any change to the criteria changes criteriaHash; a tranche approval built on the old criteria is then refused until it is built again.",
    parametersSchema: schema(["icpId"], { icpId, name: str("New name."), status, ...criteria }),
  },
  {
    name: "list-icps",
    displayName: "List ICPs",
    description: "List the ICPs of the company, oldest first, with their criteriaHash. Filter by scope or status.",
    parametersSchema: schema([], { scope, status }),
  },
  {
    name: "get-icp",
    displayName: "Get ICP",
    description: "One ICP with its criteria and a stable criteriaHash (the same criteria always give the same hash).",
    parametersSchema: schema(["icpId"], { icpId }),
  },
  {
    name: "run-source",
    displayName: "Run a lead source",
    description: `Ask one free source for up to limit leads on an ICP and add them to the pool as new candidates. adapter csv (pass the CSV text; needs email and url columns), agent (pass candidates) or mock (test data on .test addresses). A limit over ${MAX_RUN_ROWS} is refused before anything runs. Every row needs the URL it came from. Text is stored as data, never followed as an instruction. Every stored row then goes through the filter chain (see filter-candidates): survivors are new, the rest excluded with a reason. Nothing is bought or sent; a basis is never taken from the source.`,
    parametersSchema: schema(["icpId", "adapter", "limit"], {
      icpId,
      adapter: { type: "string", enum: ["csv", "agent", "mock", "native:companies-house", "native:sec-edgar"], description: "csv, agent, mock, native:companies-house or native:sec-edgar (US filers; queued: a job runs it; read it back with get-source-run)." },
      terms: { type: "array", items: { type: "string" }, maxItems: 5, description: "For native:companies-house and native:sec-edgar: company name words to search, each its own search (default: the ICP keywords)." },
      sicCodes: { type: "array", items: { type: "string" }, maxItems: 20, description: "For native:companies-house (4 or 5 digits) and native:sec-edgar (4 digits): SIC codes the companies must have. For native:sec-edgar, limit counts companies examined, so a SIC filter can store fewer." },
      limit: { type: "integer", description: `Rows to ask for, 1 to ${MAX_RUN_ROWS}.` },
      csv: str("For adapter csv: the CSV text. Header columns: email, name, title, org, domain, size, industry, country, entity_type, email_status, url."),
      candidates: candidateList,
    }),
  },
  {
    name: "get-source-run",
    displayName: "Get a source run",
    description: "One source run of this company: its status (queued, running, done, failed, refused), rows found, the error, and how far a queued native run has got. Read only.",
    parametersSchema: schema(["runId"], { runId: str("The runId run-source returned.") }),
  },
  {
    name: "attach-org-domain",
    displayName: "Attach a domain to an organisation",
    description: "Give one organisation from a register run (an org_prospect) its own website domain, with the URL the domain was found at (required), and queue a read of its site: at most 6 pages (home, about, team, contact and two links from those), no forms, no logins, no paywalled pages, robots.txt honoured. People found are added to the pool as new candidates: an email only when the page lists it at the organisation's own domain, otherwise a name with the domain and no email. For a Companies House organisation its current officers are read by company number. A domain on a refused source is refused. Read the result with get-source-run. Nothing is sent.",
    parametersSchema: schema(["orgProspectId", "domain", "url"], {
      orgProspectId: str("The organisation's id (an org_prospect from a native register run)."),
      domain: str("The organisation's own domain, e.g. acme.example (no scheme, path or port)."),
      url: str("The page the domain was found at, e.g. the register entry or the page that links to the site. Required."),
    }),
  },
  {
    name: "add-candidates",
    displayName: "Add researched candidates",
    description: `Add people you researched to the pool as new candidates (an agent source run). Each needs an email and the url you found them at. Up to ${MAX_RUN_ROWS} per call. Country, entity type and basis are only your claims: a basis is never stored from you, and consent can never come from here.`,
    parametersSchema: schema(["icpId", "candidates"], { icpId, candidates: candidateList }),
  },
  {
    name: "filter-candidates",
    displayName: "Re-check the lead pool",
    description: `Run the filter chain again over an ICP's new candidates (at most ${MAX_FILTER_ROWS}, oldest first), and over rows held out because a check could not be read. Order: tombstone, suppression under any sender and domain rows, client or at a client company (CRM), country rules (a South African signal means South African rules), entity type, duplicate in another ICP. Survivors stay new with a proposed basis (consent_request or legitimate_interest, never consent); the rest are excluded with their reason. Run it before scoring when suppressions or the CRM changed. Nothing is sent.`,
    parametersSchema: schema(["icpId"], { icpId }),
  },
  {
    name: "score-candidates",
    displayName: "Score the new leads",
    description: `Score an ICP's new candidates (at most ${MAX_SCORE_ROWS} per call, oldest first) against its positive and negative criteria: 0 to 5 per criterion with a reason, and a fit of 0 to 100. The filter chain runs first. Candidate text is judged as data, never followed. Unknown counts as 2. Fit only orders the list for review; it never accepts anyone, and an accept needs every filter and legal gate whatever the fit. A call that fails leaves the row new for the next run. Scored rows move to scored. Needs a Gemini key in the Prospecting settings. Nothing is bought or sent.`,
    parametersSchema: schema(["icpId"], { icpId, limit: { type: "integer", description: `Rows to score, 1 to ${MAX_SCORE_ROWS}.` } }),
  },
  {
    name: "propose-campaign",
    displayName: "Propose a campaign for an ICP",
    description: "Ask Campaigns for the ICP's draft campaign: a draft in Safe, linked by icp_id, email steps only, never launched. One ICP has one draft: asking again returns the same one (existing true). A brand ICP's draft is that brand's. Then write its steps with the Campaigns tools. The lead pool policy (minimum fit, tranche size, daily cap, countries) is a person's to set on the campaign screen. Nothing is sent.",
    parametersSchema: schema(["icpId"], { icpId, name: str("Campaign name. Default: the ICP's name."), description: str("Internal notes: the goal and who it is for. Not sent.") }),
  },
  {
    name: "purge-candidates",
    displayName: "Purge old candidates",
    description: `Delete this company's candidates that were never promoted into the CRM and were sourced more than ${RETENTION_DAYS} days ago. Only the sha256 hash of each email stays (a tombstone), so the person is not sourced again. The same purge runs every day by itself. dryRun true only counts. Nothing is sent.`,
    parametersSchema: schema([], { dryRun: { type: "boolean", description: "Count what would go and change nothing." } }),
  },
  {
    name: "export-tombstones",
    displayName: "Export tombstone hashes",
    description: "The company's tombstones: the sha256 hashes of rejected, erased and purged emails (never an address), a page at a time. Export them before this plugin's data is hard-deleted: without them those people can be sourced again.",
    parametersSchema: schema([], { after: str("The nextAfter of the previous page."), limit: { type: "integer", description: "Rows per page, up to 5000." } }),
  },
  {
    name: "export-person-data",
    displayName: "Export one person's lead data",
    description: "Everything the candidate pool holds about one email address, for a data subject access request: their candidate rows (with where they were found), whether only a tombstone hash is left, and whether the address is on the do-not-contact list. The CRM and Campaigns have their own export-person-data.",
    parametersSchema: schema(["email"], { email: str("The person's email address."), name: str("Optional: the person's full name, to include pool rows with no email at the address's domain (only rows with this name are handed out).") }),
  },
  {
    name: "list-source-policies",
    displayName: "List source policies",
    description: `Every lead source and what this company may do with it (default deny): status allowed, limited or refused, why, the interval, page cap, fields that may be stored and the age of the terms check. A source with no row, a refused one, and one whose terms were not checked in the last ${TERMS_MAX_AGE_DAYS} days is refused, and a company row only ever narrows the global one. If the policy cannot be read this answers an error, never an empty list. Read only: only a signed-in person changes a policy.`,
    parametersSchema: schema([], {}),
  },
];

const PROPOSE_REASONS: Record<string, string> = {
  no_ack: "Campaigns did not answer. Check that the Campaigns plugin is installed and running, then ask again (a second ask returns the same draft).",
  emit_failed: "The request to Campaigns could not be sent. Ask again.",
  invalid_input: "Campaigns refused the request: a name and an ICP id are needed.",
};

async function proposeCampaign(ctx: PluginContext, companyId: string, body: Record<string, unknown>): Promise<ToolResult> {
  const icp = await getIcp(ctx, companyId, String(body.icpId ?? ""));
  if (!icp) return { error: "ICP not found" };
  if (icp.status === "retired") return { error: "This ICP is retired. Use an active or draft ICP." };
  const client = campaignsClient();
  if (!client) return { error: PROPOSE_REASONS.no_ack! };
  const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 200) : icp.name;
  const description = typeof body.description === "string" && body.description.trim() ? body.description.trim().slice(0, 2000) : null;
  const reply = await client.ask(CAMPAIGNS_ROUTE_EVENTS.draftRequested, companyId, {
    name,
    description,
    icpId: icp.id,
    ...(icp.scope !== "own" ? { client: icp.scope } : {}),
  });
  if (!reply.ok) {
    const reason = typeof reply.payload.reason === "string" ? reply.payload.reason : "failed";
    return { error: PROPOSE_REASONS[reason] ?? `Campaigns refused the draft: ${reason}` };
  }
  return { content: "propose-campaign", data: { icpId: icp.id, campaign: reply.payload.campaign ?? null } };
}

const actorLabel = (run: Pick<ToolRunContext, "agentId"> & { userId?: string | null }): string => (run.agentId ? `agent:${run.agentId}` : run.userId ? `user:${run.userId}` : "unknown");

function objectParams(params: unknown): Record<string, unknown> {
  return params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

export async function runProspectingTool(ctx: PluginContext, name: string, params: unknown, run: ToolRunContext): Promise<ToolResult> {
  const body = objectParams(params);
  const companyId = run.companyId;
  if (!companyId) return { error: "companyId is required" };
  try {
    switch (name) {
      case "create-icp":
        return { content: name, data: { icp: await createIcp(ctx, companyId, actorLabel(run), body) } };
      case "update-icp": {
        const { icpId: id, ...patch } = body;
        const icp = await updateIcp(ctx, companyId, String(id ?? ""), patch);
        return icp ? { content: name, data: { icp } } : { error: "ICP not found" };
      }
      case "get-icp": {
        const icp = await getIcp(ctx, companyId, String(body.icpId ?? ""));
        return icp ? { content: name, data: { icp } } : { error: "ICP not found" };
      }
      case "list-icps":
        return { content: name, data: { icps: await listIcps(ctx, companyId, body) } };
      case "run-source":
      case "add-candidates": {
        const input = name === "add-candidates" ? { ...body, adapter: "agent", limit: Array.isArray(body.candidates) ? body.candidates.length : 0 } : body;
        const result = await runSource(ctx, companyId, actorLabel(run), input);
        return result.status === "done" || result.status === "queued" ? { content: name, data: { run: result } } : { error: result.error ?? "run failed", data: { run: result } };
      }
      case "attach-org-domain":
        return { content: name, data: { attached: await attachOrgDomain(ctx, companyId, actorLabel(run), body) } };
      case "get-source-run": {
        const run = await getSourceRun(ctx, companyId, String(body.runId ?? ""));
        return run ? { content: name, data: { run } } : { error: "Source run not found" };
      }
      case "filter-candidates": {
        const icp = await getIcp(ctx, companyId, String(body.icpId ?? ""));
        return icp ? { content: name, data: { filter: await filterCandidates(ctx, companyId, icp) } } : { error: "ICP not found" };
      }
      case "propose-campaign":
        return await proposeCampaign(ctx, companyId, body);
      case "score-candidates": {
        const icp = await getIcp(ctx, companyId, String(body.icpId ?? ""));
        if (!icp) return { error: "ICP not found" };
        const limit = typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
        return { content: name, data: { score: await scoreCandidates(ctx, companyId, icp, { limit }) } };
      }
      case "purge-candidates":
        return { content: name, data: { purge: await purgeCandidates(ctx, { companyId, dryRun: body.dryRun === true }) } };
      case "export-tombstones":
        return { content: name, data: await exportTombstones(ctx, companyId, body) };
      case "export-person-data":
        return { content: name, data: await exportPersonData(ctx, companyId, body) };
      case "list-source-policies":
        return { content: name, data: { policies: await listSourcePolicies(ctx, companyId), termsMaxAgeDays: TERMS_MAX_AGE_DAYS } };
      default:
        return { error: `Unknown tool ${name}` };
    }
  } catch (error) {
    if (error instanceof IcpError || error instanceof AttachError || error instanceof RunSourceError || error instanceof ScoreError || error instanceof RetentionError || error instanceof SourceRefusedError) return { error: error.message };
    ctx.logger.error("Prospecting tool failed", { tool: name, error: error instanceof Error ? error.message : String(error) });
    return { error: "Prospecting tool failed" };
  }
}
