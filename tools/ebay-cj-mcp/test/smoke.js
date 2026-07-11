/**
 * Smoke test: boots the MCP server over stdio, lists tools, and calls
 * margin_calc (which needs no API keys). Exits 0 on success.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "..", "index.js");

const client = new Client({ name: "smoke", version: "0.0.1" });
await client.connect(
  new StdioClientTransport({ command: process.execPath, args: [serverPath] })
);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
console.log("tools:", names.join(", "));

const expected = [
  "cj_check_stock",
  "cj_freight_calc",
  "cj_get_product",
  "cj_search_products",
  "ebay_get_orders",
  "margin_calc",
];
for (const e of expected) {
  if (!names.includes(e)) {
    console.error(`MISSING TOOL: ${e}`);
    process.exit(1);
  }
}

// margin_calc on the tongue-scraper scenario: $9.99 sale, $2.50 cost, $1.00 ship
const res = await client.callTool({
  name: "margin_calc",
  arguments: { sell_price: 9.99, supplier_cost: 2.5, supplier_shipping: 1.0 },
});
const out = JSON.parse(res.content[0].text);
console.log("margin_calc:", out);

// $9.99 sale => $0.30 per-order fee tier; fvf = 1.35864; net = 9.99-1.36-0.30-3.50 = 4.83
if (out.ebay_per_order_fee !== 0.3) {
  console.error("FAIL: per-order fee tier wrong");
  process.exit(1);
}
if (Math.abs(out.net_profit - 4.83) > 0.02) {
  console.error(`FAIL: net_profit ${out.net_profit}, expected ~4.83`);
  process.exit(1);
}

// A CJ tool without keys must return a clear error, not crash
const cj = await client.callTool({
  name: "cj_search_products",
  arguments: { keyword: "tongue scraper" },
});
console.log("cj (no keys):", cj.content[0].text.slice(0, 120));
if (!cj.isError && !/CJ credentials missing|CJ auth failed/.test(cj.content[0].text)) {
  console.error("FAIL: expected graceful CJ credential error");
  process.exit(1);
}

console.log("SMOKE TEST PASSED");
await client.close();
process.exit(0);
