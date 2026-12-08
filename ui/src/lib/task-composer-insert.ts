type ComposerInsertHandler = (markdown: string) => void;

const listenersByIssueId = new Map<string, Set<ComposerInsertHandler>>();

/**
 * Registers a task/chat composer to receive markdown insertions (e.g. Studio
 * library assets added from the Task Side Panel).
 */
export function subscribeTaskComposerInsert(
  issueId: string | null | undefined,
  handler: ComposerInsertHandler,
): () => void {
  if (!issueId) return () => {};
  let set = listenersByIssueId.get(issueId);
  if (!set) {
    set = new Set();
    listenersByIssueId.set(issueId, set);
  }
  set.add(handler);
  return () => {
    const current = listenersByIssueId.get(issueId);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) {
      listenersByIssueId.delete(issueId);
    }
  };
}

/**
 * Inserts markdown into the active composer for `issueId`. Returns true when at
 * least one mounted composer received the insertion.
 */
export function insertIntoTaskComposer(issueId: string, markdown: string): boolean {
  const set = listenersByIssueId.get(issueId);
  if (!set || set.size === 0) return false;
  for (const handler of set) {
    handler(markdown);
  }
  return true;
}
