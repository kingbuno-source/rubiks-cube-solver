// Two-phase Rubik's Cube solver, written fresh for make.fun's
// "Build the best Rubik's Cube solver, 29 November 2026" bounty.
// Node 22 runs this file as main.ts (plain JavaScript, no TS-only syntax).
// It reads /input/<id>/cube.txt (MAKEFUN_INPUT_DIR) and writes
// /output/<id>/solution.txt (MAKEFUN_OUTPUT_DIR): one run answers all
// 10 cubes of a set. The search is deterministic: it budgets work by
// node counts only, never the wall clock, so two runs write the same bytes.
//
// Method, designed here from the cube's geometry: Kociemba-style two
// phases. Phase 1 drives the cube into the subgroup G1 (corners and
// edges oriented, E-slice edges in the E slice) with an IDA* search over
// three coordinates (corner twist 2187, edge flip 2048, slice 495).
// Phase 2 solves inside G1 with only U/D quarter turns and R/L/F/B half
// turns, over three more coordinates (corner permutation 40320, UD-edge
// permutation 40320, E-edge permutation 24). All move and pruning tables
// are generated at startup by breadth-first search from the solved cube.
// The driver first finds any solution of at most 22 moves, then spends
// fixed node budgets trying to shorten it, down to 17 moves.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- cube geometry ----------
// Faces U R F D L B (0..5). A move number is face*3 + power: power 0 a
// clockwise quarter turn as seen looking at the face, 1 a half turn,
// 2 a counter-clockwise quarter turn. Each move counts one in the
// half-turn metric.
// Corners URF UFL ULB UBR DFR DLF DBL DRB (0..7); edges
// UR UF UL UB DR DF DL DB FR FL BL BR (0..11). A face turn is a
// permutation of the pieces plus orientation deltas: the piece now at
// position `to` came from position PERM[to], and its orientation gains
// DELTA[to]. These six turns are the cube's own geometry.
const FACES = 'URFDLB';
const AXIS = [0, 1, 2, 0, 1, 2]; // U/D axis 0, R/L axis 1, F/B axis 2
const CP = [
  [3, 0, 1, 2, 4, 5, 6, 7], // U
  [4, 1, 2, 0, 7, 5, 6, 3], // R
  [1, 5, 2, 3, 0, 4, 6, 7], // F
  [0, 1, 2, 3, 5, 6, 7, 4], // D
  [0, 2, 6, 3, 4, 1, 5, 7], // L
  [0, 1, 3, 7, 4, 5, 2, 6], // B
];
const CO = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const EP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], // U
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], // R
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], // F
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], // D
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], // L
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], // B
];
const EO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];
// Inverse edge permutations: the piece at position p moves to INV_EP[f][p].
const INV_EP = EP.map((perm) => {
  const inv = new Array(12);
  for (let to = 0; to < 12; to++) inv[perm[to]] = to;
  return inv;
});

// Facelet positions (0-based) of each corner and edge, Kociemba's net:
// faces in order U R F D L B, nine facelets each, read row by row.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------- facelet string <-> cubie state ----------
export function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col = s[CORNER_FACELET[i][ori]] + s[CORNER_FACELET[i][(ori + 1) % 3]] + s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.indexOf(col);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.indexOf(a + b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.indexOf(b + a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

export function toFacelets(cube) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) {
    for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + cube.co[i]) % 3]] = CORNER_COLOR[cube.cp[i]][n];
  }
  for (let i = 0; i < 12; i++) {
    for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + cube.eo[i]) % 2]] = EDGE_COLOR[cube.ep[i]][n];
  }
  return out.join('');
}

// Apply one quarter turn of face f to cubie arrays; returns fresh arrays.
export function turnCubies(cp, co, ep, eo, f) {
  const ncp = new Array(8);
  const nco = new Array(8);
  const nep = new Array(12);
  const neo = new Array(12);
  for (let i = 0; i < 8; i++) {
    ncp[i] = cp[CP[f][i]];
    nco[i] = (co[CP[f][i]] + CO[f][i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    nep[i] = ep[EP[f][i]];
    neo[i] = eo[EP[f][i]] ^ EO[f][i];
  }
  return [ncp, nco, nep, neo];
}

// ---------- coordinates ----------
// twist: corner orientations as a base-3 number over 7 corners (the 8th
// follows from the orientation sum being 0 mod 3). flip: edge
// orientations as bits over 11 edges (the 12th follows from even parity).
// slice: which 4 of the 12 edge positions hold the E-slice edges
// (FR FL BL BR), as a combination index 0..494. cpPerm: corner
// permutation as a Lehmer code 0..40319. epUD: permutation of the 8
// UD edges over the UD positions 0..40319 (defined in G1). epE:
// permutation of the 4 E edges over the E positions 0..23 (defined in G1).
function binom(n, k) {
  if (k < 0 || k > n || n < 0) return 0;
  if (k > n - k) k = n - k;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

export function twistOf(co) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
export function decodeTwist(t) {
  const co = new Array(8);
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = t % 3;
    t = (t / 3) | 0;
    sum += co[i];
  }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
export function flipOf(eo) {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
export function decodeFlip(f) {
  const eo = new Array(12);
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = f % 2;
    f = (f / 2) | 0;
    sum += eo[i];
  }
  eo[11] = sum % 2;
  return eo;
}
function sliceRaw(pos) {
  let idx = 0;
  for (let k = 0; k < 4; k++) idx += binom(pos[k], k + 1);
  return idx;
}
// The slice coordinate is 494 minus the raw combination index, so the
// solved state (E edges at positions 8, 9, 10, 11, raw 494) is 0, which
// the pruning search needs as its start.
export function sliceOf(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return 494 - sliceRaw(pos);
}
function slicePosIndex(pos) {
  return 494 - sliceRaw(pos);
}
export function decodeSlice(idx) {
  let raw = 494 - idx;
  const pos = new Array(4);
  for (let k = 3; k >= 0; k--) {
    let p = k;
    while (binom(p + 1, k + 1) <= raw) p++;
    pos[k] = p;
    raw -= binom(p, k + 1);
  }
  return pos;
}
function permCode(arr) {
  // Lehmer code of a permutation of 0..n-1.
  const n = arr.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (arr[j] < arr[i]) c++;
    idx += c * FACT[n - 1 - i];
  }
  return idx;
}
function decodePerm(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const arr = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const c = (idx / f) | 0;
    idx -= c * f;
    arr[i] = avail.splice(c, 1)[0];
  }
  return arr;
}
export function cpPermOf(cp) {
  return permCode(cp);
}
export function decodeCpPerm(idx) {
  return decodePerm(idx, 8);
}
export function epUDOf(ep) {
  return permCode(ep.slice(0, 8));
}
export function decodeEpUD(idx) {
  const ep = decodePerm(idx, 8);
  for (let i = 8; i < 12; i++) ep.push(i);
  return ep;
}
export function epEOf(ep) {
  return permCode(ep.slice(8, 12).map((x) => x - 8));
}
export function decodeEpE(idx) {
  const ep = [0, 1, 2, 3, 4, 5, 6, 7];
  for (const x of decodePerm(idx, 4)) ep.push(x + 8);
  return ep;
}

// One quarter turn of face f applied to a coordinate state.
function turnTwist(co, f) {
  const out = new Array(8);
  for (let i = 0; i < 8; i++) out[i] = (co[CP[f][i]] + CO[f][i]) % 3;
  return out;
}
function turnFlip(eo, f) {
  const out = new Array(12);
  for (let i = 0; i < 12; i++) out[i] = eo[EP[f][i]] ^ EO[f][i];
  return out;
}
function turnSlice(pos, f) {
  return pos.map((p) => INV_EP[f][p]).sort((a, b) => a - b);
}
function turnCp(cp, f) {
  const out = new Array(8);
  for (let i = 0; i < 8; i++) out[i] = cp[CP[f][i]];
  return out;
}
function turnEp(ep, f) {
  const out = new Array(12);
  for (let i = 0; i < 12; i++) out[i] = ep[EP[f][i]];
  return out;
}

// Build a move table: tab[state * W + j] is the state after move moves[j].
// Each coordinate value is decoded once; the quarter/half/counter turns
// of each face are chained from the quarter turn.
function buildTable(nStates, decode, turn, encode, moves) {
  const W = moves.length;
  const tab = new Uint16Array(nStates * W);
  const slot = new Map(moves.map((m, j) => [m, j]));
  for (let s = 0; s < nStates; s++) {
    const st = decode(s);
    for (let f = 0; f < 6; f++) {
      const c1 = turn(st, f);
      const c2 = turn(c1, f);
      const c3 = turn(c2, f);
      const chain = [c1, c2, c3];
      for (let p = 0; p < 3; p++) {
        const j = slot.get(f * 3 + p);
        if (j !== undefined) tab[s * W + j] = encode(chain[p]);
      }
    }
  }
  return tab;
}

// Breadth-first distances from the solved state (index 0) over a move set.
function buildPrune(moveTab, nStates, nMoves) {
  const dist = new Uint8Array(nStates).fill(255);
  dist[0] = 0;
  const q = new Int32Array(nStates);
  let head = 0;
  let tail = 0;
  q[tail++] = 0;
  while (head < tail) {
    const s = q[head++];
    const d = dist[s] + 1;
    const base = s * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const ns = moveTab[base + m];
      if (dist[ns] === 255) {
        dist[ns] = d;
        q[tail++] = ns;
      }
    }
  }
  return dist;
}

// Breadth-first distances over a PAIR of coordinates, from the solved
// pair (0, 0). A pair table is far stronger than the max of the two
// separate tables, because it sees how the two coordinates interact: a
// move that fixes one often breaks the other. tabA/tabB are the two
// coordinates' move tables (same move list, W columns); a pair state is
// a * nB + b. Any state the search never reaches (it should be none)
// falls back to 0, which can only weaken the heuristic, never overstate
// a distance.
function buildCombinedPrune(tabA, nA, tabB, nB, W) {
  const N = nA * nB;
  const dist = new Uint8Array(N).fill(255);
  dist[0] = 0;
  const q = new Int32Array(N);
  let head = 0;
  let tail = 0;
  q[tail++] = 0;
  while (head < tail) {
    const s = q[head++];
    const a = (s / nB) | 0;
    const b = s % nB;
    const d = dist[s] + 1;
    const baseA = a * W;
    const baseB = b * W;
    for (let m = 0; m < W; m++) {
      const ns = tabA[baseA + m] * nB + tabB[baseB + m];
      if (dist[ns] === 255) {
        dist[ns] = d;
        q[tail++] = ns;
      }
    }
  }
  for (let i = 0; i < N; i++) if (dist[i] === 255) dist[i] = 0;
  return dist;
}

// ---------- tables (built once at startup) ----------
const ALL_MOVES = [];
for (let m = 0; m < 18; m++) ALL_MOVES.push(m);
// G1 moves: U/D quarter turns and half turns, R/L/F/B half turns only.
const G1_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];
const G1_SLOT = new Int8Array(18).fill(-1);
G1_MOVES.forEach((m, j) => {
  G1_SLOT[m] = j;
});

export let twistMove;
export let flipMove;
export let sliceMove;
export let cpMove;
export let cpMoveG1;
export let epUDMove;
export let epEMove;
export let twistP;
export let flipP;
export let sliceP;
export let cpP;
export let epUDP;
export let epEP;
// Combined pair tables: the strong heuristics the search actually uses.
export let twistSliceP;
export let flipSliceP;
export let cpEpP;
export let epUDEpP;

export function buildTables() {
  twistMove = buildTable(2187, decodeTwist, turnTwist, twistOf, ALL_MOVES);
  flipMove = buildTable(2048, decodeFlip, turnFlip, flipOf, ALL_MOVES);
  sliceMove = buildTable(495, decodeSlice, turnSlice, slicePosIndex, ALL_MOVES);
  cpMove = buildTable(40320, decodeCpPerm, turnCp, cpPermOf, ALL_MOVES);
  // Corner-permutation distances inside G1 only: phase 2 may use no other
  // moves, so a table built over all 18 moves would understate the
  // remaining phase-2 depth and prune too weakly.
  cpMoveG1 = buildTable(40320, decodeCpPerm, turnCp, cpPermOf, G1_MOVES);
  epUDMove = buildTable(40320, decodeEpUD, turnEp, epUDOf, G1_MOVES);
  epEMove = buildTable(24, decodeEpE, turnEp, epEOf, G1_MOVES);
  twistP = buildPrune(twistMove, 2187, 18);
  flipP = buildPrune(flipMove, 2048, 18);
  sliceP = buildPrune(sliceMove, 495, 18);
  cpP = buildPrune(cpMoveG1, 40320, 10);
  epUDP = buildPrune(epUDMove, 40320, 10);
  epEP = buildPrune(epEMove, 24, 10);
  // Pair tables: (twist, slice) and (flip, slice) for phase 1, (corner
  // permutation, E permutation) and (UD-edge permutation, E permutation)
  // for phase 2. These are what make the search fast enough to matter.
  twistSliceP = buildCombinedPrune(twistMove, 2187, sliceMove, 495, 18);
  flipSliceP = buildCombinedPrune(flipMove, 2048, sliceMove, 495, 18);
  cpEpP = buildCombinedPrune(cpMoveG1, 40320, epEMove, 24, 10);
  epUDEpP = buildCombinedPrune(epUDMove, 40320, epEMove, 24, 10);
}

// ---------- search ----------
// Deterministic node budget: the only limit on a search attempt. The
// search never reads the clock, so two runs visit the same nodes and
// write the same bytes.
let nodes = 0;
let nodeLimit = 0;
export let statNodes1 = 0; // search1 calls (phase-1 nodes)
export let statNodes2 = 0; // search2 calls (phase-2 nodes)
export let statP2Attempts = 0; // phase-2 attempts started
const path1 = new Int8Array(24);
const path2 = new Int8Array(24);

let initCp;
let initEp;

// Phase-2 coordinates of the cube reached by path1[0..depth).
function g1Coords(depth) {
  let cp = initCp.slice();
  let ep = initEp.slice();
  for (let i = 0; i < depth; i++) {
    const m = path1[i];
    const f = (m / 3) | 0;
    for (let k = 0; k <= m % 3; k++) {
      const ncp = new Array(8);
      const nep = new Array(12);
      for (let t = 0; t < 8; t++) ncp[t] = cp[CP[f][t]];
      for (let t = 0; t < 12; t++) nep[t] = ep[EP[f][t]];
      cp = ncp;
      ep = nep;
    }
  }
  return [cpPermOf(cp), epUDOf(ep), epEOf(ep)];
}

// Phase 2: IDA* inside G1. Returns the move list from this state, or null.
function search2(cp, epUD, epE, depth, maxDepth, lastFace, secondLastFace) {
  nodes++;
  statNodes2++;
  if (nodes > nodeLimit) return null;
  const h = Math.max(cpEpP[cp * 24 + epE], epUDEpP[epUD * 24 + epE]);
  if (h === 0) return path2.slice(0, depth);
  if (depth + h > maxDepth) return null;
  if (depth === maxDepth) return null;
  for (let j = 0; j < 10; j++) {
    const m = G1_MOVES[j];
    const f = (m / 3) | 0;
    if (f === lastFace) continue;
    if (lastFace >= 0 && secondLastFace >= 0 && AXIS[f] === AXIS[lastFace] && AXIS[lastFace] === AXIS[secondLastFace]) continue;
    path2[depth] = m;
    const r = search2(cpMove[cp * 18 + m], epUDMove[epUD * 10 + j], epEMove[epE * 10 + j], depth + 1, maxDepth, f, lastFace);
    if (r) return r;
  }
  return null;
}

// Phase 1: IDA* towards G1, bounded by its own depth limit maxDepth1.
// At every G1 node it tries phase 2 with the moves left (maxTotal -
// depth); if that fails it keeps searching phase 1 deeper, since a later
// G1 state may solve inside the budget. The depth limit is what makes
// the heuristic bite: with maxDepth1 small, depth + h > maxDepth1 prunes
// most branches early, and the search is guided to G1 instead of
// wandering blind to depth 22.
function search1(twist, flip, slice, depth, maxDepth1, maxTotal, lastFace, secondLastFace) {
  nodes++;
  statNodes1++;
  if (nodes > nodeLimit) return null;
  if (twist === 0 && flip === 0 && slice === 0) {
    statP2Attempts++;
    const [cp, epUD, epE] = g1Coords(depth);
    const p2 = search2(cp, epUD, epE, 0, maxTotal - depth, -1, -1);
    if (p2) return Array.from(path1.slice(0, depth)).concat(Array.from(p2));
  }
  const h = Math.max(twistSliceP[twist * 495 + slice], flipSliceP[flip * 495 + slice]);
  if (depth + h > maxDepth1) return null;
  if (depth === maxDepth1) return null;
  for (let m = 0; m < 18; m++) {
    const f = (m / 3) | 0;
    if (f === lastFace) continue;
    if (lastFace >= 0 && secondLastFace >= 0 && AXIS[f] === AXIS[lastFace] && AXIS[lastFace] === AXIS[secondLastFace]) continue;
    path1[depth] = m;
    const r = search1(twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m], depth + 1, maxDepth1, maxTotal, f, lastFace);
    if (r) return r;
  }
  return null;
}

// One combined two-phase search for a solution of at most maxTotal moves:
// phase 1 deepens one level at a time from its heuristic lower bound, so
// the first G1 states tried are the shallowest ones and phase 2 gets the
// most moves left.
export function combinedSearch(cube, maxTotal) {
  initCp = cube.cp;
  initEp = cube.ep;
  const t0 = twistOf(cube.co);
  const f0 = flipOf(cube.eo);
  const s0 = sliceOf(cube.ep);
  const h1 = Math.max(twistSliceP[t0 * 495 + s0], flipSliceP[f0 * 495 + s0]);
  for (let d1 = h1; d1 <= maxTotal; d1++) {
    const r = search1(t0, f0, s0, 0, d1, maxTotal, -1, -1);
    if (r) return r;
    if (nodes > nodeLimit) return null;
  }
  return null;
}

export function getNodes() {
  return nodes;
}
export function setNodeLimit(n) {
  nodeLimit = n;
}

// Per-cube driver: first find any solution of at most 22 moves, then
// spend fixed node budgets trying to shorten it, one move at a time.
// Node budgets, measured on the practice set: a first solution of at most
// 22 moves takes roughly 8-15M nodes per cube, and each shortening
// attempt a few million. At ~25M nodes/second locally this keeps a whole
// 10-cube set well inside the 60-second wall even on a slower container.
const FIRST_BUDGET = 20000000;
const FIRST_RETRY_BUDGET = 50000000;
const IMPROVE_BUDGET = 20000000;
const IMPROVE_FLOOR = 16;

export function solveCube(cube) {
  nodes = 0;
  nodeLimit = FIRST_BUDGET;
  let best = combinedSearch(cube, 22);
  if (!best) {
    nodes = 0;
    nodeLimit = FIRST_RETRY_BUDGET;
    best = combinedSearch(cube, 22);
  }
  if (!best) return [];
  let target = best.length - 1;
  while (target >= IMPROVE_FLOOR) {
    nodes = 0;
    nodeLimit = IMPROVE_BUDGET;
    const shorter = combinedSearch(cube, target);
    if (!shorter) break;
    best = shorter;
    target = best.length - 1;
  }
  return best;
}

// ---------- main ----------
// Run the entry loop only when this file is the program being run
// (node /bot/main.ts), not when it is imported by a test harness.
function isMainEntry() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

function main() {
  buildTables();
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const facelets = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(facelets);
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const moves = solveCube(cube);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

if (isMainEntry()) main();
