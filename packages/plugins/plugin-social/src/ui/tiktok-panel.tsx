import { Field, Select, tokens } from "@partnersinbiz/pib-plugin-ui";
import type { PlatformOverride } from "../platforms.js";
import { TIKTOK_PRIVATE } from "../oauth/providers/tiktok-post.js";
import { Muted } from "./parts.js";
import { applyTikTokChange, isOn, TIKTOK_BRANDED_PRIVATE_TEXT, TIKTOK_PRIVACY_LABELS, type TikTokAccountState } from "./tiktok-model.js";
import { TikTokBlockerList, TikTokConsent, TikTokIdentity } from "./tiktok-parts.js";

const checkStyle = { display: "flex", gap: 8, alignItems: "center", fontSize: 13 } as const;

/**
 * The TikTok post step (Content Sharing Guidelines, Direct Post): who posts, who can view,
 * interaction switches, commercial-content disclosure, consent. Nothing is chosen for the person.
 * The composer owns the creator answers and the gate, so they hold while another platform's tab is open.
 */
export function TikTokPanel({ states, onRetry, entry, onChange, commercial, onCommercial, blockers }: {
  states: TikTokAccountState[];
  onRetry: () => void;
  entry: PlatformOverride | undefined;
  onChange: (next: PlatformOverride) => void;
  /** The "Disclose commercial content" switch. */
  commercial: boolean;
  onCommercial: (on: boolean) => void;
  blockers: string[];
}) {
  const set = (change: Partial<PlatformOverride>) => onChange(applyTikTokChange(entry, change));
  const brandContent = isOn(entry?.brandContent);
  const creators = states.map((state) => state.creator);
  const ready = creators.length > 0 && creators.every(Boolean);
  // The choices are one set for the post: only what every account offers, and a switch is off when no account allows it.
  const options = ready ? (creators[0]?.privacyOptions ?? []).filter((o) => creators.every((c) => c?.privacyOptions.includes(o))) : [];
  const offForAll = (field: "commentDisabled" | "duetDisabled" | "stitchDisabled") => ready && creators.every((c) => c?.[field]);
  const interaction = (field: "allowComment" | "allowDuet" | "allowStitch", label: string, disabled: boolean | undefined) => (
    <label key={field} style={{ ...checkStyle, opacity: disabled ? 0.5 : 1 }} title={disabled ? "Switched off in this creator's TikTok settings" : undefined}>
      <input type="checkbox" checked={!disabled && isOn(entry?.[field])} disabled={Boolean(disabled)} onChange={(e) => set({ [field]: e.target.checked ? "true" : "" })} />
      {label}
    </label>
  );

  return (
    <div data-testid="tiktok-panel" style={{ display: "grid", gap: 10, padding: 12, border: `1px solid ${tokens.border}`, borderRadius: 10 }}>
      {states.map((state) => <TikTokIdentity key={state.accountId} state={state} onRetry={onRetry} />)}

      <Field label="Who can view this video">
        <Select value={entry?.privacy ?? ""} onChange={(e) => set({ privacy: e.target.value })} disabled={!ready}>
          <option value="">Select who can view…</option>
          {options.map((o) => (
            <option key={o} value={o} disabled={brandContent && o === TIKTOK_PRIVATE} title={brandContent && o === TIKTOK_PRIVATE ? TIKTOK_BRANDED_PRIVATE_TEXT : undefined}>
              {TIKTOK_PRIVACY_LABELS[o] ?? o}{brandContent && o === TIKTOK_PRIVATE ? ` (${TIKTOK_BRANDED_PRIVATE_TEXT})` : ""}
            </option>
          ))}
        </Select>
      </Field>

      <div style={{ display: "grid", gap: 6 }}>
        <span style={{ fontSize: 12, color: tokens.muted, fontWeight: 500 }}>Allow users to</span>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
          {interaction("allowComment", "Comment", offForAll("commentDisabled"))}
          {interaction("allowDuet", "Duet", offForAll("duetDisabled"))}
          {interaction("allowStitch", "Stitch", offForAll("stitchDisabled"))}
        </div>
      </div>

      <div style={{ display: "grid", gap: 6 }}>
        <label style={checkStyle}>
          <input
            type="checkbox"
            checked={commercial}
            onChange={(e) => {
              onCommercial(e.target.checked);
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
            {brandContent ? <Muted>Your video will be labeled "Paid partnership". {TIKTOK_BRANDED_PRIVATE_TEXT}</Muted> : null}
          </div>
        ) : null}
      </div>

      <TikTokConsent entry={entry} />
      <Muted>After you post, TikTok can take a few minutes to process the video before it shows on your profile.</Muted>
      <TikTokBlockerList blockers={blockers} states={states} />
    </div>
  );
}
