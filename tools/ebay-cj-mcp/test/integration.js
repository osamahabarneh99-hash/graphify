/**
 * Integration test: spins up a mock CJ + eBay HTTP API, points the MCP server
 * at it via CJ_API_BASE / EBAY_API_BASE, and exercises EVERY tool end-to-end:
 * auth flow, token caching, query params, request bodies, response mapping,
 * and error paths. Exits 0 on success.
 */
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { readdirSync } from "node:fs";

let authCalls = 0;

// ---- mock CJ + eBay API -----------------------------------------------------
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url, "http://localhost");
    const json = (code, obj) => {
      res.writeHead(code, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };

    // CJ auth
    if (url.pathname === "/authentication/getAccessToken") {
      authCalls++;
      const b = JSON.parse(body || "{}");
      if (b.email === "test@example.com" && b.password === "good-key") {
        return json(200, { result: true, data: { accessToken: "TOK123" } });
      }
      return json(401, { result: false, message: "bad credentials" });
    }

    // everything below requires the token
    if (url.pathname.startsWith("/product") || url.pathname.startsWith("/logistic")) {
      if (req.headers["cj-access-token"] !== "TOK123") {
        return json(401, { result: false, message: "missing token" });
      }
    }

    if (url.pathname === "/product/list") {
      if (url.searchParams.get("productNameEn") !== "tongue scraper")
        return json(400, { result: false, message: "bad keyword param" });
      return json(200, {
        result: true,
        data: {
          total: 1,
          list: [
            {
              pid: "P1",
              productNameEn: "Stainless Tongue Scraper 2pc",
              productSku: "SKU1",
              sellPrice: 2.35,
              categoryName: "Beauty",
              productImage: "http://img/x.jpg",
            },
          ],
        },
      });
    }

    if (url.pathname === "/product/query") {
      if (url.searchParams.get("pid") !== "P1")
        return json(404, { result: false, message: "not found" });
      return json(200, {
        result: true,
        data: {
          pid: "P1",
          productNameEn: "Stainless Tongue Scraper 2pc",
          productSku: "SKU1",
          sellPrice: 2.35,
          productWeight: 40,
          variants: [
            { vid: "V1", variantNameEn: "Silver 2pc", variantSku: "SKU1-A", variantSellPrice: 2.35, variantWeight: 40 },
          ],
        },
      });
    }

    if (url.pathname === "/product/stock/queryByVid") {
      if (url.searchParams.get("vid") !== "V1")
        return json(404, { result: false, message: "not found" });
      return json(200, {
        result: true,
        data: [{ countryCode: "US", storageNum: 187 }, { countryCode: "CN", storageNum: 5000 }],
      });
    }

    if (url.pathname === "/logistic/freightCalculate") {
      const b = JSON.parse(body || "{}");
      if (b.startCountryCode !== "US" || b.endCountryCode !== "US" || b.products?.[0]?.vid !== "V1")
        return json(400, { result: false, message: "bad body: " + body });
      return json(200, {
        result: true,
        data: [{ logisticName: "USPS+", logisticPrice: 1.85, logisticAging: "2-5" }],
      });
    }

    // eBay fulfillment
    if (url.pathname === "/sell/fulfillment/v1/order") {
      if (req.headers.authorization !== "Bearer EBAYTOK")
        return json(401, { errors: [{ message: "bad token" }] });
      return json(200, {
        total: 1,
        orders: [
          {
            orderId: "11-22",
            creationDate: "2026-07-12T10:00:00Z",
            orderFulfillmentStatus: "NOT_STARTED",
            pricingSummary: { total: { value: "9.99", currency: "USD" } },
            buyer: { username: "buyer1" },
            fulfillmentStartInstructions: [
              { shippingStep: { shipTo: { fullName: "Jane D", contactAddress: { city: "NYC" } } } },
            ],
            lineItems: [{ title: "Tongue Scraper", sku: "SKU1", quantity: 1, lineItemCost: { value: "9.99" } }],
          },
        ],
      });
    }

    json(404, { result: false, message: "unknown path " + url.pathname });
  });
});

await new Promise((r) => mock.listen(0, r));
const port = mock.address().port;
const base = `http://127.0.0.1:${port}`;

// clear any persisted token cache from previous runs
for (const f of readdirSync(tmpdir())) {
  if (f.startsWith("ebay-cj-mcp-token-")) rmSync(join(tmpdir(), f), { force: true });
}

const serverPath = join(dirname(fileURLToPath(import.meta.url)), "..", "index.js");

async function startClient(env) {
  const client = new Client({ name: "itest", version: "0.0.1" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [serverPath],
      env: { ...process.env, ...env },
    })
  );
  return client;
}

const goodEnv = {
  CJ_API_BASE: base,
  EBAY_API_BASE: base,
  CJ_EMAIL: "test@example.com",
  CJ_API_KEY: "good-key",
  EBAY_OAUTH_TOKEN: "EBAYTOK",
};

let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " — " + extra}`);
  if (!cond) failures++;
};
const text = (r) => r.content[0].text;

// ---- happy path across all tools -------------------------------------------
let client = await startClient(goodEnv);

let r = await client.callTool({ name: "cj_search_products", arguments: { keyword: "tongue scraper" } });
check("cj_search_products maps results", !r.isError && text(r).includes('"pid": "P1"') && text(r).includes("2.35"), text(r));

r = await client.callTool({ name: "cj_get_product", arguments: { pid: "P1" } });
check("cj_get_product maps variants", !r.isError && text(r).includes('"vid": "V1"'), text(r));

r = await client.callTool({ name: "cj_check_stock", arguments: { vid: "V1" } });
check("cj_check_stock returns US stock", !r.isError && text(r).includes("187"), text(r));

r = await client.callTool({ name: "cj_freight_calc", arguments: { vid: "V1", zip: "10001" } });
check("cj_freight_calc maps options", !r.isError && text(r).includes("USPS+") && text(r).includes("1.85"), text(r));

r = await client.callTool({ name: "ebay_get_orders", arguments: {} });
check("ebay_get_orders maps orders", !r.isError && text(r).includes("11-22") && text(r).includes("buyer1"), text(r));

r = await client.callTool({ name: "margin_calc", arguments: { sell_price: 15.99, supplier_cost: 2.35, supplier_shipping: 1.85 } });
const m = JSON.parse(text(r));
check("margin_calc math", Math.abs(m.net_profit - (15.99 - 15.99 * 0.136 - 0.4 - 4.2)) < 0.02, text(r));

const authCallsAfterFirstClient = authCalls;
check("token requested exactly once for many calls", authCallsAfterFirstClient === 1, `authCalls=${authCalls}`);

await client.close();

// ---- restart: token must be reused from file cache (CJ 5-min rate limit) ---
client = await startClient(goodEnv);
r = await client.callTool({ name: "cj_check_stock", arguments: { vid: "V1" } });
check("restart reuses persisted token (no re-auth)", !r.isError && authCalls === authCallsAfterFirstClient, `authCalls=${authCalls}`);
await client.close();

// ---- error paths -------------------------------------------------------------
client = await startClient({ ...goodEnv, CJ_EMAIL: "wrong@x.com", CJ_API_KEY: "bad" });
r = await client.callTool({ name: "cj_search_products", arguments: { keyword: "tongue scraper" } });
check("bad CJ key -> clear auth error", r.isError && /CJ auth failed/.test(text(r)), text(r));
await client.close();

client = await startClient({ ...goodEnv, EBAY_OAUTH_TOKEN: "" });
r = await client.callTool({ name: "ebay_get_orders", arguments: {} });
check("missing eBay token -> guidance error", r.isError && /EBAY_OAUTH_TOKEN missing/.test(text(r)), text(r));
await client.close();

mock.close();

if (failures) {
  console.error(`\n${failures} FAILURE(S)`);
  process.exit(1);
}
console.log("\nINTEGRATION TEST PASSED — all tools verified end-to-end");
process.exit(0);
