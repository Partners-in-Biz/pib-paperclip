/**
 * Shown to a reviewer whose last run ended while its review stage was still
 * pending. It names every exit that counts: the two decisions, and a monitor
 * for a wait that ends by itself. Do not offer `blocked` here: from the active
 * participant any status other than `done` or `in_review` is recorded as "changes requested".
 */
export const REVIEW_RECOVERY_INSTRUCTION = [
  "The previous reviewer run ended while this execution-review stage was still pending.",
  "A comment is not a decision, even a PASS verdict.",
  "Submit the review decision now with one PATCH /api/issues/{id}:",
  'approve with {"status":"done","comment":"<verdict and evidence>"} (Paperclip moves the issue to its next stage, if there is one),',
  'or request changes with {"status":"in_progress","comment":"<what must change, and who must act>"}.',
  "If you cannot decide yet because a merge, CI run or deploy has not finished, keep the issue in_review and schedule an issue monitor",
  "(executionPolicy.monitor.nextCheckAt, with the policy's existing stages unchanged) before you end the run.",
  "Without a decision or a monitor, this issue moves to blocked.",
].join(" ");
