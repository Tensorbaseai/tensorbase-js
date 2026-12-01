// Signals: named events between apps.
import type { Tensorbase } from "./index.js";
import { TensorbaseError } from "./index.js";

export interface SignalState {
  name: string;
  set: boolean;
  /** Goes up on every set and clear. */
  version: number;
  value?: unknown;
  /** A Python pickle (base64), for values JSON cannot carry. */
  value_pickle?: string;
  set_at?: string;
  expires_at?: string;
}

const q = encodeURIComponent;

/**
 * An event one app sends to others: `set()` it (with an optional value and expiry), and every
 * watcher sees each set once. Watchers wait on the server; nothing polls.
 *
 *   await tb.signal("reload-model").set({ version: 7 }, { ttl: 600 });
 *   const stop = tb.signal("reload-model").watch((s) => { if (s.set) reload(s.value); });
 */
export class Signal {
  constructor(private tb: Tensorbase, public readonly name: string) {}

  static async list(tb: Tensorbase): Promise<{ name: string; set: boolean }[]> {
    const res = await tb.request<{ items: { name: string; size: number }[] }>("GET", `/v1/workspaces/${ws(tb)}/signals`);
    return res.items.map((i) => ({ name: i.name, set: i.size > 0 }));
  }

  private get path(): string {
    return `/v1/workspaces/${ws(this.tb)}/signals/${q(this.name)}`;
  }

  /** Sets the signal (again); `ttl` seconds clears it automatically. */
  async set(value?: unknown, opts: { ttl?: number } = {}): Promise<SignalState> {
    const body: Record<string, unknown> = {};
    if (value !== undefined) body.value = value;
    if (opts.ttl) body.ttl_seconds = opts.ttl;
    return this.tb.request("POST", `${this.path}:set`, body);
  }

  async clear(): Promise<SignalState> {
    return this.tb.request("POST", `${this.path}:clear`, {});
  }

  async state(): Promise<SignalState> {
    return this.tb.request("GET", this.path);
  }

  async delete(): Promise<void> {
    await this.tb.request("DELETE", this.path);
  }

  /** The state once its version passes `after` (it was set or cleared since), or after `waitSeconds`. */
  async next(after: number, waitSeconds = 55, signal?: AbortSignal): Promise<SignalState> {
    return this.tb.request("GET", `${this.path}?after_version=${after}&wait_seconds=${waitSeconds}`, undefined, signal);
  }

  /** Resolves with the value once the signal is set (at once when it is set now). */
  async wait(timeoutMs = Infinity): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    let s = await this.state();
    while (!s.set) {
      const left = deadline - Date.now();
      if (left <= 0) throw new TensorbaseError(504, "DEADLINE_EXCEEDED", `signal ${this.name} was not set in time`);
      s = await this.next(s.version, Math.max(0, Math.min(55, Math.floor(left / 1000))));
    }
    return s.value;
  }

  /**
   * Calls `handler` after every set and clear from now on (check `state.set`). Returns a
   * function that stops watching. Network errors are retried with backoff.
   */
  watch(handler: (state: SignalState) => void | Promise<void>): () => void {
    const ctl = new AbortController();
    void (async () => {
      let after = -1;
      let backoff = 1000;
      while (!ctl.signal.aborted) {
        try {
          if (after < 0) after = (await this.state()).version;
          const s = await this.next(after, 55, ctl.signal);
          backoff = 1000;
          if (s.version > after) {
            after = s.version;
            await handler(s);
          }
        } catch {
          if (ctl.signal.aborted) return;
          await new Promise((r) => setTimeout(r, backoff));
          backoff = Math.min(backoff * 2, 30_000);
        }
      }
    })();
    return () => ctl.abort();
  }
}

function ws(tb: Tensorbase): string {
  if (!tb.workspace) throw new TensorbaseError(0, "FAILED_PRECONDITION", "no workspace: set TB_WORKSPACE or pass { workspace }");
  return q(tb.workspace);
}
