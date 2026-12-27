/**
 * In-memory DataEdge V1 / V2 subgraph for the fact-id tests.
 *
 * V1 keys a fact by the payload id; V2 by `<owner lowercase>:<payload id>`.
 * `fetch` is replaced by a stub that answers the GraphQL queries the MCP
 * server sends (blind-index search, `facts(id_in, owner)` by ids, broadened
 * search, the confirm lookup). A query that does not filter on both `id_in`
 * and `owner` is answered with an error, so a lookup by the wrong key shape
 * fails loudly.
 */

export type DataEdgeVersion = 'v1' | 'v2';

export interface FakeFact {
  /** Payload id (what a client writes). */
  payloadId: string;
  owner: string;
  encryptedBlob: string;
  encryptedEmbedding?: string;
  isActive: boolean;
  hashes: string[];
  timestamp?: string;
  /** Blind-index scheme of the fact (internal#573 guard). Absent = the subgraph has no such field for it. */
  indexScheme?: number;
}

export class FakeSubgraph {
  version: DataEdgeVersion;
  facts: FakeFact[] = [];
  /** Every GraphQL request body seen. */
  requests: Array<{ query: string; variables: Record<string, any> }> = [];
  /** When set, the next by-id answer is this body (to test unreadable answers). */
  override: ((query: string) => unknown | undefined) | null = null;
  private realFetch = globalThis.fetch;

  constructor(version: DataEdgeVersion) {
    this.version = version;
  }

  keyOf(f: FakeFact): string {
    return this.version === 'v2' ? `${f.owner.toLowerCase()}:${f.payloadId}` : f.payloadId;
  }

  add(f: Partial<FakeFact> & { payloadId: string; owner: string }): FakeFact {
    const fact: FakeFact = {
      encryptedBlob: 'aa',
      isActive: true,
      hashes: [],
      ...f,
    };
    this.facts.push(fact);
    return fact;
  }

  private row(f: FakeFact) {
    return {
      id: this.keyOf(f),
      owner: f.owner.toLowerCase(),
      encryptedBlob: f.encryptedBlob,
      encryptedEmbedding: f.encryptedEmbedding ?? null,
      decayScore: '1',
      timestamp: f.timestamp ?? '1700000000',
      createdAt: f.timestamp ?? '1700000000',
      isActive: f.isActive,
      contentFp: '',
      sequenceId: '1',
      version: 4,
      blockNumber: '1',
      ...(f.indexScheme === undefined ? {} : { indexScheme: f.indexScheme }),
    };
  }

  private answer(query: string, variables: Record<string, any>): unknown {
    const owner = String(variables.owner ?? '').toLowerCase();
    if (query.includes('SearchByBlindIndex') || query.includes('PaginateBlindIndex')) {
      const entries = this.facts
        .filter((f) => f.owner.toLowerCase() === owner && f.isActive && f.hashes.some((h) => variables.trapdoors.includes(h)))
        .map((f) => ({ id: `bi-${this.keyOf(f)}`, fact: { id: this.keyOf(f) } }));
      return { blindIndexes: entries };
    }
    if (query.includes('id_in')) {
      if (!owner) return { __error: 'owner filter missing' };
      const ids: string[] = variables.ids;
      let rows = this.facts
        .filter((f) => f.owner.toLowerCase() === owner && ids.includes(this.keyOf(f)))
        .map((f) => this.row(f));
      if (query.includes('isActive: true')) rows = rows.filter((r) => r.isActive);
      return { facts: rows };
    }
    if (query.includes('BroadenedSearch')) {
      return { facts: this.facts.filter((f) => f.owner.toLowerCase() === owner && f.isActive).map((f) => this.row(f)) };
    }
    return { __error: 'unsupported query' };
  }

  install(): void {
    globalThis.fetch = (async (_url: unknown, init: any) => {
      const { query, variables } = JSON.parse(init.body);
      this.requests.push({ query, variables });
      const forced = this.override?.(query);
      const data = forced !== undefined ? forced : this.answer(query, variables);
      if (data && (data as any).__error) {
        return new Response(JSON.stringify({ errors: [{ message: (data as any).__error }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data }), { status: 200 });
    }) as typeof fetch;
  }

  restore(): void {
    globalThis.fetch = this.realFetch;
  }

  /** Raw by-id answer text for the confirm poster (same data as the by-id query). */
  confirmPoster() {
    return async (_url: string, body: string) => {
      const { query, variables } = JSON.parse(body);
      this.requests.push({ query, variables });
      const data = this.answer(query, variables);
      return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
    };
  }
}
