# Release-candidate run of the MCP server against staging

The built server (`mcp/dist`) over stdio, on a fresh throwaway account, with invented facts.
Staging only: `preload.cjs` refuses any other TotalReclaw host and marks every request as a test.

```bash
cd mcp && npm install && npm run build
node tests/e2e/rc/run.mjs write sensitive       # areas share one account
node tests/e2e/rc/run.mjs pin                   # another process, another account
node tests/e2e/complete-forget-staging-e2e.mjs  # complete forget has its own script
```

| Area | Checks |
|------|--------|
| `write` | first write of a new account, 15 long facts in several operations, recall |
| `second` | two writes in a row on a new account |
| `sensitive` | a secret in a fact or its reason is not stored |
| `debrief` | the same for `totalreclaw_debrief` |
| `pin` | pin, the confirmations, unpin, forget |

Each run prints PASS or FAIL lines, the operation hashes, and how often the server log said
"not deployed" (AA20). The phrase is generated in memory and the run checks that no file or log line holds it.
The first run downloads the embedding model.
