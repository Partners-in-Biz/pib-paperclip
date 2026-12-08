# Changelog

## 0.6.7

- Deepgram reads the recording from R2 through a presigned GET (300 s, `src/audio-source.ts`). The stub that always threw "R2 infrastructure not yet deployed" is gone (PAR-17398).
- Media pipeline: a step can return `defer: { until, reason }`; the engine clears the lease and sets `next_attempt_at`, without counting an attempt or changing the state.
- Media pipeline: one 240 s deadline per tick, passed to steps as `deadline`. Rows not started by then are released without an attempt.
- The dead-row issue no longer says the recording "is still available on Twilio": the Twilio copy is gone and the R2 copy is kept until retention.
- No migration. Rollback: 0.6.6 (deferred rows are claimed again by the old engine).

## 0.6.6

- Finance outbox: per-row attempts and errors, failing rows are parked (migration 006, PAR-16727).
