/**
 * The rows this plugin wrote and no search has returned yet grow with an import:
 * hundreds, which core would have to parse for every new fact. Every rule of the
 * write gate and of the same-fact judge needs the same text or a cosine of at
 * least 0.64, so only the own rows that can meet that are passed on. Comparing
 * them here is only arithmetic.
 */

/** Below core's lowest floor (0.64 for the judge, 0.65 for `contained`). */
const MAY_MATCH_COSINE = 0.6;

export interface OwnRowContent {
  text: string;
  embedding: number[] | null;
}

export interface Incoming extends OwnRowContent {
  /** The write gate's cosine threshold, which a setting can put below the floor. */
  threshold?: number;
}

/** Looser than core's exact match: nothing it calls equal is told apart here. */
const loose = (text: string): string => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

function unit(vector: number[] | null): Float32Array | null {
  if (!vector?.length) return null;
  const length = Math.hypot(...vector);
  return length > 0 ? Float32Array.from(vector, (x) => x / length) : null;
}

/** Four at a time: an import runs this a million times. */
function dot(a: Float32Array, b: Float32Array): number {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  let i = 0;
  for (; i + 3 < a.length; i += 4) {
    s0 += a[i] * b[i];
    s1 += a[i + 1] * b[i + 1];
    s2 += a[i + 2] * b[i + 2];
    s3 += a[i + 3] * b[i + 3];
  }
  for (; i < a.length; i++) s0 += a[i] * b[i];
  return s0 + s1 + s2 + s3;
}

/**
 * Keeps the decoded text and vector of each own row, by its ciphertext, which is
 * new for every write. `read` returns null for a row that cannot be read.
 */
export function createOwnRowFilter<R extends { encryptedBlob: string }>(read: (row: R) => OwnRowContent | null) {
  let kept = new Map<string, { text: string; vector: Float32Array | null } | null>();
  const near = (own: R[], incoming: Incoming): R[] => {
    const text = loose(incoming.text);
    const vector = unit(incoming.embedding);
    // A little under the threshold: these vectors are single precision.
    const floor = Math.min(MAY_MATCH_COSINE, (incoming.threshold ?? 1) - 0.001);
    const next: typeof kept = new Map();
    const out = own.filter((row) => {
      let entry = kept.get(row.encryptedBlob);
      if (entry === undefined) {
        const content = read(row);
        entry = content && { text: loose(content.text), vector: unit(content.embedding) };
      }
      next.set(row.encryptedBlob, entry);
      if (!entry) return false;
      if (entry.text === text) return true;
      if (!vector || entry.vector?.length !== vector.length) return false;
      return dot(vector, entry.vector) >= floor;
    });
    kept = next; // rows that are gone or indexed are dropped
    return out;
  };
  /** Nothing decoded is kept after a forget, or for another account. */
  near.clear = () => kept.clear();
  return near;
}
