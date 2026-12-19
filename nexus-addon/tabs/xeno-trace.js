// An Ancient moon's site type is not in any API answer: the game client derives
// it from the moon id (xeno chunk, `C`/`A`: FNV-1a of "xeno-trace|<id>" plus a
// murmur3 finaliser, mod the 4 types). Same code, so it matches what the game shows.
export const XENO_TRACES = ['ruins', 'spire', 'observatory', 'necropolis'];
export function xenoTrace(moonId) {
  const s = `xeno-trace|${Math.floor(Number(moonId) || 0)}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  h ^= h >>> 16; h = Math.imul(h, 2246822507) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 3266489909) >>> 0;
  h ^= h >>> 16;
  return XENO_TRACES[(h >>> 0) % XENO_TRACES.length];
}
