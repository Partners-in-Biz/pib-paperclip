/**
 * "Apply brand kit" (PAR-10189, D6e1): the editor's button. The dialog asks `video-edit-apply-brand-kit` for a dry run
 * to learn which parts the edit's own client kit has, shows them as ticks, and saves exactly the ticked parts through the
 * action (the ops land in the page's revision like any edit). "Undo" runs the answer's undo ops while the edit is still at
 * the revision the apply saved. Logic: ../video-brand-kit.ts.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useHostContext } from "@paperclipai/plugin-sdk/ui";
import { Button, errorText, Modal, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "../action.js";
import { applyAnswer, PART_LABELS, partFlags, type ApplyAnswer } from "../video-brand-kit.js";
import { liveUndo } from "./beat-panel.js";
import type { EditorStore } from "./editor-store.js";
import type { BrandPart } from "../../video-edit/apply-brand-kit.js";

export function ApplyBrandKitButton({ store }: { store: EditorStore }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" data-brand-kit-open onClick={() => setOpen(true)}>Apply brand kit</Button>
      {open ? <ApplyBrandKitDialog store={store} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

const PARTS: readonly BrandPart[] = ["logo", "intro", "outro", "text", "captions", "look"];

export function ApplyBrandKitDialog({ store, onClose }: { store: EditorStore; onClose: () => void }) {
  const { edit, revision, busy } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const companyId = useHostContext().companyId ?? "";
  const run = useStudioAction("video-edit-apply-brand-kit");
  const [available, setAvailable] = useState<BrandPart[] | null>(null);
  const [ticked, setTicked] = useState<Set<BrandPart>>(new Set());
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [done, setDone] = useState<{ answer: ApplyAnswer; revision: number | null } | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  // The dry run's `applied` is the parts the kit has (a part it lacks is refused when asked for), so only these get a tick.
  useEffect(() => {
    if (!edit || revision === null) return;
    let live = true;
    run({ companyId, editId: edit.id, baseRevision: revision, dryRun: true })
      .then((raw) => {
        if (!live) return;
        const applied = (raw as { brandKit?: { applied?: unknown } } | null)?.brandKit?.applied;
        const list = Array.isArray(applied) ? PARTS.filter((p) => applied.includes(p)) : [];
        setAvailable(list);
        setTicked(new Set(list));
      })
      .catch((err) => live && (setAvailable([]), setMessage(errorText(err))));
    return () => { live = false; };
  }, [edit?.id]);

  const apply = async () => {
    if (!edit || revision === null || !available || working || busy) return;
    setWorking(true);
    setMessage(null);
    try {
      const answer = applyAnswer(await run({ companyId, editId: edit.id, baseRevision: revision, ...partFlags(available, ticked) }));
      if (!answer) throw new Error("Studio sent an answer this page can't read. Reload the video and check it.");
      // The action saved the ops: reload so the page holds the new revision.
      await store.load(edit.id);
      if (alive.current) setDone({ answer, revision: store.getState().revision });
    } catch (err) {
      if (alive.current) setMessage(errorText(err));
    } finally {
      if (alive.current) setWorking(false);
    }
  };
  const undo = async () => {
    const live = done && liveUndo({ revision: done.revision }, revision);
    if (!done || !live || !done.answer.undo.length) return;
    if (await store.applyOps(done.answer.undo)) onClose();
  };
  const canUndo = Boolean(done && liveUndo({ revision: done.revision }, revision) && done.answer.undo.length);

  return (
    <Modal
      open
      width={480}
      title="Apply brand kit"
      description="Puts this client's video brand kit on the video. Applying it again changes nothing."
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" disabled={working} onClick={onClose}>{done ? "Close" : "Cancel"}</Button>
          {done ? <Button type="button" disabled={!canUndo || busy} onClick={() => void undo()}>Undo</Button> : <Button type="button" data-brand-kit-apply disabled={working || busy || !available || ticked.size === 0} onClick={() => void apply()}>{working ? "Applying…" : "Apply"}</Button>}
        </>
      }
    >
      <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
        {!available ? <PageMessage message="Reading the brand kit…" /> : null}
        {available && available.length === 0 && !message ? <PageMessage tone="warning" message="This client has no brand kit yet. Fill one in on the Studio page first." /> : null}
        {available && !done ? available.map((p) => (
          <label key={p} style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <input type="checkbox" checked={ticked.has(p)} onChange={(e) => setTicked((t) => { const n = new Set(t); if (e.target.checked) n.add(p); else n.delete(p); return n; })} />
            {PART_LABELS[p]}
          </label>
        )) : null}
        {done ? <PageMessage tone="success" message={done.answer.ops.length ? `Applied: ${done.answer.applied.map((p) => PART_LABELS[p]).join(", ")}.` : "The video already has this brand kit. Nothing changed."} /> : null}
        {message ? <PageMessage tone="danger" message={message} /> : null}
      </div>
    </Modal>
  );
}
