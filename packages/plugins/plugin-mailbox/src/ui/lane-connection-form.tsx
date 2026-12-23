/**
 * Connecting a lane mailbox to its mail server, or changing that connection (PAR-22544). The password is asked every time, sent once
 * under `credentials`, and never comes back to the page.
 */
import { useEffect, useState, type FormEvent } from "react";
import { Button, Field, Input, Modal, Pill, errorText, tokens } from "@partnersinbiz/pib-plugin-ui";
import { useMailboxAction } from "./actions.js";

export interface LaneConnection {
  accountId: string;
  address: string;
  connected: boolean;
  smtpHost: string;
  imapHost: string;
  username: string;
  loginStopReason: string | null;
}

/** `edit` changes a connected mailbox; without it the form connects `connection`'s address again, or a new one. */
export interface LaneFormState {
  edit: boolean;
  connection: LaneConnection | null;
  address?: string;
}

const FORM_ID = "lane-connection-form";

export function LaneConnectionForm({ state, onClose, onSaved }: { state: LaneFormState | null; onClose: () => void; onSaved: () => void }) {
  const connect = useMailboxAction("mailbox.lane-connect");
  const edit = useMailboxAction("mailbox.lane-edit");
  const [address, setAddress] = useState("");
  const [smtpHost, setSmtpHost] = useState("");
  const [imapHost, setImapHost] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const row = state?.connection;
    setAddress(row?.address ?? state?.address ?? "");
    setSmtpHost(row?.smtpHost ?? "");
    setImapHost(row?.imapHost ?? "");
    setUsername(row?.username ?? "");
    setPassword("");
    setError("");
  }, [state]);

  const close = () => {
    if (busy) return;
    setPassword("");
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!state || busy) return;
    setBusy(true);
    setError("");
    const server = { smtpHost, imapHost, username: username.trim() || address.trim(), credentials: { password } };
    try {
      if (state.edit && state.connection) await edit({ accountId: state.connection.accountId, ...server });
      else await connect({ address, ...server });
      onSaved();
    } catch (failure) {
      setError(errorText(failure));
    }
    setPassword("");
    setBusy(false);
  };

  const fixedAddress = Boolean(state?.connection || state?.address);
  return (
    <Modal
      open={Boolean(state)}
      title={state?.edit ? "Edit connection" : "Connect a lane mailbox"}
      description={state?.edit ? "The new details are saved only after both servers accept them." : "It starts paused. Nothing is sent when you connect it."}
      onClose={close}
      footer={(
        <>
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
          <Button type="submit" form={FORM_ID} disabled={busy}>{busy ? "Checking…" : state?.edit ? "Check and save" : "Check and connect"}</Button>
        </>
      )}
    >
      <form id={FORM_ID} onSubmit={(event) => void submit(event)} style={{ display: "grid", gap: 12, minWidth: 0 }}>
        {error ? <div role="alert" style={{ fontSize: 13, color: tokens.fg, overflowWrap: "anywhere" }}><Pill size="sm" tone="bad">Not saved</Pill> {error}</div> : null}
        <Field label="Email address"><Input name="lane-address" type="email" required disabled={fixedAddress} value={address} autoComplete="off" onChange={(e) => setAddress(e.target.value)} /></Field>
        <Field label="SMTP server (port 587)"><Input name="lane-smtp" required placeholder="smtp.example.com" value={smtpHost} autoComplete="off" onChange={(e) => setSmtpHost(e.target.value)} /></Field>
        <Field label="IMAP server (port 993)"><Input name="lane-imap" required placeholder="imap.example.com" value={imapHost} autoComplete="off" onChange={(e) => setImapHost(e.target.value)} /></Field>
        <Field label="Username (empty: the email address)"><Input name="lane-username" value={username} autoComplete="off" onChange={(e) => setUsername(e.target.value)} /></Field>
        <Field label={state?.edit ? "Password (needed for every change)" : "Password"}><Input name="lane-password" type="password" required value={password} autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} /></Field>
      </form>
    </Modal>
  );
}
