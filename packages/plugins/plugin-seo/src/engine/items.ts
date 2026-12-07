/**
 * The Needs you items the plugin raises itself: exact steps, deep links and
 * what the agent does afterwards. Pure.
 */
import { gscInspectLink, gscUsersLink } from "../integrations/google-sa.js";
import type { WeakestProfile } from "./gbp.js";
import type { NewNeedsYouItem } from "./needs-you.js";
import {
  ANALYTICS_URL,
  BING_WEBMASTER_URL,
  GA4_ADMIN_API_URL,
  GA4_DATA_API_URL,
  ga4Steps,
  GITHUB_PAT_URL,
  githubTokenSteps,
  SA_CONSOLE_URL,
  SEARCH_CONSOLE_API_URL,
  SERVICE_ACCOUNT_STEPS,
  SITE_VERIFICATION_API_URL,
  siteProjectSteps,
  wpConnectorSteps,
} from "./setup.js";

type SprintLike = { siteName: string; siteUrl: string; clientName: string | null; repoUrl?: string | null };

function p(prefix: string | null, path: string): string {
  return prefix ? `/${prefix}${path}` : path;
}

export function linkSiteItem(ctx: { prefix: string | null }, sprint: SprintLike, taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "site_project",
    kind: "grant",
    title: `Link the ${sprint.siteName} repo to the sprint`,
    why: "Meta tags, schema, sitemap, verification files and new pages are changes to the site's code. The agent makes them itself once it knows which Paperclip project holds the repo.",
    steps: siteProjectSteps(ctx.prefix, sprint.siteName, sprint.repoUrl ?? null),
    links: [{ label: "Projects", url: p(ctx.prefix, "/projects") }],
    after: "Opens the waiting code tasks in the site project and works them on seo/<task> branches: PR, checks, preview verification, merge of SEO-scope changes.",
    check: "site_project",
    taskIds,
  };
}

/** Pair the PiB Connector on the sprint's WordPress site; closes on its own once the CRM sees it connected. */
export function wpConnectorItem(input: { clientName: string | null; clientPath: string; siteUrl: string }, taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "wp_connector",
    kind: "grant",
    title: `Connect the PiB Connector on ${input.siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "")}`,
    why: "This WordPress site is changed through the PiB Connector (SEO fields, schema, redirects, robots, sitemap, image alt text, featured images and page copy). It is not connected yet, so the agent cannot change the site.",
    steps: wpConnectorSteps(input.clientName, input.siteUrl),
    links: [{ label: "CRM client → Websites", url: input.clientPath }],
    after: "Reads the site's health through the Connector and carries on with the waiting SEO changes, verifying each on the live site.",
    check: "wp_connector",
    taskIds,
  };
}

/** The one-time SFTP login for a WordPress site: lets the agent edit theme and template files itself. */
export function wpSftpItem(input: { clientName: string | null; clientPath: string; siteUrl: string; projectPath: string | null }, taskIds: string[] = []): NewNeedsYouItem {
  const host = input.siteUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
  return {
    key: "wp_sftp",
    kind: "grant",
    title: `Add the SFTP login for ${host}`,
    why: "Some fixes live in the theme or a plugin's template files (for example an empty alt on a decorative icon), which the PiB Connector cannot edit. With the site's SFTP login the agent makes these small markup edits itself, with a backup, a checksum readback, a live check and an automatic rollback.",
    steps: [
      "Paperclip → Company settings → **Secrets**: add one secret per value (host, user, password or private key) from the hosting panel or the macOS Keychain.",
      `Open the ${input.clientName ?? "client"} project → Settings → **Env** and bind them as WP_SFTP_HOST, WP_SFTP_PORT (22 if empty), WP_SFTP_USER and WP_SFTP_PASSWORD (or WP_SFTP_KEY).`,
      `CRM → ${input.clientName ?? "the client"} → **Websites** → ${host}: tick **SFTP** under access and set the web root (the folder that contains wp-content).`,
    ],
    links: [{ label: "CRM client → Websites", url: input.clientPath }, ...(input.projectPath ? [{ label: "Client project", url: input.projectPath }] : [])],
    after: "Carries on with the waiting theme and template edits: backup, upload, checksum readback, live check, rollback if anything looks wrong.",
    check: "wp_sftp",
    taskIds,
  };
}

export function serviceAccountItem(ctx: { prefix: string | null; settingsPath: string | null }, taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "service_account",
    kind: "grant",
    title: "Add the Google service account key",
    why: "One service account lets the agent verify our sites, add Search Console properties, submit sitemaps and read rankings without anyone clicking Connect.",
    steps: SERVICE_ACCOUNT_STEPS,
    links: [
      { label: "Service accounts", url: SA_CONSOLE_URL },
      { label: "Enable Site Verification API", url: SITE_VERIFICATION_API_URL },
      { label: "Enable Search Console API", url: SEARCH_CONSOLE_API_URL },
      { label: "SEO settings", url: ctx.settingsPath ?? p(ctx.prefix, "/company/settings/instance/plugins") },
    ],
    after: "Verifies the site with the service account (meta tag through the repo), adds the Search Console property and submits the sitemap.",
    check: "service_account",
    taskIds,
  };
}

export function githubTokenItem(ctx: { prefix: string | null }, sprint: SprintLike, detail: string, taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "github_token",
    kind: "grant",
    title: "Give the agent GitHub access",
    why: `The agent could not push or open a PR for ${sprint.siteName}: ${detail}`,
    steps: githubTokenSteps(ctx.prefix, sprint.repoUrl ?? null),
    links: [
      { label: "New GitHub token", url: GITHUB_PAT_URL },
      { label: "Paperclip secrets", url: p(ctx.prefix, "/company/settings/secrets") },
    ],
    after: "Pushes the branch, opens the PR and continues the task.",
    check: "manual",
    taskIds,
  };
}

/** Email text for a client to add the service account to their Search Console property. */
export function clientAccessEmail(input: { clientName: string | null; siteUrl: string; serviceAccountEmail: string; property: string }): string {
  return [
    `Hi${input.clientName ? ` ${input.clientName}` : ""},`,
    "",
    `To run your SEO sprint we need read access to Google Search Console for ${input.siteUrl}. It takes a minute:`,
    "",
    `1. Open ${gscUsersLink(input.property)} (sign in with the Google account that owns the property).`,
    "2. Click ADD USER.",
    `3. Email: ${input.serviceAccountEmail}`,
    "4. Permission: Full (Restricted also works for reports only; Full lets us submit sitemaps).",
    "5. Click ADD.",
    "",
    "If you do not have Search Console set up for the site yet, reply and we will help you verify it.",
    "",
    "Thank you!",
  ].join("\n");
}

export function clientGscAccessItem(sprint: SprintLike, serviceAccountEmail: string, property: string, taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "gsc_access",
    kind: "message",
    title: `Ask ${sprint.clientName ?? "the client"} to add our service account in Search Console`,
    why: `The agent has no access to ${property}. The client adds ${serviceAccountEmail} as a user once; nothing else is needed from them.`,
    steps: ["Send the email below to the client (from your email).", "Nothing else: the agent checks access every morning (gsc-check-access)."],
    links: [{ label: "Search Console users", url: gscUsersLink(property) }],
    copy: clientAccessEmail({ clientName: sprint.clientName, siteUrl: sprint.siteUrl, serviceAccountEmail, property }),
    after: "Selects the property, submits the sitemap and starts the daily ranking pulls.",
    check: "gsc_access",
    taskIds,
  };
}

export function dnsTxtItem(sprint: SprintLike, value: string, taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "gsc_dns",
    kind: "grant",
    title: `Add a DNS TXT record for ${new URL(sprint.siteUrl).hostname.replace(/^www\./, "")}`,
    why: "A Domain property in Search Console can only be verified through DNS, and the agent has no DNS access.",
    steps: ["Open the domain's DNS settings (registrar or Cloudflare).", `Add a TXT record: host @ (the bare domain), value ${value}.`, "Save. DNS can take up to an hour."],
    links: [],
    after: "Runs gsc-verify-site, adds the Domain property and submits the sitemap.",
    check: "gsc_access",
    taskIds,
  };
}

export function bingKeyItem(ctx: { prefix: string | null; settingsPath: string | null }, taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "bing_key",
    kind: "grant",
    title: "Add the Bing Webmaster API key",
    why: "With one API key the agent adds, verifies and submits every site to Bing itself.",
    steps: [
      `Sign in at ${BING_WEBMASTER_URL} with any Microsoft account (one account covers every site).`,
      "Settings (gear, top right) → **API access** → **API key** → Generate, then copy it.",
      "Paperclip Settings → Secrets → new secret `SEO_BING_API_KEY` with the key; then Settings → Plugins → SEO → Bing Webmaster API key → pick it → Save.",
    ],
    links: [{ label: "Bing Webmaster Tools", url: BING_WEBMASTER_URL }, { label: "SEO settings", url: ctx.settingsPath ?? p(ctx.prefix, "/company/settings/instance/plugins") }],
    after: "Adds the site to Bing, verifies it with BingSiteAuth.xml through the repo, submits the sitemap and core URLs.",
    check: "bing_key",
    taskIds,
  };
}

export function prMergeItem(input: { url: string; title: string; reasons: string[]; taskIds: string[] }): NewNeedsYouItem {
  return {
    key: `pr:${input.url}`,
    kind: "pr",
    title: `Review and merge: ${input.title}`,
    why: input.reasons.length > 0 ? input.reasons.join(" ") : "The change is outside the SEO scope the agent may merge alone.",
    steps: ["Open the PR, check the preview, and merge it (or comment what to change)."],
    links: [{ label: "Pull request", url: input.url }],
    after: "Re-checks production after the deploy and closes the task with the evidence.",
    check: input.taskIds.length > 0 ? "task_done" : "manual",
    taskIds: input.taskIds,
  };
}

export function indexingFollowUpItem(property: string, urls: string[]): NewNeedsYouItem {
  return {
    key: "indexing_followup",
    kind: "indexing",
    title: `Request indexing for ${urls.length === 1 ? "1 page" : `${urls.length} pages`} still not indexed after 14 days`,
    why: "Google offers no public API to request indexing for normal pages. The sitemap and an IndexNow ping (which tells Bing and others a page changed) are already sent; a manual request can speed up the last few.",
    steps: ["Open each link, wait for the inspection, click **Request indexing**."],
    links: urls.slice(0, 10).map((url) => ({ label: url.replace(/^https?:\/\//, ""), url: gscInspectLink(property, url) })),
    after: "Re-inspects the pages next week and records the result.",
    check: "manual",
    optional: true,
  };
}

export function gscReconnectItem(cockpitPath: string | null, error: string): NewNeedsYouItem {
  return {
    key: "gsc_reconnect",
    kind: "grant",
    title: "Reconnect Google Search Console (OAuth fallback)",
    why: `Google rejected the stored OAuth access (${error}). Adding the service account key removes this step for good.`,
    steps: ["Open the sprint's Integrations tab and click **Connect Google Search Console**, or add the service account key instead (see the setup checklist)."],
    links: cockpitPath ? [{ label: "Integrations", url: `${cockpitPath}&tab=integrations` }] : [],
    after: "Pulls rankings again every morning.",
    check: "gsc_access",
  };
}

/** The one Needs you item per sprint that batches its pending learned-playbook changes. */
export const PLAYBOOK_ITEM_KEY = "playbook_changes";

export function playbookChangesItem(input: { playbookPath: string | null; scopeLabel: string; diffs: string[] }): NewNeedsYouItem {
  const n = input.diffs.length;
  const shown = input.diffs.slice(0, 8).map((d) => `Keep or discard: ${d}`);
  if (n > shown.length) shown.push(`…and ${n - shown.length} more on the Playbook tab.`);
  return {
    key: PLAYBOOK_ITEM_KEY,
    kind: "review",
    title: `Keep or discard ${n} learned SEO playbook change${n === 1 ? "" : "s"}`,
    why: `Measured optimizations and the SEO Specialist propose rules for the ${input.scopeLabel} playbook, which the agent follows on every run. In safe autopilot a person decides each change.`,
    steps: [...shown, "Open SEO → this sprint → Playbook and press Keep or Discard on each change."],
    links: input.playbookPath ? [{ label: "Playbook", url: input.playbookPath }] : [],
    after: "Follows the new playbook version from its next run.",
    check: "playbook_decided",
    taskIds: [],
  };
}

/** Email text for a client to add the service account to their Google Analytics property (read only). */
export function clientGa4Email(input: { clientName: string | null; siteUrl: string; serviceAccountEmail: string }): string {
  return [
    `Hi${input.clientName ? ` ${input.clientName}` : ""},`,
    "",
    `To show you how much traffic and how many enquiries your SEO work brings, we need read-only access to the Google Analytics for ${input.siteUrl}. It takes a minute:`,
    "",
    "1. Open Google Analytics (sign in with the account that administers the property) and click Admin (the gear, bottom left).",
    "2. Under the right property, click Property access management.",
    `3. Click + then Add users, and enter ${input.serviceAccountEmail}`,
    "4. Role: Viewer. Untick \"Notify new users by email\". Click Add.",
    "",
    "Viewer is read only: we cannot change anything in your Analytics. If you do not use Google Analytics yet, reply and we will help you set it up.",
    "",
    "Thank you!",
  ].join("\n");
}

/** The Google Analytics grant for one sprint: the service account added as a Viewer (optional: no sprint task waits on it). */
export function ga4AccessItem(sprint: SprintLike, serviceAccountEmail: string, propertyId: string | null, taskIds: string[] = []): NewNeedsYouItem {
  const client = Boolean(sprint.clientName);
  return {
    key: "ga4_access",
    kind: client ? "message" : "grant",
    title: client ? `Ask ${sprint.clientName} to add our service account in Google Analytics` : `Add our service account to Google Analytics for ${sprint.siteName}`,
    why: `The agent reads Google Analytics (read only) to report how many organic visits and key events (enquiries, sign-ups, sales) ${sprint.siteName} gets and which of them land on the pages this sprint made. The property owner adds ${serviceAccountEmail} as a Viewer once.${propertyId ? ` Property ${propertyId}.` : ""}`,
    steps: client ? ["Send the email below to the client (from your email).", "Nothing else: the agent finds the property by the site's address and checks every morning."] : ga4Steps(serviceAccountEmail),
    links: [{ label: "Google Analytics", url: ANALYTICS_URL }],
    ...(client ? { copy: clientGa4Email({ clientName: sprint.clientName, siteUrl: sprint.siteUrl, serviceAccountEmail }) } : {}),
    after: "Connects the property (connect-ga4), pulls the weekly numbers and puts organic traffic and key events for this sprint's pages in the weekly review and the snapshots.",
    check: "ga4_access",
    taskIds,
    optional: true,
    quiet: true,
  };
}

/** The Google Cloud APIs Analytics needs, enabled once for the whole company. */
export function ga4ApiItem(taskIds: string[] = []): NewNeedsYouItem {
  return {
    key: "ga4_api",
    kind: "grant",
    title: "Enable the Google Analytics APIs (once)",
    why: "Google answered that the Google Analytics Data API (and the Admin API the agent uses to find a client's property) is not enabled for the service account's Google Cloud project. It is a one-time switch for every client.",
    steps: ["Open each link below and click **Enable** (project partners-in-biz-85059).", "Nothing else: the agent retries every morning."],
    links: [{ label: "Enable Data API", url: GA4_DATA_API_URL }, { label: "Enable Admin API", url: GA4_ADMIN_API_URL }],
    after: "Connects the sprints' Google Analytics properties and starts the weekly pulls.",
    check: "ga4_access",
    taskIds,
    optional: true,
    quiet: true,
  };
}

/**
 * A firewall or CDN refused an AI search bot twice although robots.txt allows it: only the site's owner can change that, and
 * only the owner can tell whether it matters. Advice, not a blocker (optional): a probe from an ordinary server address
 * cannot tell a real block from a CDN that lets the real bots in by their own addresses.
 */
export function geoFirewallItem(sprint: SprintLike, bots: Array<{ token: string; detail: string | null }>, taskIds: string[] = []): NewNeedsYouItem {
  const host = new URL(sprint.siteUrl).hostname.replace(/^www\./, "");
  const list = bots.map((b) => `${b.token}${b.detail ? ` (${b.detail})` : ""}`).join(", ");
  return {
    key: "geo_firewall",
    kind: "grant",
    title: `Check that AI search bots get through the firewall of ${host}`,
    why: `The server of ${host} refused ${list} twice (and answered an ordinary request normally) although robots.txt allows them. If a firewall or CDN rule does this, ChatGPT, Claude or Perplexity cannot read the site and cannot cite it, and the agent cannot reach that setting. It may be a false alarm: this check comes from an ordinary server address, and a CDN that lets verified bots in by their own addresses (Cloudflare does) turns a look-alike away while the real bots get in. It also cannot see blocks by address range.`,
    steps: [
      "Open the site's firewall or CDN settings (Cloudflare: Security → Bots, and the AI Scrapers and Crawlers setting; other hosts: bot protection or WAF rules).",
      `Check these user agents are allowed: ${bots.map((b) => b.token).join(", ")}. Keep blocking scrapers you do not know. If the setting only lets the bots in by their verified addresses, the real bots are probably fine.`,
      "Fine as it is? Mark this item done: it is not raised again for these bots. Changed the setting? Wait: the agent re-checks every morning and the item closes itself once the bots get a normal answer.",
    ],
    links: [],
    after: "Re-runs the AI-search check; the item closes itself once the bots get a normal answer.",
    check: "geo_firewall",
    taskIds,
    optional: true,
  };
}

/** The two monthly Google Business lines' keys (PAR-16197 T5b). The month is part of the key: one line per sprint per month. */
export function monthlyGbpKeys(month: string): { record: string; reviews: string } {
  return { record: `gbp-record:${month}`, reviews: `gbp-reviews:${month}` };
}

/** "Record this month's Google Business numbers": closes itself once a snapshot under 30 days old exists, or when the month is over. */
export function gbpRecordItem(input: { month: string; sprintId: string; lastOn: string | null }): NewNeedsYouItem {
  return {
    key: monthlyGbpKeys(input.month).record,
    kind: "task",
    title: `Record this month's Google Business numbers (${input.month})`,
    why: input.lastOn
      ? `The last numbers recorded for this profile are from ${input.lastOn}. Review counts and ratings are typed in (there is no Google API), and the review routing and the profile checks only see what is recorded.`
      : "No Google Business numbers are recorded for this sprint yet. Review counts and ratings are typed in (there is no Google API), and the review routing and the profile checks only see what is recorded.",
    steps: [
      "Open the Google Business Profile of each location (or ask the client for the numbers).",
      "Note the total reviews, the rating, how many reviews have waited over 48 hours for a reply, the primary category and the website link.",
      `Record them with record-gbp-snapshot for sprint ${input.sprintId}, once per location.`,
    ],
    links: [],
    after: "Runs gbp-check on the new numbers and uses them to pick the location to ask reviews for.",
    check: "gbp_month",
    taskIds: [],
  };
}

/** "Ask for Google reviews this month: <location>": advice for a person or the client; nothing is sent to customers. */
export function gbpReviewsItem(input: { month: string; weakest: WeakestProfile; numbersFrom: string | null }): NewNeedsYouItem {
  return {
    key: monthlyGbpKeys(input.month).reviews,
    kind: "task",
    title: `Ask for Google reviews this month: ${input.weakest.location}`,
    why: `${input.weakest.why}${input.numbersFrom ? ` (Numbers recorded on ${input.numbersFrom}.)` : ""}`,
    steps: [
      `Ask your recent happy customers of "${input.weakest.location}" for a Google review, in person, by message or on the invoice. Send the link of that profile.`,
      "Reply to every review within 48 hours (thank them, name the service, no customer details).",
    ],
    links: [],
    after: "Nothing is sent to customers by the plugin or the agent: the review count is read again next month from the numbers recorded.",
    check: "gbp_month",
    taskIds: [],
  };
}
