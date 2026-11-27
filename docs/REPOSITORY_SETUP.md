# Repository Setup — SW RDC

This file is the source of truth for the new standalone repository identity.

## Exact details

| Field | Value |
| --- | --- |
| Repository name | `sw-rdc` |
| Repository owner used in this package | `Schema-Weaver` |
| Repository URL | https://github.com/Schema-Weaver/sw-rdc |
| Description | Revenue Data Connector (SW RDC) — Read-only, zero-storage revenue data connector and MCP engine for Razorpay, Stripe, Cashfree, and billing APIs. |
| Display name | SW RDC |
| Subtitle | Revenue Data Connector |
| npm package | `@schema-weaver/rdc` |
| CLI binary | `sw-rdc` |
| License | MIT |
| Node requirement | `>= 18` |

## Files carrying the identity

- `package.json` — package name, description, repository, bugs, homepage, keywords, `bin.sw-rdc`
- `package-lock.json` — root package name and binary
- `README.md` — title, description, install command, examples, repo link
- `src/mcp/server.ts` — MCP `SERVER_NAME`
- `src/mcp/cli.ts` — CLI `USAGE`
- `src/providers/razorpay/client.ts` — HTTP `User-Agent`
- `docs/MCP_AND_CLI.md` — CLI examples and MCP client config
- `docs/ARCHITECTURE_AND_AGENT_SPEC.md` — architecture naming
- `docs/IMPLEMENTATION.md` — implementation naming
- `docs/TOOLS_AND_RESOURCES.md` — runtime catalog command
- `docs/RAZORPAY_MCP_TOOL_CATALOG.md` — package identity

## GitHub creation checklist

1. Create a new public repository named `sw-rdc`.
2. Paste the exact description from the table above.
3. Add a `README.md` (this package already has one).
4. Add an MIT `LICENSE` (included).
5. Suggested topics:
   `schema-weaver`, `rdc`, `revenue-data-connector`, `razorpay`, `stripe`, `cashfree`, `billing`, `mcp`, `model-context-protocol`, `read-only`, `zero-storage`, `typescript`.
6. Push this package as the repository root.
7. After the repo exists, verify these URLs:
   - https://github.com/Schema-Weaver/sw-rdc
   - https://github.com/Schema-Weaver/sw-rdc/issues

## Optional GitHub CLI command

`gh` is not installed in the current environment. If you install it later, you can create the remote with:

```bash
gh repo create Schema-Weaver/sw-rdc --public \
  --description "Revenue Data Connector (SW RDC) — Read-only, zero-storage revenue data connector and MCP engine for Razorpay, Stripe, Cashfree, and billing APIs." \
  --source . --remote origin --push
```

If the repository will live under a different owner, replace `Schema-Weaver` everywhere in this document and in `package.json` / `README.md`.

## Pre-publish verification

```bash
npm install
npm run typecheck
npm test
npm run build
node dist/cli.cjs list-tools
node dist/cli.cjs help
```

Expected:

- 75 tests pass
- 33 tools in `list-tools`
- CLI help shows `sw-rdc`
- No old `@schema-weaver/payment-connector` or `sw-payment-connector` references remain
