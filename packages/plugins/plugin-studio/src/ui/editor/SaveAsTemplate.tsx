/**
 * "Save as template" (PAR-10190, D6e2): the editor's button. Names the template and files it under own work or the
 * edit's client; the worker takes every file and every word out (slots and numbered placeholders), which the dialog says.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useHostContext } from "@paperclipai/plugin-sdk/ui";
import { Button, errorText, Field, Input, Modal, PageMessage, Select } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "../action.js";
import { MAX_NAME, nameProblem, scopeChoices, scopeOf } from "../edit-template.js";
import type { EditorStore } from "./editor-store.js";

export function SaveAsTemplateButton({ store }: { store: EditorStore }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" data-template-save-open onClick={() => setOpen(true)}>Save as template</Button>
      {open ? <SaveAsTemplateDialog store={store} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

export function SaveAsTemplateDialog({ store, onClose }: { store: EditorStore; onClose: () => void }) {
  const { edit } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const companyId = useHostContext().companyId ?? "";
  const save = useStudioAction("video-edit-template-save");
  const editScope = scopeOf((edit as { client?: { kind?: string | null; id?: string | null } | null } | null)?.client);
  const choices = scopeChoices(editScope);
  const [name, setName] = useState(edit?.title ?? "");
  const [scope, setScope] = useState(choices[0].value);
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ slots: number; placeholders: number } | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const problem = nameProblem(name);
  const submit = async () => {
    if (!edit || problem || working) return;
    setWorking(true);
    setMessage(null);
    try {
      const out = (await save({ companyId, editId: edit.id, name: name.trim(), scope })) as { template?: { slots?: unknown; placeholders?: unknown } } | null;
      if (!out?.template) throw new Error("Studio sent an answer this page can't read. Check the template list before saving again.");
      if (alive.current) setSaved({ slots: Array.isArray(out.template.slots) ? out.template.slots.length : Number(out.template.slots) || 0, placeholders: Number(out.template.placeholders) || 0 });
    } catch (err) {
      if (alive.current) setMessage(errorText(err));
    } finally {
      if (alive.current) setWorking(false);
    }
  };

  return (
    <Modal
      open
      width={480}
      title="Save as template"
      description="Keeps the shape of this video: timing, cuts, looks, effects and stickers. Its files become empty slots and its words numbered placeholders; captions are not kept."
      onClose={onClose}
      footer={
        <>
          <Button type="button" variant="secondary" disabled={working} onClick={onClose}>{saved ? "Close" : "Cancel"}</Button>
          {saved ? null : <Button type="button" data-template-save disabled={working || Boolean(problem)} onClick={() => void submit()}>{working ? "Saving…" : "Save template"}</Button>}
        </>
      }
    >
      <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
        {saved ? (
          <PageMessage tone="success" message={`Saved "${name.trim()}" with ${saved.slots} file slot${saved.slots === 1 ? "" : "s"} and ${saved.placeholders} text placeholder${saved.placeholders === 1 ? "" : "s"}. Start a video from it in the Library.`} />
        ) : (
          <>
            <Field label="Template name">
              <Input aria-label="Template name" value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} />
            </Field>
            {name && problem ? <PageMessage tone="warning" message={problem} /> : null}
            <Field label="Who can use it">
              <Select aria-label="Who can use it" value={scope} onChange={(e) => setScope(e.target.value)}>
                {choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </Select>
            </Field>
          </>
        )}
        {message ? <PageMessage tone="danger" message={message} /> : null}
      </div>
    </Modal>
  );
}
