/**
 * Verify Tensorbase webhook and task callback deliveries (Standard Webhooks signatures).
 *
 *   import { verifyWebhook } from "@tensorbase/sdk";
 *
 *   const event = await verifyWebhook(secret, request.headers, await request.text());
 *   if (event.type === "task.succeeded") console.log(event.data.result);
 *
 * `secret` is the `whsec_…` secret shown when the webhook was created, or the workspace callback
 * secret for task callbacks. Deliveries arrive at least once: deduplicate on `event.id`.
 * Uses Web Crypto, so it runs in Node 20+, edge workers and browsers.
 */

/** The body of every delivery (WebhookEvent in the API). */
export interface WebhookEvent<T = Record<string, unknown>> {
  id: string;
  type: string;
  workspace_id: string;
  created_at: string;
  data: T;
}

export class WebhookVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

/** Seconds a delivery's timestamp may be away from now. */
export const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

type HeaderSource = Headers | Record<string, string | string[] | undefined>;

function header(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Headers).get === "function") return (headers as Headers).get(name) ?? undefined;
  const rec = headers as Record<string, string | string[] | undefined>;
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === name) return Array.isArray(v) ? v[0] : v;
  }
  return undefined;
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64(b: ArrayBuffer): string {
  let bin = "";
  for (const x of new Uint8Array(b)) bin += String.fromCharCode(x);
  return btoa(bin);
}

function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Returns the `v1,<base64>` signature of a message (useful to test a receiver). */
export async function signWebhook(secret: string, id: string, timestamp: number, body: string | Uint8Array): Promise<string> {
  let key: Uint8Array;
  try {
    key = fromBase64(secret.replace(/^whsec_/, ""));
  } catch {
    throw new WebhookVerificationError("malformed signing secret");
  }
  const enc = new TextEncoder();
  const bytes = typeof body === "string" ? enc.encode(body) : body;
  const prefix = enc.encode(`${id}.${timestamp}.`);
  const msg = new Uint8Array(prefix.length + bytes.length);
  msg.set(prefix);
  msg.set(bytes, prefix.length);
  const k = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return "v1," + toBase64(await crypto.subtle.sign("HMAC", k, msg as BufferSource));
}

/**
 * Checks the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers against the raw
 * body and returns the parsed event. Throws WebhookVerificationError.
 */
export async function verifyWebhook<T = Record<string, unknown>>(
  secret: string,
  headers: HeaderSource,
  body: string | Uint8Array,
  now: number = Date.now(),
): Promise<WebhookEvent<T>> {
  const id = header(headers, "webhook-id");
  const ts = header(headers, "webhook-timestamp");
  const sigs = header(headers, "webhook-signature");
  if (!id || !ts || !sigs) throw new WebhookVerificationError("missing webhook-id, webhook-timestamp or webhook-signature header");
  const seconds = Number(ts);
  if (!Number.isInteger(seconds)) throw new WebhookVerificationError("invalid webhook-timestamp");
  if (Math.abs(now / 1000 - seconds) > WEBHOOK_TOLERANCE_SECONDS) throw new WebhookVerificationError("webhook-timestamp is too far from now");
  const want = await signWebhook(secret, id, seconds, body);
  if (!sigs.split(" ").some((s) => equal(s, want))) throw new WebhookVerificationError("signature does not match");
  return JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body)) as WebhookEvent<T>;
}
