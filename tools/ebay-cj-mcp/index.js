#!/usr/bin/env node
/**
 * ebay-cj-mcp — MCP server for eBay dropshipping research & operations.
 *
 * Tools (v1 — research first):
 *   margin_calc        — true eBay net profit from sell price + supplier cost (no API keys needed)
 *   cj_search_products — search CJ catalog by keyword (needs CJ_EMAIL + CJ_API_KEY)
 *   cj_get_product     — variants + prices for a CJ product id
 *   cj_check_stock     — warehouse stock for a CJ variant id
 *   cj_freight_calc    — CJ shipping cost for a variant to a US destination
 *   ebay_get_orders    — recent eBay orders (needs EBAY_OAUTH_TOKEN)
 *
 * Credentials are read from environment variables (or a .env file next to this
 * script). NEVER hardcode keys in this file and never commit a real .env.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Tiny .env loader (no dependency): KEY=VALUE lines, # comments ignored.
// Real environment variables always win over .env values.
// ---------------------------------------------------------------------------
try {
  const envPath = join(dirname(fileURLToPath(import.meta.url)), ".env");
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
} catch {
  /* no .env file — fine, rely on real environment */
}

const CJ_API_BASE =
  process.env.CJ_API_BASE || "https://developers.cjdropshipping.com/api2.0/v1";
const EBAY_API_BASE = process.env.EBAY_API_BASE || "https://api.ebay.com";

// ---------------------------------------------------------------------------
// CJ access-token cache. CJ rate-limits getAccessToken to once per 5 minutes,
// and Claude Desktop restarts this server per session — so the token is also
// persisted to a temp file and reused across restarts (tokens last ~15 days;
// we reuse for 24h).
// ---------------------------------------------------------------------------
let cjToken = null;
let cjTokenExpiry = 0;

function cjTokenCachePath(email) {
  const key = createHash("sha256").update(email).digest("hex").slice(0, 16);
  return join(tmpdir(), `ebay-cj-mcp-token-${key}.json`);
}

async function cjAccessToken() {
  const email = process.env.CJ_EMAIL;
  const apiKey = process.env.CJ_API_KEY;
  if (!email || !apiKey) {
    throw new Error(
      "CJ credentials missing. Set CJ_EMAIL and CJ_API_KEY in the environment " +
        "or in a .env file next to index.js. Get an API key at: My CJ -> API " +
        "(cjdropshipping.com) or developers.cjdropshipping.com."
    );
  }
  if (cjToken && Date.now() < cjTokenExpiry) return cjToken;

  // Reuse a token persisted by a previous run (avoids CJ's 5-minute
  // getAccessToken rate limit when the server restarts).
  try {
    const cached = JSON.parse(readFileSync(cjTokenCachePath(email), "utf8"));
    if (cached.token && Date.now() < cached.expiry) {
      cjToken = cached.token;
      cjTokenExpiry = cached.expiry;
      return cjToken;
    }
  } catch {
    /* no cached token — request a fresh one */
  }

  const res = await fetch(`${CJ_API_BASE}/authentication/getAccessToken`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: apiKey }),
  });
  const body = await res.json().catch(() => ({}));
  const token = body?.data?.accessToken;
  if (!res.ok || !token) {
    throw new Error(
      `CJ auth failed (HTTP ${res.status}): ${JSON.stringify(body).slice(0, 300)}. ` +
        "Check CJ_EMAIL / CJ_API_KEY, and that API access is enabled on your CJ account. " +
        "Note: CJ allows requesting a new token only once every 5 minutes — if you just " +
        "restarted, wait 5 minutes and try again."
    );
  }
  cjToken = token;
  cjTokenExpiry = Date.now() + 24 * 60 * 60 * 1000;
  try {
    writeFileSync(
      cjTokenCachePath(email),
      JSON.stringify({ token: cjToken, expiry: cjTokenExpiry })
    );
  } catch {
    /* cache write is best-effort */
  }
  return token;
}

async function cjRequest(method, path, { query, body } = {}) {
  const token = await cjAccessToken();
  const url = new URL(`${CJ_API_BASE}${path}`);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "CJ-Access-Token": token,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json?.result === false) {
    throw new Error(
      `CJ API error on ${path} (HTTP ${res.status}): ${JSON.stringify(json).slice(0, 400)}`
    );
  }
  return json;
}

function textResult(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err) {
  return {
    content: [{ type: "text", text: `ERROR: ${err.message || err}` }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Server + tools
// ---------------------------------------------------------------------------
const server = new McpServer({ name: "ebay-cj-mcp", version: "0.1.0" });

// ---- margin_calc (pure local math — always available) ----------------------
server.tool(
  "margin_calc",
  "Compute true eBay net profit for a dropshipped item. Uses eBay basic-category " +
    "fees: final value fee (default 13.6% of total sale) + $0.40 per-order fee " +
    "(orders over $10; $0.30 at $10 or less), plus optional promoted-listing ad rate.",
  {
    sell_price: z.number().positive().describe("eBay sale price in USD (item + any buyer-paid shipping)"),
    supplier_cost: z.number().min(0).describe("CJ product cost in USD"),
    supplier_shipping: z.number().min(0).default(0).describe("CJ shipping cost to the customer in USD"),
    ad_rate: z.number().min(0).max(0.5).default(0).describe("Promoted-listing ad rate as a fraction, e.g. 0.03 for 3%"),
    fee_rate: z.number().min(0).max(0.3).default(0.136).describe("eBay final value fee rate (default 0.136)"),
  },
  async ({ sell_price, supplier_cost, supplier_shipping, ad_rate, fee_rate }) => {
    const perOrder = sell_price > 10 ? 0.4 : 0.3;
    const fvf = sell_price * fee_rate;
    const ads = sell_price * ad_rate;
    const landed = supplier_cost + supplier_shipping;
    const net = sell_price - fvf - perOrder - ads - landed;
    const marginOnRevenue = net / sell_price;
    return textResult({
      sell_price,
      ebay_final_value_fee: +fvf.toFixed(2),
      ebay_per_order_fee: perOrder,
      promoted_listing_ads: +ads.toFixed(2),
      supplier_landed_cost: +landed.toFixed(2),
      net_profit: +net.toFixed(2),
      margin_on_revenue: `${(marginOnRevenue * 100).toFixed(1)}%`,
      meets_40pct_target: marginOnRevenue >= 0.4,
      note:
        "Fees per eBay basic categories (<$150 sale). FX/Payoneer withdrawal fees " +
        "not included — pay CJ from Payoneer USD balance to avoid double conversion.",
    });
  }
);

// ---- cj_search_products -----------------------------------------------------
server.tool(
  "cj_search_products",
  "Search the CJ Dropshipping catalog by keyword. Returns product ids, names, " +
    "sell prices and image URLs. Requires CJ_EMAIL + CJ_API_KEY.",
  {
    keyword: z.string().min(1).describe("Search keyword, e.g. 'tongue scraper stainless'"),
    page: z.number().int().min(1).default(1),
    page_size: z.number().int().min(1).max(50).default(10),
  },
  async ({ keyword, page, page_size }) => {
    try {
      const json = await cjRequest("GET", "/product/list", {
        query: { productNameEn: keyword, pageNum: page, pageSize: page_size },
      });
      const list = (json?.data?.list || []).map((p) => ({
        pid: p.pid,
        name: p.productNameEn,
        sku: p.productSku,
        sell_price: p.sellPrice,
        category: p.categoryName,
        image: p.productImage,
      }));
      return textResult({ total: json?.data?.total ?? list.length, products: list });
    } catch (e) {
      return errorResult(e);
    }
  }
);

// ---- cj_get_product ---------------------------------------------------------
server.tool(
  "cj_get_product",
  "Get full details + variants (vid, price, weight) for one CJ product by pid. " +
    "Use the vid values with cj_check_stock and cj_freight_calc.",
  {
    pid: z.string().min(1).describe("CJ product id (pid) from cj_search_products"),
  },
  async ({ pid }) => {
    try {
      const json = await cjRequest("GET", "/product/query", { query: { pid } });
      const d = json?.data || {};
      return textResult({
        pid: d.pid,
        name: d.productNameEn,
        sku: d.productSku,
        sell_price: d.sellPrice,
        weight_g: d.productWeight,
        variants: (d.variants || []).map((v) => ({
          vid: v.vid,
          name: v.variantNameEn,
          sku: v.variantSku,
          price: v.variantSellPrice,
          weight_g: v.variantWeight,
        })),
      });
    } catch (e) {
      return errorResult(e);
    }
  }
);

// ---- cj_check_stock -----------------------------------------------------------
server.tool(
  "cj_check_stock",
  "Check CJ warehouse inventory for a variant id (vid). Shows stock per country " +
    "warehouse — verify US warehouse stock before listing on eBay.",
  {
    vid: z.string().min(1).describe("CJ variant id (vid) from cj_get_product"),
  },
  async ({ vid }) => {
    try {
      const json = await cjRequest("GET", "/product/stock/queryByVid", { query: { vid } });
      return textResult(json?.data ?? json);
    } catch (e) {
      return errorResult(e);
    }
  }
);

// ---- cj_freight_calc ----------------------------------------------------------
server.tool(
  "cj_freight_calc",
  "Calculate CJ shipping options + cost for a variant to a destination " +
    "(default: inside the US, which is the dropship-from-US-warehouse case).",
  {
    vid: z.string().min(1).describe("CJ variant id"),
    quantity: z.number().int().min(1).default(1),
    start_country: z.string().default("US").describe("Warehouse country code, e.g. US"),
    end_country: z.string().default("US").describe("Destination country code"),
    zip: z.string().optional().describe("Destination ZIP (improves accuracy for US)"),
  },
  async ({ vid, quantity, start_country, end_country, zip }) => {
    try {
      const json = await cjRequest("POST", "/logistic/freightCalculate", {
        body: {
          startCountryCode: start_country,
          endCountryCode: end_country,
          zip,
          products: [{ vid, quantity }],
        },
      });
      const options = (json?.data || []).map((o) => ({
        service: o.logisticName,
        price_usd: o.logisticPrice,
        days: o.logisticAging,
      }));
      return textResult({ options });
    } catch (e) {
      return errorResult(e);
    }
  }
);

// ---- ebay_get_orders ----------------------------------------------------------
server.tool(
  "ebay_get_orders",
  "List recent eBay orders (buyer, items, totals, fulfillment status) via the " +
    "Sell Fulfillment API. Requires EBAY_OAUTH_TOKEN (user access token with " +
    "sell.fulfillment scope) in the environment.",
  {
    limit: z.number().int().min(1).max(50).default(10),
  },
  async ({ limit }) => {
    const token = process.env.EBAY_OAUTH_TOKEN;
    if (!token) {
      return errorResult(
        new Error(
          "EBAY_OAUTH_TOKEN missing. Create a keyset at developer.ebay.com, mint a " +
            "user access token with scope sell.fulfillment (use the 'Get a User Token' " +
            "flow), then set EBAY_OAUTH_TOKEN in .env."
        )
      );
    }
    try {
      const res = await fetch(
        `${EBAY_API_BASE}/sell/fulfillment/v1/order?limit=${limit}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          `eBay API error (HTTP ${res.status}): ${JSON.stringify(json).slice(0, 400)}`
        );
      }
      const orders = (json.orders || []).map((o) => ({
        order_id: o.orderId,
        created: o.creationDate,
        status: o.orderFulfillmentStatus,
        total: o.pricingSummary?.total,
        buyer: o.buyer?.username,
        ship_to: o.fulfillmentStartInstructions?.[0]?.shippingStep?.shipTo,
        items: (o.lineItems || []).map((li) => ({
          title: li.title,
          sku: li.sku,
          qty: li.quantity,
          price: li.lineItemCost,
        })),
      }));
      return textResult({ total: json.total ?? orders.length, orders });
    } catch (e) {
      return errorResult(e);
    }
  }
);

// ---------------------------------------------------------------------------
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("ebay-cj-mcp server running on stdio");
