// GENERATED from mcp/src/subgraph/fact-owner.ts by skill/scripts/sync-forget.mjs. Do not edit.
/** The owner (field 3) of an encoded fact record; `undefined` when it cannot be read. */
export function factOwner(payload: Buffer): string | undefined {
  let at = 0;
  const varint = (): number | undefined => {
    for (let value = 0, shift = 0; at < payload.length && shift < 35; shift += 7) {
      const byte = payload[at++];
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    return undefined;
  };
  while (at < payload.length) {
    const key = varint();
    if (key === undefined) return undefined;
    const wireType = key % 8;
    if (wireType === 2) {
      const length = varint();
      if (length === undefined || at + length > payload.length) return undefined;
      if (Math.floor(key / 8) === 3) return payload.toString('utf-8', at, at + length);
      at += length;
    } else if (wireType === 0) {
      if (varint() === undefined) return undefined;
    } else if (wireType === 1) {
      at += 8;
    } else {
      return undefined;
    }
  }
  return undefined;
}
