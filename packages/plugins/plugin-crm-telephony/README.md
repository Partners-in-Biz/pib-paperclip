# CRM Telephony

Paperclip plugin `partnersinbiz.crm-telephony`. Version 0.7.0 (optional Gemini provider for call transcription and summary, off by default; PAR-17402). Changes per version: `CHANGELOG.md`.

Voice calls, SMS, and WhatsApp messaging integrated with CRM contacts. Secrets are managed exclusively through Paperclip's secrets system; they are never logged or persisted in plain text.

## Numbers (0.5.0)

The company's Twilio numbers are a list under **Numbers** on the Telephony settings page, not fixed secret names. Each entry: the E.164 number, a label ("PiB Cape Town", "US sales"), the regions it serves as country calling codes (27, 1, 44; a few ISO codes like ZA and US are accepted and converted), what it is for (voice, SMS, WhatsApp), enabled, and one default. A call or message to a lead uses the enabled number whose region matches the lead's calling code (longest match), else the default; with no match and no default it refuses with a message that names the settings page. The WhatsApp sender comes from the same list (purpose WhatsApp), falling back to the old "WhatsApp from" setting.

Migration: while a company has saved no numbers, the list is seeded once per read from the old secrets `TWILIO_ZA_NUMBER` (+27, voice and SMS, default), `TWILIO_US_NUMBER` (+1) and `TWILIO_WHATSAPP_FROM` (WhatsApp), and the Voice calling block says so. Press Save once on the Numbers section to keep them; after that the secrets are no longer read. The two number pickers were removed from the plugin's Configuration page.

## Calling from the browser (0.4.0)

The Dialer page (`/<company>/dialer?to=+27…&contactId=…`) places a real call through Twilio Voice:

1. The page asks the worker for a Twilio access token (`voice-token`, signed-in users on the **Voice user IDs** list only) and registers a Twilio `Device` with the user's id as identity.
2. The page calls `voice-dial`. The worker checks the company's calling hours, US calling hours (TCPA) for +1 numbers, the daily call cap, picks the caller ID from the Numbers list (the lead's region, else the default), finds the CRM contact that owns the number, writes the `tel_calls` row, and asks Twilio's REST API to ring the browser (`client:<user id>`) with inline TwiML that dials the contact from that caller ID.
3. Twilio rings the browser; the page accepts that leg, the contact's phone rings, and the page shows connecting, ringing, in call (with a timer and a hang-up button) and the outcome.
4. Twilio posts status callbacks to the `call-status` webhook for both legs. The worker updates the row (ringing, answered, busy, no answer, completed, duration) and, when the call ends, emits `call.noted` with a one-line summary and the duration, so the CRM logs a call activity on the contact and the sales desk counts it. When recording is on and R2 storage is filled in, the TwiML records from answer and the `recording-status` webhook feeds the media pipeline.

Why REST and not a TwiML app: the Paperclip host answers every plugin webhook with its own JSON body, so a plugin cannot return TwiML. The `voice-twiml` endpoint stays declared; a request there is verified and logged with a warning. `TWILIO_TWIML_APP_SID` is therefore optional.

### Setup (once per company)

1. **Company secrets** (Settings → Secrets): add `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY_SID` and `TWILIO_API_KEY_SECRET` (Twilio console → Account → API keys & tokens → Create API key, Standard). The names are a convention; what matters is step 2.
2. **Plugin configuration** (Settings → Plugins → CRM Telephony → Configuration → Credentials): pick the secret for each field and save. This is the only way the host lets a plugin read a secret: it stores a secret reference at `secrets.<NAME>` with a binding, and `src/secrets.ts` resolves every credential through it. A bare secret name is refused by the host, so a secret that exists but is not picked here reads as Missing.
3. **Telephony settings** (the plugin's own page): add the company's Twilio numbers under **Numbers** (number, label, regions, purposes, one default), set the **Public base URL** (the address Twilio can reach, for example `https://paperclip.partnersinbiz.online`), add the user ids who may call under **Voice user IDs**, and save. The **Voice calling** block at the top lists what is still missing and the webhook addresses.

Nothing has to be pasted into the Twilio console: status and recording callbacks are set on each call. No TwiML app is needed.

### Tables

`tel_calls` holds one row per call (parent call SID, direction, from, to, status, started/answered/ended, duration, recorded). `tel_audit` records `voice.dial`, `voice.dial.blocked` (reason: outside_allowed_hours, outside_us_calling_hours, cap_reached, unsupported_region, caller_id_not_configured) and `voice.dial.failed`.

## Media pipeline (0.6.7)

A recording moves `received` (copied to R2) → `downloaded` (R2 copy verified, Twilio copy deleted) → `twilio_deleted` → `transcribed` (Deepgram) → `summarised` → `noted`. The `media-pipeline` job runs it.

- **Audio source.** Deepgram fetches the R2 copy through a presigned GET valid for 300 s (`src/audio-source.ts`, same signing as playback). The Twilio copy is already gone at that point.
- **Defer.** A step may return `defer: { until, reason }`. The engine clears the lease and sets `next_attempt_at = until`; `attempts`, `state` and `last_error` stay as they are.
- **Tick deadline.** One tick runs for at most 240 s. Steps get the deadline as `deadline` in their context; the engine checks it before each row and releases a row it does not start (lease cleared, no attempt counted), so the next tick picks it up.
- **Dead rows.** The issue for a dead row says the Twilio copy is gone and the R2 copy is kept until the company's retention period ends (or, with no R2 copy, that Twilio was not deleted).

### What changes on deploy (0.6.6 → 0.6.7)

- Deepgram now runs for a company with recording on, R2 filled in and a Deepgram key. Before, the transcribe step always failed ("R2 infrastructure not yet deployed").
- No company has a real recorded call yet (PAR-16461), so nothing is transcribed or charged on deploy.
- No migration.
- Rollback: roll back to 0.6.6. Deferred rows are picked up again by the old engine, whose claim already filters on `next_attempt_at <= now()`; the transcribe step goes back to failing.

## Gemini provider (0.7.0)

Per company, Telephony settings → Features → Transcription: `deepgram` (default for everyone) or `gemini`. With `gemini`, one background `gemini-4-hydrogen` call (thinking low, JSON schema) transcribes and summarises a recording; the summary step and its Anthropic call are skipped. Code: `src/gemini-transcribe.ts`, kit `gemini-files.ts` and `gemini-spend.ts` (PAR-16199 plan rev 4).

- **Key.** Plugins → CRM Telephony → Configuration → Credentials → `GEMINI_API_KEY` (a billed key). Before any audio goes out, a 1-token `gemini-4-neon` call must answer 200 (paid-tier canary, cached 1 h); otherwise rows wait an hour.
- **What Gemini takes.** Recordings of at most 30 minutes and 64 MB. Longer ones go to Deepgram when the company has its key, else they wait ("too long for Gemini"). At most one new upload per media-pipeline tick.
- **Flow.** Tick 1: canary, spend reserved, a slot in instance state `gemini-pending` (at most 20), the R2 WAV uploaded once (Files API, mode M: the model labels agent and contact from the voices), the job started, its handle saved, the row deferred 60 s. Later ticks read the job: running defers 60 s; done stores the transcript (`provider = 'gemini'`; segments keep `channel` and add `speaker` and `labelledBy: "model"`), deletes the job and the file, settles the spend and moves the row to `summarised`.
- **Failures.** A failed job, or one still running after 20 minutes, may have been charged: it is never retried on Gemini. The row falls back to Deepgram when the company has its key, else it goes `dead`. A refusal Google did not bill retries once. A cap hit, a failed canary or a throwing read (setting, key, spend state, job read) defers the row without a call or an attempt; every request stops 20 s before the tick deadline, and under 60 s left the row defers.
- **Caps.** USD 3 a UTC month and USD 0.50 a UTC day for this plugin on this instance; one company at most 60% of the day. Each call reserves its worst case first (input 5,000 + 1,800 tokens per minute, `maxOutputTokens` 4,000 + 700 per minute: about USD 0.28 for 30 minutes) and settles to the reported usage.
- **Finance.** One event per recording: biller `google` with the settled cost (`estimated: false`; `true` when Google reported no usage). No separate summary event.
- **Cleanup.** Job `gemini-sweep` (every 10 minutes), per company with that company's key: deletes this plugin's uploads older than 10 minutes, and every `gemini-pending` handle older than 30 minutes (job and file); that recording then goes to Deepgram. A handle is removed only when Google confirms both deletes (it is the only way to find a stored job); after a failed delete it stays and the next run tries again.
- **Rollback:** set `transcriptionProvider` back to `deepgram`. A job already started for a row is left to the sweeper (deleted within 30 minutes); its reservation stays counted.

### What changes on deploy (0.6.7 → 0.7.0)

- Nothing for any company until its owner picks `gemini`. No migration.
- New secret field `GEMINI_API_KEY` and new job `gemini-sweep` (no new capability).

## Build and test

```
corepack pnpm typecheck && corepack pnpm test && corepack pnpm build
```

The `*.pg.spec.ts` tests start an embedded Postgres and skip where it cannot run.
