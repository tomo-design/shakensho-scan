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
    ["ナンバー", car.plate], ["型式", car.type], ["車台番号", car.vin], ["原動機", car.engine],
    ["初度登録", car.firstReg ? `${car.firstReg.year}年${car.firstReg.month}月` : ""],
    ["車検の期限", car.expiry ? fmt(new Date(car.expiry)) + (days < 0 ? "（切れています）" : days <= 90 ? `（あと${days}日）` : "") : ""],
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
    $("status").textContent = "右下のQRを、横に並んだ分まで全部うつしてください。";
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
$("bClear").onclick = () => { payloads.clear(); $("carCard").hidden = true; $("status").textContent = "右下のQRを、横に並んだ分まで全部うつしてください。"; };
$("hist").onclick = e => {
  const li = e.target.closest("li"); if (!li) return;
  const car = loadHist()[+li.dataset.i]; if (!car) return;
  show(car); try { localStorage.setItem("v2car", JSON.stringify(car)); } catch (e) {}
};
drawHist();
