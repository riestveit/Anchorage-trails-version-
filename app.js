// Page logic: race upload, time-budget planning, the worker pool, live progress, results explorer.
// Uses the functions defined by engine.js (loaded before this file).
{
const $ = id => document.getElementById(id);
const NET_URL = "networks/anchorage.json";
const TYPE_TOGGLES = { tSki: "Ski_trails", tDog: "Dog_mushing", tWin: "Winter_singletracks" };
const STORE = "race-trail-finder:last";
const fmtFt = v => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(Math.round(v)).toLocaleString() + " ft";
const fmtT = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return h ? `${h}:${String(m).padStart(2, "0")}:${String(x).padStart(2, "0")}` : `${m}:${String(x).padStart(2, "0")}`; };
const fmtDur = s => { const h = Math.floor(s / 3600), m = Math.round(s % 3600 / 60); return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${Math.max(1, m)} min`; };
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let NET = null, TARGET = null, RACE = "Race";
const hw = navigator.hardwareConcurrency || 4;
$("cores").value = Math.max(1, hw - 1);

// ------------------------------------------------------------ network
(async () => {
  try {
    const res = await fetch(NET_URL);
    if (!res.ok) throw new Error(res.status + " " + res.statusText);
    const reader = res.body.getReader(), chunks = []; let got = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; $("netInfo").textContent = `Loading the trail network… ${(got / 1e6).toFixed(1)} MB`; }
    const buf = new Uint8Array(got); let o = 0; for (const c of chunks) { buf.set(c, o); o += c.length; }
    NET = JSON.parse(new TextDecoder().decode(buf));
    netInfo(); ready(); ptText(); drawPick(); setPick(null);
  } catch (e) { $("netInfo").textContent = "Couldn't load the trail network (" + e.message + ")."; }
})();
const blockTypes = () => Object.entries(TYPE_TOGGLES).filter(([id]) => !$(id).checked).map(([, t]) => t);
// ------------------------------------------------------------ route shape, start / finish, reuse
let SHAPE = "loop", START = null, FINISH = null, pickMode = null;
function currentOpts() {
  const mi = Math.max(0, parseFloat($("reuse").value) || 0), pen = Math.max(0, parseFloat($("pen").value) || 0);
  return { blockTypes: blockTypes(), route: { mode: SHAPE, start: START, finish: SHAPE === "oneway" ? FINISH : null },
    settings: { MIN_DISTANCE_RATIO: (+$("minD").value || 95) / 100, MAX_DISTANCE_RATIO: (+$("maxD").value || 106) / 100,
      MAX_REPEAT_M: mi * 1609.344, REPEAT_PENALTY_PER_KM: pen / 1.609344 } };
}
const SETTINGS = "race-trail-finder:settings";
function saveSettings() {
  try { localStorage.setItem(SETTINGS, JSON.stringify({ shape: SHAPE, start: START, finish: FINISH, reuse: $("reuse").value, pen: $("pen").value,
    minD: $("minD").value, maxD: $("maxD").value, hrs: $("hrs").value, mins: $("mins").value, toggles: Object.keys(TYPE_TOGGLES).map(id => $(id).checked) })); } catch (e) {}
}
function setShape(s) {
  SHAPE = s; $("shLoop").setAttribute("aria-pressed", s === "loop"); $("shOne").setAttribute("aria-pressed", s === "oneway");
  $("finRow").hidden = s !== "oneway";
  $("shapeHint").textContent = s === "loop" ? "Starts and finishes at the same place." : "Finishes somewhere else. Good for point-to-point races that end higher or lower than they start.";
  if (s === "loop" && pickMode === "finish") setPick(null);
  ptText(); drawPick();
}
$("shLoop").addEventListener("click", () => setShape("loop")); $("shOne").addEventListener("click", () => setShape("oneway"));
function nearestLabel(ll) {  // nearest junction among allowed trails, and a trail name there
  if (!NET || !ll) return null;
  const bl = new Set(blockTypes().map(t => NET.types.indexOf(t))); let best = null, bd = Infinity;
  for (const e of NET.edges) { const ph = NET.phys[e[2]]; if (bl.has(ph.t)) continue;
    const n = NET.nodes[e[0]], d = haversine(ll[0], ll[1], n[0], n[1]); if (d < bd) { bd = d; best = { node: e[0], label: NET.labels[ph.l], d }; } }
  return best;
}
function ptText() {
  for (const [ll, el, clr, any] of [[START, "startTxt", "clrStart", "Anywhere. The finder picks the best start."], [FINISH, "finTxt", "clrFin", "Anywhere. The route ends wherever matches best."]]) {
    $(clr).hidden = !ll;
    if (!ll) { $(el).textContent = any; continue; }
    const n = nearestLabel(ll), lab = n && n.label ? `near ${n.label}` : "on the map";
    $(el).textContent = `${lab} (${ll[1].toFixed(5)}, ${ll[0].toFixed(5)})`;
  }
}
function setPick(m) {
  pickMode = m; $("setStart").classList.toggle("on", m === "start"); $("setFin").classList.toggle("on", m === "finish");
  $("pick").classList.toggle("picking", !!m);
  $("pickMsg").innerHTML = m ? `Tap a trail to set the <b>${m}</b>.` : "Tap <b>Set on map</b>, then tap a trail. Drag to pan, scroll or pinch to zoom.";
}
$("setStart").addEventListener("click", () => setPick(pickMode === "start" ? null : "start"));
$("setFin").addEventListener("click", () => setPick(pickMode === "finish" ? null : "finish"));
$("clrStart").addEventListener("click", () => { START = null; ptText(); drawPick(); saveSettings(); });
$("clrFin").addEventListener("click", () => { FINISH = null; ptText(); drawPick(); saveSettings(); });
function reuseHint() {
  const mi = parseFloat($("reuse").value) || 0, pen = parseFloat($("pen").value) || 0;
  $("reuseHint").textContent = mi < 0.2 ? `${mi <= 0 ? "No trail is run twice." : `Up to ${mi} mi of trail may be run twice.`} Below about 0.2 mi, climbs reached by a single access trail are cut off. In Anchorage that includes the big Hillside climb, which needs about 0.18 mi of reuse on the Chugach State Park trail.` :
    `Up to ${mi} mi of trail may be run more than once. Each mile reused also adds ${pen} to the score, so trail is only reused when it improves the match.`;
}
$("reuse").addEventListener("input", reuseHint); $("pen").addEventListener("input", reuseHint);
$("reusePre").addEventListener("click", e => { const b = e.target.closest("button"); if (b) { $("reuse").value = b.dataset.r; reuseHint(); } });
// restore last settings
try {
  const st = JSON.parse(localStorage.getItem(SETTINGS) || "null");
  if (st) {
    for (const k of ["reuse", "pen", "minD", "maxD", "hrs", "mins"]) if (st[k] != null) $(k).value = st[k];
    Object.keys(TYPE_TOGGLES).forEach((id, i) => { if (st.toggles) $(id).checked = !!st.toggles[i]; });
    START = st.start || null; FINISH = st.finish || null; setTimeout(() => setShape(st.shape === "oneway" ? "oneway" : "loop"));
  }
} catch (e) {}
reuseHint();

// ------------------------------------------------------------ start / finish picker map
const pick = $("pick"), kctx = pick.getContext("2d"); let PV = null, PNET = null, PNETKEY = "";
function pickNet() {
  const key = blockTypes().join(","); if (PNET && key === PNETKEY) return PNET;
  const bl = new Set(blockTypes().map(t => NET.types.indexOf(t))); PNET = []; PNETKEY = key;
  for (const ph of NET.phys) { if (bl.has(ph.t)) continue; const c = ph.c, l = []; for (let k = 0; k < c.length; k += 3) if (k === 0 || k === c.length - 3 || k % 12 === 0) l.push([c[k], c[k + 1]]); PNET.push(l); }
  return PNET;
}
function fitPick() {
  const r = pick.getBoundingClientRect(); let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const n of NET.nodes) { x0 = Math.min(x0, n[0]); x1 = Math.max(x1, n[0]); y0 = Math.min(y0, n[1]); y1 = Math.max(y1, n[1]); }
  const c = Math.cos((y0 + y1) / 2 * Math.PI / 180);
  PV = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, c, s: Math.min((r.width - 30) / ((x1 - x0) * c), (r.height - 30) / (y1 - y0)) };
}
const ppx = (lon, lat, r) => [r.width / 2 + (lon - PV.cx) * PV.c * PV.s, r.height / 2 - (lat - PV.cy) * PV.s];
function drawPick() {
  if (!NET || $("setupWrap").hidden) return;
  const r = sizeCanvas(pick); if (!r.width) return; if (!PV) fitPick();
  kctx.setTransform(dpr, 0, 0, dpr, 0, 0); kctx.clearRect(0, 0, r.width, r.height);
  kctx.strokeStyle = css("--mute"); kctx.lineWidth = 1.3; kctx.lineJoin = kctx.lineCap = "round"; kctx.beginPath();
  for (const l of pickNet()) l.forEach((p, k) => { const [x, y] = ppx(p[0], p[1], r); k ? kctx.lineTo(x, y) : kctx.moveTo(x, y); });
  kctx.stroke();
  const mark = (ll, txt, round) => { if (!ll) return; const [x, y] = ppx(ll[0], ll[1], r);
    kctx.fillStyle = round ? "#1a8548" : css("--ink"); kctx.strokeStyle = css("--bg"); kctx.lineWidth = 3; kctx.beginPath();
    if (round) kctx.arc(x, y, 12, 0, 7); else kctx.rect(x - 11, y - 11, 22, 22); kctx.fill(); kctx.stroke();
    kctx.fillStyle = round ? "#fff" : css("--bg"); kctx.font = "600 12px Inter, sans-serif"; kctx.textAlign = "center"; kctx.textBaseline = "middle"; kctx.fillText(txt, x, y + .5); };
  mark(START, SHAPE === "loop" ? "S/F" : "S", true); if (SHAPE === "oneway") mark(FINISH, "F", false);
}
{
  const ptr = new Map(); let mv = 0, p0 = 0, s0 = 0;
  pick.addEventListener("pointerdown", e => { if (!PV) return; pick.setPointerCapture(e.pointerId); ptr.set(e.pointerId, [e.clientX, e.clientY]); mv = 0;
    if (ptr.size === 2) { const [a, b] = [...ptr.values()]; p0 = Math.hypot(a[0] - b[0], a[1] - b[1]); s0 = PV.s; } });
  pick.addEventListener("pointermove", e => { if (!ptr.has(e.pointerId)) return; const p = ptr.get(e.pointerId), dx = e.clientX - p[0], dy = e.clientY - p[1]; ptr.set(e.pointerId, [e.clientX, e.clientY]);
    if (ptr.size === 2) { const [a, b] = [...ptr.values()]; PV.s = s0 * Math.hypot(a[0] - b[0], a[1] - b[1]) / p0; mv = 99; drawPick(); return; }
    mv += Math.abs(dx) + Math.abs(dy); PV.cx -= dx / (PV.s * PV.c); PV.cy += dy / PV.s; drawPick(); });
  pick.addEventListener("pointerup", e => { ptr.delete(e.pointerId);
    if (mv < 6 && ptr.size === 0 && pickMode) {
      const r = pick.getBoundingClientRect(), x = e.clientX - r.left - r.width / 2, y = e.clientY - r.top - r.height / 2;
      const ll = [PV.cx + x / (PV.s * PV.c), PV.cy - y / PV.s], n = nearestLabel(ll);
      if (!n) return;
      const node = NET.nodes[n.node], pt = [node[0], node[1]];
      if (pickMode === "start") START = pt; else FINISH = pt;
      setPick(null); ptText(); drawPick(); saveSettings();
    } });
  pick.addEventListener("wheel", e => { if (!PV) return; e.preventDefault(); const r = pick.getBoundingClientRect(), f = Math.exp(-e.deltaY * 0.0015), mx = e.clientX - r.left - r.width / 2, my = e.clientY - r.top - r.height / 2;
    PV.cx += mx / (PV.s * PV.c) * (1 - 1 / f); PV.cy -= my / PV.s * (1 - 1 / f); PV.s *= f; drawPick(); }, { passive: false });
  $("pzin").addEventListener("click", () => { PV.s *= 1.5; drawPick(); }); $("pzout").addEventListener("click", () => { PV.s /= 1.5; drawPick(); });
  $("pfit").addEventListener("click", () => { fitPick(); drawPick(); });
  new ResizeObserver(() => drawPick()).observe(pick);
  for (const id of Object.keys(TYPE_TOGGLES)) $(id).addEventListener("change", () => { drawPick(); ptText(); });
}
function netInfo() {
  if (!NET) return;
  const bl = new Set(blockTypes().map(t => NET.types.indexOf(t)));
  let km = 0; for (const e of NET.edges) if (!bl.has(NET.phys[e[2]].t)) km += e[4];
  $("netInfo").textContent = `${NET.name}: ${Math.round(km / 2000 * 0.621371)} miles of trail available.`;
}
for (const id of Object.keys(TYPE_TOGGLES)) $(id).addEventListener("change", netInfo);

// ------------------------------------------------------------ race GPX
function parseGpx(text) {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("This file isn't valid GPX.");
  let pts = [...doc.getElementsByTagName("trkpt")]; if (!pts.length) pts = [...doc.getElementsByTagName("rtept")];
  const out = [];
  for (const p of pts) { const e = p.getElementsByTagName("ele")[0]; if (!e) continue; const z = parseFloat(e.textContent); if (isFinite(z)) out.push([parseFloat(p.getAttribute("lon")), parseFloat(p.getAttribute("lat")), z]); }
  const nm = doc.querySelector("trk > name") || doc.querySelector("metadata > name");
  return { pts: out, name: nm ? nm.textContent.trim() : "" };
}
async function loadGpx(file) {
  try {
    const { pts, name } = parseGpx(await file.text());
    if (pts.length < 2) throw new Error("No elevation data in this GPX.");
    TARGET = buildTarget(pts, DEFAULTS);
    RACE = (name || file.name.replace(/\.gpx$/i, "")).slice(0, 60);
    const f = TARGET.features.map(x => `${x.kind} at mile ${(x.distance * MI).toFixed(1)}`).join(", ");
    $("race").innerHTML = `<b>${esc(RACE)}</b><br>${(TARGET.total * MI).toFixed(2)} mi · ${fmtFt(TARGET.gain * FT)} climb · main climb ${fmtFt(TARGET.main_climb.gain * FT)}<br><span style="color:var(--mute)">${TARGET.features.length ? "Features: " + esc(f) : "No big peaks or valleys found."}</span>`;
    $("dropText").innerHTML = `<b>${esc(file.name)}</b><br>Choose another file`;
    drawRaceMini(); ready();
  } catch (e) { TARGET = null; $("race").textContent = e.message; ready(); }
}
$("gpx").addEventListener("change", e => e.target.files[0] && loadGpx(e.target.files[0]));
const drop = $("drop");
drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", e => { e.preventDefault(); drop.classList.remove("over"); const f = e.dataTransfer.files[0]; if (f) loadGpx(f); });
function drawRaceMini() {
  const c = $("raceProf"); c.hidden = false; const r = c.getBoundingClientRect(), d = devicePixelRatio || 1;
  c.width = r.width * d; c.height = r.height * d; const x = c.getContext("2d"); x.setTransform(d, 0, 0, d, 0, 0);
  const T = TARGET.T, lo = Math.min(...T), hi = Math.max(...T), n = T.length;
  x.fillStyle = "rgba(217,83,30,.15)"; x.strokeStyle = "#d9531e"; x.lineWidth = 2; x.beginPath(); x.moveTo(0, r.height);
  T.forEach((v, i) => x.lineTo(i / (n - 1) * r.width, r.height - 4 - (v - lo) / (hi - lo || 1) * (r.height - 8))); x.lineTo(r.width, r.height); x.fill();
  x.beginPath(); T.forEach((v, i) => { const X = i / (n - 1) * r.width, Y = r.height - 4 - (v - lo) / (hi - lo || 1) * (r.height - 8); i ? x.lineTo(X, Y) : x.moveTo(X, Y); }); x.stroke();
}

// ------------------------------------------------------------ time budget -> plan
const budgetSec = () => Math.max(120, ((+$("hrs").value || 0) * 60 + (+$("mins").value || 0)) * 60);
function makePlan(T, W) {
  const seed = Math.min(Math.max(0.12 * T, 20), 5400), broad = Math.min(Math.max(0.25 * T, 20), 3 * 3600);
  return {
    seed, broad, polish: Math.max(T - seed - broad, 30),
    width: T < 1200 ? 200 : T < 7200 ? 400 : 600,
    iters: T < 1800 ? 120000 : T < 3 * 3600 ? 250000 : 400000,
    restarts: T < 1800 ? 2 : 4,
    maxSeeds: T < 1800 ? 30 : T < 3 * 3600 ? 70 : 120,
  };
}
function showPlan() {
  const T = budgetSec(), W = +$("cores").value || 1, p = makePlan(T, W);
  $("plan").innerHTML = `<b>${fmtDur(T)}</b> on ${W} core${W > 1 ? "s" : ""}: about ${fmtDur(p.seed)} building candidate routes, ${fmtDur(p.broad)} improving the best ${p.maxSeeds} distinct ones, then ${fmtDur(p.polish)} polishing the leaders.`;
}
for (const id of ["hrs", "mins", "cores"]) $(id).addEventListener("input", showPlan);
$("presets").addEventListener("click", e => { const b = e.target.closest("button"); if (!b) return; const m = +b.dataset.m; $("hrs").value = Math.floor(m / 60); $("mins").value = m % 60; showPlan(); });
showPlan();
function ready() {
  $("start").disabled = !(NET && TARGET);
  $("goNote").textContent = !NET ? "Loading the trail network…" : !TARGET ? "Choose a race GPX to start." : "Ready. You can stop early and keep the best route found so far.";
}

// ------------------------------------------------------------ worker pool
class Pool {
  constructor(n) { this.ws = []; this.n = n; this.cb = new Map(); this.id = 0; }
  spawn() {
    for (let k = 0; k < this.n; k++) {
      const w = new Worker("engine.js");
      w.onmessage = e => { const m = e.data, c = this.cb.get(m.id); if (!c) return; if (m.progress || m.heartbeat) return c.onp && c.onp(m); this.cb.delete(m.id); m.error ? c.rej(new Error(m.error)) : c.res(m); };
      w.onerror = e => { for (const [, c] of this.cb) c.rej(new Error(e.message || "worker error")); };
      this.ws.push(w);
    }
  }
  call(k, msg, onp) { return new Promise((res, rej) => { const id = ++this.id; this.cb.set(id, { res, rej, onp }); this.ws[k].postMessage({ ...msg, id }); }); }
  kill() { for (const w of this.ws) w.terminate(); for (const [, c] of this.cb) c.rej(new Error("stopped")); this.cb.clear(); this.ws = []; }
}

// ------------------------------------------------------------ search
let RUN = null;
function physKey(route) { const s = new Set(); for (const e of route) s.add(NET.edges[e][2]); return s; }
function diverse(pool, k, lim = 0.7) {
  const out = [];
  for (const c of [...pool].sort((a, b) => a.score - b.score)) {
    if (out.some(o => { let i = 0; for (const p of c.phys) if (o.phys.has(p)) i++; return i / (c.phys.size + o.phys.size - i) >= lim; })) continue;
    out.push(c); if (out.length >= k) break;
  }
  return out;
}
function addLoop(score, route) {
  if (!isFinite(score)) return;
  const key = route.join(",");
  if (RUN.keys.has(key)) return; RUN.keys.add(key);
  RUN.pool.push({ score, route, phys: physKey(route) });
  if (RUN.pool.length > 4000) { RUN.pool.sort((a, b) => a.score - b.score); RUN.pool.length = 2500; }
  if (!RUN.best || score < RUN.best.score - 1e-9) { RUN.best = { score, route }; onBest(); }
}
function log(t) { const li = document.createElement("li"); li.textContent = `${fmtT((Date.now() - RUN.t0) / 1000)}  ${t}`; $("log").prepend(li); }
function setPhase(t) { $("phase").textContent = t; }

$("start").addEventListener("click", startRun);
async function startRun() {
  const W = Math.max(1, Math.min(64, +$("cores").value || 1)), T = budgetSec();
  const opts = currentOpts(); saveSettings();
  const VM = buildModel(NET, TARGET, opts);
  RUN = { t0: Date.now(), T, W, deadline: Date.now() + T * 1000, opts, VM, pool: [], keys: new Set(), best: null, stopped: false, plan: makePlan(T, W), mps: 30000, race: RACE, target: TARGET };
  $("setupWrap").hidden = true; $("runWrap").hidden = false; $("resWrap").hidden = true; $("log").textContent = ""; $("stop").hidden = false; $("bestScore").textContent = "–"; R = null;
  $("runTitle").textContent = `Searching for ${RACE}`;
  document.title = "Searching… · Race profile trail finder";
  try { RUN.lock = await navigator.wakeLock?.request("screen"); } catch (e) { /* not allowed here */ }
  RUN.timer = setInterval(tickUi, 1000); tickUi();
  const pool = RUN.workers = new Pool(W);
  try {
    pool.spawn();
    setPhase(`Preparing ${W} search worker${W > 1 ? "s" : ""}…`);
    const inits = await Promise.all(pool.ws.map((_, k) => pool.call(k, { cmd: "init", net: NET, target: TARGET, opts, search: true, rank: k === 0 })));
    const I = inits[0];
    log(`Network ready: ${I.N} junctions, ${Math.round(I.km * 0.621371)} miles of trail. ${I.loop ? "Loop" : "One way"}.`);
    if (I.startSnap != null) log(`Start fixed at the junction ${Math.round(I.startSnap)} m from the chosen point.`);
    if (I.finishSnap != null) log(`Finish fixed at the junction ${Math.round(I.finishSnap)} m from the chosen point.`);
    if (I.finishSnap != null) {
      if (!isFinite(I.startToFinish)) throw new Error("The start and finish aren't connected by the allowed trails. Allow more trail types or move a point.");
      if (I.startToFinish > TARGET.total * opts.settings.MAX_DISTANCE_RATIO) throw new Error(`The start and finish are ${(I.startToFinish * MI).toFixed(1)} mi apart by trail, longer than the race allows. Move them closer.`);
    }
    await phaseSeed(I.starts);
    await phaseBroad();
    await phasePolish();
  } catch (e) { if (!RUN.stopped) { log("Error: " + e.message); console.error(e); } }
  finish();
}
async function phaseSeed(starts) {
  const P = RUN.plan, end = Math.min(RUN.t0 + P.seed * 1000, RUN.deadline); let i = 0, done = 0;
  // with a fixed start there is one start junction: search it with wider and wider beams instead
  const jobs = starts.length === 1 ? [1, 2, 4, 8, 16].map(f => ({ start: starts[0], width: Math.min(P.width * f, 6000), keep: 80 })) : starts.map(s => ({ start: s, width: P.width, keep: 30 }));
  setPhase(starts.length === 1 ? "Building candidate routes from your start with wider and wider searches…" : `Building candidate routes from the most promising start junctions (beam width ${P.width})…`);
  await Promise.all(RUN.workers.ws.map(async (_, k) => {
    while (!RUN.stopped && Date.now() < end && i < jobs.length) {
      const j = jobs[i++], r = await RUN.workers.call(k, { cmd: "beam", start: j.start, width: j.width, keep: j.keep });
      for (const L of r.loops) addLoop(L.score, L.route); done++;
      setPhase(`Building candidate routes: ${done} searches done, ${RUN.pool.length} routes so far.`);
    }
  }));
  log(`Candidate routes: ${done} searches, ${RUN.pool.length} routes, best ${RUN.best ? RUN.best.score.toFixed(2) : "none"}.`);
  if (!RUN.pool.length) throw new Error("No route of the right length was found. Try allowing more trail types, more trail reuse, or a wider distance range.");
}
async function phaseBroad() {
  const P = RUN.plan, left = (RUN.deadline - Date.now()) / 1000, budget = Math.min(P.broad, left * 0.35), end = Date.now() + budget * 1000;
  const seeds = diverse(RUN.pool, P.maxSeeds); let i = 0, done = 0;
  setPhase(`Improving the ${seeds.length} most distinct routes (annealing + exhaustive local search)…`);
  await Promise.all(RUN.workers.ws.map(async (_, k) => {
    while (!RUN.stopped && i < seeds.length) {
      const est = P.restarts * P.iters / RUN.mps + 3;
      if (Date.now() + est * 1000 > end && done > 0) break;
      const s = seeds[i++], t = Date.now();
      const r = await RUN.workers.call(k, { cmd: "anneal", route: s.route, iters: P.iters, restarts: P.restarts, t0: 4.0, t1: 0.05, seed: 1000 + i });
      if (r.annealSec > 0.5) RUN.mps = 0.7 * RUN.mps + 0.3 * (P.restarts * P.iters / r.annealSec);
      addLoop(r.score, r.route); done++;
      setPhase(`Improving distinct routes: ${done} of ${seeds.length} done.`);
    }
  }));
  log(`Broad search: ${done} routes improved, best ${RUN.best.score.toFixed(2)}. Speed ≈ ${Math.round(RUN.mps / 1000)}k moves/s per core.`);
}
async function phasePolish() {
  let round = 0;
  while (!RUN.stopped) {
    const left = (RUN.deadline - Date.now()) / 1000; if (left < 15) break;
    const len = Math.min(left, Math.max(60, Math.min(3600, left / 4)));
    const W = RUN.workers.ws.length, focus = round % 3 === 2;
    const elites = diverse(RUN.pool, focus ? Math.min(2, W) : Math.min(8, Math.max(W, 4)));
    setPhase(`Polishing round ${round + 1}${focus ? " (focused on the top loops)" : ""}: ${elites.map(e => e.score.toFixed(2)).join(", ")}. Ends in ${fmtDur(len)}.`);
    const before = RUN.best.score;
    await Promise.all(RUN.workers.ws.map((_, k) => {
      const mine = elites.length <= W ? [elites[k % elites.length]] : elites.filter((_, j) => j % W === k);
      const odd = k % 2 === 1;
      return RUN.workers.call(k, { cmd: "ils", routes: mine.map(e => e.route), seconds: len, iters: odd ? 600000 : 1000000, t0: odd ? 0.8 : 1.0, t1: 0.01,
        segMove: odd ? 12000 : 0, mps: RUN.mps / 4, seed: 777 + round * 101 + k }, m => { if (m.progress) addLoop(m.score, m.route); })
        .then(r => r.elites.forEach(e => addLoop(e.score, e.route)));
    }));
    log(`Polishing round ${round + 1}: best ${before.toFixed(2)} → ${RUN.best.score.toFixed(2)}.`);
    round++;
  }
}
$("stop").addEventListener("click", () => { if (!RUN || RUN.stopped) return; RUN.stopped = true; RUN.workers?.kill(); });
function finish() {
  clearInterval(RUN.timer); RUN.workers?.kill(); try { RUN.lock?.release(); } catch (e) {}
  document.title = "Race profile trail finder";
  if (!RUN.best) { $("runTitle").textContent = "No route found"; $("stop").hidden = true; setPhase("Nothing that fits was found. Try allowing more trail types, more trail reuse, a wider distance range, or different start/finish points."); $("setupWrap").hidden = false; drawPick(); return; }
  $("runTitle").textContent = `Done: best score ${RUN.best.score.toFixed(2)}`; $("stop").hidden = true;
  setPhase(RUN.stopped ? "Stopped early. Here is the best route found." : "Finished. Here is the best route found.");
  save(); showResult(RUN.VM, RUN.best.route, RUN.target, RUN.race, true);
}
function tickUi() {
  const el = (Date.now() - RUN.t0) / 1000;
  $("elapsed").textContent = fmtT(el); $("remain").textContent = fmtT(RUN.T - el);
  $("barFill").style.width = Math.min(100, el / RUN.T * 100) + "%";
  $("nLoops").textContent = RUN.pool.length.toLocaleString();
}
let lastSave = 0, lastDraw = 0;
function onBest() {
  $("bestScore").textContent = RUN.best.score.toFixed(2);
  if (Date.now() - lastSave > 10000) { save(); lastSave = Date.now(); }
  if (Date.now() - lastDraw > 3000) { lastDraw = Date.now(); showResult(RUN.VM, RUN.best.route, RUN.target, RUN.race, false); }
}
function save() {
  try { localStorage.setItem(STORE, JSON.stringify({ v: 1, when: Date.now(), race: RUN.race, target: RUN.target, opts: RUN.opts, best: RUN.best, T: RUN.T })); } catch (e) {}
}
function loadSaved() { try { return JSON.parse(localStorage.getItem(STORE) || "null"); } catch (e) { return null; } }
if (loadSaved()) $("lastBtn").hidden = false;
$("lastBtn").addEventListener("click", () => {
  const s = loadSaved(); if (!s || !NET) return;
  const VM = buildModel(NET, s.target, s.opts);
  $("setupWrap").hidden = true; $("runWrap").hidden = true;
  showResult(VM, s.best.route, s.target, s.race, true);
});
$("again").addEventListener("click", () => { stopPlay(); $("resWrap").hidden = true; $("runWrap").hidden = true; $("setupWrap").hidden = false; if (loadSaved()) $("lastBtn").hidden = false; scrollTo(0, 0); drawPick(); });

// ------------------------------------------------------------ results explorer
let LOOP = true, R = null, RP = null, FEAT = [], NETL = [], SEGS = [], mode = "grade", mi = 0, view = null, playing = false, lastT = 0, follow = false, GPX = "", cosL = 1, dpr = 1;
const map = $("map"), mctx = map.getContext("2d"), prof = $("prof"), pctx = prof.getContext("2d");
const probe = document.createElement("i"); probe.style.display = "none"; document.body.append(probe);
const css = n => { probe.style.color = `var(${n})`; return getComputedStyle(probe).color; };

function showResult(VM, origRoute, target, race, final) {
  const local = fromOrig(VM, origRoute); if (!local) return;
  const det = routeDetail(VM, local), first = R === null || final;
  // route points every ~15 m with loop elevation (relative), grade and trail
  const pos = det.pos, el = det.elev, pts = []; let last = -1e9;
  const elevAt = d => interp(d, pos, el);
  for (const c of det.coords) if (c[3] - last >= 15 || c === det.coords[det.coords.length - 1]) { pts.push(c); last = c[3]; }
  R = pts.map(c => { const d = c[3], g = (elevAt(d + 50) - elevAt(d - 50)) / Math.max(Math.min(d + 50, pos[pos.length - 1]) - Math.max(d - 50, 0), 1) * 100;
    return [c[0], c[1], d * MI, elevAt(d) * FT, g, c[4]]; });
  SEGS = det.segs; LOOP = det.loop;
  const sc = VM.stretch ? det.total / VM.Dt : 1;
  RP = target.ts.map((s, i) => [s * sc * MI, target.T[i] * FT]);
  FEAT = target.features.map((f, i) => ({ mi: f.distance * MI, kind: f.kind, off: det.ferr[i] * FT }));
  // background network: allowed trails only, thinned
  const allowed = new Set(Array.from(VM.physOrig));
  NETL = []; for (let p = 0; p < NET.phys.length; p++) { if (!allowed.has(p)) continue; const c = NET.phys[p].c, l = []; for (let k = 0; k < c.length; k += 3) if (k === 0 || k === c.length - 3 || k % 9 === 0) l.push([c[k], c[k + 1]]); NETL.push(l); }
  cosL = Math.cos(det.start[1] * Math.PI / 180);
  // GPX text
  const name = `${race} on ${NET.name} trails`.replace(/[<&>]/g, "");
  GPX = `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Race profile trail finder" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>${name}</name><trkseg>\n` +
    det.coords.map(c => `<trkpt lat="${c[1].toFixed(7)}" lon="${c[0].toFixed(7)}"><ele>${c[2].toFixed(1)}</ele></trkpt>`).join("\n") + "\n</trkseg></trk></gpx>\n";
  // figures
  $("figs").innerHTML = (LOOP ? [] : [[`${(haversine(det.start[0], det.start[1], det.end[0], det.end[1]) * MI).toFixed(1)} mi`, "start to finish, straight line"]]).concat([
    [`${(det.total * MI).toFixed(2)} mi`, `race is ${(target.total * MI).toFixed(2)} mi`],
    [fmtFt(det.gain * FT), `total climb, race ${fmtFt(target.gain * FT)}`],
    [fmtFt(det.mgain * FT), `main climb, race ${fmtFt(target.main_climb.gain * FT)}`],
    [det.score.toFixed(2), "score, lower is better"],
    [`${(det.rep * MI).toFixed(2)} mi`, "trail reused"],
  ]).map(([b, s]) => `<div><b>${b}</b><span>${s}</span></div>`).join("");
  $("rRaceName").textContent = race.length > 18 ? "Race" : race;
  const worst = FEAT.reduce((a, f) => (!a || f.off > a.off ? f : a), null);
  $("profHead").textContent = worst && worst.off > 60 ? `Elevation profile: the ${worst.kind} at mile ${worst.mi.toFixed(1)} is ${Math.round(worst.off)} ft off` : "Elevation profile: the route tracks the race closely";
  $("chips").innerHTML = [["Start", 0], ...FEAT.map(f => [`${f.kind === "peak" ? "Peak" : "Valley"} mi ${f.mi.toFixed(1)} · ${f.off <= 30 ? "on target" : Math.round(f.off) + " ft off"}`, f.mi])]
    .map(([t, m]) => `<button data-mi="${m}">${esc(t)}</button>`).join("");
  // turn by turn (merge consecutive pieces of the same trail)
  let rows = []; let d0 = 0;
  for (const s of SEGS) {
    const lab = s.label || "Unnamed trail", typ = (s.type || "").replace(/_/g, " ").toLowerCase(), lastRow = rows[rows.length - 1];
    if (lastRow && lastRow.lab === lab) { lastRow.dist += s.dist; lastRow.climb += s.climb; }
    else rows.push({ at: d0, lab, typ, dist: s.dist, climb: s.climb });
    d0 += s.dist;
  }
  const legs = [];
  for (const r of rows) {
    const prev = legs[legs.length - 1];
    if (prev && (r.dist < 160 || prev.lab === r.lab)) { prev.dist += r.dist; prev.climb += r.climb; if (r.dist > prev.main) { prev.lab = r.lab; prev.typ = r.typ; prev.main = r.dist; } }
    else legs.push({ ...r, main: r.dist });
  }
  rows = legs; $("turnSum").textContent = `Turn by turn (${rows.length} legs)`;
  $("turns").tBodies[0].innerHTML = rows.map(r => `<tr><td class="n">${(r.at * MI).toFixed(2)}</td><td>${esc(r.lab)}</td><td>${esc(r.typ || "–")}</td><td class="n">${(r.dist * MI).toFixed(2)} mi</td><td class="n">${fmtFt(r.climb * FT)}</td></tr>`).join("");
  $("again").hidden = !final; $("msg").textContent = final ? "" : "Live: updates as the search improves.";
  $("resWrap").hidden = false;
  $("slider").max = R[R.length - 1][2].toFixed(2);
  if (first || !view) fitRoute();
  legend(); setMile(Math.min(mi, R[R.length - 1][2]), true);
}

// colour scales
const lerp = (a, b, t) => a + (b - a) * t;
function ramp(stops, t) { t = Math.max(0, Math.min(1, t)); const k = Math.min(stops.length - 2, Math.floor(t * (stops.length - 1))), f = t * (stops.length - 1) - k, a = stops[k], b = stops[k + 1]; return `rgb(${lerp(a[0], b[0], f) | 0},${lerp(a[1], b[1], f) | 0},${lerp(a[2], b[2], f) | 0})`; }
const GRADE = [[26,133,72],[120,190,110],[245,220,120],[240,140,70],[196,30,58]];
const MATCH = [[33,102,172],[146,197,222],[230,230,230],[244,165,130],[178,24,43]];
const gradeColor = g => ramp(GRADE, (g + 15) / 30), diffColor = d => ramp(MATCH, (d + 300) / 600);
function idxAt(x) { let lo = 0, hi = R.length - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (R[m][2] <= x) lo = m; else hi = m; } return lo; }
function raceAt(x) { let lo = 0, hi = RP.length - 1; if (x <= RP[0][0]) return RP[0][1]; if (x >= RP[hi][0]) return RP[hi][1]; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (RP[m][0] <= x) lo = m; else hi = m; } return lerp(RP[lo][1], RP[hi][1], (x - RP[lo][0]) / (RP[hi][0] - RP[lo][0])); }
function loopAt(x) { const i = idxAt(x), j = Math.min(i + 1, R.length - 1), t = R[j][2] > R[i][2] ? (x - R[i][2]) / (R[j][2] - R[i][2]) : 0; return [lerp(R[i][3], R[j][3], t), i, j, t]; }
function sizeCanvas(c) { dpr = devicePixelRatio || 1; const r = c.getBoundingClientRect(); c.width = Math.round(r.width * dpr); c.height = Math.round(r.height * dpr); return r; }
function fitRoute() {
  const r = map.getBoundingClientRect(); let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9;
  for (const p of R) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  view = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, s: Math.min((r.width - 60) / ((x1 - x0) * cosL || 1e-6), (r.height - 60) / ((y1 - y0) || 1e-6)) };
}
const px = (lon, lat, r) => [r.width / 2 + (lon - view.cx) * cosL * view.s, r.height / 2 - (lat - view.cy) * view.s];
function drawMap() {
  if (!R || $("resWrap").hidden) return;
  const r = sizeCanvas(map); mctx.setTransform(dpr, 0, 0, dpr, 0, 0); mctx.clearRect(0, 0, r.width, r.height); mctx.lineCap = mctx.lineJoin = "round";
  mctx.strokeStyle = css("--net"); mctx.lineWidth = 1.2; mctx.beginPath();
  for (const l of NETL) l.forEach((p, k) => { const [x, y] = px(p[0], p[1], r); k ? mctx.lineTo(x, y) : mctx.moveTo(x, y); });
  mctx.stroke();
  mctx.strokeStyle = css("--bg"); mctx.lineWidth = 7; mctx.beginPath(); R.forEach((p, k) => { const [x, y] = px(p[0], p[1], r); k ? mctx.lineTo(x, y) : mctx.moveTo(x, y); }); mctx.stroke();
  mctx.lineWidth = 4;
  for (let k = 1; k < R.length; k++) { const a = R[k - 1], b = R[k], [x0, y0] = px(a[0], a[1], r), [x1, y1] = px(b[0], b[1], r);
    mctx.strokeStyle = mode === "grade" ? gradeColor(b[4]) : diffColor(b[3] - raceAt(b[2])); mctx.beginPath(); mctx.moveTo(x0, y0); mctx.lineTo(x1, y1); mctx.stroke(); }
  mctx.font = "600 11px Inter, sans-serif"; mctx.textAlign = "center"; mctx.textBaseline = "middle";
  for (let m = 5; m < R[R.length - 1][2]; m += 5) { const i = idxAt(m), [x, y] = px(R[i][0], R[i][1], r);
    mctx.fillStyle = css("--ink"); mctx.beginPath(); mctx.arc(x, y, 10, 0, 7); mctx.fill(); mctx.fillStyle = css("--bg"); mctx.fillText(m, x, y + .5); }
  const [sx, sy] = px(R[0][0], R[0][1], r);
  if (LOOP) { mctx.fillStyle = css("--ink"); mctx.fillRect(sx - 9, sy - 9, 18, 18); mctx.fillStyle = css("--bg"); mctx.font = "600 9px Inter, sans-serif"; mctx.fillText("S/F", sx, sy + .5); }
  else {
    const e = R[R.length - 1], [fx, fy] = px(e[0], e[1], r);
    mctx.fillStyle = css("--ink"); mctx.fillRect(fx - 9, fy - 9, 18, 18); mctx.fillStyle = css("--bg"); mctx.font = "600 11px Inter, sans-serif"; mctx.fillText("F", fx, fy + .5);
    mctx.fillStyle = "#1a8548"; mctx.beginPath(); mctx.arc(sx, sy, 10, 0, 7); mctx.fill(); mctx.fillStyle = "#fff"; mctx.fillText("S", sx, sy + .5);
  }
  const [, i, j, t] = loopAt(mi), [cx, cy] = px(lerp(R[i][0], R[j][0], t), lerp(R[i][1], R[j][1], t), r);
  mctx.fillStyle = css("--accent"); mctx.strokeStyle = "#fff"; mctx.lineWidth = 3; mctx.beginPath(); mctx.arc(cx, cy, 9, 0, 7); mctx.fill(); mctx.stroke();
  return [cx, cy, r];
}
function legend() {
  const g = mode === "grade", stops = (g ? GRADE : MATCH).map((c, k, a) => `rgb(${c}) ${k / (a.length - 1) * 100}%`).join(",");
  $("legend").innerHTML = `${g ? "Grade" : "Loop vs race"}<div class="lb" style="background:linear-gradient(90deg,${stops})"></div><div class="ends"><span>${g ? "−15% down" : "300 ft lower"}</span><span>${g ? "+15% up" : "300 ft higher"}</span></div>`;
}
let P = null;
function drawProf() {
  if (!R || $("resWrap").hidden) return;
  const r = sizeCanvas(prof); pctx.setTransform(dpr, 0, 0, dpr, 0, 0); pctx.clearRect(0, 0, r.width, r.height);
  const L = 52, Rr = 22, T = 14, B = 26, W = r.width - L - Rr, H = r.height - T - B;
  const xmax = Math.max(R[R.length - 1][2], RP[RP.length - 1][0]);
  let lo = 0, hi = 0; for (const p of R) { lo = Math.min(lo, p[3]); hi = Math.max(hi, p[3]); } for (const p of RP) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); }
  const span = hi - lo || 100, step = span > 3000 ? 1000 : span > 1200 ? 400 : span > 500 ? 200 : 100;
  const ymin = Math.floor((lo - span * 0.08) / step) * step, ymax = Math.ceil((hi + span * 0.05) / step) * step;
  const X = v => L + v / xmax * W, Y = v => T + (ymax - v) / (ymax - ymin) * H; P = { L, W, xmax };
  pctx.font = "12px Inter, sans-serif"; pctx.fillStyle = css("--mute"); pctx.strokeStyle = css("--line"); pctx.lineWidth = 1; pctx.textAlign = "right"; pctx.textBaseline = "middle";
  for (let v = ymin; v <= ymax; v += step) { pctx.beginPath(); pctx.moveTo(L, Y(v)); pctx.lineTo(L + W, Y(v)); pctx.stroke(); pctx.fillText(v.toLocaleString() + " ft", L - 6, Y(v)); }
  pctx.textAlign = "center"; pctx.textBaseline = "top"; const xs = xmax > 40 ? 10 : 5;
  for (let v = 0; v <= xmax; v += xs) pctx.fillText(v + " mi", X(v), T + H + 8);
  pctx.setLineDash([3, 4]); pctx.strokeStyle = css("--mute");
  for (const f of FEAT) { pctx.beginPath(); pctx.moveTo(X(f.mi), T); pctx.lineTo(X(f.mi), T + H); pctx.stroke(); }
  pctx.setLineDash([]);
  pctx.fillStyle = "rgba(217,83,30,.12)"; pctx.beginPath(); pctx.moveTo(X(RP[0][0]), Y(Math.max(ymin, 0)));
  for (const p of RP) pctx.lineTo(X(p[0]), Y(p[1])); pctx.lineTo(X(RP[RP.length - 1][0]), Y(Math.max(ymin, 0))); pctx.fill();
  pctx.strokeStyle = css("--race"); pctx.lineWidth = 2.2; pctx.beginPath(); RP.forEach((p, k) => k ? pctx.lineTo(X(p[0]), Y(p[1])) : pctx.moveTo(X(p[0]), Y(p[1]))); pctx.stroke();
  pctx.strokeStyle = css("--anc"); pctx.beginPath(); R.forEach((p, k) => k ? pctx.lineTo(X(p[2]), Y(p[3])) : pctx.moveTo(X(p[2]), Y(p[3]))); pctx.stroke();
  const [a] = loopAt(mi), ra = raceAt(mi), cx = X(mi);
  pctx.strokeStyle = css("--ink"); pctx.lineWidth = 1; pctx.beginPath(); pctx.moveTo(cx, T); pctx.lineTo(cx, T + H); pctx.stroke();
  for (const [v, c] of [[ra, "--race"], [a, "--anc"]]) { pctx.fillStyle = css(c); pctx.strokeStyle = css("--bg"); pctx.lineWidth = 2; pctx.beginPath(); pctx.arc(cx, Y(v), 5, 0, 7); pctx.fill(); pctx.stroke(); }
  // key, top-left inside the plot
  pctx.font = "600 13px Inter, sans-serif"; pctx.textAlign = "left"; pctx.textBaseline = "top";
  pctx.fillStyle = css("--race"); pctx.fillText("Race", L + 8, T + 2); pctx.fillStyle = css("--anc"); pctx.fillText("Loop", L + 52, T + 2);
}
function setMile(x, keepView) {
  if (!R) return;
  mi = Math.max(0, Math.min(R[R.length - 1][2], x)); $("slider").value = mi.toFixed(2);
  const [a, i] = loopAt(mi), ra = raceAt(mi), p = R[i], s = SEGS[p[5]] || {};
  $("rMile").innerHTML = `${mi.toFixed(2)} <small>mi</small>`; $("rAnc").textContent = fmtFt(a); $("rRace").textContent = fmtFt(ra);
  const d = a - ra; $("rDiff").textContent = Math.abs(d) < 15 ? "on target" : `${Math.abs(Math.round(d))} ft ${d > 0 ? "higher" : "lower"}`;
  $("rGrade").textContent = (p[4] > 0 ? "+" : "") + p[4].toFixed(1) + "%";
  const t = $("rTrail"); t.textContent = ""; const b = document.createElement("b"); b.textContent = s.label || "Unnamed trail";
  t.append(b, s.type ? " · " + s.type.replace(/_/g, " ").toLowerCase() : "");
  const pos = drawMap(); drawProf();
  if (pos && !keepView && (playing || follow)) { const [cx, cy, r] = pos, m = playing ? 0.18 : 0.04;
    if (cx < r.width * m || cx > r.width * (1 - m) || cy < r.height * m || cy > r.height * (1 - m)) { const [, i2, j2, t2] = loopAt(mi); view.cx = lerp(R[i2][0], R[j2][0], t2); view.cy = lerp(R[i2][1], R[j2][1], t2); drawMap(); } }
}
function setMode(m) { mode = m; $("mGrade").setAttribute("aria-pressed", m === "grade"); $("mMatch").setAttribute("aria-pressed", m === "match"); legend(); setMile(mi, true); }
$("mGrade").addEventListener("click", () => setMode("grade")); $("mMatch").addEventListener("click", () => setMode("match"));
$("slider").addEventListener("input", e => { stopPlay(); setMile(+e.target.value); });
$("zin").addEventListener("click", () => { view.s *= 1.4; drawMap(); }); $("zout").addEventListener("click", () => { view.s /= 1.4; drawMap(); });
$("fit").addEventListener("click", () => { fitRoute(); drawMap(); });
$("chips").addEventListener("click", e => { const b = e.target.closest("button"); if (b) { stopPlay(); follow = true; setMile(+b.dataset.mi); follow = false; } });
function stopPlay() { playing = false; $("play").textContent = "Play"; }
function tick(t) { if (!playing) return; const dt = Math.min(0.1, (t - lastT) / 1000); lastT = t; if (mi >= R[R.length - 1][2]) return stopPlay(); setMile(mi + dt * +$("speed").value); requestAnimationFrame(tick); }
$("play").addEventListener("click", () => { if (playing) return stopPlay(); if (mi >= R[R.length - 1][2] - 0.01) mi = 0; playing = true; $("play").textContent = "Pause"; lastT = performance.now(); requestAnimationFrame(tick); });
addEventListener("keydown", e => { if (!R || $("resWrap").hidden || /INPUT|SELECT/.test(e.target.tagName)) return; if (e.key === "ArrowRight") { stopPlay(); setMile(mi + 0.1); } if (e.key === "ArrowLeft") { stopPlay(); setMile(mi - 0.1); } });
let pdown = false; const profPick = e => { if (!P) return; const r = prof.getBoundingClientRect(); stopPlay(); setMile((e.clientX - r.left - P.L) / P.W * P.xmax); };
prof.addEventListener("pointerdown", e => { pdown = true; prof.setPointerCapture(e.pointerId); profPick(e); });
prof.addEventListener("pointermove", e => { if (pdown) profPick(e); }); prof.addEventListener("pointerup", () => pdown = false);
const ptrs = new Map(); let moved = 0, pinch0 = 0, s0 = 0;
map.addEventListener("pointerdown", e => { if (!view) return; map.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.clientX, e.clientY]); moved = 0; map.classList.add("drag");
  if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = Math.hypot(a[0] - b[0], a[1] - b[1]); s0 = view.s; } });
map.addEventListener("pointermove", e => { if (!ptrs.has(e.pointerId)) return; const p = ptrs.get(e.pointerId), dx = e.clientX - p[0], dy = e.clientY - p[1]; ptrs.set(e.pointerId, [e.clientX, e.clientY]);
  if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; view.s = s0 * Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch0; moved = 99; drawMap(); return; }
  moved += Math.abs(dx) + Math.abs(dy); view.cx -= dx / (view.s * cosL); view.cy += dy / view.s; drawMap(); });
map.addEventListener("pointerup", e => { ptrs.delete(e.pointerId); map.classList.remove("drag");
  if (moved < 6 && ptrs.size === 0 && R) { const r = map.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top; let best = 1e9, bi = 0;
    R.forEach((p, k) => { const [qx, qy] = px(p[0], p[1], r), d = (qx - x) ** 2 + (qy - y) ** 2; if (d < best) { best = d; bi = k; } }); if (best < 900) { stopPlay(); setMile(R[bi][2], true); } } });
map.addEventListener("wheel", e => { if (!view) return; e.preventDefault(); const r = map.getBoundingClientRect(), f = Math.exp(-e.deltaY * 0.0015), mx = e.clientX - r.left - r.width / 2, my = e.clientY - r.top - r.height / 2;
  view.cx += mx / (view.s * cosL) * (1 - 1 / f); view.cy -= my / view.s * (1 - 1 / f); view.s *= f; drawMap(); }, { passive: false });
const ro = new ResizeObserver(() => { drawMap(); drawProf(); }); ro.observe(map); ro.observe(prof);
new MutationObserver(() => setMile(mi, true)).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => setMile(mi, true));
// GPX out
$("dlGpx").addEventListener("click", () => {
  try { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([GPX], { type: "application/gpx+xml" })); a.download = "trail-loop.gpx"; document.body.append(a); a.click(); a.remove();
    $("msg").textContent = "If no download started, use Copy GPX text and paste it into a .gpx file."; } catch (e) { $("msg").textContent = "Download isn't allowed here. Use Copy GPX text."; }
});
$("cpGpx").addEventListener("click", async () => { try { await navigator.clipboard.writeText(GPX); $("msg").textContent = "GPX copied. Paste it into a text file saved as loop.gpx."; } catch (e) { $("msg").textContent = "Copy was blocked by the browser."; } });
}
