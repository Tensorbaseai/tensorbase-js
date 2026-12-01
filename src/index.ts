/**
 * Tensorbase TypeScript SDK (Node 20+, Deno, Bun, browsers, edge workers).
 *
 *   const tb = new Tensorbase({ apiKey: process.env.TB_API_KEY, workspace: "acme" });
 *   const square = tb.fn("hello", "square");
 *   await square.remote(7);              // 49
 *   await square.map([1, 2, 3]);         // [1, 4, 9]
 *   const task = await tb.fn("hello", "total").spawn(1000);
 *   await task.result();
 */

export interface Options {
  /** Default: TB_API_URL or https://gateway.tensorbase.ai */
  apiUrl?: string;
  /** A workspace API key (tbk_…) or a TensorId access token. */
  apiKey?: string;
  /** Workspace slug or id. */
  workspace?: string;
  fetch?: typeof fetch;
}

export class TensorbaseError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(`${code} (${status}): ${message}`);
  }
}

/** A problem with one field of a call's input (or a function's output), from inputs/outputs schemas. */
export interface ValidationDetail {
  loc: string;
  msg: string;
}

export class RemoteError extends Error {
  /** For `ValidationError` (inputs/outputs schemas): the problems by field. */
  public details: ValidationDetail[];
  constructor(public type: string, message: string, public traceback = "", details?: ValidationDetail[] | null) {
    super(`${type}: ${message}`);
    this.details = details ?? [];
  }
}

type CallError = { type?: string; message?: string; traceback?: string; details?: ValidationDetail[] };

export interface Invocation {
  id: string;
  status: "succeeded" | "failed" | "timed_out";
  result: unknown;
  error: CallError | null;
  duration_ms: number;
  cold_start: boolean;
}

export interface TaskData {
  id: string;
  deployment_id: string;
  status: "pending" | "running" | "succeeded" | "failed" | "retrying" | "cancelled" | "timed_out";
  attempt: number;
  result: unknown;
  error: CallError | null;
  created_at: string;
  /** Receives a signed POST when the task finishes (verify it with verifyWebhook). */
  callback_url?: string | null;
}

export interface LogLine {
  t: string;
  resource: string;
  container_id: string | null;
  stream: "stdout" | "stderr" | "system";
  line: string;
}

const env = (k: string): string | undefined =>
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env?.[k];

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

export class Tensorbase {
  readonly apiUrl: string;
  readonly workspace: string;
  private apiKey: string;
  private f: typeof fetch;

  constructor(opts: Options = {}) {
    this.apiUrl = (opts.apiUrl ?? env("TB_API_URL") ?? "https://gateway.tensorbase.ai").replace(/\/+$/, "");
    this.apiKey = opts.apiKey ?? env("TB_API_KEY") ?? env("TB_TOKEN") ?? "";
    this.workspace = opts.workspace ?? env("TB_WORKSPACE") ?? "";
    this.f = opts.fetch ?? fetch.bind(globalThis);
  }

  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await this.f(this.apiUrl + path, {
      method,
      signal,
      headers: {
        accept: "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      try {
        const e = JSON.parse(text).error;
        throw new TensorbaseError(e.status ?? res.status, e.code ?? "UNKNOWN", e.message ?? text);
      } catch (err) {
        if (err instanceof TensorbaseError) throw err;
        throw new TensorbaseError(res.status, "HTTP_ERROR", text.slice(0, 500));
      }
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** An authenticated request that returns the raw response (files, screenshots). */
  async fetchRaw(path: string, init: RequestInit = {}): Promise<Response> {
    return this.f(this.apiUrl + path, {
      ...init,
      headers: { ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}), ...(init.headers as Record<string, string>) },
    });
  }

  /** A named signal: an event one app sends to others (see Signal). */
  signal(name: string): Signal {
    return new Signal(this, name);
  }

  readonly signals = {
    list: () => Signal.list(this),
  };

  /** A workspace volume by name (or `vol_` id). */
  volume(name: string): Volume {
    return new Volume(this, name);
  }

  readonly volumes = {
    create: (name: string, existOk = true) => Volume.create(this, name, existOk),
    list: () => Volume.list(this),
  };

  readonly sandboxes = {
    create: (opts?: SandboxOptions) => Sandbox.create(this, opts),
    get: (id: string) => Sandbox.get(this, id),
    list: () => Sandbox.list(this),
  };

  readonly desktops = {
    create: (opts?: DesktopOptions) => Desktop.create(this, opts),
    get: (id: string) => Desktop.get(this, id),
    list: () => Desktop.list(this),
  };

  /** A handle on a deployed function: `fn("app", "name")` or `fn("dep_…")`. */
  fn(appOrDeployment: string, name?: string): RemoteFunction {
    return new RemoteFunction(this, appOrDeployment, name);
  }

  async me(): Promise<Record<string, unknown>> {
    return this.request("GET", "/v1/me");
  }

  async task(id: string, waitSeconds = 0): Promise<Task> {
    const q = waitSeconds > 0 ? `?wait_seconds=${Math.min(60, waitSeconds)}` : "";
    return new Task(this, await this.request<TaskData>("GET", `/v1/tasks/${id}${q}`));
  }

  /** Follows a resource's logs (dep_…, ctr_…, tsk_…, img_…) until the signal aborts. */
  async *logs(resource: string, opts: { since?: Date; signal?: AbortSignal } = {}): AsyncGenerator<LogLine> {
    const q = new URLSearchParams({ resource });
    if (opts.since) q.set("since", opts.since.toISOString());
    const res = await this.f(`${this.apiUrl}/v1/logs?${q}`, {
      signal: opts.signal,
      headers: { accept: "text/event-stream", ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}) },
    });
    if (!res.ok || !res.body) throw new TensorbaseError(res.status, "HTTP_ERROR", await res.text());
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const event = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of event.split("\n")) {
          if (line.startsWith("data: ")) yield JSON.parse(line.slice(6)) as LogLine;
        }
      }
    }
  }
}

export class RemoteFunction {
  private id?: string;

  constructor(private tb: Tensorbase, private appOrId: string, private name?: string) {
    if (appOrId.startsWith("dep_")) this.id = appOrId;
  }

  async deploymentId(): Promise<string> {
    if (this.id) return this.id;
    if (!this.tb.workspace) throw new TensorbaseError(0, "FAILED_PRECONDITION", "workspace is required");
    const apps = await this.tb.request<{ items: { id: string; name: string }[] }>("GET", `/v1/workspaces/${this.tb.workspace}/apps?limit=200`);
    const app = apps.items.find((a) => a.name === this.appOrId);
    if (!app) throw new TensorbaseError(404, "NOT_FOUND", `app ${this.appOrId} not found`);
    const deps = await this.tb.request<{ items: { id: string; name: string }[] }>("GET", `/v1/apps/${app.id}/deployments?limit=200`);
    const dep = deps.items.find((d) => d.name === this.name);
    if (!dep) throw new TensorbaseError(404, "NOT_FOUND", `deployment ${this.name} not found in ${this.appOrId}`);
    this.id = dep.id;
    return dep.id;
  }

  /** Calls the function and returns its result; throws RemoteError if it raised. */
  async remote<T = unknown>(...args: unknown[]): Promise<T> {
    const inv = await this.invoke({ args });
    if (inv.status !== "succeeded") {
      throw new RemoteError(inv.error?.type ?? inv.status, inv.error?.message ?? "", inv.error?.traceback, inv.error?.details);
    }
    return inv.result as T;
  }

  async invoke(body: { args?: unknown[]; kwargs?: Record<string, unknown>; timeout_seconds?: number }): Promise<Invocation> {
    return this.tb.request<Invocation>("POST", `/v1/deployments/${await this.deploymentId()}:invoke`, body);
  }

  /** One call per input, at most `concurrency` at a time; results keep the input order. */
  async map<T = unknown>(inputs: Iterable<unknown>, concurrency = 32): Promise<T[]> {
    const items = [...inputs];
    const out: T[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        const x = items[i];
        out[i] = Array.isArray(x) ? await this.remote<T>(...x) : await this.remote<T>(x);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return out;
  }

  /** Queues a call (task queues, or any function asynchronously). */
  async spawn(...args: unknown[]): Promise<Task> {
    const t = await this.tb.request<TaskData>("POST", `/v1/deployments/${await this.deploymentId()}/tasks`, { args });
    return new Task(this.tb, t);
  }

  /**
   * Like spawn, but Tensorbase POSTs the finished task to `callbackUrl` (instead of the
   * deployment's callback_url), signed with the workspace callback secret.
   */
  async spawnWithCallback(callbackUrl: string, ...args: unknown[]): Promise<Task> {
    const t = await this.tb.request<TaskData>("POST", `/v1/deployments/${await this.deploymentId()}/tasks`, { args, callback_url: callbackUrl });
    return new Task(this.tb, t);
  }
}

export class Task {
  constructor(private tb: Tensorbase, public data: TaskData) {}

  get id(): string {
    return this.data.id;
  }

  get status(): TaskData["status"] {
    return this.data.status;
  }

  async result<T = unknown>(timeoutMs = Infinity): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (!TERMINAL.has(this.data.status)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`task ${this.id} is still ${this.status}`);
      this.data = (await this.tb.task(this.id, Math.max(1, Math.min(60, Math.floor(left / 1000))))).data;
    }
    if (this.data.status !== "succeeded") {
      throw new RemoteError(this.data.error?.type ?? this.data.status, this.data.error?.message ?? "", this.data.error?.traceback, this.data.error?.details);
    }
    return this.data.result as T;
  }

  async cancel(): Promise<Task> {
    this.data = await this.tb.request<TaskData>("POST", `/v1/tasks/${this.id}:cancel`);
    return this;
  }
}

import { Desktop, Sandbox, Volume } from "./resources.js";
import type { DesktopOptions, SandboxOptions } from "./resources.js";
import { Signal } from "./signals.js";
export { Desktop, Sandbox, Volume } from "./resources.js";
export { Signal } from "./signals.js";
export type { SignalState } from "./signals.js";
export { signWebhook, verifyWebhook, WebhookVerificationError, WEBHOOK_TOLERANCE_SECONDS } from "./webhooks.js";
export type { WebhookEvent } from "./webhooks.js";
export type { Action, DesktopOptions, Egress, ExecResult, Resources, SandboxOptions, VolumeData, VolumeFile, VolumeMount } from "./resources.js";
