# ebay-cj-mcp

MCP server that gives Claude real-data tools for an eBay + CJ Dropshipping
operation: live CJ prices/stock/shipping, eBay orders, and a margin calculator
with real eBay fees.

## Tools

| Tool | Needs keys? | What it does |
|---|---|---|
| `margin_calc` | No | True eBay net profit: final value fee (13.6%) + $0.40 per-order + ads + supplier landed cost |
| `cj_search_products` | CJ | Search the CJ catalog by keyword (pid, name, price, image) |
| `cj_get_product` | CJ | Product details + variants (vid, price, weight) |
| `cj_check_stock` | CJ | Warehouse stock per country for a variant — check US stock before listing |
| `cj_freight_calc` | CJ | Shipping options + cost (default US warehouse → US buyer) |
| `ebay_get_orders` | eBay | Recent orders with buyer, ship-to address, items, totals |

## Setup

```bash
cd tools/ebay-cj-mcp
npm install
cp .env.example .env     # then edit .env with your real keys
```

### Getting the keys

1. **CJ Dropshipping** — log in to cjdropshipping.com → **My CJ → API** →
   generate an API key. Put your CJ login email in `CJ_EMAIL` and the key in
   `CJ_API_KEY`.
2. **eBay** — register (free) at **developer.ebay.com** → create an
   application keyset → use the *Get a User Token* flow (Authorization Code
   grant) with scope `sell.fulfillment` → put the user access token in
   `EBAY_OAUTH_TOKEN`. (User tokens expire after ~2 hours; re-mint when needed
   or extend the server with refresh-token support.)

### Connect to Claude Code (CLI)

```bash
claude mcp add ebay-cj -- node /absolute/path/to/tools/ebay-cj-mcp/index.js
```

### Connect to Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "ebay-cj": {
      "command": "node",
      "args": ["/absolute/path/to/tools/ebay-cj-mcp/index.js"]
    }
  }
}
```

## Smoke test (no keys needed)

```bash
npm test
```

Boots the server over stdio, lists the tools, and runs a `margin_calc`
example. CJ/eBay tools return a clear error message until keys are configured.

## Security

- Keys live only in `.env` (gitignored) or real environment variables.
- Never paste keys into a chat, a commit, or a screenshot.
- The eBay token here is scoped read-only-ish (`sell.fulfillment`); add more
  scopes only when you add tools that need them.

## Notes

- CJ API base: `https://developers.cjdropshipping.com/api2.0/v1` (override
  with `CJ_API_BASE` if CJ moves endpoints).
- eBay fee model in `margin_calc` matches basic categories for sales under
  $150 (13.6% + $0.40; $0.30 per-order at $10 or less). Adjust `fee_rate`
  per category if needed.
