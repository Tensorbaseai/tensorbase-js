# Tensorbase SDK for JavaScript and TypeScript

Call Tensorbase functions, endpoints and task queues, and drive volumes, sandboxes and desktops,
from Node.js 20+.

```sh
npm install @tensorbase/sdk
```

```ts
import { Tensorbase } from "@tensorbase/sdk";

const tb = new Tensorbase(); // TB_API_KEY, TB_WORKSPACE; API at https://gateway.tensorbase.ai

const square = tb.fn("hello", "square");          // app "hello", function "square"
console.log(await square.remote(5));               // 25
console.log(await square.map([1, 2, 3]));          // [1, 4, 9]

const task = await tb.fn("hello", "total").spawn(10);
console.log(await task.result());
```

### Volumes, sandboxes and desktops

```ts
const data = await tb.volumes.create("data");          // durable files, shared by every workload
await data.writeFile("inputs/prompt.txt", "Summarise this repo");

const sbx = await tb.sandboxes.create({ image: "tensorbase/sandbox:python3.12", volumes: [data.at("/data")] });
const r = await sbx.exec("wc -w /data/inputs/prompt.txt");
console.log(r.stdout);
await sbx.delete();

const desk = await tb.desktops.create({ name: "research" });
await desk.act([{ type: "browser_open", url: "https://example.com" }]);
const png = await desk.screenshot();
console.log(await desk.liveUrl());                     // watch it in a browser
```

`docker: true` runs Docker in a sandbox (`docker`, `docker build` and `docker compose` work as
the sandbox user), and `capacity: "spot"` makes it cheapest: when the capacity is needed it gets
30 seconds of notice (a `sandbox.preempting` webhook), then stops.

```ts
const box = await tb.sandboxes.create({ docker: true, persistent: true });
await box.exec("git clone https://github.com/acme/app && cd app && docker compose up -d");
```

### Signals

Signals tell other apps that something happened. Every `set()` reaches each watcher once; they
wait on the server, nothing polls.

```ts
await tb.signal("reload-model").set({ version: 7 }, { ttl: 600 });   // in one app

const stop = tb.signal("reload-model").watch((s) => {                // in another
  if (s.set) reloadModel(s.value);
});
await tb.signal("deploy-done").wait(60_000);                         // or wait for one
```

| Option | Environment | Default |
| --- | --- | --- |
| `apiKey` | `TB_API_KEY` (or `TB_TOKEN`) | — (workspace API key, `tbk_…`) |
| `workspace` | `TB_WORKSPACE` | — |
| `apiUrl` | `TB_API_URL` | `https://gateway.tensorbase.ai` |

Create API keys in the [Tensorbase Console](https://console.tensorbase.ai). Failed calls throw
`TensorbaseError` (HTTP errors, with `status` and `code`) or `RemoteError` (an exception raised by
your function, with `type` and `traceback`; for a `ValidationError` of an inputs schema, `details`
lists the problems by field).

Documentation: https://docs.tensorbase.ai

### Task callbacks and webhooks

A task can POST its result to your server when it finishes, and workspace webhooks receive
events (tasks, deployments, images, sandboxes, desktops, billing). Every delivery is signed
([Standard Webhooks](https://www.standardwebhooks.com)); verify it over the raw body:

```ts
const task = await tb.fn("media", "transcribe").spawnWithCallback("https://example.com/done", audioUrl);

// In your receiver (Node 20+, edge workers, browsers):
import { verifyWebhook } from "@tensorbase/sdk";
const event = await verifyWebhook(process.env.TB_WEBHOOK_SECRET!, request.headers, await request.text());
if (event.type === "task.succeeded") console.log(event.data.result);
```

The secret is the workspace callback secret (`tb webhook callback-secret`) for callbacks, or the
one shown by `tb webhook create URL` for a webhook. Deliveries are retried for about 28 hours and
can arrive more than once: deduplicate on `event.id`.

## Develop

```sh
npm install
npm run build
TB_API_URL=http://localhost:8850 TB_API_KEY=dev:you@example.com TB_WORKSPACE=acme node test.mjs
```

`test.mjs` needs a running Tensorbase dev stack with the `hello` example deployed.
