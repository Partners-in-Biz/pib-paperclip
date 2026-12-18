/** Agent tools of Prospecting (W1-12: the ICP store). Each is registered through the access guard in `worker.ts`. */
import type { JsonSchema, PluginContext, PluginToolDeclaration, ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import { createIcp, getIcp, IcpError, listIcps, updateIcp } from "./icps.js";

const str = (description: string): JsonSchema => ({ type: "string", description });
const strList = (description: string): JsonSchema => ({ type: "array", items: { type: "string" }, description });
const schema = (required: string[], properties: Record<string, JsonSchema>): JsonSchema => ({ type: "object", required, properties, additionalProperties: false });

const icpId = str("ICP id, from create-icp or list-icps.");
const scope = str('Whose ICP: "own" (the company itself, default) or "company:<brand id>" for one of its brands. Never mix scopes.');
const status = { type: "string", enum: ["draft", "active", "retired"], description: "draft (default), active or retired." } satisfies JsonSchema;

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
];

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
      default:
        return { error: `Unknown tool ${name}` };
    }
  } catch (error) {
    if (error instanceof IcpError) return { error: error.message };
    ctx.logger.error("Prospecting tool failed", { tool: name, error: error instanceof Error ? error.message : String(error) });
    return { error: "Prospecting tool failed" };
  }
}
