/**
 * Audio track (PAR-8322): "Add audio" puts the sound of a Library video or audio asset (music or a voiceover) on the
 * audio track at the playhead; the selected audio clip's volume (0-2) and fade in/out are edited in a small form, and
 * "Mute track" silences the track in the preview only. Saving sends exactly one `video-edit-apply-ops` batch through
 * the store. The logic lives in audio-track.ts (unit tested); Player.tsx plays the clips.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { usePluginData, useHostContext } from "@paperclipai/plugin-sdk/ui";
import { Button, errorText, Field, Input, Modal, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "../action.js";
import { usePreviewUrls } from "../previews.js";
import { clientParam } from "./AddClipDialog.js";
import { addAudioOps, audioClips, audioEditOps, audioMute, findAudioClip, formOf, MUSIC_DEFAULT_SECONDS, MUSIC_MAX_PROMPT_CHARS, musicParams, musicPlan, VOICEOVER_DEFAULT_VOICE, VOICEOVER_MAX_CHARS, VOICEOVER_VOICES_BY_PROVIDER, voiceoverChoices, voiceoverCredits, voiceoverParams, VOLUME_RANGE, type AudioForm, type TtsChoice, type VoiceoverProvider, type VoiceoverRequest } from "./audio-track.js";
import { SFX_CATALOG } from "../../video-edit/sfx-packs.js";
import { BeatPanel } from "./BeatPanel.js";
import type { EditorStore, MusicOutcome, VoiceoverOutcome } from "./editor-store.js";
import { formatTime } from "./timeline-view.js";

interface LibraryAsset { id: string; name: string; kind: string; status?: string; version?: number }

const field = { display: "grid", gap: 2, fontSize: 12, minWidth: 0 } as const;
const input = { padding: "4px 6px", borderRadius: 6, border: "1px solid #8886", background: "transparent", color: "inherit", minWidth: 0, width: "100%", boxSizing: "border-box" } as const;
const btn = (on: boolean) => ({ padding: "4px 10px", borderRadius: 6, border: "1px solid #8886", background: "transparent", color: "inherit", cursor: on ? "pointer" : "default", opacity: on ? 1 : 0.5, whiteSpace: "nowrap" }) as const;
const ellipsis = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 } as const;
const NO_IDS: string[] = [];

function PickDialog({ companyId, client, busy, onPick, onClose }: {
  companyId: string;
  client: { kind?: string | null; id?: string | null } | null;
  busy: boolean;
  /** Resolves null when it saved (the dialog closes), else the message to show. */
  onPick: (asset: LibraryAsset, seconds: number) => Promise<string | null>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<LibraryAsset | null>(null);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const params = useMemo(() => ({ companyId, client: clientParam(client), limit: 100 }), [companyId, client?.kind, client?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const list = usePluginData<{ assets: LibraryAsset[] }>("assets", params);
  const q = query.trim().toLowerCase();
  // Library kinds are image and video today; a video's sound is what plays. An audio kind is accepted when it appears.
  const assets = (list.data?.assets ?? []).filter((a: LibraryAsset) => (a.kind === "video" || a.kind === "audio") && a.status !== "archived" && (!q || a.name.toLowerCase().includes(q)));
  const previews = usePreviewUrls(companyId, chosen ? [chosen.id] : NO_IDS);
  const url = chosen ? previews.urls[chosen.id] : undefined;
  useEffect(() => {
    setSeconds(null);
    setProblem(null);
  }, [chosen?.id]);
  const ready = Boolean(chosen) && (seconds ?? 0) > 0;
  const add = async () => {
    if (!chosen || !ready || busy) return;
    const failed = await onPick(chosen, seconds as number);
    if (failed) setProblem(failed);
    else onClose();
  };
  return (
    <Modal
      open
      width={560}
      title="Add audio"
      description="Pick a Library video or audio file. Only its sound is used, placed on the audio track at the playhead."
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="button" disabled={!ready || busy} onClick={() => void add()}>{busy ? "Adding…" : "Add audio"}</Button>
        </>
      }
    >
      <Field label="Search"><Input aria-label="Search the Library" value={query} placeholder="Name" onChange={(e) => setQuery(e.target.value)} /></Field>
      {list.error ? <PageMessage tone="danger" message={list.error.message || "The Library didn't load. Try again."} /> : null}
      {problem ? <PageMessage tone="danger" message={problem} /> : null}
      <div role="listbox" aria-label="Library sounds" data-add-audio-list style={{ display: "grid", gap: 4, maxHeight: 320, overflowY: "auto", minWidth: 0 }}>
        {list.loading && !list.data ? <span style={{ opacity: 0.75 }}>Loading the Library…</span> : null}
        {!list.loading && assets.length === 0 ? <span style={{ opacity: 0.75 }}>No videos or audio files here yet.</span> : null}
        {assets.map((a: LibraryAsset) => {
          const on = chosen?.id === a.id;
          return (
            <button key={a.id} type="button" role="option" aria-selected={on} data-asset={a.id} onClick={() => setChosen(a)} title={a.name}
              style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, width: "100%", padding: "6px 10px", borderRadius: 6, textAlign: "left", cursor: "pointer", color: "inherit", background: on ? "var(--accent, #8882)" : "transparent", border: on ? "1px solid var(--primary, #3b6fd9)" : "1px solid var(--border, #8884)" }}>
              <span style={{ flex: "none", fontSize: 11, padding: "1px 6px", borderRadius: 999, border: "1px solid #8886" }}>{a.kind === "video" ? "Video" : "Audio"}</span>
              <span style={{ ...ellipsis, flex: 1 }}>{a.name || a.id}</span>
            </button>
          );
        })}
      </div>
      {chosen ? (
        <span data-add-audio-length style={{ fontSize: 12, opacity: 0.75 }}>
          {seconds ? `Length ${Math.round(seconds * 10) / 10} s` : url || !previews.error ? "Reading the length…" : "No preview link for this file yet."}
          {url ? (
            <audio key={url} src={url} preload="metadata" style={{ display: "none" }}
              onLoadedMetadata={(e) => {
                const d = e.currentTarget.duration;
                if (Number.isFinite(d) && d > 0) setSeconds(d);
                else setProblem("Studio couldn't read how long this sound is.");
              }}
              onError={() => setProblem("Studio couldn't open this file to read its length.")} />
          ) : null}
        </span>
      ) : null}
    </Modal>
  );
}

/** Gemini script writing (PAR-16134) bounds; the server checks them again (gemini/write.ts). */
export const WRITE_SECONDS_RANGE = [5, 180] as const;
export const WRITE_BRIEF_MAX_CHARS = 4000;

/**
 * "Write script" (PAR-16134): a brief and a length go to Gemini 4; its script replaces the script box for the person to
 * read and edit before speaking it. About 0.4 credits; never retried by itself.
 */
function WriteScript({ onWrite, onWritten }: { onWrite: (p: { brief: string; seconds: number }) => Promise<string>; onWritten: (script: string) => void }) {
  const [open, setOpen] = useState(false);
  const [brief, setBrief] = useState("");
  const [seconds, setSeconds] = useState("30");
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const n = Number(seconds);
  const chars = brief.trim().length;
  const ready = chars > 0 && chars <= WRITE_BRIEF_MAX_CHARS && Number.isInteger(n) && n >= WRITE_SECONDS_RANGE[0] && n <= WRITE_SECONDS_RANGE[1] && !working;
  const write = async () => {
    if (!ready) return;
    setWorking(true);
    setProblem(null);
    try {
      onWritten(await onWrite({ brief: brief.trim(), seconds: n }));
      setOpen(false);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setWorking(false);
    }
  };
  if (!open) return <div><button type="button" data-write-script-open onClick={() => setOpen(true)} style={btn(true)}>Write script with Gemini</button></div>;
  return (
    <div data-write-script style={{ display: "grid", gap: 6, padding: 8, borderRadius: 6, border: "1px solid #8884", minWidth: 0 }}>
      <Field label="Brief for Gemini"><textarea aria-label="Script brief" rows={3} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="Product, audience, offer, the feel you want" style={{ ...input, resize: "vertical", font: "inherit" }} /></Field>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "end", minWidth: 0 }}>
        <label style={{ ...field, width: 110 }}>Length (s)<input type="number" aria-label="Script length in seconds" min={WRITE_SECONDS_RANGE[0]} max={WRITE_SECONDS_RANGE[1]} step={1} value={seconds} onChange={(e) => setSeconds(e.target.value)} style={input} /></label>
        <button type="button" disabled={!ready} onClick={() => void write()} style={btn(ready)}>{working ? "Writing…" : "Write script"}</button>
        <button type="button" disabled={working} onClick={() => setOpen(false)} style={btn(!working)}>Cancel</button>
      </div>
      <span style={{ fontSize: 12, opacity: 0.75, overflowWrap: "anywhere", color: chars > WRITE_BRIEF_MAX_CHARS ? "#e5484d" : undefined }}>{chars} / {WRITE_BRIEF_MAX_CHARS} · about 0.4 credits, counts against the USD 30 Gemini limit · replaces the script below</span>
      {problem ? <PageMessage tone="danger" message={problem} /> : null}
    </div>
  );
}

function VoiceoverDialog({ busy, at, options, onSpeak, onWrite, onClose }: {
  busy: boolean;
  at: number;
  /** The overview's `providerOptions.tts`; only providers with a key are offered. */
  options: readonly TtsChoice[] | undefined;
  onSpeak: (p: VoiceoverRequest) => Promise<VoiceoverOutcome>;
  /** "Write script" with Gemini; absent when Studio's Gemini key is not set. */
  onWrite?: ((p: { brief: string; seconds: number }) => Promise<string>) | undefined;
  onClose: () => void;
}) {
  const choices = voiceoverChoices(options);
  const [text, setText] = useState("");
  const [provider, setProvider] = useState<VoiceoverProvider>(choices[0]!.key);
  const [voice, setVoice] = useState<string>(VOICEOVER_DEFAULT_VOICE[choices[0]!.key]);
  const [problem, setProblem] = useState<string | null>(null);
  /** Set when the money may be spent or the job still runs: the form is replaced by this message, with no retry. */
  const [final, setFinal] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const chars = text.trim().length;
  const made = voiceoverParams(text, voice, at, provider);
  const pick = (key: string) => {
    const next = choices.find((c) => c.key === key)?.key ?? choices[0]!.key;
    setProvider(next);
    setVoice(VOICEOVER_DEFAULT_VOICE[next]);
  };
  const speak = async () => {
    if ("error" in made || busy || working || final) return;
    setWorking(true);
    setProblem(null);
    const out = await onSpeak(made);
    setWorking(false);
    if (out.kind === "placed") return onClose();
    if (out.kind === "synthesizing") return setFinal(out.message);
    if (out.retry) return setProblem(out.message);
    setFinal(out.message);
  };
  return (
    <Modal
      open
      width={560}
      title="Voiceover from script"
      description={`Type the words; Studio speaks them and places the voiceover on the audio track at ${formatTime(at)}.`}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" disabled={busy || working} onClick={onClose}>{final ? "Close" : "Cancel"}</Button>
          {final ? null : <Button type="button" disabled={"error" in made || busy || working} onClick={() => void speak()}>{working || busy ? "Making the voiceover…" : "Make voiceover"}</Button>}
        </>
      }
    >
      {final ? <PageMessage tone="warning" message={final} /> : (
        <>
          {onWrite ? <WriteScript onWrite={onWrite} onWritten={setText} /> : null}
          <Field label="Script"><textarea aria-label="Voiceover script" data-voiceover-text value={text} rows={6} onChange={(e) => setText(e.target.value)} style={{ ...input, resize: "vertical", font: "inherit" }} /></Field>
          <span data-voiceover-count style={{ fontSize: 12, opacity: 0.75, overflowWrap: "anywhere", color: chars > VOICEOVER_MAX_CHARS ? "#e5484d" : undefined }}>
            {chars} / {VOICEOVER_MAX_CHARS} characters · about {voiceoverCredits(chars, provider)} credits{provider === "gemini" ? " · counts against the USD 30 Gemini limit" : ""}
          </span>
          {choices.length > 1 ? (
            <Field label="Provider">
              <select aria-label="Voiceover provider" data-voiceover-provider value={provider} onChange={(e) => pick(e.target.value)} style={input}>
                {choices.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </Field>
          ) : null}
          <Field label="Voice">
            <select aria-label="Voice" data-voiceover-voice value={voice} onChange={(e) => setVoice(e.target.value)} style={input}>
              {VOICEOVER_VOICES_BY_PROVIDER[provider].map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
            </select>
          </Field>
          {provider === "gemini" ? <span data-voiceover-note style={{ fontSize: 12, opacity: 0.75, overflowWrap: "anywhere" }}>A long script can take over 12 seconds; then it lands in the Library and you add it with Add audio.</span> : null}
          {problem ? <PageMessage tone="danger" message={problem} /> : null}
        </>
      )}
    </Modal>
  );
}

type MusicChoice = { key: string; label: string; isDefault?: boolean; configured?: boolean };

function MusicDialog({ busy, at, provider: defaultProvider, options, onMake, onClose }: {
  busy: boolean;
  provider: string | undefined;
  options?: readonly MusicChoice[];
  at: number;
  onMake: (p: { prompt: string; duration: number; at: number; provider?: string }) => Promise<MusicOutcome>;
  onClose: () => void;
}) {
  const choices = useMemo(() => {
    const avail = (options ?? []).filter((o) => o.configured !== false);
    if (avail.length > 0) return avail;
    return defaultProvider ? [{ key: defaultProvider, label: defaultProvider === "gemini" ? "Google Lyria (Gemini)" : "Stable Audio 2.5", isDefault: true, configured: true }] : [];
  }, [options, defaultProvider]);
  const [provider, setProvider] = useState<string | undefined>(() => choices.find((c) => c.isDefault)?.key ?? choices[0]?.key ?? defaultProvider);
  const [text, setText] = useState("");
  const [seconds, setSeconds] = useState(String(MUSIC_DEFAULT_SECONDS));
  const [problem, setProblem] = useState<string | null>(null);
  /** Set when the money may be spent or the job still runs: the form is replaced by this message, with no retry. */
  const [final, setFinal] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const made = musicParams(text, seconds, at);
  const plan = musicPlan(provider, "error" in made ? MUSIC_DEFAULT_SECONDS : made.duration);
  const chars = text.trim().length;
  const make = async () => {
    if ("error" in made || busy || working || final) return;
    setWorking(true);
    setProblem(null);
    const out = await onMake(provider ? { ...made, provider } : made);
    setWorking(false);
    if (out.kind === "placed") return onClose();
    if (out.kind === "synthesizing") return setFinal(out.message);
    if (out.retry) return setProblem(out.message);
    setFinal(out.message);
  };
  return (
    <Modal
      open
      width={560}
      title="Make music"
      description={`Describe the music; ${plan.modelLabel} makes it and places it on the audio track at ${formatTime(at)}. ${plan.label}.`}
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" disabled={busy || working} onClick={onClose}>{final ? "Close" : "Cancel"}</Button>
          {final ? null : <Button type="button" disabled={"error" in made || busy || working} onClick={() => void make()}>{working ? "Making the music…" : "Make music"}</Button>}
        </>
      }
    >
      {final ? <PageMessage tone="warning" message={final} /> : (
        <>
          {choices.length > 0 ? (
            <Field label="Provider">
              <select aria-label="Music provider" data-music-provider value={provider ?? choices[0]!.key} onChange={(e) => setProvider(e.target.value)} style={input}>
                {choices.map((c) => <option key={c.key} value={c.key}>{c.label}{c.isDefault ? " (default)" : ""}</option>)}
              </select>
            </Field>
          ) : null}
          <Field label="Prompt"><textarea aria-label="Music prompt" data-music-text value={text} rows={5} onChange={(e) => setText(e.target.value)} style={{ ...input, resize: "vertical", font: "inherit" }} /></Field>
          <span data-music-count style={{ fontSize: 12, opacity: 0.75, overflowWrap: "anywhere", color: chars > MUSIC_MAX_PROMPT_CHARS ? "#e5484d" : undefined }}>{chars} / {MUSIC_MAX_PROMPT_CHARS} characters</span>
          <Field label="Length (seconds)"><input aria-label="Music length in seconds" type="number" min={1} max={180} step={1} value={seconds} onChange={(e) => setSeconds(e.target.value)} style={input} /></Field>
          <span data-music-price style={{ fontSize: 12, opacity: 0.75, overflowWrap: "anywhere" }}>{plan.label}</span>
          {"error" in made && text.trim() ? <span role="alert" style={{ fontSize: 12, color: "#e5484d", overflowWrap: "anywhere" }}>{made.error}</span> : null}
          {problem ? <PageMessage tone="danger" message={problem} /> : null}
        </>
      )}
    </Modal>
  );
}

export function AudioTrack({ store }: { store: EditorStore }) {
  const { doc, edit, playhead, selectedClipId, busy, revision } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const companyId = useHostContext().companyId ?? "";
  useSyncExternalStore(audioMute.subscribe, audioMute.getSnapshot, audioMute.getSnapshot);
  const found = findAudioClip(doc, selectedClipId);
  const clip = found?.clip ?? null;
  const [form, setForm] = useState<AudioForm | null>(clip ? formOf(clip) : null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pickingSfx, setPickingSfx] = useState(false);
  const [sfxBusy, setSfxBusy] = useState<string | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [composing, setComposing] = useState(false);
  // Only the music button depends on this read: Add audio and the rest work when it fails or music is off.
  const overview = usePluginData<{ providers?: Array<{ capability: string; provider?: string; configured: boolean }>; providerOptions?: { tts?: TtsChoice[]; music?: MusicChoice[] }; geminiWrite?: boolean }>("overview", companyId ? { companyId } : undefined);
  const writeAction = useStudioAction("gemini-write");
  const addSfxAction = useStudioAction("video-edit-add-sfx");
  const musicStatus = overview.data?.providers?.find((p) => p.capability === "music" && p.configured);
  const musicOn = Boolean(musicStatus);
  useEffect(() => {
    setForm(clip ? formOf(clip) : null);
    setError(null);
  }, [clip?.id, revision]); // eslint-disable-line react-hooks/exhaustive-deps

  const client = (edit as { client?: { kind?: string | null; id?: string | null } | null } | null)?.client ?? null;
  const addPicked = async (asset: LibraryAsset, seconds: number) => {
    const made = addAudioOps(doc, { id: asset.id, version: asset.version ?? 1, seconds }, playhead);
    if ("error" in made) return made.error;
    if (!(await store.applyOps(made.ops))) return store.getState().toast ?? "The audio wasn't added. Try again.";
    store.selectClip(made.clipId);
    return null;
  };
  const speakPicked = async (p: VoiceoverRequest): Promise<VoiceoverOutcome> => {
    const out = await store.voiceover(p);
    if (out.kind === "placed") store.selectClip(out.clipId);
    return out;
  };
  // Gemini writes a script for the voiceover box, charged to the edit's client (PAR-16134).
  const writeScript = overview.data?.geminiWrite
    ? async (p: { brief: string; seconds: number }) => {
        const out = (await writeAction({ companyId, task: "script", brief: p.brief, seconds: p.seconds, client: clientParam(client) })) as { text?: unknown };
        if (typeof out?.text !== "string") throw new Error("Gemini sent back no script.");
        return out.text;
      }
    : undefined;
  const makePicked = async (p: { prompt: string; duration: number; at: number; provider?: string }): Promise<MusicOutcome> => {
    const out = await store.music(p);
    if (out.kind === "placed") store.selectClip(out.clipId);
    return out;
  };
  const toggleDuck = () => {
    if (!clip || busy) return;
    void store.applyOps([{ op: "setProps", clipId: clip.id, props: { duckUnderSpeech: !clip.duckUnderSpeech } }]);
  };
  const placeSfx = async (sfxId: string) => {
    if (!edit || !companyId || sfxBusy) return;
    setSfxBusy(sfxId);
    setError(null);
    try {
      await addSfxAction({ companyId, editId: edit.id, baseRevision: revision, sfxId, at: Math.round(playhead * 1000) / 1000 });
      await store.load(edit.id);
      setPickingSfx(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSfxBusy(null);
    }
  };
  const save = () => {
    if (!clip || !form || busy) return;
    const made = audioEditOps(clip, form);
    if (made && "error" in made && made.error) return setError(made.error);
    setError(null);
    if (made && "ops" in made) void store.applyOps(made.ops);
  };
  const set = (key: keyof AudioForm) => (e: { target: { value: string } }) => setForm((f) => (f ? { ...f, [key]: e.target.value } : f));
  const trackId = found?.trackId ?? doc?.tracks.find((t) => t.kind === "audio")?.id ?? null;
  const muted = trackId ? audioMute.isMuted(trackId) : false;
  const count = audioClips(doc).length;

  return (
    <div data-audio-track style={{ display: "grid", gap: 8, padding: "8px 12px", borderBottom: "1px solid #8883", minWidth: 0 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 }}>
        <strong>Audio</strong>
        <span style={{ opacity: 0.75 }}>{count} audio clip{count === 1 ? "" : "s"}{clip ? "" : " · select one on the timeline to edit it"}</span>
        <span style={{ flex: "1 1 0" }} />
        <button type="button" aria-pressed={muted} disabled={!trackId} onClick={() => trackId && audioMute.toggle(trackId)} title="Silences the audio track in the preview only; a render still includes it" style={btn(Boolean(trackId))}>
          {muted ? "Unmute track" : "Mute track"}
        </button>
        <button type="button" onClick={() => setSpeaking(true)} disabled={busy || !doc || !companyId} title={`Speak a script onto the audio track at ${formatTime(playhead)}`} style={btn(!busy && Boolean(doc) && Boolean(companyId))}>Voiceover from script</button>
        {musicOn ? <button type="button" onClick={() => setComposing(true)} disabled={busy || !doc || !companyId} title={`Make music onto the audio track at ${formatTime(playhead)} (${musicPlan(musicStatus?.provider, MUSIC_DEFAULT_SECONDS).label})`} style={btn(!busy && Boolean(doc) && Boolean(companyId))}>Make music</button> : null}
        <button type="button" onClick={() => setPickingSfx((v) => !v)} disabled={busy || !edit || !companyId} title={`Insert a CC0 sound effect at ${formatTime(playhead)} (0 credits)`} style={btn(!busy && Boolean(edit) && Boolean(companyId))}>Add SFX</button>
        <button type="button" onClick={() => setAdding(true)} disabled={busy || !doc || !companyId} title={`Add audio at ${formatTime(playhead)}`} style={btn(!busy && Boolean(doc) && Boolean(companyId))}>Add audio</button>
      </div>
      {pickingSfx ? (
        <div data-sfx-picker style={{ display: "flex", flexWrap: "wrap", gap: 6, padding: 8, borderRadius: 6, border: "1px solid #8884" }}>
          {SFX_CATALOG.map((s) => (
            <button key={s.id} type="button" disabled={Boolean(sfxBusy)} onClick={() => void placeSfx(s.id)} style={btn(!sfxBusy)} title={`${s.category} · ${s.durationSec}s · 0 credits`}>
              {sfxBusy === s.id ? "Adding…" : s.label}
            </button>
          ))}
        </div>
      ) : null}
      {clip && form ? (
        <form aria-label="Edit audio clip" onSubmit={(e) => { e.preventDefault(); save(); }} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))", gap: 8, minWidth: 0 }}>
          <label style={field}>Volume ({VOLUME_RANGE[0]}-{VOLUME_RANGE[1]})<input type="number" min={VOLUME_RANGE[0]} max={VOLUME_RANGE[1]} step={0.1} value={form.volume} onChange={set("volume")} style={input} /></label>
          <label style={field}>Fade in (s)<input type="number" min={0} step={0.1} value={form.fadeIn} onChange={set("fadeIn")} style={input} /></label>
          <label style={field}>Fade out (s)<input type="number" min={0} step={0.1} value={form.fadeOut} onChange={set("fadeOut")} style={input} /></label>
          <label style={{ display: "flex", alignItems: "end", gap: 6, fontSize: 12, paddingBottom: 4, cursor: "pointer" }} title="Automatically duck this audio bed underneath speech & voiceovers during render">
            <input type="checkbox" checked={Boolean(clip.duckUnderSpeech)} disabled={busy} onChange={toggleDuck} />
            <span>Duck under speech</span>
          </label>
          <div style={{ display: "flex", alignItems: "end", gap: 8 }}>
            <button type="submit" disabled={busy} style={btn(!busy)}>Save audio</button>
          </div>
        </form>
      ) : null}
      {clip ? <BeatPanel store={store} clip={clip} /> : null}
      {error ? <div role="alert" style={{ color: "#e5484d", fontSize: 12, overflowWrap: "anywhere" }}>{error}</div> : null}
      {speaking ? <VoiceoverDialog busy={busy} at={playhead} options={overview.data?.providerOptions?.tts} onSpeak={speakPicked} onWrite={writeScript} onClose={() => setSpeaking(false)} /> : null}
      {composing ? <MusicDialog busy={busy} at={playhead} provider={musicStatus?.provider} options={overview.data?.providerOptions?.music} onMake={makePicked} onClose={() => setComposing(false)} /> : null}
      {adding ? <PickDialog companyId={companyId} client={client} busy={busy} onPick={addPicked} onClose={() => setAdding(false)} /> : null}
    </div>
  );
}
