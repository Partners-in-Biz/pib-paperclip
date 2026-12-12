# Changelog

## 0.7.1

- Gemini sweeper: when the `no-gemini:*` marker write fails, the stale handle stays and nothing is deleted; the next sweep retries. Before, the handle could go with no marker and the row could get a second Gemini job (PAR-17448).
- Gemini step: the tick deadline is checked again after the R2 read; under 60 s left, the row defers with no attempt, the spend reservation goes back and the pending slot is freed.
- A row marked `no-gemini` with no Deepgram key now goes `dead` with the marker's reason, the same rule as a fresh fallback (before, it threw inside Deepgram and burned attempts).
- `telephony.transcript` no longer returns the internal `costMicroUsd` and `costSettled` in `next_actions` (they stay in the database for Finance).
- No migration. Rollback: 0.7.0.

## 0.7.0

- Optional Gemini provider for call recordings (PAR-17402, plan PAR-16199 rev 4): per-company `transcriptionProvider` (`deepgram` default, `gemini`) in Telephony settings, secret `GEMINI_API_KEY`. One background `gemini-4-hydrogen` job per recording (mode M) does transcript and summary; stored with `provider = 'gemini'`, segments add `speaker` and `labelledBy`.
- Paid-tier canary, spend caps (USD 3 a month, USD 0.50 a day, 60% per company), at most 30 min / 64 MB, one new upload per tick, 20-minute job limit; a possibly charged failure falls back to Deepgram or goes `dead`.
- Finance: Gemini recordings report biller `google` with the settled cost, and no separate summary event.
- New job `gemini-sweep` (every 10 min): own uploads older than 10 min and job handles older than 30 min.
- No migration. Rollback: set `transcriptionProvider` back to `deepgram` (or reinstall 0.6.7).

## 0.6.7

- Deepgram reads the recording from R2 through a presigned GET (300 s, `src/audio-source.ts`). The stub that always threw "R2 infrastructure not yet deployed" is gone (PAR-17398).
- Media pipeline: a step can return `defer: { until, reason }`; the engine clears the lease and sets `next_attempt_at`, without counting an attempt or changing the state.
- Media pipeline: one 240 s deadline per tick, passed to steps as `deadline`. Rows not started by then are released without an attempt.
- The dead-row issue no longer says the recording "is still available on Twilio": the Twilio copy is gone and the R2 copy is kept until retention.
- No migration. Rollback: 0.6.6 (deferred rows are claimed again by the old engine).

## 0.6.6

- Finance outbox: per-row attempts and errors, failing rows are parked (migration 006, PAR-16727).
