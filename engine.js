// Trail-loop optimizer engine. Runs as a Web Worker in the browser and as a module in Node (for testing).
// It is a JavaScript port of the Anchorage notebook's trail_search.py (scoring, beam search) and of the
// C engine used for the overnight runs (annealing moves, exhaustive descent, elite polishing).
"use strict";

// ---------------------------------------------------------------- settings (notebook defaults)
const DEFAULTS = {
  PROFILE_STEP_M: 100, GRADE_STEP_M: 400, ELEVATION_SMOOTHING_WINDOW: 7, ALIGNMENT_MODE: "stretch",
  MIN_DISTANCE_RATIO: 0.95, MAX_DISTANCE_RATIO: 1.06, MAX_REPEAT_M: 1000, REPEAT_PENALTY_PER_KM: 5.0,
  FEATURE_MIN_PROMINENCE_FT: 200, FEATURE_WINDOW_MI: 0.6,
  W_ELEVATION: 1.0, HIGH_GROUND_WEIGHT: 2.0, FEATURE_WINDOW_WEIGHT: 1.5, MAIN_CLIMB_WINDOW_WEIGHT: 4.0,
  W_GRADE: 2.0, W_FEATURES: 0.25, W_MAIN_CLIMB: 0.6, W_GAIN: 40.0, W_LOSS: 20.0, W_DISTANCE: 300.0,
  START_MIN_SPACING_M: 400, REACH_STEP_M: 50, BEAM_PER_NODE: 10, BEAM_BUCKET_M: 200, BEAM_CLOSE_SEARCHES: 40,
  LOOKAHEAD_WEIGHT: 1.0, LOOKAHEAD_STEP_M: 100, BEAM_REPEAT_EQUIV_ERROR_M: 50,
  REROUTE_MAX_SEGMENT_M: 6000, DETOUR_LENGTH_RANGE: [0.5, 1.8], GUIDED_VIA_SIGMA_M: 30,
  // move mix used by the overnight engine: guided, random detour, shortcut, rotate, reverse, sub-loop reverse, two-waypoint
  MOVE_PROBABILITIES: [0.40, 0.12, 0.12, 0.12, 0.04, 0.10, 0.10],
};
const FT = 3.28084, MI = 1 / 1609.344;

// ---------------------------------------------------------------- small helpers
function haversine(lon1, lat1, lon2, lat2) {
  const R = 6371000, r = Math.PI / 180, p1 = lat1 * r, p2 = lat2 * r, dp = (lat2 - lat1) * r, dl = (lon2 - lon1) * r;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function smooth(arr, w) {  // same as the notebook's smooth_array (edge padding, centred box filter)
  const n = arr.length; if (w <= 1 || n < w) return Float64Array.from(arr);
  const pl = w >> 1, out = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < w; k++) { const j = Math.min(n - 1, Math.max(0, i - pl + k)); s += arr[j]; } out[i] = s / w; }
  return out;
}
function interp(x, xp, fp) {  // numpy.interp for one value, xp sorted
  const n = xp.length; if (x < xp[0]) return fp[0]; if (x >= xp[n - 1]) return fp[n - 1];  // ties: last matching xp, like numpy
  let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xp[m] <= x) lo = m; else hi = m; }
  const dx = xp[lo + 1] - xp[lo]; return dx > 0 ? fp[lo] + (fp[lo + 1] - fp[lo]) * (x - xp[lo]) / dx : fp[lo];
}
// scipy.signal.find_peaks(x, prominence=p): local maxima (plateau midpoints) with prominence >= p
function findPeaks(x, minProm) {
  const n = x.length, peaks = [];
  let i = 1; const imax = n - 1;
  while (i < imax) {
    if (x[i - 1] < x[i]) {
      let ia = i + 1; while (ia < imax && x[ia] === x[i]) ia++;
      if (x[ia] < x[i]) { peaks.push((i + ia - 1) >> 1); i = ia; }
    }
    i++;
  }
  return peaks.filter(p => {
    let lm = x[p], rm = x[p];
    for (let j = p; j >= 0 && x[j] <= x[p]; j--) if (x[j] < lm) lm = x[j];
    for (let j = p; j <= n - 1 && x[j] <= x[p]; j++) if (x[j] < rm) rm = x[j];
    return x[p] - Math.max(lm, rm) >= minProm;
  });
}
function rng(seed) {  // sfc32
  let a = 0x9E3779B9 ^ seed, b = 0x243F6A88 + seed * 7919, c = 0xB7E15162 ^ (seed * 104729), d = 1;
  const f = () => { a |= 0; b |= 0; c |= 0; d |= 0; const t = (((a + b) | 0) + d) | 0; d = (d + 1) | 0; a = b ^ (b >>> 9); b = (c + (c << 3)) | 0; c = (c << 21) | (c >>> 11); c = (c + t) | 0; return (t >>> 0) / 4294967296; };
  for (let k = 0; k < 15; k++) f();
  return f;
}
class Heap {  // binary min-heap of (key, value)
  constructor(cap) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); this.n = 0; }
  push(key, val) {
    if (this.n >= this.k.length) { const k = new Float64Array(this.k.length * 2), v = new Int32Array(this.k.length * 2); k.set(this.k); v.set(this.v); this.k = k; this.v = v; }
    let i = this.n++; const K = this.k, V = this.v;
    while (i > 0) { const p = (i - 1) >> 1; if (K[p] <= key) break; K[i] = K[p]; V[i] = V[p]; i = p; }
    K[i] = key; V[i] = val;
  }
  pop() {  // returns value; key in this.lastKey
    const K = this.k, V = this.v, topK = K[0], topV = V[0]; const n = --this.n; const lk = K[n], lv = V[n];
    let i = 0;
    while (true) { let c = 2 * i + 1; if (c >= n) break; if (c + 1 < n && K[c + 1] < K[c]) c++; if (K[c] >= lk) break; K[i] = K[c]; V[i] = V[c]; i = c; }
    K[i] = lk; V[i] = lv; this.lastKey = topK; return topV;
  }
}

// ---------------------------------------------------------------- target from GPX points
// pts: array of [lon, lat, ele]. Mirrors load_gpx_grade_profile + detect_target_features.
function buildTarget(pts, S) {
  const n = pts.length; if (n < 2) throw new Error("The GPX has fewer than 2 points with elevation.");
  const dist = new Float64Array(n), ele = new Float64Array(n);
  ele[0] = pts[0][2];
  for (let i = 1; i < n; i++) { dist[i] = dist[i - 1] + haversine(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]); ele[i] = pts[i][2]; }
  const sm = smooth(ele, S.ELEVATION_SMOOTHING_WINDOW), total = dist[n - 1];
  if (!(total > 1000)) throw new Error("The GPX track is too short (under 1 km).");
  const ts = []; for (let i = 0; i * S.PROFILE_STEP_M < total; i++) ts.push(i * S.PROFILE_STEP_M); ts.push(total);
  const se = ts.map(s => interp(s, dist, sm)), rel = Float64Array.from(se, v => v - se[0]);
  let gain = 0, loss = 0; for (let i = 1; i < rel.length; i++) { const d = rel[i] - rel[i - 1]; if (d > 0) gain += d; else loss -= d; }
  const prom = S.FEATURE_MIN_PROMINENCE_FT / FT;
  const feats = [...findPeaks(rel, prom).map(i => ({ kind: "peak", index: i })), ...findPeaks(rel.map(v => -v), prom).map(i => ({ kind: "valley", index: i }))];
  for (const f of feats) { f.distance = ts[f.index]; f.elevation = rel[f.index]; }
  feats.sort((a, b) => a.distance - b.distance);
  const peaks = feats.filter(f => f.kind === "peak");
  let summit = 0;
  if (peaks.length) summit = peaks.reduce((a, b) => (b.elevation > a.elevation ? b : a)).index;
  else for (let i = 0; i < rel.length; i++) if (rel[i] > rel[summit]) summit = i;
  const prev = peaks.filter(f => f.index < summit).map(f => f.index), from = prev.length ? Math.max(...prev) : 0;
  let low = from; for (let i = from; i <= summit; i++) if (rel[i] < rel[low]) low = i;
  const thr = rel[low] + 0.15 * (rel[summit] - rel[low]);
  let base = summit; while (base > low && rel[base] > thr) base--;
  const mc = { base_distance: ts[base], summit_distance: ts[summit], base_elevation: rel[base], summit_elevation: rel[summit],
    gain: rel[summit] - rel[base], length: ts[summit] - ts[base] };
  // raw track for drawing (lon, lat) thinned to ~every 20 m
  const track = []; let last = -1e9;
  for (let i = 0; i < n; i++) if (dist[i] - last >= 20 || i === n - 1) { track.push([pts[i][0], pts[i][1]]); last = dist[i]; }
  return { ts, T: Array.from(rel), total, gain, loss, features: feats, main_climb: mc, track };
}

// ---------------------------------------------------------------- model
function buildModel(net, target, opts = {}) {
  const S = Object.assign({}, DEFAULTS, opts.settings || {});
  const blocked = new Set((opts.blockTypes || []).map(t => net.types.indexOf(t)).filter(i => i >= 0));
  // 1. keep edges whose trail type is allowed, then the largest connected piece of what's left
  const keep = [];
  for (let e = 0; e < net.edges.length; e++) if (!blocked.has(net.phys[net.edges[e][2]].t)) keep.push(e);
  const par = new Int32Array(net.nodes.length).map((_, i) => i);
  const find = x => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
  for (const e of keep) { const a = find(net.edges[e][0]), b = find(net.edges[e][1]); if (a !== b) par[a] = b; }
  const size = new Map(); for (const e of keep) { const r = find(net.edges[e][0]); size.set(r, (size.get(r) || 0) + net.edges[e][4]); }
  let root = -1, best = -1; for (const [r, s] of size) if (s > best) { best = s; root = r; }
  const E0 = keep.filter(e => find(net.edges[e][0]) === root);
  const nodeMap = new Map(), nodes = [];
  for (const e of E0) for (const k of [0, 1]) { const n = net.edges[e][k]; if (!nodeMap.has(n)) { nodeMap.set(n, nodes.length); nodes.push(n); } }
  const physMap = new Map(), physOrig = [];
  for (const e of E0) { const p = net.edges[e][2]; if (!physMap.has(p)) { physMap.set(p, physOrig.length); physOrig.push(p); } }
  const N = nodes.length, NE = E0.length, NP = physOrig.length;
  const M = { S, net, N, NE, NP, nodesOrig: Int32Array.from(nodes), edgeOrig: Int32Array.from(E0), physOrig: Int32Array.from(physOrig) };
  M.Eu = new Int32Array(NE); M.Ev = new Int32Array(NE); M.Ep = new Int32Array(NE); M.Edist = new Float64Array(NE); M.Ez0 = new Float64Array(NE);
  M.Eoff = new Int32Array(NE + 1);
  E0.forEach((e, i) => { M.Eoff[i + 1] = M.Eoff[i] + net.edges[e][6].length; });
  M.Elen = new Float64Array(M.Eoff[NE]); M.Eelev = new Float64Array(M.Eoff[NE]); M.Eend = new Float64Array(NE);
  E0.forEach((e, i) => {
    const r = net.edges[e]; M.Eu[i] = nodeMap.get(r[0]); M.Ev[i] = nodeMap.get(r[1]); M.Ep[i] = physMap.get(r[2]); M.Edist[i] = r[4]; M.Ez0[i] = r[5];
    M.Elen.set(r[6], M.Eoff[i]); M.Eelev.set(r[7], M.Eoff[i]); M.Eend[i] = r[7][r[7].length - 1];
  });
  M.physlen = new Float64Array(NP); for (let i = 0; i < NE; i++) M.physlen[M.Ep[i]] = M.Edist[i];
  M.lonlat = nodes.map(n => net.nodes[n]);
  // adjacency (CSR, in edge order like the notebook)
  M.adjStart = new Int32Array(N + 1); for (let i = 0; i < NE; i++) M.adjStart[M.Eu[i] + 1]++;
  for (let n = 0; n < N; n++) M.adjStart[n + 1] += M.adjStart[n];
  M.adj = new Int32Array(NE); { const fill = M.adjStart.slice(0, N); for (let i = 0; i < NE; i++) M.adj[fill[M.Eu[i]]++] = i; }
  const key = new Map(); for (let i = 0; i < NE; i++) key.set(M.Eu[i] + "," + M.Ev[i] + "," + M.Ep[i], i);
  M.Erev = new Int32Array(NE); for (let i = 0; i < NE; i++) { const r = key.get(M.Ev[i] + "," + M.Eu[i] + "," + M.Ep[i]); M.Erev[i] = r === undefined ? -1 : r; }
  // node elevations: mean of trail-end elevations
  const zs = new Float64Array(N), zc = new Float64Array(N);
  for (let i = 0; i < NE; i++) { zs[M.Eu[i]] += M.Ez0[i]; zc[M.Eu[i]]++; zs[M.Ev[i]] += M.Ez0[i] + M.Eend[i]; zc[M.Ev[i]]++; }
  M.Z = Float64Array.from(zs, (s, i) => s / zc[i]);
  // route shape: loop or one-way, optional fixed start / finish (snapped to the nearest junction)
  const ro = opts.route || {};
  M.loop = ro.mode !== "oneway";
  const nearest = ll => { if (!ll) return [-1, 0]; let b = -1, bd = Infinity; for (let n = 0; n < N; n++) { const d = haversine(ll[0], ll[1], M.lonlat[n][0], M.lonlat[n][1]); if (d < bd) { bd = d; b = n; } } return [b, bd]; };
  [M.startNode, M.startSnap] = nearest(ro.start);
  [M.finishNode, M.finishSnap] = M.loop ? [-1, 0] : nearest(ro.finish);
  if (!M.loop && M.startNode >= 0 && M.startNode === M.finishNode) { M.loop = true; M.finishNode = -1; }
  // move mix: 0 guided, 1 random detour, 2 shortcut, 3 rotate start, 4 reverse, 5 sub-loop reverse, 6 two-waypoint, 7 move finish, 8 move start
  const MP = S.MOVE_PROBABILITIES.slice(0, 7).concat([0.12, 0.12]);
  if (!M.loop || M.startNode >= 0) MP[3] = 0;
  if (!M.loop && (M.startNode >= 0 || M.finishNode >= 0)) MP[4] = 0;
  if (M.loop || M.finishNode >= 0) MP[7] = 0;
  if (M.loop || M.startNode >= 0) MP[8] = 0;
  M.moveP = MP;
  // 2. target arrays (scoring)
  const ts = Float64Array.from(target.ts), T = Float64Array.from(target.T), NT = ts.length;
  M.ts = ts; M.T = T; M.NT = NT; M.Dt = target.total;
  M.minT = M.Dt * S.MIN_DISTANCE_RATIO; M.maxT = M.Dt * S.MAX_DISTANCE_RATIO;
  M.tgain = target.gain; M.tloss = target.loss; M.features = target.features; M.mc = target.main_climb;
  const win = S.FEATURE_WINDOW_MI / MI, top = Math.max(Math.max(...T), 1);
  M.W = new Float64Array(NT);
  for (let i = 0; i < NT; i++) {
    let w = 1 + S.HIGH_GROUND_WEIGHT * Math.min(1, Math.max(0, T[i] / top));
    for (const f of M.features) if (Math.abs(ts[i] - f.distance) <= win) w += S.FEATURE_WINDOW_WEIGHT;
    if (ts[i] >= M.mc.base_distance - win / 2 && ts[i] <= M.mc.summit_distance + win / 2) w += S.MAIN_CLIMB_WINDOW_WEIGHT;
    M.W[i] = w;
  }
  M.Wsum = M.W.reduce((a, b) => a + b, 0);
  M.tail = new Float64Array(NT + 1); for (let i = NT - 1; i >= 0; i--) M.tail[i] = M.tail[i + 1] + M.W[i] * T[i] * T[i];
  M.tailB = new Float64Array(NT + 1); M.tailC = new Float64Array(NT + 1);
  for (let i = NT - 1; i >= 0; i--) { M.tailB[i] = M.tailB[i + 1] + M.W[i] * T[i]; M.tailC[i] = M.tailC[i + 1] + M.W[i]; }
  const gs = []; for (let i = 0; i * S.GRADE_STEP_M < M.Dt; i++) gs.push(i * S.GRADE_STEP_M); gs.push(M.Dt);
  M.GS = Float64Array.from(gs); M.GT = Float64Array.from(gs, s => interp(s, ts, T)); M.NG = gs.length;
  const range = d => { let lo = -1, hi = -1; for (let i = 0; i < NT; i++) if (Math.abs(ts[i] - d) <= win) { if (lo < 0) lo = i; hi = i; } return [lo, hi]; };
  M.fr = M.features.map(f => range(f.distance)); M.fkind = M.features.map(f => (f.kind === "peak" ? 1 : 0)); M.felev = M.features.map(f => f.elevation);
  [M.slo, M.shi] = range(M.mc.summit_distance); [M.blo, M.bhi] = range(M.mc.base_distance);
  M.stretch = S.ALIGNMENT_MODE === "stretch";
  // buffers
  const maxPts = M.Eoff[NE] * 3 + 16;
  M.posb = new Float64Array(maxPts); M.elevb = new Float64Array(maxPts); M.Rb = new Float64Array(NT); M.Rg = new Float64Array(M.NG);
  M.pcount = new Int32Array(NP); M.mark = new Uint8Array(NP); M.blocked = new Uint8Array(NP);
  M.dA = new Float64Array(N); M.dB = new Float64Array(N); M.dC = new Float64Array(N);
  M.pA = new Int32Array(N); M.pB = new Int32Array(N); M.pC = new Int32Array(N); M.heap = new Heap(NE + N + 16);
  return M;
}

// all-pairs trail distances and reachability tables (only needed for the beam search)
function prepareSearch(M) {
  if (M.D) return;
  const S = M.S, N = M.N, D = new Float32Array(N * N);
  const none = new Uint8Array(M.NP), dist = new Float64Array(N), pred = new Int32Array(N);
  for (let s = 0; s < N; s++) { dijkstra(M, s, Infinity, dist, pred, none); for (let j = 0; j < N; j++) D[s * N + j] = dist[j]; }
  M.D = D;
  const K = Math.ceil(M.maxT / S.REACH_STEP_M) + 2; M.K = K;
  const seen = new Set(), Su = [], Sv = [], Sp = [], SL = [], Sz = [];
  for (let e = 0; e < M.NE; e++) {
    if (seen.has(M.Ep[e])) continue; seen.add(M.Ep[e]);
    for (let k = M.Eoff[e]; k < M.Eoff[e + 1]; k++) { Su.push(M.Eu[e]); Sv.push(M.Ev[e]); Sp.push(M.Elen[k]); SL.push(M.Edist[e]); Sz.push(M.Ez0[e] + M.Eelev[k]); }
  }
  const rmax = new Float32Array(N * K).fill(-Infinity), rmin = new Float32Array(N * K).fill(Infinity);
  for (let n = 0; n < N; n++) {
    const o = n * K, dn = n * N;
    const put = (r, z) => { if (!isFinite(r)) return; const b = Math.min(Math.ceil(r / S.REACH_STEP_M), K - 1); if (z > rmax[o + b]) rmax[o + b] = z; if (z < rmin[o + b]) rmin[o + b] = z; };
    for (let j = 0; j < N; j++) put(D[dn + j], M.Z[j]);
    for (let i = 0; i < Su.length; i++) put(Math.min(D[dn + Su[i]] + Sp[i], D[dn + Sv[i]] + (SL[i] - Sp[i])), Sz[i]);
    for (let k = 1; k < K; k++) { if (rmax[o + k - 1] > rmax[o + k]) rmax[o + k] = rmax[o + k - 1]; if (rmin[o + k - 1] < rmin[o + k]) rmin[o + k] = rmin[o + k - 1]; }
  }
  M.rmax = rmax; M.rmin = rmin;
  const lbs = []; for (let i = 1; i * S.LOOKAHEAD_STEP_M < M.Dt; i++) lbs.push(i * S.LOOKAHEAD_STEP_M);
  M.lbs = Float64Array.from(lbs); M.lbT = Float64Array.from(lbs, s => interp(s, M.ts, M.T)); M.lbW = Float64Array.from(lbs, s => interp(s, M.ts, M.W));
}
function lowerBound(M, endNode, zStart, node, d) {
  const S = M.S, lbs = M.lbs; let j0 = 0, hi0 = lbs.length;
  while (j0 < hi0) { const m = (j0 + hi0) >> 1; if (lbs[m] <= d) j0 = m + 1; else hi0 = m; }
  if (j0 >= lbs.length) return 0;
  const K1 = M.K - 1, on = node * M.K, os = endNode * M.K; let sum = 0;
  for (let j = j0; j < lbs.length; j++) {
    const s = lbs[j], kx = Math.min(Math.ceil((s - d) / S.REACH_STEP_M), K1), ky = Math.min(Math.ceil(Math.max(M.Dt - s, 0) / S.REACH_STEP_M), K1);
    let hi = M.rmax[on + kx], lo = M.rmin[on + kx];
    if (endNode >= 0) { hi = Math.min(hi, M.rmax[os + ky]); lo = Math.max(lo, M.rmin[os + ky]); }
    if (lo > hi) { const t = lo; lo = hi; hi = t; }
    const want = zStart + M.lbT[j]; const err = Math.max(want - hi, 0) + Math.max(lo - want, 0);
    sum += M.lbW[j] * err * err;
  }
  return sum * (S.LOOKAHEAD_STEP_M / S.PROFILE_STEP_M);
}
// start junctions ranked by best possible error, spaced apart by trail
function rankStarts(M) {
  prepareSearch(M);
  if (M.startNode >= 0) return [M.startNode];
  const b = Array.from({ length: M.N }, (_, n) => [lowerBound(M, M.loop ? n : M.finishNode, M.Z[n], n, 0) + ((n * 2654435761) % 1000) * 1e-9, n]);
  b.sort((x, y) => x[0] - y[0]);
  const starts = [], skipped = [];
  for (const [, n] of b) { if (starts.every(s => M.D[n * M.N + s] >= M.S.START_MIN_SPACING_M)) starts.push(n); else skipped.push(n); }
  return starts.concat(skipped);
}

// ---------------------------------------------------------------- scoring (identical to RouteModel.evaluate)
function evaluate(M, r, m, detail) {
  if (m <= 0) return Infinity;
  let total = 0; for (let i = 0; i < m; i++) total += M.Edist[r[i]];
  if (!(M.minT <= total && total <= M.maxT)) return Infinity;
  let rep = 0; const pc = M.pcount;
  for (let i = 0; i < m; i++) { const p = M.Ep[r[i]]; if (pc[p]++ >= 1) rep += M.physlen[p]; }
  for (let i = 0; i < m; i++) pc[M.Ep[r[i]]] = 0;
  if (rep > M.S.MAX_REPEAT_M + 1e-6) return Infinity;
  const pos = M.posb, el = M.elevb; let np = 1; pos[0] = 0; el[0] = 0; let d0 = 0, z0 = 0;
  for (let i = 0; i < m; i++) {
    const e = r[i], o = M.Eoff[e], o1 = M.Eoff[e + 1];
    for (let k = o; k < o1; k++) { pos[np] = d0 + M.Elen[k]; el[np] = z0 + M.Eelev[k]; np++; }
    d0 += M.Edist[e]; z0 += M.Eend[e];
    if (np >= pos.length - 600) return Infinity;
  }
  const sc = M.stretch ? total / M.Dt : 1, R = M.Rb, NT = M.NT;
  interpSorted(M.ts, NT, sc, pos, el, np, R);
  let sw = 0, su = 0; for (let i = 0; i < NT; i++) { const e = R[i] - M.T[i]; sw += M.W[i] * e * e; su += e * e; }
  const wrmse = Math.sqrt(sw / M.Wsum);
  const G = M.Rg; interpSorted(M.GS, M.NG, sc, pos, el, np, G);
  let gs = 0; for (let i = 0; i < M.NG - 1; i++) { let dg = M.GS[i + 1] - M.GS[i]; if (dg < 1) dg = 1; const v = ((G[i + 1] - G[i]) - (M.GT[i + 1] - M.GT[i])) / dg * 100; gs += v * v; }
  const grmse = Math.sqrt(gs / (M.NG - 1));
  let fe = 0; const ferr = [];
  for (let k = 0; k < M.fr.length; k++) {
    const [lo, hi] = M.fr[k]; let ext = R[lo];
    for (let i = lo; i <= hi; i++) ext = M.fkind[k] ? Math.max(ext, R[i]) : Math.min(ext, R[i]);
    const er = Math.abs(ext - M.felev[k]); fe += er; ferr.push(er);
  }
  if (M.fr.length) fe /= M.fr.length;
  let summit = -1e18, base = 1e18;
  for (let i = M.slo; i <= M.shi; i++) summit = Math.max(summit, R[i]);
  for (let i = M.blo; i <= M.bhi; i++) base = Math.min(base, R[i]);
  const merr = 0.5 * Math.abs(summit - M.mc.summit_elevation) + 0.5 * Math.abs((summit - base) - M.mc.gain);
  let gain = 0, loss = 0; for (let i = 0; i < NT - 1; i++) { const d = R[i + 1] - R[i]; if (d > 0) gain += d; else loss -= d; }
  const S = M.S;
  const parts = [S.W_ELEVATION * wrmse, S.W_GRADE * grmse, S.W_FEATURES * fe, S.W_MAIN_CLIMB * merr,
    S.W_GAIN * Math.abs(gain - M.tgain) / Math.max(M.tgain, 1), S.W_LOSS * Math.abs(loss - M.tloss) / Math.max(M.tloss, 1),
    S.W_DISTANCE * Math.abs(total / M.Dt - 1), S.REPEAT_PENALTY_PER_KM * rep / 1000];
  const score = parts.reduce((a, b) => a + b, 0);
  if (detail) {
    detail.score = score; detail.parts = parts; detail.total = total; detail.rep = rep; detail.wrmse = wrmse; detail.rmse = Math.sqrt(su / NT);
    detail.grmse = grmse; detail.summit = summit; detail.mgain = summit - base; detail.gain = gain; detail.loss = loss; detail.ferr = ferr;
    detail.pos = Array.from(pos.subarray(0, np)); detail.elev = Array.from(el.subarray(0, np));
  }
  return score;
}
function interpSorted(xq, nq, s, xp, fp, np, out) {
  let j = 0;
  for (let i = 0; i < nq; i++) {
    const x = xq[i] * s;
    if (x <= xp[0]) { out[i] = fp[0]; continue; }
    if (x >= xp[np - 1]) { out[i] = fp[np - 1]; continue; }
    while (j < np - 2 && xp[j + 1] <= x) j++;
    const dx = xp[j + 1] - xp[j]; out[i] = dx > 0 ? fp[j] + (fp[j + 1] - fp[j]) * (x - xp[j]) / dx : fp[j];
  }
}

// ---------------------------------------------------------------- shortest paths
function dijkstra(M, src, cutoff, dist, pred, blocked) {
  dist.fill(Infinity); pred.fill(-1); dist[src] = 0;
  const h = M.heap; h.n = 0; h.push(0, src);
  const adj = M.adj, as = M.adjStart, Ep = M.Ep, Ev = M.Ev, Ed = M.Edist;
  while (h.n) {
    const u = h.pop(), d = h.lastKey;
    if (d > dist[u]) continue;
    if (d > cutoff) break;
    for (let k = as[u]; k < as[u + 1]; k++) {
      const e = adj[k]; if (blocked[Ep[e]]) continue;
      const nd = d + Ed[e], v = Ev[e];
      if (nd < dist[v]) { dist[v] = nd; pred[v] = e; h.push(nd, v); }
    }
  }
}
function pathTo(M, pred, src, tgt, out, off) {  // writes edges into out[off..], returns count or -1
  let n = 0, v = tgt, g = 0;
  while (v !== src) { const e = pred[v]; if (e < 0 || g > M.N) return -1; out[off + n++] = e; v = M.Eu[e]; g++; }
  for (let i = 0; i < n >> 1; i++) { const t = out[off + i]; out[off + i] = out[off + n - 1 - i]; out[off + n - 1 - i] = t; }
  return n;
}
function valid(M, r, m) {  // connected, and matches the route shape (loop / fixed start / fixed finish)
  if (m <= 0) return false;
  for (let i = 0; i < m - 1; i++) if (M.Ev[r[i]] !== M.Eu[r[i + 1]]) return false;
  if (M.loop && M.Ev[r[m - 1]] !== M.Eu[r[0]]) return false;
  if (M.startNode >= 0 && M.Eu[r[0]] !== M.startNode) return false;
  if (M.finishNode >= 0 && M.Ev[r[m - 1]] !== M.finishNode) return false;
  return true;
}
const closed = valid;

// ---------------------------------------------------------------- moves
const MAXR = 8192;
function ensureBufs(M) {
  if (M.seg1) return;
  M.seg1 = new Int32Array(MAXR); M.seg2 = new Int32Array(MAXR); M.seg3 = new Int32Array(MAXR); M.newseg = new Int32Array(MAXR);
  M.cd = new Float64Array(MAXR + 1); M.cbuf = new Int32Array(M.N); M.wbuf = new Float64Array(M.N); M.cand = new Int32Array(MAXR);
}
function pickWaypoint(M, a, dA, dB, lo, hi, desired, guided, cdi, used, rest, zs, rand, excl) {
  let nc = 0, ws = 0; const S = M.S;
  for (let w = 0; w < M.N; w++) {
    const th = dA[w] + dB[w];
    if (!(th <= hi && th >= lo) || w === a || w === excl) continue;   // NaN/inf fail the test
    const z = (th - desired) / (0.25 * desired + 200); let wt = Math.exp(-0.5 * z * z);
    if (guided) {
      let pos = cdi + used + dA[w]; if (M.stretch) pos = pos * M.Dt / (rest + used + th);
      const q = (M.Z[w] - (zs + interp(pos, M.ts, M.T))) / S.GUIDED_VIA_SIGMA_M; wt *= Math.exp(-0.5 * q * q);
    }
    wt += 1e-12; M.cbuf[nc] = w; M.wbuf[nc] = wt; nc++; ws += wt;
  }
  if (!nc) return -1;
  let u = rand() * ws; for (let k = 0; k < nc; k++) { u -= M.wbuf[k]; if (u <= 0) return M.cbuf[k]; }
  return M.cbuf[nc - 1];
}
// one-way routes with a free finish (head=false) or free start (head=true): cut the route and grow a new end toward
// a junction whose elevation suits the race at that distance
function proposeEnd(M, r, m, head, out, rand) {
  const S = M.S, cd = M.cd; cd[0] = 0; for (let i = 0; i < m; i++) cd[i + 1] = cd[i] + M.Edist[r[i]];
  const total = cd[m], SM = S.REROUTE_MAX_SEGMENT_M; let cut, a, keep;
  if (!head) { let j0 = m; while (j0 > 0 && total - cd[j0 - 1] <= SM) j0--; cut = j0 + Math.floor(rand() * (m - j0 + 1)); a = cut > 0 ? M.Ev[r[cut - 1]] : M.Eu[r[0]]; keep = cd[cut]; }
  else { let i1 = 0; while (i1 < m && cd[i1 + 1] <= SM) i1++; cut = Math.floor(rand() * (i1 + 1)); a = cut < m ? M.Eu[r[cut]] : M.Ev[r[m - 1]]; keep = total - cd[cut]; }
  return growEnd(M, r, m, head, cut, a, keep, total - keep, out, rand, -1);
}
// build route with a new end from junction a (tail: keep r[0..cut); head: keep r[cut..m)). w >= 0 forces the new end.
function growEnd(M, r, m, head, cut, a, keep, oldLen, out, rand, wForced, noDijkstra) {
  const S = M.S, lo = Math.max(M.minT - keep, 0), hi = M.maxT - keep; if (hi <= 0) return -1;
  if (!noDijkstra) {
    const bl = M.blocked; bl.fill(0);
    if (!head) for (let k = 0; k < cut; k++) bl[M.Ep[r[k]]] = 1; else for (let k = cut; k < m; k++) bl[M.Ep[r[k]]] = 1;
    dijkstra(M, a, hi, M.dA, M.pA, bl);
  }
  let w = wForced;
  if (w < 0) {
    let desired = Math.max(oldLen, 200) * (S.DETOUR_LENGTH_RANGE[0] + (S.DETOUR_LENGTH_RANGE[1] - S.DETOUR_LENGTH_RANGE[0]) * rand());
    desired = Math.min(Math.max(desired, lo), hi);
    const zs0 = M.Z[M.Eu[r[0]]]; let nc = 0, ws = 0;
    for (let v = 0; v < M.N; v++) {
      const d = M.dA[v]; if (!(d <= hi && d >= lo) || v === a) continue;
      const z = (d - desired) / (0.25 * desired + 200), nt = keep + d; let wt = Math.exp(-0.5 * z * z), want;
      if (!head) { const pos = keep + d; want = zs0 + interp(M.stretch ? pos * M.Dt / nt : pos, M.ts, M.T); }
      else { const pos = d; want = M.Z[a] - interp(M.stretch ? pos * M.Dt / nt : pos, M.ts, M.T); }
      const q = (M.Z[v] - want) / S.GUIDED_VIA_SIGMA_M; wt = wt * Math.exp(-0.5 * q * q) + 1e-12;
      M.cbuf[nc] = v; M.wbuf[nc] = wt; nc++; ws += wt;
    }
    if (!nc) return -1;
    let u = rand() * ws; w = M.cbuf[nc - 1]; for (let k = 0; k < nc; k++) { u -= M.wbuf[k]; if (u <= 0) { w = M.cbuf[k]; break; } }
  } else { const d = M.dA[w]; if (!(d <= hi && d >= lo) || w === a) return -1; }
  const n1 = pathTo(M, M.pA, a, w, M.seg1, 0); if (n1 < 0) return -1;
  let q = 0;
  if (!head) { if (cut + n1 >= MAXR) return -1; for (let k = 0; k < cut; k++) out[q++] = r[k]; for (let k = 0; k < n1; k++) out[q++] = M.seg1[k]; }
  else { if (n1 + m - cut >= MAXR) return -1; for (let k = n1 - 1; k >= 0; k--) { const e = M.Erev[M.seg1[k]]; if (e < 0) return -1; out[q++] = e; } for (let k = cut; k < m; k++) out[q++] = r[k]; }
  if (q === m) { let same = true; for (let k = 0; k < m; k++) if (out[k] !== r[k]) { same = false; break; } if (same) return -1; }
  return q > 0 ? q : -1;
}

// mv: 0 guided, 1 random detour, 2 shortcut, 3 rotate start, 4 reverse, 5 sub-loop reverse, 6 two-waypoint guided
function propose(M, r, m, mv, out, rand, segMove) {
  const S = M.S;
  if (mv === 7 || mv === 8) return proposeEnd(M, r, m, mv === 8, out, rand);
  if (mv === 4) { for (let i = 0; i < m; i++) { const e = M.Erev[r[m - 1 - i]]; if (e < 0) return -1; out[i] = e; } return m; }
  if (mv === 3) { if (m < 2) return -1; const k = 1 + Math.floor(rand() * (m - 1)); for (let i = 0; i < m; i++) out[i] = r[(i + k) % m]; return m; }
  if (mv === 5) {
    const i = Math.floor(rand() * m), x = M.Eu[r[i]]; let nc = 0;
    for (let j = i + 2; j <= m; j++) if ((j === m ? M.Eu[r[0]] : M.Eu[r[j]]) === x) M.cand[nc++] = j;
    if (!nc) return -1; const j = M.cand[Math.floor(rand() * nc)];
    for (let k = 0; k < i; k++) out[k] = r[k];
    for (let k = 0; k < j - i; k++) { const e = M.Erev[r[j - 1 - k]]; if (e < 0) return -1; out[i + k] = e; }
    for (let k = j; k < m; k++) out[k] = r[k];
    return m;
  }
  const cd = M.cd; cd[0] = 0; for (let i = 0; i < m; i++) cd[i + 1] = cd[i] + M.Edist[r[i]];
  const total = cd[m], i = Math.floor(rand() * m), SM = segMove || S.REROUTE_MAX_SEGMENT_M;
  let jm = i; while (jm + 1 <= m && cd[jm + 1] <= cd[i] + SM) jm++;
  if (jm < i + 1) jm = i + 1; if (jm > m) jm = m;
  const j = i + 1 + Math.floor(rand() * (jm - i));
  const a = M.Eu[r[i]], b = M.Ev[r[j - 1]], old = cd[j] - cd[i], rest = total - old, lo = Math.max(M.minT - rest, 0), hi = M.maxT - rest;
  if (hi <= 0) return -1;
  const bl = M.blocked; bl.fill(0);
  for (let k = 0; k < i; k++) bl[M.Ep[r[k]]] = 1; for (let k = j; k < m; k++) bl[M.Ep[r[k]]] = 1;
  const ns = M.newseg; let n = 0;
  if (mv === 2) {
    if (a === b) { if (rest < M.minT) return -1; n = 0; }
    else { dijkstra(M, a, hi, M.dA, M.pA, bl); n = pathTo(M, M.pA, a, b, ns, 0); if (n < 0) return -1; }
  } else {
    let desired = old * (S.DETOUR_LENGTH_RANGE[0] + (S.DETOUR_LENGTH_RANGE[1] - S.DETOUR_LENGTH_RANGE[0]) * rand());
    desired = Math.min(Math.max(desired, lo, 200), hi);
    dijkstra(M, a, hi, M.dA, M.pA, bl); dijkstra(M, b, hi, M.dB, M.pB, bl);
    const zs = M.Z[M.Eu[r[0]]];
    const w = pickWaypoint(M, a, M.dA, M.dB, lo, hi, desired, mv !== 1, cd[i], 0, rest, zs, rand, b);
    if (w < 0) return -1;
    let n1 = pathTo(M, M.pA, a, w, M.seg1, 0); if (n1 < 0) return -1;
    let n2;
    if (mv === 6) {
      for (let k = 0; k < n1; k++) bl[M.Ep[M.seg1[k]]] = 1;
      const used = M.dA[w], rhi = hi - used, rlo = lo - used; if (rhi <= 0) return -1;
      dijkstra(M, w, rhi, M.dC, M.pC, bl); dijkstra(M, b, rhi, M.dB, M.pB, bl);
      const w2 = pickWaypoint(M, w, M.dC, M.dB, rlo, rhi, Math.max(desired - used, 100), true, cd[i], used, rest, zs, rand, b);
      if (w2 < 0 || w2 === a) return -1;
      const n3 = pathTo(M, M.pC, w, w2, M.seg1, n1); if (n3 < 0) return -1; n1 += n3;
      n2 = pathTo(M, M.pB, b, w2, M.seg2, 0);
    } else n2 = pathTo(M, M.pB, b, w, M.seg2, 0);
    if (n2 < 0) return -1;
    const mk = M.mark; let clash = false;
    for (let k = 0; k < n1; k++) mk[M.Ep[M.seg1[k]]] = 1;
    for (let k = 0; k < n2; k++) if (mk[M.Ep[M.seg2[k]]]) { clash = true; break; }
    for (let k = 0; k < n1; k++) mk[M.Ep[M.seg1[k]]] = 0;
    if (clash) return -1;
    for (let k = 0; k < n1; k++) ns[n++] = M.seg1[k];
    for (let k = n2 - 1; k >= 0; k--) { const e = M.Erev[M.seg2[k]]; if (e < 0) return -1; ns[n++] = e; }
  }
  if (n === j - i) { let same = true; for (let k = 0; k < n; k++) if (ns[k] !== r[i + k]) { same = false; break; } if (same) return -1; }
  const L = i + n + (m - j); if (L <= 0 || L >= MAXR) return -1;
  let q = 0; for (let k = 0; k < i; k++) out[q++] = r[k]; for (let k = 0; k < n; k++) out[q++] = ns[k]; for (let k = j; k < m; k++) out[q++] = r[k];
  return q;
}

// simulated annealing from route r0; returns {route, score}
function anneal(M, r0, iters, t0, t1, rand, segMove) {
  ensureBufs(M);
  let cur = Int32Array.from(r0), m = r0.length, prop = new Int32Array(MAXR);
  let cs = evaluate(M, cur, m), best = Array.from(r0), bs = cs;
  if (!isFinite(cs)) return { route: best, score: cs };
  const P = M.moveP, ps = P.reduce((a, b) => a + b, 0), ratio = t1 / t0, n1 = Math.max(iters - 1, 1);
  const buf = new Int32Array(MAXR); buf.set(cur); cur = buf;
  for (let it = 0; it < iters; it++) {
    const T = t0 * Math.pow(ratio, it / n1);
    let u = rand() * ps, mv = 4; for (let k = 0; k < P.length; k++) { u -= P[k]; if (u < 0) { mv = k; break; } }
    const pm = propose(M, cur, m, mv, prop, rand, segMove);
    if (pm <= 0 || !closed(M, prop, pm)) continue;
    const s = evaluate(M, prop, pm); if (!isFinite(s)) continue;
    const dl = s - cs;
    if (dl <= 0 || rand() < Math.exp(-dl / Math.max(T, 1e-9))) {
      const t = cur; cur = prop; prop = t; m = pm; cs = s;
      if (s < bs) { bs = s; best = Array.from(cur.subarray(0, m)); }
    }
  }
  return { route: best, score: bs };
}

// exhaustive first-improvement descent: every rotation, reversal, sub-loop reversal, shortcut and one-waypoint detour
function descend(M, r0, score) {
  ensureBufs(M);
  let r = Int32Array.from(r0), m = r0.length, s = score; const buf = new Int32Array(MAXR), S = M.S;
  const big = new Int32Array(MAXR); big.set(r); r = big;
  const tryAccept = (cand, cm) => {
    if (cm <= 0 || cm >= MAXR || !closed(M, cand, cm)) return false;
    const v = evaluate(M, cand, cm); if (v < s - 1e-9) { r.set(cand.subarray(0, cm)); m = cm; s = v; return true; } return false;
  };
  for (let pass = 0; pass < 200; pass++) {
    let improved = false;
    if (M.moveP[3] > 0) for (let k = 1; k < m; k++) { for (let q = 0; q < m; q++) buf[q] = r[(q + k) % m]; if (tryAccept(buf, m)) { improved = true; k = 0; } }
    for (const head of [false, true]) {   // every new finish (or start) for free ends of one-way routes
      if (M.moveP[head ? 8 : 7] <= 0) continue;
      const cd = M.cd; let changed = true;
      while (changed) {
        changed = false; cd[0] = 0; for (let q = 0; q < m; q++) cd[q + 1] = cd[q] + M.Edist[r[q]];
        const total = cd[m], cuts = [];
        if (!head) { let j0 = m; while (j0 > 0 && total - cd[j0 - 1] <= S.REROUTE_MAX_SEGMENT_M) j0--; for (let c = j0; c <= m; c++) cuts.push(c); }
        else { let i1 = 0; while (i1 < m && cd[i1 + 1] <= S.REROUTE_MAX_SEGMENT_M) i1++; for (let c = 0; c <= i1; c++) cuts.push(c); }
        for (const cut of cuts) {
          const a = head ? (cut < m ? M.Eu[r[cut]] : M.Ev[r[m - 1]]) : (cut > 0 ? M.Ev[r[cut - 1]] : M.Eu[r[0]]);
          const keep = head ? total - cd[cut] : cd[cut];
          if (growEnd(M, r, m, head, cut, a, keep, 0, buf, Math.random, a, false) === -2) break;  // runs Dijkstra once
          const lo = Math.max(M.minT - keep, 0), hi = M.maxT - keep;
          for (let w = 0; w < M.N && !changed; w++) {
            const d = M.dA[w]; if (!(d <= hi && d >= lo) || w === a) continue;
            const q = growEnd(M, r, m, head, cut, a, keep, 0, buf, Math.random, w, true);
            if (q > 0 && tryAccept(buf, q)) { improved = true; changed = true; }
          }
          if (changed) break;
        }
      }
    }
    if (M.moveP[4] > 0) { let ok = true; for (let q = 0; q < m; q++) { const e = M.Erev[r[m - 1 - q]]; if (e < 0) { ok = false; break; } buf[q] = e; } if (ok && tryAccept(buf, m)) improved = true; }
    for (let i = 0; i < m; i++) {
      for (let j = i + 2; j <= m; j++) {
        if ((j === m ? M.Eu[r[0]] : M.Eu[r[j]]) !== M.Eu[r[i]]) continue;
        let ok = true; for (let k = 0; k < i; k++) buf[k] = r[k];
        for (let k = 0; k < j - i; k++) { const e = M.Erev[r[j - 1 - k]]; if (e < 0) { ok = false; break; } buf[i + k] = e; }
        if (!ok) continue; for (let k = j; k < m; k++) buf[k] = r[k];
        if (tryAccept(buf, m)) improved = true;
      }
    }
    const cd = M.cd, bl = M.blocked, ns = M.newseg;
    for (let i = 0; i < m; i++) {
      cd[0] = 0; for (let q = 0; q < m; q++) cd[q + 1] = cd[q] + M.Edist[r[q]];
      let jm = i; while (jm + 1 <= m && cd[jm + 1] <= cd[i] + S.REROUTE_MAX_SEGMENT_M) jm++; if (jm < i + 1) jm = i + 1; if (jm > m) jm = m;
      for (let j = i + 1; j <= jm && i < m; j++) {
        const a = M.Eu[r[i]], b = M.Ev[r[j - 1]], old = cd[j] - cd[i], rest = cd[m] - old, lo = Math.max(M.minT - rest, 0), hi = M.maxT - rest;
        if (hi <= 0) continue;
        bl.fill(0); for (let k = 0; k < i; k++) bl[M.Ep[r[k]]] = 1; for (let k = j; k < m; k++) bl[M.Ep[r[k]]] = 1;
        dijkstra(M, a, hi, M.dA, M.pA, bl); dijkstra(M, b, hi, M.dB, M.pB, bl);
        let hit = false;
        for (let w = -1; w < M.N && !hit; w++) {
          let n = 0;
          if (w < 0) {
            if (a !== b) { if (!(M.dA[b] <= hi && M.dA[b] >= lo)) continue; n = pathTo(M, M.pA, a, b, ns, 0); if (n < 0) continue; }
          } else {
            const th = M.dA[w] + M.dB[w]; if (!(th <= hi && th >= lo) || w === a || w === b) continue;
            const n1 = pathTo(M, M.pA, a, w, M.seg1, 0), n2 = pathTo(M, M.pB, b, w, M.seg2, 0); if (n1 < 0 || n2 < 0) continue;
            let clash = false; for (let k = 0; k < n1; k++) M.mark[M.Ep[M.seg1[k]]] = 1;
            for (let k = 0; k < n2; k++) if (M.mark[M.Ep[M.seg2[k]]]) { clash = true; break; }
            for (let k = 0; k < n1; k++) M.mark[M.Ep[M.seg1[k]]] = 0; if (clash) continue;
            for (let k = 0; k < n1; k++) ns[n++] = M.seg1[k];
            let bad = false; for (let k = n2 - 1; k >= 0; k--) { const e = M.Erev[M.seg2[k]]; if (e < 0) { bad = true; break; } ns[n++] = e; } if (bad) continue;
          }
          if (n === j - i) { let same = true; for (let k = 0; k < n; k++) if (ns[k] !== r[i + k]) { same = false; break; } if (same) continue; }
          const L = i + n + (m - j); if (L <= 0 || L >= MAXR) continue;
          let q = 0; for (let k = 0; k < i; k++) buf[q++] = r[k]; for (let k = 0; k < n; k++) buf[q++] = ns[k]; for (let k = j; k < m; k++) buf[q++] = r[k];
          if (tryAccept(buf, q)) { improved = true; hit = true; }
        }
        if (hit) { cd[0] = 0; for (let q = 0; q < m; q++) cd[q + 1] = cd[q] + M.Edist[r[q]]; jm = i; while (jm + 1 <= m && cd[jm + 1] <= cd[i] + S.REROUTE_MAX_SEGMENT_M) jm++; if (jm < i + 1) jm = i + 1; if (jm > m) jm = m; }
      }
    }
    if (!improved) break;
  }
  return { route: Array.from(r.subarray(0, m)), score: s };
}

// ---------------------------------------------------------------- beam search (port of beam_search_from_start)
function beamSearch(M, start, width, keepN) {
  prepareSearch(M);
  const S = M.S, N = M.N, D = M.D, ts = M.ts, T = M.T, W = M.W, step = S.PROFILE_STEP_M, nts = M.NT;
  const endN = M.loop ? start : M.finishNode;   // where the route must end (-1: anywhere)
  const home = new Float64Array(N); if (endN >= 0) for (let n = 0; n < N; n++) home[n] = D[n * N + endN];
  const tailAt = (k, z) => M.loop ? M.tail[k] : M.tail[k] - 2 * z * M.tailB[k] + z * z * M.tailC[k];
  const zStart = M.Z[start], repeatCost = S.BEAM_REPEAT_EQUIV_ERROR_M ** 2 / step, bucketM = S.BEAM_BUCKET_M;
  const cache = new Map();
  const look = (node, d) => { const k = node * 100000 + Math.floor(d / S.LOOKAHEAD_STEP_M); let v = cache.get(k); if (v === undefined) { v = lowerBound(M, endN, zStart, node, Math.floor(d / S.LOOKAHEAD_STEP_M) * S.LOOKAHEAD_STEP_M); cache.set(k, v); } return v; };
  const edgeErr = (e, dist, elev) => {  // weighted squared error along edge e
    let sse = 0; for (let k = M.Eoff[e]; k < M.Eoff[e + 1]; k++) { const p = dist + M.Elen[k], er = elev + M.Eelev[k] - interp(p, ts, T); sse += interp(p, ts, W) * er * er; } return sse;
  };
  // paths home (no blocking)
  const none = new Uint8Array(M.NP), dS = new Float64Array(N), pS = new Int32Array(N); if (endN >= 0) dijkstra(M, endN, Infinity, dS, pS, none);
  const homePaths = new Map(), tmp = new Int32Array(MAXR);
  const pathHome = node => {
    let p = homePaths.get(node); if (p) return p;
    const n = pathTo(M, pS, endN, node, tmp, 0); p = [];
    if (n > 0) { for (let k = n - 1; k >= 0; k--) { const e = M.Erev[tmp[k]]; if (e < 0) { p = []; break; } p.push(e); } }
    homePaths.set(node, p); return p;
  };
  // used-trail sets are kept as Uint8Array snapshots shared copy-on-write via parent chain check (small graphs: copy)
  const hasUsed = (st, p) => st.used[p] === 1;
  const comps = [];
  const offer = (err, linked) => { comps.push([err, linked]); if (comps.length > keepN * 4) { comps.sort((a, b) => a[0] - b[0]); comps.length = keepN; } };
  const unusedPathHome = (node, used, budget) => {
    const best = new Map([[node, 0]]), pred = new Map(), h = new Heap(64); h.push(0, node);
    while (h.n) {
      const u = h.pop(), d = h.lastKey; if (u === endN) break;
      if (d > (best.get(u) ?? Infinity) || d > budget) continue;
      for (let k = M.adjStart[u]; k < M.adjStart[u + 1]; k++) {
        const e = M.adj[k]; if (used[M.Ep[e]]) continue;
        const nd = d + M.Edist[e], v = M.Ev[e];
        if (nd < (best.get(v) ?? Infinity)) { best.set(v, nd); pred.set(v, e); h.push(nd, v); }
      }
    }
    if (!pred.has(endN)) return null;
    const path = []; let v = endN; while (v !== node) { const e = pred.get(v); path.push(e); v = M.Eu[e]; }
    return path.reverse();
  };
  const tryClose = (st, allowSearch) => {
    let path = pathHome(st.node);
    const conflict = !path.length || M.Ep[path[0]] === st.last || path.some(e => st.used[M.Ep[e]]);
    if (conflict && allowSearch) path = unusedPathHome(st.node, st.used, M.maxT - st.dist);
    if (!path || !path.length || M.Ep[path[0]] === st.last) return;
    let total = st.dist; for (const e of path) total += M.Edist[e];
    if (!(M.minT <= total && total <= M.maxT)) return;
    let sse = st.sse, dist = st.dist, elev = st.elev, rep = st.rep, linked = st.linked; const used = st.used.slice();
    for (const e of path) {
      if (used[M.Ep[e]]) { rep += M.Edist[e]; if (rep > S.MAX_REPEAT_M + 1e-9) return; }
      used[M.Ep[e]] = 1; sse += edgeErr(e, dist, elev); dist += M.Edist[e]; elev += M.Eend[e]; linked = { e, p: linked };
    }
    const k = Math.min(Math.floor(dist / step) + 1, nts);
    offer(sse + tailAt(k, elev) + rep * repeatCost, linked);
  };
  const prune = states => {
    states.sort((a, b) => a.rank - b.rank);
    const perNode = new Map(), seen = new Set(), kept = [];
    for (const c of states) {
      const key = c.node + ":" + c.h1 + ":" + c.h2; if (seen.has(key) || (perNode.get(c.node) || 0) >= S.BEAM_PER_NODE) continue;
      seen.add(key); perNode.set(c.node, (perNode.get(c.node) || 0) + 1); kept.push(c); if (kept.length >= width) break;
    }
    return kept;
  };
  // Zobrist hash of the used-trail set (the notebook de-duplicates on (junction, used trails))
  if (!M.zob1) { const r = rng(12345); M.zob1 = Int32Array.from({ length: M.NP }, () => (r() * 4294967296) | 0); M.zob2 = Int32Array.from({ length: M.NP }, () => (r() * 4294967296) | 0); }
  const buckets = new Map([[0, [{ rank: 0, sse: 0, dist: 0, node: start, elev: 0, used: new Uint8Array(M.NP), rep: 0, linked: null, last: -1, h1: 0, h2: 0 }]]]);
  const lastBucket = Math.floor(M.maxT / bucketM) + 1;
  for (let b = 0; b <= lastBucket; b++) {
    let pending = buckets.get(b); buckets.delete(b); let rounds = 0;
    while (pending && pending.length && rounds < 200) {
      rounds++; const layer = prune(pending); pending = []; let searches = 0;
      for (const st of layer) {
        if (endN >= 0 && st.node !== endN && st.dist + home[st.node] >= M.minT) { const allow = searches < S.BEAM_CLOSE_SEARCHES; searches += allow ? 1 : 0; tryClose(st, allow); }
        for (let k = M.adjStart[st.node]; k < M.adjStart[st.node + 1]; k++) {
          const e = M.adj[k], p = M.Ep[e]; if (p === st.last) continue;
          const v = M.Ev[e], nd = st.dist + M.Edist[e]; if (nd + home[v] > M.maxT) continue;
          let nrep = st.rep; if (st.used[p]) { nrep += M.Edist[e]; if (nrep > S.MAX_REPEAT_M + 1e-9) continue; }
          const nsse = st.sse + edgeErr(e, st.dist, st.elev), pen = nrep * repeatCost, linked = { e, p: st.linked };
          const kk = Math.min(Math.floor(nd / step) + 1, nts);
          if (endN >= 0 && v === endN && nd >= M.minT) { offer(nsse + tailAt(kk, st.elev + M.Eend[e]) + pen, linked); continue; }
          if (endN < 0 && nd >= M.minT) offer(nsse + tailAt(kk, st.elev + M.Eend[e]) + pen, linked);   // free finish: may stop here
          let used = st.used, h1 = st.h1, h2 = st.h2; if (!used[p]) { used = used.slice(); used[p] = 1; h1 ^= M.zob1[p]; h2 ^= M.zob2[p]; }
          const child = { rank: nsse + S.LOOKAHEAD_WEIGHT * look(v, nd) + pen, sse: nsse, dist: nd, node: v, elev: st.elev + M.Eend[e], used, rep: nrep, linked, last: p, h1, h2 };
          const nb = Math.floor(nd / bucketM);
          if (nb === b) pending.push(child); else { if (!buckets.has(nb)) buckets.set(nb, []); buckets.get(nb).push(child); }
        }
      }
    }
    const nxt = buckets.get(b + 1); if (nxt && nxt.length > 20 * width) buckets.set(b + 1, prune(nxt));
  }
  comps.sort((a, b) => a[0] - b[0]);
  return comps.slice(0, keepN).map(([, l]) => { const r = []; while (l) { r.push(l.e); l = l.p; } return r.reverse(); });
}

// ---------------------------------------------------------------- route details for display / GPX
function routeDetail(M, route) {
  const det = {}; evaluate(M, Int32Array.from(route), route.length, det);
  const net = M.net, coords = [], segs = [];
  let d0 = 0;
  for (let si = 0; si < route.length; si++) {
    const e = route[si], r = net.edges[M.edgeOrig[e]], ph = net.phys[r[2]], c = ph.c, n = c.length / 3;
    const pts = []; for (let k = 0; k < n; k++) { const q = r[3] ? n - 1 - k : k; pts.push([c[3 * q], c[3 * q + 1], c[3 * q + 2]]); }
    let L = [0]; for (let k = 1; k < n; k++) L.push(L[k - 1] + haversine(pts[k - 1][0], pts[k - 1][1], pts[k][0], pts[k][1]));
    const tot = L[n - 1] || 1;
    for (let k = 0; k < n; k++) { if (coords.length && k === 0) continue; coords.push([pts[k][0], pts[k][1], pts[k][2], d0 + L[k] / tot * M.Edist[e], si]); }
    segs.push({ type: net.types[ph.t], label: net.labels[ph.l], dist: M.Edist[e], climb: M.Eend[e] });
    d0 += M.Edist[e];
  }
  return { ...det, coords, segs, start: M.lonlat[M.Eu[route[0]]], end: M.lonlat[M.Ev[route[route.length - 1]]], loop: M.loop };
}

// ---------------------------------------------------------------- worker protocol
function toOrig(M, r) { return r.map(e => M.edgeOrig[e]); }
function fromOrig(M, r) { if (!M.origToLocal) { M.origToLocal = new Map(); M.edgeOrig.forEach((o, i) => M.origToLocal.set(o, i)); } const out = []; for (const o of r) { const l = M.origToLocal.get(o); if (l === undefined) return null; out.push(l); } return out; }

let MODEL = null;
function handle(msg, post) {
  const { cmd, id } = msg;
  if (cmd === "init") {
    const t = Date.now(); MODEL = buildModel(msg.net, msg.target, msg.opts);
    if (msg.search) prepareSearch(MODEL);
    const km = Array.from(MODEL.Edist).reduce((a, b) => a + b, 0) / 2000;
    const reach = MODEL.startNode >= 0 && MODEL.finishNode >= 0 && msg.search ? MODEL.D[MODEL.startNode * MODEL.N + MODEL.finishNode] : 0;
    post({ id, ok: true, N: MODEL.N, NE: MODEL.NE, km, ms: Date.now() - t, starts: msg.rank ? rankStarts(MODEL) : null,
      loop: MODEL.loop, startSnap: MODEL.startNode >= 0 ? MODEL.startSnap : null, finishSnap: MODEL.finishNode >= 0 ? MODEL.finishSnap : null, startToFinish: reach });
  } else if (cmd === "bench") {  // moves per second on a short anneal from a given route
    const r = fromOrig(MODEL, msg.route), rand = rng(7), t = performance.now(); anneal(MODEL, r, msg.iters, 1.0, 0.5, rand);
    post({ id, ok: true, mps: msg.iters / ((performance.now() - t) / 1000) });
  } else if (cmd === "beam") {
    const loops = beamSearch(MODEL, msg.start, msg.width, msg.keep).map(r => ({ score: evaluate(MODEL, Int32Array.from(r), r.length), route: toOrig(MODEL, r) })).filter(x => isFinite(x.score));
    post({ id, ok: true, loops });
  } else if (cmd === "anneal") {
    const r = fromOrig(MODEL, msg.route); let best = { route: r, score: evaluate(MODEL, Int32Array.from(r), r.length) }; const ta = Date.now();
    for (let k = 0; k < msg.restarts; k++) { const a = anneal(MODEL, r, msg.iters, msg.t0, msg.t1, rng(msg.seed * 1000 + k)); if (a.score < best.score) best = a; }
    const annealSec = (Date.now() - ta) / 1000;
    if (isFinite(best.score)) best = descend(MODEL, best.route, best.score);
    post({ id, ok: true, score: best.score, route: toOrig(MODEL, best.route), annealSec });
  } else if (cmd === "ils") {  // time-limited elite polishing; posts every improvement
    const el = msg.routes.map(o => { const r = fromOrig(MODEL, o); return { route: r, score: evaluate(MODEL, Int32Array.from(r), r.length) }; });
    const end = Date.now() + msg.seconds * 1000; let cyc = 0;
    while (Date.now() < end) {
      const k = cyc % el.length, rand = rng(msg.seed * 7919 + cyc);
      const iters = Math.max(20000, Math.min(msg.iters, Math.floor((end - Date.now()) / 1000 * (msg.mps || 1e9))));
      const a = anneal(MODEL, el[k].route, iters, msg.t0, msg.t1, rand, msg.segMove);
      const d = isFinite(a.score) ? descend(MODEL, a.route, a.score) : a;
      if (d.score < el[k].score - 1e-9) { el[k] = d; post({ id, progress: true, score: d.score, route: toOrig(MODEL, d.route) }); }
      cyc++;
      if (cyc % 4 === 0) post({ id, heartbeat: true, cycles: cyc });
    }
    post({ id, ok: true, elites: el.map(x => ({ score: x.score, route: toOrig(MODEL, x.route) })), cycles: cyc });
  } else if (cmd === "detail") {
    const r = fromOrig(MODEL, msg.route); post({ id, ok: true, detail: routeDetail(MODEL, r) });
  }
}

if (typeof self !== "undefined" && typeof window === "undefined" && typeof self.postMessage === "function") {
  self.onmessage = e => { try { handle(e.data, m => self.postMessage(m)); } catch (err) { self.postMessage({ id: e.data.id, error: String(err && err.stack || err) }); } };
}
if (typeof module !== "undefined") module.exports = { DEFAULTS, buildTarget, buildModel, prepareSearch, rankStarts, evaluate, anneal, descend, beamSearch, routeDetail, handle, rng, findPeaks, smooth, FT, MI };
