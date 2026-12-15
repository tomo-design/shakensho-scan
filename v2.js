/*! メカノAI © 2026 Cablueie. 新しい画面(v2) ① 車検証スキャン */
const $ = id => document.getElementById(id);
const payloads = new Set();
const vid = $("vid"), cv = document.createElement("canvas"), cx = cv.getContext("2d", { willReadFrequently: true });
const native = "BarcodeDetector" in window ? new BarcodeDetector({ formats: ["qr_code"] }) : null;
let stream = null, busy = false;

function fmt(d) { return d ? `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}` : ""; }
function show(car) {
  const days = car.expiry ? Math.ceil((new Date(car.expiry) - Date.now()) / 864e5) : null;
  const rows = [
    ["車検の期限", car.expiry ? fmt(new Date(car.expiry)) + (days < 0 ? "（切れています）" : days <= 90 ? `（あと${days}日）` : "") : ""],
    ["ナンバー", car.plate], ["型式", car.type], ["車台番号", car.vin], ["原動機", car.engine],
    ["初度登録", car.firstReg ? `${car.firstReg.year}年${car.firstReg.month}月` : ""],
  ];
  $("car").innerHTML = rows.filter(r => r[1]).map(([k, v]) =>
    `<dt>${k}</dt><dd${k === "車検の期限" && days !== null && days <= 90 ? ' class="warn"' : ""}>${String(v).replace(/[<&]/g, c => c === "<" ? "&lt;" : "&amp;")}</dd>`).join("");
  $("carCard").hidden = false;
}
function loadHist() { try { return JSON.parse(localStorage.getItem("v2hist") || "[]"); } catch (e) { return []; } }
function drawHist() {
  const h = loadHist();
  $("histCard").hidden = !h.length;
  $("hist").innerHTML = h.map((c, i) => `<li data-i="${i}">${(c.plate || c.type || "").replace(/</g, "&lt;")}　${(c.vin || "").replace(/</g, "&lt;")}</li>`).join("");
}
function save(car) {
  try {
    localStorage.setItem("v2car", JSON.stringify(car));   // ②故障診断はこの車で始める
    const h = loadHist().filter(c => c.vin !== car.vin);
    h.unshift(car);
    localStorage.setItem("v2hist", JSON.stringify(h.slice(0, 20)));
  } catch (e) {}
  drawHist();
}
function add(texts) {
  let fresh = false;
  texts.forEach(t => { if (t && !payloads.has(t)) { payloads.add(t); fresh = true; } });
  if (!fresh) return;
  const r = parsePayloads(payloads);
  const car = { plate: r.plate, type: r.type, vin: r.vin, engine: r.engine, firstReg: r.firstReg,
    expiry: r.expiry ? r.expiry.getTime() : null, at: Date.now() };
  show(car);
  const done = car.vin && car.type && car.expiry;
  $("status").textContent = done ? "読み取りました。" : `QRを${payloads.size}個読みました。残りのQRもうつしてください。`;
  if (done) { stop(); save(car); }
}
/* 1枚ずつしか返さない解読器のために、全体・左半分・右半分を順に見る */
function decodeCanvas(c) {
  const out = [], w = c.width, h = c.height, part = document.createElement("canvas");
  for (const [sx, sw] of [[0, w], [0, w >> 1], [w >> 1, w - (w >> 1)]]) {
    part.width = sw; part.height = h;
    const pc = part.getContext("2d", { willReadFrequently: true });
    pc.drawImage(c, sx, 0, sw, h, 0, 0, sw, h);
    let t = null;
    try {
      const bb = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(part)));
      t = new ZXing.QRCodeReader().decode(bb).getText();
    } catch (e) {}
    if (!t) { const q = jsQR(pc.getImageData(0, 0, sw, h).data, sw, h); t = q && q.data; }
    if (t) out.push(t);
  }
  return out;
}
async function readSource(src, w, h) {
  if (native) { try { const codes = await native.detect(src); if (codes.length) return codes.map(c => c.rawValue); } catch (e) {} }
  const s = Math.min(1, 1600 / Math.max(w, h));
  cv.width = Math.round(w * s); cv.height = Math.round(h * s);
  cx.drawImage(src, 0, 0, cv.width, cv.height);
  return decodeCanvas(cv);
}
async function tick() {
  if (!stream) return;
  if (!busy && vid.videoWidth) {
    busy = true;
    try { add(await readSource(vid, vid.videoWidth, vid.videoHeight)); } finally { busy = false; }
  }
  if (stream) setTimeout(tick, 250);
}
function stop() {
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null; vid.style.display = "none"; $("bLive").textContent = "カメラで車検証のQRを読む";
}
$("bLive").onclick = async () => {
  if (stream) return stop();
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 } } });
    vid.srcObject = stream; vid.style.display = "block"; await vid.play();
    $("bLive").textContent = "カメラを止める";
    $("status").textContent = "横に並んだQRを全部、1回で画面に入れてください。";
    tick();
  } catch (e) { stream = null; $("status").textContent = "カメラが使えません。「写真から読む」を使ってください。"; }
};
$("fPhoto").onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  $("status").textContent = "読んでいます…";
  const img = await createImageBitmap(f);
  const got = await readSource(img, img.width, img.height);
  if (got.length) add(got);
  else $("status").textContent = "QRが見つかりませんでした。QRが大きく写るように撮り直してください。";
  e.target.value = "";
};
$("bClear").onclick = () => { payloads.clear(); $("carCard").hidden = true; $("status").textContent = "横に並んだQRを全部、1回で画面に入れてください。"; };
$("hist").onclick = e => {
  const li = e.target.closest("li"); if (!li) return;
  const car = loadHist()[+li.dataset.i]; if (!car) return;
  show(car); try { localStorage.setItem("v2car", JSON.stringify(car)); } catch (e) {}
};
drawHist();

/* ② 故障診断：手元の辞書（故障コード・症状・車種の持病）で照らし合わせる。ログインなしで動く */
const esc = s => String(s == null ? "" : s).replace(/[<&>"]/g, c => ({ "<": "&lt;", "&": "&amp;", ">": "&gt;", '"': "&quot;" }[c]));
let DIAG_DB = null;
async function diagDB() {
  if (!DIAG_DB) {
    const [dtc, sym, veh] = await Promise.all(["db/dtc.json", "db/symptoms.json", "db/vehicles.json"].map(u => fetch(u).then(r => r.json())));
    DIAG_DB = { dtc, symptoms: sym.symptoms || [], vehicles: veh.vehicles || [] };
  }
  return DIAG_DB;
}
function curCar() { try { return JSON.parse(localStorage.getItem("v2car") || "null"); } catch (e) { return null; } }
const list = (a, tag = "ul") => a && a.length ? `<${tag}>${a.map(x => `<li>${esc(x)}</li>`).join("")}</${tag}>` : "";
/* 現場でスクロールを減らすため、2枚目からは閉じておく */
function block(title, causes, checks) {
  return `<details class="card res"><summary><h3>${esc(title)}</h3></summary>` +
    (causes && causes.length ? `<p class="lbl">考えられる原因</p>${list(causes)}` : "") +
    (checks && checks.length ? `<p class="lbl">確かめ方（この順で）</p>${list(checks, "ol")}` : "") + `</details>`;
}
$("bDiag").onclick = async () => {
  const text = $("diagText").value.trim(), out = $("diagOut");
  if (!text) { out.innerHTML = '<div class="card">故障コードか症状を書いてください。</div>'; return; }
  out.innerHTML = '<div class="card">照らし合わせています…</div>';
  let r;
  try { const car = curCar(); r = DiagLocal.diagnose(text, car && car.type, await diagDB()); }
  catch (e) { out.innerHTML = '<div class="card warn">辞書を読めませんでした。電波のよい所でもう一度押してください。</div>'; return; }
  let html = "";
  if (r.vehicle && r.vehicle.matched.length) html += block(`この車（${r.vehicle.name}）の持病に近いもの`, r.vehicle.matched, null);
  r.dtcs.forEach(d => { html += block(`${d.code}　${d.name}`, d.causes, d.checks); });
  r.symptoms.slice(0, 5).forEach(s => { html += block(`症状：${s.name}`, s.causes, s.checks); });
  if (r.vehicle && !r.vehicle.matched.length && r.vehicle.all.length) html += block(`参考：${r.vehicle.name}の持病`, r.vehicle.all, null);
  html = html.replace("<details class=\"card res\">", "<details class=\"card res\" open>");   // 1枚目は開く
  out.innerHTML = html || '<div class="card">当てはまるものがありません。別の言葉（例：異音、オイル漏れ）か故障コードで書いてください。</div>';
};
/* ③ 入庫・出庫：今のアプリと同じ区分（車検・点検・修理・板金）と進み方（入庫→作業中→完了→引渡待→出庫） */
let yardKind = "車検";
function loadYard() { try { return JSON.parse(localStorage.getItem("v2yard") || "[]"); } catch (e) { return []; } }
function saveYard(l) { try { localStorage.setItem("v2yard", JSON.stringify(l)); } catch (e) {} drawYard(); }
function drawYard() {
  const car = curCar(), now = Date.now(), { inside, out } = YardLocal.split(loadYard());
  $("yardCar").innerHTML = car ? `入庫する車：${esc([car.plate, car.type].filter(Boolean).join("　"))}` : '<button class="btn sub2" id="bGoScan">先に①で車検証を読む</button>';
  $("bIn").disabled = !car;
  $("kinds").innerHTML = YardLocal.KINDS.map(k => `<button data-k="${k}" class="${k === yardKind ? "on" : ""}">${k}</button>`).join("");
  $("yardCount").textContent = `いま入庫中：${inside.length}台`;
  $("yardList").innerHTML = inside.map(x => {
    const last = x.status === "引渡待", i = YardLocal.STEPS.indexOf(x.status);
    return `<div class="card"><div class="yrow"><b>${esc(x.plate || x.type)}</b><span class="chip s${esc(x.status)}">${esc(x.status)}</span></div>` +
      `<p class="sub">${esc(x.kind)}・<span${YardLocal.days(x.inAt, now) >= 7 ? ' class="warn"' : ""}>入庫から${YardLocal.days(x.inAt, now)}日</span>${x.plate && x.type ? "・" + esc(x.type) : ""}</p>` +
      `<div class="ybtns">${i > 0 ? `<button class="btn sub2" data-a="back" data-id="${x.id}">戻す</button>` : ""}` +
      `<button class="btn" data-a="${last ? "out" : "next"}" data-id="${x.id}">${last ? "出庫する" : "「" + YardLocal.STEPS[i + 1] + "」にする"}</button></div></div>`;
  }).join("");
  $("yardOutCard").hidden = !out.length;
  $("yardOut").innerHTML = out.map(x => `<li>${fmt(new Date(x.outAt))}　${esc(x.plate || x.type)}（${esc(x.kind)}）</li>`).join("");
}
$("yardCar").onclick = e => { if (e.target.id === "bGoScan") showPane("pScan"); };
$("kinds").onclick = e => { const b = e.target.closest("button[data-k]"); if (b) { yardKind = b.dataset.k; drawYard(); } };
$("bIn").onclick = () => {
  const car = curCar(), before = loadYard(), after = YardLocal.checkIn(before, car, yardKind, Date.now());
  if (after === before) { alert("この車はもう入庫中です。"); return; }
  saveYard(after);
};
$("yardList").onclick = e => {
  const b = e.target.closest("button[data-a]"); if (!b) return;
  const l = loadYard(), id = b.dataset.id, a = b.dataset.a;
  if (a === "out" && !confirm("出庫しますか？")) return;
  saveYard(a === "next" ? YardLocal.next(l, id) : a === "back" ? YardLocal.back(l, id) : YardLocal.checkOut(l, id, Date.now()));
};
function showPane(id) {
  document.querySelectorAll("body > section").forEach(s => { s.hidden = s.id !== id; });
  document.querySelectorAll("nav button[data-p]").forEach(b => b.classList.toggle("on", b.dataset.p === id));
  if (id !== "pScan") stop();   // ①を離れたらカメラを止める
  if (id === "pYard") drawYard();
  if (id === "pDiag") {
    const car = curCar();
    $("diagCar").textContent = car ? `診断する車：${[car.plate, car.type].filter(Boolean).join("　")}` : "車検証を読むと、その車の持病も一緒に探せます。";
  }
}
document.querySelector("nav").onclick = e => { const b = e.target.closest("button[data-p]"); if (b) showPane(b.dataset.p); };
