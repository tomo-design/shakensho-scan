/* 車検証QRのカメラ読み取り。メカノAI（shakensho-scan/app.js）のライブスキャンをそのまま移した。
   ・カメラ: 4K（iOSは2560x1440）を要求、連続AF、タップでピント、ズーム、ライト、レンズ切替（選んだレンズを記憶）
   ・解読: ①端末の BarcodeDetector を毎フレーム（700msで打ち切り。4Kで間に合わなければ解像度を下げる）
           ②ZXing-C++(wasm) を、見る範囲（中央の横帯・中央0.8・左右半分・全面・中央0.55）とコントラスト強調を毎回変えて併走。
             読めなければ2倍に拡大して読み直す。wasmが使えない時は ZXing-js → jsQR（読めたQRを白く消して続けて読む）
   ・写真: ネイティブ → 全体・左右半分・3x2のタイルに分けて読む
   券面OCR（Tesseract）はこのページでは使わない（型式・初度登録はQRから取る）。 */
(function () {
  "use strict";
  var IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var cv = document.createElement("canvas"), ctx = cv.getContext("2d", { willReadFrequently: true });

  /* ===== 従来の解読（ZXing-js → jsQR）。wasmが読み込み中・失敗した時の保険。必要になった時に読み込む ===== */
  var zxReader = null, zxHints = null, legacyLoading = null;
  function loadScript(src) {
    return new Promise(function (res) {
      var sc = document.createElement("script"); sc.src = src;
      sc.onload = function () { res(true); }; sc.onerror = function () { res(false); };
      document.head.appendChild(sc);
    });
  }
  function ensureLegacy() {
    if (legacyLoading) return legacyLoading;
    legacyLoading = Promise.all([
      typeof jsQR !== "undefined" ? true : loadScript("lib/jsQR.js"),
      typeof ZXing !== "undefined" ? true : loadScript("lib/zxing.js")
    ]).then(function () {
      if (typeof ZXing !== "undefined") {
        try {
          zxHints = new Map(); zxHints.set(ZXing.DecodeHintType.TRY_HARDER, true);
          zxReader = new ZXing.QRCodeReader();
        } catch (e) { zxReader = null; }
      }
    });
    return legacyLoading;
  }
  /* 1枚読んで、その位置も返す。ZXingが返すのは3つのファインダパターン、jsQRは四隅 */
  function decodeCanvasBox(canvas) {
    if (zxReader) {
      try {
        var lum = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
        var bb = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(lum));
        var r = zxReader.decode(bb, zxHints);
        if (r && r.getText()) return { text: r.getText(), pts: (r.getResultPoints() || []).map(function (p) { return { x: p.getX(), y: p.getY() }; }) };
      } catch (e) {}
    }
    if (typeof jsQR !== "undefined") {
      try {
        var id = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
        var code = jsQR(id.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
        if (code && code.data) {
          var L = code.location;
          return { text: code.data, pts: L ? [L.topLeftCorner, L.topRightCorner, L.bottomRightCorner, L.bottomLeftCorner] : [] };
        }
      } catch (e) {}
    }
    return null;
  }
  /* 1つの画面から読めるだけQRを読む。ZXing-jsもjsQRも1回に1枚しか返さないので、読めたQRを白く塗って読み直す */
  var qrWork = document.createElement("canvas"), qrWorkCtx = qrWork.getContext("2d", { willReadFrequently: true });
  function decodeCanvasAll(canvas, max) {
    var w = canvas.width, h = canvas.height, work = qrWork, wc = qrWorkCtx;
    work.width = w; work.height = h;
    wc.drawImage(canvas, 0, 0);
    var out = [];
    for (var i = 0; i < (max || 3); i++) {
      var r = decodeCanvasBox(work);
      if (!r || !r.text) break;
      if (out.indexOf(r.text) < 0) out.push(r.text);
      if (!r.pts || r.pts.length < 3) break;
      var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      r.pts.forEach(function (p) { if (p.x < x0) x0 = p.x; if (p.y < y0) y0 = p.y; if (p.x > x1) x1 = p.x; if (p.y > y1) y1 = p.y; });
      var px = (x1 - x0) * 0.4 + 10, py = (y1 - y0) * 0.4 + 10;
      wc.fillStyle = "#fff"; wc.fillRect(x0 - px, y0 - py, (x1 - x0) + px * 2, (y1 - y0) + py * 2);
    }
    return out;
  }

  /* ===== 強力な解読: ZXing-C++(wasm) + 2倍拡大 ===== */
  var zxw = null, zxwLoading = null, zxwFailed = false;
  function ensureZxWasm() {
    if (zxw) return Promise.resolve(zxw);
    if (zxwFailed) return Promise.resolve(null);
    if (zxwLoading) return zxwLoading;
    zxwLoading = new Promise(function (res) {
      var done = function (v) { zxwLoading = null; if (!v) zxwFailed = true; res(v); };
      var boot = function () {
        ZXingWASM.prepareZXingModule({ overrides: { locateFile: function (f, prefix) { return /\.wasm$/.test(f) ? "lib/" + f : prefix + f; } }, fireImmediately: true })
          .then(function () { zxw = ZXingWASM; done(zxw); }, function () { done(null); });
      };
      if (typeof ZXingWASM !== "undefined") { boot(); return; }
      loadScript("lib/zxing-wasm-reader.js").then(function (ok) { if (ok) boot(); else done(null); });
    });
    return zxwLoading;
  }
  var ZXW_OPTS = { formats: ["QRCode"], tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: true };
  function zxwText(r) {
    var t = r.text || "";
    if (/�/.test(t) && r.bytes && r.bytes.length) {   // 文字コードの判定に失敗した時はShift_JISでも読む(登録番号の漢字)
      try { var t2 = new TextDecoder("shift_jis").decode(r.bytes); if (!/�/.test(t2)) t = t2; } catch (e) {}
    }
    return t;
  }
  function zxwRead(imageData, max) {
    return zxw.readBarcodes(imageData, Object.assign({}, ZXW_OPTS, { maxNumberOfSymbols: max || 3 })).then(function (rs) {
      var out = [];
      rs.forEach(function (r) {
        if (r && r.isValid) {
          var t = zxwText(r);
          if (t && out.indexOf(t) < 0) out.push(t);
          if (t && r.sequenceSize > 1 && r.sequenceIndex >= 0 && typeof qrSeq !== "undefined") qrSeq.set(t, { id: String(r.sequenceId || ""), idx: r.sequenceIndex, size: r.sequenceSize });
        }
      });
      return out;
    });
  }
  var qrUp = document.createElement("canvas"), qrUpCtx = qrUp.getContext("2d", { willReadFrequently: true });
  function upscale2(canvas) {
    qrUp.width = canvas.width * 2; qrUp.height = canvas.height * 2;
    qrUpCtx.imageSmoothingEnabled = true; qrUpCtx.imageSmoothingQuality = "high";
    qrUpCtx.drawImage(canvas, 0, 0, qrUp.width, qrUp.height);
    return qrUp;
  }
  /* 1つのcanvasから読めるだけQRを読む。wasm→(読めなければ2倍拡大)→従来の解読の順 */
  async function decodeStrongAll(canvas, max, allowUp) {
    if (zxw) {
      try {
        var w = canvas.width, h = canvas.height;
        var out = await zxwRead(canvas.getContext("2d").getImageData(0, 0, w, h), max);
        if (!out.length && allowUp !== false && w * h <= 1600 * 1600) {
          var u = upscale2(canvas);
          out = await zxwRead(qrUpCtx.getImageData(0, 0, u.width, u.height), max);
        }
        if (out.length) return out;
      } catch (e) {}
    } else ensureZxWasm();
    return decodeCanvasAll(canvas, max);
  }
  /* かすれ・低コントラストのQR向け: グレースケール+コントラスト強調(自動レベル補正) */
  function boostContrast(canvas) {
    var c = canvas.getContext("2d"), w = canvas.width, h = canvas.height;
    var id = c.getImageData(0, 0, w, h), d = id.data, lo = 255, hi = 0, i, y;
    for (i = 0; i < d.length; i += 4) { y = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = d[i + 1] = d[i + 2] = y; if (y < lo) lo = y; if (y > hi) hi = y; }
    var gain = 255 / Math.max(1, hi - lo);
    for (i = 0; i < d.length; i += 4) { var v = Math.max(0, Math.min(255, (d[i] - lo) * gain)); d[i] = d[i + 1] = d[i + 2] = v; }
    c.putImageData(id, 0, 0);
  }

  /* ネイティブQR検出器 (Android Chrome等。かざした瞬間に読める) */
  var nativeDetector = null;
  if ("BarcodeDetector" in window) {
    try { nativeDetector = new BarcodeDetector({ formats: ["qr_code"] }); } catch (e) { nativeDetector = null; }
  }

  /* ===== ライブ連続スキャン ===== */
  var U = null;   // 画面側の部品とコールバック { video, onQr, setMsg, torchBtn, zoomWrap, zoomSlider, camSwitchBtn, flashEl }
  var liveStream = null, scanning = false, scanRaf = null, tickBusy = false, tickN = 0, nativeBusy = false;
  var lastScanProc = 0, lastNewDataAt = 0, seen = new Set();
  var camList = [], camIdx = 0, camLowRes = false, nativeSlow = 0;
  var CAM_KEY = "ms_camLabel";
  function show(el, on) { if (el) el.hidden = !on; }
  function msg(t) { if (U && U.setMsg) U.setMsg(t); }

  /* カメラを開く(deviceId指定可)。AF/ズーム/ライト/レンズ一覧を設定 */
  async function openCamera(deviceId) {
    if (liveStream) { liveStream.getTracks().forEach(function (t) { t.stop(); }); liveStream = null; }
    // 指定が無ければ、前回選んだ「接写に強いレンズ」を優先(ラベルで照合)
    if (!deviceId) {
      try {
        var savedLabel = localStorage.getItem(CAM_KEY);
        if (savedLabel) {
          var devs0 = await navigator.mediaDevices.enumerateDevices();
          var m = devs0.find(function (d) { return d.kind === "videoinput" && d.label === savedLabel; });
          if (m) deviceId = m.deviceId;
        }
      } catch (e) {}
    }
    var base = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } };
    try {
      // 車検証のQRは小さい(約1.2cm)ので、フレームの解像度がそのまま読みやすさになる。4Kを要求し、出せない端末は自動で下がる
      var hi = !IS_IOS && !camLowRes;
      liveStream = await navigator.mediaDevices.getUserMedia({ video: Object.assign({}, base, { width: { ideal: hi ? 3840 : 2560 }, height: { ideal: hi ? 2160 : 1440 } }), audio: false });
    } catch (e) {
      try { liveStream = await navigator.mediaDevices.getUserMedia({ video: base, audio: false }); }
      catch (e2) { return false; }
    }
    if (!U) { liveStream.getTracks().forEach(function (t) { t.stop(); }); liveStream = null; return false; }
    var video = U.video;
    video.srcObject = liveStream; try { await video.play(); } catch (e) {}
    var track = liveStream.getVideoTracks()[0];
    var caps = track.getCapabilities ? track.getCapabilities() : {};
    // 連続AF
    try { if (caps.focusMode && caps.focusMode.indexOf("continuous") >= 0) await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch (e) {}
    // ズームスライダー(対応端末のみ)
    var zs = U.zoomSlider;
    if (zs && caps.zoom && caps.zoom.max > (caps.zoom.min || 1)) {
      zs.min = caps.zoom.min || 1; zs.max = caps.zoom.max; zs.step = caps.zoom.step || 0.1;
      zs.value = (track.getSettings && track.getSettings().zoom) || caps.zoom.min || 1;
      show(U.zoomWrap, true);
    } else show(U.zoomWrap, false);
    // ライト
    show(U.torchBtn, !!caps.torch);
    // 背面レンズ一覧(初回のみ。Samsung等は超広角が近接に強い)
    if (!camList.length) {
      try {
        var devs = await navigator.mediaDevices.enumerateDevices();
        var cams = devs.filter(function (d) { return d.kind === "videoinput"; });
        var backs = cams.filter(function (d) { return !/front|face|user|内|前面|selfie/i.test(d.label || ""); });
        camList = backs.length ? backs : cams;
        var cur = track.getSettings ? track.getSettings().deviceId : null;
        var i = camList.findIndex(function (d) { return d.deviceId === cur; }); if (i >= 0) camIdx = i;
      } catch (e) {}
    }
    show(U.camSwitchBtn, camList.length > 1);
    return true;
  }

  async function switchCamera() {
    if (!U || camList.length < 2) return;
    camIdx = (camIdx + 1) % camList.length;
    msg("カメラを切り替えました（" + (camIdx + 1) + "/" + camList.length + "）…ピントを確認");
    var ok = await openCamera(camList[camIdx].deviceId);
    if (ok) {
      try { var lbl = camList[camIdx].label || (liveStream.getVideoTracks()[0] || {}).label; if (lbl) localStorage.setItem(CAM_KEY, lbl); } catch (e) {}
    } else msg("このカメラは使えませんでした。もう一度切替を");
  }
  async function setZoom() {
    if (!liveStream || !U || !U.zoomSlider) return;
    try { await liveStream.getVideoTracks()[0].applyConstraints({ advanced: [{ zoom: parseFloat(U.zoomSlider.value) }] }); } catch (e) {}
  }
  /* タップでピント合わせ(対応端末) */
  async function tapFocus() {
    if (!liveStream) return;
    try {
      var track = liveStream.getVideoTracks()[0];
      var caps = track.getCapabilities ? track.getCapabilities() : {};
      if (caps.focusMode && caps.focusMode.indexOf("single-shot") >= 0) {
        await track.applyConstraints({ advanced: [{ focusMode: "single-shot" }] });
        msg("ピント調整中…");
        setTimeout(function () {
          if (scanning && caps.focusMode.indexOf("continuous") >= 0)
            track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(function () {});
        }, 1500);
      }
    } catch (e) {}
  }
  async function toggleTorch() {
    if (!liveStream) return;
    var track = liveStream.getVideoTracks()[0], on = !track.__torch;
    try { await track.applyConstraints({ advanced: [{ torch: on }] }); track.__torch = on; if (U && U.torchBtn) U.torchBtn.style.opacity = on ? "1" : ".55"; } catch (e) {}
  }

  function flash() {
    var el = U && U.flashEl; if (!el) return;
    el.classList.remove("hit"); void el.offsetWidth; el.classList.add("hit");
  }
  function onLiveQr(data) {
    if (!data || seen.has(data)) return;   // 同じQRの再読は無視
    seen.add(data);
    lastNewDataAt = Date.now();
    if (navigator.vibrate) navigator.vibrate(50);
    flash();
    if (U && U.onQr) U.onQr(data);
  }

  /* 解析のたびに見る範囲を変える。band=中央の横帯(幅いっぱい・高さ4割)、half=左右半分、f=中央から切り出す割合、b=コントラスト強調 */
  var QR_VIEWS = [{ band: 1 }, { f: 0.8, b: 0 }, { half: "L" }, { half: "R" }, { band: 1, b: 1 }, { f: 1, b: 0 }, { f: 0.55, b: 0 }, { f: 0.8, b: 1 }];
  function scanTick() {
    if (!scanning || !U) return;
    var video = U.video;
    var ready = video.readyState >= 2 && video.videoWidth;
    // ① ネイティブ検出は毎フレーム。detect()が返らない端末向けに700msで打ち切る
    if (ready && nativeDetector && !nativeBusy) {
      nativeBusy = true;
      Promise.race([
        nativeDetector.detect(video),
        new Promise(function (_, rej) { setTimeout(function () { rej(0); }, 700); })
      ])
        .then(function (codes) { nativeSlow = 0; if (scanning && codes && codes.length) codes.forEach(function (c) { onLiveQr(c.rawValue); }); })
        .catch(function (e) {   // 4Kで続けて間に合わない時は解像度を下げる
          if (e === 0 && ++nativeSlow >= 4 && !camLowRes && !IS_IOS && video.videoWidth > 2600 && scanning) {
            camLowRes = true; nativeSlow = 0;
            openCamera(camList[camIdx] ? camList[camIdx].deviceId : null).catch(function () {});
          }
        })
        .then(function () { nativeBusy = false; });
    }
    // ② ZXing(wasm)。ネイティブが使える端末では少し間を空けて併走
    var zxWait = nativeDetector ? 350 : 250, zxThrottle = nativeDetector ? 350 : 200;
    if (ready && !tickBusy && Date.now() - lastScanProc >= zxThrottle && Date.now() - lastNewDataAt > zxWait) {
      lastScanProc = Date.now(); tickBusy = true; tickN++;
      var vw = video.videoWidth, vh = video.videoHeight, pending = false;
      try {
        var V = QR_VIEWS[tickN % QR_VIEWS.length];
        var sx = 0, sy = 0, sw = vw, sh = vh;
        if (V.band) { sh = Math.floor(vh * 0.4); sy = (vh - sh) >> 1; }
        else if (V.half) { sw = vw >> 1; sx = V.half === "R" ? vw - sw : 0; }
        else if (V.f < 1) { var sq = Math.floor(Math.min(vw, vh) * V.f); sx = (vw - sq) >> 1; sy = (vh - sq) >> 1; sw = sh = sq; }
        var cap = IS_IOS ? 1600 : (V.band && !V.b ? 3840 : 2560), sc = Math.min(1, cap / Math.max(sw, sh));
        var w = Math.max(1, Math.round(sw * sc)), h = Math.max(1, Math.round(sh * sc));
        cv.width = w; cv.height = h;
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
        if (V.b) boostContrast(cv);
        pending = true;
        decodeStrongAll(cv, 6, true).then(function (list) { if (scanning) list.forEach(onLiveQr); }).catch(function () {}).then(function () { tickBusy = false; });
      } catch (e) {}
      if (!pending) tickBusy = false;
    }
    scanRaf = requestAnimationFrame(scanTick);
  }

  function bind(ui) {
    if (ui.video) ui.video.addEventListener("click", tapFocus);
    if (ui.zoomSlider) ui.zoomSlider.addEventListener("input", setZoom);
    if (ui.torchBtn) ui.torchBtn.addEventListener("click", toggleTorch);
    if (ui.camSwitchBtn) ui.camSwitchBtn.addEventListener("click", switchCamera);
  }
  function reset() { seen = new Set(); tickBusy = false; nativeBusy = false; tickN = 0; lastScanProc = 0; lastNewDataAt = Date.now(); }

  async function start(ui) {
    stop();
    U = ui; bind(ui); reset();
    ensureZxWasm(); ensureLegacy();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
    var ok = await openCamera(null);
    if (!ok || U !== ui) return false;
    scanning = true;
    scanTick();
    return true;
  }
  /* 再スキャン: カメラを開き直してピント(AF)と検出の状態を初期化 */
  async function rescan() {
    if (!U) return;
    reset();
    msg("カメラを再初期化中…ピントを合わせています");
    await openCamera(null);
    if (!scanning) { scanning = true; scanTick(); }
  }
  function stop() {
    scanning = false;
    if (scanRaf) cancelAnimationFrame(scanRaf); scanRaf = null;
    if (liveStream) { liveStream.getTracks().forEach(function (t) { t.stop(); }); liveStream = null; }
    try { cv.width = cv.height = 1; } catch (e) {}
    U = null;
  }

  /* ===== 写真(1枚)からQRを読めるだけ読む ===== */
  function loadImageEl(file) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(file), im = new Image();
      im.onload = function () { URL.revokeObjectURL(url); res(im); };
      im.onerror = function () { URL.revokeObjectURL(url); rej(new Error("画像を読み込めませんでした")); };
      im.src = url;
    });
  }
  async function decodePhoto(file) {
    var out = new Set();
    // ① ネイティブ検出: 1枚で複数QRを一度に取得。2枚以上読めたらそれで終わり
    if (nativeDetector) {
      try {
        var bmp = await createImageBitmap(file);
        var codes = await nativeDetector.detect(bmp);
        if (bmp.close) bmp.close();
        codes.forEach(function (c) { if (c.rawValue) out.add(c.rawValue); });
        if (out.size >= 2) return Array.from(out);
      } catch (e) {}
    }
    await ensureZxWasm(); await ensureLegacy();
    // ② 全体 + 左右半分 + 3x2の重なりタイルに分けて、領域ごとに読む
    var img = await loadImageEl(file);
    var W = img.width, H = img.height;
    var regions = [[0, 0, W, H], [0, 0, W / 2, H], [W / 2, 0, W / 2, H]];
    var cols = 3, rows = 2, ov = 0.5, tw = W / cols, th = H / rows;
    for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) {
      var sx0 = Math.max(0, c * tw - tw * ov * 0.5), sy0 = Math.max(0, r * th - th * ov * 0.5);
      regions.push([sx0, sy0, Math.min(W - sx0, tw * (1 + ov)), Math.min(H - sy0, th * (1 + ov))]);
    }
    var cap = zxw ? 2400 : 1400;
    var pcv = document.createElement("canvas"), pctx = pcv.getContext("2d", { willReadFrequently: true });   // ライブの解析と取り合わないよう写真は別のcanvas
    for (var k = 0; k < regions.length; k++) {
      var g = regions[k], sc = Math.min(1, cap / Math.max(g[2], g[3]));
      var w = Math.max(1, Math.round(g[2] * sc)), h = Math.max(1, Math.round(g[3] * sc));
      pcv.width = w; pcv.height = h;
      pctx.drawImage(img, g[0], g[1], g[2], g[3], 0, 0, w, h);
      (await decodeStrongAll(pcv, 6, true)).forEach(function (t) { out.add(t); });
    }
    return Array.from(out);
  }

  window.MScan = { start: start, stop: stop, rescan: rescan, decodePhoto: decodePhoto, hasNative: !!nativeDetector };
})();
