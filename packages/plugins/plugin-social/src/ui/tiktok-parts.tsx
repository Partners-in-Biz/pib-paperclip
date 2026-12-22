import { useEffect, useState } from "react";
import { tokens, tone } from "@partnersinbiz/pib-plugin-ui";
import type { PlatformOverride } from "../platforms.js";
import { Avatar, Muted, SmallButton } from "./parts.js";
import { consentParts, creatorErrorText, TIKTOK_LOADING_TEXT, tiktokChoices, type TikTokAccountState, type TikTokCreatorView } from "./tiktok-model.js";
import type { RunAction } from "./types.js";

/**
 * Asks TikTok who posts and what they may choose, for every connected TikTok account given. The answers belong to
 * the accounts asked for: a deselected or changed account's answer never counts, and one not answered yet is null.
 */
export function useTikTokCreators(accounts: Array<{ id: string; name: string }>, run: RunAction): { states: TikTokAccountState[]; retry: () => void } {
  const [answers, setAnswers] = useState<Record<string, { creator: TikTokCreatorView | null; error: string }>>({});
  const [attempt, setAttempt] = useState(0);
  const key = accounts.map((a) => a.id).join("|");
  useEffect(() => {
    let live = true;
    setAnswers({});
    for (const { id } of accounts) {
      const answer = (value: { creator: TikTokCreatorView | null; error: string }) => { if (live) setAnswers((prev) => ({ ...prev, [id]: value })); };
      run("social.tiktok-creator", { accountId: id })
        .then((c) => answer(c ? { creator: c as TikTokCreatorView, error: "" } : { creator: null, error: "TikTok did not answer the creator query." }))
        .catch((e) => answer({ creator: null, error: (e instanceof Error ? e.message : String(e)) || "TikTok did not answer the creator query." }));
    }
    return () => { live = false; };
  // run is stable per page; the accounts decide the query.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  return {
    states: accounts.map((a) => ({ accountId: a.id, name: a.name, creator: answers[a.id]?.creator ?? null, error: answers[a.id]?.error ?? "" })),
    retry: () => setAttempt((n) => n + 1),
  };
}

/** "Posting as <nickname>" for one account, or why TikTok did not say. */
export function TikTokIdentity({ state, onRetry }: { state: TikTokAccountState; onRetry: () => void }) {
  const { creator, error } = state;
  if (error) {
    return (
      <div role="alert" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12, color: tone("bad").fg }}>
        <span style={{ overflowWrap: "anywhere" }}>{state.name}: {creatorErrorText(error)}</span>
        <SmallButton onClick={onRetry}>Check again</SmallButton>
      </div>
    );
  }
  if (!creator) return <Muted>Loading {state.name} from TikTok…</Muted>;
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "center", minWidth: 0 }}>
      <Avatar url={creator.avatarUrl} platform="tiktok" size={36} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 600, overflowWrap: "anywhere" }}>Posting as {creator.nickname}</div>
        {creator.username ? <Muted>@{creator.username}</Muted> : null}
      </div>
    </div>
  );
}

/** The consent line TikTok requires beside the button that posts. */
export function TikTokConsent({ entry }: { entry: PlatformOverride | undefined }) {
  const { music, branded } = consentParts(entry);
  return (
    <Muted>
      By posting, you agree to TikTok's{" "}
      {branded ? (
        <>
          <a href={branded} target="_blank" rel="noreferrer">Branded Content Policy</a> and{" "}
        </>
      ) : null}
      <a href={music} target="_blank" rel="noreferrer">Music Usage Confirmation</a>.
    </Muted>
  );
}

/** What is left to fix. A loading or failed creator query is already on that account's own line above. */
export function TikTokBlockerList({ blockers, states }: { blockers: string[]; states: TikTokAccountState[] }) {
  const shown = new Set([TIKTOK_LOADING_TEXT, ...states.map((s) => creatorErrorText(s.error))]);
  const left = blockers.filter((b) => !shown.has(b));
  if (!left.length) return null;
  return (
    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: tone("warn").fg }}>
      {left.map((b) => <li key={b}>{b}</li>)}
    </ul>
  );
}

/** Directly above Approve: who posts to TikTok, the choices that go with the video, and the consent the click gives. */
export function TikTokApproval({ entry, states, blockers, onRetry }: { entry: PlatformOverride | undefined; states: TikTokAccountState[]; blockers: string[]; onRetry: () => void }) {
  return (
    <div data-testid="tiktok-approval" style={{ display: "grid", gap: 10, padding: 12, border: `1px solid ${tokens.border}`, borderRadius: 10, minWidth: 0 }}>
      <strong style={{ fontSize: 12 }}>TikTok</strong>
      {states.map((state) => {
        const choices = tiktokChoices(entry, state.creator);
        return (
          <div key={state.accountId} style={{ display: "grid", gap: 6, minWidth: 0 }}>
            <TikTokIdentity state={state} onRetry={onRetry} />
            <dl style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr)", gap: "4px 12px", margin: 0, fontSize: 12 }}>
              {[["Who can view", choices.view], ["Users can", choices.allowed], ["Commercial label", choices.label]].map(([term, value]) => (
                <div key={term} style={{ display: "contents" }}>
                  <dt style={{ color: tokens.muted }}>{term}</dt>
                  <dd style={{ margin: 0, overflowWrap: "anywhere" }}>{value}</dd>
                </div>
              ))}
            </dl>
          </div>
        );
      })}
      <TikTokBlockerList blockers={blockers} states={states} />
      <TikTokConsent entry={entry} />
    </div>
  );
}
