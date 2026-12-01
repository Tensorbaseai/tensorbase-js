// Volumes, sandboxes and desktops.
import type { Tensorbase } from "./index.js";
import { TensorbaseError } from "./index.js";

const q = encodeURIComponent;
const PENDING = new Set(["pending", "creating", "starting", "waking", "resuming"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Resources {
  /** vCPUs (converted to millicores). */
  cpu?: number;
  /** MiB. */
  memory?: number;
  /** MiB. */
  disk?: number;
  /** A GPU type, or a priority list (the first type with capacity is used). */
  gpu?: string | string[];
  gpuCount?: number;
}

export interface VolumeMount {
  /** Volume name or `vol_` id. */
  volume: string;
  mountPath: string;
  readOnly?: boolean;
}

export interface Egress {
  mode: "open" | "allowlist" | "none";
  allow?: string[];
}

export interface ExecResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms?: number;
  truncated?: boolean;
}

export interface VolumeFile {
  path: string;
  size_bytes: number;
  is_dir: boolean;
  mode: string;
  sha256?: string;
  modified_at: string;
}

export interface VolumeData {
  id: string;
  name: string;
  size_bytes: number;
  file_count: number;
  version: number;
  max_bytes: number;
  mounted: boolean;
  created_at: string;
  updated_at: string;
}

function resources(r?: Resources) {
  if (!r) return undefined;
  const out: Record<string, number | string | string[]> = {};
  if (r.cpu !== undefined) out.cpu_millicores = Math.round(r.cpu * 1000);
  if (r.memory !== undefined) out.memory_mib = r.memory;
  if (r.disk !== undefined) out.disk_mib = r.disk;
  const gpus = r.gpu === undefined ? [] : Array.isArray(r.gpu) ? r.gpu : [r.gpu];
  if (gpus.length) {
    out.gpu = gpus[0];
    if (gpus.length > 1) out.gpu_fallbacks = gpus.slice(1);
    if (r.gpuCount !== undefined) out.gpu_count = r.gpuCount;
  }
  return out;
}

function mounts(vs?: VolumeMount[]) {
  return vs?.map((v) => ({ volume: v.volume, mount_path: v.mountPath, ...(v.readOnly ? { read_only: true } : {}) }));
}

function clean<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function workspace(tb: Tensorbase): string {
  if (!tb.workspace) throw new TensorbaseError(0, "FAILED_PRECONDITION", "no workspace: set TB_WORKSPACE or pass { workspace }");
  return q(tb.workspace);
}

async function raw(tb: Tensorbase, method: string, path: string, body?: BodyInit, type?: string): Promise<Response> {
  const res = await tb.fetchRaw(path, {
    method,
    body,
    headers: type ? { "content-type": type } : {},
  });
  if (!res.ok) {
    const text = await res.text();
    try {
      const e = JSON.parse(text).error;
      throw new TensorbaseError(e.status ?? res.status, e.code ?? "UNKNOWN", e.message ?? text);
    } catch (err) {
      if (err instanceof TensorbaseError) throw err;
      throw new TensorbaseError(res.status, "HTTP_ERROR", text.slice(0, 500));
    }
  }
  return res;
}

// ---------- volumes ----------

/**
 * A durable workspace volume. Mount it into functions, sandboxes and desktops, or work with its
 * files from anywhere. Workloads see API changes within seconds; their own changes are committed
 * every 30 seconds and when they stop or pause (the last writer wins per file).
 */
export class Volume {
  private id?: string;
  constructor(private tb: Tensorbase, readonly name: string) {
    if (name.startsWith("vol_")) this.id = name;
  }

  static async create(tb: Tensorbase, name: string, existOk = true): Promise<Volume> {
    try {
      const v = await tb.request<VolumeData>("POST", `/v1/workspaces/${workspace(tb)}/volumes`, { name });
      const out = new Volume(tb, name);
      out.id = v.id;
      return out;
    } catch (e) {
      if (existOk && e instanceof TensorbaseError && e.status === 409) return new Volume(tb, name);
      throw e;
    }
  }

  static async list(tb: Tensorbase): Promise<VolumeData[]> {
    return (await tb.request<{ items: VolumeData[] }>("GET", `/v1/workspaces/${workspace(tb)}/volumes`)).items;
  }

  async resolve(): Promise<string> {
    if (!this.id) {
      const v = (await Volume.list(this.tb)).find((x) => x.name === this.name);
      if (!v) throw new TensorbaseError(404, "NOT_FOUND", `volume ${this.name} not found`);
      this.id = v.id;
    }
    return this.id;
  }

  private async path(suffix = ""): Promise<string> {
    return `/v1/volumes/${q(await this.resolve())}${suffix}`;
  }

  async info(): Promise<VolumeData> {
    return this.tb.request("GET", await this.path());
  }

  async delete(): Promise<void> {
    await this.tb.request("DELETE", await this.path());
  }

  async listdir(path = "", opts: { recursive?: boolean } = {}): Promise<VolumeFile[]> {
    const p = new URLSearchParams({ prefix: path.replace(/^\/+|\/+$/g, ""), recursive: String(!!opts.recursive) });
    return (await this.tb.request<{ items: VolumeFile[] }>("GET", `${await this.path("/files")}?${p}`)).items;
  }

  async readFile(path: string): Promise<Uint8Array> {
    const res = await raw(this.tb, "GET", `${await this.path("/content")}?${new URLSearchParams({ path })}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  async writeFile(path: string, data: string | Uint8Array | Blob, opts: { mode?: number } = {}): Promise<VolumeFile> {
    const p = new URLSearchParams({ path });
    if (opts.mode !== undefined) p.set("mode", opts.mode.toString(8));
    const body = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const res = await raw(this.tb, "PUT", `${await this.path("/content")}?${p}`, body as BodyInit, "application/octet-stream");
    return res.json() as Promise<VolumeFile>;
  }

  async mkdir(path: string): Promise<VolumeFile> {
    return this.tb.request("POST", await this.path("/directories"), { path });
  }

  async remove(path: string, opts: { recursive?: boolean } = {}): Promise<void> {
    const p = new URLSearchParams({ path, recursive: String(!!opts.recursive) });
    await this.tb.request("DELETE", `${await this.path("/files")}?${p}`);
  }

  /** The mount entry for a sandbox or desktop. */
  at(mountPath: string, readOnly = false): VolumeMount {
    return { volume: this.id ?? this.name, mountPath, readOnly };
  }
}

// ---------- machines ----------

interface MachineData {
  id: string;
  status: string;
  status_message?: string;
  [k: string]: unknown;
}

abstract class Machine {
  constructor(protected tb: Tensorbase, public data: MachineData) {}
  protected abstract base: string;
  get id(): string {
    return this.data.id;
  }
  get status(): string {
    return this.data.status;
  }
  async refresh(): Promise<this> {
    this.data = await this.tb.request("GET", `${this.base}/${q(this.id)}`);
    return this;
  }
  async waitRunning(timeoutSeconds = 120): Promise<this> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (PENDING.has(this.status) && Date.now() < deadline) {
      await sleep(500);
      await this.refresh();
    }
    if (this.status === "failed") {
      throw new TensorbaseError(0, "FAILED", `${this.id} failed: ${this.data.status_message ?? "no reason given"}`);
    }
    return this;
  }
  async exec(command: string, opts: { timeout?: number; cwd?: string; env?: Record<string, string>; stdin?: string } = {}): Promise<ExecResult> {
    return this.tb.request("POST", `${this.base}/${q(this.id)}:exec`, clean({ command, timeout_seconds: opts.timeout, cwd: opts.cwd, env: opts.env, stdin: opts.stdin }));
  }
  async delete(): Promise<void> {
    await this.tb.request("DELETE", `${this.base}/${q(this.id)}`);
  }
}

export interface SandboxOptions {
  image?: string;
  name?: string;
  resources?: Resources;
  egress?: Egress;
  env?: Record<string, string>;
  secrets?: string[];
  volumes?: VolumeMount[];
  idleTimeout?: number;
  ttl?: number;
  fromSnapshot?: string;
  labels?: Record<string, string>;
  /** Run Docker in the sandbox (default image tensorbase/sandbox:docker). */
  docker?: boolean;
  /** "performance" (default), "shared" (cheaper, shared CPU) or "spot" (cheapest; preempted with 30 s notice). */
  capacity?: "performance" | "shared" | "spot";
  /** Keep the root disk across stop and start (a dev box). */
  persistent?: boolean;
  /** Seconds to wait for it to run (default 60). */
  wait?: number;
}

export class Sandbox extends Machine {
  protected base = "/v1/sandboxes";

  static async create(tb: Tensorbase, o: SandboxOptions = {}): Promise<Sandbox> {
    const wait = o.wait ?? 60;
    const body = clean({
      image: o.image, name: o.name, resources: resources(o.resources), egress: o.egress, env: o.env, secrets: o.secrets,
      volumes: mounts(o.volumes), idle_timeout_seconds: o.idleTimeout, ttl_seconds: o.ttl, from_snapshot: o.fromSnapshot, labels: o.labels,
      docker: o.docker || undefined, capacity: o.capacity, persistent: o.persistent || undefined,
    });
    const data = await tb.request<MachineData>("POST", `/v1/workspaces/${workspace(tb)}/sandboxes?wait_seconds=${Math.min(60, Math.max(0, wait))}`, body);
    return new Sandbox(tb, data).waitRunning(wait);
  }

  static async get(tb: Tensorbase, id: string): Promise<Sandbox> {
    return new Sandbox(tb, await tb.request("GET", `/v1/sandboxes/${q(id)}`));
  }

  static async list(tb: Tensorbase): Promise<Sandbox[]> {
    const res = await tb.request<{ items: MachineData[] }>("GET", `/v1/workspaces/${workspace(tb)}/sandboxes`);
    return res.items.map((d) => new Sandbox(tb, d));
  }

  async readFile(path: string): Promise<Uint8Array> {
    const res = await raw(this.tb, "GET", `/v1/sandboxes/${q(this.id)}/files?${new URLSearchParams({ path })}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    const body = typeof data === "string" ? new TextEncoder().encode(data) : data;
    await raw(this.tb, "PUT", `/v1/sandboxes/${q(this.id)}/files?${new URLSearchParams({ path })}`, body as BodyInit, "application/octet-stream");
  }

  async listdir(path = "/"): Promise<Record<string, unknown>[]> {
    return (await this.tb.request<{ items: Record<string, unknown>[] }>("GET", `/v1/sandboxes/${q(this.id)}/dir?${new URLSearchParams({ path })}`)).items;
  }

  /** Makes a port reachable at an HTTPS URL; `public` skips the API key check. */
  async expose(port: number, opts: { public?: boolean } = {}): Promise<string> {
    return (await this.tb.request<{ url: string }>("POST", `/v1/sandboxes/${q(this.id)}/ports`, { port, public: !!opts.public })).url;
  }

  async snapshot(name?: string): Promise<Record<string, unknown>> {
    return this.tb.request("POST", `/v1/sandboxes/${q(this.id)}:snapshot`, clean({ name }));
  }

  async pause(): Promise<this> {
    this.data = await this.tb.request("POST", `/v1/sandboxes/${q(this.id)}:pause`, {});
    return this;
  }

  async resume(): Promise<this> {
    this.data = await this.tb.request("POST", `/v1/sandboxes/${q(this.id)}:resume`, {});
    return this;
  }
}

export interface DesktopOptions {
  name?: string;
  look?: { display_name?: string; color?: string; wallpaper?: "lines" | "dots" | "plain"; avatar_url?: string | null };
  resources?: Resources;
  screen?: { width?: number; height?: number };
  egress?: Egress;
  env?: Record<string, string>;
  secrets?: string[];
  volumes?: VolumeMount[];
  idleTimeout?: number;
  labels?: Record<string, string>;
  /** Seconds to wait for it to run (default 120). */
  wait?: number;
}

export type Action = Record<string, unknown> & { type: string };

export class Desktop extends Machine {
  protected base = "/v1/desktops";

  static async create(tb: Tensorbase, o: DesktopOptions = {}): Promise<Desktop> {
    const wait = o.wait ?? 120;
    const body = clean({
      name: o.name, look: o.look, resources: resources(o.resources), screen: o.screen, egress: o.egress, env: o.env,
      secrets: o.secrets, volumes: mounts(o.volumes), idle_timeout_seconds: o.idleTimeout, labels: o.labels,
    });
    const data = await tb.request<MachineData>("POST", `/v1/workspaces/${workspace(tb)}/desktops?wait_seconds=${Math.min(60, Math.max(0, wait))}`, body);
    return new Desktop(tb, data).waitRunning(wait);
  }

  static async get(tb: Tensorbase, id: string): Promise<Desktop> {
    return new Desktop(tb, await tb.request("GET", `/v1/desktops/${q(id)}`));
  }

  static async list(tb: Tensorbase): Promise<Desktop[]> {
    const res = await tb.request<{ items: MachineData[] }>("GET", `/v1/workspaces/${workspace(tb)}/desktops`);
    return res.items.map((d) => new Desktop(tb, d));
  }

  /** Runs computer-use actions in order (click, type, key, scroll, …). */
  async act(actions: Action[], opts: { screenshot?: boolean } = {}): Promise<Record<string, unknown> & { screenshot?: Uint8Array }> {
    const res = await this.tb.request<Record<string, unknown>>("POST", `/v1/desktops/${q(this.id)}:act`, { actions, screenshot: !!opts.screenshot });
    const png = res.screenshot_png_base64 as string | undefined;
    return { ...res, screenshot: png ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) : undefined };
  }

  /** A PNG of the screen. */
  async screenshot(width?: number): Promise<Uint8Array> {
    const p = width ? `?width=${width}` : "";
    const res = await raw(this.tb, "GET", `/v1/desktops/${q(this.id)}/screenshot${p}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** A one-time URL to watch (or, with `control`, drive) the desktop over VNC. */
  async liveUrl(opts: { control?: boolean } = {}): Promise<string> {
    return (await this.tb.request<{ url: string }>("POST", `/v1/desktops/${q(this.id)}/tickets`, { kind: "vnc", control: !!opts.control })).url;
  }

  /** A one-time Chrome DevTools Protocol WebSocket URL (Playwright `connectOverCDP`). */
  async cdpUrl(): Promise<string> {
    return (await this.tb.request<{ url: string }>("POST", `/v1/desktops/${q(this.id)}/tickets`, { kind: "cdp" })).url;
  }

  async sleep(): Promise<this> {
    this.data = await this.tb.request("POST", `/v1/desktops/${q(this.id)}:sleep`, {});
    return this;
  }

  async wake(): Promise<this> {
    this.data = await this.tb.request("POST", `/v1/desktops/${q(this.id)}:wake`, {});
    return this;
  }
}
