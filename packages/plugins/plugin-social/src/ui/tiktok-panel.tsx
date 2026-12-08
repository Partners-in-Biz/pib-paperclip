import { useEffect, useState } from "react";
import { Field, Select, tokens, tone } from "@partnersinbiz/pib-plugin-ui";
import type { PlatformOverride } from "../platforms.js";
import { TIKTOK_PRIVATE } from "../oauth/providers/tiktok-post.js";
import { Muted } from "./parts.js";
import {
  applyTikTokChange,
  BRANDED_CONTENT_URL,
  commercialOn,
  isOn,
  MUSIC_USAGE_URL,
  TIKTOK_PRIVACY_LABELS,
  tiktokBlockers,
  type TikTokCreatorView,
} from "./tiktok-model.js";
import type { RunAction } from "./types.js";

const checkStyle = { display: "flex", gap: 8, alignItems: "center", fontSize: 13 } as const;

/**
 * The TikTok post step (Content Sharing Guidelines, Direct Post): who posts, who can view,
 * interaction switches, commercial-content disclosure, consent. Nothing is chosen for the person.
 */
export function TikTokPanel({ accountId, entry, onChange, videoDurationS, run, onBlockers }: {
  accountId: string | undefined;
  entry: PlatformOverride | undefined;
  onChange: (next: PlatformOverride) => void;
  videoDurationS: number | null | undefined;
  run: RunAction;
  onBlockers: (blockers: string[]) => void;
}) {
  const [creator, setCreator] = useState<TikTokCreatorView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [commercial, setCommercial] = useState(commercialOn(entry, false));

  useEffect(() => {
    if (!accountId) return;
    let live = true;
    setCreator(null);
    setLoadError("");
    run("social.tiktok-creator", { accountId })
      .then((c) => { if (live) setCreator(c as TikTokCreatorView); })
      .catch((e) => { if (live) setLoadError(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  // run is stable per page; the account decides the query.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  const blockers = tiktokBlockers({ entry, commercialSwitch: commercial, videoDurationS, creator });
  const key = blockers.join("|");
  useEffect(() => { onBlockers(blockers); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (change: Partial<PlatformOverride>) => onChange(applyTikTokChange(entry, change));
  const brandContent = isOn(entry?.brandContent);
  const options = creator?.privacyOptions ?? [];
  const interaction = (field: "allowComment" | "allowDuet" | "allowStitch", label: string, disabled: boolean | undefined) => (
    <label key={field} style={{ ...checkStyle, opacity: disabled ? 0.5 : 1 }} title={disabled ? "Switched off in this creator's TikTok settings" : undefined}>
      <input type="checkbox" checked={!disabled && isOn(entry?.[field])} disabled={Boolean(disabled)} onChange={(e) => set({ [field]: e.target.checked ? "true" : "" })} />
      {label}
    </label>
  );

  return (
    <div data-testid="tiktok-panel" style={{ display: "grid", gap: 10, padding: 12, border: `1px solid ${tokens.border}`, borderRadius: 10 }}>
      {creator ? (
        <div style={{ display: "flex", gap: 10, alignItems: "center", minWidth: 0 }}>
          {creator.avatarUrl ? <img src={creator.avatarUrl} alt="" width={36} height={36} style={{ borderRadius: 999, objectFit: "cover" }} /> : null}
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, overflowWrap: "anywhere" }}>Posting as {creator.nickname}</div>
            {creator.username ? <Muted>@{creator.username}</Muted> : null}
          </div>
        </div>
      ) : loadError ? (
        <div role="alert" style={{ fontSize: 12, color: tone("bad").fg }}>{loadError}</div>
      ) : (
        <Muted>{accountId ? "Loading your TikTok account…" : "Pick a TikTok account to post to."}</Muted>
      )}

      <Field label="Who can view this video">
        <Select value={entry?.privacy ?? ""} onChange={(e) => set({ privacy: e.target.value })} disabled={!creator}>
          <option value="">Select who can view…</option>
          {options.map((o) => (
            <option key={o} value={o} disabled={brandContent && o === TIKTOK_PRIVATE}>
              {TIKTOK_PRIVACY_LABELS[o] ?? o}{brandContent && o === TIKTOK_PRIVATE ? " (not available for branded content)" : ""}
            </option>
          ))}
        </Select>
      </Field>

      <div style={{ display: "grid", gap: 6 }}>
        <span style={{ fontSize: 12, color: tokens.muted, fontWeight: 500 }}>Allow users to</span>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
          {interaction("allowComment", "Comment", creator?.commentDisabled)}
          {interaction("allowDuet", "Duet", creator?.duetDisabled)}
          {interaction("allowStitch", "Stitch", creator?.stitchDisabled)}
        </div>
      </div>

      <div style={{ display: "grid", gap: 6 }}>
        <label style={checkStyle}>
          <input
            type="checkbox"
            checked={commercial}
            onChange={(e) => {
              setCommercial(e.target.checked);
              if (!e.target.checked) set({ brandOrganic: "", brandContent: "" });
            }}
          />
          Disclose commercial content
        </label>
        <Muted>Turn on to disclose that this video promotes goods or services in exchange for something of value.</Muted>
        {commercial ? (
          <div style={{ display: "grid", gap: 6, paddingLeft: 24 }}>
            <label style={checkStyle}>
              <input type="checkbox" checked={isOn(entry?.brandOrganic)} onChange={(e) => set({ brandOrganic: e.target.checked ? "true" : "" })} />
              Your brand
            </label>
            <label style={checkStyle}>
              <input type="checkbox" checked={brandContent} onChange={(e) => set({ brandContent: e.target.checked ? "true" : "" })} />
              Branded content
            </label>
            {isOn(entry?.brandOrganic) && !brandContent ? <Muted>Your video will be labeled "Promotional content".</Muted> : null}
            {brandContent ? <Muted>Your video will be labeled "Paid partnership". Branded content cannot be set to Only me.</Muted> : null}
          </div>
        ) : null}
      </div>

      <Muted>
        By posting, you agree to TikTok's{" "}
        {brandContent ? (
          <>
            <a href={BRANDED_CONTENT_URL} target="_blank" rel="noreferrer">Branded Content Policy</a> and{" "}
          </>
        ) : null}
        <a href={MUSIC_USAGE_URL} target="_blank" rel="noreferrer">Music Usage Confirmation</a>.
      </Muted>
      <Muted>After you post, TikTok can take a few minutes to process the video before it shows on your profile.</Muted>
      {blockers.length ? (
        <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: tone("warn").fg }}>
          {blockers.map((b) => <li key={b}>{b}</li>)}
        </ul>
      ) : null}
    </div>
  );
}
