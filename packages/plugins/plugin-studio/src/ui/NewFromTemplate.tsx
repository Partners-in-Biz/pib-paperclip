/**
 * "New from template" (PAR-10190, D6e2): the Library "Edit video" flow's second door. Lists the templates this asset's
 * client may use (own work's and the client's), asks for a library file per slot (the opened video goes in the first
 * picture-or-video slot) and the words for each text placeholder, then creates the edit and opens it. The worker
 * checks company, client and kind of every file again.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { usePluginData, useHostNavigation } from "@paperclipai/plugin-sdk/ui";
import { Button, errorText, Field, Input, Modal, PageMessage, Select } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";
import { fillProblem, firstVisualSlot, fromTemplateParams, SLOT_ACCEPTS, templateRows, type TemplateRow } from "./edit-template.js";

interface LibraryAsset { id: string; name: string; kind: string; status?: string }
type Fill = { id: string; kind: string } | undefined;
const NO_FILLS: Record<number, Fill> = {};

export function NewFromTemplateButton({ companyId, scope, assetId, assetKind, disabled }: { companyId: string; scope: string; assetId: string; assetKind: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" data-from-template-open disabled={disabled} onClick={() => setOpen(true)}>New from template</Button>
      {open ? <NewFromTemplateDialog companyId={companyId} scope={scope} asset={{ id: assetId, kind: assetKind }} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function NewFromTemplateDialog({ companyId, scope, asset, onClose }: { companyId: string; scope: string; asset: { id: string; kind: string }; onClose: () => void }) {
  const list = useStudioAction("video-edit-template-list");
  const create = useStudioAction("video-edit-from-template");
  const nav = useHostNavigation();
  const [rows, setRows] = useState<TemplateRow[] | null>(null);
  const [picked, setPicked] = useState<TemplateRow | null>(null);
  const [fills, setFills] = useState<Record<number, Fill>>(NO_FILLS);
  const [texts, setTexts] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  useEffect(() => {
    list({ companyId, client: scope })
      .then((raw) => alive.current && setRows(templateRows(raw)))
      .catch((err) => { if (alive.current) { setRows([]); setMessage(errorText(err)); } });
  }, [companyId, scope]);

  const assets = usePluginData<{ assets: LibraryAsset[] }>("assets", useMemo(() => ({ companyId, client: scope, limit: 100 }), [companyId, scope]));
  const library = (assets.data?.assets ?? []).filter((a) => a.status !== "archived");

  const choose = (t: TemplateRow | null) => {
    setPicked(t);
    setTexts([]);
    setMessage(null);
    const first = t ? firstVisualSlot(t.slots) : null;
    setFills(first !== null && SLOT_ACCEPTS.visual.includes(asset.kind) ? { [first]: { id: asset.id, kind: asset.kind } } : NO_FILLS);
  };
  const problem = picked ? fillProblem(picked.slots, fills) : null;
  const submit = async () => {
    if (!picked || problem || working) return;
    setWorking(true);
    setMessage(null);
    try {
      const out = (await create(fromTemplateParams(companyId, scope, picked, fills, texts, title))) as { edit?: { id?: string } } | null;
      if (!out?.edit?.id) throw new Error("The video could not be created. Try again.");
      nav.navigate(`/studio-editor?edit=${encodeURIComponent(out.edit.id)}`);
    } catch (err) {
      if (alive.current) { setMessage(errorText(err)); setWorking(false); }
    }
  };

  return (
    <Modal
      open
      width={560}
      title="New from template"
      description="Starts a new video with the shape of a saved template. Pick a file for each slot and write its text."
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" disabled={working} onClick={onClose}>Cancel</Button>
          <Button type="button" data-from-template-create disabled={!picked || working || Boolean(problem)} onClick={() => void submit()}>{working ? "Creating…" : "Create video"}</Button>
        </>
      }
    >
      <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
        {rows === null ? <PageMessage message="Reading templates…" /> : null}
        {rows && rows.length === 0 && !message ? <PageMessage tone="warning" message="No templates for this client yet. Open a video in the editor and choose Save as template." /> : null}
        {rows && rows.length ? (
          <Field label="Template">
            <Select aria-label="Template" value={picked?.id ?? ""} onChange={(e) => choose(rows.find((t) => t.id === e.target.value) ?? null)}>
              <option value="">Choose a template</option>
              {rows.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.scope === "own" ? "own work" : "this client"})</option>)}
            </Select>
          </Field>
        ) : null}
        {picked ? (
          <>
            <Field label="Name of the new video">
              <Input aria-label="Name of the new video" value={title} placeholder={picked.name} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
            </Field>
            {picked.slots.map((s) => (
              <Field key={s.slot} label={`Slot ${s.slot}: ${s.accepts === "visual" ? "video or picture" : "sound"}`}>
                <Select aria-label={`Slot ${s.slot}`} value={fills[s.slot]?.id ?? ""} onChange={(e) => { const a = library.find((x) => x.id === e.target.value); setFills({ ...fills, [s.slot]: a ? { id: a.id, kind: a.kind } : undefined }); }}>
                  <option value="">Pick a file</option>
                  {fills[s.slot] && !library.some((a) => a.id === fills[s.slot]!.id) ? <option value={fills[s.slot]!.id}>This video</option> : null}
                  {library.filter((a) => SLOT_ACCEPTS[s.accepts].includes(a.kind)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </Select>
              </Field>
            ))}
            {Array.from({ length: picked.placeholders }, (_, i) => (
              <Field key={i} label={`Text ${i + 1}`}>
                <Input aria-label={`Text ${i + 1}`} value={texts[i] ?? ""} placeholder={`Text ${i + 1}`} onChange={(e) => setTexts((t) => { const n = [...t]; n[i] = e.target.value; return n; })} />
              </Field>
            ))}
            {picked.captions ? <PageMessage message="Captions are not kept in a template. Caption the new video in the editor." /> : null}
            {problem ? <PageMessage tone="warning" message={problem} /> : null}
          </>
        ) : null}
        {message ? <PageMessage tone="danger" message={message} /> : null}
      </div>
    </Modal>
  );
}
