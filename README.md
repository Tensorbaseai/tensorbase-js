# Tensorbase SDK for JavaScript and TypeScript

Call Tensorbase functions, endpoints and task queues from Node.js 20+.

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

| Option | Environment | Default |
| --- | --- | --- |
| `apiKey` | `TB_API_KEY` (or `TB_TOKEN`) | — (workspace API key, `tbk_…`) |
| `workspace` | `TB_WORKSPACE` | — |
| `apiUrl` | `TB_API_URL` | `https://gateway.tensorbase.ai` |

Create API keys in the [Tensorbase Console](https://console.tensorbase.ai). Failed calls throw
`TensorbaseError` (HTTP errors, with `status` and `code`) or `RemoteError` (an exception raised by
your function, with `type` and `traceback`).

Documentation: https://docs.tensorbase.ai

## Develop

```sh
npm install
npm run build
TB_API_URL=http://localhost:8850 TB_API_KEY=dev:you@example.com TB_WORKSPACE=acme node test.mjs
```

`test.mjs` needs a running Tensorbase dev stack with the `hello` example deployed.
