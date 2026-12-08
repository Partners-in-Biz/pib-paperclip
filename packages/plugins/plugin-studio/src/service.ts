/** What the page and the tools share: who is asking, and the usage and cap views. */
import { balanceView } from "./balance.js";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatClientParam, listCrmClients, type ActingRestriction, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { listAssets } from "./assets.js";
import { capCheck, capHistory, currentPeriod, isAgentLimitKey, listCaps, usage } from "./ledger.js";
import { StudioConfig } from "./config.js";
import { providerOptions, providerStatus } from "./providers/registry.js";
import { musicCapCredits, musicUsage, STABLE_AUDIO_MONTHLY_USD_CAP } from "./music/stable-audio-price.js";
import { GEMINI_MONTHLY_USD_CAP, geminiCapCredits, geminiUsage } from "./gemini/price.js";
import { USD_PER_CREDIT } from "./seedance-price.js";
import { pageModelsFor } from "./page.js";
import { fakeProviderOn } from "./provider.js";
import { assertListOpen } from "./scope.js";

/** A cap key of one client (`company:<id>`, `contact:<id>`), not the company's or an agent's. */
const isClientKey = (key: string) => key.includes(":") && !isAgentLimitKey(key);

const LOCAL_BOARD = "local-board";

type Actor = { type?: string | null; userId?: string | null };

/** A person's role in the company, or null for agents, outsiders and inactive members. The local board is an owner. */
export async function memberRole(ctx: PluginContext, companyId: string, actor: Actor): Promise<string | null> {
  if (actor.type !== "user" || !actor.userId) return null;
  if (actor.userId === LOCAL_BOARD) return "owner";
  const members = await ctx.access.members.list({ companyId });
  const member = members.find((m) => m.principalType === "user" && m.principalId === actor.userId && m.status === "active");
  return member ? (member.membershipRole ?? "member") : null;
}

/** Caps spend real money, so this is stricter than Studio's other actions: an owner, not an admin or an agent. */
export async function isCompanyOwner(ctx: PluginContext, companyId: string, actor: Actor): Promise<boolean> {
  return (await memberRole(ctx, companyId, actor)) === "owner";
}

/** Agent limits spend real money too: an owner or an admin. */
export async function isOwnerOrAdmin(ctx: PluginContext, companyId: string, actor: Actor): Promise<boolean> {
  const role = await memberRole(ctx, companyId, actor);
  return role === "owner" || role === "admin";
}

/** Generating spends credits: any active member but a viewer. */
export function canGenerate(role: string | null): boolean {
  return role !== null && role !== "viewer";
}

export async function usageView(ctx: PluginContext, companyId: string, scope: ClientScope) {
  const period = currentPeriod();
  const check = await capCheck(ctx, companyId, scope, period);
  return {
    period,
    monthlyCap: check.cap.monthlyCredits,
    capSource: check.cap.source,
    measuredOn: check.cap.measuredOn,
    usedThisMonth: check.used,
    remaining: check.remaining,
    generationOff: check.cap.monthlyCredits === null || check.cap.monthlyCredits === 0,
  };
}

/** Stable Audio's shared USD 25 monthly cap. A failed read is "unknown", never a guess, and never hides the rest. */
async function musicUsageView(ctx: PluginContext, period: string) {
  try {
    const used = await musicUsage(ctx, period);
    const cents = (credits: number) => Math.round(credits * USD_PER_CREDIT * 100) / 100;
    const usedUsd = cents(used);
    return { status: "ok" as const, provider: "stability" as const, period, usedUsd, capUsd: STABLE_AUDIO_MONTHLY_USD_CAP, remainingUsd: Math.max(0, cents(musicCapCredits() - used)) };
  } catch {
    return { status: "unknown" as const };
  }
}

/** Gemini's shared USD 30 monthly cap (PAR-16129). Same rules as music: a failed read is "unknown" and hides nothing else. */
async function geminiUsageView(ctx: PluginContext, period: string) {
  try {
    const used = await geminiUsage(ctx, period);
    const cents = (credits: number) => Math.round(credits * USD_PER_CREDIT * 100) / 100;
    return { status: "ok" as const, provider: "gemini" as const, period, usedUsd: cents(used), capUsd: GEMINI_MONTHLY_USD_CAP, remainingUsd: Math.max(0, cents(geminiCapCredits() - used)) };
  } catch {
    return { status: "unknown" as const };
  }
}

/** Whether Gemini models may be offered: the company's Gemini key resolves, or fake mode is on. Never throws. */
export async function geminiReady(config: Pick<StudioConfig, "hasSecret">): Promise<boolean> {
  if (fakeProviderOn()) return true;
  return config.hasSecret("gemini.apiKey").catch(() => false);
}

/**
 * The Studio page's data. The host checks the caller's company access (see worker.ts); the owner check is on the write
 * action. A restricted member gets no client: no client list, cap, usage or file. With core's answer missing it is
 * refused when a client would show (PAR-14298).
 */
export async function overview(ctx: PluginContext, companyId: string, restriction: ActingRestriction) {
  const period = currentPeriod();
  const restricted = restriction === "restricted";
  const [allCaps, allHistory, clients, assets, companyUsed, projects, agents, balance, providers] = await Promise.all([
    listCaps(ctx, companyId),
    capHistory(ctx, companyId),
    restricted ? [] : listCrmClients(ctx, ctx.db.namespace, companyId).catch(() => []),
    listAssets(ctx, companyId, { limit: 24, ...(restricted ? { scope: null } : {}) }),
    usage(ctx, companyId, period),
    ctx.projects.list({ companyId, limit: 200 }).catch(() => []),
    ctx.agents.list({ companyId, limit: 500 }).catch(() => []),
    balanceView(ctx, companyId).catch(() => null),
    providerStatus(new StudioConfig(ctx, companyId)).catch(() => []),
  ]);
  const caps = restricted ? allCaps.filter((c) => !isClientKey(c.scopeKey)) : allCaps;
  const history = restricted ? allHistory.filter((h) => !isClientKey(h.scopeKey)) : allHistory;
  assertListOpen(clients.length > 0 || assets.some((a) => a.client) || caps.some((c) => isClientKey(c.scopeKey)) || history.some((h) => isClientKey(h.scopeKey)), restriction);
  // Every option per capability (stt, tts, lipsync) with its price, quality note and default flag (PAR-8436).
  const cfg = new StudioConfig(ctx, companyId);
  const providerChoices = await providerOptions(cfg);
  const [gemini, pexelsKey, pixabayKey] = await Promise.all([
    geminiReady(cfg),
    cfg.stockKey("pexels"),
    cfg.stockKey("pixabay"),
  ]);
  const stockProviders = { pexels: Boolean(pexelsKey), pixabay: Boolean(pixabayKey) };
  const clientUsage = await Promise.all(
    caps
      .filter((c) => isClientKey(c.scopeKey))
      .map(async (c) => {
        const [kind, id] = c.scopeKey.split(":") as ["company" | "contact", string];
        return { scopeKey: c.scopeKey, used: await usage(ctx, companyId, period, { kind, id }) };
      }),
  );
  return {
    period,
    companyUsed,
    balance,
    providers,
    providerOptions: providerChoices,
    musicUsage: await musicUsageView(ctx, period),
    geminiUsage: await geminiUsageView(ctx, period),
    caps,
    clientUsage,
    history,
    assets,
    clients: clients.map((c) => ({ scopeKey: formatClientParam({ kind: c.kind, id: c.id }), name: c.name })),
    projects: projects.map((p) => ({ id: String(p.id), name: String((p as { name?: string | null }).name ?? p.id) })),
    agents: (agents as unknown as Array<{ id: string; name?: string | null; title?: string | null; status?: string }>)
      .filter((a) => a.status !== "terminated")
      .map((a) => ({ id: String(a.id), name: String(a.name ?? a.id), title: a.title ?? null }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    ...pageModelsFor(gemini),
    // "Write with Gemini" and "Write script" show only when this is true (PAR-16134).
    geminiWrite: gemini,
    stockProviders,
  };
}
