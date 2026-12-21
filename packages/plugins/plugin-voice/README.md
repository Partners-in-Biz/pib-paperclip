# Voice

Two buttons in every Paperclip chat box (board chat, task threads, task chat), on Grok voice (xAI):

- **Mic: voice note.** Tap, talk, tap again. The recording goes to the plugin worker, which transcribes it with `grok-voice-transcribe-2.0`. The text lands in the chat box, where you check it and tap Send. Turn on "Send voice notes straight away" to skip the check.
- **New task dialog: mic only.** A Voice chip sits in the dialog's toolbar, before the … menu. The note goes into the field you last used there (title or description), the description by default. It never creates the task by itself.
- **Waveform: live talk.** A full-screen two-way call you can interrupt. The voice can read the task on screen, say what is waiting on you, find tasks, list agents, post a message to a task's agent and create a task. Changes need a spoken yes: it reads the message back first. When an agent replies on a task you posted to, the reply is read out.

## How it works

- The xAI key is a Paperclip secret in the plugin settings, so it never leaves the server. For live talk, the worker mints a five-minute client secret (`POST /v1/realtime/client_secrets`). The browser opens `wss://api.x.ai/v1/realtime` with it, as the `xai-client-secret.<token>` subprotocol, and streams 24 kHz PCM16 both ways as binary frames.
- The live tools run in the browser against Paperclip's own `/api` using the person's session. The voice can do only what that person can do, and every change is logged as theirs.
- The host has no composer slot. One `appShellOverlay` mount watches the page and places the buttons in front of each composer's Send button, found by the host's stable `data-testid`s (`chat-composer`, `issue-chat-composer`, `task-chat-composer-actions`). If a host release renames them, the buttons do not appear. Nothing else breaks.
- Only signed-in people can use it. Agent runs are refused.

## Settings (per company)

| Field | Default | Notes |
|---|---|---|
| xAI API key | (none) | Secret ref. Nothing shows until it is saved. |
| Live voice | `eve` | Any Grok voice id or custom voice id. |
| Language | `en` | Transcription language and number formatting. Empty means auto-detect. |
| Words to listen for | `PiB, Paperclip, SEO, Partners in Biz` | Agent names are added automatically. |
| Send voice notes straight away | off | |
| Live voice | on | Hides the waveform when off. |
| Live voice engine | `grok` | `gemini` runs the waveform call on Gemini Live (0.3.0, below). |
| Gemini live thinking level | `LOW` | MINIMAL, LOW, MEDIUM or HIGH. An agent's Voice tab can override it. |
| Allow screen share in live voice | off | Gemini Live only. See the privacy note below. |

## Limits

- Voice notes: up to 10 minutes, recorded at 48 kbps (the upload cap is 7 MB).
- Live talk hangs up after 4 quiet minutes.
- It needs HTTPS and microphone permission for the Paperclip site.

## Per-agent voice

In a live call, the header has a voice picker for the agent you are talking to (the chat page's agent, else the CEO). It lists the built-in Grok voices (eve, ara, rex, sal, leo; see https://docs.x.ai/docs/guides/voice/agent) and takes effect on the next call. "Company default" clears it and uses the `Live voice` setting. The choice is stored in plugin state on the agent; unknown ids are refused by the worker and fall back to the company voice.

## Who may use it (access stage A)

Version 0.1.11 (PAR-12678): every action goes through the kit's access guard with the table in `src/access-table.ts`. `transcribe` and `live-session` need `voice.use` create; `set-agent-voice` needs `voice.settings` edit. Owners and admins always pass. No preset but Full access holds a voice permission, so a limited person gets the mic only when an owner turns `voice.use` on for him in Setup, under People. The overlay asks `access.me` first: without `voice.use` there is no mic and no waveform in any chat box. The two data handlers (`status`, `agent-voice`) carry no caller and stay as they are until stage C. With the company's access switch off (every company today) the guard is a pass-through. No migration, no capability change.

## Direct voice (0.2.0)

Direct voice lets you talk straight to the agent: you speak, the words go to the agent as an ordinary chat message (or, on an open task, as your comment on that task; see 0.2.9 below), and the agent's own reply is spoken back in its own voice. The older live call (a separate voice model that relays messages) stays as "Classic".

- **Engines.** Grok (xAI text-to-speech, 28 built-in voices) needs only the xAI key. Gemini (30 prebuilt voices, plus a short style line such as "calm and warm") needs the optional Gemini key in Voice settings. Until it is saved, Gemini controls stay hidden. "Default direct voice" in Voice settings sets the engine for a person who has not picked one.
- **Per-agent voice.** The agent page has a **Voice** tab: pick the Grok voice, and once Gemini is set up the Gemini voice and style. **Play sample** speaks "Hi, I'm <agent name>." with the saved voice, so save first. A voice left on "Company default" uses the Voice settings. The choice is plugin state on the agent (`voice-profile`); the Grok voice is also kept in the old `voice` key, so a rollback keeps it.
- **Per-person mode.** Each person's mode (direct with Grok or Gemini, or classic) is saved for that person alone, by the actor, never by a param.
- **`local_trusted` is one shared choice.** In a `local_trusted` instance there is one board user and no sign-in, so every browser shares that one person's mode and the agent voices. Set it once.
- **Access.** `speak`, `get-my-voice-mode` and `set-my-voice-mode` need `voice.use` create; `set-agent-voice-profile` needs `voice.settings` edit. The Voice tab opens for a person with either.
- **Limits.** Spoken text is capped per piece and per person per day; provider trouble answers an error the panel shows or falls back from, with no retries.
- **Turn outcomes and "One moment" (0.2.5).** Each turn row in the saved "Turn timing" gets one `outcome` (`voiced` needs sound out, `playAt`). Every miss (`no_reply`, `voice_failed`, `sound_blocked`, `hung_up_voicing`, `talked_over`, `not_sent`, `not_heard`) writes one note starting `Turn <n>:`. If no reply audio has started 4 s after the end of speech, a bundled "One moment" clip plays once (no provider call, never posted). The worker returns `providerMs` from transcribe and speak, so the table splits `stt.provider`, `stt.rest` and `tts.provider`. A call opened on an agent chat page saves its transcript to that chat.
- **Voice on a task posts on the task (0.2.9).** A call opened on a task whose status is `todo`, `in_progress` or `in_review`, and whose assignee is an active agent, posts each turn on the task as your comment (words plus `_Sent by voice: reply in short spoken sentences._`), and the header says so. Any other task (done, cancelled, blocked, backlog, a person or inactive assignee) uses your chat with the agent, as before, because a person's comment reopens a done or blocked task. The task is re-read before each turn: a status change sends the turn to the chat with a `Turn <n>:` note, a reassignment follows the new agent, and a refused post (403, 404, 409, 422) goes to the chat once. On the task, only a comment from a run that one of the call's turns woke is a reply (`GET /issues/:id/runs?runIds=`, read once per run); one run answering several turns marks the earlier ones `answered_together`. Chat turns after the first carry `(About PAR-x.)`. A task call saves only the transcript document on the task, no recap comment. With no engine saved anywhere, Direct starts on Grok (`DIRECT_DEFAULT_ENGINE`; measured faster, `tts` p50 1.01 s vs Gemini 4.50 s) unless a Gemini choice is saved.
- **Rollback to 0.1.x.** New settings keys (`geminiApiKey`, `geminiVoice`, `defaultProvider`) are ignored by older workers; the Grok settings read the same (`tests/rollback-config.spec.ts`). The `ui.detailTab.register` capability is new in 0.2.0, so deploy it stop-first.
- **Finance estimates (0.3.1).** Each Gemini Live slice (debit, and a credit when released), each Grok realtime pass (one upper-bound debit, 300 s) and each successful `speak` writes one `estimated` row to the finance ledger with `ctx.finance.recordEvent`; a failed write is logged and never fails the voice action. The `finance.events.create` capability is new, so deploy stop-first, with core PAR-16288 live first. Rollback is the previous version (no flag); rows already written stay.

## Live conversation (0.3.3, PAR-16828)

- **Rich agent identity, approvals, show-on-screen & hands-free stop (0.5.0).** The call-start briefing includes the specific agent's title and remit (`capabilities`), active teammates, pending approvals waiting on you, and the current task summary when opened on a task. Gemini Live also gets a locked `open_in_app` tool to pull a task, chat, or view onto the open screen above the waveform bar while talking, and strict whole-utterance stop phrases (`"goodbye"`, `"hang up"`, `"end call"`) close the call hands-free.
- **Recap counts hand-offs, no "I cannot", late replies (0.5.1, PAR-16925).** The call recap lists every `post_to_agent` hand-off instead of "No messages posted". The Gemini prompt never says what it cannot do: it says "I'll pass that to" the agent and calls `post_to_agent`. A reply that lands after the call ended is offered to play on the next call (tested end to end).
- **Inline composer waveform (0.4.0).** Starting live voice replaces **only** the chat/task composer box with a live audio-waveform bar so the entire chat thread and workspace stay visible and interactive while you talk (anything the agent shows appears right above the bar). Navigating away mid-call docks it as a compact floating bottom pill without dropping audio.
- **First-person conversation & live activity (0.4.0).** Gemini Live speaks in first person as the agent itself (no switchboard *"passed that on"* phrasing), receives full findings up to 2,400 chars so it talks back the answer aloud, receives agent replies immediately over Paperclip's live-events WebSocket (`ReplyFeed`) instead of waiting for a 10 s poll, and streams live sanitized run/tool activity (`heartbeat.run.status` / `heartbeat.run.event`) into both the waveform bar status and quiet `turnComplete: false` voice context.
- **Default and labels.** Where live calls are on, a person who has not picked a mode starts in the live call, the first option: **Conversation (Gemini Live)** with `liveProvider` gemini, else **Conversation (Grok live)** (0.5.7, PAR-21697; before, live on Grok meant Direct). With live off they start in Direct. The other two read "Agent reads its answer, Gemini voice / Grok voice (slower)". A saved pick still wins.
- **Direct always answers aloud (0.5.7, PAR-21697).** "One moment" waits for speech-to-text text and never plays twice without a reply after it. Real speech that comes back empty is transcribed once more, then "Sorry, I didn't catch that" is said. A reply no engine will voice gets "Voice budget reached, I'll answer in the chat." (a cap or daily limit) or a plain can't-read line, in the browser's own voice.
- **Gemini answers by itself.** At call start the browser reads, with the person's own session and under one 2.5 s deadline: their name, their open items (assigned to them: count by priority, top 7), the last 10 comments of the agent's chat, and today's date and time in their zone. That briefing (at most 8,000 characters) goes into the system instruction with spoken-style rules. The calendar is not read yet: connector tools need an agent run, so the voice looks up calendar questions via the agent.
- **Hand-off.** What the person says is not posted. Gemini calls `post_to_agent(text)` for real work; the browser answers it at once and posts the text as the person's comment in the agent's chat. When the agent's reply comment lands, `ReplyFeed` pushes it immediately to Gemini as an `[Update]` (never while the person is talking) so it speaks back the findings aloud.
- **Grok.** A call that runs on or moves to Grok uses the relay prompt and posts every utterance, as before.
- **Transcript.** The live transcript stamps the engine that spoke (`Stamp: engine Gemini Live (models/gemini-4-live)`) and a line with turns, turns answered within 2 s, p50 and max first audio, and hand-offs.

## Gemini Live (0.3.0)

The waveform call can run on Google Gemini Live (`models/gemini-4-live`) instead of Grok. Plan: PAR-16196.

- **Providers.** "Live voice engine" picks the engine; it stays `grok` until set. Gemini needs the Gemini key. On any Gemini trouble (no key, budget used up, a failed mint, a socket that fails before the first audio) the call runs on Grok, with a one-line note that says why. Grok Live, Grok and Gemini voice notes, and both direct voices are unchanged.
- **How it connects.** The worker mints a one-use Gemini token per 5-minute slice (`v1beta/auth_tokens`) that locks the model, voice, thinking level, transcription, a capped context (8,000 tokens, cut back to 5,000), proactivity and one tool, `post_to_agent`. The browser sends only its system text and the resume handle. A longer call renews at the next turn boundary and resumes with the handle; the handle stays in browser memory only.
- **Per agent.** The agent's Voice tab sets its Live voice (Google's preset list, cached 24 h) and thinking level.

### Budget counter

- One counter for the whole instance: USD 2 a UTC day and USD 10 a UTC month (plugin state `live-spend`; raised from USD 1 / USD 5 in 0.3.3, lowered by PAR-17829 T1 in 0.5.5). Each slice reserves its cost up front: 5 minutes at USD 0.023 audio + thinking (LOW 0.003) + a worst-case context term of USD 0.096 a minute, so USD 0.61 a slice at LOW (3 slices, 15 minutes, a day; 16 slices a month), plus USD 0.004 a minute (0.02 a slice) when the company allows screen share. Over a cap, the call runs on Grok.
- Gemini TTS has its own counter (0.5.6, PAR-17829 T3): USD 1 a UTC month and USD 0.10 a UTC day, plugin state `tts-spend`. A Gemini speak reserves `characters x 20` micro-USD before the request and settles the same figure; over a cap there is no Gemini request and the panel uses xAI TTS, as after any Gemini error.
- **Its limits.** It counts reserved slices at nominal rates; it is not a hard cap and does not read Google's bill. Someone who sends audio faster than real time, or more frames, can spend more than it counts inside one slice. Unused minutes are not refunded. The real backstops are Google's spend cap on the project and the Cloud Billing budget alert; Google's invoice is the true figure. Raising a cap is a money decision for PiB.

### Screen share (privacy)

- Off by default ("Allow screen share in live voice"). When on, a Gemini Live call shows a **Share screen** button next to Mute. It is off at the start of every call and stops when the call ends or moves to Grok. Screen only: no camera, no screen audio.
- While it is on, the panel shows a **Sharing screen** pill, and at most one JPEG picture a second (longest edge 1,024 px; an unchanged screen at most every 5 s) of the screen, window or tab you picked goes to Google, so the voice can comment on what it sees without being asked. Pictures are not stored by Paperclip; they sit in the call's capped context at Google like the audio. What the voice says about them lands in the call transcript.
- If the browser refuses or you stop sharing from the browser's own bar, sharing turns off with a note and the call goes on.
- **Rollback.** Set "Live voice engine" to `grok` (no deploy). A 0.2.11 worker ignores the new settings keys.
