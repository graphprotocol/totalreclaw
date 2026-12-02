/** A uniform random integer in [0, n), n <= 256. Bytes that would favour low values are redrawn. */
function randomInt(n: number): number {
  const limit = 256 - (256 % n);
  const byte = new Uint8Array(1);
  do crypto.getRandomValues(byte);
  while (byte[0] >= limit);
  return byte[0] % n;
}

/**
 * `count` distinct 0-based positions out of `total`, ascending, from crypto
 * randomness. Never the same set as `previous`.
 */
export function pickPositions(total: number, count: number, previous: number[] = []): number[] {
  for (;;) {
    const pool = Array.from({ length: total }, (_, i) => i);
    const picked: number[] = [];
    while (picked.length < count) picked.push(...pool.splice(randomInt(pool.length), 1));
    picked.sort((a, b) => a - b);
    if (picked.join() !== previous.join()) return picked;
  }
}
