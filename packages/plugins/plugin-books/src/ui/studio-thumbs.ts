/**
 * Thumbnails by asset id for the Studio picker and the cover, reference and headshot slots (PAR-20665 plan (b), T4a).
 *
 * - One batched `studio.asset-urls` call per flush, at most 24 ids (the bridge limit), only for ids a card has asked for.
 * - A link is kept until 60 s before it expires (Studio signs for 300 s), then asked for again.
 * - When Studio does not answer (or refuses the call), the store is `down`: cards show placeholders and no more
 *   calls are made until `retry()`.
 * - Ids Studio will not sign (`wrong_client`, `not_found`) stay placeholders and are not asked for again.
 */
import { useEffect, useRef, useState } from "react";

export const THUMB_MAX_IDS = 24;
/** What Studio signs for (`STUDIO_BRIDGE_URL_TTL_SEC`). */
export const THUMB_TTL_MS = 300_000;
export const THUMB_REFRESH_BEFORE_MS = 60_000;
const FLUSH_DELAY_MS = 40;

export interface ThumbAnswer {
  urls: Record<string, string>;
  refused?: Array<{ id: string; reason: string }>;
}
export type ThumbFetch = (ids: string[]) => Promise<ThumbAnswer>;
export type ThumbSnapshot = { urls: Readonly<Record<string, string>>; down: boolean; error: string; loading: boolean };

export interface ThumbStoreOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export class ThumbStore {
  private readonly entries = new Map<string, { url: string; expiresAt: number }>();
  private readonly refused = new Set<string>();
  private readonly wanted = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private timer: unknown = null;
  private down = false;
  private error = "";
  private snap: ThumbSnapshot = { urls: {}, down: false, error: "", loading: false };
  fetchUrls: ThumbFetch;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(fetchUrls: ThumbFetch, opts: ThumbStoreOptions = {}) {
    this.fetchUrls = fetchUrls;
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  }

  private fresh(id: string): boolean {
    const e = this.entries.get(id);
    return Boolean(e) && this.now() < e!.expiresAt - THUMB_REFRESH_BEFORE_MS;
  }

  private publish() {
    const urls: Record<string, string> = {};
    for (const [id, e] of this.entries) if (this.fresh(id)) urls[id] = e.url;
    this.snap = { urls, down: this.down, error: this.error, loading: this.inFlight.size > 0 || this.wanted.size > 0 };
    for (const l of this.listeners) l();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = (): ThumbSnapshot => this.snap;

  /** Cards that scrolled into view name their ids here. Calls are batched into the next flush. */
  want(ids: string[]) {
    if (this.down) return;
    let added = false;
    for (const id of ids) {
      if (!id || this.refused.has(id) || this.inFlight.has(id) || this.fresh(id) || this.wanted.has(id)) continue;
      this.wanted.add(id);
      added = true;
    }
    if (added && this.timer === null) this.timer = this.setTimer(() => { this.timer = null; void this.flush(); }, FLUSH_DELAY_MS);
    if (added) this.publish();
  }

  async flush(): Promise<void> {
    if (this.down || this.wanted.size === 0) return;
    const batch = [...this.wanted].slice(0, THUMB_MAX_IDS);
    for (const id of batch) { this.wanted.delete(id); this.inFlight.add(id); }
    this.publish();
    try {
      const answer = await this.fetchUrls(batch);
      const at = this.now();
      for (const id of batch) {
        const url = answer.urls?.[id];
        if (typeof url === "string" && url) this.entries.set(id, { url, expiresAt: at + THUMB_TTL_MS });
        else this.refused.add(id);
      }
      for (const r of answer.refused ?? []) this.refused.add(r.id);
    } catch (e) {
      this.down = true;
      this.error = e instanceof Error ? e.message : String(e);
      this.wanted.clear();
    } finally {
      for (const id of batch) this.inFlight.delete(id);
    }
    this.publish();
    // Ids past the first 24 go in the next call, so the rate stays one call per flush.
    if (!this.down && this.wanted.size > 0 && this.timer === null) this.timer = this.setTimer(() => { this.timer = null; void this.flush(); }, FLUSH_DELAY_MS);
  }

  /** The Retry button: forget the failure and ask again for what cards need. */
  retry(ids: string[] = []) {
    this.down = false;
    this.error = "";
    this.publish();
    this.want(ids);
  }
}

const stores = new Map<string, ThumbStore>();

/** One store per scope (a book, a pen name or a client), shared by every slot and the picker on the page. */
export function thumbStoreFor(scopeKey: string, fetchUrls: ThumbFetch): ThumbStore {
  let store = stores.get(scopeKey);
  if (!store) { store = new ThumbStore(fetchUrls); stores.set(scopeKey, store); }
  store.fetchUrls = fetchUrls;
  return store;
}

/** For tests: forget every shared store. */
export function resetThumbStores() { stores.clear(); }

/** Thumbnails for `ids` (ask only for the ones in `visible`, default all). */
export function useStudioThumbs(scopeKey: string, fetchUrls: ThumbFetch, ids: string[], visible?: ReadonlySet<string>) {
  const latest = useRef(fetchUrls);
  latest.current = fetchUrls;
  const store = thumbStoreFor(scopeKey, (batch) => latest.current(batch));
  const [snap, setSnap] = useState(store.getSnapshot());
  useEffect(() => {
    setSnap(store.getSnapshot());
    return store.subscribe(() => setSnap(store.getSnapshot()));
  }, [store]);
  const key = ids.filter((id) => !visible || visible.has(id)).join(",");
  useEffect(() => { if (key) store.want(key.split(",")); }, [store, key, snap.urls]);
  // A link close to expiry is asked for again while the card is still on screen.
  useEffect(() => {
    if (!key) return;
    const t = setInterval(() => store.want(key.split(",")), 30_000);
    return () => clearInterval(t);
  }, [store, key]);
  return { ...snap, retry: () => store.retry(key ? key.split(",") : []) };
}
