// Smoke test against a running dev stack: TB_API_KEY=dev:you@example.com TB_WORKSPACE=acme node test.mjs
import { Tensorbase } from "./dist/index.js";
const tb = new Tensorbase();
const square = tb.fn("hello", "square");
console.log(await square.remote(5), await square.map([1, 2, 3]));
const t = await tb.fn("hello", "total").spawn(10);
console.log(await t.result());
