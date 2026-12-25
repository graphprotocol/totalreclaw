export const consolidateToolDefinition = {
  name: 'totalreclaw_consolidate',
  description: `Cluster near-duplicates, merge each to best. Not available yet.
INVOKE WHEN USER SAYS:
- "clean up / dedupe my memory"
- "lots of duplicates — consolidate"
- "consolidate" / "consolidation" (explicit)
- after big totalreclaw_import_from
DOES: cosine cluster via Rust WASM, delete redundant (unless dry_run).
WHEN NOT TO USE:
- managed service — no on-chain batch delete
- specific deletes → totalreclaw_forget
- unsure → dry_run=true first
PARAMS: dry_run (def false).`,
  inputSchema: {
    type: 'object',
    properties: {
      dry_run: {
        type: 'boolean',
        description: 'Preview consolidation without deleting (default: false)',
      },
    },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
  },
};
