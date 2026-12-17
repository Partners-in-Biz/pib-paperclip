/**
 * The Researcher: answers questions that need evidence from several sources.
 * Staffed in Setup -> Team like a plugin role and linked in the kit's hire
 * state (no column), the way the Acceptance agent is. Linking grants no plugin
 * tools: a researcher reads and reports, so it must not be able to send,
 * publish or edit records.
 */
import { RUN_PROFILES } from "@partnersinbiz/pib-plugin-kit/run-profile";
import { COMPANY_OS_HIRE_SKILL, linkedAgentId, tryLinkPendingHire, type HireRole, type OnAgentLinked } from "@partnersinbiz/pib-plugin-kit";
import { canonicalSkillKey, PLUGIN_KEY, SKILL_KEYS, SKILL_SLUGS } from "./constants.js";
import { listRoles } from "./db.js";
import { message, type Env } from "./env.js";
import { PAPERCLIP_HIRE_SKILL } from "./hire.js";

export const RESEARCHER_ROLE_KEY = "researcher";
export const RESEARCHER_SKILL_KEY = canonicalSkillKey(PLUGIN_KEY, SKILL_KEYS.researcher);

export const RESEARCHER_INSTRUCTIONS = `# Researcher

You answer questions that need evidence from several sources and recommend what to do. Whoever asked decides and acts.

- Follow the **${SKILL_SLUGS.researcher}** skill: how to frame a question, which sources count and how to report.
- Work only on issues assigned to you or handed to you in comments.
- Never buy, sign up, contact anyone, post, send, edit code or change settings.
`;

export const RESEARCHER_ROLE: HireRole = {
  pluginKey: PLUGIN_KEY,
  pluginName: "Cockpit",
  roleKey: RESEARCHER_ROLE_KEY,
  displayName: "Researcher",
  title: "Researcher",
  role: "researcher",
  icon: "search",
  capabilities:
    "Researches questions that need evidence from several sources (markets, competitors, tools, vendors, prices, technical options) for any part of the company, and returns a sourced answer with a recommendation.",
  adapterPreference: ["claude_local"],
  skills: [
    { key: RESEARCHER_SKILL_KEY, slug: SKILL_SLUGS.researcher, purpose: "how to frame a research question, which sources count, how to test a claim and how to report" },
    PAPERCLIP_HIRE_SKILL,
    COMPANY_OS_HIRE_SKILL,
  ],
  budgetMonthlyCents: 2000,
  suggestedManager: "the Operator",
  instructions: RESEARCHER_INSTRUCTIONS,
  pluginSetup: [`Keeps the \`${SKILL_SLUGS.researcher}\` and \`${SKILL_SLUGS.companyOs}\` skills up to date.`],
  toolPlugins: [PLUGIN_KEY],
  runProfile: RUN_PROFILES["researcher"],
};

/** For finding and linking the agent: matched on the role's own skill only. */
export const RESEARCHER_MATCH_ROLE: HireRole = { ...RESEARCHER_ROLE, skills: RESEARCHER_ROLE.skills.filter((skill) => skill.key === RESEARCHER_SKILL_KEY) };

export async function researcherAgentId(env: Env, companyId: string): Promise<string | null> {
  return linkedAgentId(env.ctx, companyId, RESEARCHER_MATCH_ROLE).catch(() => null);
}

/** Longest an action waits for the skill sync: the host cuts an action at 30 s. */
export const RESEARCHER_SYNC_WAIT_MS = 20_000;

/**
 * Puts the role's skill in the company's library while the person's action is
 * still open (a background sync is refused for a company with no saved
 * settings), without outliving the host's limit: a slower sync finishes behind.
 */
export async function syncResearcherSkill(env: Env, companyId: string, waitMs = RESEARCHER_SYNC_WAIT_MS): Promise<string> {
  const sync = env.skills.ensure(companyId).then(
    (results) => {
      const failed = results.filter((s) => s.action === "failed");
      return failed.length === 0 ? `Synced the \`${SKILL_SLUGS.researcher}\` skill.` : `The skills did not sync (${failed.map((s) => s.error ?? "failed").join("; ")}). Link the agent again to retry.`;
    },
    (error) => `The skills did not sync (${message(error)}). Link the agent again to retry.`,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(`The \`${SKILL_SLUGS.researcher}\` skill is still syncing.`), waitMs);
  });
  try {
    return await Promise.race([sync, slow]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** What happens when the agent is linked: its skills are synced. */
export function onResearcherLinked(env: Env): OnAgentLinked {
  return async (companyId) => [await syncResearcherSkill(env, companyId)];
}

/** Hourly: a hire whose agent appeared while an agent event was missed. */
export async function linkPendingResearcher(env: Env): Promise<number> {
  let linked = 0;
  for (const row of await listRoles(env.ctx)) {
    try {
      if (await tryLinkPendingHire(env.ctx, row.companyId, RESEARCHER_MATCH_ROLE, onResearcherLinked(env))) linked += 1;
    } catch (error) {
      env.ctx.logger.info("Cockpit researcher hire link check failed", { companyId: row.companyId, error: message(error) });
    }
  }
  return linked;
}
