"use strict";
/*! メカノAI (MECHANO-AI) © 2026 Cablueie. All Rights Reserved. 無断複製・改変・再配布・リバースエンジニアリングを禁じます。 */
/* =========================================================
   車検証スキャン 整備サポート v1.0
   - QR読取(jsQR) + 国交省二次元コード仕様パーサ
   - 車両ノウハウDB(db/vehicles.json + localStorageカスタム)
   - スキャン履歴 / DB編集 / OCRフォールバック
   ========================================================= */

const APP_VER = "1.0.0";
/* ビルド番号(566等)を、それっぽい semver 表記(v5.6.6)に整形。二重管理を避けつつ体裁を整える。 */
function fmtVer(n) {
  n = Number(n) || 0;
  return "v" + Math.floor(n / 100) + "." + (Math.floor(n / 10) % 10) + "." + (n % 10);
}
/* 表示バージョン: Service Worker のキャッシュ名(shaken-scan-vNNN)から取得し semver 風に整形。無ければ APP_VER。 */
async function appVerDisplay() {
  try {
    const keys = await caches.keys();
    const nums = keys.map(k => (String(k).match(/shaken-scan-v(\d+)/) || [])[1]).filter(Boolean).map(Number);
    if (nums.length) return fmtVer(Math.max(...nums));
  } catch (e) {}
  return "v" + APP_VER;
}
const LS = { hist: "ss_history", custom: "ss_customdb", gemini: "ss_geminikey", aimode: "ss_aimode" };
/* AIが使えるか: 自分のGeminiキーがある or 契約中の店舗(サーバー経由=鍵不要)。*/
function aiOK() { if (typeof isDemo === "function" && isDemo()) return true; return !!localStorage.getItem(LS.gemini) || !!(window.Cloud && window.Cloud.aiReady && window.Cloud.aiReady()); }

const $ = id => document.getElementById(id);
/* クリップボードにコピー。navigator.clipboard は安全(HTTPS)コンテキストでしか動かないため、
   HTTP/非対応環境では execCommand('copy') にフォールバックする。成功で true。 */
async function copyText(txt) {
  txt = String(txt == null ? "" : txt);
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(txt); return true; }
  } catch (e) {}
  try {
    const ta = document.createElement("textarea");
    ta.value = txt;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed"; ta.style.top = "-1000px"; ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus(); ta.select(); ta.setSelectionRange(0, txt.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch (e) { return false; }
}
const toggle = (id, show) => { const el = $(id); if (el) el.classList.toggle("hidden", !show); };
/* ブラウザ標準alert(ドメイン名が出て不格好)の代わりの、アプリ内モーダル通知 */
function uiAlert(msg, title) {
  return new Promise(res => {
    const ov = document.createElement("div"); ov.className = "uiModalOv";
    const m = document.createElement("div"); m.className = "uiModal";
    if (title) { const h = document.createElement("div"); h.className = "uiModalTitle"; h.textContent = String(title); m.appendChild(h); }
    const body = document.createElement("div"); body.className = "uiModalBody"; body.textContent = String(msg == null ? "" : msg); m.appendChild(body);
    const ok = document.createElement("button"); ok.type = "button"; ok.className = "uiModalOk"; ok.textContent = "OK"; m.appendChild(ok);
    ov.appendChild(m); document.body.appendChild(ov);
    const close = () => { ov.remove(); res(); };
    ok.addEventListener("click", close);
    ov.addEventListener("click", e => { if (e.target === ov) close(); });
  });
}
try { window.uiAlert = uiAlert; } catch (e) {}
/* アプリ内の確認ダイアログ(ネイティブconfirmに依存しない)。
   ブラウザで「追加のダイアログを表示しない」を選ぶとconfirm()が常にfalseになり操作不能になるため、自前UIで実装。 */
function uiConfirm(msg, opt) {
  opt = opt || {};
  return new Promise(res => {
    const ov = document.createElement("div"); ov.className = "uiModalOv";
    const m = document.createElement("div"); m.className = "uiModal";
    if (opt.title) { const h = document.createElement("div"); h.className = "uiModalTitle"; h.textContent = String(opt.title); m.appendChild(h); }
    const body = document.createElement("div"); body.className = "uiModalBody"; body.textContent = String(msg == null ? "" : msg); m.appendChild(body);
    const btns = document.createElement("div"); btns.className = "uiModalBtns";
    const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "uiModalCancel"; cancel.textContent = opt.cancelText || "キャンセル";
    const ok = document.createElement("button"); ok.type = "button"; ok.className = "uiModalOk" + (opt.danger ? " danger" : ""); ok.textContent = opt.okText || "OK";
    btns.appendChild(cancel); btns.appendChild(ok); m.appendChild(btns);
    ov.appendChild(m); document.body.appendChild(ov);
    const done = v => { ov.remove(); res(v); };
    ok.addEventListener("click", () => done(true));
    cancel.addEventListener("click", () => done(false));
    ov.addEventListener("click", e => { if (e.target === ov) done(false); });
  });
}
try { window.uiConfirm = uiConfirm; } catch (e) {}
/* 部品注文リストの各部品→通販(モノタロウ/Amazon)の商品検索へ。アフィリエイトID/リンクを入れると自動でタグ付き。
   ※IDは秘密情報ではないためクライアント同梱で問題なし。空でも通常の商品検索として機能する。 */
const AFFIL = {
  amazonTag: "mechanoai-22",   // AmazonアソシエイトのトラッキングID。空ならタグ無し検索
  // もしもアフィリエイト経由(af.moshimo.com)で成果計測。各ネットのIDは かんたんリンクのHTMLから取得。
  // 未提携のネットは null にすると素の検索URL(計測なし)にフォールバック。Amazonは審査通過後に追加。
  moshimo: {
    rakuten: { a_id: 5743960, p_id: 54, pc_id: 54, pl_id: 27059 },
    yahoo:   { a_id: 5743973, p_id: 1225, pc_id: 1925, pl_id: 27061 },
  },
};
/* もしもの成果計測リンクで包む。net="rakuten"|"yahoo"。未設定なら素のURLを返す。 */
function moshimoWrap(net, targetUrl) {
  const m = AFFIL.moshimo && AFFIL.moshimo[net];
  if (!m) return targetUrl;
  return "https://af.moshimo.com/af/c/click?a_id=" + m.a_id + "&p_id=" + m.p_id +
    "&pc_id=" + m.pc_id + "&pl_id=" + m.pl_id + "&url=" + encodeURIComponent(targetUrl);
}
/* 楽天市場の検索(部品名で検索)。もしも経由で計測。 */
function rakutenSearchUrl(q) {
  return moshimoWrap("rakuten", "https://search.rakuten.co.jp/search/mall/" + encodeURIComponent(q) + "/");
}
/* 部品名タップ時に出す通販選択ポップアップ(楽天/Yahoo!/Amazon)。name=表示名, query=検索語 */
function openShopPopup(name, query) {
  const ov = document.createElement("div"); ov.className = "uiModalOv shopPopOv";
  const m = document.createElement("div"); m.className = "uiModal shopPop";
  const h = document.createElement("div"); h.className = "shopPopT"; h.textContent = name;
  const sub = document.createElement("div"); sub.className = "shopPopSub"; sub.textContent = "どのお店で探しますか？";
  m.append(h, sub);
  const wrap = document.createElement("div"); wrap.className = "shopPopBtns";
  const close = () => ov.remove();
  const mk = (cls, txt, href) => {
    const a = document.createElement("a"); a.className = "shopPopBtn " + cls;
    a.target = "_blank"; a.rel = "noopener sponsored"; a.href = href; a.textContent = txt;
    a.addEventListener("click", () => setTimeout(close, 150));
    return a;
  };
  wrap.append(
    mk("pShopR", "楽天市場で探す", rakutenSearchUrl(query)),
    mk("pShopY", "Yahoo!ショッピングで探す", yahooSearchUrl(query)),
    mk("pShopA", "Amazonで探す", amazonSearchUrl(query))
  );
  m.appendChild(wrap);
  const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "shopPopCancel"; cancel.textContent = "閉じる";
  cancel.addEventListener("click", close);
  m.appendChild(cancel);
  ov.appendChild(m); document.body.appendChild(ov);
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
}
/* 部品の検索クエリ: 品番が判明していれば「品番 + 名称」、無ければ名称のみ */
function partQuery(i) {
  const pn = i && i.partno ? String(i.partno).trim() : "";
  const hasPn = pn && pn.indexOf("要確認") < 0;
  return ((hasPn ? pn + " " : "") + (i && i.name ? i.name : "")).trim();
}
function amazonSearchUrl(q) {
  return "https://www.amazon.co.jp/s?k=" + encodeURIComponent(q) + (AFFIL.amazonTag ? "&tag=" + encodeURIComponent(AFFIL.amazonTag) : "");
}
function yahooSearchUrl(q) {
  return moshimoWrap("yahoo", "https://shopping.yahoo.co.jp/search?p=" + encodeURIComponent(q));
}
/* 部品検索用の車両プレフィックス: 車種名 + 型式の車種記号(例「ダイハツ タント L375S」)。
   車台番号(VIN)そのものは商品に一致しないため使わず、型式記号までで特定精度を上げる。 */
function vehPartPrefix() {
  const code = kataSuffix((current && current.type) || "").trim();   // 例 DBA-L375S → L375S
  let model = (currentVehicleFacts().model || "").trim();
  // DBの車種名に登録番号/車台番号/使用者名が混入している場合があるため、
  // 個人情報や検索を汚す文字列は除外し、車種名らしくない時は使わない(型式コードのみで検索)。
  if (isEmailLike(model)) model = "";
  if (/\d{3,}/.test(model)) model = "";                         // 登録番号・車台番号などの数字列
  if (/[A-Za-z0-9]{5,}-\d/.test(model)) model = "";            // 車台番号っぽい英数-数字
  if (/[0-9]{1,3}\s*[ぁ-んァ-ヶ]\s*[0-9]/.test(model)) model = ""; // ナンバー(例 480 あ 12)
  const looksCar = /(トヨタ|レクサス|日産|ホンダ|マツダ|スズキ|ダイハツ|スバル|三菱|ふそう|いすゞ|イスズ|日野|ヒノ|UD|ニッサン|[ァ-ヶ]{2,})/.test(model);
  if (!looksCar) model = "";
  return [model, code].filter(Boolean).join(" ").trim();
}
/* 工具(ソケット/ヘックス/トルクス)を検索しやすい語に整形 */
function toolQuery(sz) {
  const s = String(sz || "");
  let m;
  if (/^\d{1,2}(\.\d)?mm$/i.test(s)) return s + " ソケット";        // 例 14mm → 14mm ソケット
  if ((m = s.match(/^HEX(\d+)/i))) return m[1] + "mm 六角 ヘックスソケット";
  if ((m = s.match(/^T(\d+)/i))) return "T" + m[1] + " トルクスソケット";
  return s;   // 名前付き工具(プライヤー等)はそのまま検索
}
/* 表示モード: personal=個人版(クラウド同期/契約を隠す・BYOK) / corp=法人版(従来通り) */
function getAppMode() {
  // デモ(体験ガイド)はPocket(個人版)として見せる。入庫区分・入庫状況・カレンダー等の法人機能は出さない。
  if (typeof isDemo === "function" && isDemo()) return "personal";
  return localStorage.getItem("ss_appmode") === "personal" ? "personal" : "corp";
}
function applyAppMode() {
  const personal = getAppMode() === "personal";
  document.body.classList.toggle("personalMode", personal);
  // 個人版(ストア版)は「アプリを最新に更新」不要(ストア経由更新)。法人Web/PWA版のみ表示。
  const upBtn = $("btnAppUpdate");
  if (upBtn) { const w = upBtn.closest("div") || upBtn; w.style.display = personal ? "none" : ""; }
  // 個人版はAPIキーが前提。キー設定を自動で開いて見つけやすく
  if (personal) { const f = $("secAiKeyFold"); if (f) f.open = true; }
  // カルテの注記: 個人版は社内共有しない(端末内に保存)
  const kNote = $("karteNote");
  if (kNote) kNote.textContent = (personal ? "※ 車両ごとに記録（この端末に保存）。" : "※ 車両ごとに記録・社内共有。")
    + "「写真から自動入力」は作業伝票やメモの写真をメカ君(AI)が読み取り各項目に下書きします（内容は保存前に確認・修正できます）。";
  // 履歴の絞り込みが「入庫中」のまま個人版に切り替わったら「すべて」に戻す
  if (personal) {
    const yard = document.querySelector('.hxChip[data-f="yard"]');
    if (yard && yard.classList.contains("on")) { const all = document.querySelector('.hxChip[data-f="all"]'); if (all) all.click(); }
  }
  // 「会社」は法人版の呼び名。個人版は中身(車種データ・知見)に合わせる
  const grpData = $("setGrpData");
  if (grpData) grpData.textContent = personal ? "車両データ・知見" : "会社";
  // 事務用モード(入庫管理専用端末)は法人版だけ。個人版に切り替わったら必ず解除する
  if (personal && typeof officeMode === "function" && officeMode()) {
    try { localStorage.setItem("ss_office", "0"); } catch (e) {}
    try { document.body.classList.remove("officeMode"); toggle("officeBar", false); } catch (e) {}
  }
  try { syncSettingAccess(); } catch (e) {}   // 権限・版で見せない設定を先に隠す
  try { syncSettingGroups(); } catch (e) {}   // 中身が全部消えた見出しを畳む
  // よくある質問(FAQ)を版に合わせて表示(法人=corp/個人=personal)
  const faq = $("faqLink"); if (faq) faq.href = "faq.html?v=" + (personal ? "personal" : "corp");
  // ヘッダーのエディション表記(個人版=Pocket / 法人版=Works)
  const eb = $("editionBadge");
  if (eb) {
    eb.textContent = personal ? "Pocket" : "Works";
    eb.classList.toggle("ed-pocket", personal);
    eb.classList.toggle("ed-works", !personal);
  }
  updatePocketAccountBox();
}
/* Pocket(個人モード)でログイン中のときだけ、設定タブにアカウント欄(ログイン中の表示＋パスワード変更＋ログアウト)を出す。
   ★ストア版(storeApp)でも出す。storeApp で隠しているのは決済・契約まわりのUIであって、
     ログアウトまで隠すと「別のアカウントに入り直せない」「端末を人に渡せない」ため。 */
function updatePocketAccountBox() {
  const row = $("pocketLogoutRow");
  const pwRow = $("pocketPwRow");
  if (!row && !pwRow) return;
  const personal = getAppMode() === "personal";
  const loggedIn = !!(window.Cloud && typeof window.Cloud.isLoggedIn === "function" && window.Cloud.isLoggedIn());
  const demo = (typeof isDemo === "function" && isDemo());
  const show = personal && loggedIn && !demo;   // デモ中は出さない(ログインしていないため)
  if (row) {
    row.classList.toggle("hidden", !show);
    if (show) {
      const nm = (window.Cloud && typeof window.Cloud.myName === "function" && window.Cloud.myName()) || "";
      const nmEl = $("pocketAcctName"); if (nmEl) nmEl.textContent = nm || "ログイン中";
      const av = $("pocketAcctAv"); if (av) av.textContent = (nm || "?").slice(0, 1).toUpperCase();
    }
  }
  if (pwRow) pwRow.classList.toggle("hidden", !show);
  updatePocketTrialBanner();
}
// テナント(契約情報)がログイン後に非同期で読み込まれた/変化した時、cloud.jsから呼んで
// Pocketの無料お試し残日数バナーを再描画させる(読込前に1回走って消えるのを防ぐ)。
window.refreshPocketUI = function () { try { updatePocketAccountBox(); } catch (e) {} };
/* Web版Pocket(個人モード・ストア版でない)でトライアル中なら、無料お試しの残日数を表示する。
   ・ストア版はpaywall.jsが担当。ここはWeb版Pocketのみ(テナントのpaidUntilから算出)。 */
let _pocketTrialShown = false, _pocketPaywallShown = false, _pocketJoinWanted = false;
function updatePocketTrialBanner() {
  const personal = getAppMode() === "personal";
  const isStore = document.body.classList.contains("storeApp");
  const loggedIn = !!(window.Cloud && window.Cloud.isLoggedIn && window.Cloud.isLoggedIn());
  const trialRow = document.getElementById("pocketTrialRow");
  if (!(personal && !isStore && loggedIn)) { if (trialRow) trialRow.classList.add("hidden"); return; }
  let info = null; try { info = window.Cloud.trialInfo && window.Cloud.trialInfo(); } catch (e) {}
  if (!info || !info.paidUntil) { if (trialRow) trialRow.classList.add("hidden"); return; }
  const daysLeft = Math.ceil((info.paidUntil - Date.now()) / 86400000);
  // 契約中(active)は何も出さない。トライアル中は残日数、期限切れは登録ペイウォール。
  if (info.plan === "active" && daysLeft > 0) { if (trialRow) trialRow.classList.add("hidden"); return; }
  // 満了案内メールの「ご登録」リンク(?pocket=join)で来たときは、料金プランの画面を直接開く。
  // ログイン前は何も起きないので、ログインが済んでここが呼ばれた時点で開く。
  if (_pocketJoinWanted) {
    _pocketJoinWanted = false;
    _pocketPaywallShown = true;
    try { openPocketPaywall(daysLeft <= 0); } catch (e) {}
  }
  if (daysLeft <= 0) {
    if (trialRow) trialRow.classList.add("hidden");
    if (!_pocketPaywallShown) { _pocketPaywallShown = true; try { openPocketPaywall(true); } catch (e) {} }
    return;
  }
  if (info.plan !== "trial") { if (trialRow) trialRow.classList.add("hidden"); return; }
  // ① 設定タブ最下部の常設ボタン(常に最新の残日数に更新)
  if (trialRow) {
    trialRow.classList.remove("hidden");
    const btn = document.getElementById("pocketTrialBtn");
    if (btn) { btn.innerHTML = "🎁 無料お試し 残り" + daysLeft + "日<br>（タップで登録）"; btn.onclick = () => { try { openPocketPaywall(false); } catch (e) {} }; }
  }
  // ② 起動時のフローティングバナーは1回だけ。5秒表示 → フェードアウト → 削除(以後は設定タブに残る)。
  if (_pocketTrialShown || document.getElementById("pwBanner")) return;
  _pocketTrialShown = true;
  const b = document.createElement("div");
  b.id = "pwBanner";
  b.style.pointerEvents = "auto"; b.style.cursor = "pointer";
  b.style.textAlign = "center"; b.style.lineHeight = "1.35"; b.style.transition = "opacity .6s";
  b.innerHTML = "🎁 無料お試し 残り" + daysLeft + "日<br><span style=\"font-size:11px\">（タップで登録）</span>";
  b.title = "タップで月額プランに登録";
  b.addEventListener("click", () => { try { openPocketPaywall(false); } catch (e) {} });
  document.body.appendChild(b);
  setTimeout(() => { if (!b.parentNode) return; b.style.opacity = "0"; setTimeout(() => { if (b.parentNode) b.remove(); }, 650); }, 5000);
}
/* Web版Pocketの課金導線: 月額¥500 / 年額¥5,500 を選んで Stripe Checkout へ。
   ・blocking=true(無料期間終了)のときは閉じにくい案内文にする。 */
function openPocketPaywall(blocking) {
  let ov = document.getElementById("pocketPayOv");
  if (ov) ov.remove();
  ov = document.createElement("div"); ov.id = "pocketPayOv"; ov.className = "ikModal"; ov.style.zIndex = "700";
  ov.innerHTML =
    '<div class="ikCard" style="max-width:340px">' +
      '<div class="ikTitle">' + (blocking ? "無料期間が終了しました" : "Pocket 月額プランに登録") + '</div>' +
      '<div class="ikVeh" style="text-align:left;line-height:1.7">' + (blocking ? "これからも全機能を使うには、月額プランのご登録が必要です。" : "今すぐ登録できます。<b>初回のご請求は無料期間が終わってから</b>なので、残りの無料期間はそのまま使えます。") + '<br><span style="font-size:12px;color:var(--dim)">お支払いはStripeの安全な決済ページで行います。いつでも解約できます。</span></div>' +
      '<div style="display:flex;flex-direction:column;gap:10px;margin-top:4px">' +
        '<button type="button" class="agBtn agPocketLoginBtn" data-plan="month" style="margin:0">月額 ¥500 <span style="font-weight:600;font-size:12px">／月</span></button>' +
        '<button type="button" class="agBtn" data-plan="year" style="margin:0">年額 ¥5,000 <span style="font-weight:600;font-size:12px;color:var(--dim)">／年（月あたり¥417）</span></button>' +
      '</div>' +
      '<div id="pocketPayMsg" style="font-size:12.5px;color:#8A3A2E;min-height:16px;margin:6px 0 0;text-align:left"></div>' +
      '<button type="button" class="ikLater" id="pocketPayCancel">' + (blocking ? "あとで" : "とじる") + '</button>' +
    '</div>';
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
  const cancel = document.getElementById("pocketPayCancel"); if (cancel) cancel.addEventListener("click", close);
  const msg = document.getElementById("pocketPayMsg");
  ov.querySelectorAll("[data-plan]").forEach(b => b.addEventListener("click", async () => {
    const plan = b.getAttribute("data-plan");
    b.disabled = true; const t0 = b.textContent; b.textContent = "決済ページを準備中…";
    msg.textContent = "";
    let uid = null; try { uid = (window.Cloud && window.Cloud.myUid && window.Cloud.myUid()) || null; } catch (e) {}
    try {
      const r = await fetch("https://asia-northeast1-mecanoai.cloudfunctions.net/createPocketCheckout", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: plan, uid: uid, trial: 0 }),   // アプリ内で7日試用済み → 二重トライアルなし
      });
      const d = await r.json().catch(() => ({}));
      if (d && d.url) { location.href = d.url; return; }
      msg.textContent = (d && d.error) || "決済ページを開けませんでした。時間をおいて再度お試しください。";
    } catch (e) {
      msg.textContent = "通信に失敗しました: " + (e.message || e);
    }
    b.disabled = false; b.textContent = t0;
  }));
}
function setAppMode(m) { localStorage.setItem("ss_appmode", m === "personal" ? "personal" : "corp"); applyAppMode(); }
const setText = (id, t) => { const el = $(id); if (el) el.textContent = t; };
/* メールアドレスらしい文字列か(使用者名・車種名へのメール混入対策) */
const isEmailLike = s => typeof s === "string" && /\S+@\S+\.\S+/.test(s);
const noEmail = s => (isEmailLike(s) ? "" : s);
/* 全角数字→半角(表示用) */
const han = s => String(s == null ? "" : s).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
/* 数値+単位や「N・m」を途中で改行させない。
   ・全角中黒(・U+30FB)は日本語で改行可能位置なので、単位の中黒は半角中黒(·)に置換
   ・数値と単位の間の空白は非改行スペース(NBSP)に置換 */
function keepUnit(s) {
  return String(s == null ? "" : s)
    .replace(/N\s*[・･·]\s*[mｍ]/gi, "N·m")   // ニュートンメートルは1かたまりに
    .replace(/(\d(?:[.．]\d+)?)\s+(N·m|Nm|mm|cm|km|ml|kgf|kg|L|°C|rpm|kPa|MPa|bar|V|A)\b/gi, "$1 $2");
}
/* AI(グラウンディング)が混ぜる引用マーカー・英語注釈を除去して読みやすくする。
   例: 「540〜590 N·m [cite: 17 (from previous search)]」→「540〜590 N·m」 */
const cleanCite = s => String(s == null ? "" : s)
  .replace(/\[\s*cite[^\]]*\]/gi, "")                       // [cite: 17 (from previous search), 29 ...]
  .replace(/【[^】]*(?:cite|search)[^】]*】/gi, "")           // 全角括弧版
  .replace(/\((?:from\s+)?previous\s+search[^)]*\)/gi, "")   // (from previous search)
  .replace(/\[\s*\d+(?:\s*,\s*\d+)*\s*\]/g, "")             // 裸の [17] / [17, 29, 36]
  .replace(/[ \t]{2,}/g, " ")
  .replace(/\s+([、。,.，])/g, "$1")
  .replace(/[\s、,，]+$/g, "")
  .trim();
/* AI返答の1要素を表示用の文字列にする。文字列以外(オブジェクト・配列)が来ても「[object Object]」と出さない。
   {症状:…,原因:…} のように日本語キーがあれば「キー:値」で、英語キー等なら値だけを並べる。 */
function aiText(x) {
  if (x == null) return "";
  if (typeof x === "string") return x;
  if (typeof x === "number" || typeof x === "boolean") return String(x);
  if (Array.isArray(x)) return x.map(aiText).filter(Boolean).join("、");
  if (typeof x === "object") {
    return Object.keys(x).map(k => { const v = aiText(x[k]); return v ? (/[ぁ-んァ-ヶ一-龠]/.test(k) ? k + ":" + v : v) : ""; }).filter(Boolean).join(" ／ ");
  }
  return String(x);
}
/* 過去に「[object Object]」のまま保存されてしまった項目を表示・再利用しないための判定 */
const isJunkAiText = t => /^\s*\[object \w+\]\s*$/.test(String(t == null ? "" : t));
/* 検索グラウンディング有効時に混入する引用マーカーを、オブジェクト内の全文字列から再帰的に除去 */
function cleanCiteDeep(v) {
  if (typeof v === "string") return cleanCite(v);
  if (Array.isArray(v)) return v.map(cleanCiteDeep);
  if (v && typeof v === "object") { const o = {}; for (const k in v) o[k] = cleanCiteDeep(v[k]); return o; }
  return v;
}
/* 表示用: 全角英数字・記号→半角、全角スペース→半角、連続スペースを1つに整える(履歴などの見栄え統一) */
const dispText = s => String(s == null ? "" : s)
  .replace(/[！-～]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))   // 全角ASCII(英数字・記号)→半角
  .replace(/　/g, " ").replace(/\s+/g, " ").trim();
/* ボタンの処理中表示: メカ君アイコンを回しつつ「考え中…」に。完了でsetBtnLoading(btn,false) */
function setBtnLoading(btn, on, label) {
  if (!btn) return;
  if (on) {
    if (!btn.dataset.orig) btn.dataset.orig = btn.innerHTML;
    btn.disabled = true; btn.classList.add("btnLoading");
    btn.innerHTML = '<img src="img/thinking.png" class="btnMecha spin" alt="">' + (label || "メカ君が考え中…");
  } else {
    btn.disabled = false; btn.classList.remove("btnLoading");
    if (btn.dataset.orig) { btn.innerHTML = btn.dataset.orig; delete btn.dataset.orig; }
  }
}

/* ================= メーカーリコールリンク(2026-06検証済) ================= */
const MAKER_RECALL = {
  isuzu:  { label: "いすゞ自動車 リコール検索",   url: "https://www.isuzu.co.jp/recall/input" },
  hino:   { label: "日野自動車 リコール情報",     url: "https://www.hino.co.jp/recall/" },
  fuso:   { label: "三菱ふそう リコール情報",     url: "https://www.mitsubishi-fuso.com/ja/news-recall/recall-information/" },
  ud:     { label: "UDトラックス リコール関連情報", url: "https://www.udtrucks.com/japan/recall-info" },
  nissan: { label: "日産自動車 リコール検索",     url: "https://www.nissan.co.jp/RECALL/" },
  toyota: { label: "トヨタ リコール検索",         url: "https://toyota.jp/recall/" },
  honda:  { label: "ホンダ リコール検索",         url: "https://www.honda.co.jp/recall/" },
  mazda:  { label: "マツダ リコール情報",         url: "https://www2.mazda.co.jp/service/recall/" },
  suzuki: { label: "スズキ リコール情報",         url: "https://www.suzuki.co.jp/recall/" },
  daihatsu:{ label: "ダイハツ リコール情報",      url: "https://www.daihatsu.co.jp/info/recall/" },
  subaru: { label: "スバル リコール検索",         url: "https://www.subaru.co.jp/recall/" },
};
const MLIT_RECALL = "https://renrakuda.mlit.go.jp/renrakuda/recall-search.html";

/* トルク出典リンク: 数値はアプリ内(諸元)に保存済み。リンクは一次情報への"裏取り導線"のみ(サイト内容は転載しない)。
   車両区分で出し分け: トラック系メーカー=大型(全日本トラック協会)/それ以外=乗用車一覧。 */
const TORQUE_SRC = {
  heavy: "https://jta.or.jp/member/anzen/wheel_torque.html",       // 全日本トラック協会 ホイールトルク(大型の一次基準)
  passenger: "https://kuruma-lifehack.com/wheel-nut-torque-j-car/", // 国産乗用車ホイールナットトルク一覧
};
const TRUCK_MAKERS = new Set(["isuzu", "hino", "fuso", "ud"]);
document.addEventListener("click", e => {
  const a = e.target.closest && e.target.closest("#torqueSrcLink");
  if (!a) return;
  e.preventDefault();
  const mk = ((typeof current !== "undefined" && current && current.maker) || "").toLowerCase();
  window.open(TRUCK_MAKERS.has(mk) ? TORQUE_SRC.heavy : TORQUE_SRC.passenger, "torqueSrcWin", "noopener");
});

/* ================= 車両DB ================= */
let BUILTIN_DB = [];
let CUSTOM_DB = [];   // {id,name,match,maker,faults[],checks[],notes}

function loadCustomDB() {
  try { CUSTOM_DB = JSON.parse(localStorage.getItem(LS.custom)) || []; }
  catch (e) { CUSTOM_DB = []; }
}
function saveCustomDB() { localStorage.setItem(LS.custom, JSON.stringify(CUSTOM_DB)); }
// 端末上でアカウントが切り替わった時(cloud.jsから呼ぶ)に、前アカウントのローカルデータを消す。
// これをしないと、ログイン時のuploadLocalで前アカウントの履歴・車種DBが新アカウントのクラウドに混入する。
window.clearLocalUserData = function () {
  try {
    localStorage.removeItem(LS.hist);            // スキャン履歴・整備カルテ
    localStorage.removeItem(LS.custom);          // カスタム車種DB
    localStorage.removeItem("ss_learnedspecs");  // AIが学習した諸元
    localStorage.removeItem("ss_katacache");     // 型式キャッシュ
    localStorage.removeItem("ss_intakeFilter");  // 入庫フィルタ
    localStorage.removeItem("ss_intakePlans");   // 入庫予定
    CUSTOM_DB = [];                              // メモリ上の車種DBも空に(uploadLocalが参照するため必須)
  } catch (e) {}
  try { renderHistory(); } catch (e) {}
  try { renderDBList(); } catch (e) {}
};

async function loadBuiltinDB() {
  if (localStorage.getItem("ss_dbcleared") === "1") { BUILTIN_DB = []; return; }
  try {
    const res = await fetch("db/vehicles.json");
    BUILTIN_DB = (await res.json()).vehicles || [];
  } catch (e) { BUILTIN_DB = []; }
}
/* カスタム(同名は内蔵を上書き)→内蔵 の順で検索対象を構成 */
function mergedDB() {
  const customNames = new Set(CUSTOM_DB.map(v => v.name));
  return [...CUSTOM_DB, ...BUILTIN_DB.filter(v => !customNames.has(v.name))];
}
function findVehicle(typeCode) {
  for (const v of mergedDB()) {
    try { if (new RegExp(v.match, "i").test(typeCode)) return v; } catch (e) {}
  }
  return null;
}
/* 内蔵DBのみ検索(車種名の権威ソース。自動保存したカスタムレコードへの自己ヒットを避ける) */
function findBuiltinVehicle(typeCode) {
  for (const v of BUILTIN_DB) {
    try { if (new RegExp(v.match, "i").test(typeCode)) return v; } catch (e) {}
  }
  return null;
}

/* =========================================================
   QRパーサ — 国交省「二次元コード項目定義」(2023.1版)準拠
   区切り: "/"。二次元コード2(=2分割), 3(=3分割)。
   [二次元コード2] 1:バージョン 2:登録番号(全角) 3:標板コード
                   4:車台番号 5:原動機型式 6:帳票種別
   [二次元コード3] 1:バージョン 2:打刻位置 3:型式指定番号類別区分番号
                   4:有効期間満了日(YYMMDD/999999) 5:初度登録年月(YYMM/9999)
                   6:型式 7-10:軸重 11:騒音規制 12:近接排気騒音
                   13:駆動方式 14:オパシ 15:NOxPMモード 16:NOx 17:PM
                   18:保安基準適用年月日 19:燃料コード
   物理QRは分割印字のため、読取順に連結して再構成する。
   ========================================================= */

function reconstructCodes(payloadList) {
  // 各payloadが "数字/" で始まれば新コードの先頭、そうでなければ直前の続き
  const codes = [];
  for (const p of payloadList) {
    if (/^\d\//.test(p) || codes.length === 0) codes.push(p);
    else codes[codes.length - 1] += p;
  }
  // 連結順が逆だった場合の救済: フィールド数が合わなければ結合順を変えた候補も返す
  return codes;
}

/* ===== 分割QRの組み立て(読み取った順序に頼らない) =====
   車検証の二次元コード2は2個、コード3は3個に分割して印字されている(横に4〜5個並ぶ)。
   従来は「読み取った順に連結」していたため、読む順番が前後したり、別のコードの断片が間に入ると
   組み立てが壊れたまま直らず、必要な項目が揃わずにいつまでも読み取りが終わらなかった。
   → 読めた断片の「すべての並べ方・組み合わせ」を試し、コードとして正しい構造になるものを選んで組み立てる。
   構造が確認できる分だけ採用し、確認できない断片は従来どおり読み取り順で連結する(従来より悪くならない)。 */
function scoreCode(str) {
  const f = String(str).split("/").map(s => s.trim());
  if (f.length < 5 || !/^\d$/.test(f[0])) return null;
  if (f.length > 20) return null;                                // 項目が多すぎる=別のコードの断片が余計に付いている
  if (f.length >= 17) {                                          // 二次元コード3(19項目。最後の断片が欠けて17〜18項目でも可): 満了日・初度登録が決まった形か
    if (!/^\d{6}$/.test(f[3]) || !/^\d{4}$/.test(f[4])) return null;
    let sc = 6;
    if (f[3] === "999999" || parseYYMMDD(f[3])) sc += 2;
    if (f[4] === "9999" || parseYYMM(f[4])) sc += 2;
    if (!f[2] || /^\d{5,10}$/.test(f[2]) || isFiller(f[2])) sc += 1;
    if (/^(?:[0-9A-Z]{2,4}-)?[A-Z][A-Z0-9]{2,11}$/.test(zen2han(f[5] || "").toUpperCase())) sc += 3;   // 型式の形(例 2RG-NKR85AN)
    if (/^\d{2}$/.test(f[f.length - 1])) sc += 2;                                                       // 最後の項目=燃料コード(2桁)
    if (f.length === 19) sc += 1;
    return { kind: 3, score: sc };
  }
  if (f.length <= 7) {                                           // 二次元コード2(6項目): 車台番号が決まった形か
    const vin = zen2han(f[3] || "").toUpperCase();
    if (!/^[A-Z0-9\[\]\-]{4,23}$/.test(vin) || isFiller(vin)) return null;
    let sc = 6;
    if (isValidPlate((f[1] || "").replace(/[　 ]+/g, " ").trim())) sc += 1;
    const eng = zen2han(f[4] || "").toUpperCase().trim();
    if (eng && !eng.startsWith("*") && /^[A-Z0-9\-]{2,10}$/.test(eng) && !/^\d+$/.test(eng)) sc += 1;
    if (f.length === 6) sc += 1;
    if (/^\d{1,3}$/.test(f[f.length - 1])) sc += 1;                                                     // 最後の項目=帳票種別(短い数字)
    return { kind: 2, score: sc };
  }
  return null;
}
const solveCache = new Map();
const qrSeq = new Map();   // QR本文 → 連結QRの情報 {id, idx, size}(ZXing-C++が読めた時だけ入る)。あれば並び順は確定できる
function solveCodes(list) {
  const F = [...new Set(list)];
  const n = F.length;
  if (n === 0 || n > 8) return null;                             // 断片が多すぎる(別の車両が混ざった等)ときは従来の連結に任せる
  const key = F.join("\u0001") + "\u0002" + qrSeq.size;
  if (solveCache.has(key)) return solveCache.get(key);
  const groups = [];
  const rec = (used, seq) => {
    if (seq.length) {
      const sc = scoreCode(seq.map(i => F[i]).join(""));
      let inv = 0; for (let a = 0; a < seq.length; a++) for (let b = a + 1; b < seq.length; b++) if (seq[a] > seq[b]) inv++;   // 読み取り順と逆の並びほど不利(同点の時だけ効く)
      if (sc) groups.push({ mask: used, seq, kind: sc.kind, score: sc.score - inv * 0.01 });
    }
    if (seq.length >= 4) return;
    for (let i = 0; i < n; i++) if (!(used & (1 << i))) rec(used | (1 << i), seq.concat(i));
  };
  rec(0, []);
  // 連結QR(structured append)の情報が揃っているものは、その順序で確定(最優先)
  const byId = {};
  F.forEach((t, i) => { const m = qrSeq.get(t); if (m && m.size > 1) ((byId[m.id + "|" + m.size] = byId[m.id + "|" + m.size] || {})[m.idx] = i); });
  Object.keys(byId).forEach(k => {
    const size = +k.split("|").pop(), g = byId[k], seq = [];
    for (let j = 0; j < size; j++) { if (g[j] == null) return; seq.push(g[j]); }
    let mask = 0; seq.forEach(i => mask |= 1 << i);
    const sc = scoreCode(seq.map(i => F[i]).join(""));
    groups.push({ mask, seq, kind: sc ? sc.kind : 0, score: 100 });
  });
  const pop = m => { let c = 0; while (m) { c += m & 1; m >>= 1; } return c; };
  const memo = new Map();
  const best = mask => {                                         // mask=まだ使っていない断片。最も多く正しいコードに組み込めるものを選ぶ
    if (!mask) return { cov: 0, score: 0, picks: [] };
    if (memo.has(mask)) return memo.get(mask);
    const low = mask & -mask;
    let top = best(mask & ~low);
    for (const g of groups) {
      if ((g.mask & low) && (g.mask & mask) === g.mask) {
        const r = best(mask & ~g.mask), cov = r.cov + pop(g.mask), score = r.score + g.score;
        if (cov > top.cov || (cov === top.cov && score > top.score)) top = { cov, score, picks: r.picks.concat(g) };
      }
    }
    memo.set(mask, top); return top;
  };
  const r = best((1 << n) - 1);
  let usedMask = 0; r.picks.forEach(g => usedMask |= g.mask);
  const out = { codes: r.picks.map(g => g.seq.map(i => F[i]).join("")), kinds: r.picks.map(g => g.kind), covered: r.cov, rest: F.filter((_, i) => !(usedMask & (1 << i))), n };
  out.restMask = usedMask;
  if (solveCache.size > 50) solveCache.clear();
  solveCache.set(key, out);
  return out;
}
/* 読めたQRの状況(進捗表示用): 何個読めて、そのうち何個がコードとして組み上がったか */
function qrStatus(payloadSet) {
  const list = [...payloadSet], sol = solveCodes(list);
  return { n: list.length, solved: sol ? sol.covered : 0, kinds: sol ? sol.kinds : [] };
}

const zen2han = s => s.replace(/[Ａ-Ｚａ-ｚ０-９]/g,
  c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/　/g, " ");

/* フィラー(埋め草)判定: 車検証二次元コードは非該当フィールドを 9999… / 0000… / **** 等で埋める。
   同一文字の連続(長さ4以上)は「未設定」とみなし、正しい値の位置に誤って固定されるのを防ぐ */
function isFiller(v) {
  if (!v) return true;
  const t = String(v).replace(/[\s\-\[\]]/g, "");
  if (t.length < 4) return false;
  return /^(.)\1+$/.test(t) || /^\*+$/.test(t);   // 9999999 / 0000000 / AAAAA / ***** など
}
/* 登録番号(ナンバー)の妥当性: 地名(漢字/かな)＋分類番号＋かな＋一連番号。数字のみ/記号のみは不可 */
function isValidPlate(v) {
  if (!v) return false;
  const t = String(v).trim();
  if (!t) return false;
  if (/^[\d\s\-ー－]+$/.test(t)) return false;          // 数字(と区切り)だけはナンバーではない
  return /[぀-ヿ゠-ヿ㐀-鿿一-龠]/.test(t);              // 地名(漢字)またはかなを含むこと
}

function parseYYMMDD(s) {
  if (!s || !/^\d{6}$/.test(s) || s === "999999") return null;
  const yy = +s.slice(0, 2), mm = +s.slice(2, 4), dd = +s.slice(4, 6);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const year = 2000 + yy; // 電子車検証制度上、有効期限が19xxはあり得ない
  return new Date(year, mm - 1, dd);
}
function parseYYMM(s) {
  if (!s || !/^\d{4}$/.test(s) || s === "9999") return null;
  const yy = +s.slice(0, 2), mm = +s.slice(2, 4);
  if (mm < 1 || mm > 12) return null;
  const now = new Date();
  // 下2桁の世紀補完: 今年+1より先なら19xx (旧車対応)
  const year = (2000 + yy <= now.getFullYear() + 1) ? 2000 + yy : 1900 + yy;
  return { year, month: mm };
}
const fmtDate = d => d ? `${d.getFullYear()}/${String(d.getMonth()+1).padStart(2,"0")}/${String(d.getDate()).padStart(2,"0")}` : null;
/* 指定・類別の表示整形: 現行=9桁(5-4)/旧=7桁(5-2)/大型・特装・輸入=記載なし(空) */
function formatKata(k) {
  if (!k) return null;
  const s = String(k).replace(/[^0-9]/g, "");
  if (!s) return null;
  if (s.length >= 8) return s.slice(0, s.length - 4) + "-" + s.slice(s.length - 4); // 型式指定番号-類別区分番号(4桁)
  if (s.length >= 6) return s.slice(0, s.length - 2) + "-" + s.slice(s.length - 2); // 旧車: 類別2桁
  return s;
}

function parseStructured(codes) {
  const out = {};
  for (const code of codes) {
    const f = code.split("/").map(s => s.trim());
    if (f.length < 2 || !/^\d$/.test(f[0])) continue;

    // 二次元コード3 (19フィールド): 型式・満了日・初度登録
    if (f.length >= 17) {
      const kata = f[2] && /^\d{5,10}$/.test(f[2]) && !isFiller(f[2]) ? f[2] : null;
      if (kata) out.kataShitei = kata;
      const exp = parseYYMMDD(f[3]);
      if (exp) out.expiry = exp;
      const first = parseYYMM(f[4]);
      if (first) out.firstReg = first;
      const type = zen2han(f[5] || "").toUpperCase();
      if (type && !type.startsWith("*")) out.type = type;
      const fuel = f[18] || f[f.length - 1];
      if (/^\d{2}$/.test(fuel)) out.fuelCode = fuel;
      out.structured = true;
      out.code3 = true;   // コード3を実際に組み立てた印(OCR・AIの推測値と区別する)
    }
    // 二次元コード2 (6フィールド): 登録番号・車台番号・原動機型式
    else if (f.length >= 5 && f.length <= 7) {
      const plateRaw = (f[1] || "").replace(/[　 ]+/g, " ").trim();
      if (isValidPlate(plateRaw)) out.plate = plateRaw;   // 地名(漢字/かな)を含むもののみ。数字のみは不可
      const vin = zen2han(f[3] || "").toUpperCase();
      if (/^[A-Z0-9\[\]\-]{4,23}$/.test(vin) && !isFiller(vin)) out.vin = vin;
      // f[4] = 原動機型式 (位置で確定。空欄/伏字/純数字の帳票種別・フィラーは除外)
      const eng = zen2han(f[4] || "").toUpperCase().trim();
      if (eng && !eng.startsWith("*") && /^[A-Z0-9\-]{2,10}$/.test(eng) && !/^\d+$/.test(eng) && !isFiller(eng)) out.engine = eng;
      out.structured = true;
    }
  }
  return out;
}

/* ---- 従来ヒューリスティック(維持・フォールバック) ----
   exclude: 原動機型式など「型式候補にしてはいけない」値の集合 */
function parseHeuristic(fields, exclude = new Set()) {
  let type = null, vin = null, plate = null, engine = null;
  for (const f of fields) {
    const u = zen2han(f).toUpperCase();
    if (!vin && /^[A-Z0-9]{2,8}-[0-9]{5,8}$/.test(u)) { vin = u; continue; }
    // ハイフン付き型式(排ガス記号-車種記号)は型式として確実(エンジン型式と紛れない)
    if (!type && /^[0-9A-Z]{2,4}-[A-Z][A-Z0-9]{2,8}$/.test(u) && !/^[0-9]+$/.test(u.split("-")[1])) { type = u; continue; }
    if (!plate && /[぀-ヿ㐀-鿿]/.test(f) && f.length <= 12) { plate = f; continue; }
    // 単独の短い英数字コード(K6A / EF / 3SZ 等)は原動機型式とみなす。
    // ※ 型式(車種)には入れない → 型式は車台番号の接頭辞 or コード3で確定させる(原動機型式の誤混入を防止)
    if (!engine && !exclude.has(u) && /^[A-Z0-9]{2,7}$/.test(u) && /[A-Z]/.test(u) && !/^\d+$/.test(u)) { engine = u; continue; }
  }
  return { type, vin, plate, engine };
}

function parsePayloads(payloadSet) {
  const list = [...payloadSet];
  // 構造が確認できた分は順序に関係なく組み立て、残りは従来どおり読み取り順に連結する
  const sol = solveCodes(list);
  const codes = sol && sol.covered ? sol.codes.concat(reconstructCodes(sol.rest)) : reconstructCodes(list);
  const s = parseStructured(codes);

  const rawFields = [], guessFields = [];
  list.forEach(p => p.split("/").forEach(f => { f = f.trim(); if (f) rawFields.push(f); }));
  // 推測の対象は「組み上がっていない断片」だけ。組み上がったコードの項目は構造から確定しており、
  // 含めると別の項目(例: コード3の打刻位置 ABC12)を原動機型式と取り違える
  (sol && sol.covered ? sol.rest : list).forEach(p => p.split("/").forEach(f => { f = f.trim(); if (f) guessFields.push(f); }));
  const uniq = [...new Set(rawFields)], guessUniq = [...new Set(guessFields)];
  // 型式・車台番号・原動機型式(確定済み)はヒューリスティックの再判定から除外
  const exclude = new Set([s.engine, s.vin, s.type].filter(Boolean).map(x => zen2han(x).toUpperCase()));
  const h = parseHeuristic(guessUniq, exclude);

  // 型式は コード3(f[5]) 優先 → 無ければ車台番号の接頭辞(例 MK21S-149973 → MK21S) → ハイフン付き型式
  const vinVal = s.vin || h.vin || null;
  const vinPref = vinVal ? (vinVal.match(/^([A-Z0-9]{2,8})-\d{3,8}$/) || [])[1] : null;
  let type   = s.type || vinPref || h.type || null;
  let engine = s.engine || h.engine || null;
  // 誤混入是正: 原動機型式が型式欄に入っていたら車台番号接頭辞へ差し替え(無ければ空)
  if (type && engine && type === engine) type = vinPref || null;

  return {
    type:     type,
    vin:      vinVal,
    plate:    s.plate  || h.plate  || null,
    engine:   engine,
    expiry:   s.expiry || null,
    firstReg: s.firstReg || null,
    kataShitei: s.kataShitei || null,
    structured: !!s.structured,
    code3: !!s.code3,
    // 二次元コードの項目位置から直接取れた値＝確かな値。推測(ヒューリスティック)より優先する。
    // 満了日・初度登録もコード3の決まった位置から取るので確定値に含める(OCRの推測に負けないように)。
    sure: { type: !!s.type, vin: !!s.vin, engine: !!s.engine, plate: !!s.plate, kataShitei: !!s.kataShitei,
            expiry: !!s.expiry, firstReg: !!s.firstReg },
    raw: uniq,
  };
}

/* ================= スキャン(ライブ/写真) ================= */
const payloads = new Set();
const video = $("video");
const cv = document.createElement("canvas"), ctx = cv.getContext("2d", { willReadFrequently: true });

/* QR解読: ZXing(ピンボケ・低コントラストに強い)優先 → jsQR フォールバック */
let zxReader = null, zxHints = null;
if (typeof ZXing !== "undefined") {
  try {
    zxHints = new Map(); zxHints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    zxReader = new ZXing.QRCodeReader();
  } catch (e) { zxReader = null; }
}
function decodeCanvas(canvas) {
  if (zxReader) {
    try {
      const lum = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
      const bb = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(lum));
      const r = zxReader.decode(bb, zxHints);
      if (r && r.getText()) return r.getText();
    } catch (e) {}
  }
  try {
    const id = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(id.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
    if (code && code.data) return code.data;
  } catch (e) {}
  return null;
}
/* 1枚読んで、その位置も返す。複数枚読み(decodeCanvasAll)で使う。
   ZXingが返すのは3つのファインダパターン、jsQRは四隅。 */
function decodeCanvasBox(canvas) {
  if (zxReader) {
    try {
      const lum = new ZXing.HTMLCanvasElementLuminanceSource(canvas);
      const bb = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(lum));
      const r = zxReader.decode(bb, zxHints);
      if (r && r.getText()) return { text: r.getText(), pts: (r.getResultPoints() || []).map(p => ({ x: p.getX(), y: p.getY() })) };
    } catch (e) {}
  }
  try {
    const id = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(id.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
    if (code && code.data) {
      const L = code.location;
      return { text: code.data, pts: L ? [L.topLeftCorner, L.topRightCorner, L.bottomRightCorner, L.bottomLeftCorner] : [] };
    }
  } catch (e) {}
  return null;
}
/* 1つの画面から読めるだけQRを読む。
   ZXingもjsQRも1回につき1枚しか返さないため、読めたQRを白く塗りつぶして読み直す。
   車検証はQRが横に並んでいるので、これをしないと同じ片方だけを何度も読み続けてしまい、
   もう片方が永久に読まれない(合成画面での実測で確認。全面でも中央でも右半分でもコード3しか返らず、
   左半分に切った時だけコード2が読めた)。 */
const qrWork = document.createElement("canvas");   // 毎フレーム作り直さず使い回す(モバイルのGC対策)
const qrWorkCtx = qrWork.getContext("2d", { willReadFrequently: true });
function decodeCanvasAll(canvas, max) {
  const w = canvas.width, h = canvas.height;
  const work = qrWork, wc = qrWorkCtx;
  work.width = w; work.height = h;
  wc.drawImage(canvas, 0, 0);
  const out = [];
  for (let i = 0; i < (max || 3); i++) {
    const r = decodeCanvasBox(work);
    if (!r || !r.text) break;
    if (out.indexOf(r.text) < 0) out.push(r.text);
    if (!r.pts || r.pts.length < 3) break;   // 位置が分からないと消せないのでここで終わり
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    r.pts.forEach(p => { if (p.x < x0) x0 = p.x; if (p.y < y0) y0 = p.y; if (p.x > x1) x1 = p.x; if (p.y > y1) y1 = p.y; });
    const px = (x1 - x0) * 0.4 + 10, py = (y1 - y0) * 0.4 + 10;   // 右下の角が含まれないぶん広めに塗る
    wc.fillStyle = "#fff"; wc.fillRect(x0 - px, y0 - py, (x1 - x0) + px * 2, (y1 - y0) + py * 2);
  }
  return out;
}
/* ===== 強力な解読: ZXing-C++(wasm) + 2倍拡大 =====
   従来のZXing-js・jsQRは、小さい/薄い/ぼけた車検証のQRで取りこぼしが多い。
   車検証QR風の合成画像(1モジュール2〜3画素・ぼかし・ノイズ・斜め・低コントラスト)で比べたところ、成功率は
     jsQR 約4割 / ZXing-js 約3割 → ZXing-C++(wasm) 約5割 → さらに2倍に拡大して読み直すと 約8割(濃いQRでも同様)。
   ・wasmは lib/ から必要になった時に読み込む(読み込み中や失敗時は従来の解読にそのまま戻る)
   ・1枚の画面に並ぶ2枚のQRは maxNumberOfSymbols で一度に読む */
let zxw = null, zxwLoading = null, zxwFailed = false;
function ensureZxWasm() {
  if (zxw) return Promise.resolve(zxw);
  if (zxwFailed) return Promise.resolve(null);
  if (zxwLoading) return zxwLoading;
  zxwLoading = new Promise(res => {
    const done = v => { zxwLoading = null; if (!v) zxwFailed = true; res(v); };
    const boot = async () => {
      try {
        await ZXingWASM.prepareZXingModule({ overrides: { locateFile: (f, prefix) => /\.wasm$/.test(f) ? "lib/" + f : prefix + f }, fireImmediately: true });
        zxw = ZXingWASM; done(zxw);
      } catch (e) { done(null); }
    };
    if (typeof ZXingWASM !== "undefined") { boot(); return; }
    const sc = document.createElement("script"); sc.src = "lib/zxing-wasm-reader.js";
    sc.onload = boot; sc.onerror = () => done(null);
    document.head.appendChild(sc);
  });
  return zxwLoading;
}
const ZXW_OPTS = { formats: ["QRCode"], tryHarder: true, tryRotate: true, tryInvert: true, tryDownscale: true };
function zxwText(r) {
  let t = r.text || "";
  if (/\uFFFD/.test(t) && r.bytes && r.bytes.length) {   // 文字コードの判定に失敗した時はShift_JISでも読んでみる(登録番号の漢字)
    try { const t2 = new TextDecoder("shift_jis").decode(r.bytes); if (!/\uFFFD/.test(t2)) t = t2; } catch (e) {}
  }
  return t;
}
async function zxwRead(imageData, max) {
  const rs = await zxw.readBarcodes(imageData, { ...ZXW_OPTS, maxNumberOfSymbols: max || 3 });
  const out = [];
  rs.forEach(r => {
    if (r && r.isValid) {
      const t = zxwText(r);
      if (t && out.indexOf(t) < 0) out.push(t);
      if (t && r.sequenceSize > 1 && r.sequenceIndex >= 0) qrSeq.set(t, { id: String(r.sequenceId || ""), idx: r.sequenceIndex, size: r.sequenceSize });   // 連結QR(○個中○番目)
    }
  });
  return out;
}
const qrUp = document.createElement("canvas"), qrUpCtx = qrUp.getContext("2d", { willReadFrequently: true });
function upscale2(canvas) {
  qrUp.width = canvas.width * 2; qrUp.height = canvas.height * 2;
  qrUpCtx.imageSmoothingEnabled = true; qrUpCtx.imageSmoothingQuality = "high";
  qrUpCtx.drawImage(canvas, 0, 0, qrUp.width, qrUp.height);
  return qrUp;
}
/* 1つのcanvasから読めるだけQRを読む(非同期)。wasm→(読めなければ2倍拡大)→従来の解読の順 */
async function decodeStrongAll(canvas, max, allowUp) {
  if (zxw) {
    try {
      const w = canvas.width, h = canvas.height;
      let out = await zxwRead(canvas.getContext("2d").getImageData(0, 0, w, h), max);
      if (!out.length && allowUp !== false && w * h <= 1600 * 1600) {
        const u = upscale2(canvas);
        out = await zxwRead(qrUpCtx.getImageData(0, 0, u.width, u.height), max);
      }
      if (out.length) return out;
    } catch (e) {}
  } else ensureZxWasm();
  return decodeCanvasAll(canvas, max);
}
/* かすれ・低コントラストのQR向け: グレースケール+コントラスト強調(自動レベル補正) */
function boostContrast(canvas) {
  const c = canvas.getContext("2d"), w = canvas.width, h = canvas.height;
  const id = c.getImageData(0, 0, w, h), d = id.data;
  let lo = 255, hi = 0;
  for (let i = 0; i < d.length; i += 4) { const y = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114) | 0; d[i] = d[i + 1] = d[i + 2] = y; if (y < lo) lo = y; if (y > hi) hi = y; }
  const range = Math.max(1, hi - lo); const gain = 255 / range;
  // 5〜95パーセンタイル的に締めるのではなく、min-max を 0-255 に線形伸張(軽量)
  for (let i = 0; i < d.length; i += 4) { const v = Math.max(0, Math.min(255, (d[i] - lo) * gain)); d[i] = d[i + 1] = d[i + 2] = v; }
  c.putImageData(id, 0, 0);
}

/* ===== ライブ連続スキャン: QRと文字(OCR)を同時に自動認識して蓄積 ===== */
let scanComplete = false;   // 直前に車両を確定表示したか(次の開始で新規)
let liveStream = null, scanning = false, scanRaf = null, tickBusy = false, tickN = 0, lastHitAt = 0, scanOkPending = false;
let scanStartAt = 0;   // スキャン開始時刻(開始直後に重い処理を走らせないため)

/* 統合アキュムレータ: QR・OCR・手動のどれからでも項目を埋めていく */
function freshAcc() { return { type: null, vin: null, engine: null, plate: null, expiry: null, firstReg: null, kataShitei: null, rid: null, raw: [] }; }
let acc = freshAcc();
let accSure = {};   // 二次元コードの項目位置から確定した項目(推測値より強い)
let accCode3Read = false;   // 二次元コード3を実際に組み立てて読んだか。OCR・AIの推測値では立たない
function mergeAcc(d) {
  // 読み取り順に依存せず、正しい値を採用する:
  //  ・フィラー(9999999等)は取り込まない  ・既存がフィラーなら実値で上書き
  //  ・二次元コードの項目位置から取れた値(sure)は、先に入っていた推測値を上書きする
  //    (コード3を先に読むと駆動方式「2WD」が原動機型式に居座り、あとから来たコード2の
  //     「4JJ1」が採用されなかった。型式も車台番号の接頭辞のまま直らなかった)
  const fillable = new Set(["type", "vin", "engine", "plate", "kataShitei"]);
  const sure = (d && d.sure) || {};
  for (const k of ["type", "vin", "engine", "plate", "expiry", "firstReg", "kataShitei"]) {
    const nv = d[k];
    if (!nv) continue;
    const isStr = typeof nv === "string";
    if (fillable.has(k) && isStr && isFiller(nv)) continue;                 // フィラーは無視
    if (k === "plate" && !isValidPlate(nv)) continue;                       // 登録番号は数字のみ不可(地名を含むこと)
    const empty = !acc[k] || (fillable.has(k) && typeof acc[k] === "string" && isFiller(acc[k]));
    if (sure[k]) { if (empty || !accSure[k]) { acc[k] = nv; accSure[k] = true; } continue; }  // 確定値: 推測値なら上書き
    if (empty) acc[k] = nv;                                                 // 推測値: 空いている時だけ
  }
  if (d.code3) accCode3Read = true;
  if (d.rid && !acc.rid) acc.rid = d.rid;   // 表示中の車両IDを引き継ぐ(同じ車として追記・別レコード化を防ぐ)
  if (d.raw) { const s = new Set(acc.raw); d.raw.forEach(x => x && s.add(x)); acc.raw = [...s]; }
}
/* 二次元コード3まで読めたか。有効期間満了日・初度登録・指定類別・型式はすべてこのコードに入っている。
   ★「値が入っているか」で判定してはいけない。満了日・初度登録・指定類別はOCR(券面の文字)からも
     入ってくるため、コード3を一度も読んでいないのに真になり、スキャンが早期に完了していた。
     電子車検証は満了日が券面に印刷されないので、そのときOCRが拾うのは別の日付になる。 */
function hasCode3() { return accCode3Read; }
/* 読み取り完了。コード2(車台番号・原動機型式)だけで終わらせると有効期間が毎回落ちるので、
   コード3まで揃って初めて「完了」とする。コード3が読めない車検証のために、
   車台番号が取れたあとは下の猶予(CODE3_WAIT_MS)で打ち切る仕組みがあるので止まることはない。 */
function accComplete() {
  if (!(acc.vin && acc.engine && hasCode3())) return false;
  const st = qrStatus(payloads);
  // コード2・コード3の両方が組み上がって初めて確定とする。
  // ★以前はここに「読めた断片が全部組み上がっていれば完了」という逃げ道があった。
  //   コード2の2個だけを読んだ状態でもこれは成立する(2個読んで2個とも組み上がっている)ので、
  //   横に5個並ぶうちの2個を読んだ時点で「✓読み取り完了」になり、満了日・初度登録が
  //   OCRの推測値のまま表示されていた。
  //   コード3が読めない車検証は、別途 CODE3_WAIT_MS の猶予で打ち切るので止まらない。
  return st.kinds.indexOf(2) >= 0 && st.kinds.indexOf(3) >= 0;
}
const CODE3_WAIT_MS = 4000;   // 新しいQRが読めなくなってから、有効期間(コード3)を待つ時間。QRを読むたびに数え直す(横にずらして読み進める間は終わらせない)
function accResult() {
  return { ...acc, rid: acc.rid || null,
    raw: acc.raw.length ? acc.raw : [acc.type, acc.engine, acc.vin, acc.plate].filter(Boolean),
    // 満了日が二次元コード3から取れた値かどうか。OCR・AIの推測値を確定値の顔で見せないため。
    expirySure: !!accSure.expiry, firstRegSure: !!accSure.firstReg,
    qrRaw: [...payloads] };
}
function resetScan() { payloads.clear(); acc = freshAcc(); accSure = {}; accCode3Read = false; scanComplete = false; scanOkPending = false; tickBusy = false; nativeBusy = false; lastScanProc = 0; lastNewDataAt = Date.now(); lastOcrAt = 0; lastOcrCand = { type: null, vin: null, expiry: null }; if (typeof scanGrace !== "undefined" && scanGrace) { clearTimeout(scanGrace); scanGrace = null; } toggle("scanOK", false); }

$("btnStart").addEventListener("click", startLiveScan);
/* 再スキャン: 状態を初期化しカメラを開き直す(検出が固まった時の確実な復帰手段) */
async function rescanNow() {
  resetScan();
  updateScanProgress(acc);
  toggle("scanProgress", false); toggle("scanActions", false); toggle("qrPhotoStatus", false);
  if (!scanning) { startLiveScan(); return; }
  // スキャン中でもカメラを開き直してピント(AF)・検出状態を初期化 → 失敗後に読めなくなるのを防ぐ
  setScanMsg("カメラを再初期化中…ピントを合わせています");
  nativeBusy = false; tickBusy = false; ocrBusy = false;   // 固まったフラグを解除
  await openCamera(null);
  setScanMsg("再スキャン中: QRを枠内に大きく・はっきり写してください");
}
$("btnStop").addEventListener("click", rescanNow);
$("scanBack").addEventListener("click", goHome);   // スキャン中の「戻る」→ ホームへ

let camList = [], camIdx = 0;
let camLowRes = false, nativeSlow = 0;   // 4Kだと端末のQR検出が間に合わない時は、解像度を下げてやり直す

async function startLiveScan() {
  resetScan();   // 新規スキャンは必ず状態を初期化(固まったフラグ・前回データの持ち越しを防ぐ)
  ensureZxWasm();   // 強力な解読(wasm)を先読み(読み込み中は従来の解読で動く)
  const ok = await openCamera(null);
  if (!ok) {
    toggle("qrPhotoStatus", true);
    $("qrPhotoStatus").innerHTML = "カメラを起動できませんでした（権限・対応状況をご確認ください）。<br>下の「写真で1枚ずつ撮影」もお試しください。";
    return;
  }
  toggle("scanWrap", true); toggle("scanCtrls", true); toggle("btnStart", false); toggle("btnStop", true); toggle("btnStopRow", true);
  toggle("scanActions", true);
  toggle("mechaHero", false); document.body.classList.add("scanningNow");   // スキャン中はメカ君を隠しカメラを画面中央へ
  updateScanProgress(acc);
  setScanMsg("自動で読み取り中… 車検証のQRを枠内に大きく写してください");
  scanning = true; tickBusy = false; tickN = 0;
  scanStartAt = Date.now(); lastOcrAt = Date.now();   // 開始直後は重いOCRを走らせない(固まり防止)
  scanTick();
}

/* カメラを開く(deviceId指定可)。AF/ズーム/ライト/レンズ一覧を設定 */
async function openCamera(deviceId) {
  if (liveStream) { liveStream.getTracks().forEach(t => t.stop()); liveStream = null; }
  // 指定が無ければ、前回ユーザーが選んだ「接写に強いレンズ」を優先(ラベルで照合)。
  // これで機種ごとに毎回カメラ切替をしなくて済む。初回は環境カメラ(背面)を使う。
  if (!deviceId) {
    try {
      const savedLabel = localStorage.getItem("ss_camLabel");
      if (savedLabel) {
        const devs = await navigator.mediaDevices.enumerateDevices();
        const m = devs.find(d => d.kind === "videoinput" && d.label === savedLabel);
        if (m) deviceId = m.deviceId;
      }
    } catch (e) {}
  }
  const base = deviceId
    ? { deviceId: { exact: deviceId } }
    : { facingMode: { ideal: "environment" } };
  try {
    // 車検証のQRは小さい(約1.2cm)ので、フレームの解像度がそのまま読みやすさになる。対応端末は4K(3840x2160)を要求し、
    // 出せない端末はブラウザが出せる最大に自動で下がる(iOSはメモリ節約のため従来の2560x1440)。
    const hi = !IS_IOS && !camLowRes;   // 4Kで検出が遅い端末は camLowRes で2560x1440に自動で下げる(下のscanTick)
    liveStream = await navigator.mediaDevices.getUserMedia({ video: { ...base, width: { ideal: hi ? 3840 : 2560 }, height: { ideal: hi ? 2160 : 1440 } } });
  } catch (e) {
    try { liveStream = await navigator.mediaDevices.getUserMedia({ video: base }); }
    catch (e2) { return false; }
  }
  video.srcObject = liveStream; try { await video.play(); } catch (e) {}
  const track = liveStream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  // 連続AF
  try { if (caps.focusMode && caps.focusMode.includes("continuous")) await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch (e) {}
  // ズームスライダー(対応端末のみ)
  const zw = $("zoomWrap"), zs = $("zoomSlider");
  if (caps.zoom && caps.zoom.max > (caps.zoom.min || 1)) {
    zs.min = caps.zoom.min || 1; zs.max = caps.zoom.max; zs.step = caps.zoom.step || 0.1;
    const cur = (track.getSettings && track.getSettings().zoom) || caps.zoom.min || 1;
    zs.value = cur; toggle("zoomWrap", true);
  } else toggle("zoomWrap", false);
  // ライト
  toggle("btnTorch", !!caps.torch);
  // 背面レンズ一覧(初回のみ。Samsung等は超広角が近接に強い)
  if (!camList.length) {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      const cams = devs.filter(d => d.kind === "videoinput");
      // 内側(フロント)カメラは使わないので除外。ラベルで判別できない場合は全て残す
      const backs = cams.filter(d => !/front|face|user|内|前面|selfie/i.test(d.label || ""));
      camList = backs.length ? backs : cams;
      const cur = track.getSettings ? track.getSettings().deviceId : null;
      const i = camList.findIndex(d => d.deviceId === cur); if (i >= 0) camIdx = i;
    } catch (e) {}
  }
  toggle("btnCamSwitch", camList.length > 1);
  return true;
}

/* カメラ(レンズ)切替: 近接で合わない時は別レンズへ */
$("btnCamSwitch").addEventListener("click", async () => {
  if (camList.length < 2) return;
  camIdx = (camIdx + 1) % camList.length;
  setScanMsg("カメラを切り替えました（" + (camIdx + 1) + "/" + camList.length + "）…ピントを確認");
  const ok = await openCamera(camList[camIdx].deviceId);
  if (ok) {
    // 選んだレンズを記憶(次回から自動でこのレンズを使う=毎回の切替が不要に)
    try { const lbl = camList[camIdx].label || (liveStream.getVideoTracks()[0] || {}).label; if (lbl) localStorage.setItem("ss_camLabel", lbl); } catch (e) {}
  } else setScanMsg("このカメラは使えませんでした。もう一度切替を");
});

/* ズーム調整 */
$("zoomSlider").addEventListener("input", async () => {
  if (!liveStream) return;
  try { await liveStream.getVideoTracks()[0].applyConstraints({ advanced: [{ zoom: parseFloat($("zoomSlider").value) }] }); } catch (e) {}
});

/* タップでピント合わせ(対応端末) */
video.addEventListener("click", async () => {
  if (!liveStream) return;
  try {
    const track = liveStream.getVideoTracks()[0];
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (caps.focusMode && caps.focusMode.includes("single-shot")) {
      await track.applyConstraints({ advanced: [{ focusMode: "single-shot" }] });
      setScanMsg("ピント調整中…");
      setTimeout(() => {
        if (scanning && caps.focusMode.includes("continuous"))
          track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {});
      }, 1500);
    }
  } catch (e) {}
});

function stopLiveScan(show) {
  scanning = false;
  if (scanRaf) cancelAnimationFrame(scanRaf);
  if (liveStream) { liveStream.getTracks().forEach(t => t.stop()); liveStream = null; }
  // 解析用の重いリソースを解放(iOSのメモリ上限で画面が固まるのを防ぐ)
  releaseOcrWorker();
  try { cv.width = cv.height = 1; ocrCv.width = ocrCv.height = 1; } catch (e) {}
  toggle("scanWrap", false); toggle("scanCtrls", false); toggle("btnStart", true); toggle("btnStop", false); toggle("btnStopRow", false); toggle("btnTorch", false);
  document.body.classList.remove("scanningNow");   // カメラ中央表示を解除
  if (show && (acc.type || acc.vin || acc.plate || acc.engine)) { scanComplete = true; showResult(accResult(), { fromScan: true }); }
  else { toggle("mechaHero", true); toggle("scanProgress", false); toggle("scanActions", false); toggle("qrPhotoStatus", false); }   // キャンセル時はメカ君を戻し進捗・やり直しを閉じる
}
const setScanMsg = t => setText("scanMsg", t);

/* ライト切替 */
$("btnTorch").addEventListener("click", async () => {
  if (!liveStream) return;
  const track = liveStream.getVideoTracks()[0];
  const on = !track.__torch;
  try { await track.applyConstraints({ advanced: [{ torch: on }] }); track.__torch = on; $("btnTorch").style.opacity = on ? "1" : ".55"; } catch (e) {}
});

/* QR検出時 */
function onLiveQr(data) {
  if (!data || payloads.has(data)) return;   // 同じQRの再読は無視(進捗にならない)
  payloads.add(data);
  lastNewDataAt = Date.now();   // 新しいQRを取得 → 進捗あり(直後は少しZXingを休ませる)
  if (navigator.vibrate) navigator.vibrate(50);
  flashScan();   // 読み取れた瞬間に緑フラッシュ(見える化)
  mergeAcc(parsePayloads(payloads));
  afterScanUpdate("QR");
}
/* 文字(OCR)検出時。壁の模様・影などの誤検出を防ぐため、
   同じ値が2回連続で読めた項目だけを採用する(1回だけの値は捨てる)。QRは正確なので対象外。 */
let lastOcrCand = { type: null, vin: null, expiry: null };
function onLiveText(d) {
  const use = {};
  if (d.type && d.type === lastOcrCand.type) use.type = d.type;   // 前回と一致した型式のみ採用
  if (d.vin && d.vin === lastOcrCand.vin) use.vin = d.vin;        // 前回と一致した車台番号のみ採用
  // 「有効期間の満了する日」も券面に印字されている。誤読を入れないよう、型式・車台番号と同じく
  // 2回続けて同じ日付が読めた時だけ採用する。
  if (d.expiry && lastOcrCand.expiry && +d.expiry === +lastOcrCand.expiry) use.expiry = d.expiry;
  lastOcrCand = { type: d.type || null, vin: d.vin || null, expiry: d.expiry || null };
  if (!use.type && !use.vin && !use.expiry) return;               // 初回や不一致(ノイズ)は無視
  const sig = () => acc.type + "|" + acc.vin + "|" + acc.engine + "|" + (acc.expiry ? +acc.expiry : "");
  const before = sig();
  mergeAcc(use);
  if (sig() !== before) {
    if (navigator.vibrate) navigator.vibrate(40);
    flashScan();
    afterScanUpdate("文字");
  }
}
/* 読み取れた瞬間に緑フラッシュ(端末差に依存せず「今読めた」を明示) */
function flashScan() {
  const el = $("scanFlash"); if (!el) return;
  el.classList.remove("hit"); void el.offsetWidth; el.classList.add("hit");
}
let scanGrace = null;
/* サッと1パスで確定: 全項目そろえば即、車両を識別できれば短い猶予で残りを拾って確定 */
function finalizeScan() {
  if (scanOkPending) return;
  if (!acc.vin) return;   // 車台番号が無ければ「✓完了」を出さない(誤OK防止の最後の砦)
  scanOkPending = true; scanning = false;
  if (scanGrace) { clearTimeout(scanGrace); scanGrace = null; }
  setScanMsg("✓ 読み取り完了");
  toggle("scanOK", true);
  if (navigator.vibrate) navigator.vibrate([60, 40, 60]);
  setTimeout(() => { toggle("scanOK", false); scanOkPending = false; stopLiveScan(true); }, 550);  // OKをサッと見せて即表示
}
function afterScanUpdate(src) {
  updateScanProgress(acc);
  // 全項目そろえば即確定(両QRが1フレームに入れば一瞬)
  if (accComplete()) { finalizeScan(); return; }
  // 安定化: 確実な読取である「車台番号(コード2)」を基準に確定。型式だけの曖昧な状態では完了しない。
  if (acc.vin) {
    const c3 = hasCode3();
    setScanMsg(c3 ? "✓ 読み取り中… そのままかざしてください"
                  : "✓ 車台番号を読みました。有効期間は別のQRにあります。横にずらして残りのQRも写してください");
    // 車台番号が取れたら猶予を置いて残りQR(コード3=有効期間・初度登録・型式)も拾ってから確定する。
    // コード3がまだなら長めに待つ(500ミリ秒では実際には間に合わず、有効期間が毎回落ちていた)。
    // 新しい項目が読めるたびに待ち時間を数え直す。車台番号(コード2)を読んだ直後に打ち切ると、
    // 横にずらして残りのQRを読んでいる途中で終わってしまい、有効期間・型式が毎回落ちていた。
    if (scanGrace) clearTimeout(scanGrace);
    scanGrace = setTimeout(() => { scanGrace = null; if (scanning && acc.vin) finalizeScan(); }, c3 ? 500 : CODE3_WAIT_MS);
    return;
  }
  // 型式のみ(コード3先読み)の場合は、車台番号(コード2)を必須として待ち続ける。
  // ここで勝手に完了させない → 車台番号 未検出のまま「✓読み取り完了」を出さないため(誤OK防止)。
  if (acc.type) {
    setScanMsg("あと少し: 車台番号側のQR(横に並んだ別のQR)も写してください");
    return;
  }
  if (payloads.size) { setScanMsg("QR " + payloads.size + "個 読めました。横にずらして残りのQRも写してください"); return; }
  setScanMsg("QRを枠内に大きく写してください");
}

/* 解析のたびに見る範囲を変える。f=中央から切り出す割合(1=全面)、b=コントラスト強調するか。
   1種類の切り出し方だと、その切り方で読めないQRは何度やっても読めないままになる。 */
// band: 画面の中央の横長の帯(幅いっぱい・高さ4割)を元の解像度のまま読む。車検証のQRは横に4〜5個並ぶので、これが一番速い
//   (4K全面は1回に0.2〜2秒かかり、読んでいる間に車検証をずらすと取りこぼす。帯なら約1/3の画素数で済む)
// half: "L"/"R" は画面の左半分/右半分を元の解像度のまま切り出す。全面を縮小すると小さなQRがつぶれる
const QR_VIEWS = [{ band: 1 }, { f: 0.8, b: 0 }, { half: "L" }, { half: "R" }, { band: 1, b: 1 }, { f: 1, b: 0 }, { f: 0.55, b: 0 }, { f: 0.8, b: 1 }];
let lastScanProc = 0, nativeBusy = false, lastNewDataAt = 0;
async function scanTick() {
  if (!scanning) return;
  const ready = video.readyState >= 2 && video.videoWidth;
  // ① ネイティブ検出(BarcodeDetector=端末カメラと同じエンジン) → かざした瞬間に読める。
  //    一部端末でdetect()のPromiseが返らず固まる対策として700msでタイムアウト。
  //    ※nativeDetectorは殺さない(次フレームで再挑戦)。固まっても下の②ZXingが確実に拾う。
  // ネイティブ検出は毎フレーム全力で回す(精度最優先)。nativeBusyで多重起動は防いでおり負荷は増えない。
  if (ready && nativeDetector && !nativeBusy) {
    nativeBusy = true;
    Promise.race([
      nativeDetector.detect(video),
      new Promise((_, rej) => setTimeout(() => rej(0), 700)),
    ])
      .then(codes => { nativeSlow = 0; if (scanning && codes && codes.length) codes.forEach(c => onLiveQr(c.rawValue)); })
      .catch(e => {               // タイムアウト/失敗は無視(nativeは残す)。ただし4Kで連続して間に合わない時は解像度を下げる
        if (e === 0 && ++nativeSlow >= 4 && !camLowRes && !IS_IOS && video.videoWidth > 2600 && scanning) {
          camLowRes = true; nativeSlow = 0;
          openCamera(camList[camIdx] ? camList[camIdx].deviceId : null).catch(() => {});
        }
      })
      .finally(() => { nativeBusy = false; });
  }
  // ② ZXing/jsQR(重い同期解析)は保険。ネイティブが使える端末では「進捗が1.2秒止まった時だけ」に絞る。
  //    常時走らせるとメインスレッドを塞ぎ、スキャン開始直後に画面が固まるため。
  const zxWait = nativeDetector ? 350 : 250;   // ネイティブで読めない時は、強力な解読(wasm)をすぐ併走させる
  const zxThrottle = nativeDetector ? 350 : 200;
  if (ready && !tickBusy && Date.now() - lastScanProc >= zxThrottle && Date.now() - lastNewDataAt > zxWait) {
    lastScanProc = Date.now(); tickBusy = true; tickN++;
    const vw = video.videoWidth, vh = video.videoHeight;
    let pending = false;
    try {
      // 見る範囲を毎回ずらす: 全面 → 中央0.8 → 中央0.55、それぞれコントラスト強調の有無。
      //  ・全面 … 中央の正方形だけ見ていると左右が切り捨てられ、横に並ぶ2枚目を最初から見ていなかった
      //  ・中央寄り … 遠い・傾いたQRはアップにした方が読める
      //  ・コントラスト強調 … 薄い車検証・明るさムラ向け
      const V = QR_VIEWS[tickN % QR_VIEWS.length];
      let sx = 0, sy = 0, sw = vw, sh = vh;
      if (V.band) { sh = Math.floor(vh * 0.4); sy = (vh - sh) >> 1; }
      else if (V.half) { sw = vw >> 1; sx = V.half === "R" ? vw - sw : 0; }
      else if (V.f < 1) { const sq = Math.floor(Math.min(vw, vh) * V.f); sx = (vw - sq) >> 1; sy = (vh - sq) >> 1; sw = sh = sq; }
      // 小さいQRをつぶさないよう縮小は最小限。帯(1回目の見方)は4Kのまま読み、4〜5個が並んでいても一度に拾う(iOSはメモリ節約のため控えめ)
      const cap = IS_IOS ? 1600 : (V.band && !V.b ? 3840 : 2560), sc = Math.min(1, cap / Math.max(sw, sh));
      const w = Math.max(1, Math.round(sw * sc)), h = Math.max(1, Math.round(sh * sc));
      cv.width = w; cv.height = h;
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
      if (V.b) boostContrast(cv);
      // 強力な解読(wasm→2倍拡大→従来)。横に並んだ2枚も1フレームで両方拾える。非同期なので終わるまで次の解析は始めない
      pending = true;
      decodeStrongAll(cv, 6, true).then(list => { if (scanning) list.forEach(t => onLiveQr(t)); }).catch(() => {}).finally(() => { tickBusy = false; });
    } catch (e) {}
    if (!pending) tickBusy = false;
  }
  // ③ 券面OCR(型式・車台番号の印字補完): 約2.2秒に1回、別スレッドで
  // 券面OCRはメインスレッドで重い前処理(全画素ループ)を伴うため、
  // ①開始から5秒間は動かさない ②QRで既に確定できていれば動かさない → 開始直後の固まりを防ぐ
  if (ready && !accComplete() && Date.now() - scanStartAt > 5000 &&
      Date.now() - lastOcrAt > (IS_IOS ? 3500 : 2600) && !ocrBusy) {
    lastOcrAt = Date.now(); ocrBusy = true;
    const oc = grabOcrFrame(video.videoWidth, video.videoHeight);
    getOcrWorker().then(w => w.recognize(oc)).then(({ data }) => {
      if (!scanning) return;
      const d = extractFromOcrText(data.text || "");
      if (d.type || d.vin || d.expiry) onLiveText(d);   // 満了日だけ読めた回も渡す
    }).catch(() => {}).finally(() => { ocrBusy = false; });
  }
  scanRaf = requestAnimationFrame(scanTick);
}

/* ===== ライブOCR用: フレーム切り出し + 前処理(グレースケール+大津二値化) ===== */
const ocrCv = document.createElement("canvas"), ocrCtx = ocrCv.getContext("2d", { willReadFrequently: true });
let ocrWorker = null, ocrWorkerReady = null, ocrBusy = false, lastOcrAt = 0;
/* iOS(Safari)はBarcodeDetector非対応で常に重いZXing経路になり、タブのメモリ上限も厳しい。
   解析解像度を落とし、使い終わったOCRワーカーを解放して「画面が固まる」を防ぐ。 */
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
/* ライブスキャン終了時にTesseractワーカーを解放(常駐するとメモリを圧迫し続ける) */
function releaseOcrWorker() {
  const w = ocrWorker; ocrWorker = null; ocrWorkerReady = null; ocrBusy = false;
  if (w && w.terminate) { try { w.terminate(); } catch (e) {} }
}

function grabOcrFrame(vw, vh) {
  // 中央の横長帯(型式・車台番号の行が来やすい)を高解像度で取り、前処理して返す
  const sw = Math.floor(vw * 0.92), sh = Math.floor(vh * 0.55);
  const sx = (vw - sw) >> 1, sy = (vh - sh) >> 1;
  const targetW = IS_IOS ? 1100 : 1500, sc = targetW / sw;   // iOSはメモリ節約のため縮小
  ocrCv.width = targetW; ocrCv.height = Math.round(sh * sc);
  ocrCtx.drawImage(video, sx, sy, sw, sh, 0, 0, ocrCv.width, ocrCv.height);
  return preprocessOcr(ocrCv);
}
/* グレースケール + 大津の二値化(印字テキストのOCR精度を上げる) */
function preprocessOcr(srcCanvas) {
  const w = srcCanvas.width, h = srcCanvas.height;
  const id = srcCanvas.getContext("2d").getImageData(0, 0, w, h);
  const g = new Uint8ClampedArray(w * h), hist = new Array(256).fill(0);
  for (let i = 0, j = 0; i < id.data.length; i += 4, j++) {
    const y = (id.data[i] * 0.299 + id.data[i + 1] * 0.587 + id.data[i + 2] * 0.114) | 0;
    g[j] = y; hist[y]++;
  }
  const total = w * h; let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, maxVar = 0, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue; const wF = total - wB; if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
    if (v > maxVar) { maxVar = v; thr = t; }
  }
  const out = document.createElement("canvas"); out.width = w; out.height = h;
  const octx = out.getContext("2d"), oid = octx.createImageData(w, h);
  for (let j = 0, k = 0; j < g.length; j++, k += 4) {
    const v = g[j] > thr ? 255 : 0;
    oid.data[k] = oid.data[k + 1] = oid.data[k + 2] = v; oid.data[k + 3] = 255;
  }
  octx.putImageData(oid, 0, 0);
  return out;
}
function getOcrWorker() {
  if (ocrWorkerReady) return ocrWorkerReady;
  ocrWorkerReady = (async () => {
    await loadTesseract();
    const w = await Tesseract.createWorker("eng", 1); // 型式・車台番号は英数 → engが高精度
    try { await w.setParameters({ tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-", tessedit_pageseg_mode: "6" }); } catch (e) {}
    ocrWorker = w; return w;
  })();
  return ocrWorkerReady;
}

/* 写真フォールバック (カメラ不可端末用。1枚ずつ撮影して蓄積) */
$("qrPhotoIn").addEventListener("change", async e => {
  const file = e.target.files[0]; $("qrPhotoIn").value = "";
  if (!file) return;
  if (scanComplete) resetScan();
  toggle("qrPhotoStatus", true); $("qrPhotoStatus").textContent = "画像を解析中…";
  try {
    const before = payloads.size;
    (await decodePhotoQR(file)).forEach(c => payloads.add(c));
    const added = payloads.size - before;
    mergeAcc(parsePayloads(payloads));
    updateScanProgress(acc); toggle("scanActions", acc.type || acc.vin || acc.plate);
    if (accComplete()) { scanComplete = true; showResult(accResult(), { fromScan: true }); }
    else if (added === 0) $("qrPhotoStatus").innerHTML = "QRを検出できませんでした。1つのQRが<b>画面いっぱい</b>になるまで近づけて撮影してください。";
    else {
      const need = [!acc.vin && "車台番号", !hasCode3() && "有効期間・型式"].filter(Boolean).join("・");
      $("qrPhotoStatus").textContent = "✓ " + added + "件読取。続けて" + (need ? "「" + need + "」の" : "別の") + "QRを撮影してください。";
    }
  } catch (err) { $("qrPhotoStatus").textContent = "読み取りエラー: " + (err.message || err); }
});

/* 読み取り済み項目の進捗表示 */
function updateScanProgress(d) {
  const box = $("scanProgress");
  const qs = qrStatus(payloads);
  const qrLine = qs.n ? '<div class="progQR">QR ' + qs.n + '個 読み取り済み' + ((d.vin && hasCode3()) ? "" : ' — 残りのQRも写してください') + '</div>' : "";
  const items = [
    ["車台番号", d.vin], ["原動機型式", d.engine], ["登録番号", d.plate], ["指定・類別", formatKata(d.kataShitei)],
  ];
  box.innerHTML = qrLine + items.map(([label, val]) =>
    '<div class="progRow ' + (val ? "got" : "") + '">' +
    '<span class="progIco">' + (val ? "✓" : "○") + '</span>' +
    '<span class="progLabel">' + label + '</span>' +
    '<span class="progVal">' + (val ? esc(String(val)) : "未取得") + '</span></div>'
  ).join("");
  toggle("scanProgress", true);
}

function loadImageEl(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const im = new Image();
    im.onload = () => { URL.revokeObjectURL(url); res(im); };
    im.onerror = () => { URL.revokeObjectURL(url); rej(new Error("画像を読み込めませんでした")); };
    im.src = url;
  });
}

/* 1枚の写真からQRを抽出して配列で返す(純関数。グローバルは触らない) */
async function decodePhotoQR(file) {
  const out = new Set();
  // ① ネイティブ検出 (Android Chrome): 1枚で複数QRを一度に取得。2枚読めたらそれで終わり。
  //    1枚だけ読めた時は、もう1枚(車検証はQRが2枚並ぶ)を探して下の解読でも続けて読み、合わせる。
  if (nativeDetector) {
    try {
      const bmp = await createImageBitmap(file);
      const codes = await nativeDetector.detect(bmp);
      if (bmp.close) bmp.close();
      codes.forEach(c => { if (c.rawValue) out.add(c.rawValue); });
      if (out.size >= 2) return [...out];
    } catch (e) {}
  }
  await ensureZxWasm();   // 強力な解読(ZXing-C++)を使う。使えなければ従来の解読に戻る
  // ② 複数QRが1枚に並ぶと全体スキャンは失敗しやすいため、
  //    タイル分割して各領域を個別に読む
  const img = await loadImageEl(file);
  const W = img.width, H = img.height;
  // スキャン対象領域: 全体 + 3x2のオーバーラップタイル + 左右半分(QRが横一列の車検証向け)
  const regions = [[0, 0, W, H], [0, 0, W / 2, H], [W / 2, 0, W / 2, H]];
  const cols = 3, rows = 2, ov = 0.5;
  const tw = W / cols, th = H / rows;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const sx = Math.max(0, c * tw - tw * ov * 0.5);
    const sy = Math.max(0, r * th - th * ov * 0.5);
    regions.push([sx, sy, Math.min(W - sx, tw * (1 + ov)), Math.min(H - sy, th * (1 + ov))]);
  }
  const cap = zxw ? 2400 : 1400;   // 写真は一度きりなので、wasmが使える時は高解像度のまま読む
  for (const [sx, sy, sw, sh] of regions) {
    const sc = Math.min(1, cap / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * sc)), h = Math.max(1, Math.round(sh * sc));
    cv.width = w; cv.height = h;
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, h);
    (await decodeStrongAll(cv, 6, true)).forEach(t => out.add(t));   // 1タイルに何枚写っていても拾う
  }
  return [...out];
}

/* ネイティブQR検出器 (Android Chrome等。jsQRより高速・高精度) */
let nativeDetector = null;
if ("BarcodeDetector" in window) {
  try { nativeDetector = new BarcodeDetector({ formats: ["qr_code"] }); } catch (e) { nativeDetector = null; }
}

/* ===== QR生データをAIに渡して項目分け(端末パーサーで埋まらない時の確実な手段) ===== */
function buildQrParsePrompt(rawList) {
  return [
    "あなたは日本の自動車検査証(車検証)の二次元コード(QRコード)を解析する専門家です。",
    "以下はスマホで読み取った車検証QRコードの生データ(複数のQRを行ごとに記載、フィールドは「/」区切り)です。",
    "車検証の二次元コード仕様(二次元コード2: バージョン/登録番号/標板コード/車台番号/原動機型式/帳票種別。二次元コード3: バージョン/打刻位置/型式指定番号類別区分番号/有効期間満了日(YYMMDD)/初度登録年月(YYMM)/型式/以降に軸重・騒音・燃料種別等)を踏まえ、各データを正しい項目に振り分けてください。",
    "重要(配置ミス防止): kataShitei(型式指定番号・類別区分番号)は『型式指定番号(最大5桁)＋類別区分番号(最大4桁)』を連結した数字で、現行車は9桁・旧車は7桁になる。大型車・特装車・輸入車には存在しない(その場合はnull)。原動機型式や帳票種別の数字をkataShiteiに入れないこと。車台番号は英数字＋ハイフン、原動機型式は短い英数字、登録番号は地名(漢字)を含むことで区別する。各値を取り違えないよう、桁数と文字種で必ず検証すること。",
    "999999や9999は未設定を意味します。日付は西暦に変換(満了日・初度登録年月の下2桁年は20xxと解釈)。",
    "出力は厳密なJSONのみ(前後に文章やコードフェンス不要)。キーは以下、該当データが無ければnull:",
    '{"type":型式, "vin":車台番号, "engine":原動機型式, "plate":登録番号, "kataShitei":型式指定番号類別区分番号(数字のみ連結), "expiry":有効期間満了日(YYYY-MM-DD), "firstRegYear":初度登録の西暦年(数値), "firstRegMonth":初度登録の月(数値), "fuel":燃料種別}',
    "",
    "■QR生データ:",
    ...rawList.map((p, i) => (i + 1) + ": " + p),
  ].join("\n");
}
/* AI応答からJSONを取り出す。コードフェンス付き・文字列内の生の改行・末尾カンマ・途中で切れたJSONも救済する。
   戻り値 { obj, partial }  partial=true は途中で切れたものを閉じて救済した(内容が欠けている可能性がある)。 */
function extractJsonInfo(text) {
  if (!text) return { obj: null, partial: false };
  const t = String(text).replace(/```json/gi, "").replace(/```/g, "").trim();
  const s = t.indexOf("{");
  if (s < 0) return { obj: null, partial: false };
  const e = t.lastIndexOf("}");
  if (e > s) { try { return { obj: JSON.parse(t.slice(s, e + 1)), partial: false }; } catch (err) {} }
  return repairJsonText(t.slice(s));
}
function extractJson(text) { return extractJsonInfo(text).obj; }
/* 崩れた/途中で切れたJSON文字列を修復してパースする(文字列内の改行をエスケープ・末尾カンマ除去・開いた括弧を閉じる)。 */
function repairJsonText(src) {
  let out = "", inStr = false, esc = false;
  const stack = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inStr) {
      if (esc) { out += c; esc = false; }
      else if (c === "\\") { out += c; esc = true; }
      else if (c === '"') { out += c; inStr = false; }
      else if (c === "\n") out += "\\n";
      else if (c === "\t") out += "\\t";
      else if (c !== "\r") out += c;
      continue;
    }
    if (c === '"') { inStr = true; out += c; }
    else if (c === "{" || c === "[") { stack.push(c === "{" ? "}" : "]"); out += c; }
    else if (c === "}" || c === "]") {
      out = out.replace(/,\s*$/, "");
      stack.pop(); out += c;
      if (!stack.length) {   // トップレベルが閉じた=完結(後ろの余計な文字は無視)
        try { return { obj: JSON.parse(out), partial: false }; } catch (err) { return { obj: null, partial: false }; }
      }
    }
    else out += c;
  }
  // ここに来た=途中で切れている。開いた文字列・括弧を閉じ、半端な末尾(キーだけ/カンマ/途中の値)を順に削って救済する。
  let cur = out;
  if (esc) cur = cur.slice(0, -1);
  if (inStr) cur += '"';
  const close = x => x + stack.slice().reverse().join("");
  const trims = [
    x => x,
    x => x.replace(/\s+$/, "").replace(/,$/, ""),
    x => x.replace(/\s+$/, "").replace(/(-?[\d.eE+]+|t(?:r(?:ue?)?)?|f(?:a(?:l(?:se?)?)?)?|n(?:u(?:ll?)?)?)$/, "").replace(/\s+$/, "").replace(/,$/, ""),
    x => x.replace(/,?\s*"(?:[^"\\]|\\.)*"\s*:\s*$/, ""),
    x => x.replace(/,?\s*"(?:[^"\\]|\\.)*"\s*$/, ""),
  ];
  for (const f of trims) {
    cur = f(cur);
    try {
      const o = JSON.parse(close(cur));
      if (o && typeof o === "object") return { obj: o, partial: true };
    } catch (err) {}
  }
  return { obj: null, partial: true };
}
/* 修理AIの応答 → 表示用オブジェクト */
function looksLikeJsonText(str) { return /^\s*(```\s*json|\{\s*")/i.test(String(str || "")); }
function parseRepairText(text) {
  const info = extractJsonInfo(text);
  let obj = cleanCiteDeep(info.obj), partial = info.partial;   // 検索グラウンディングの引用マーカーを全項目から除去
  // 過去に生JSONのまま answer に保存された回答も、中身を展開して整形表示する
  if (obj && !obj.isWork && typeof obj.answer === "string" && looksLikeJsonText(obj.answer)) {
    const inner = extractJsonInfo(obj.answer);
    if (inner.obj) { obj = cleanCiteDeep(inner.obj); partial = inner.partial; }
  }
  return { obj, partial };
}
/* 修理の回答を、届いたところから順に表示する。JSONが途中でも、読める項目だけ先に描く。
   (取り付け位置 → 所要時間 → 部品 → 工具 → 手順 … の順に埋まっていく) */
function onRepairChunk(box, q, stopTimer) {
  let last = 0, score = 0;
  const sc = o => (o.location ? 1 : 0) + (o.time ? 1 : 0) + (o.torque ? 1 : 0) +
    ((o.order || []).length) + ((o.specialTools || []).length) + ((o.steps || []).length);
  return (acc, done) => {
    if (done) return;                      // 完了後は呼び出し側が最終描画する
    if (Date.now() - last < 700) return;   // 描き直しは0.7秒おき
    try {
      const p = parseRepairText(acc);
      if (!p.obj) return;
      const n = sc(p.obj);
      if (n <= score) return;              // 中身が増えていなければ描き直さない
      score = n; last = Date.now();
      if (stopTimer) { try { stopTimer(); } catch (e) {} }
      renderRepairResult(box, p.obj, acc, q);
    } catch (e) {}
  };
}
/* 修理の結果を描画し、保存用オブジェクトを返す(描画できなかった時は null)。生のJSONは画面に出さない。 */
function renderRepairResult(box, obj, text, q) {
  const hasBody = o => o.location || (Array.isArray(o.order) && o.order.length) || (Array.isArray(o.steps) && o.steps.length);
  if (obj && obj.isWork && hasBody(obj)) { renderRepairAnswer(box, obj, q); return obj; }
  if (obj && obj.answer) { renderAiAnswer(box, String(obj.answer)); return obj; }
  if (obj && obj.isWork) { renderRepairAnswer(box, obj, q); return obj; }
  if (looksLikeJsonText(text)) {
    box.innerHTML = '<div class="ai-p">⚠ メカ君の回答の形式が崩れて表示できませんでした。お手数ですが、もう一度聞き直してください。</div>';
    return null;
  }
  renderAiAnswer(box, text);
  return { answer: text };
}
function applyAiQr(o) {
  const d = {};
  if (o.type) d.type = String(o.type).toUpperCase().trim();
  if (o.vin) d.vin = String(o.vin).toUpperCase().trim();
  if (o.engine) d.engine = String(o.engine).toUpperCase().trim();
  if (o.plate && isValidPlate(o.plate)) d.plate = String(o.plate).trim();
  if (o.kataShitei) d.kataShitei = String(o.kataShitei).replace(/[^0-9]/g, "");
  if (o.expiry) { const dt = new Date(o.expiry); if (!isNaN(dt.getTime())) d.expiry = dt; }
  if (o.firstRegYear && o.firstRegMonth) { const y = +o.firstRegYear, m = +o.firstRegMonth; if (y > 1980 && m >= 1 && m <= 12) d.firstReg = { year: y, month: m }; }
  mergeAcc(d);              // 未取得の項目だけ埋める(既存の正しい値は保持)
  showResult(accResult(), { fromScan: true, noAutoAi: true });  // AI補完も履歴保存。再度の自動AI解析は起動しない(ループ/画面のガタつき防止)
}
/* ===== 写真(車検証)をAI Vision(メカ君)で直接読み取る = 最高精度のフォールバック =====
   QRが読めない/印字が擦れている車検証でも、画像を理解して各項目を構造化抽出する。 */
function buildPhotoReadPrompt() {
  return [
    "あなたは日本の自動車の車両情報を写真から読み取る精密OCRエンジンです。",
    "添付は整備士が現場で撮影した写真で、次のいずれかです: (1)車検証(紙/電子車検証の閲覧アプリ画面) (2)車体のコーションプレート/コーションラベル(金属やシールの銘板。型式・車台番号・原動機型式・型式指定/類別番号等が刻印) (3)整備管理システムやFAINES等のパソコン画面 (4)その他 車両情報が写ったもの。",
    "どの種類の写真でも、写っている車両情報を最大限読み取ること。『車検証ではないから』と読み取りを諦めない。コーションプレートには登録番号や使用者は無いことが多い→その場合はnullでよい。",
    "重要(取り違え防止・桁数と文字種で必ず検証すること):",
    "・型式(type): 排出ガス等の識別記号+ハイフン+英数字。例 3BA-GK5 / 2PG-FW74HZ。",
    "・車台番号(vin): 英数字(+ハイフン)。例 GK5-1234567 / FW74HZ-510123。",
    "・原動機の型式(engine): 短い英数字。例 L15B / N04C / 2NR。",
    "・登録番号(plate): 地名(漢字)+分類番号+ひらがな+一連番号。例 品川 500 あ 12-34。地名を必ず含める。",
    "・kataShitei: 『型式指定番号(最大5桁)＋類別区分番号(最大4桁)』の連結数字。現行車は9桁/旧車は7桁。大型・特装・輸入車には無い(null)。原動機型式や帳票番号を入れない。",
    "読み取れない項目はnull。推測や9999等のダミーで埋めない。英数字は半角・大文字。日付は西暦。",
    "出力は厳密なJSONのみ(前後に文章・コードフェンス不要)。キーは以下:",
    '{"type":型式, "vin":車台番号, "engine":原動機型式, "plate":登録番号, "kataShitei":型式指定番号類別区分番号(数字のみ連結), "expiry":有効期間満了日(YYYY-MM-DD), "firstRegYear":初度登録の西暦年(数値), "firstRegMonth":初度登録の月(数値), "name":使用者の氏名又は名称, "model":車名(メーカー)}',
  ].join("\n");
}
/* 画像を長辺maxDimまで縮小しJPEG base64化(通信量削減・AI精度は維持) */
async function fileToJpegBase64(file, maxDim, quality) {
  try {
    const img = await loadImageEl(file);
    let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    const sc = Math.min(1, (maxDim || 1800) / Math.max(w, h));
    w = Math.max(1, Math.round(w * sc)); h = Math.max(1, Math.round(h * sc));
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    c.getContext("2d").drawImage(img, 0, 0, w, h);
    const durl = c.toDataURL("image/jpeg", quality || 0.85);
    const i = durl.indexOf("base64,");
    return i >= 0 ? durl.slice(i + 7) : durl.slice(durl.indexOf(",") + 1);
  } catch (e) { return await fileToBase64(file); }   // 変換失敗時は原本を送る
}
async function readShakenPhotoAI(file) {
  const data = await fileToJpegBase64(file, 1800, 0.85);
  const r = await geminiAskMedia(buildPhotoReadPrompt(), [{ mimeType: "image/jpeg", data }], { paidScan: true });   // 車検証画像は個人情報が写り得るため必ず有料キーで(学習防止)
  const obj = extractJson(r.text);
  if (!obj) throw new Error("AIの応答を解釈できませんでした");
  return obj;
}
let aiQrDone = false;   // 同じ読取で二重解析しない
async function runAiQrParse(fromAuto) {
  stopFieldMic();
  if (!aiOK()) {
    if (fromAuto) return;   // 自動時はキー未設定なら静かに何もしない(ボタンで手動可)
    uiAlert("QRのAI解析には無料のGemini APIキーの設定が必要です（設定タブ）。");
    switchView("settings"); return;
  }
  const raw = (current.qrRaw && current.qrRaw.length) ? current.qrRaw : [...payloads];
  if (!raw.length) { if (!fromAuto) { toggle("aiQrStatus", true); $("aiQrStatus").textContent = "QRの生データがありません(QRを読み取ってからお試しください)。"; } return; }
  aiQrDone = true;
  toggle("aiQrParse", true); toggle("aiQrStatus", true); $("aiQrStatus").textContent = "🔧 メカ君がQRデータを項目分け中…";
  setBtnLoading($("btnAiQr"), true, "メカ君が解析中…");
  try {
    const r = await geminiAsk(buildQrParsePrompt(raw), { mode: "flash" });   // 構造抽出はflashで高速
    const obj = extractJson(r.text);
    if (!obj) throw new Error("AIの応答を解釈できませんでした。もう一度お試しください。");
    applyAiQr(obj);
    const lines = [];
    if (obj.type) lines.push("型式: " + obj.type);
    if (obj.engine) lines.push("原動機型式: " + obj.engine);
    if (obj.vin) lines.push("車台番号: " + obj.vin);
    if (obj.plate) lines.push("登録番号: " + obj.plate);
    if (obj.kataShitei) lines.push("指定-類別: " + obj.kataShitei);
    if (obj.expiry) lines.push("有効期限: " + obj.expiry);
    if (obj.firstRegYear && obj.firstRegMonth) lines.push("初度登録: " + obj.firstRegYear + "年" + obj.firstRegMonth + "月");
    if (obj.fuel) lines.push("燃料: " + obj.fuel);
    const head = r.model === "cache" ? "🔧 前回のメカ君の解析結果を再利用しました" : "🔧 メカ君がQRを自動解析しました";
    toggle("aiQrParse", true); toggle("aiQrStatus", true);
    $("aiQrStatus").style.whiteSpace = "pre-wrap";
    $("aiQrStatus").textContent = head + "\n" + (lines.length ? "メカ君が読み取った内容:\n・" + lines.join("\n・") : "QRから抽出できる項目がありませんでした。");
  } catch (e) {
    aiQrDone = false;   // 失敗時は再試行できるように
    if (e.message !== "__cancelled__") { toggle("aiQrParse", true); toggle("aiQrStatus", true); $("aiQrStatus").textContent = "⚠ " + (e.message || e); }
  } finally {
    setBtnLoading($("btnAiQr"), false);
  }
}
$("btnAiQr").addEventListener("click", () => runAiQrParse(false));

/* ---- 手動入力 (複数項目) ---- */
$("btnManual").addEventListener("click", () => {
  const uc = id => $(id).value.trim().toUpperCase();
  const type = uc("manualType"), engine = uc("manualEngine"), vin = uc("manualVin");
  const plate = $("manualPlate").value.trim();
  const user = $("manualUser").value.trim();
  if (!type && !vin && !plate && !engine) { uiAlert("いずれか1項目以上を入力してください。"); return; }
  const d = { type: type || null, engine: engine || null, vin: vin || null, plate: plate || null,
    raw: [type, engine, vin, plate].filter(Boolean) };
  showResult(d, { fromScan: true });
  if (user) saveUserName(user);
  setText("rUser", user || "—");
});

/* =========================================================
   OCRフォールバック (Tesseract.js / Google Vision)
   ========================================================= */
const ocrIn = $("ocrIn");
const _btnOcr = $("btnOcr"); if (_btnOcr) _btnOcr.addEventListener("click", () => ocrIn.click());
ocrIn.addEventListener("change", async e => {
  const file = e.target.files[0]; if (!file) return;
  ocrIn.value = "";
  toggle("ocrBox", true);
  $("ocrPreview").src = URL.createObjectURL(file);
  // 既に車両を表示中に写真スキャンする場合、その車両を引き継いで“同じ車”として追記する
  // (車台番号を写真で取り切れなくても別レコード化・履歴欠落・入庫未記録を防ぐ)
  const keep = (current && (current.type || current.vin || current.plate || current.kataShitei)) ? current : null;
  if (scanComplete) resetScan();
  if (keep) mergeAcc({ type: keep.type, vin: keep.vin, engine: keep.engine, plate: keep.plate, kataShitei: keep.kataShitei, rid: keep.rid });
  // ① AI Vision(メカ君)が使えるなら、写真から全項目を高精度で直接読み取る(最優先)
  if (aiOK()) {
    $("ocrStatus").innerHTML = '<img src="img/kangae.png" class="btnMecha spin" alt=""> メカ君が車検証を読み取り中…（高精度）';
    try {
      const obj = await readShakenPhotoAI(file);
      if (obj && (obj.type || obj.vin || obj.plate || obj.engine || obj.kataShitei)) {
        applyAiQr(obj);   // 既存の項目マージ＋結果表示を再利用(型式/車台/原動機/登録番号/指定類別/有効期限/初度登録)
        if (obj.name) { try { const nm = String(obj.name).trim(); if (nm) { saveUserName(nm); setText("rUser", nm); } } catch (_) {} }
        const parts = [acc.type, acc.vin].filter(Boolean).join(" / ");
        $("ocrStatus").innerHTML = "✓ メカ君が読み取りました（" + (parts || "各項目") + "）。誤りがあれば各項目をタップして修正できます。";
        return;
      }
      $("ocrStatus").innerHTML = "AIが項目を特定できませんでした。通常OCRで再挑戦します…";
    } catch (err) {
      $("ocrStatus").innerHTML = "AI読み取りに失敗（" + (err.message || err) + "）→ 通常OCRに切替…";
    }
  }
  // ② フォールバック: OCR(Cloud Vision / 無料Tesseract) + 正規表現抽出
  try {
    if (!aiOK()) $("ocrStatus").innerHTML = "OCR を準備中…(初回はモデル取得に少し時間がかかります)";
    const text = await ocrTesseract(file);
    const d = extractFromOcrText(text);
    // 型式・車台番号だけでなく、Visionが読めた項目はすべて取り込む(既に入っている正しい値は上書きしない)
    mergeAcc({ type: d.type, vin: d.vin, engine: d.engine, plate: d.plate, kataShitei: d.kataShitei, expiry: d.expiry, firstReg: d.firstReg, raw: d.rawCandidates });
    if (d.name) { try { saveUserName(d.name); setText("rUser", d.name); } catch (_) {} }
    if (acc.type || acc.vin || acc.plate) {
      const got = [acc.type && "型式", acc.vin && "車台番号", acc.engine && "原動機", acc.plate && "登録番号",
        acc.kataShitei && "指定類別", acc.expiry && "有効期限", acc.firstReg && "初度登録"].filter(Boolean).join("・");
      $("ocrStatus").innerHTML = "✓ OCR完了（" + (got || "各項目") + "）。<b>" + (acc.type || "型式未検出") + "</b> / " + (acc.vin || "車台番号未検出") + " — 誤りがあればRAWチップから修正してください。";
      scanComplete = true;
      showResult(accResult(), { fromScan: true });
    } else {
      $("ocrStatus").innerHTML = "型式・車台番号を特定できませんでした。下のRAW候補チップから手動割り当てするか、より大きく鮮明に撮影してください。";
      if (d.rawCandidates.length) showResult({ type: null, vin: null, plate: null, raw: d.rawCandidates }, { fromScan: false });
    }
  } catch (err) {
    $("ocrStatus").textContent = "OCRエラー: " + (err.message || err);
  }
});

let tesseractReady = null;
function loadTesseract() {
  if (tesseractReady) return tesseractReady;
  tesseractReady = new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/5.1.1/tesseract.min.js";
    s.onload = res; s.onerror = () => rej(new Error("Tesseract.jsの読み込みに失敗(要ネット接続)"));
    document.head.appendChild(s);
  });
  return tesseractReady;
}
/* OCR入口: 高精度OCR(Cloud Vision)がON+キー設定済みならVision、無ければ無料Tesseract */
function visionEnabled() {
  if (localStorage.getItem("ss_usevision") === "1" && !!localStorage.getItem("ss_visionkey")) return true;
  return !!(window.Cloud && window.Cloud.aiReady && window.Cloud.aiReady());   // 契約店舗はサーバー経由で高精度OCR
}
async function ocrCloudVision(file) {
  const key = localStorage.getItem("ss_visionkey");
  const data = await fileToBase64(file);
  // ローカル鍵が無くても契約中の店舗はサーバー(visionOcr)経由でOCR
  if (!key && window.Cloud && window.Cloud.aiReady && window.Cloud.aiReady()) {
    const d = await window.Cloud.callFn("visionOcr", { imageBase64: data });
    return (d && d.text) || "";
  }
  if (!key) throw new Error("Cloud Vision APIキー未設定");
  const res = await fetch("https://vision.googleapis.com/v1/images:annotate?key=" + encodeURIComponent(key), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [{ image: { content: data }, features: [{ type: "DOCUMENT_TEXT_DETECTION" }] }] })
  });
  if (!res.ok) throw new Error("Cloud Vision APIエラー (" + res.status + ")");
  const j = await res.json();
  const r = j.responses && j.responses[0];
  if (r && r.error) throw new Error(r.error.message || "Cloud Visionエラー");
  return (r && r.fullTextAnnotation && r.fullTextAnnotation.text) || "";
}
async function ocrTesseract(file, statusId = "ocrStatus") {
  if (visionEnabled()) {
    try {
      if ($(statusId)) $(statusId).textContent = "高精度OCR（Cloud Vision）で解析中…";
      const t = await ocrCloudVision(file);
      if (t) return t;
    } catch (e) {
      if ($(statusId)) $(statusId).textContent = "Cloud Vision失敗→無料OCRに切替（" + (e.message || e) + "）…";
    }
  }
  await loadTesseract();
  // 前処理: 拡大+二値化で印字の認識精度を上げる
  let target = file;
  try {
    const img = await loadImageEl(file);
    const tw = Math.min(2200, Math.max(1400, img.width)), sc = tw / img.width;
    const tmp = document.createElement("canvas"); tmp.width = tw; tmp.height = Math.round(img.height * sc);
    tmp.getContext("2d").drawImage(img, 0, 0, tmp.width, tmp.height);
    target = preprocessOcr(tmp);
  } catch (e) {}
  const worker = await Tesseract.createWorker("jpn", 1, {
    logger: m => {
      if (m.status === "recognizing text" && $(statusId))
        $(statusId).textContent = "文字認識中… " + Math.round(m.progress * 100) + "%";
    }
  });
  const { data } = await worker.recognize(target);
  await worker.terminate();
  return data.text || "";
}
/* 「令和8年3月15日」等の和暦(西暦混在も可)を {y,m,d} に。日が無ければ d=0。読めなければ null。
   車検証の日付は和暦で印字されるが、Cloud VisionはそのままJSTの文字列として起こすためここで西暦に直す。 */
function warekiYmd(s) {
  if (!s) return null;
  const m = String(s).replace(/\s+/g, "").match(/(令和|平成|昭和|R|H|S)?([0-9]{1,4})年([0-9]{1,2})月(?:([0-9]{1,2})日)?/);
  if (!m) return null;
  const era = m[1] || "", n = +m[2], mo = +m[3], d = m[4] ? +m[4] : 0;
  let y = n;
  if (era === "令和" || era === "R") y = 2018 + n;
  else if (era === "平成" || era === "H") y = 1988 + n;
  else if (era === "昭和" || era === "S") y = 1925 + n;
  else if (n < 1900) y = 2018 + n;                       // 元号が欠けて数字だけ拾えた時は現行(令和)とみなす
  if (y < 1950 || y > 2100 || mo < 1 || mo > 12) return null;
  if (d && (d < 1 || d > 31)) return null;
  return { y: y, m: mo, d: d };
}
/* OCRテキスト(Cloud Vision / Tesseract)から車検証の各項目を抜き出す。
   Visionは車検証の全文をほぼ正確に文字起こしできるので、型式・車台番号だけでなく
   原動機型式・登録番号・指定類別・有効期限・初度登録・使用者まで拾う。
   → AI読み取り(メカ君)が使えない時でも、この経路だけで車両を特定できる。 */
function extractFromOcrText(text) {
  const norm = zen2han(text).toUpperCase();
  const lines = norm.split(/\n+/).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const flat = lines.join(" ");                                        // ラベルと値が改行で分かれていても拾えるよう1本につなぐ
  const code = flat.replace(/[‐−－ー]/g, "-");       // 型式・車台番号のハイフン類は半角に寄せる(氏名の長音は壊さないよう別文字列で保持)
  const pick = (src, re) => { const m = src.match(re); return m ? m[1].trim() : null; };
  let type = null, vin = null;
  const rawCandidates = [];
  // ラベル付き行を最優先 (「型式 2PG-FW74HZ」「車台番号 FW74HZ-510123」)
  for (const l of lines) {
    let m;
    if (!vin && (m = l.match(/車台番号\s*[:：]?\s*([A-Z0-9\-\[\]]{5,23})/))) vin = m[1];
    if (!type && (m = l.match(/(?<!原動機の?)型式\s*[:：]?\s*([0-9A-Z]{2,4}-[A-Z][A-Z0-9]{2,8}|[A-Z]{1,4}[0-9]{1,3}[A-Z0-9]{0,4})/))) type = m[1];
  }
  // 行で取れなければ、改行をまたいだ並び(ラベルと値が別行)でも拾う
  if (!vin) vin = pick(code, /車台番号\s*[:：]?\s*([A-Z0-9][A-Z0-9\-\[\]]{4,22})/);
  if (!type) type = pick(code, /(?<!原動機の)(?<!原動機)型式(?!指定)\s*[:：]?\s*([0-9A-Z]{2,4}-[A-Z][A-Z0-9]{2,8})/);
  // 原動機の型式 (例 L15B / N04C / 2NR-FKE)
  const engine = pick(code, /原動機の?型式\s*[:：]?\s*([A-Z0-9][A-Z0-9\-]{1,11})/);
  // 登録番号 (例 品川 500 あ 12-34)。地名を含まないものはmergeAcc側でも弾かれる
  const plate = pick(code, /(?:自動車登録番号又は車両番号|自動車登録番号|登録番号|車両番号)\s*[:：]?\s*([一-龥]{1,5}\s*[0-9]{1,3}\s*[ぁ-んァ-ヶ]\s*[0-9]{1,4}(?:-[0-9]{1,4})?)/);
  // 型式指定番号(最大5桁)＋類別区分番号(最大4桁)の連結。ラベルが並記の車検証にも対応
  let kataShitei = pick(code, /型式指定番号\s*[・･\/]?\s*類別区分番号\s*[:：]?\s*([0-9]{1,5}\s+[0-9]{1,4})/);
  if (kataShitei) kataShitei = kataShitei.replace(/\s+/g, "");
  if (!kataShitei) {
    const a = pick(code, /型式指定番号\s*[:：]?\s*([0-9]{1,5})/), b = pick(code, /類別区分番号\s*[:：]?\s*([0-9]{1,4})/);
    if (a && b) kataShitei = a + b;
  }
  // 有効期間の満了する日 → Date
  let expiry = null;
  const exd = warekiYmd(pick(flat, /有効期間の?満了する日\s*[:：]?\s*((?:令和|平成|昭和|R|H|S)?\s*[0-9]{1,4}\s*年\s*[0-9]{1,2}\s*月\s*[0-9]{1,2}\s*日)/));
  if (exd && exd.d) expiry = new Date(exd.y, exd.m - 1, exd.d);
  // 初度登録年月 → {year, month}
  let firstReg = null;
  const frd = warekiYmd(pick(flat, /初度登録年月\s*[:：]?\s*((?:令和|平成|昭和|R|H|S)?\s*[0-9]{1,4}\s*年\s*[0-9]{1,2}\s*月)/));
  if (frd && frd.y > 1980) firstReg = { year: frd.y, month: frd.m };
  // 使用者の氏名又は名称(次のラベルの手前まで)。日本語を含まない拾い方はノイズとして捨てる
  let name = pick(flat, /使用者の氏名又は名称\s*[:：]?\s*(.{1,40}?)\s*(?:使用者の住所|使用の本拠|所有者|車名|型式|初度登録|車台番号|$)/);
  if (name && !/[぀-ヿ㐀-鿿]/.test(name)) name = null;
  // パターン抽出 (フォールバック + RAW候補)
  const tokens = norm.match(/[A-Z0-9\-\[\]]{4,23}/g) || [];
  for (const t of [...new Set(tokens)]) {
    if (/^[A-Z0-9]{2,8}-[0-9]{5,8}$/.test(t)) { if (!vin) vin = t; rawCandidates.push(t); }
    else if (/^[0-9A-Z]{2,4}-[A-Z][A-Z0-9]{2,8}$/.test(t) && !/^[0-9]+$/.test(t.split("-")[1])) { if (!type) type = t; rawCandidates.push(t); }
    else if (/^[A-Z]{2,4}[0-9]{2,3}[A-Z0-9]{0,4}$/.test(t) && t.length <= 9) rawCandidates.push(t);
  }
  if (engine) rawCandidates.unshift(engine);
  if (type) rawCandidates.unshift(type);
  if (vin) rawCandidates.unshift(vin);
  return { type, vin, engine, plate, kataShitei, expiry, firstReg, name, rawCandidates: [...new Set(rawCandidates)].slice(0, 24) };
}

/* =========================================================
   結果表示
   ========================================================= */
let current = { type: null, vin: null, plate: null, raw: [] };

/* フォールバック手段の表示切替 (普段はリンクのみ) */
function foldEntryAreas() { toggle("ocrArea", false); toggle("manualArea", false); toggle("plateArea", false); }
$("lnkShowOcr").addEventListener("click", () => {
  if (typeof scanning !== "undefined" && scanning) stopLiveScan(false);   // QRモードを止める(起動したまま残らないように)
  toggle("scanProgress", false); toggle("scanActions", false);            // 未取得・やり直しを閉じる
  foldEntryAreas(); toggle("lastVehicle", false); toggle("ocrArea", true); ocrIn.click();
});
{ const lm = $("lnkShowManual"); if (lm) lm.addEventListener("click", () => {
  if (!$("manualArea").classList.contains("hidden")) { toggle("manualArea", false); return; }   // 再タップで閉じる
  foldEntryAreas(); toggle("lastVehicle", false); toggle("manualArea", true); $("manualType").focus();
}); }
$("lnkShowPlate").addEventListener("click", () => {
  if (!$("plateArea").classList.contains("hidden")) { toggle("plateArea", false); try { renderHomeIntake(); } catch (e) {} return; }   // 再タップで閉じる→入庫状況ボードを復帰
  foldEntryAreas(); toggle("lastVehicle", false); toggle("plateArea", true); renderPlateSearch();
  try { renderHomeIntake(); } catch (e) {}   // 車両検索を開いたら入庫状況ボードを閉じる
});

/* ナンバー検索 (使用者名でも引ける・部分一致) */
function renderPlateSearch() {
  const q = normPlate($("plateSearch").value);
  const qRaw = $("plateSearch").value.trim();
  const box = $("plateResults"); box.innerHTML = "";
  const hist = dedupeHistoryStore().filter(h => h.plate || h.name || h.model || h.type);
  if (!hist.length) { box.innerHTML = '<div class="empty">保存済みの車両がまだありません。<br>スキャンするとナンバーが自動保存されます。</div>'; return; }
  const matches = (q || qRaw)
    ? hist.filter(h =>
        (h.plate && normPlate(h.plate).includes(q)) ||
        (qRaw && h.name && h.name.includes(qRaw)) ||
        (qRaw && h.model && h.model.includes(qRaw)) ||
        (qRaw && h.type && h.type.toUpperCase().includes(qRaw.toUpperCase())))
    : hist.slice(0, 10);
  if (!matches.length) { box.innerHTML = '<div class="empty">一致する車両がありません。</div>'; return; }
  matches.slice(0, 20).forEach(h => {
    const div = document.createElement("div"); div.className = "histItem";
    const main = document.createElement("div"); main.className = "hMain";
    main.innerHTML = '<div class="hType">' + esc(dispText(h.plate) || "ナンバー未登録") + (h.name ? ' <span style="font-weight:400">／ ' + esc(dispText(h.name)) + '</span>' : '') + '</div>' +
      '<div class="hSub">' + esc(dispText(h.model || h.type) || "型式不明") + " ・ " + esc(dispText(h.vin) || "車台番号なし") + '</div>';
    main.addEventListener("click", () => { foldEntryAreas(); showResult(histToResult(h), { fromScan: false }); });
    div.appendChild(main); box.appendChild(div);
  });
}
$("plateSearch").addEventListener("input", renderPlateSearch);

/* ===== 車両データを直接修正(VEHICLE IDENTIFICATION) ===== */
function pad2(n) { return String(n).padStart(2, "0"); }
$("lnkFixRead").addEventListener("click", () => {
  $("vidType").value = current.type || "";
  $("vidEngine").value = current.engine || "";
  $("vidVin").value = current.vin || "";
  $("vidPlate").value = current.plate || "";
  $("vidUser").value = (findHistEntry(getHistory(), current) || {}).name || "";
  $("vidFirstReg").value = current.firstReg ? current.firstReg.year + "-" + pad2(current.firstReg.month) : "";
  $("vidExpiry").value = current.expiry ? current.expiry.getFullYear() + "-" + pad2(current.expiry.getMonth() + 1) + "-" + pad2(current.expiry.getDate()) : "";
  $("vidKata").value = current.kataShitei || "";
  toggle("vidEdit", true); $("vidEdit").scrollIntoView({ behavior: "smooth" });
});
$("btnVidCancel").addEventListener("click", () => toggle("vidEdit", false));
{ const l = $("lnkRawChips"); if (l) l.addEventListener("click", () => { toggle("secRaw", true); const s = $("secRaw"); if (s) s.scrollIntoView({ behavior: "smooth" }); }); }
{ const b = $("btnCopyQrRaw"); if (b) b.addEventListener("click", async () => {
  const raw = (current && current.qrRaw && current.qrRaw.length) ? current.qrRaw : [...payloads];
  const txt = raw.length ? raw.join("\n") : "(QR生データなし)";
  if (await copyText(txt)) { b.textContent = "✓ コピーしました"; setTimeout(() => b.textContent = "🔎 QR生データをコピー（不具合報告用）", 1600); }
  else { uiAlert(txt); }
}); }
$("btnVidSave").addEventListener("click", () => {
  const uc = id => $(id).value.trim().toUpperCase();
  current.type = uc("vidType") || null;
  current.engine = uc("vidEngine") || null;
  current.vin = uc("vidVin") || null;
  current.plate = $("vidPlate").value.trim() || null;
  current.kataShitei = $("vidKata").value.replace(/[^0-9]/g, "") || null;
  const fr = $("vidFirstReg").value;  // YYYY-MM
  current.firstReg = /^\d{4}-\d{2}$/.test(fr) ? { year: +fr.slice(0, 4), month: +fr.slice(5, 7) } : null;
  const ex = $("vidExpiry").value;    // YYYY-MM-DD
  current.expiry = /^\d{4}-\d{2}-\d{2}$/.test(ex) ? new Date(+ex.slice(0, 4), +ex.slice(5, 7) - 1, +ex.slice(8, 10)) : null;
  // accにも反映
  if (typeof acc !== "undefined") ["type", "engine", "vin", "plate", "kataShitei", "firstReg", "expiry"].forEach(k => acc[k] = current[k]);
  const user = $("vidUser").value.trim();
  toggle("vidEdit", false);
  // 手動修正後は自動AI-QR解析を起動しない(空白訂正がキャッシュのAI結果で元に戻るのを防ぐ)
  showResult(current, { fromScan: true, noAutoAi: true });   // 再描画＋履歴に統合保存(自動保存)
  saveUserName(user); setText("rUser", user || "—");   // 空欄なら空欄で上書き(誤入力の訂正クリアを反映)
  registerVehicleToDB();   // 保存と同時にDBの登録車種へ追加/更新
});

/* 「保存（DBに登録）」: 現在の車両をカスタムDB(登録車種一覧)へ追加/更新 */
function escRegex(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
const VALID_MAKERS = new Set([...Object.keys(MAKER_RECALL), "other"]);
function registerVehicleToDB(opt = {}) {
  const d = current;
  if (!d || (!d.vin && !d.type && !d.plate)) { return false; }
  const histE = findHistEntry(getHistory(), d) || {};
  const learned = getLearned(vehicleKey(d)) || {};
  const user = noEmail(histE.name) || null;   // 使用者にメールが混入していたら使わない
  // 型式マッチ = 車台番号のハイフンより前の英数字(例: FW74HZ-510123 → FW74HZ)
  const prefixRaw = vinPrefix(d.vin);
  const prefix = prefixRaw ? prefixRaw.toUpperCase().replace(/[^A-Z0-9]/g, "") : null;
  // 車種名 = 車台番号(先頭)から内蔵DB検索した車種名 > メンテAIで取得した車種名 > 代替
  // ※自分が保存したカスタムレコードに自己ヒットしないよう内蔵DBのみを検索
  const found = prefix ? findBuiltinVehicle(prefix) : null;
  const aiModel = noEmail(histE.model || learned.model) || null;
  // 車種名は「内蔵DB名 > AI推定車種名 > 型式(車種記号)」のみ。
  // ※使用者名・登録番号・車台番号は個人情報なので車種名に入れない(検索や表示に漏らさない)。
  const name = noEmail((found && found.name) || aiModel)
    || d.type || prefixRaw
    || (d.kataShitei ? "型式指定 " + d.kataShitei : "")
    || "未特定車両";
  const match = prefix
    || (d.type ? escRegex(String(d.type.includes("-") ? d.type.split("-")[1] : d.type).toUpperCase()) : (d.kataShitei || escRegex(name)));
  // メーカー = DB一致のメーカー > AI推定メーカー(有効なキーのみ) > 既存 > other
  const aiMaker = histE.maker || learned.maker || null;
  const maker = (found && found.maker) || (VALID_MAKERS.has(aiMaker) ? aiMaker : null) || null;
  const specs = (histE.specs && histE.specs.length ? histE.specs : learned.specs) || [];
  const faults = (histE.faults && histE.faults.length ? histE.faults : learned.faults) || [];
  // DBは「登録車種」なので同じ型式は1件に統一(重複を避ける)。型式 > 車台番号 > 車種名+型式 の順で既存を探す
  let rec = (match && CUSTOM_DB.find(x => x.match && x.match === match))
    || (d.vin && CUSTOM_DB.find(x => x.vin && x.vin === d.vin))
    || CUSTOM_DB.find(x => x.name === name && x.match === match);
  const isNew = !rec;
  if (isNew) { rec = { id: "c" + Date.now(), maker: "other" }; CUSTOM_DB.unshift(rec); }
  // 手動編集済みレコードは車種名(と型式マッチ・メーカー)を「正データ」として尊重し、AI/内蔵推定で上書きしない。
  // 諸元・持病はユーザーの訂正で常に更新されるべきなのでロックしない(他端末へ反映させる)。
  const locked = !!rec.manual;
  Object.assign(rec, {
    name: locked ? rec.name : name,
    match: locked ? (rec.match || match) : match,
    maker: locked ? (rec.maker || "other") : (maker || rec.maker || "other"),
    vin: d.vin || rec.vin || null, engine: d.engine || rec.engine || null,
    plate: d.plate || rec.plate || null, kataShitei: d.kataShitei || rec.kataShitei || null,
    user: user || rec.user || null,
    faults: faults.length ? faults : (rec.faults || []),
    specs: specs.length ? specs : (rec.specs || []),
    specDone: learned.specDone || rec.specDone || false,   // 一度AI取得済み=他メンバーも再検索しない歯止め
    notes: rec.notes || "",
    updatedAt: Date.now(),   // 同期時に古いクラウドで上書きされないよう更新時刻を記録
  });
  saveCustomDB();
  if (window.Cloud) window.Cloud.pushVehicle(rec);   // 社内共有へ
  try { renderDBList(); } catch (e) {}
  if (!opt.silent) {
    const msg = $("vidSavedMsg");
    if (msg) { msg.textContent = "✓ DBの登録車種に" + (isNew ? "追加" : "更新保存") + "しました（「" + name + "」）。DB編集タブで確認できます。"; toggle("vidSavedMsg", true); }
  }
  return true;
}
// 「保存（DBに登録）」ボタンは廃止(スキャン/表示時点で自動保存されるため)。旧ID参照は安全にガード。
{ const _br = $("btnVidRegister"); if (_br) _br.addEventListener("click", () => registerVehicleToDB()); }

/* 認識後の行き先選択(メンテ/診断/部品交換は独立ページ) */
function goVehiclePage(name) {
  switchView(name);
  window.scrollTo(0, 0);
  if (name === "maint") {
    // 諸元が無い車両のときだけ自動でAI解析(保存済み/内蔵データがあればAIを使わない=消費節約)
    if (aiOK() && shownSpecs.length === 0 && !$("specAiBox").textContent.trim()) $("btnSpecAI").click();
  }
  // 診断・部品はタブを開いた時点では入力欄にフォーカスしない(自動でキーボードが出るのを防ぐ)
}
$("btnGoMaint").addEventListener("click", () => goVehiclePage("maint"));
$("btnGoDiag").addEventListener("click", () => goVehiclePage("diag"));
$("btnGoParts").addEventListener("click", () => goVehiclePage("parts"));
$("btnGoKarte").addEventListener("click", () => goVehiclePage("karte"));
/* 全ページ共通ナビ(← 車両 / メンテ / 診断 / 部品) */
document.querySelectorAll(".pageNav .navBtn").forEach(b =>
  b.addEventListener("click", () => {
    const go = b.dataset.go;
    if (["scan", "settings", "db", "history"].includes(go)) switchView(go); else goVehiclePage(go);
  }));

/* ===== 部品の洗い出し + 部品商への注文リスト ===== */
function buildPartsBreakdownPrompt(part) {
  return [
    "あなたは日本の自動車整備士を支援するベテランメカニックです。次の車両で『指定の部品交換/作業』を行う際に、部品商へ注文すべき部品を洗い出してください。",
    "含めるもの: ①作業対象の本体部品(正式名称)、②同時交換が必須または強く推奨される部品(ガスケット/オイルシール/Oリング/一度使用のボルト・ナット/割ピン/クリップ/ロックワッシャ等)、③消耗品(オイル/クーラント/グリス/ブレーキフルード等)。",
    "各部品は日本の整備現場で通じる正式名称で。純正品番が推定できれば目安を書き、不確かなら「要確認」。数量も。分からない項目は正直に空/要確認。",
    "出力は厳密なJSONのみ(前後の文章・コードフェンス不要)。形式:",
    '{"official":"作業対象の正式部品名/作業名","note":"補足(あれば)","items":[{"name":"部品の正式名称","qty":"1","kind":"本体|同時交換必須|消耗品","partno":"純正品番の目安 または 要確認","memo":"補足(サイズ・容量・左右等)"}]}',
    "kindは必ず『本体』『同時交換必須』『消耗品』のいずれか。同時交換必須が無ければその項目は省略可。",
    "",
    "■対象車両: " + vehicleDesc(),
    "■部品/作業: " + part,
  ].join("\n");
}
let lastOrderText = "";
function renderPartsBreakdown(box, obj, part) {
  const items = Array.isArray(obj.items) ? obj.items.filter(i => i && i.name) : [];
  if (!items.length) { box.innerHTML = '<div class="hint">部品を洗い出せませんでした。表記を変えて再度お試しください。</div>'; return; }
  const kinds = [["本体", "部品本体"], ["同時交換必須", "同時交換が必須・推奨"], ["消耗品", "消耗品・油脂類"]];
  let html = '<div class="ai-h">' + esc(han(obj.official || part)) + ' に必要な部品</div>';
  if (obj.note) html += '<div class="ai-p">' + esc(han(obj.note)) + '</div>';
  kinds.forEach(([k, label]) => {
    const list = items.filter(i => (i.kind || "本体") === k);
    if (!list.length) return;
    html += '<div class="partsGroup"><div class="partsGroupT">' + label + '</div>';
    list.forEach(i => {
      const q = partQuery(i);
      const shops = q ? '<div class="pShops">' +
        '<a class="pShop pShopR" target="_blank" rel="noopener sponsored" href="' + rakutenSearchUrl(q) + '">🛒 楽天市場 ↗</a>' +
        '<a class="pShop pShopY" target="_blank" rel="noopener sponsored" href="' + yahooSearchUrl(q) + '">🛒 Yahoo!ショッピング ↗</a>' +
        '<a class="pShop pShopA" target="_blank" rel="noopener sponsored" href="' + amazonSearchUrl(q) + '">🛒 Amazon ↗</a>' +
        '</div>' : "";
      html += '<div class="partsItem"><div class="pName">' + esc(han(i.name)) + (i.qty ? ' <span class="pQty">×' + esc(han(String(i.qty))) + '</span>' : "") + '</div>' +
        '<div class="pMeta">' + (i.partno ? "品番: " + esc(han(i.partno)) : "品番: 要確認") + (i.memo ? " ／ " + esc(han(i.memo)) : "") + '</div>' + shops + '</div>';
    });
    html += '</div>';
  });
  // 部品商への注文リスト(コピー/共有しやすいテキスト)
  const head = "【部品注文リスト】\n車種: " + (currentVehicleFacts().model || "—") + " ／ 型式: " + (current.type || "—") +
    (current.vin ? " ／ 車台番号: " + current.vin : "") + "\n作業: " + (obj.official || part) + "\n";
  const lines = items.map(i => "・" + i.name + (i.qty ? " ×" + i.qty : "") + (i.partno && i.partno.indexOf("要確認") < 0 ? "（品番: " + i.partno + "）" : "") + (i.memo ? " " + i.memo : ""));
  lastOrderText = head + lines.join("\n") + "\n※品番は要確認。";
  html += '<div class="orderBox"><div class="orderT">📋 部品商への注文リスト</div><pre class="orderPre" id="orderPre"></pre>' +
    '<div class="btnRow"><button class="btn btn-amber btn-sm" id="btnOrderCopy">コピー</button><button class="btn btn-ghost btn-sm" id="btnOrderShare">共有・メール</button></div></div>';
  box.innerHTML = html;
  $("orderPre").textContent = lastOrderText;
  $("btnOrderCopy") && $("btnOrderCopy").addEventListener("click", async () => {
    if (await copyText(lastOrderText)) { $("btnOrderCopy").textContent = "✓ コピーしました"; setTimeout(() => { const b = $("btnOrderCopy"); if (b) b.textContent = "コピー"; }, 1500); }
    else { const p = $("orderPre"); const r = document.createRange(); r.selectNodeContents(p); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
  });
  $("btnOrderShare") && $("btnOrderShare").addEventListener("click", async () => {
    const title = "部品注文リスト";
    if (navigator.share) { try { await navigator.share({ title, text: lastOrderText }); return; } catch (e) { if (e && e.name === "AbortError") return; } }
    location.href = "mailto:?subject=" + encodeURIComponent(title) + "&body=" + encodeURIComponent(lastOrderText);
  });
}
let partsBusy = false;
$("btnPartsGo") && $("btnPartsGo").addEventListener("click", async () => {
  stopFieldMic();
  const part = $("partName").value.trim();
  if (!part) { $("partName").focus(); return; }
  if (!vehicleKey(current)) { uiAlert("先に車両を読み込んでください(車台番号や型式が必要です)。"); return; }
  if (!aiOK()) {
    toggle("partsResult", true);
    $("partsResult").innerHTML = '<div class="hint">部品の洗い出しにはAI（無料Geminiキー）の設定が必要です。設定タブで登録してください。</div>';
    return;
  }
  if (partsBusy) return; partsBusy = true;
  const box = $("partsResult"); toggle("partsResult", true);
  box.innerHTML = '<div class="stepFigLoad">🔧 メカ君が必要な部品を洗い出しています…</div>';
  setBtnLoading($("btnPartsGo"), true, "メカ君が調べ中…");
  try {
    const r = await geminiAsk(buildPartsBreakdownPrompt(part));
    const obj = extractJson(r.text);
    if (obj && (obj.items || obj.official)) renderPartsBreakdown(box, obj, part);
    else renderAiAnswer(box, r.text);
  } catch (e) {
    if (e.message !== "__cancelled__") box.innerHTML = "⚠ " + esc(e.message || "AIへの接続に失敗しました");
  } finally {
    partsBusy = false; setBtnLoading($("btnPartsGo"), false);
  }
});
$("btnPartsClear") && $("btnPartsClear").addEventListener("click", () => {
  cancelAI();
  $("partName").value = "";
  $("partsResult").innerHTML = ""; toggle("partsResult", false);
  $("partsLinks").innerHTML = "";
  $("partsLoc").innerHTML = ""; toggle("partsLoc", false);
});

/* この車両について質問(AI Q&A) */
let vehAskBusy = false;
$("btnVehClear").addEventListener("click", () => {
  stopFieldMic();   // 音声入力中ならクリアで確実に停止
  cancelAI();
  $("qVehText").value = ""; autoGrow($("qVehText"));
  $("qVehResult").innerHTML = ""; toggle("qVehResult", false);
  clearVehAttachments();
});
$("btnVehAsk").addEventListener("click", () => runVehAsk());
/* 精度は運営管理のトグルで切替: 有料ON(Cloud.aiPaidOn)=Pro＋検索(正確)、OFF=無料Flash(検索なし)。 */
async function runVehAsk() {
  stopFieldMic();
  const q = $("qVehText").value.trim();
  if (!q && !vehAttachments.length) { $("qVehText").focus(); return; }
  if (!aiOK()) {
    uiAlert("質問するには設定タブで無料のGemini APIキーを設定してください。");
    switchView("settings"); return;
  }
  if (vehAskBusy) return; vehAskBusy = true;
  const box = $("qVehResult"); toggle("qVehResult", true);
  box.innerHTML = "";
  const load = document.createElement("div"); load.className = "stepFigLoad"; box.appendChild(load);
  const stopTimer = startThinkingTimer(load, "🔧 メカ君が考えています");   // 経過秒で待機の体感を軽減
  const btn = $("btnVehAsk"); setBtnLoading(btn, true, "メカ君が考え中…");
  try {
    const qFull = q || "添付した写真の部位について教えてください。";
    const accurate = !!(window.Cloud && window.Cloud.aiPaidOn && window.Cloud.aiPaidOn());   // 有料ON店舗のみPro＋検索
    let r, media = null;
    if (vehAttachments.length) {   // 写真/動画の添付あり: 一緒にメカ君へ送る(検索なし)。写真は自動圧縮。
      media = [];
      for (const a of vehAttachments) media.push(await attachToMedia(a));
      const tot = media.reduce((s, m) => s + ((m.data && m.data.length) || 0), 0);
      if (tot * 0.75 > ATTACH_MAX) { stopTimer(); box.textContent = "⚠ 添付が大きすぎます。動画は30秒程度に、写真は枚数を減らしてください。"; vehAskBusy = false; setBtnLoading(btn, false); return; }
    }
    // 写真あり: 思考量に上限を設けて高速化(JSON応答なので逐次表示はしない)。
    // 写真なし: まず速報(Flash・思考0・検索なし)で出す。有料店舗は表示後に裏でPro＋検索を用意してボタンで差し替える。
    const ask = retry => media
      ? withAiRetry(() => geminiAskMediaStream(buildRepairPrompt(qFull, true), media, {}, null),
          () => { try { box.textContent = "混み合っていたので、もう一度聞いています…"; } catch (e) {} })
      : geminiAskStream(buildRepairPrompt(qFull),
          Object.assign({ mode: "flash", search: false, maxTokens: 4096, thinkingBudget: 512 },
            retry ? { noCache: true } : {}), onRepairChunk(box, qFull, stopTimer));
    r = await withAiRetry(() => ask(false),
      () => { try { box.textContent = "混み合っていたので、もう一度聞いています…"; } catch (e) {} });
    let parsed = parseRepairText(r.text);
    // JSONが崩れた/途中で切れた時は、利用者に押し直してもらわず1回だけ自動で聞き直す
    if (!parsed.obj || parsed.partial) {
      try {
        const r2 = await ask(true);
        const p2 = parseRepairText(r2.text);
        if (p2.obj && (!p2.partial || !parsed.obj)) { r = r2; parsed = p2; }
      } catch (e2) { if (e2 && e2.message === "__cancelled__") throw e2; }
    }
    stopTimer();
    // isWork=true なら手順が無くても構造化表示(位置/時間/部品/トルク等)。生JSONは絶対に出さない。
    const shown = renderRepairResult(box, parsed.obj, r.text, qFull);
    const repairRec = shown ? saveRepairRecord(qFull, shown) : null;
    if (repairRec) addRepairShareBar(box, repairRec);   // 初回の結果にも共有ボタン(過去の点検と同様に)
    appendAiFollowup(box, qFull, r.text, { kind: "repair" });   // 修理にも追加で質問できる欄
    if (!media && accurate) offerRepairProUpgrade(box, qFull, repairRec);   // 裏で高精度Pro＋検索を用意
  } catch (e) {
    stopTimer();
    if (e.message !== "__cancelled__") {
      const msg = isTransientAiError(e) ? "いま混み合っていて回答を取得できませんでした。" : (e.message || "AIへの接続に失敗しました");
      box.innerHTML = "⚠ " + esc(msg) +
        '<div class="hint" style="margin-top:4px">入力と添付はそのまま残しています。下のボタンで聞き直せます。</div>';
      const again = document.createElement("button");
      again.type = "button"; again.className = "btn btn-ghost btn-sm"; again.style.marginTop = "8px";
      again.textContent = "🔄 もう一度聞く";
      again.addEventListener("click", () => { const b = $("btnVehAsk"); if (b) b.click(); });
      box.appendChild(again);
    }
  } finally {
    vehAskBusy = false; setBtnLoading(btn, false);
  }
}
/* 修理結果の先頭(右上)に共有ボタンを右寄せで置く */
function addRepairShareBar(box, rec) {
  const bar = document.createElement("div"); bar.className = "histMetaRow repairShareBar";
  bar.style.marginTop = "0"; bar.style.marginBottom = "2px";
  const sp = document.createElement("span"); sp.style.flex = "1 1 auto";
  const sh = document.createElement("button"); sh.type = "button"; sh.className = "histShareBtn"; sh.textContent = "📤 共有";
  sh.addEventListener("click", () => shareRepairRecord(rec));
  bar.append(sp, sh);
  box.insertBefore(bar, box.firstChild);   // 結果の先頭(右上)へ
}
/* 診断セクションの見出し右端に共有リンクを置く(ボタン式ではなくテキストリンク。バッジは左寄せ) */
function addDiagHeadShare(sec, rec) {
  if (!sec || !rec) return;
  const h2 = sec.querySelector("h2"); if (!h2 || h2.querySelector(".diagHeadShare")) return;
  const b = document.createElement("a"); b.href = "#"; b.className = "diagHeadShare";
  b.textContent = "📤 共有";
  b.style.cssText = "margin-left:auto;color:var(--cyan,#2E4A66);text-decoration:underline;font-size:13px;cursor:pointer;white-space:nowrap;";
  b.addEventListener("click", (e) => { e.preventDefault(); shareDiagRecord(rec); });
  h2.appendChild(b);
}
/* 診断結果(メディア/コード)の末尾に共有リンクを右寄せで置く(ボタン式ではなくテキストリンク) */
function addDiagShareBar(box, rec) {
  if (!rec) return;
  const bar = document.createElement("div"); bar.className = "histMetaRow repairShareBar";
  const sp = document.createElement("span"); sp.style.flex = "1 1 auto";
  const sh = document.createElement("a"); sh.href = "#"; sh.className = "diagShareLink"; sh.textContent = "📤 共有";
  sh.style.cssText = "color:var(--cyan,#2E4A66);text-decoration:underline;font-size:13px;cursor:pointer;white-space:nowrap;";
  sh.addEventListener("click", (e) => { e.preventDefault(); shareDiagRecord(rec); });
  bar.append(sp, sh); box.appendChild(bar);
}
/* 修理質問プロンプト(作業名なら構造化JSON、質問なら文章)。hasMedia=添付写真あり */
function buildRepairPrompt(q, hasMedia) {
  return [
    "あなたは『メカ君』。まじめで頼れるロボ整備士。次の車両の修理について答える。出力は厳密なJSONのみ(前後の文章・コードフェンス不要)。",
    hasMedia ? "添付された写真(複数の場合あり)をよく観察し、写っている部位・部品・損傷・警告灯・漏れ・摩耗などを踏まえて回答すること。写真から部品名や作業を推定できる場合は具体的に述べる。" : "",
    "入力が『パッド交換』のような作業名・部品名なら isWork=true とし、下記を埋める。単なる質問なら isWork=false とし answer に文章(見出しは■、箇条書きは・)で答える。",
    "形式: {\"isWork\":true,\"location\":\"取り付け位置の説明(区画・周囲の目印・アクセス方法・左右前後)\",\"time\":\"標準作業時間の目安(要確認可)\",\"order\":[{\"name\":\"部品名\",\"qty\":\"1\",\"kind\":\"本体\"または\"同時交換推奨\",\"step\":2}],\"specialTools\":[{\"name\":\"工具・道具名\",\"note\":\"用途・規格\",\"kind\":\"必須\"または\"便利\"}],\"torque\":\"締付トルク・規定値(調べた具体値。無ければ空)\",\"special\":\"特殊作業の注意(EPB/SAS/DPF再生/バッテリー登録等。無ければ特になし)\",\"manualService\":{\"name\":\"手動での◯◯移行・解除手順\",\"steps\":[\"操作1\",\"操作2\"]},\"steps\":[{\"text\":\"手順1(安全確保)\",\"tools\":[\"使用する工具1\",\"工具2\"]}],\"answer\":\"\"}",
    "【specialTools=別途必要な工具】2種類を挙げる。(A) kind=\"必須\": この作業に事実上必要な『専用工具(SST)・特殊工具』で、一般整備士が個人では持っていないことが多いもの。例: 各種プーラー、ベアリング圧入/抜き工具、ブレーキピストン戻し工具(専用カム式)、O2/ラムダセンサーソケット、インジェクターリムーバー、ボールジョイントセパレーター、スプリングコンプレッサー、専用オイルフィルターカップ、角度締めツール、整備モード用スキャンツール等。(B) kind=\"便利\": 必須ではないが『あると作業が楽・速い・確実になる』道具・ケミカル・消耗品。例: フレアナットレンチ、ロングラチェット、フレキシブルソケット、マグネットピックアップ、内張りはがしセット、ネジロック剤、シリコングリス、ラバーグリス、パーツクリーナー、ショップタオル、締結部の当たり出し用マーカー等(その作業に本当に役立つものだけ)。ごく一般的な手工具(普通のソケット・メガネ・スパナ・ドライバー・プライヤー)は(A)(B)とも入れない。各項目は name・note(用途/規格)・kind。必須も便利も無ければ空配列。",
    "【manualService=手動の整備モード手順】specialで整備モード/サービスモード(EPB電動パーキングブレーキ・DPF/DPD再生・ブレーキピストン戻し・SAS・バッテリー交換登録 等)に触れ、かつ『診断機(スキャンツール)を使わず手動で』移行・解除・実施できる方法がその車種に存在する場合のみ、その手動手順だけを manualService に入れる。手順はその車種で実際に通用する順序で具体的に(イグニッションON/OFFの回数・順序、ブレーキ/アクセルペダルの操作、待ち時間、キャリパーを手で戻す向き 等)。診断機でしか行えない/手動方法が無い/該当作業でない場合は manualService を出さない(キーごと省略)。診断機を使う方法は書かず、手動方法だけを簡潔にまとめる。",
    "【最重要】location・order・steps・tools・torque はすべて、下記『対象車両』(その車種・型式・原動機)に固有の内容にすること。一般論や別車種の情報にしない。取り付け位置も工具サイズもこの車両に合わせる。",
    "orderには『当該作業の本体部品』と『推奨される同時交換部品(ガスケット/シール/Oリング/一度使用ボルト/クリップ/油脂類等)』を含める。品番は書かない。",
    "各order項目の step は、その部品を実際に取り付け/交換する steps の手順番号(1始まり)。該当が無ければ step は省略。",
    "steps は安全確保→取り外し→取り付け→確認の順。各stepは {text:手順文, tools:その手順で使う工具・計測器の配列}。部品名は該当手順のtextにも登場させる。",
    "toolsは具体的に。ソケット(コマ)・メガネ・スパナは必ず実寸サイズ(mm)を明記(例『ラチェット＋14mmソケット』『12mmメガネレンチ』)、ヘックス/トルクスも番手明記(例『T30トルクス』『6mmヘックス』)。",
    "その手順で実際に手に持って使う工具は具体名で挙げる: 締める/緩める系(各サイズのソケット・メガネ・スパナ・モンキーレンチ・六角レンチ・トルクスドライバー・トルクレンチ・インパクトレンチ)、挟む系(プライヤー・ラジオペンチ・ウォーターポンププライヤー・スナップリングプライヤー・バイスプライヤー)、切る系(ニッパー・ケーブルカッター)、内張り作業(内張りはがし/クリップリムーバー)、ドライバー(プラス/マイナス/貫通)。その手順で本当に使うものだけを書く。",
    "ジャッキ・ウマ(リジッドラック)・ジャッキスタンド・輪止め・ウエス・受け皿・手袋・パーツクリーナー等の昇降/支持/補助用品はtoolsに入れない(手順textで触れるのは可)。",
    "【工具サイズは必ず調べてから答える】ボルト・ナットの二面幅サイズは、対象車両の整備要領書・部品情報・整備事例・分解レポート等をGoogle検索で実際に調べ、その車両の実サイズを書くこと。『サイズ要確認』『適合サイズを確認』のような逃げの表現は禁止。調べれば分かることを調べずに濁さない。",
    "toolsにトルクレンチが含まれる手順では、その工具名の直後にその締結部の規定トルク値も併記する(例『トルクレンチ(締付 108N·m)』)。トルク値も検索で調べて具体値を書く。",
    "【締付トルクは調べた実値のみ。推測値は出さない】torque欄は、この型式・エンジンの整備要領書・整備解説・分解整備事例をGoogle検索で実際に調べ、確認できた部位のみ『規定値(±公差があれば併記)』を具体数値で書く。安直な『(要確認)』の乱発は避け、まずは一次情報を粘り強く探すこと。ただし十分に探しても確かな一次情報が得られなかった部位は、推測値・目安値を数値で書いてはいけない。その部位は数値を出さず『未確認（整備要領書で確認）』と明示すること。特にホイールナット・ハブ/アクスル・ブレーキ・ステアリング・サスペンションなど保安・人命に関わる締結は、確実な出典が無い限り絶対に推定値を出さない(間違ったトルク値は事故につながる)。創作・他車種からの流用・『一般的な目安』での数値提示は禁止。",
    "【要確認は最終手段】十分に検索しても確かな一次情報が得られなかった値に限り『（要確認）』とする(逃げの要確認は不可)。ただし誤った数値を書くのは最悪なので、本当に不明な場合のみ要確認とし、創作はしない。",
    "年式・グレードでサイズが異なる場合は、どの年式・グレードの値かを明記して具体値を書く。トルクは整備書(FAINES)での最終確認を促す。",
    "【ハブロックナット/ハブナット(ドライブシャフト・スピンドルのハブ固定ナット)】ホイールナット(ホイール取付ナット)とは別物として扱う。多くの車種で『段階締め付け(例: 一次締め付け→規定角度戻し→本締め、または 仮締め→緩め→規定値で本締め)』が指定されるため、単一トルクで済ませず、その車種の締め付け手順(数値と順序・戻し角度)を調べて具体的に書く。左右・前後で異なる場合や、ロックナット・ダブルナット・かしめの有無も明記する。乗用車は概ね150〜300N·m級、トラック等の大型は規定手順が別途あるため必ず車種別に確認する。段階手順が不明なときのみ一般的目安であると明示する。",
    "【足回り(サスペンション/ハブ/ブレーキ/ステアリング)・ドレンボルト・オイルフィルターのトルク】ロアアーム/アッパーアーム・ボールジョイント・タイロッドエンド・スタビリンク・ナックル・キャリパー(ブラケット/スライドピン)・ショック取付・ハブベアリング等の締結は、部位ごとにこの車種の規定値を調べて具体数値で書く。角度締め指定があれば順序も書く。エンジンオイルのドレンボルト(オイルパン)とオイルフィルター(エレメント/カートリッジ)の締め付けトルクも、聞かれた場合や関連作業時は車種別の規定値を出す(ドレンは概ね30〜45N·m級だが車種で異なるため確認、カートリッジ式は指定Nm、スピンオン式は『パッキン接触後◯回転』表記も可)。",
    "■対象車両: " + vehicleDesc(),
    officialSpecsText(),
    karteContextBlock(4),   // この車の整備カルテ(直近の作業)
    knowhowBlock(q),   // この工場の知見(登録済みの気づき・経験)
    "■質問/作業: " + q,
    smootherTcmRelevant(q) ? "\n" + SMOOTHER_TCM_LEARN : "",   // 組んだ後の学習を落とすと走らないので、作業手順と一緒に出す
    (window.APP_LANG === "en" ? "Fill every JSON string value (location, video title, order names, steps, tools, torque, special, answer) in natural technical English. Keep the JSON keys exactly as specified in English." : ""),
  ].filter(Boolean).join("\n");
}
function ytId(url) { const m = /(?:v=|youtu\.be\/|embed\/|shorts\/)([\w-]{11})/.exec(String(url || "")); return m ? m[1] : ""; }
/* 検索用の車名(読み取った車両の車種名。無ければ型式)。動画/画像検索がその車両に当たるように */
function searchCarName() { return (currentVehicleFacts().model || current.type || "").trim(); }
function renderRepairAnswer(box, obj, q) {
  const mainPart = (Array.isArray(obj.order) && (obj.order.find(o => o.kind === "本体") || obj.order[0]) || {}).name || q;
  const carName = searchCarName();
  box.innerHTML = "";
  const sec = (label) => { const h = document.createElement("div"); h.className = "ai-h"; h.textContent = label; box.appendChild(h); };
  // ① 取り付け位置(＋交換動画のサムネ・URL)
  if (obj.location) {
    sec("取り付け位置");
    const p = document.createElement("div"); p.className = "ai-p"; p.textContent = han(String(obj.location)); box.appendChild(p);
  }
  // 実物の位置をWeb画像で探す(設定不要)。動画検索の上に配置
  const iq = (carName + " " + mainPart + " 取り付け位置").trim();
  const ia = document.createElement("a"); ia.className = "linkbtn"; ia.target = "_blank"; ia.rel = "noopener";
  ia.href = "https://www.google.com/search?q=" + encodeURIComponent(iq) + "&tbm=isch";
  ia.innerHTML = "🔍 実物の位置をWeb画像で探す<span class='arr'>↗</span>"; box.appendChild(ia);
  // 動画検索
  const yq = (carName + " " + mainPart + " 交換").trim();
  const sa = document.createElement("a"); sa.className = "linkbtn"; sa.target = "_blank"; sa.rel = "noopener";
  sa.href = "https://www.youtube.com/results?search_query=" + encodeURIComponent(yq);
  sa.innerHTML = "▶ YouTubeで交換動画を探す<span class='arr'>↗</span>"; box.appendChild(sa);
  // ② 所要時間
  if (obj.time) { sec("所要時間の目安"); const p = document.createElement("div"); p.className = "ai-p"; p.textContent = han(String(obj.time)); box.appendChild(p); }
  // ③ 部品注文リスト(品番なし・当該作業＋推奨同時交換／部品名タップで手順へ)
  const order = Array.isArray(obj.order) ? obj.order.filter(o => o && o.name) : [];
  if (order.length) {
    const hasRec = order.some(o => o.kind === "同時交換推奨");
    // 見出し右端に凡例(※同時交換推奨)
    const h = document.createElement("div"); h.className = "ai-h orderHead";
    h.innerHTML = '<span>部品注文リスト</span>' + (hasRec ? '<span class="orderLegend">※同時交換推奨</span>' : "");
    box.appendChild(h);
    const list = document.createElement("div"); list.className = "orderBox";
    order.forEach(o => {
      const row = document.createElement("div"); row.className = "orderRow";
      const sq = han(o.name).trim();
      const labelText = han(o.name) + (o.qty ? " ×" + han(String(o.qty)) : "");
      let nm;
      if (sq) {
        // 部品名タップ → 楽天/Yahoo!/Amazon の選択ポップアップ。目印の▾を先頭に配置
        const query = (vehPartPrefix() + " " + sq).trim();
        nm = document.createElement("button"); nm.type = "button"; nm.className = "orderName orderNameTap";
        nm.innerHTML = '<span class="orderCaret">▾ </span>' + esc(labelText);
        nm.title = "通販で探す";
        nm.addEventListener("click", () => openShopPopup(han(o.name), query));
      } else {
        nm = document.createElement("span"); nm.className = "orderName"; nm.textContent = labelText;
      }
      row.appendChild(nm);
      if (o.kind === "同時交換推奨") { const meta = document.createElement("span"); meta.className = "orderMeta"; meta.textContent = "※"; row.appendChild(meta); }
      list.appendChild(row);
    });
    // コピー/共有テキスト(品番なし)
    const head = "【部品注文リスト】\n車種: " + (currentVehicleFacts().model || "—") + " ／ 型式: " + (current.type || "—") + "\n作業: " + q + "\n";
    const orderText = head + order.map(o => "・" + o.name + (o.qty ? " ×" + o.qty : "")).join("\n");
    const bar = document.createElement("div"); bar.className = "btnRow"; bar.style.marginTop = "8px";
    const copy = document.createElement("button"); copy.className = "btn btn-amber btn-sm"; copy.textContent = "コピー";
    copy.addEventListener("click", async () => { if (await copyText(orderText)) { copy.textContent = "✓ コピー"; setTimeout(() => copy.textContent = "コピー", 1500); } });
    const share = document.createElement("button"); share.className = "btn btn-ghost btn-sm"; share.textContent = "共有・メール";
    share.addEventListener("click", async () => { if (navigator.share) { try { await navigator.share({ title: "部品注文リスト", text: orderText }); return; } catch (e) { if (e && e.name === "AbortError") return; } } location.href = "mailto:?subject=" + encodeURIComponent("部品注文リスト") + "&body=" + encodeURIComponent(orderText); });
    bar.append(copy, share); list.appendChild(bar);
    box.appendChild(list);
  }
  // ③-2 別途必要な工具(SST・特殊工具・個人では持っていないことの多い工具)。部品と同じくタップで購入ポップアップ
  const sTools = Array.isArray(obj.specialTools) ? obj.specialTools.filter(t => t && t.name) : [];
  if (sTools.length) {
    const h = document.createElement("div"); h.className = "ai-h orderHead";
    h.innerHTML = '<span>別途必要な工具</span><span class="orderLegend">SST・特殊工具／あると便利</span>';
    box.appendChild(h);
    const list = document.createElement("div"); list.className = "orderBox";
    sTools.forEach(t => {
      const nameStr = han(String(t.name)).trim();
      const isBenri = /便利/.test(String(t.kind || ""));
      const row = document.createElement("div"); row.className = "orderRow";
      const nm = document.createElement("button"); nm.type = "button"; nm.className = "orderName orderNameTap";
      nm.innerHTML = '<span class="orderCaret">▾ </span>' + esc(nameStr) +
        (isBenri ? '<span class="toolTag toolTagBenri">あると便利</span>' : '<span class="toolTag toolTagMust">必須</span>');
      nm.title = "通販で探す";
      nm.addEventListener("click", () => openShopPopup(nameStr, nameStr));
      row.appendChild(nm);
      list.appendChild(row);
      if (t.note) { const nt = document.createElement("div"); nt.className = "orderToolNote"; nt.textContent = han(String(t.note)); list.appendChild(nt); }
    });
    box.appendChild(list);
  }
  // ④ 特殊作業(EPB/SAS/DPF再生/バッテリー登録等の注意)
  if (obj.special && !/特になし/.test(obj.special)) { sec("特殊作業"); const p = document.createElement("div"); p.className = "ai-p"; p.textContent = han(String(obj.special)); box.appendChild(p); }
  // 手動での整備モード移行手順(診断機不要)。目立たない折り畳みで表示
  const ms = obj.manualService;
  if (ms && Array.isArray(ms.steps) && ms.steps.length) {
    const det = document.createElement("details"); det.className = "manualMode";
    // 「（診断機非使用時）」「(診断機不要)」等の注記は表示名から除去
    let mname = han(String(ms.name || "手動での整備モード手順")).replace(/[（(][^（()）]*(診断機|スキャンツール|ツール)[^（()）]*[)）]/g, "").trim();
    const sm = document.createElement("summary"); sm.textContent = mname || "手動での整備モード手順";
    det.appendChild(sm);
    const ol = document.createElement("ol"); ol.className = "manualSteps";
    ms.steps.forEach(s => {
      const li = document.createElement("li");
      li.textContent = han(String(s)).replace(/^\s*\d+\s*[.．、)）]\s*/, "");   // 先頭の「1.」等はol側で振るため除去
      ol.appendChild(li);
    });
    det.appendChild(ol);
    box.appendChild(det);
  }
  // ⑤ 交換手順(タップでその手順の工具を表示・部品名からのジャンプ先アンカー)
  if (Array.isArray(obj.steps) && obj.steps.length) {
    sec("交換手順");
    const ol = document.createElement("ol"); ol.className = "guide-steps ai-list";
    obj.steps.forEach((s, i) => {
      const text = (s && typeof s === "object") ? (s.text || "") : String(s);
      const tools = (s && s.tools && s.tools.length) ? s.tools : [];
      const li = document.createElement("li"); li.id = "rstep-" + (i + 1); li.className = "hasTools";
      const d = document.createElement("div");
      const t = document.createElement("div"); t.className = "ai-cause stepBody";
      // 手順文は均一な文字で表示(先頭の「1.」等はol側の番号と重複するため除去)
      t.textContent = han(text).replace(/^\s*\d+\s*[.．、)）]\s*/, "");
      d.appendChild(t);
      const toolBox = document.createElement("div"); toolBox.className = "stepTools hidden";
      toolBox.innerHTML = tools.length ? '<b>使う工具:</b> ' + tools.map(x => esc(han(String(x)))).join(" ・ ") : "この手順の工具情報はありません。";
      d.appendChild(toolBox);
      li.appendChild(d);
      d.addEventListener("click", () => { toolBox.classList.toggle("hidden"); });   // 案内文言は出さずタップで開閉のみ
      ol.appendChild(li);
    });
    box.appendChild(ol);
  }
  // ⑥ 締付トルク・規定値(部位ごとに「部位 … 値」の2列で見やすく)
  if (obj.torque) {
    sec("締付トルク・規定値");
    const raw = keepUnit(han(String(obj.torque)));
    // 括弧の深さを見て「括弧の外(トップレベル)」だけで注記分離・分割する。
    //  ★これをしないと（JIS方式 5穴・スチールホイール）等の括弧内の区切りや※で途中分割されてしまう。
    let body = raw, note = "";
    // 1) トップレベルの「※」以降を注記として分離(括弧内の※左輪は逆ネジ等は本文のまま残す)
    { let depth = 0, idx = -1;
      for (let i = 0; i < raw.length; i++) { const ch = raw[i];
        if (ch === "（" || ch === "(") depth++;
        else if (ch === "）" || ch === ")") depth = Math.max(0, depth - 1);
        else if (depth === 0 && ch === "※") { idx = i; break; } }
      if (idx >= 0) { note = raw.slice(idx).replace(/^※\s*/, "").trim(); body = raw.slice(0, idx).trim().replace(/[、,／/;]\s*$/, ""); }
    }
    // 2) 注記が無ければ、末尾の（…FAINES/確認/推奨/目安…）を注記として分離
    if (!note) { const nm = body.match(/[（(][^（()）]*(?:FAINES|確認|推奨|目安|参考)[^（()）]*[)）]\s*$/);
      if (nm) { note = nm[0].replace(/^[（(]/, "").replace(/[)）]\s*$/, ""); body = body.slice(0, nm.index).trim().replace(/[、,／/;]\s*$/, ""); } }
    // 3) 部位ごとに分割。ただし括弧の外の「/／、,;」だけで区切る(括弧内は割らない)
    const items = (() => {
      const out = []; let cur = "", depth = 0;
      for (const ch of body) {
        if (ch === "（" || ch === "(") depth++;
        else if (ch === "）" || ch === ")") depth = Math.max(0, depth - 1);
        if (depth === 0 && /[\/／、,;]/.test(ch)) { const t = cur.trim(); if (t) out.push(t); cur = ""; }
        else cur += ch;
      }
      const t = cur.trim(); if (t) out.push(t);
      return out;
    })();
    const list = document.createElement("div"); list.className = "torqueList";
    items.forEach(it => {
      const row = document.createElement("div"); row.className = "torqueRow";
      const m = it.match(/^(.+?)\s*[:：]\s*(.+)$/);
      if (m) {
        const val = m[2];
        // 多段トルク等で値が長い場合は、部位名の縦つぶれを防ぐため上下2段で表示
        const longVal = /→|段階|ステップ|step/i.test(val) || val.length > 16;
        if (longVal) row.classList.add("torqueRowStack");
        const k = document.createElement("span"); k.className = "tqK"; k.textContent = m[1];
        const v = document.createElement("span"); v.className = "tqV"; v.textContent = val;
        row.append(k, v);
      } else { row.textContent = it; }
      list.appendChild(row);
    });
    box.appendChild(list);
    if (note) { const n = document.createElement("div"); n.className = "torqueNote"; n.textContent = "※ " + note; box.appendChild(n); }
  }
  // 修理タブの各項目(見出し=ai-h単位)を折り畳み式(details)にまとめる。見出しの無い要素は直前セクション内へ。
  const kids = [...box.children];
  box.innerHTML = "";
  let curBody = null;
  kids.forEach(el => {
    if (el.classList.contains("ai-h")) {
      const det = document.createElement("details"); det.className = "repairSec";   // 初期は閉じる
      const sm = document.createElement("summary"); sm.className = "repairSecSum";
      // 見出しに項目ごとのアイコンを付け、点数などの補足は右端へ(案C)
      const cl = el.cloneNode(true);
      const lg = cl.querySelector(".orderLegend"); if (lg) lg.remove();
      const ttl = (cl.textContent || "").trim();
      const icKey = Object.keys(REPAIR_ICONS).find(k => ttl.indexOf(k) === 0);
      sm.innerHTML = '<span class="rsIco">' + (icKey ? REPAIR_ICONS[icKey] : "🔹") + '</span>' +
        '<span class="rsTtl">' + cl.innerHTML + '</span>' + (lg ? lg.outerHTML : "");
      const bd = document.createElement("div"); bd.className = "repairSecBody";
      det.append(sm, bd); box.appendChild(det); curBody = bd;
    } else if (curBody) { curBody.appendChild(el); }
    else { box.appendChild(el); }
  });
}
/* 交換手順の工具リストから、手で使う工具(締める/緩める/挟む/切る系)を抽出(重複除去)。
   ソケット/メガネ/スパナはmmサイズで、ヘックス/トルクスは番手で。
   さらにプライヤー・ペンチ・ニッパー・ドライバー・モンキー・トルクレンチ等の名前付き工具も追加。
   ジャッキ・ウマ(リジッドラック)・輪止め・ウエス等の支持/昇降/補助具は除外。 */
const TOOL_EXCLUDE = /(ジャッキ|ウマ|馬|リジッドラック|ジャッキスタンド|スタンド|輪止め|車止め|リフト|ウエス|布|ぼろ布|手袋|グローブ|受け皿|トレイ|トレー|バット|パーツクリーナー|ブレーキクリーナー|クリーナー|保護メガネ|ゴーグル|安全|脚立|ドレンパン)/;
/* サイズを持たない名前付き工具(挟む/切る/締緩の手工具のみ)。上から順に判定し最初の一致を採用 */
const NAMED_TOOLS = [
  { re: /(ウォーターポンププライヤー|ウォーポン)/, label: "ウォーターポンププライヤー" },
  { re: /(スナップリングプライヤー|サークリッププライヤー|スナップリング|サークリップ)/, label: "スナップリングプライヤー" },
  { re: /バイスプライヤー/, label: "バイスプライヤー" },
  { re: /ラジオペンチ/, label: "ラジオペンチ" },
  { re: /(コンビネーションプライヤー|プライヤー)/, label: "プライヤー" },
  { re: /ペンチ/, label: "ペンチ" },
  { re: /(ニッパー|ニッパ)/, label: "ニッパー" },
  { re: /(ケーブルカッター|ワイヤーカッター)/, label: "ケーブルカッター" },
  { re: /(貫通ドライバー)/, label: "貫通ドライバー" },
  { re: /(プラスドライバー|＋ドライバー|\+ドライバー|プラスドライバ)/, label: "プラスドライバー" },
  { re: /(マイナスドライバー|－ドライバー|-ドライバー|マイナスドライバ)/, label: "マイナスドライバー" },
  { re: /(トルクスドライバー|トルクスビット|ヘクスローブドライバー)/, label: "トルクスドライバー" },
  { re: /(六角(棒)?レンチ|ヘックスレンチ|アーレンキー|六角レンチ)/, label: "六角レンチ" },
  { re: /トルクレンチ/, label: "トルクレンチ" },
  { re: /(インパクトレンチ|電動インパクト|インパクトドライバー)/, label: "インパクトレンチ" },
  { re: /モンキー(レンチ)?/, label: "モンキーレンチ" },
  { re: /(内張り(はがし|剥がし)|クリップリムーバー|クリップクランプ|パネルはがし|リムーバー)/, label: "内張りはがし(クリップリムーバー)" }
];
function extractWrenchSizes(steps) {
  const sizes = new Set(), named = new Set();
  (Array.isArray(steps) ? steps : []).forEach(s => {
    const tools = (s && Array.isArray(s.tools)) ? s.tools : [];
    tools.forEach(t => {
      const str = han(String(t || ""));
      if (TOOL_EXCLUDE.test(str)) return;   // ジャッキ・ウマ等は工具一覧に載せない
      // ソケット/コマ/メガネ/スパナ/ボックスレンチ に付くmmサイズ
      if (/(ソケット|コマ|メガネ|スパナ|ボックス)/.test(str)) {
        (str.match(/\d{1,2}(?:\.\d)?\s*mm/gi) || []).forEach(m => sizes.add(m.replace(/\s+/g, "").toUpperCase().replace("MM", "mm")));
      }
      // ヘックス(六角)・トルクスは番手で
      let m;
      if ((m = str.match(/(?:ヘックス|HEX)[^0-9]{0,4}(\d{1,2})/i))) sizes.add("HEX" + m[1]);
      if ((m = str.match(/(?:トルクス|TORX|T)\s?(\d{2})/i))) sizes.add("T" + m[1]);
      // 名前付きの手工具(挟む/切る/締緩)
      for (const nt of NAMED_TOOLS) { if (nt.re.test(str)) { named.add(nt.label); break; } }
    });
  });
  return [...sizes, ...named];   // サイズ工具 → 名前付き工具 の順
}
function jumpToStep(box, n) {
  const li = box.querySelector("#rstep-" + n); if (!li) return;
  li.scrollIntoView({ behavior: "smooth", block: "center" });
  li.classList.remove("stepFlash"); void li.offsetWidth; li.classList.add("stepFlash");
}

/* 車両が変わったら診断・修理タブの前車両データを消す(混ざり防止) */
/* 車両ごとの作業内容(故障診断結果・修理質問)を保持。切替時に前車両を退避し、選んだ車両の内容を復元。 */
const vehWork = {};   // vehicleKey -> {diagText, diagNodes[], qVehText, qVehShown, qVehNodes[]}
function saveVehWork(key) {
  if (!key) return;
  vehWork[key] = {
    diagText: ($("diagText") || {}).value || "",
    diagNodes: $("diagResults") ? [...$("diagResults").childNodes] : [],
    qVehText: ($("qVehText") || {}).value || "",
    qVehShown: $("qVehResult") ? !$("qVehResult").classList.contains("hidden") : false,
    qVehNodes: $("qVehResult") ? [...$("qVehResult").childNodes] : [],
  };
}
function restoreVehWork(key) {
  const w = vehWork[key];
  const setNodes = (id, nodes) => { const el = $(id); if (!el) return; el.innerHTML = ""; (nodes || []).forEach(n => el.appendChild(n)); };
  if ($("diagText")) $("diagText").value = w ? w.diagText : "";
  setNodes("diagResults", w ? w.diagNodes : []);
  if ($("qVehText")) $("qVehText").value = w ? w.qVehText : "";
  setNodes("qVehResult", w ? w.qVehNodes : []);
  toggle("qVehResult", !!(w && w.qVehShown && w.qVehNodes && w.qVehNodes.length));
}

function showResult(d, opt = {}) {
  // 別車両に切り替わったら、前車両の作業内容を退避し、選んだ車両の内容を復元(診断・修理を保持)
  const oldKey = current ? vehicleKey(current) : null;
  const newKey = vehicleKey(d);
  if (oldKey !== newKey) {
    try { cancelAI(); } catch (e) {} saveVehWork(oldKey); restoreVehWork(newKey);
    // 別車両に変えたら、診断・修理の入力欄に残った写真/動画/コメント(添付ステージング)はクリア(前車両の物が混ざらない)
    try { clearDiagAttachments(); } catch (e) {}
    try { clearVehAttachments(); } catch (e) {}
    if ($("diagText")) $("diagText").value = "";
    if ($("qVehText")) $("qVehText").value = "";
  }
  current = d;
  if (typeof scanning !== "undefined" && scanning) stopLiveScan(false);
  switchView("scan");
  toggle("result", true); syncTabHighlight();
  // 毎回まず「何をしますか？」の選択に戻す
  toggle("choicePanel", true); toggle("vidEdit", false); toggle("secRaw", false); toggle("vidSavedMsg", false);
  toggle("mechaHero", false);   // 車両表示中はメカ君ヒーローを隠す
  // フォールバックUI・スキャン進捗は畳む。次の撮影は新しい車両として開始
  foldEntryAreas();
  toggle("scanProgress", false); toggle("scanActions", false); toggle("qrPhotoStatus", false);
  toggle("fallbackLinks", false);
  scanComplete = true;
  // 保存済みの使用者名を表示
  const histEntry = findHistEntry(getHistory(), d);
  const _nm = noEmail(histEntry && histEntry.name) || "";   // メール混入は表示しない
  setText("rUser", _nm); toggle("rUser", !!_nm);
  // QR生データがあり、未取得項目があればAI解析(自動実行・タップ不要)
  current.qrRaw = d.qrRaw && d.qrRaw.length ? d.qrRaw : (current.qrRaw || []);
  // 表示項目: 車名(分かる時だけ) / 型式 / 車台番号 / 原動機型式 / 登録番号 / 指定・類別 / 使用者
  const missing = !d.engine || !d.plate || !d.kataShitei;
  toggle("aiQrParse", current.qrRaw.length > 0 && missing);
  toggle("aiQrStatus", false);
  aiQrDone = false;
  // スキャン由来で未取得項目がある時は、メカ君のQR解析を自動で開始(ワンタップ不要)
  if (opt && opt.fromScan && !opt.noAutoAi && current.qrRaw.length > 0 && missing) setTimeout(() => { if (!aiQrDone) runAiQrParse(true); }, 60);
  setText("rType", han(d.type) || "—");
  setText("rEngine", han(d.engine) || "—");
  setText("rVin", han(d.vin) || "未検出");
  setText("rPlate", han(d.plate) || "—");
  setText("rKata", han(formatKata(d.kataShitei)) || "記載なし");
  // ※ String(Date) をそのまま出していたため「Mon Mar 15 2027 00:00:00 GMT+0900 (日本標準時)」と表示されていた
  const _ex = d.expiry ? fmtYMD(d.expiry) : "";
  // 二次元コード3から読めた値でなければ「要確認」を付ける。券面OCRの推測値を、
  // コードから読んだ確定値と同じ顔で見せると、車検の段取りを誤った日付で組むことになる。
  const _exNG = !!_ex && d.expirySure === false;
  setText("rExpiry", _ex ? _ex + expiryLeftText(d.expiry) + (_exNG ? "（要確認）" : "") : "—");
  { const el = $("rExpiry"); if (el) el.classList.toggle("vhUnsure", _exNG); }
  toggle("rExpiryBox", !!_ex);
  const _fr = d.firstReg;
  setText("rFirstReg", (_fr && _fr.year) ? (_fr.year + "/" + pad2(_fr.month)) : "—"); toggle("rFirstRegBox", !!(_fr && _fr.year));
  if (typeof renderCopyKata === "function") renderCopyKata();     // 修理タブのコピーを更新
  // 先に履歴へ統合保存(=ridを確定)してから「前回車両」カードを書く。
  // これをしないと、車台番号・登録番号が無い型式のみの車両で、カードのrid/使用者名/原動機型式が
  // 古いまま残り、再読み込み後に手動修正が元に戻る(rid未確定→findHistEntry不一致→古いカードに戻る)。
  // 解析(OCR/AI補完)と並行して、スキャン認識後すぐに区分・担当者ポップを出す(待たせない)。
  if (opt.fromScan && (d.type || d.vin)) { addHistory(d); setTimeout(() => openIntakePopup(d), 120); }
  if (typeof pushRecentVehicle === "function") pushRecentVehicle(d);  // 表示した車両を記録(前回=最後に表示していた車両)
  toggle("lastVehicle", false);   // 車両を表示中は「前回の車両」チップは出さない(ホームでのみ表示)
  try { updateVidIntakeBtn(d); } catch (e) {}   // カードの「区分選択」ボタンの表示/ラベルを更新
  try { renderVehicleIntake(); } catch (e) {}   // 入庫チップ・進捗・申し送り

  // DB照合: 型式のハイフン以降(無ければ全体)
  let hit = null;
  if (d.type) {
    const code = (d.type.includes("-") ? d.type.split("-")[1] : d.type).toUpperCase();
    hit = findVehicle(code);
  }
  // 車台番号で登録済みカスタムレコードも照合(型式が無い/一致しない車両のため)
  if (d.vin) {
    const byVin = CUSTOM_DB.find(x => x.vin && x.vin === d.vin);
    if (byVin && (!hit || hit !== byVin)) hit = byVin;
  }
  const histEntry2 = findHistEntry(getHistory(), d);
  const learned = getLearned(vehicleKey(d));
  // DB(カスタム=ユーザーが直接編集できる正データ)を最優先。無ければ学習/履歴
  const dbFaults = (hit && hit.faults) || [];
  const learnedFaults = (histEntry2 && histEntry2.faults) || (learned && learned.faults) || [];
  const allFaults = dbFaults.length
    ? [...dbFaults, ...learnedFaults.filter(f => !dbFaults.includes(f))]
    : learnedFaults;

  // 手動修正済みの正データがあれば、履歴・学習の車種名もそれに揃える(誤特定名の残留を解消)
  if (hit && hit.manual && hit.name) {
    const hh = getHistory(); const te = findHistEntry(hh, d);
    if (te && te.model !== hit.name) { te.model = hit.name; te.updatedAt = Date.now(); localStorage.setItem(LS.hist, JSON.stringify(hh)); if (window.Cloud) window.Cloud.pushRecord(te); }
    if (!learned || learned.model !== hit.name) setLearned(vehicleKey(d), { model: hit.name });
  }
  renderVidModel(d, hit);
  const m = $("rMatch");
  if (hit) {
    m.textContent = "⚙ 車種DB一致: " + hit.name;
    if (hit.notes) { setText("notesBody", hit.notes); toggle("secNotes", true); } else toggle("secNotes", false);
  } else {
    m.textContent = "";   // 「未登録」表記は出さない(代わりに修正/保存ボタンを設置)
    toggle("secNotes", false);
  }
  const faultsShown = dedupFaults(allFaults);   // 「[object Object]」等の壊れた保存値を除いた表示用
  renderFaultList(faultsShown); toggle("secFault", faultsShown.length > 0);
  // 諸元: 「最も新しく更新されたデータ」を表示する(端末間で別IDのDB重複があっても、訂正の取りこぼしを防ぐ)。
  // 候補: DBレコード(hit) / 車両レコード(履歴) / 学習。updatedAtが最大で諸元を持つものを採用。
  const learnedAt = learned && learned.at ? Date.parse(learned.at) || 0 : 0;
  const specCands = [
    { list: hit && hit.specs, t: (hit && hit.updatedAt) || 0, src: "db" },
    { list: histEntry2 && histEntry2.specs, t: (histEntry2 && histEntry2.updatedAt) || 0, src: "learned" },
    { list: learned && learned.specs, t: learnedAt, src: "learned" },
  ];
  let bestSpec = null;
  for (const c of specCands) if (c.list && c.list.length && (!bestSpec || c.t >= bestSpec.t)) bestSpec = c;
  // 車両を開き直した時も、油脂量はカルテの実績量と食い違えばカルテの数値を表示(緑の手動値より優先)
  // 大型車は、ホイールナット締付トルクを全ト協の基準表の値で表示(保存済みのAI値より優先。手動確定の緑は尊重)。
  // 諸元が未取得でも、基準表に該当すればAIなしでこの1項目だけは即表示できる。
  const heavyHint = (hit && hit.maker) || (histEntry2 && histEntry2.maker) || (learned && learned.maker) || "";
  if (bestSpec && bestSpec.list.length) renderSpecs(withHeavyTorque(applyKarteFluids(bestSpec.list), d, heavyHint), bestSpec.src);
  else { const hv = withHeavyTorque([], d, heavyHint); renderSpecs(hv, hv.length ? "db" : ""); }

  // リコール: 同様に最新を優先
  const recallCands = [
    { list: hit && hit.recalls, t: (hit && hit.updatedAt) || 0 },
    { list: histEntry2 && histEntry2.recalls, t: (histEntry2 && histEntry2.updatedAt) || 0 },
    { list: learned && learned.recalls, t: learnedAt },
  ];
  let bestRecall = null;
  for (const c of recallCands) if (c.list && c.list.length && (!bestRecall || c.t >= bestRecall.t)) bestRecall = c;
  const recalls = (bestRecall && bestRecall.list) || [];
  renderRecalls(recalls);
  const mk = hit ? MAKER_RECALL[hit.maker] : null;
  toggle("secRecall", !!mk || recalls.length > 0 || !!d.vin);
  toggle("lnkMaker", !!mk);
  if (mk) {
    $("lnkMlit").href = MLIT_RECALL;
    const lm = $("lnkMaker");
    lm.firstChild.textContent = mk.label; lm.href = mk.url;
  }
  renderRecallVin(d.type, d.vin);   // 型式(車台番号から特定)と車台番号をそれぞれコピー

  // RAWチップ (廃止済み。要素が無ければ何もしない)
  const wrap = $("rawChips");
  if (wrap) {
    wrap.innerHTML = "";
    (d.raw || []).forEach(f => {
      const c = document.createElement("div"); c.className = "chip"; c.textContent = f;
      c.addEventListener("click", () => showAssign(f)); wrap.appendChild(c);
    });
  }
  // 履歴への統合保存は上部(pushRecentVehicleの直前)で実施済み。
  toggle("karteForm", false); renderKarte();   // 整備カルテ(車両ごとの作業記録)
  $("result").scrollIntoView({ behavior: "smooth" });
}

/* 割り当てバー */
let pendingVal = null;
function showAssign(v) { pendingVal = v; setText("abVal", v); toggle("assignBar", true); }
function hideAssign() { toggle("assignBar", false); pendingVal = null; }
document.querySelectorAll("#assignBar [data-assign]").forEach(b =>
  b.addEventListener("click", () => {
    if (!pendingVal) return;
    const k = b.dataset.assign;
    const uc = zen2han(pendingVal).toUpperCase().trim();
    if (k === "type") current.type = uc;
    else if (k === "engine") current.engine = uc;
    else if (k === "vin") current.vin = uc;
    else if (k === "plate") current.plate = pendingVal.trim();              // 登録番号は大文字化しない(漢字含む)
    else if (k === "kataShitei") current.kataShitei = uc.replace(/[^0-9]/g, "");
    else if (k === "firstReg") {                                            // YYMM / YYYY年M月 等を解釈
      const m = uc.replace(/[^0-9]/g, "");
      if (m.length === 4) current.firstReg = parseYYMM(m);
      else if (m.length === 6) current.firstReg = { year: +m.slice(0, 4), month: +m.slice(4, 6) };
    } else if (k === "expiry") {
      const m = uc.replace(/[^0-9]/g, "");
      if (m.length === 6) current.expiry = parseYYMMDD(m);
      else if (m.length === 8) current.expiry = new Date(+m.slice(0, 4), +m.slice(4, 6) - 1, +m.slice(6, 8));
    }
    // accにも反映(上書き)してQR解析ボタンの状態と整合
    if (typeof acc !== "undefined") acc[k] = current[k];
    hideAssign(); showResult(current, { fromScan: true });  // 割り当てた値も履歴(DB)へ保存
  }));
$("abClose").addEventListener("click", hideAssign);

/* メンテナンス諸元 [{k,v}] を表形式で表示 */
let shownSpecs = [];        // 現在表示中の諸元(訂正の初期値に使う)
/* 初度登録年月からOBD検査(OBD確認検査)の対象時期かを端末側で判定して諸元行を返す。
   AI任せだと『確証なし』で省かれるため、初度登録が令和3年10月以降なら必ず表示する。 */
function obdSpec() {
  const d = current || {};
  const fr = d.firstReg;
  if (!fr || !fr.year || !fr.month) return null;
  const ym = fr.year * 100 + fr.month;
  if (ym < 202110) return null;   // 令和3年10月より前の初度登録は対象外
  const reg = fr.year + "年" + fr.month + "月";
  // 令和6年10月以降の初度登録は検査が実適用される時期。それ以前は対象車の可能性(型式指定日で確定)。
  const v = (ym >= 202410)
    ? "対象車（初度登録 " + reg + "・令和6年10月〜適用）"
    : "対象車の可能性（初度登録 " + reg + "／型式指定日で確定・車検証備考も確認）";
  return { k: "OBD検査", v: v };
}
/* 諸元のグループ(案C)。上から順に当てはめるので、並び順がそのまま優先順位。 */
const SPEC_GROUPS = [
  { key: "oil",    icon: "🛢", title: "エンジンオイル・油脂", tint: "amber",
    re: /(オイル|粘度|規格|ドレン|エレメント|油量|油脂|グリス|atf|cvt|デフ|ミッション|ギヤ)/ },
  { key: "torque", icon: "🔩", title: "締付トルク", tint: "blue",
    re: /(締付|締め付け|トルク|ナット|ボルト)/ },
  { key: "cool",   icon: "🧊", title: "冷却・ブレーキ", tint: "green",
    re: /(クーラント|冷却水|llc|ラジエータ|サーモ|ブレーキ|フルード|パッド|ライニング|ディスク|ドラム)/ },
  { key: "elec",   icon: "⚡", title: "電装・タイヤ", tint: "purple",
    re: /(バッテリー|電圧|オルタネータ|プラグ|ヒューズ|タイヤ|空気圧|ホイール|リム|ベルト)/ },
  { key: "stamp",  icon: "🔎", title: "打刻位置", tint: "grey", re: /(打刻|刻印)/ },
  { key: "other",  icon: "📋", title: "その他", tint: "grey", re: null },
];
function specGroupOf(k) {
  const t = String(k == null ? "" : k).normalize("NFKC").toLowerCase();
  return SPEC_GROUPS.find(g => g.re && g.re.test(t)) || SPEC_GROUPS[SPEC_GROUPS.length - 1];
}
/* 諸元1項目(名前・値・この項目だけ更新するボタン)。タップでその場編集。 */
function buildSpecItem(s) {
  const item = document.createElement("div"); item.className = "specItem";
  if (s.manual) item.classList.add("specManual");
  const k = document.createElement("div"); k.className = "specK";
  k.textContent = cleanCite(han(s.k));
  // 手で直した値・カルテの実績量は、ひと目で分かるようにバッジを付ける
  if (s.manual) {
    let fromKarte = s.src === "karte";
    if (!fromKarte && _karteFluidMap) {
      try {
        const g = fluidGroupOf(s.k), f = g && _karteFluidMap.get(g.canon), cur = parseLiters(s.v);
        fromKarte = !!(f && cur != null && Math.abs(cur - f.liters) < 0.001);
      } catch (e) {}
    }
    const tag = document.createElement("span");
    tag.className = "specTag" + (fromKarte ? " karte" : "");
    tag.textContent = fromKarte ? "カルテ実績" : "訂正済み";
    tag.title = fromKarte ? "整備カルテに書いた実績量を反映しています" : "手で訂正して保存した値です(AIの再取得でも上書きされません)";
    k.appendChild(tag);
  }
  const v = document.createElement("div"); v.className = "specV";
  // 引用マーカーを除去し、「／」区切りや改行を行分けして見やすく表示
  // 〔ターボ KF-VET〕のような変種見出し(HKSのNA/ターボ・年式違い)は、キー名と同じ小さな青文字の見出し行にする。
  // 「／」→改行の置換の後に差し込む(閉じタグの / を改行に変えないため)
  v.innerHTML = esc(keepUnit(cleanCite(han(s.v)))).replace(/\n/g, "<br>").replace(/\s*[／/]\s*/g, "<br>").replace(/〔([^〕]*)〕/g, '<span class="specVar">$1</span>');
  const up = document.createElement("button"); up.className = "specItemUp"; up.title = "この項目だけAIで最新に更新"; up.textContent = "🔄";
  up.addEventListener("click", e => { e.stopPropagation(); refreshSpecItem(s.k, up); });
  const hint = document.createElement("div"); hint.className = "specTapHint"; hint.textContent = "タップで編集";
  item.append(k, v, up, hint);
  item.addEventListener("click", () => { if (!item.classList.contains("editing")) enterSpecItemEdit(item, s.k); });
  return item;
}
let _karteFluidMap = null;   // 描画中だけ使う、カルテの最新実績(グループ→量)
function renderSpecs(specs, source) {
  try { _karteFluidMap = latestKarteFluids(); } catch (e) { _karteFluidMap = null; }
  shownSpecs = dedupSpecs(normalizeSpecs(specs || []));   // 固まった値は項目ごとに分解し、同義項目の重複は統合して表示
  const realCount = shownSpecs.length;
  // OBD検査対象は初度登録から端末側で判定して必ず表示(未収録なら先頭付近に追加)
  const obd = obdSpec();
  if (obd && !shownSpecs.some(s => /OBD/i.test(String(s.k || "")))) shownSpecs.push(obd);
  // 種類ごとにまとめて並べる: 油脂・油量 → 締付トルク → 打刻位置 → その他(安定ソートで同区分内の順序は維持)
  shownSpecs = shownSpecs.map((s, i) => [s, i]).sort((a, b) => (specCategory(a[0].k) - specCategory(b[0].k)) || (a[1] - b[1])).map(x => x[0]);
  const dl = $("specList"); dl.innerHTML = "";
  toggle("specAiBox", false); $("specAiBox").innerHTML = "";  // 車両が変わったらAI結果をリセット
  toggle("specEditBox", false);
  // 種類ごとのカードに分けて並べる(案C)
  const bag = new Map();
  shownSpecs.forEach(s => {
    const g = specGroupOf(s.k);
    if (!bag.has(g.key)) bag.set(g.key, []);
    bag.get(g.key).push(s);
  });
  SPEC_GROUPS.forEach(g => {
    const items = bag.get(g.key); if (!items || !items.length) return;
    const box = document.createElement("div"); box.className = "spGrp";
    box.innerHTML = '<div class="spGrpHd"><span class="spGrpIco ' + g.tint + '" aria-hidden="true">' + g.icon +
      '</span><h3>' + esc(g.title) + '</h3></div>';
    const body = document.createElement("div"); body.className = "spGrpBody";
    items.forEach(s => body.appendChild(buildSpecItem(s)));
    box.appendChild(body); dl.appendChild(box);
  });
  toggle("specList", shownSpecs.length > 0);
  // 出所ラベル
  const lbl = source === "learned" ? "✓ 訂正保存済みのデータ（この端末に記憶）"
    : source === "db" ? "内蔵データ（参考値）" : "";
  setText("specSource", lbl); toggle("specSource", !!lbl);
  // 訂正ボタンは車両を識別できれば常に出す(保存先キーになる)
  const vk = vehicleKey(current);
  toggle("btnSpecEdit", !!vk);
  // 大型車で基準表(ホイールナットトルク)の1項目だけが出ている時は、AI未取得と同じ扱い(AIで調べるを出す)
  const tableOnly = shownSpecs.length === 1 && source === "db" && !shownSpecs[0].manual && canonSpecKey(shownSpecs[0].k) === "ホイールナット締付トルク";
  // AIで調べるボタンは「保存済み or 内蔵データが無い」時だけ表示
  toggle("btnSpecAI", (shownSpecs.length === 0 || tableOnly) && !!vk);
  // 最新に更新ボタンは、諸元が既にある時に表示(再取得して都度DB更新)
  toggle("btnSpecReload", shownSpecs.length > 0 && !tableOnly && !!vk);
  // 内蔵データが無くても車両を識別できればセクションは出す
  toggle("secSpec", shownSpecs.length > 0 || !!vk);
}

/* 諸元項目をタップ → その場で項目名・値を編集して保存(手動修正) */
function enterSpecItemEdit(item, key) {
  if (!vehicleKey(current)) { uiAlert("車両を識別できないため編集できません(車台番号や指定・類別が必要です)。"); return; }
  const s = shownSpecs.find(x => x.k === key) || { k: key, v: "" };
  item.classList.add("editing"); item.innerHTML = "";
  const ik = document.createElement("input"); ik.type = "text"; ik.className = "seK"; ik.value = s.k; ik.placeholder = "項目名";
  const iv = document.createElement("textarea"); iv.className = "seV"; iv.value = s.v; iv.placeholder = "値・内容"; iv.rows = 2;
  const row = document.createElement("div"); row.className = "specEditInline";
  const save = document.createElement("button"); save.type = "button"; save.className = "btn btn-amber btn-sm"; save.textContent = "保存";
  const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn btn-ghost btn-sm"; cancel.textContent = "取消";
  save.addEventListener("click", () => saveSpecItemInline(key, ik.value.trim(), iv.value.trim(), false));
  cancel.addEventListener("click", () => renderSpecs(shownSpecs, "learned"));
  iv.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save.click(); });
  row.append(save, cancel);
  if (isManager()) {   // 諸元の削除は管理者のみ(未ログインの個人利用も可)
    const del = document.createElement("button"); del.type = "button"; del.className = "btn btn-ghost btn-sm"; del.textContent = "削除";
    del.addEventListener("click", () => { if (confirm("この項目を削除しますか？")) saveSpecItemInline(key, "", "", true); });
    row.append(del);
  }
  item.append(ik, iv, row);
  iv.focus();
}
/* 新しい諸元項目を1件、その場編集で追加 */
function addSpecItemInline() {
  if (!vehicleKey(current)) { uiAlert("車両を識別できないため追加できません(車台番号や指定・類別が必要です)。"); return; }
  toggle("secSpec", true); toggle("specList", true);
  const item = document.createElement("div"); item.className = "specItem editing";
  const ik = document.createElement("input"); ik.type = "text"; ik.className = "seK"; ik.placeholder = "項目名(例: エンジンオイル量)";
  const iv = document.createElement("textarea"); iv.className = "seV"; iv.placeholder = "値・内容"; iv.rows = 2;
  const row = document.createElement("div"); row.className = "specEditInline";
  const save = document.createElement("button"); save.type = "button"; save.className = "btn btn-amber btn-sm"; save.textContent = "保存";
  const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "btn btn-ghost btn-sm"; cancel.textContent = "取消";
  save.addEventListener("click", () => saveSpecItemInline(null, ik.value.trim(), iv.value.trim(), false));
  cancel.addEventListener("click", () => renderSpecs(shownSpecs, "learned"));
  ik.addEventListener("keydown", e => { if (e.key === "Enter") iv.focus(); });
  row.append(save, cancel);
  item.append(ik, iv, row);
  $("specList").appendChild(item);
  item.scrollIntoView({ block: "center", behavior: "smooth" });
  ik.focus();
}
function saveSpecItemInline(oldKey, newKey, newVal, remove) {
  let specs = shownSpecs.slice();
  const idx = specs.findIndex(x => x.k === oldKey);
  if (remove) { if (idx >= 0) specs.splice(idx, 1); }
  else {
    if (!newKey) { uiAlert("項目名を入力してください。"); return; }
    // 手動修正としてマーク(AI更新でも保持)。手入力した時刻(at)を刻む=これより古いカルテ記載には勝つ。
    // 何も変えずに保存しただけなら元の時刻を保つ(開いて保存しただけでカルテより新しくならない)。
    const prev = idx >= 0 ? specs[idx] : null;
    const unchanged = prev && prev.manual && prev.k === newKey && prev.v === newVal;
    const item = unchanged ? prev : manualSpec(newKey, newVal, Date.now());
    if (idx >= 0) specs[idx] = item; else specs.push(item);
  }
  setLearned(vehicleKey(current), { specs });
  saveVehicleAiData(specs, null);
  registerVehicleToDB({ silent: true });
  renderSpecs(specs, "learned");
}

/* =========================================================
   整備カルテ(車両ごとの作業記録) — 写真OCR不要・手入力/音声入力
   履歴レコードの karte 配列に保存し、社内共有(union同期)
   ========================================================= */
/* 2端末で同時追加しても両方残るよう id で統合(削除は deleted フラグでソフト削除) */
function mergeKarte(a, b) {
  const m = {};
  [...(a || []), ...(b || [])].forEach(e => {
    if (!e || !e.id) return;
    const p = m[e.id];
    if (!p || String(e.at || "") > String(p.at || "")) m[e.id] = e;
  });
  return Object.values(m).sort((x, y) =>
    String(y.date || "").localeCompare(String(x.date || "")) || String(y.at || "").localeCompare(String(x.at || "")));
}
function getKarteList() {
  const e = findHistEntry(getHistory(), current);
  return mergeKarte(e && e.karte, []).filter(k => !k.deleted);
}
/* 担当者テキスト→店舗メンバーを特定。まず高速な文字照合、外れたらAIで漢字↔カナ↔かな↔ローマ字・
   苗字/名前だけの表記ゆれを判別する(よみの事前登録は不要)。結果{uid,name} or null。 */
async function resolveKarteOwner(staff) {
  staff = (staff || "").trim();
  if (!staff || !window.Cloud || !window.Cloud.resolveMember) return null;
  const quick = window.Cloud.resolveMember(staff);
  if (quick) return quick;
  const members = (window.Cloud.tenantMembers && window.Cloud.tenantMembers()) || [];
  if (!members.length) return null;
  // メンバーが1人＝担当者は自明。AIを使わず本人に割当。
  if (members.length === 1) return { uid: members[0].uid, name: members[0].name };
  try {
    const list = members.map((m, i) => (i + 1) + ". " + m.name).join("\n");
    const prompt = "整備カルテの『担当者』欄の入力が、下の店舗メンバー一覧の誰を指すか判定してください。\n" +
      "入力は氏名の一部(苗字だけ/名前だけ)のことや、漢字・カタカナ・ひらがな・ローマ字の違いがあります。読み(発音)が一致すれば同一人物とみなします。\n" +
      "担当者の入力: 「" + staff + "」\n\nメンバー一覧:\n" + list +
      "\n\n該当する人の番号を半角数字で1つだけ返してください。確信が持てない/該当なしは 0。数字以外は出力しないこと。";
    const r = await geminiAsk(prompt, { mode: "flash", maxTokens: 8 });
    const n = parseInt(String((r && r.text) || "").replace(/[^0-9]/g, ""), 10);
    if (n >= 1 && n <= members.length) return { uid: members[n - 1].uid, name: members[n - 1].name };
  } catch (e) {}
  return null;
}
/* 担当者をAI込みで特定してから保存(担当変更で編集権限を移すため)。 */
async function saveKarteSmart(entry) {
  try { entry._owner = await resolveKarteOwner(entry.staff || ""); } catch (e) { entry._owner = undefined; }
  saveKarteEntry(entry);
}
function saveKarteEntry(entry) {
  let e = findHistEntry(getHistory(), current);
  if (!e) { addHistory(current); e = findHistEntry(getHistory(), current); if (!e) return; }
  const h2 = getHistory();
  const t = findHistEntry(h2, current); if (!t) return;
  const list = (t.karte || []).slice();
  const idx = list.findIndex(k => k.id === entry.id);
  // 編集権限は「担当者(staff)」に従う。担当者名がメンバーとして特定できれば、その人を編集権限者(by)にする。
  // → 担当をAからBへ変更して保存すると、編集権限もBへ移る。特定できない自由入力時は記入者を維持。
  // 担当者の特定結果。事前にAIで判別済み(_owner)ならそれを優先、無ければ高速な文字照合。
  const owner = (entry._owner !== undefined) ? entry._owner
    : ((window.Cloud && window.Cloud.resolveMember) ? window.Cloud.resolveMember(entry.staff || "") : null);
  delete entry._owner;
  if (idx >= 0) {
    const prev = list[idx];
    if (owner) { entry.by = owner.uid; entry.byName = owner.name; }
    else { entry.by = prev.by || null; entry.byName = prev.byName || entry.staff || null; }
    list[idx] = entry;
  } else {
    if (owner) { entry.by = owner.uid; entry.byName = owner.name; }
    else {
      entry.by = (window.Cloud && window.Cloud.myUid && window.Cloud.myUid()) || null;
      entry.byName = (window.Cloud && window.Cloud.myName && window.Cloud.myName()) || entry.staff || null;
    }
    list.unshift(entry);
  }
  t.karte = list; t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(h2));
  if (window.Cloud) window.Cloud.pushRecord(t);   // 社内共有へ
  if (!entry.auto) { try { reconcileFluidsFromKarte(entry); } catch (e) {} }   // 油脂類の実績量で諸元を自動更新(AI自動記録は対象外)
}
/* カルテ編集・削除の権限: 未ログイン(個人利用)=可 / 管理者=常に可 /
   従業員=「担当者」に指定された本人のみ。担当を別メンバーへ変えると編集権限もその人へ移る。 */
function canEditKarte(k) {
  if (!window.Cloud || !window.Cloud.isLoggedIn || !window.Cloud.isLoggedIn()) return true;
  if (window.Cloud.isManager && window.Cloud.isManager()) return true;
  const uid = (window.Cloud.myUid && window.Cloud.myUid()) || "";
  // 担当者名がメンバーとして特定できれば、その担当者だけが編集可(担当変更で権限が移る)
  const owner = (k && k.staff && window.Cloud.resolveMember) ? window.Cloud.resolveMember(k.staff) : null;
  if (owner) return owner.uid === uid;
  // 担当者が特定できない(自由入力/未登録)場合は、記入者本人のみ
  if (k && k.by) return k.by === uid;
  return !!(k && k.byName && k.byName === (window.Cloud.myName && window.Cloud.myName()));
}
/* ===== 作業点数(紙に書いてあった場合だけ保存)と整備作業明細書の印刷 =====
   カルテ1件に items=[{n:作業名, p:点数|null, s:"memo"(紙の記載)|"man"(手入力)}] と rate(点単価・円)を持つ。
   メカノAIは点数を計算・推定しない(標準作業点数表のデータは持たない)。手書き書類の写真を読み取った時に紙へ点数が書かれていればそのまま保存し、
   書かれていなければ従来どおり 作業・部品・数量 だけを保存する。点数の自動付与は別の個人用ツール(tensu-tool)側で行う。 */
const LABOR_LS = "ss_labor";   // {rate: 点単価(円), shop: 印刷に出す店名}  端末ごとの設定
function laborCfg() { try { return JSON.parse(localStorage.getItem(LABOR_LS) || "{}") || {}; } catch (e) { return {}; } }
function saveLaborCfg(patch) { try { localStorage.setItem(LABOR_LS, JSON.stringify(Object.assign(laborCfg(), patch))); } catch (e) {} }
const ptsNum = v => { const n = parseFloat(han(String(v == null ? "" : v)).replace(/[^\d.]/g, "")); return isFinite(n) ? Math.round(n * 10) / 10 : null; };
const fmtPts = p => (p == null ? "—" : (Math.round(p * 10) / 10).toFixed(1));
const yen = n => "¥" + Math.round(n).toLocaleString("ja-JP");
function cleanItems(arr) {
  return (Array.isArray(arr) ? arr : []).map(it => {
    const n = String((it && it.n) || "").trim(); if (!n) return null;
    return { n, p: ptsNum(it.p), s: it.s === "man" ? "man" : "memo" };   // Firestoreはundefined不可なので必ず3項目そろえる
  }).filter(Boolean);
}
const sumPts = items => (items || []).reduce((a, it) => a + (it.p || 0), 0);
/* 点数が1つも無い作業リストは保存しない(従来どおり 作業・部品・数量 だけのカルテにする) */
const itemsWithPts = items => (items.some(it => it.p != null) ? items : []);
/* 作業点数の編集欄(追加フォーム・その場編集で共用)。点数が無い間は「＋ 作業点数を記入」だけ出して普段の見た目を変えない。
   host内に描画して {get(), set(items)} を返す。get() → {items:[{n,p,s}], rate:点単価|null}。点単価・店名は端末に記憶する。 */
function buildItemsEditor(host, init, opts) {
  opts = opts || {};
  const cfg0 = laborCfg();
  let items = cleanItems(init), opened = false;
  host.innerHTML =
    '<button type="button" class="btn btn-ghost btn-sm kPtsOpen">＋ 作業点数を記入</button>' +
    '<div class="kPts">' +
      '<div class="kPtsHead"><span class="fld">作業点数</span></div>' +
      '<div class="kPtsRows"></div>' +
      '<div class="kPtsAct"><button type="button" class="btn btn-ghost btn-sm kPtsAdd">＋ 作業を追加</button></div>' +
      '<div class="kPtsSum"></div>' +
      '<div class="kPtsCfg"><label>点単価(円/点)<input type="text" inputmode="numeric" class="kPtsRate" placeholder="例: 7500"></label>' +
      '<label>店名(印刷用)<input type="text" class="kPtsShop" placeholder="例: ○○自動車"></label></div>' +
    '</div>';
  const q = s => host.querySelector(s);
  const openBtn = q(".kPtsOpen"), box = q(".kPts"), rowsEl = q(".kPtsRows"), sumEl = q(".kPtsSum"), rateEl = q(".kPtsRate"), shopEl = q(".kPtsShop");
  rateEl.value = (opts.rate != null && opts.rate !== "" ? opts.rate : cfg0.rate) || "";
  shopEl.value = cfg0.shop || "";
  const rateVal = () => { const n = parseInt(han(rateEl.value).replace(/[^\d]/g, ""), 10); return n > 0 ? n : null; };
  const vis = () => { const on = opened || items.length > 0; box.style.display = on ? "" : "none"; openBtn.style.display = on ? "none" : ""; };
  const updSum = () => {
    const t = sumPts(items), r = rateVal();
    sumEl.innerHTML = items.length ? '合計 <b>' + fmtPts(t) + '</b> 点' + (r ? ' × ' + r.toLocaleString("ja-JP") + '円 ＝ 工賃 <b>' + yen(t * r) + '</b>' : "") : "";
  };
  const draw = () => {
    rowsEl.innerHTML = "";
    items.forEach((it, i) => {
      const row = document.createElement("div"); row.className = "kPtsRow";
      const n = document.createElement("input"); n.type = "text"; n.className = "kPtsN"; n.value = it.n; n.setAttribute("aria-label", "作業名");
      const p = document.createElement("input"); p.type = "text"; p.inputMode = "decimal"; p.className = "kPtsP"; p.value = it.p == null ? "" : it.p; p.placeholder = "点"; p.setAttribute("aria-label", "点数");
      const tag = document.createElement("span");
      const setTag = () => { tag.className = "kPtsTag"; tag.textContent = it.p == null ? "" : (it.s === "memo" ? "記載" : ""); };   // 紙に書いてあった点数だけ「記載」と表示
      const del = document.createElement("button"); del.type = "button"; del.className = "kPtsDel"; del.textContent = "×"; del.setAttribute("aria-label", "この行を削除");
      n.addEventListener("input", () => { it.n = n.value; });
      p.addEventListener("input", () => { it.p = ptsNum(p.value); it.s = "man"; setTag(); updSum(); });
      del.addEventListener("click", () => { items.splice(i, 1); draw(); updSum(); vis(); });
      const pw = document.createElement("div"); pw.className = "kPtsPw"; pw.append(p, tag);   // 点数の入力欄の真下に「記載」を小さく添える(作業名の幅を確保)
      setTag(); row.append(n, pw, del); rowsEl.appendChild(row);
    });
  };
  const addRow = () => { opened = true; items.push({ n: "", p: null, s: "man" }); draw(); updSum(); vis(); const ns = rowsEl.querySelectorAll(".kPtsN"); if (ns.length) ns[ns.length - 1].focus(); };
  openBtn.addEventListener("click", addRow);
  q(".kPtsAdd").addEventListener("click", addRow);
  rateEl.addEventListener("input", () => { saveLaborCfg({ rate: rateVal() }); updSum(); });
  shopEl.addEventListener("input", () => saveLaborCfg({ shop: shopEl.value.trim() }));
  draw(); updSum(); vis();
  return {
    get: () => ({ items: itemsWithPts(cleanItems(items)), rate: rateVal() }),
    set: (list) => { items = cleanItems(list); draw(); updSum(); vis(); },
  };
}
/* 部品欄の文字列 → [{n:部品名, q:数量}](数字始まりのトークンを直前の部品名の数量とみなす。カード表示・印刷で共用) */
function parseKarteParts(val) {
  if (!val) return [];
  const toks = String(val).split(/[、,，・\s]+/).map(s => han(s).trim()).filter(Boolean);
  const rows = []; let name = [];
  toks.forEach(t => { if (/^\d/.test(t) && name.length) { rows.push({ n: name.join(" "), q: t }); name = []; } else name.push(t); });
  if (name.length) rows.push({ n: name.join(" "), q: "" });
  return rows;
}
/* ===== 整備カルテの写真 =====
   写真はFirestoreに入れられない(1車両の全カルテが1ドキュメントで上限1MB)。
   Firebase Storageに置き、カルテには {p: 置き場所, u: 表示用URL} だけを持つ。
   圧縮は強め: 長辺1000pxに縮めたうえで、1枚150KBに収まるまで品質を落とす。 */
const KPIC_MAX_DIM = 1000, KPIC_MAX_BYTES = 150 * 1024;
async function karteJpegBlob(file) {
  const img = await loadImageEl(file);
  const sc = Math.min(1, KPIC_MAX_DIM / Math.max(img.width || 1, img.height || 1));
  const w = Math.max(1, Math.round((img.width || 1) * sc)), h = Math.max(1, Math.round((img.height || 1) * sc));
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  c.getContext("2d").drawImage(img, 0, 0, w, h);
  const toBlob = q => new Promise(res => { try { c.toBlob(res, "image/jpeg", q); } catch (e) { res(null); } });
  let blob = null;
  for (const q of [0.55, 0.45, 0.35, 0.25]) {
    blob = await toBlob(q);
    if (blob && blob.size <= KPIC_MAX_BYTES) break;
  }
  return blob;
}
let karteFormPics = [];        // 入力中の写真 [{p,u}=保存済み / {blob,url,isNew}=これから上げる]
let karteFormPicsRemoved = []; // 「×」で外した保存済み写真の置き場所(保存時にStorageからも消す)
function kartePicsAllowed() {
  try { return !!(window.Cloud && window.Cloud.canKartePhoto && window.Cloud.canKartePhoto()); } catch (e) { return false; }
}
function renderKartePics() {
  const row = $("kPicRow"); if (!row) return;
  row.innerHTML = karteFormPics.map((p, i) =>
    '<div class="kPic"><img src="' + esc(p.u || p.url || "") + '" alt="">' +
    '<button type="button" class="kPicDel" data-i="' + i + '" aria-label="この写真を外す">×</button>' +
    (p.isNew ? '<span class="kPicTag">' + (p.kb ? p.kb + "KB" : "新規") + '</span>' : "") + '</div>').join("");
  row.querySelectorAll(".kPicDel").forEach(b => b.addEventListener("click", () => {
    const i = Number(b.dataset.i), p = karteFormPics[i];
    if (p && p.isNew && p.url) { try { URL.revokeObjectURL(p.url); } catch (e) {} }
    if (p && p.p) karteFormPicsRemoved.push(p.p);
    karteFormPics.splice(i, 1); renderKartePics();
  }));
  const hint = $("kPicHint");
  if (hint) hint.textContent = karteFormPics.length
    ? karteFormPics.length + "枚。×で外せます。保存すると小さく圧縮して記録します。"
    : "作業前・作業後、摩耗や損傷、品番の写し などに。小さく圧縮して保存します。";
}
async function addKartePics(files) {
  const list = [].slice.call(files || []).filter(f => f && /^image\//.test(f.type || ""));
  if (!list.length) return;
  const hint = $("kPicHint");
  if (hint) hint.textContent = "写真を圧縮しています…";
  for (const f of list) {
    try {
      const blob = await karteJpegBlob(f);
      if (blob) karteFormPics.push({ blob: blob, url: URL.createObjectURL(blob), isNew: true, kb: Math.round(blob.size / 1024) });
    } catch (e) {}
  }
  renderKartePics();
}
/* 保存時: 新しい写真を上げ、外した写真を消して、カルテに残す配列を返す */
async function saveKartePics(karteId) {
  const out = [];
  let ng = 0;
  for (const p of karteFormPics) {
    if (p && p.p) { out.push({ p: p.p, u: p.u || "" }); continue; }   // 既存はそのまま
    if (!p || !p.blob) continue;
    if (!kartePicsAllowed()) { ng++; continue; }
    try { const r = await window.Cloud.uploadKartePhoto(p.blob, karteId); if (r) out.push(r); else ng++; } catch (e) { ng++; }
  }
  // 黙って消さない。上げられなかった時は、作業内容は保存したうえでその事実を伝える。
  if (ng) uiAlert(ng + "枚の写真を保存できませんでした。\n作業内容は保存されています。\n通信状態を確かめて、『編集』から入れ直してください。", "写真が保存できません");
  for (const path of karteFormPicsRemoved) {
    try { await window.Cloud.deleteKartePhoto(path); } catch (e) {}
  }
  karteFormPicsRemoved = [];
  return out;
}
/* 写真をタップで拡大(カード・印刷プレビュー共用) */
function openKartePicView(url) {
  if (!url) return;
  const ov = document.createElement("div");
  ov.className = "kPicView";
  ov.innerHTML = '<img src="' + esc(url) + '" alt=""><button type="button" class="kPicClose" aria-label="閉じる">×</button>';
  const close = () => { try { ov.remove(); } catch (e) {} };
  ov.addEventListener("click", close);
  document.body.appendChild(ov);
}
document.addEventListener("click", e => {
  const th = e.target && e.target.closest && e.target.closest(".kPicTh");
  if (th) openKartePicView(th.dataset.full || th.src);
});
/* 作業ごとのまとまり jobs=[{w:"作業名", p:[{n:部品名, q:数量}]}]
   「どの作業で、どの部品を使ったか」を、紙に書かれた対応(同じ行・同じ囲み・並び順)の範囲でAIが結び付けた結果。
   対応が分からない部品は w:"" のまとまりに入れ、画面では「その他の部品・材料」として最後に出す。
   ※ k.work / k.parts の文字列は従来どおり持つ。印刷・油脂量の反映・診断への受け渡しは文字列側を使うので、
     jobs が無い(古い記録・AIが対応を付けられなかった記録)なら、今までどおりの2本立て表示に戻るだけ。 */
function cleanKarteJobs(arr) {
  return (Array.isArray(arr) ? arr : []).map(g => {
    const w = han(String((g && g.w) || "")).trim();
    const p = (Array.isArray(g && g.p) ? g.p : []).map(x => {
      const n = han(String((x && x.n) || "")).trim();
      return n ? { n: n, q: han(String((x && x.q) == null ? "" : x.q)).trim() } : null;   // Firestoreはundefined不可
    }).filter(Boolean);
    return (w || p.length) ? { w: w, p: p } : null;
  }).filter(Boolean);
}
function jobsWorkText(jobs) { return jobs.filter(g => g.w).map(g => g.w).join("\n"); }
function jobsPartsText(jobs) {
  const rows = []; jobs.forEach(g => g.p.forEach(x => rows.push(x.q ? x.n + " " + x.q : x.n)));
  return rows.join("\n");
}
/* AIが返した jobs を採用してよいか。作業・部品がjobs側で1件でも減っていたら採用しない
   (まとめ方を綺麗にするために記録が消えるのは本末転倒) */
function jobsCoverOk(jobs, workText, partsText) {
  if (!jobs.length) return false;
  const wN = String(workText || "").split(/[、,，\n]+/).map(t => t.trim()).filter(Boolean).length;
  const pN = parseKarteParts(partsText).length;
  const jw = jobs.filter(g => g.w).length;
  const jp = jobs.reduce((a, g) => a + g.p.length, 0);
  return jw >= wN && jp >= pN && (jw + jp) > 0;
}
/* 印刷用の整備作業明細書(A4縦)。誰が見ても分かるよう 見出し・車両情報・作業(点数/工賃)・部品・備考・確認欄 に整える */
function karteSheetHtml(k) {
  const cfg = laborCfg(), f = currentVehicleFacts(), c = current || {};
  const items = cleanItems(k.items), rate = Number(k.rate) || 0;
  const total = sumPts(items);
  const t = v => esc(keepUnit(han(String(v == null ? "" : v))));
  const cell = (label, val, cls) => '<div class="psCell' + (cls ? " " + cls : "") + '"><div class="psL">' + label + '</div><div class="psV">' + (val ? t(val) : "&nbsp;") + '</div></div>';
  const d0 = new Date(), today = d0.getFullYear() + "/" + String(d0.getMonth() + 1).padStart(2, "0") + "/" + String(d0.getDate()).padStart(2, "0");
  const dateTxt = String(k.date || "").replace(/^(\d{4})-(\d{2})-(\d{2})$/, (m, y, mo, d) => y + "年" + Number(mo) + "月" + Number(d) + "日");
  const carName = [f.model, c.type].filter(Boolean).join("　");
  let workRows = "";
  if (items.length) {
    workRows = items.map((it, i) => '<tr><td class="no">' + (i + 1) + '</td><td>' + t(it.n) + '</td><td class="r pt">' + fmtPts(it.p) + '</td>' + (rate ? '<td class="r wg">' + (it.p != null ? yen(it.p * rate) : "—") + '</td>' : "") + '</tr>').join("") +
      '<tr class="psTot"><td colspan="2" class="r">合計</td><td class="r pt">' + fmtPts(total) + '</td>' + (rate ? '<td class="r wg">' + yen(total * rate) + '</td>' : "") + '</tr>';
  } else {
    const lines = String(k.work || "").split(/[、,，\n]+/).map(s => han(s).trim()).filter(Boolean);
    workRows = (lines.length ? lines : [""]).map((s, i) => '<tr><td class="no">' + (lines.length ? i + 1 : "") + '</td><td>' + t(s) + '</td><td class="r pt">—</td>' + (rate ? '<td class="r wg">—</td>' : "") + '</tr>').join("");
  }
  const parts = parseKarteParts(k.parts);
  const partsRows = parts.map((p, i) => '<tr><td class="no">' + (i + 1) + '</td><td>' + t(p.n) + '</td><td class="r">' + t(p.q) + '</td></tr>').join("");
  return '<div class="ps">' +
    '<div class="psTop"><div class="psShop">' + (cfg.shop ? t(cfg.shop) : "&nbsp;") + '</div><div class="psTtl">整備作業明細書</div><div class="psIssue">発行日 ' + today + '</div></div>' +
    '<div class="psGrid">' +
      cell("作業日", dateTxt || k.date, "w2") + cell("担当者", k.staff, "w2") +
      cell("お客様（使用者）", c.name, "w2") + cell("登録番号", c.plate, "w2") +
      cell("車名・型式", carName, "w2") + cell("走行距離", k.odo ? han(String(k.odo)) + " km" : "", "w2") +
      cell("車台番号", c.vin, "w4") +
    '</div>' +
    '<div class="psSec">作業内容</div>' +
    '<table class="psTbl"><thead><tr><th class="no">No.</th><th>作業項目</th><th class="r pt">標準点数</th>' + (rate ? '<th class="r wg">工賃（' + rate.toLocaleString("ja-JP") + '円/点）</th>' : "") + '</tr></thead><tbody>' + workRows + '</tbody></table>' +
    (parts.length ? '<div class="psSec">交換部品・使用材料</div><table class="psTbl"><thead><tr><th class="no">No.</th><th>部品・材料名</th><th class="r">数量</th></tr></thead><tbody>' + partsRows + '</tbody></table>' : "") +
    (k.cost ? '<div class="psCost"><span>ご請求額（記載）</span><b>' + yen(Number(han(String(k.cost)).replace(/[^\d]/g, "")) || 0) + '</b></div>' : "") +
    (((k.photos || []).filter(p => p && p.u).length)
      ? '<div class="psSec">作業写真</div><div class="psPics">' +
        (k.photos || []).filter(p => p && p.u).slice(0, 6).map(p => '<img src="' + esc(p.u) + '" alt="">').join("") + '</div>'
      : "") +
    '<div class="psSec">備考・申し送り</div><div class="psNote">' + (k.note ? t(k.note).replace(/\n/g, "<br>") : "&nbsp;") + '</div>' +
    '<div class="psSign"><div><span>担当者</span></div><div><span>確認</span></div><div><span>お客様確認</span></div></div>' +
  '</div>';
}
function printKarte(k) {
  const old = document.getElementById("printSheet"); if (old) old.remove();
  const el = document.createElement("div"); el.id = "printSheet"; el.innerHTML = karteSheetHtml(k);
  document.body.appendChild(el);
  document.body.classList.add("printing");
  const done = () => { document.body.classList.remove("printing"); window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  setTimeout(() => { try { window.print(); } catch (e) { done(); uiAlert("この端末では印刷を開始できませんでした。"); } }, 80);
}
/* 別アプリ「作業点数ツール」へのリンク(自社専用)。運営アカウント、または機能フラグ features.tensu が付いた店舗にだけ表示する。
   点数表データ・点数の仕組みはメカノAIには無い。開くときは型式/原動機型式/車名だけをURLの#以降(サーバーに送られない部分)で渡す。 */
const TENSU_URL = "https://tomo-design.github.io/tensu-app/";
function tensuAllowed() {
  if (getAppMode() === "personal") return false;   // Pocket(個人版)には出さない(自社の法人向け機能)
  try { const c = window.Cloud; return !!(c && c.isLoggedIn && c.isLoggedIn() && ((c.isSuper && c.isSuper()) || (c.tenantFeature && c.tenantFeature("tensu")))); } catch (e) { return false; }
}
function refreshTensuBtn() { toggle("btnTensu", tensuAllowed() && !!vehicleKey(current)); }
$("btnTensu") && $("btnTensu").addEventListener("click", () => {
  const f = currentVehicleFacts();
  const info = { t: current.type || "", e: (current.engine && current.engine !== "—") ? current.engine : "", n: f.model || "" };
  const enc = btoa(unescape(encodeURIComponent(JSON.stringify(info)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  window.open(TENSU_URL + "#v=" + enc, "_blank", "noopener");
});
/* ===== 申し送り（次回への引き継ぎ） =====
   カルテのメモに「次回車検時に交換」と書いても、次の入庫でカルテを開き、
   畳まれた日付グループを展開した人にしか見えない。入庫ごとに担当が替わる現場では
   「書いた本人しか知らない情報」になってしまう。
   そこで申し送りはカルテの独立した項目(next)にし、車両を読み込んだ時点で必ず画面に出す。
   対応済みにできるのは記入者だけではない(次に触った人が消せなければ意味がない)。
   記録自体は消さず、いつ・誰が対応したかをカルテに残す。 */
function handoversIn(list) {
  return (list || []).filter(k => k && k.next && String(k.next).trim() && !k.nextAt);
}
/* 表示中の車両の、未対応の申し送り */
function openHandovers() {
  try { return handoversIn(getKarteList()); } catch (e) { return []; }
}
/* 履歴ID指定。入庫ボードから表示中でない車両のポップアップを開く時に使う
   (currentを見ると別の車の申し送りを出してしまう) */
function handoversForRid(rid) {
  try { return handoversOfHist(rid ? (getHistory() || []).find(x => x.rid === rid) : null); } catch (e) { return []; }
}
function handoversOfHist(h) {
  return h ? handoversIn(mergeKarte(h.karte, []).filter(k => !k.deleted)) : [];
}
function handoverMeta(k) {
  // 走行距離は桁区切りで読ませる(ここは警告なので一目で読めることを優先)
  return [dispText(k.date), k.odo ? Number(k.odo).toLocaleString("ja-JP") + "km" : "", k.staff ? han(k.staff) : ""].filter(Boolean).join(" ／ ");
}
function renderHandover() {
  const box = $("vhHandover"); if (!box) return;
  const list = (current && vehicleKey(current)) ? openHandovers() : [];
  if (!list.length) { box.innerHTML = ""; toggle("vhHandover", false); return; }
  // 「次回車検時に」の申し送りがある車は満了日も添える(その『次回』がいつなのかが分かる)
  const onShaken = list.some(k => /車検|継続検査/.test(String(k.next)));
  const exp = (onShaken && current.expiry)
    ? '<div class="hoExp">車検満了 ' + esc(fmtYMD(current.expiry)) + esc(expiryLeftText(current.expiry)) + '</div>' : "";
  box.innerHTML = '<h2 class="vhCardTtl">🔔 前回からの申し送り' + (list.length > 1 ? '<span class="n">' + list.length + '件</span>' : "") + '</h2>' + exp +
    '<div class="hoList">' + list.map(k =>
      '<div class="hoItem"><div class="hoTxt">' + esc(keepUnit(han(String(k.next)))) + '</div>' +
      '<div class="hoMeta">' + esc(handoverMeta(k)) + ' の記録より</div>' +
      '<button type="button" class="hoDone" data-ho="' + esc(k.id) + '">✓ 対応済みにする</button></div>').join("") + '</div>';
  box.querySelectorAll(".hoDone").forEach(b => b.addEventListener("click", () => markHandoverDone(b.dataset.ho)));
  toggle("vhHandover", true);
}
async function markHandoverDone(id) {
  const k = openHandovers().find(x => x.id === id); if (!k) return;
  const ok = await uiConfirm(String(k.next) + "\n\nこの申し送りを「対応済み」にします。車両画面には出なくなります（記録はカルテに残ります）。",
    { title: "申し送りを対応済みにする", okText: "対応済みにする" });
  if (!ok) return;
  const me = (window.Cloud && window.Cloud.myName && window.Cloud.myName()) || "";
  saveKarteEntry(Object.assign({}, k, { nextAt: new Date().toISOString(), nextBy: me, at: new Date().toISOString() }));
  renderHandover(); renderKarte();
}
/* カルテ1件の中の申し送り表示(対応済みは取り消し線で残す) */
function nextBlockHtml(k) {
  if (!k || !k.next || !String(k.next).trim()) return "";
  const done = !!k.nextAt;
  const who = done ? ('<div class="kNextWho">' + esc([dispText(String(k.nextAt).slice(0, 10)), k.nextBy ? han(k.nextBy) : ""].filter(Boolean).join(" ／ ")) + ' 対応済み</div>') : "";
  return '<div class="kNextBlk' + (done ? " done" : "") + '"><div class="kNextHd">' + (done ? "✓ 申し送り（対応済み）" : "🔔 次回への申し送り") + '</div>' +
    '<div class="kNextTxt">' + esc(keepUnit(han(String(k.next)))) + '</div>' + who + '</div>';
}
function renderKarte() {
  try { renderHandover(); } catch (e) {}
  try { fillNextInsp(); } catch (e) {}
  try { refreshTensuBtn(); } catch (e) {}
  const box = $("karteList"); if (!box) return;
  const cntEl = $("karteCount");
  box.innerHTML = "";
  if (!current || !vehicleKey(current)) { box.innerHTML = '<div class="hint">車両を読み込むと、その車の作業記録を残せます。まず車検証をスキャンするか、履歴/検索から車両を開いてください。</div>'; if (cntEl) cntEl.textContent = ""; return; }
  const list = getKarteList();
  if (cntEl) cntEl.textContent = list.length ? "（" + list.length + "件）" : "";
  if (!list.length) { box.innerHTML = '<div class="hint">まだ記録がありません。「＋ 記録を追加」から作業内容を残せます。</div>'; return; }
  // 日付ごとにグループ化して折りたたみ表示(最新の日付グループだけ開く)。list は新しい順。
  const groups = [];
  const gIndex = {};
  list.forEach(k => {
    const key = dispText(k.date) || "日付なし";
    if (gIndex[key] == null) { gIndex[key] = groups.length; groups.push({ key: key, items: [] }); }
    groups[gIndex[key]].items.push(k);
  });
  groups.forEach((g, gi) => {
    const fold = document.createElement("details"); fold.className = "kDayFold"; if (gi === 0) fold.open = true;
    const sum = document.createElement("summary"); sum.className = "kDaySum";
    sum.innerHTML = '<span class="kDayDate">' + esc(g.key) + '</span>' + (g.items.length > 1 ? '<span class="kDayCnt">' + g.items.length + '</span>' : '');
    fold.appendChild(sum);
    g.items.forEach(k => fold.appendChild(buildKarteCard(k)));
    box.appendChild(fold);
  });
}
/* カルテ1件分のカードDOMを生成(renderKarteの日付グループ内に並べる) */
function buildKarteCard(k) {
    const card = document.createElement("div"); card.className = "karteItem";
    // ヘッダー: 走行/担当 + 編集・削除 (日付は上の折りたたみ見出しに表示)
    const head = document.createElement("div"); head.className = "kHead";
    const metaBits = [k.odo ? han(String(k.odo)) + "km" : "", k.staff ? "担当: " + esc(han(k.staff)) : ""].filter(Boolean).map(s => '<span class="kMetaBit">' + s + '</span>');
    head.innerHTML = '<span class="kDate">' + (metaBits.join(' <i class="kSep">・</i> ') || '<i class="kSep">記録</i>') + '</span>';
    const btns = document.createElement("div"); btns.className = "kBtns";
    const prt = document.createElement("button"); prt.className = "kPrint"; prt.textContent = "🖨 印刷"; prt.setAttribute("aria-label", "この記録を明細書として印刷");
    prt.addEventListener("click", () => printKarte(k));
    btns.appendChild(prt);
    if (canEditKarte(k)) {   // 記入者本人・管理者のみ 編集/削除ボタンを表示
      const edit = document.createElement("button"); edit.className = "kEdit"; edit.textContent = "編集";
      edit.addEventListener("click", () => editKarteInline(card, k));
      const del = document.createElement("button"); del.className = "kDel"; del.textContent = "削除";
      del.addEventListener("click", () => {
        if (!confirm("この記録を削除しますか？")) return;
        // 記録と一緒に写真も保存先から消す(残しても見る手段が無く、容量だけ食うため)
        (Array.isArray(k.photos) ? k.photos : []).forEach(p => {
          if (p && p.p && window.Cloud && window.Cloud.deleteKartePhoto) { try { window.Cloud.deleteKartePhoto(p.p); } catch (e) {} }
        });
        saveKarteEntry(Object.assign({}, k, { deleted: true, photos: [], at: new Date().toISOString() }));
        renderKarte();
      });
      btns.append(edit, del);
    }
    head.appendChild(btns);
    // 本文: 作業・部品は「、,改行」で分割して箇条書き。費用・メモは1行。
    const body = document.createElement("div"); body.className = "kBody";
    const block = (label, val) => {
      if (!val) return "";
      // 区切りは「改行・読点・カンマ」のみ。スペース/中黒(・)では分割しない(N・mや空けた表記を壊さない)
      const items = String(val).split(/[、,，\n]+/).map(s => han(s).trim()).filter(Boolean);
      if (items.length <= 1) return '<div class="kBlock"><span class="kLbl">' + label + '</span><div class="kVal">' + esc(keepUnit(han(String(val)))) + '</div></div>';
      return '<div class="kBlock"><span class="kLbl">' + label + '</span><ul class="kItems">' + items.map(i => '<li>' + esc(keepUnit(i)) + '</li>').join("") + '</ul></div>';
    };
    // 見栄え: 末尾の(…)/（…）は小さく添える。ASSY等の長名は1行に収める(CSSで縮小)
    const fmtName = n => {
      const m = String(n).match(/^(.*?\S)\s*([（(].*[)）])\s*$/);
      if (m) return esc(m[1]) + '<span class="kPnSub">' + esc(m[2]) + '</span>';
      return esc(n);
    };
    // 部品は「部品名＋数量」を1行に並べ、右側に数量列を作る(数字始まりのトークンを直前の部品名の数量とみなす)
    const partsBlock = (val) => {
      const rows = parseKarteParts(val);
      if (!rows.length) return "";
      return '<div class="kBlock kParts"><div class="kPartHead"><span class="kLbl">部品</span><span class="kQtyLbl">数量</span></div>' +
        '<ul class="kItems kPartRows">' + rows.map(r => '<li><span class="kPn">' + fmtName(r.n) + '</span><span class="kQty">' + esc(r.q) + '</span></li>').join("") + '</ul></div>';
    };
    // AI自動記録のメモは「・箇条書き」にせず、改行をそのまま活かして表示(見出し＋①②…の素の行)
    const noteBlock = (label, val) => {
      if (!val) return "";
      const html = esc(keepUnit(han(String(val)))).replace(/\n/g, "<br>");
      return '<div class="kBlock"><span class="kLbl">' + label + '</span><div class="kVal kValPre">' + html + '</div></div>';
    };
    // 作業点数(明細)がある記録は「作業」欄を 作業名＋点数 の表示に置き換える(同じ作業を二重に出さない)
    const workPts = cleanItems(k.items);
    const itemsBlockHtml = () => {
      const tot = sumPts(workPts), rate = Number(k.rate) || 0;
      return '<div class="kBlock kParts"><div class="kPartHead"><span class="kLbl">作業</span><span class="kQtyLbl">点数</span></div>' +
        '<ul class="kItems kPartRows">' + workPts.map(it => '<li><span class="kPn">' + esc(it.n) + '</span><span class="kQty">' + fmtPts(it.p) + '</span></li>').join("") + '</ul>' +
        '<div class="kPtsTotal">合計 <b>' + fmtPts(tot) + '</b> 点' + (rate ? ' ／ 工賃 <b>' + yen(tot * rate) + '</b>（' + rate.toLocaleString("ja-JP") + '円/点）' : "") + '</div></div>';
    };
    /* 作業ごとのまとまり表示。作業名の下に、その作業で使った部品を小さく並べる。
       作業と部品を別々の2本立てで出すと、同じ部品名が複数回出たときにどれがどの作業の分か分からない
       (ギアオイル#90 が デフ/ミッション/ミキサー で3行、など)。 */
    const jobsBlockHtml = (jobs) => {
      const ptsOf = {}; workPts.forEach(it => { ptsOf[it.n] = it.p; });
      const hasPts = workPts.some(it => it.p != null);
      const chips = ps => !ps.length ? "" :
        '<div class="kJobParts">' + ps.map(x => '<span class="kJp"><span class="kJpN">' + fmtName(x.n) + '</span>' +
          (x.q ? '<span class="kJpQ">' + esc(keepUnit(x.q)) + '</span>' : "") + '</span>').join("") + '</div>';
      const rows = jobs.filter(g => g.w).map(g =>
        '<li><div class="kJobHead"><span class="kJobName">' + esc(keepUnit(g.w)) + '</span>' +
        (hasPts ? '<span class="kQty">' + fmtPts(ptsOf[g.w] == null ? null : ptsOf[g.w]) + '</span>' : "") + '</div>' +
        chips(g.p) + '</li>').join("");
      const rest = jobs.filter(g => !g.w).reduce((a, g) => a.concat(g.p), []);
      const tot = sumPts(workPts), rate = Number(k.rate) || 0;
      return (rows ? '<div class="kBlock kParts kJobs">' +
        '<div class="kPartHead"><span class="kLbl">作業と使った部品</span>' + (hasPts ? '<span class="kQtyLbl">点数</span>' : "") + '</div>' +
        '<ul class="kItems kJobList">' + rows + '</ul>' +
        (hasPts ? '<div class="kPtsTotal">合計 <b>' + fmtPts(tot) + '</b> 点' + (rate ? ' ／ 工賃 <b>' + yen(tot * rate) + '</b>（' + rate.toLocaleString("ja-JP") + '円/点）' : "") + '</div>' : "") +
        '</div>' : "") +
        (rest.length ? '<div class="kBlock kParts"><div class="kPartHead"><span class="kLbl">その他の部品・材料</span><span class="kQtyLbl">数量</span></div>' +
          '<ul class="kItems kPartRows">' + rest.map(x => '<li><span class="kPn">' + fmtName(x.n) + '</span><span class="kQty">' + esc(keepUnit(x.q)) + '</span></li>').join("") + '</ul></div>' : "");
    };
    // 写真(タップで拡大)
    const picsBlock = () => {
      const ps = (Array.isArray(k.photos) ? k.photos : []).filter(p => p && p.u);
      if (!ps.length) return "";
      return '<div class="kBlock"><span class="kLbl">写真（' + ps.length + '枚）</span><div class="kPicStrip">' +
        ps.map((p, i) => '<img class="kPicTh" loading="lazy" src="' + esc(p.u) + '" alt="作業写真' + (i + 1) + '">').join("") +
        '</div></div>';
    };
    const kJobs = cleanKarteJobs(k.jobs);
    body.innerHTML = (kJobs.length ? jobsBlockHtml(kJobs)
                                   : (workPts.length ? itemsBlockHtml() : block("作業", k.work)) + partsBlock(k.parts)) +
      (k.cost ? '<div class="kBlock"><span class="kLbl">費用</span><div class="kVal">¥' + han(String(k.cost)) + '</div></div>' : "") +
      noteBlock("メモ", k.note) + nextBlockHtml(k) + picsBlock();   // メモは箇条書き(・)にせず、入力そのまま(改行だけ活かす)
    card.append(head, body);
    // 古い記録(作業と部品が別々のまま)は、ボタン1つで作業ごとにまとめ直せるようにする
    if (!kJobs.length && k.work && k.parts && canEditKarte(k)) {
      const tidy = document.createElement("button");
      tidy.type = "button"; tidy.className = "kTidy";
      tidy.textContent = "🧩 作業ごとにまとめ直す";
      tidy.title = "どの作業でどの部品を使ったかをメカ君が対応付けます";
      tidy.addEventListener("click", async () => {
        setBtnLoading(tidy, true, "メカ君が整理中…");
        const sorted = await karteAiSortFields({
          date: k.date || "", odo: k.odo != null ? String(k.odo) : "", work: k.work || "", parts: k.parts || "",
          cost: k.cost != null ? String(k.cost) : "", staff: k.staff || "", note: k.note || "" });
        const jobs = cleanKarteJobs(sorted.jobs);
        setBtnLoading(tidy, false);
        if (!jobs.length) { uiAlert("作業と部品の対応が読み取れませんでした。\n（どの作業の部品か判断できない時は、無理に結び付けません）"); return; }
        await saveKarteSmart(Object.assign({}, k, { work: sorted.work || k.work, parts: sorted.parts || k.parts, jobs: jobs, at: new Date().toISOString() }));
        renderKarte();
      });
      body.appendChild(tidy);
    }
    return card;
}
/* カード内でその場編集(別フォームに飛ばず直接編集) */
function editKarteInline(card, k) {
  card.innerHTML = "";
  const wrap = document.createElement("div"); wrap.className = "kEditBox";
  const row = (label, el) => { const r = document.createElement("div"); r.className = "kEditRow"; const l = document.createElement("label"); l.className = "fld"; l.textContent = label; r.append(l, el); return r; };
  const inp = (type, val) => { const i = document.createElement("input"); i.type = type; if (val != null) i.value = val; return i; };
  const ta = (val, ph) => { const t = document.createElement("textarea"); t.className = "kGrow"; t.style.minHeight = "48px"; if (val) t.value = val; if (ph) t.placeholder = ph; return t; };
  const nl = v => v ? String(v).replace(/[、,，]\s*/g, "\n").replace(/\n{2,}/g, "\n").trim() : "";   // 区切り(読点・カンマ)を改行に。中黒(・)は単位で使うため分割しない
  const dDate = inp("date", k.date || ""); const dOdo = inp("number", k.odo != null ? k.odo : ""); dOdo.inputMode = "numeric";
  const dWork = ta(nl(k.work), "1行に1件（作業内容）"); const dParts = ta(nl(k.parts), "1行に1件（交換部品・使用材料）");
  const dCost = inp("number", k.cost != null ? k.cost : ""); dCost.inputMode = "numeric"; const dStaff = inp("text", k.staff || "");
  const dNote = ta(k.note, "メモ");
  const dNext = ta(k.next, "次回への申し送り（対応が済むまで車両画面に出ます）");
  const itemsHost = document.createElement("div");
  const itemsEd = buildItemsEditor(itemsHost, k.items, { rate: k.rate, workText: () => dWork.value });
  wrap.append(row("日付", dDate), row("走行距離(km)", dOdo), row("作業内容", dWork), itemsHost, row("交換部品・使用材料", dParts), row("費用(円)", dCost), row("担当者", dStaff), row("メモ", dNote), row("🔔 次回への申し送り", dNext));
  const btns = document.createElement("div"); btns.className = "btnRow"; btns.style.marginTop = "10px";
  const save = document.createElement("button"); save.className = "btn btn-amber"; save.textContent = "保存";
  const cancel = document.createElement("button"); cancel.className = "btn btn-ghost"; cancel.style.flex = "0 0 28%"; cancel.textContent = "取消";
  save.addEventListener("click", async () => {
    const g = itemsEd.get();
    const work = dWork.value.trim() || g.items.map(it => it.n).join("、"), parts = dParts.value.trim(), note = dNote.value.trim();
    const next = dNext.value.trim();
    if (!work && !parts && !note && !next) { uiAlert("作業内容・交換部品・メモ・申し送りのいずれかを入力してください。"); return; }
    setBtnLoading(save, true);
    // 作業・部品の文字を書き換えたら、作業ごとの対応付け(jobs)は捨てる(表示と中身が食い違うより従来表示が安全)
    const keepJobs = (work === (k.work || "") && parts === (k.parts || "")) ? cleanKarteJobs(k.jobs) : [];
    // 申し送りを書き換えたら未対応に戻す(内容が変わったのに『済み』のままだと次の人に届かない)
    const keepDone = (next && next === String(k.next || "")) ? { nextAt: k.nextAt || null, nextBy: k.nextBy || "" } : { nextAt: null, nextBy: "" };
    await saveKarteSmart(Object.assign({ id: k.id, date: dDate.value || "", odo: dOdo.value ? Number(dOdo.value) : null, work, parts, cost: dCost.value ? Number(dCost.value) : null, staff: dStaff.value.trim(), note, next, items: g.items, rate: g.rate, jobs: keepJobs, photos: Array.isArray(k.photos) ? k.photos : [], at: new Date().toISOString() }, keepDone));
    renderKarte();
  });
  cancel.addEventListener("click", renderKarte);
  btns.append(save, cancel); wrap.appendChild(btns);
  card.appendChild(wrap);
  autoGrowAll();
}
function openKarteForm(edit) {
  if (!vehicleKey(current)) { uiAlert("車両を識別できないため記録できません(車台番号や指定・類別が必要です)。"); return; }
  const today = new Date(); const iso = today.getFullYear() + "-" + String(today.getMonth() + 1).padStart(2, "0") + "-" + String(today.getDate()).padStart(2, "0");
  $("kDate").value = (edit && edit.date) || iso;
  $("kOdo").value = (edit && edit.odo) || "";
  $("kWork").value = (edit && edit.work) || "";
  $("kParts").value = (edit && edit.parts) || "";
  $("kCost").value = (edit && edit.cost) || "";
  $("kStaff").value = (edit && edit.staff) || (window.Cloud && window.Cloud.myName && window.Cloud.myName()) || "";
  $("kNote").value = (edit && edit.note) || "";
  $("kNext") && ($("kNext").value = (edit && edit.next) || "");
  karteEditId = edit ? edit.id : null;
  karteFormJobs = edit ? cleanKarteJobs(edit.jobs) : [];   // 作業ごとの対応付け(保存時に引き継ぐ)
  karteFormPics = (edit && Array.isArray(edit.photos)) ? edit.photos.slice() : [];
  karteFormPicsRemoved = [];
  renderKartePics();
  // 写真の置き場所(Storage)が使えない時は写真欄ごと出さない(押しても保存できないため)
  const picOn = kartePicsAllowed();
  ["kPicLbl", "kPicRow", "btnKPicShoot", "btnKPicPick", "kPicHint"].forEach(id => toggle(id, picOn));
  kFormItems = buildItemsEditor($("kItemsBox"), edit && edit.items, { rate: edit && edit.rate, workText: () => $("kWork").value });
  toggle("karteForm", true);
  autoGrowAll();   // 内容に合わせて入力欄の高さを調整
  $("karteForm").scrollIntoView({ behavior: "smooth", block: "center" });
}
/* テキストエリアを内容量に応じて自動拡大 */
function autoGrow(el) { if (!el) return; el.style.height = "auto"; el.style.height = Math.max(el.clientHeight, el.scrollHeight) + "px"; }
function autoGrowAll() { document.querySelectorAll(".kGrow").forEach(autoGrow); }
document.addEventListener("input", e => { if (e.target && e.target.classList && e.target.classList.contains("kGrow")) autoGrow(e.target); });
let karteEditId = null;
let kFormItems = null;   // 追加フォームの作業点数エディタ {get,set}
let karteFormJobs = [];  // 追加フォームの「作業ごとに使った部品」の対応付け(写真読み取り/編集から引き継ぐ)
$("btnKarteAdd") && $("btnKarteAdd").addEventListener("click", () => openKarteForm(null));
$("btnKPicShoot") && $("btnKPicShoot").addEventListener("click", () => $("kPicShootIn") && $("kPicShootIn").click());
$("btnKPicPick") && $("btnKPicPick").addEventListener("click", () => $("kPicPickIn") && $("kPicPickIn").click());
$("kPicShootIn") && $("kPicShootIn").addEventListener("change", async e => { await addKartePics(e.target.files); e.target.value = ""; });
$("kPicPickIn") && $("kPicPickIn").addEventListener("change", async e => { await addKartePics(e.target.files); e.target.value = ""; });
$("btnKarteCancel") && $("btnKarteCancel").addEventListener("click", () => { stopFieldMic(); toggle("karteForm", false); });
$("btnKarteSave") && $("btnKarteSave").addEventListener("click", async () => {
  stopFieldMic();
  const pts = kFormItems ? kFormItems.get() : { items: [], rate: null };
  const work0 = $("kWork").value.trim() || pts.items.map(it => it.n).join("、");
  const parts0 = $("kParts").value.trim();
  const note0 = $("kNote").value.trim();
  const next0 = $("kNext") ? $("kNext").value.trim() : "";
  if (!work0 && !parts0 && !note0 && !next0) { uiAlert("作業内容・交換部品・メモ・申し送りのいずれかを入力してください。"); return; }
  const sb = $("btnKarteSave"); setBtnLoading(sb, true, "メカ君が整理中…");
  const st = $("kAiSortStatus");
  // 保存時に自動でAI仕分け(人それぞれの書き方を項目ごとに整理してから保存)。失敗時は入力そのままで保存。
  if (st) st.textContent = "";   // 整理中の表示は保存ボタン側の1つだけ(メカ君が二重に出ないように)
  const fields = readKarteFields();
  // 写真読み取りでメカ君が仕分けた内容を変更せずに保存する時は、もう一度AIに整理させない(待ち時間ゼロ)
  const sorted = (karteOcrSnapshot && karteOcrSnapshot === JSON.stringify(fields))
    ? Object.assign({}, fields, { jobs: karteFormJobs })          // 写真読み取りのまま=メカ君の対応付けをそのまま使う
    : await karteAiSortFields(fields);                            // 手で直した=もう一度対応付けし直す
  karteOcrSnapshot = null;
  if (st) st.textContent = "";
  const entry = {
    id: karteEditId || ("k" + Date.now() + Math.floor(Math.random() * 1000)),
    date: sorted.date || "", odo: sorted.odo ? Number(sorted.odo) : null,
    work: sorted.work || "", parts: sorted.parts || "", cost: sorted.cost ? Number(sorted.cost) : null,
    staff: sorted.staff || "", note: sorted.note || "", next: sorted.next || "", nextAt: null, nextBy: "",
    items: pts.items, rate: pts.rate, jobs: cleanKarteJobs(sorted.jobs), photos: [],
    at: new Date().toISOString(),
  };
  // 編集時: 申し送りの文面が変わっていなければ「対応済み」の印はそのまま引き継ぐ。
  // 書き換えた＝別の申し送りなので、未対応に戻す(済んだ物として埋もれないように)。
  if (karteEditId) {
    const prevK = getKarteList().find(x => x.id === karteEditId);
    if (prevK && prevK.nextAt && String(prevK.next || "") === entry.next) { entry.nextAt = prevK.nextAt; entry.nextBy = prevK.nextBy || ""; }
  }
  if (!entry.work && pts.items.length) entry.work = pts.items.map(it => it.n).join("、");
  if (karteFormPics.length || karteFormPicsRemoved.length) {
    setBtnLoading(sb, true, "写真を保存中…");
    entry.photos = await saveKartePics(entry.id);
  }
  saveKarteSmart(entry).then(() => { setBtnLoading(sb, false); toggle("karteForm", false); const fold = $("karteFold"); if (fold) fold.open = true; renderKarte(); });
});

/* 「次回への申し送り(next)」の仕分け指示。保存時整理・写真読み取りで共用。
   次に触る整備士への引き継ぎなので、紙に書かれていないことをAIが作ってはいけない。 */
const KARTE_NEXT_RULE =
  "【申し送り next】『次回(来年/次の車検/次回点検)で対応が必要なこと』『要経過観察』『今回は見送った/様子見にした箇所』が書かれていれば next に入れる。書かれた言葉のまま、1件1行で。今回すでに実施した作業は next に入れない(それは work)。next に入れた内容は note からは外す(同じことを二重に持たない)。next に該当する記述が無ければ next は空文字にする。【厳守】書かれていない『次回やるべきこと』をAIが作り出してはいけない。整備の常識から推測した推奨(そろそろタイヤ交換、など)も書かない。申し送りは次に触る整備士への引き継ぎであり、嘘が混ざると実害が出る。";

/* 「どの作業で、どの部品を使ったか」の対応付け(jobs)の指示。写真読み取り・保存時整理で共用。
   紙の書き方から読み取れる分だけ。分からない物を無理に結び付けると、現場では嘘の記録になる。 */
const KARTE_JOBS_RULE =
  "【作業と部品の対応 jobs】紙の書き方(同じ行・同じ囲み・並び順)から『どの作業で、どの部品を使ったか』が読み取れる場合は jobs にまとめる。" +
  "jobs は [{\"w\":\"作業名\",\"p\":[{\"n\":\"部品名\",\"q\":\"数量\"}]}] の配列。work に挙げた作業は、部品が無くても必ず1件ずつ入れる(wだけでpは空配列)。" +
  "どの作業の分か紙から判断できない部品、および特定の作業に紐づかない共通の物(車検キット・ウエス・ケミカル類など)は、最後に w を空文字 \"\" にしたまとまりへまとめて入れる。対応を推測で決めない(当てずっぽうで結び付けるくらいなら w:\"\" に入れる)。" +
  "部品はparts欄に書いたものを漏れなく、重複なく、jobsにも入れること。nは部品名のみ、qは数量のみ(『35L』『2』等)に分ける。" +
  "同じ部品名が複数回出てくる場合は、その部位(デフ/ミッション/ミキサー/フロント/リヤ等)が紙に書かれているときに限り、部品名の後ろに括弧で添える(例: ギアオイル#90（デフ）)。書かれていない部位を推測で付けない。";

/* AIで整理(自動): 人それぞれの書き方(1欄に全部書く/略字/箇条書き等)をAIが判読し、
   作業・部品・費用・担当・日付・走行・メモの各項目に仕分けして整形する。
   保存時に自動で呼び出す。cur={date,odo,work,parts,cost,staff,note}(すべて文字列)を渡すと、
   仕分け済みの同形オブジェクトを返す。AIが使えない/失敗した時は cur をそのまま返す(保存は止めない)。 */
async function karteAiSortFields(cur) {
  const raw = [cur.work, cur.parts, cur.note].filter(Boolean).join("\n");
  // 仕分ける文字が無い(数値だけ等)なら、AIを呼ばずそのまま返す
  if (!raw) return Object.assign({}, cur);
  const prompt = [
    "次は日本の自動車整備士が整備カルテに書いた下書きです。人によって書き方がバラバラ(1つの欄に全部書く/略字/箇条書き/雑多な順序)なので、整備の文脈で読み取り、各項目に仕分けし直してJSONで返してください。",
    "入力(現在の各欄):",
    "・日付: " + (cur.date || "(空)"),
    "・走行距離km: " + (cur.odo || "(空)"),
    "・作業内容: " + (cur.work || "(空)"),
    "・交換部品/材料: " + (cur.parts || "(空)"),
    "・費用: " + (cur.cost || "(空)"),
    "・担当者: " + (cur.staff || "(空)"),
    "・メモ: " + (cur.note || "(空)"),
    "・次回への申し送り: " + (cur.next || "(空)"),
    "略号の展開(書かれていれば正式名に。※メーカー名・数量・品番など書かれていない情報は足さない): E/O=エンジンオイル, O/E=オイルエレメント(オイルフィルター), B/O=ブレーキフルード, M/O=ミッションオイル, T/M=トランスミッション, A/T=オートマチックオイル, CVT/F=CVTフルード, D/O=デフオイル, P/S=パワステフルード, L/L=ロングライフクーラント(冷却水), F/パッド=フロントブレーキパッド, R/パッド=リアブレーキパッド, F/ローター=フロントローター, R/ローター=リアローター, W/ブレード=ワイパーブレード, BATT=バッテリー, プラグ=スパークプラグ, O/H=オーバーホール, 脱着=取り外し・取り付け。",
    "振り分け方: work=実施した作業・点検内容, parts=交換した部品・使用材料(品番があれば含む・数量はそのまま), cost=合計金額の数値のみ, staff=担当者/記入者名, note=今回の気づき・不具合等の特記。走行距離は数値(km)に統一。日付は西暦YYYY-MM-DD(『R7.6.1』等も変換、年が無ければ空)。金額は¥/円/カンマを除く数値のみ。",
    "【厳守】書かれていない情報を勝手に補完・推測・追加しない(メーカー名・銘柄・品番・数量・単位はメモに無ければ足さない)。元の言葉をできるだけそのまま活かし、仕分けと軽い整形(重複の統合・改行整理)だけ行う。メモは箇条書き記号(・)を付けず、素の文/改行で。",
    KARTE_NEXT_RULE,
    KARTE_JOBS_RULE,
    "該当する内容が無い項目は空文字/null。出力は厳密なJSONのみ(コードフェンス・説明不要)。数字は半角。",
    "形式: {\"date\":\"\",\"odo\":null,\"work\":\"\",\"parts\":\"\",\"cost\":null,\"staff\":\"\",\"note\":\"\",\"next\":\"\",\"jobs\":[{\"w\":\"作業名\",\"p\":[{\"n\":\"部品名\",\"q\":\"数量\"}]}]}",
  ].join("\n");
  try {
    const r = await geminiAsk(prompt, { mode: "flash", maxTokens: 4096, thinkingBudget: 256, noCache: true });   // 仕分けだけなので思考は最小限で速く
    const obj = extractJson(r.text);
    if (!obj) return Object.assign({}, cur);
    const out = {
      date: obj.date ? String(obj.date).trim() : cur.date,
      odo: (obj.odo != null && obj.odo !== "") ? String(obj.odo).replace(/[^\d]/g, "") : cur.odo,
      work: obj.work != null ? String(obj.work).trim() : cur.work,
      parts: obj.parts != null ? String(obj.parts).trim() : cur.parts,
      cost: (obj.cost != null && obj.cost !== "") ? String(obj.cost).replace(/[^\d]/g, "") : cur.cost,
      staff: obj.staff ? String(obj.staff).trim() : cur.staff,
      note: obj.note != null ? String(obj.note).trim() : cur.note,
      next: obj.next != null ? String(obj.next).trim() : (cur.next || ""),
      jobs: [],
    };
    // 作業ごとの対応付けは、作業・部品が1件も減っていない時だけ採用し、採用したら文字列側もそれに揃える
    const jobs = cleanKarteJobs(obj.jobs);
    if (jobsCoverOk(jobs, out.work, out.parts)) { out.jobs = jobs; out.work = jobsWorkText(jobs) || out.work; out.parts = jobsPartsText(jobs) || out.parts; }
    return out;
  } catch (e) { return Object.assign({}, cur, { jobs: [] }); }   // 失敗しても保存は止めない
}
/* 写真から自動入力: 作業伝票/メモ等の画像をAI(マルチモーダル)で解析し各項目に下書き */
/* カルテ入力欄の現在値(保存と「写真読み取り直後から変更なしか」の比較で同じ形を使う) */
function readKarteFields() {
  const v = id => ($(id) ? $(id).value.trim() : "");
  return { date: v("kDate"), odo: v("kOdo"), work: v("kWork"), parts: v("kParts"), cost: v("kCost"), staff: v("kStaff"), note: v("kNote"), next: v("kNext") };
}
let karteOcrSnapshot = null;   // 写真読み取り直後の各欄(変更なしで保存ならAI再整理を省く)
let karteResetOnPick = false;  // 見出しの写真フォルダから選んだ時は新規スタート(選択キャンセル時は既存の写真を消さない)
let kartePhotoMedia = [];   // カメラで撮った写真(圧縮済み {mimeType,data})を蓄積 → まとめてAI読み取り
function renderKartePhotoStatus() {
  const st = $("kPhotoStatus"); if (!st) return;
  toggle("kPhotoStatus", true);
  const n = kartePhotoMedia.length;
  const thumbs = kartePhotoMedia.map(m => '<img class="kThumb" src="data:' + m.mimeType + ';base64,' + m.data + '" alt="">').join("");
  st.innerHTML =
    '<div class="kThumbRow">' + thumbs +
      '<button type="button" class="kThumbAdd" id="kPhotoMore" aria-label="カメラで写真を追加">＋</button>' +
      '<button type="button" class="kThumbAdd kThumbPick" id="kPhotoMorePick" aria-label="写真フォルダから追加"><img src="img/ic-photo.png" alt=""></button></div>' +
    '<div class="kPhotoBtns">' +
      '<button type="button" class="btn btn-amber" id="kPhotoRun">読み取り（' + n + '枚）</button>' +
      '<button type="button" class="btn btn-ghost btn-sm kPhotoClear" id="kPhotoClear">クリア</button>' +
    '</div>';
  $("kPhotoMore").onclick = () => openKarteCamera();
  $("kPhotoMorePick").onclick = () => { karteResetOnPick = false; $("kPhotoPick").click(); };   // 今の写真に追加
  $("kPhotoRun").onclick = runKartePhotoOCR;
  $("kPhotoClear").onclick = () => { kartePhotoMedia = []; toggle("kPhotoStatus", false); };
}
$("btnKartePhoto") && $("btnKartePhoto").addEventListener("click", () => {
  if (!vehicleKey(current)) { uiAlert("車両を識別してから記録してください(車台番号や指定・類別が必要です)。"); return; }
  if (!aiOK()) {
    uiAlert("写真からの自動入力には無料のGemini APIキーの設定が必要です（設定タブ）。");
    switchView("settings"); return;
  }
  kartePhotoMedia = [];            // 新規スタート
  openKarteCamera();               // ライブカメラ(外カメラ)を起動
});
// 写真フォルダ(ギャラリー)から選んで読み取り。撮影済みの伝票・メモの写真を複数枚まとめて選べる。
$("btnKartePick") && $("btnKartePick").addEventListener("click", () => {
  if (!vehicleKey(current)) { uiAlert("車両を識別してから記録してください(車台番号や指定・類別が必要です)。"); return; }
  if (!aiOK()) {
    uiAlert("写真からの自動入力には無料のGemini APIキーの設定が必要です（設定タブ）。");
    switchView("settings"); return;
  }
  karteResetOnPick = true;
  $("kPhotoPick").click();
});
/* カルテ写真: ライブカメラ(getUserMedia facingMode=environment)で確実に外カメラ撮影。
   capture属性は端末により内カメラになるため、こちらを既定にする。非対応時はファイル入力へフォールバック。 */
let kcStream = null;
async function openKarteCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $("kPhotoIn").click(); return; }
  let ov = document.getElementById("kcOverlay");
  if (!ov) {
    ov = document.createElement("div"); ov.id = "kcOverlay"; ov.className = "kcOverlay";
    ov.innerHTML =
      '<video id="kcVideo" class="kcVideo" playsinline muted></video>' +
      '<button type="button" class="lcLens" id="kcLensBtn" hidden>⟳ レンズ切替</button>' +
      '<div class="kcBar">' +
        '<button type="button" class="kcClose" id="kcClose" aria-label="閉じる">×</button>' +
        '<button type="button" class="kcShot" id="kcShot" aria-label="撮影"></button>' +
        '<button type="button" class="kcDone" id="kcDone">完了 <span id="kcCount">0</span></button>' +
      '</div>';
    document.body.appendChild(ov);
    document.getElementById("kcClose").onclick = () => { closeKarteCamera(); renderKartePhotoStatus(); };
    document.getElementById("kcShot").onclick = shotKarteCamera;
    document.getElementById("kcDone").onclick = () => { closeKarteCamera(); renderKartePhotoStatus(); };
    document.getElementById("kcLensBtn").onclick = switchKarteLens;
  }
  ov.style.display = "flex";
  document.getElementById("kcCount").textContent = kartePhotoMedia.length;
  const ok = await startKarteStream(null);
  if (!ok) { closeKarteCamera(); $("kPhotoIn").click(); }   // カメラ不許可等はファイル入力へ
}
/* カルテカメラのストリーム開始(スキャン/診断と同じ: 記憶レンズ優先＋高解像度＋連続AF＋タップ再フォーカス) */
async function startKarteStream(deviceId) {
  const v = document.getElementById("kcVideo"); if (!v) return false;
  if (kcStream) { try { kcStream.getTracks().forEach(t => t.stop()); } catch (e) {} kcStream = null; }
  if (!deviceId) {
    try {
      const savedLabel = localStorage.getItem("ss_camLabel");
      if (savedLabel) {
        const devs = await navigator.mediaDevices.enumerateDevices();
        const m = devs.find(d => d.kind === "videoinput" && d.label === savedLabel);
        if (m) deviceId = m.deviceId;
      }
    } catch (e) {}
  }
  const base = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } };
  try {
    kcStream = await navigator.mediaDevices.getUserMedia({ video: { ...base, width: { ideal: 2560 }, height: { ideal: 1440 } }, audio: false });
  } catch (e) {
    try { kcStream = await navigator.mediaDevices.getUserMedia({ video: base, audio: false }); } catch (e2) { return false; }
  }
  v.srcObject = kcStream; try { await v.play(); } catch (e) {}
  const track = kcStream.getVideoTracks()[0];
  const caps = (track && track.getCapabilities) ? track.getCapabilities() : {};
  try { if (caps.focusMode && caps.focusMode.includes("continuous")) await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch (e) {}
  v.onclick = async () => {
    try {
      if (caps.focusMode && caps.focusMode.includes("single-shot")) {
        await track.applyConstraints({ advanced: [{ focusMode: "single-shot" }] });
        setTimeout(() => { if (kcStream && caps.focusMode && caps.focusMode.includes("continuous")) track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {}); }, 1400);
      }
    } catch (e) {}
  };
  if (!lcCamList.length) {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      const cams = devs.filter(d => d.kind === "videoinput");
      const backs = cams.filter(d => !/front|face|user|内|前面|selfie/i.test(d.label || ""));
      lcCamList = backs.length ? backs : cams;
    } catch (e) {}
  }
  const cur = (track && track.getSettings) ? track.getSettings().deviceId : null;
  const ci = lcCamList.findIndex(d => d.deviceId === cur); if (ci >= 0) lcCamIdx = ci;
  const lensBtn = document.getElementById("kcLensBtn"); if (lensBtn) lensBtn.hidden = !(lcCamList.length > 1);
  return true;
}
async function switchKarteLens() {
  if (lcCamList.length < 2) return;
  lcCamIdx = (lcCamIdx + 1) % lcCamList.length;
  const dev = lcCamList[lcCamIdx];
  const ok = await startKarteStream(dev.deviceId);
  if (ok) { try { const lbl = dev.label || (kcStream.getVideoTracks()[0] || {}).label; if (lbl) localStorage.setItem("ss_camLabel", lbl); } catch (e) {} }
}
function shotKarteCamera() {
  const v = document.getElementById("kcVideo"); if (!v || !v.videoWidth) return;
  const maxDim = 1280, scale = Math.min(1, maxDim / Math.max(v.videoWidth, v.videoHeight));
  const w = Math.max(1, Math.round(v.videoWidth * scale)), h = Math.max(1, Math.round(v.videoHeight * scale));
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  cv.getContext("2d").drawImage(v, 0, 0, w, h);
  const durl = cv.toDataURL("image/jpeg", 0.7), i = durl.indexOf("base64,");
  if (i >= 0) kartePhotoMedia.push({ mimeType: "image/jpeg", data: durl.slice(i + 7) });
  document.getElementById("kcCount").textContent = kartePhotoMedia.length;
  const ov = document.getElementById("kcOverlay"); if (ov) { ov.classList.add("kcFlash"); setTimeout(() => ov.classList.remove("kcFlash"), 130); }
}
function closeKarteCamera() {
  if (kcStream) { try { kcStream.getTracks().forEach(t => t.stop()); } catch (e) {} kcStream = null; }
  const ov = document.getElementById("kcOverlay"); if (ov) ov.style.display = "none";
}
async function onKartePhotoFiles(e) {
  const files = Array.from(e.target.files || []); e.target.value = ""; if (!files.length) return;
  if (karteResetOnPick) { kartePhotoMedia = []; karteResetOnPick = false; }   // 見出しから選んだ時は新規スタート
  const st = $("kPhotoStatus"); toggle("kPhotoStatus", true);
  st.innerHTML = '<img src="img/kangae.png" class="btnMecha spin" alt=""> 写真を圧縮しています…';
  // 撮影ごとに圧縮して蓄積(何枚でも追加可)。撮り終えたら「AIで読み取り」を押す。
  for (const f of files) {
    const data = await imageToCompressedBase64(f, 1280, 0.7);
    if (data) kartePhotoMedia.push({ mimeType: "image/jpeg", data: data });
  }
  renderKartePhotoStatus();
}
$("kPhotoIn") && $("kPhotoIn").addEventListener("change", onKartePhotoFiles);
$("kPhotoPick") && $("kPhotoPick").addEventListener("change", onKartePhotoFiles);   // 写真フォルダから(複数選択可)
/* 一時的な失敗(混雑・時間切れ・サーバー側の不調)か。短い待ちの後で試し直す価値があるもの。 */
function isTransientAiError(e) {
  const m = String((e && e.message) || "");
  return /混み|時間|timeout|タイムアウト|サーバーエラー\s*5|50[0234]|回答が得られ/.test(m);
}
/* 混雑・時間切れなら1回だけ自動で試し直す。押し直しの手間をなくす。 */
async function withAiRetry(run, onRetry) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await run(); }
    catch (e) {
      if (attempt === 0 && isTransientAiError(e)) {
        if (onRetry) { try { onRetry(); } catch (e2) {} }
        await new Promise(r => setTimeout(r, 1200));
        continue;
      }
      throw e;
    }
  }
}
async function runKartePhotoOCR() {
  if (!kartePhotoMedia.length) return;
  const st = $("kPhotoStatus"); toggle("kPhotoStatus", true);
  const nPhotos = kartePhotoMedia.length;
  st.innerHTML = '<img src="img/kangae.png" class="btnMecha spin" alt=""> メカ君が写真' + (nPhotos > 1 ? nPhotos + "枚" : "") + 'を読み取っています…(少しお待ちください)';
  try {
    const prompt = [
      "次の画像は日本の自動車整備士が書いた『手書きの作業メモ』です(伝票やレシートの場合もあります)。字が崩れていたり略字・専門用語が多いので、整備の文脈で丁寧に判読してください。読み取った内容を整備カルテの各項目に整理してJSONで返します。",
      nPhotos > 1 ? "画像は複数枚ありますが、すべて同じ1件の整備作業に関するメモです。全ての画像の内容を統合して、1つのカルテにまとめて返してください(項目ごとに全画像の情報を合わせる。部品は全画像分を列挙)。" : "",
      "略号の展開(整備現場の頻出略号。書かれていれば正式名に展開してよい。※メーカー名・数量・品番など書かれていない情報は足さない): E/O=エンジンオイル, O/E=オイルエレメント(オイルフィルター), B/O=ブレーキオイル(ブレーキフルード), M/O=ミッションオイル, T/M=トランスミッション, A/T=オートマチックオイル, CVT/F=CVTフルード, D/O=デフオイル, P/S=パワステフルード, L/L=ロングライフクーラント(冷却水), F/パッド=フロントブレーキパッド, R/パッド=リアブレーキパッド, F/ローター=フロントローター, R/ローター=リアローター, W/ブレード=ワイパーブレード, バッテリ/BATT=バッテリー, プラグ=スパークプラグ, エレメント=フィルター, O/H=オーバーホール, 脱着=取り外し・取り付け。",
      "判読のヒント: 『OIL/オイル交換』『EG/エンジン』『ミッション/AT/CVT』『Fブレーキ/Rブレーキ』『パッド』『ローター』『バッテリー/BATT』『エレメント/フィルター』『点検』『下回り』等の整備略語を考慮。走行距離は『8.2万km』『82,000』『82000キロ』等どの表記でも数値(km)に統一。日付は和暦・年月日・『R7.6.1』等でも西暦YYYY-MM-DDに変換(年が無ければ空文字)。金額の『¥』『円』『,』は除いて数値のみ。",
      "各項目に振り分け: work=実施した作業/点検内容, parts=交換した部品・使用材料(品番があれば含む), cost=合計金額の数値, staff=担当者/記入者名, note=今回の特記(不具合や気づき)。判読できない文字は無理に決めつけず、その項目は空にする。",
      KARTE_NEXT_RULE,
      "【最重要・厳守】メモに書かれていない情報を勝手に補完・推測・追加しないこと。特にメーカー名・銘柄・商品名・品番・数量・単位は、メモに明記されていない限り一切足さない(例: 『オイル 3.7L』とだけあれば、そのまま『オイル 3.7L』とし、メーカー名や『エンジンオイル』等の語を付け足さない)。あくまで書かれた文字をそのまま転記する。",
      KARTE_JOBS_RULE,
      "【作業点数 items】紙に作業ごとの点数(『点』『pt』の付いた数値や点数欄の数字)が書かれている場合に限り、その作業を items に1件ずつ入れる(n=作業名、p=書かれていた点数)。点数が書かれていない作業は p を null にする。点数を推測・計算・補完して付けてはいけない(読めた数字だけ)。紙に点数が1つも書かれていなければ items は空配列 [] にする。",
      "出力は厳密なJSONのみ(前後の文章・コードフェンス・説明は不要)。数字は半角。",
      "形式: {\"date\":\"\",\"odo\":null,\"work\":\"\",\"parts\":\"\",\"cost\":null,\"staff\":\"\",\"note\":\"\",\"next\":\"\",\"items\":[{\"n\":\"\",\"p\":null}],\"jobs\":[{\"w\":\"作業名\",\"p\":[{\"n\":\"部品名\",\"q\":\"数量\"}]}]}",
    ].join("\n");
    // 蓄積した圧縮済み写真をまとめて送信。思考は上限付きで速く(無制限だと数十秒かかっていた)。
    // 混雑や時間切れは1回だけ自動で試し直す(そのたびに写真を選び直させない)
    let r = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { r = await geminiAskMedia(prompt, kartePhotoMedia, { thinkingBudget: mediaThinking({}) }); break; }
      catch (e) {
        if (attempt === 0 && isTransientAiError(e)) {
          st.innerHTML = '<img src="img/kangae.png" class="btnMecha spin" alt=""> 混み合っていたので、もう一度読み取っています…';
          await new Promise(res => setTimeout(res, 1200));
          continue;
        }
        throw e;
      }
    }
    const obj = extractJson(r.text) || {};
    openKarteForm(null);   // フォームを開いてから流し込む(当日日付・担当者を初期化した上で上書き)
    if (obj.date) $("kDate").value = String(obj.date).trim();
    if (obj.odo != null && obj.odo !== "") $("kOdo").value = String(obj.odo).replace(/[^\d]/g, "");
    // 作業ごとの対応付け。採用できた時は作業・部品の文字もそれに揃える(カードの表示と中身を食い違わせない)
    karteFormJobs = cleanKarteJobs(obj.jobs);
    if (!jobsCoverOk(karteFormJobs, obj.work, obj.parts)) karteFormJobs = [];
    if (karteFormJobs.length) { obj.work = jobsWorkText(karteFormJobs) || obj.work; obj.parts = jobsPartsText(karteFormJobs) || obj.parts; }
    if (obj.work) $("kWork").value = String(obj.work).trim();
    if (obj.parts) $("kParts").value = String(obj.parts).trim();
    if (obj.cost != null && obj.cost !== "") $("kCost").value = String(obj.cost).replace(/[^\d]/g, "");
    if (obj.staff) $("kStaff").value = String(obj.staff).trim();
    if (obj.note) $("kNote").value = String(obj.note).trim();
    if (obj.next && $("kNext")) $("kNext").value = String(obj.next).trim();
    // 作業点数: 紙に書かれていた点数だけを「記載」として保存(AIは点数を付けない)。点数が1つも読めなければ従来どおり作業・部品・数量のみ。
    let nItems = 0;
    if (kFormItems && Array.isArray(obj.items)) {
      const its = itemsWithPts(cleanItems(obj.items.map(it => ({ n: it && it.n, p: it && it.p, s: "memo" }))));
      kFormItems.set(its); nItems = its.length;
    }
    karteOcrSnapshot = JSON.stringify(readKarteFields());   // 保存時にAIの再整理を省くための控え
    st.textContent = "✓ 写真" + (nPhotos > 1 ? nPhotos + "枚を統合して" : "を") + "読み取りました。" + (nItems ? "紙に書かれていた作業点数も読み取りました。" : "") + "内容を確認・修正して保存してください。";
    kartePhotoMedia = [];   // 読み取り完了 → 蓄積をクリア
  } catch (err) {
    const cancelled = err && err.message === "__cancelled__";
    const msg = cancelled ? "中断しました"
      : isTransientAiError(err) ? "いま混み合っていて読み取れませんでした。"
      : ((err && err.message) || "写真を読み取れませんでした");
    st.innerHTML = "⚠ " + esc(msg) +
      '<div class="hint" style="margin-top:4px">写真はそのまま残しています。下のボタンでやり直せます（手入力・音声入力でも記録できます）。</div>';
    if (!cancelled) {
      const again = document.createElement("button");
      again.type = "button"; again.className = "btn btn-ghost btn-sm"; again.style.marginTop = "8px";
      again.textContent = "🔄 もう一度読み取る";
      again.addEventListener("click", () => { runKartePhotoOCR(); });
      st.appendChild(again);
    }
  }
}

/* 車両識別キー: 型式 > 指定・類別 > 車台番号 の順(型式を読まなくても記憶できる) */
function vehicleKey(d) {
  d = d || current;
  if (d.type) return d.type.toUpperCase();
  if (d.kataShitei) return "K:" + String(d.kataShitei).replace(/[^0-9]/g, "");
  if (d.vin) return "V:" + d.vin.toUpperCase();
  return null;
}
/* 学習データ(localStorage)。1キーに諸元(specs)と定番故障/持病(faults)をまとめて記憶し次回はAI不要 */
function getLearned(key) {
  if (!key) return null;
  try { return (JSON.parse(localStorage.getItem("ss_learnedspecs") || "{}"))[key] || null; } catch (e) { return null; }
}
function setLearned(key, patch) {
  if (!key) return;
  try {
    const c = JSON.parse(localStorage.getItem("ss_learnedspecs") || "{}");
    c[key] = Object.assign({}, c[key], patch, { key, at: new Date().toISOString() });
    localStorage.setItem("ss_learnedspecs", JSON.stringify(c));
  } catch (e) {}
  // AIが車名を特定した時は、表示中の車両カードの車名にもすぐ反映する
  try { if (patch && patch.model && current && vehicleKey(current) === key) renderVidModel(current); } catch (e) {}
}
/* 車両カード上部の車名。車種DB一致 > 履歴に保存済み > AIが特定して覚えた名前 の順。分からない間は出さない。 */
function renderVidModel(d, hit) {
  const el = $("rModel"); if (!el || !d) return;
  let name = (hit && hit.name) || "";
  if (!name) { const h = findHistEntry(getHistory(), d); name = (h && h.model) || ""; }
  if (!name) { const l = getLearned(vehicleKey(d)); name = (l && l.model) || ""; }
  el.textContent = dispText(name) || "";
  toggle("rModel", !!name);
}
function getLearnedSpecs(d) { const e = getLearned(vehicleKey(d)); return (e && e.specs) || null; }
/* AIで取得した諸元・故障を車両レコード(履歴=DB)へ自動保存(車台番号で同一車両を特定) */
function saveVehicleAiData(specs, faults, recalls, extra) {
  const hist = getHistory();
  let e = findHistEntry(hist, current);
  if (!e) { addHistory(current); e = findHistEntry(getHistory(), current); if (!e) return; }
  const h2 = getHistory();
  const t = findHistEntry(h2, current); if (!t) return;
  if (specs && specs.length) t.specs = specs;
  if (faults && faults.length) t.faults = faults;
  if (recalls && recalls.length) t.recalls = recalls;
  if (extra && extra.model) t.model = extra.model;
  if (extra && extra.maker) t.maker = extra.maker;
  t.aiAt = new Date().toISOString(); t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(h2));
  if (window.Cloud) window.Cloud.pushRecord(t);   // 諸元・故障も社内共有へ
}
function specsToText(specs) { return (specs || []).map(s => s.k + ": " + s.v).join("\n"); }

/* 油脂類の種別グループ(カルテ部品名・諸元項目名の両方をこのキーワードで判定) */
/* ★並び順が優先順位。「フルード」だけの広いキーワードを持つブレーキは最後に置く
      (CVTフルード・パワステフルードがブレーキ扱いになるのを防ぐ)。 */
const FLUID_GROUPS = [
  { canon: "エンジンオイル", kw: ["エンジンオイル", "エンジン油", "eo", "e/o"] },
  { canon: "CVTフルード", kw: ["cvt", "cvt/f"] },
  { canon: "ATF", kw: ["atf", "オートマオイル", "オートマチックオイル", "a/t"] },
  { canon: "パワステフルード", kw: ["パワステ", "パワーステアリング", "psf", "p/s"] },
  { canon: "ミッションオイル", kw: ["ミッションオイル", "ミッション", "トランスミッション", "ギヤオイル", "ギアオイル", "m/t", "mtオイル", "m/o"] },
  { canon: "デフオイル", kw: ["デフオイル", "デフ", "デファレンシャル", "終減速", "ディファレンシャル", "d/o"] },
  { canon: "クーラント", kw: ["クーラント", "冷却水", "llc", "l/l", "ロングライフ", "不凍液"] },
  { canon: "アドブルー", kw: ["アドブルー", "adblue", "尿素水"] },
  { canon: "ブレーキフルード", kw: ["ブレーキフルード", "ブレーキ液", "ブレーキオイル", "b/o", "フルード"] },
];
const fluidNorm = s => String(s || "").toLowerCase().replace(/[\s　]+/g, "");
/* どの油脂にも使われる広い言い方。これだけで決めず、部位を示す言葉(デフ/ミッション/CVT等)があればそちらを優先する。
   例: 「ギアオイル（デフ）」はデフ、「ギアオイル（ミッション）」はミッション、「CVTフルード」はCVT。 */
const FLUID_GENERIC_KW = ["ギヤオイル", "ギアオイル", "フルード"];
function fluidGroupOf(name) {
  const n = fluidNorm(name);
  const hits = [];
  FLUID_GROUPS.forEach(g => {
    const k = g.kw.find(k => n.includes(fluidNorm(k)));
    if (k) hits.push({ g, k });
  });
  if (!hits.length) return null;
  const specific = hits.find(h => FLUID_GENERIC_KW.indexOf(h.k) < 0);
  return (specific || hits[0]).g;
}
function parseLiters(v) { const m = han(String(v || "")).replace(/〔[^〕]*〕/g, " ").match(/(\d+(?:\.\d+)?)\s*(?:[lLｌＬℓ]|リットル|ﾘｯﾄﾙ)/); return m ? parseFloat(m[1]) : null; }
/* 手動(緑)の諸元項目。at=手入力した時刻(またはカルテ反映の基準時刻, ms)。
   「カルテ優先だが、そのあとに手入力した値は手入力を優先」の新旧判定に使う(undefinedはFirestoreで弾かれるので無い時は付けない)。 */
function manualSpec(k, v, at, src) { const o = { k, v, manual: true }; if (at) o.at = at; if (src) o.src = src; return o; }
/* カルテ1件の記録時刻(ms)。編集・保存のたびに更新される at を使う */
function karteTs(e) { return (e && (Date.parse(e.at) || Date.parse(e.date))) || 0; }
/* カルテ1件から油脂類の実績量を抜き出す → [{g, liters, qtyStr}](同一グループは最後の値)。
   「交換部品・使用材料」欄だけでなく「作業内容」「メモ」も見る(現場は作業欄に『E/O 3.7L』と書くことが多い)。
   ただし部品欄以外は、数量の誤読を避けるため単位(L/リットル)付きの数字だけを量として採用する。 */
function fluidsFromKarteEntry(entry) {
  if (!entry || entry.deleted) return [];
  const split = t => String(t || "").split(/[\r\n、,，・]+/).map(x => han(x).trim()).filter(Boolean);
  const segs = split(entry.parts).map(t => ({ t, strict: false }))
    .concat(split(entry.work).map(t => ({ t, strict: true })))
    .concat(split(entry.note).map(t => ({ t, strict: true })));
  if (!segs.length) return [];
  const found = [];
  segs.forEach(({ t: seg, strict }) => {
    // 量の話ではない記述(漏れ点検・清掃など)は拾わない
    if (/漏れ|洩れ|滲み|にじみ|点検|診断|清掃|洗浄|調整/.test(seg)) return;
    if (/補充|追加|足し|増し|トップアップ/.test(seg)) return;                      // 継ぎ足しの量は総量ではないので除外
    if (/フィルタ|エレメント|ストレーナ|ガスケット|パッキン|ドレン|ワッシャ|シール|リング|キャップ|ボルト|ホース|ポンプ|センサ|添加剤|洗浄/.test(seg)) return;   // 油脂そのものでない部品(個数を量と誤認しない)
    const g = fluidGroupOf(seg); if (!g) return;                                  // 油脂類のみ
    // 粘度表記(例 5W-30 / 0w20)の数字を量と誤認しないよう先に除去
    const cleaned = seg.replace(/\d+\s*w[\s-]*\d+/gi, " ");
    let liters = null;
    // ① 単位付き(L/ℓ/リットル)を最優先
    let m = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:[lLｌＬℓ]|リットル|ﾘｯﾄﾙ)/);
    if (m) liters = parseFloat(m[1]);
    // ② 部品欄に限り、単位が無くても妥当な数量(0.1〜50L想定)を量として拾う
    if (liters == null && !strict) { const m2 = cleaned.match(/(?:^|[^0-9.])(\d+(?:\.\d+)?)(?![0-9.])/); if (m2) { const n = parseFloat(m2[1]); if (n > 0 && n <= 50) liters = n; } }
    if (liters == null) return;
    found.push({ g, liters, qtyStr: liters + "L", at: karteTs(entry) });
  });
  // 同一グループが複数行あれば最後の値を採用(重複排除)
  const map = new Map(); found.forEach(f => map.set(f.g.canon, f));
  return [...map.values()];
}
/* この車両のカルテ(新しい順)から、油脂グループごとの「最新の実績量」を求める。AI自動記録のカルテは対象外。 */
function latestKarteFluids() {
  const latest = new Map();
  getKarteList().forEach(k => {
    if (k.auto) return;
    fluidsFromKarteEntry(k).forEach(f => { if (!latest.has(f.g.canon)) latest.set(f.g.canon, f); });
  });
  return latest;
}
/* 諸元の油脂量が、カルテの最新の実績量と食い違う時だけカルテの数値へ差し替える(緑=確定として固定)。
   基本はカルテ優先。ただしカルテの記録より「後に」手入力で直した値(at が新しい)は、手入力を優先して残す。
   一致・カルテ記載なしの項目は触らない。量(〇L)を持つ項目だけが対象(粘度・交換サイクル等は対象外)。同じ油脂の量項目が複数あれば最初の1つだけ。 */
function applyKarteFluids(specs) {
  if (!Array.isArray(specs) || !specs.length || !current) return specs;
  let latest; try { latest = latestKarteFluids(); } catch (e) { return specs; }
  if (!latest.size) return specs;
  const done = new Set();
  return specs.map(s => {
    const g = s && fluidGroupOf(s.k); if (!g || done.has(g.canon)) return s;
    const f = latest.get(g.canon); if (!f) return s;
    const cur = parseLiters(s.v); if (cur == null) return s;
    done.add(g.canon);
    if (Math.abs(cur - f.liters) < 0.001) return s;
    if (s.manual && (s.at || 0) > (f.at || 0)) return s;   // カルテより後の手入力 → 手入力を優先
    return manualSpec(s.k, f.qtyStr, f.at, "karte");       // カルテの記録時刻を持たせる(以後の手入力がこれに勝つ)
  });
}
/* カルテの油脂類の実績量(L)を諸元(この車両の記憶値)へ反映。相違があれば諸元を実績値で更新して保存。 */
function reconcileFluidsFromKarte(entry) {
  if (!entry || entry.deleted || !current) return;
  // 今回のカルテに載った油脂グループについて、全カルテのうち最新(日付順)の実績量を採用(過去日付で入力しても開き直し時の表示と食い違わない)
  const latest = latestKarteFluids();
  const found = [...new Set(fluidsFromKarteEntry(entry).map(f => f.g.canon))].map(c => latest.get(c)).filter(Boolean);
  if (!found.length) return;
  const he = findHistEntry(getHistory(), current) || {};
  const learned = getLearned(vehicleKey(current)) || {};
  let specs = ((he.specs && he.specs.length ? he.specs : learned.specs) || []).map(s => s.manual ? manualSpec(s.k, s.v, s.at) : { k: s.k, v: s.v });
  const changes = [];
  found.forEach(f => {
    // 同じ油脂グループの諸元項目を探す。量(〇L)を持つ項目を優先し、無ければ値が読めない「〜量」項目(粘度などは対象にしない)
    const inGroup = s => { const g = fluidGroupOf(s.k); return g && g.canon === f.g.canon; };
    let i = specs.findIndex(s => inGroup(s) && parseLiters(s.v) != null);
    if (i < 0) i = specs.findIndex(s => inGroup(s) && /量/.test(s.k));
    if (i < 0) {
      // 項目名の言い換え(「ミッション（CVTフルード）」と「ミッションオイル量」など)で
      // 既にある項目を探す。見つかればそれを書き換える(同じ意味の項目を二重に作らない)。
      const canonNew = canonSpecKey(f.g.canon + "量");
      i = specs.findIndex(s => canonSpecKey(s.k) === canonNew);
    }
    if (i < 0) {
      // 諸元に該当項目が無ければ、カルテ実績から新規追加(緑=手動確定)
      specs.push(manualSpec(f.g.canon + "量", f.qtyStr, f.at || Date.now(), "karte"));
      changes.push({ k: f.g.canon + "量", oldV: "", newV: f.qtyStr });
      return;
    }
    const cur = parseLiters(specs[i].v);
    if (cur != null && Math.abs(cur - f.liters) < 0.001) return;   // 一致していれば変更なし
    if (specs[i].manual && (specs[i].at || 0) > (f.at || 0)) return;   // カルテより後の手入力は手入力を優先
    changes.push({ k: specs[i].k, oldV: specs[i].v, newV: f.qtyStr });
    specs[i] = manualSpec(specs[i].k, f.qtyStr, f.at || Date.now(), "karte");   // 実績確定値として緑で固定(AI再読込でも上書きされない)
  });
  if (!changes.length) return;
  saveVehicleAiData(specs);                          // 履歴(DB)＋社内共有へ
  setLearned(vehicleKey(current), { specs });        // この端末の記憶へ
  try { refreshSpecsView(); } catch (e) {}   // メンテを見ていなくても描き直しておく
  // 表示は簡潔に。括弧書き(例:「デフオイル（デファレンシャルオイル）」)や末尾「量」を落として重複を防ぐ
  const shortK = k => String(k).replace(/[（(].*?[）)]/g, "").replace(/量$/, "").trim();
  showToast("諸元を更新しました\n" + changes.map(c => "・" + shortK(c.k) + " " + c.newV).join("\n"));
}
/* 記憶している諸元を画面に描き直す。
   カルテの実績反映や手の訂正のあと、メンテ画面を開き直した時に最新が出るようにする。
   どれを使うかは車両を開いた時と同じ判定(DB/車両レコード/学習のうち最後に更新されたもの)。 */
function refreshSpecsView() {
  if (!current || typeof renderSpecs !== "function") return;
  let hit = null;
  try {
    if (current.type) {
      const code = current.type.includes("-") ? current.type.split("-")[1] : current.type;
      hit = findVehicle(code);
    }
    if (current.vin) { const byVin = CUSTOM_DB.find(x => x.vin && x.vin === current.vin); if (byVin) hit = byVin; }
  } catch (e) {}
  const he = findHistEntry(getHistory(), current) || null;
  const learned = getLearned(vehicleKey(current)) || null;
  const learnedAt = learned && learned.at ? (Date.parse(learned.at) || 0) : 0;
  const cands = [
    { list: hit && hit.specs, t: (hit && hit.updatedAt) || 0, src: "db" },
    { list: he && he.specs, t: (he && he.updatedAt) || 0, src: "learned" },
    { list: learned && learned.specs, t: learnedAt, src: "learned" },
  ];
  let best = null;
  for (const c of cands) if (c.list && c.list.length && (!best || c.t >= best.t)) best = c;
  const maker = (hit && hit.maker) || (he && he.maker) || (learned && learned.maker) || "";
  if (best) renderSpecs(withHeavyTorque(applyKarteFluids(best.list), current, maker), best.src);
}
function textToSpecs(text) {
  return (text || "").split(/\n+/).map(l => l.trim()).filter(Boolean).map(l => {
    const i = l.search(/[:：]/);
    return i > 0 ? { k: l.slice(0, i).trim(), v: l.slice(i + 1).trim() } : { k: l, v: "" };
  }).filter(s => s.k);
}
/* 諸元テキスト → [{k,v}] 抽出。改行が無く「項目: 値。項目: 値。」の文章でも分割できる */
let lastSpecAiText = "";
function splitSpecText(text) {
  let t = " " + (text || "").replace(/```/g, "").replace(/[■【][^。\n]*[】]?/g, " ");
  t = t.replace(/その他[^:：。\n]*[:：]/g, " ");   // 「その他…追加:」等のノイズを除去
  // 「。」「・」「番号.」「改行」の直後に来る『短いラベル:』の前で改行(値の途中の。では切らない)
  t = t.replace(/([。\n・]|\d+[.)、]\s)\s*(?=[^\s:：。、，)）]{2,16}[:：])/g, "$1\n");
  return t.split(/\n+/)
    .map(s => s.replace(/^[\s。・]+/, "").replace(/^\d+[.)、]\s*/, "").trim())
    .filter(Boolean)
    .map(seg => {
      const i = seg.search(/[:：]/); if (i <= 0) return null;
      const k = seg.slice(0, i).trim();
      const v = seg.slice(i + 1).trim().replace(/[。\s]+$/, "");
      return (k && v && k.length <= 16) ? { k, v } : null;
    })
    .filter(Boolean);
}
const aiTextToSpecs = splitSpecText;
/* 1項目に固まった値を項目ごとに分解(壊れた保存データの表示・編集を救済) */
function normalizeSpecs(specs) {
  const out = [];
  (specs || []).forEach(s => {
    // 値に複数の「ラベル:」が含まれる＝固まったデータ → 分解
    const merged = splitSpecText(s.k + ": " + s.v);
    if (merged.length > 1) out.push(...merged.map(m => s.manual ? manualSpec(m.k, m.v, s.at, s.src) : m));
    else out.push(s.manual ? manualSpec(s.k, s.v, s.at, s.src) : { k: s.k, v: s.v });
  });
  // 値が空 or「（要確認）」だけの項目は非表示(見苦しいため)。ただし手入力項目は残す
  const isEmptyish = v => { const t = String(v || "").replace(/[（）()\s]/g, ""); return t === "" || t === "要確認"; };
  // 「該当なし/非該当/装備なし/存在しない」等＝その車両に存在しない項目は表示しない
  const isNotApplicable = v => {
    const t = String(v || "").normalize("NFKC").replace(/[（）()\[\]【】\s　]/g, "").toLowerCase();
    // n/a・none は単独か日本語の注記付きだけ対象(「NA KF-VE 3.0L」のようなNA/ターボ見出し付きの値を巻き込まない)
    return /^(該当なし|該当無し|該当せず|非該当|なし|無し|装備なし|設定なし|該当項目なし|存在しない)/.test(t) || /^(n\/?a|none)(?![a-z0-9])/.test(t)
      || /(該当なし|非該当|存在しない|装備されていない|設定されていない|該当する.*ない)/.test(t);
  };
  // 同名項目は先勝ちで重複排除。表示名は既知の正式名称に正規化(AI出力の表記ゆれ・文字化け対策)
  const seen = new Set();
  return out.filter(s => {
    if (!s.manual && isEmptyish(s.v)) return false;
    if (!s.manual && isNotApplicable(s.v)) return false;   // 該当なしは非表示
    if (!s.manual) s.k = canonDisplayKey(s.k);              // 例: クーラant量 → クーラント量
    const key = s.k; if (seen.has(key)) return false; seen.add(key); return true;
  });
}

/* 項目ごとの訂正フォーム(行ごとに 項目名／値) */
function addSpecRow(k, v) {
  const row = document.createElement("div"); row.className = "specEditRow";
  const ik = document.createElement("input"); ik.type = "text"; ik.className = "seK"; ik.placeholder = "項目"; ik.value = k || "";
  const iv = document.createElement("input"); iv.type = "text"; iv.className = "seV"; iv.placeholder = "値"; iv.value = v || "";
  const del = document.createElement("button"); del.type = "button"; del.className = "seDel"; del.textContent = "×";
  del.addEventListener("click", () => row.remove());
  row.append(ik, iv, del);
  $("specEditRows").appendChild(row);
}
function collectSpecRows() {
  // 直前の表示値と比較し、変更した項目(と新規項目)だけ「手動修正」フラグを付ける
  const prior = {}; (shownSpecs || []).forEach(s => { prior[s.k] = { v: s.v, manual: !!s.manual, at: s.at || 0 }; });
  const out = [];
  $("specEditRows").querySelectorAll(".specEditRow").forEach(r => {
    const k = r.querySelector(".seK").value.trim(), v = r.querySelector(".seV").value.trim();
    if (!k) return;
    const p = prior[k];
    const manual = p ? (p.v !== v ? true : p.manual) : true;   // 値が変わった/新規 → 手動
    // 変えた/新規の項目は今の時刻を刻む。変えていない手動項目は元の時刻を保つ
    out.push(manual ? manualSpec(k, v, (p && p.v === v && p.manual) ? p.at : Date.now()) : { k, v });
  });
  return out;
}
/* AI諸元に、手動修正済み(緑)項目を上書き保持してマージ(『最新に更新』で手入力が消えないように)。
   ただし油脂量がカルテの最新の実績量と食い違う項目だけは、カルテの数値を優先する。 */
function mergeKeepManual(aiSpecs, curSpecs) {
  const manual = {}; (curSpecs || []).forEach(s => { if (s.manual) manual[s.k] = s; });
  const used = new Set();
  const out = (aiSpecs || []).map(s => {
    if (manual[s.k]) { used.add(s.k); return manualSpec(s.k, manual[s.k].v, manual[s.k].at); }
    return s;
  });
  Object.keys(manual).forEach(k => { if (!used.has(k)) out.push(manualSpec(k, manual[k].v, manual[k].at)); });
  return applyKarteFluids(out);
}
$("btnSpecEdit").addEventListener("click", () => addSpecItemInline());
$("btnSpecAddRow").addEventListener("click", () => addSpecRow("", ""));
$("btnSpecEditCancel").addEventListener("click", () => toggle("specEditBox", false));
$("btnSpecSave").addEventListener("click", () => {
  const vk = vehicleKey(current);
  if (!vk) { uiAlert("車両を識別できないため保存できません(車台番号や指定・類別が必要です)。"); return; }
  const specs = collectSpecRows();
  if (!specs.length) { uiAlert("1件以上入力してください。"); return; }
  setLearned(vk, { specs });
  saveVehicleAiData(specs, null);
  registerVehicleToDB({ silent: true });   // 訂正した諸元をDB登録車種にも反映(更新)
  renderSpecs(specs, "learned");
  toggle("specEditBox", false);
});

function fillList(id, arr, chk) {
  const ul = $(id); ul.innerHTML = "";
  arr.forEach(t => { const li = document.createElement("li"); if (chk) li.className = "chk"; li.textContent = t; ul.appendChild(li); });
}
/* 修理タブへ移動して部品名/症状で手順検索 */
function gotoRepair(term) {
  switchView("parts"); window.scrollTo(0, 0);
  const inp = $("partName"); inp.value = term;
  $("btnPartsGo").click();
}
/* 故障/原因の文からAIで交換部品名を特定 → 修理タブの部品名へ挿入して検索 */
async function gotoRepairFromText(rawText, kind) {
  switchView("parts"); window.scrollTo(0, 0);
  const inp = $("partName");
  let part = rawText;
  if (aiOK()) {
    inp.value = "🔧 部品を特定中…";
    try {
      const lead = kind === "fault"
        ? "次の自動車の定番故障・不具合から、修理で交換する主要な部品名を1つだけ、日本語の部品名のみ短く答えてください(説明・記号・句読点なし)。\n不具合: "
        : "次の自動車の故障原因から、交換・修理対象となる主要な部品名を1つだけ、日本語の部品名のみ短く答えてください(説明・記号・句読点なし)。\n原因: ";
      const r = await geminiAsk(lead + rawText);
      const p = (r.text || "").split(/\n/)[0].replace(/[「」『』。、・*#:：\-]/g, "").trim();
      if (p) part = p.slice(0, 40);
    } catch (e) {}
  }
  inp.value = part;
  $("btnPartsGo").click();
}
/* 原因候補をタップ→修理タブの「点検手順」にAIで詳しい点検方法を表示 */
async function gotoInspection(text) {
  switchView("parts"); window.scrollTo(0, 0);
  toggle("secInspect", true);
  setText("inspectTarget", "点検対象: " + text);
  const box = $("inspectResult"); box.textContent = "🔧 メカ君が点検手順を調べています…(数秒〜十数秒)";
  $("secInspect").scrollIntoView({ behavior: "smooth" });
  if (!aiOK()) {
    box.textContent = "点検手順のAI調査には設定タブで無料Geminiキーが必要です。"; return;
  }
  try {
    const prompt = [
      "あなたは日本の自動車整備士を支援するベテラン整備士『メカ君』です。次の故障原因について、現場での点検方法を、経験の浅い整備士にも分かるよう具体的に説明してください。",
      "前置き・免責不要。Markdown記号(**、#、表)は使わず、必ず次の形式で:",
      "■準備する工具・計測器",
      "必要な工具・テスター等を列挙。",
      "■点検手順",
      "1. どこを どの工具で どう測る/見るか。判定の目安となる数値・状態を必ず添える。",
      "2.（番号順に具体的に。安全確保→分解/アクセス→計測→判定の順）",
      "■判定の目安",
      "正常値・異常値の境目を具体的に。",
      "■次のアクション",
      "点検結果に応じた次の一手を1〜2行。",
      "",
      "■対象車両: " + vehicleDesc(),
      "■点検する原因: " + text,
    ].join("\n");
    const r = await geminiAsk(prompt);
    renderAiAnswer(box, r.text);
  } catch (e) {
    if (e.message !== "__cancelled__") box.textContent = "⚠ " + (e.message || "AIへの接続に失敗しました");
  }
}
/* 定番故障の重複除去: 言い換えただけの同一内容(2〜3件重複)をまとめる。
   正規化(記号・空白を除く)＋2-gramの類似度で判定し、より詳しい(長い)方を残す。 */
function dedupFaults(list) {
  // 記号除去＋末尾の飾り言葉(症状/不調/傾向 等)を落として「主題」で比較しやすくする
  const norm = s => String(s || "").replace(/[\s、。，,.・「」『』（）()\/／:：;；!！?？…\-–—~〜]/g, "").toLowerCase()
    .replace(/(という|による|といった)?(症状|不具合|不調|トラブル|故障|傾向|現象|問題|事例)(が(発生|多い|出る|見られる)?する?ことがある|が多い|が出る|になる|になりやすい)?$/g, "");
  const bigrams = s => { const g = new Set(); for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2)); if (s.length === 1) g.add(s); return g; };
  const sim = (a, b) => { if (!a.size || !b.size) return 0; let inter = 0; for (const x of a) if (b.has(x)) inter++; return inter / (a.size + b.size - inter); };
  const out = [], keys = [];
  (list || []).forEach(item => {
    if (isJunkAiText(item)) return;   // 過去に「[object Object]」で保存された項目は捨てる
    const n = norm(item); if (!n) return;
    const bg = bigrams(n);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (n === k.n || n.includes(k.n) || k.n.includes(n) || sim(bg, k.bg) >= 0.5) {
        if (String(item).length > String(out[i]).length) { out[i] = item; keys[i] = { n, bg }; }   // 詳しい方を残す
        return;
      }
    }
    out.push(item); keys.push({ n, bg });
  });
  return out;
}
/* 定番故障・持病の一覧(タップ機能なし) */
function renderFaultList(faults) {
  const ul = $("faultList"); ul.innerHTML = "";
  dedupFaults(faults || []).forEach(t => {
    const li = document.createElement("li"); li.textContent = t;
    ul.appendChild(li);
  });
}
/* AIが調べたリコール・改善対策の一覧を描画(参考情報の注記付き) */
function renderRecalls(recalls) {
  recalls = (recalls || []).filter(t => !isJunkAiText(t));
  fillList("recallList", recalls, false);
  toggle("recallList", recalls.length > 0);
  toggle("recallNote", recalls.length > 0);
}
/* 車台番号→型式 のキャッシュ＆AI特定 */
function getCachedKata(vin) { try { return JSON.parse(localStorage.getItem("ss_katacache") || "{}")[vinPrefix(vin).toUpperCase()] || null; } catch (e) { return null; } }
function setCachedKata(vin, k) { try { const c = JSON.parse(localStorage.getItem("ss_katacache") || "{}"); c[vinPrefix(vin).toUpperCase()] = k; localStorage.setItem("ss_katacache", JSON.stringify(c)); } catch (e) {} }
async function resolveKatashiki(type, vin) {
  if (type && type.includes("-")) return type;          // 読み取った完全形の型式があればそれ
  if (!vin) return type || "";
  const cached = getCachedKata(vin); if (cached) return cached;
  if (!localStorage.getItem(LS.gemini)) return type || vinPrefix(vin);
  try {
    const prompt = "次の日本の自動車の車台番号から、車検証に記載される『型式』を1つだけ答えてください。型式のみ(例: QKG-FV60VX)、説明・記号・改行なし。車台番号: " + vin + (type ? " / 参考: " + type : "");
    const r = await geminiAsk(prompt);
    const k = (r.text || "").split(/\n/)[0].replace(/[「」『』。、\s]/g, "").trim().toUpperCase();
    if (/^[0-9A-Z]{2,4}-[A-Z0-9]{3,10}$/.test(k)) { setCachedKata(vin, k); return k; }
  } catch (e) {}
  return type || vinPrefix(vin);
}
function renderRecallVin(type, vin) {
  const box = $("recallVin"); box.innerHTML = "";
  // 別の車両に切り替わったので、前の車のリコール表示は消し、取得中の応答も無効にする
  toggle("recallMlitWrap", false); mlitSeq++;
  toggle("lnkMlit", true);   // 自動照合が成立したら下で隠す(成立していれば手動検索は要らない)
  if (!vin && !type) return;
  const head = document.createElement("div"); head.className = "hint"; head.style.margin = "0 0 6px";
  head.textContent = "メーカーのリコール検索で使います。タップでコピーできます。";
  box.appendChild(head);
  const cols = document.createElement("div"); cols.style.cssText = "display:flex;flex-direction:column;gap:8px";
  // タップでコピーするピルボタン。メーカーのリコール検索ページに貼るためのもの。
  const mkCol = (label, val) => {
    const btn = document.createElement("button"); btn.type = "button"; btn.className = "copyKata"; btn.style.marginTop = "0";
    const code = document.createElement("b"); code.textContent = val;
    btn.append(document.createTextNode("📋 " + label + ": "), code, document.createTextNode(" をコピー"));
    btn.addEventListener("click", () => {
      copyText(code.textContent);
      btn.innerHTML = "✓ コピー";
      setTimeout(() => { btn.innerHTML = ""; btn.append(document.createTextNode("📋 " + label + ": "), code, document.createTextNode(" をコピー")); }, 1200);
    });
    return { col: btn, code };
  };
  // 型式: 車台番号から正しい型式を特定して表示(初期は仮表示→AI/キャッシュで更新)
  const kataInit = (type && type.includes("-")) ? type : (vin ? (getCachedKata(vin) || vinPrefix(vin)) : (type || ""));
  const kataCol = mkCol("型式", kataInit || "—");
  cols.appendChild(kataCol.col);
  if (vin) cols.appendChild(mkCol("車台番号", vin).col);
  box.appendChild(cols);
  // 型式が確定した時点で、その型式で国交省の届出を照合する(利用者の入力は不要)
  if (vin) resolveKatashiki(type, vin).then(k => { if (k) { kataCol.code.textContent = k; loadMlitRecalls(k, vin); } });
  else if (kataInit && kataInit.indexOf("-") >= 0) loadMlitRecalls(kataInit, vin);
}

/* ===== 国土交通省のリコール届出を自動で照合する =====
   車検証から拾った型式でそのまま引くので、利用者は何も入力しない。
   ・取得はサーバー(recallLookup)経由。ブラウザから国交省を直接叩くとCORSで弾かれるのと、
     型式ごとに7日キャッシュして先方へのアクセスを週1回程度に抑えるため。
   ・車台番号が対象範囲に入っているかの判定は、この端末の中だけで行う。
     サーバーへ車台番号を送る必要が無いので送らない。
   ・国交省のコンテンツは公共データ利用規約(PDL1.0)で出典の表示が要る。
     抽出・整形して出しているので、出典とあわせて「当アプリで抽出した」旨も出す。 */
let mlitSeq = 0;          // 車両を切り替えた時に、古い応答で画面を上書きしないための通し番号
const mlitMem = {};       // 同じ型式を開き直した時に取りに行かない(画面内のキャッシュ)

/* "LA150S-0168836" を 接頭辞 と 連番 に割る。最後のハイフンで割る。 */
function splitChassis(s) {
  const t = String(s || "").toUpperCase()
    .replace(/[‐‑‒–—―ー−]/g, "-").replace(/\s+/g, "");
  const i = t.lastIndexOf("-");
  if (i <= 0 || i === t.length - 1) return null;
  return { pre: t.slice(0, i), num: t.slice(i + 1) };
}
/* 1つの範囲に入っているか。"in"(範囲内)/"out"(範囲外)/"unknown"(判定できない)。
   ★終わりの番号が空の届出が実在する。そこを「以降すべて対象」と勝手に広げると
     対象でない車を対象と言ってしまうので、判定できない扱いにする。 */
function chassisInRange(vin, from, to) {
  const v = splitChassis(vin), a = splitChassis(from), b = splitChassis(to);
  if (!v || !a || !b) return "unknown";
  if (v.pre !== a.pre || v.pre !== b.pre) return "unknown";          // 系列が違う範囲は判定材料にしない
  if (!/^\d+$/.test(v.num) || !/^\d+$/.test(a.num) || !/^\d+$/.test(b.num)) return "unknown";
  const n = Number(v.num);
  return (n >= Number(a.num) && n <= Number(b.num)) ? "in" : "out";
}
/* 届出1件ぶんの判定。1つでも範囲内なら範囲内。判定できない範囲が混ざれば「要確認」。 */
function judgeRecall(vin, item) {
  if (!vin) return "unknown";
  let seen = false, unknown = false;
  for (const m of (item.models || [])) {
    for (const r of (m.ranges || [])) {
      seen = true;
      const h = chassisInRange(vin, r.from, r.to);
      if (h === "in") return "in";
      if (h === "unknown") unknown = true;
    }
  }
  return (!seen || unknown) ? "unknown" : "out";
}

/* 取得して描画する。失敗しても下の外部リンクは残るので、画面は壊れない。 */
async function loadMlitRecalls(kata, vin) {
  const wrap = $("recallMlit"), stat = $("recallMlitStat");
  if (!wrap || !stat) return;
  const key = String(kata || "").toUpperCase().replace(/\s+/g, "");
  const seq = ++mlitSeq;
  if (!key || !window.Cloud || !window.Cloud.callFn) { toggle("recallMlitWrap", false); toggle("lnkMlit", true); return; }
  toggle("recallMlitWrap", true);
  toggle("recallMlitSrc", false);
  wrap.innerHTML = "";
  stat.textContent = "国土交通省のリコール届出を照合中…（" + key + "）";
  let data = mlitMem[key];
  if (!data) {
    try {
      data = await window.Cloud.callFn("recallLookup", { kata: key });
      mlitMem[key] = data;
    } catch (e) {
      if (seq !== mlitSeq) return;
      stat.textContent = "⚠ 国土交通省の照合ができませんでした（" + (e.message || e) + "）。下のリンクからご確認ください。";
      toggle("lnkMlit", true);   // 自動で引けなかった時だけ、手動検索のリンクを出す
      return;
    }
  }
  if (seq !== mlitSeq) return;        // 別の車両に切り替わっていたら、この結果は捨てる
  paintMlitRecalls(data, vin);
}

/* 判定の見た目。範囲内=注意色、範囲外=安心色、要確認=色なし */
const MLIT_JUDGE = {
  in: { cls: "badge warn", t: "範囲内" },   // 長くすると狭い画面で開閉マークが次の行に落ちる
  out: { cls: "badge ok", t: "範囲外" },
  unknown: { cls: "badge gray", t: "要確認" },
};

function paintMlitRecalls(data, vin) {
  const wrap = $("recallMlit"), stat = $("recallMlitStat");
  wrap.innerHTML = "";
  toggle("lnkMlit", false);   // 型式での照合は済んだので、国交省サイトでの手動検索リンクは出さない
  const items = (data && data.items) || [];
  const kata = (data && data.kata) || "";
  if (!items.length) {
    stat.textContent = "✓ 国土交通省の届出に、この型式（" + kata + "）のリコールは見つかりませんでした。";
    toggle("recallMlitSrc", true);
    paintMlitSrc(data);
    return;
  }
  let hits = 0;
  for (const it of items) {
    const j = judgeRecall(vin, it);
    if (j === "in") hits++;
    const d = document.createElement("details"); d.className = "rcItem";
    const s = document.createElement("summary");
    const dt = document.createElement("span"); dt.className = "rcDate"; dt.textContent = it.date || "";
    const dv = document.createElement("span"); dv.className = "rcDev";
    dv.textContent = (it.kind && it.kind !== "リコール" ? "[" + it.kind + "] " : "") + (it.device || "");
    const bg = document.createElement("span"); const jj = MLIT_JUDGE[j] || MLIT_JUDGE.unknown;
    bg.className = jj.cls; bg.textContent = jj.t;
    s.appendChild(dt); s.appendChild(dv); s.appendChild(bg);
    d.appendChild(s);

    const b = document.createElement("div"); b.className = "rcBody";
    const row = (label, text, cls) => {
      if (!text) return;
      const l = document.createElement("div"); l.className = "rcLbl"; l.textContent = label;
      const v = document.createElement("div"); if (cls) v.className = cls; v.textContent = text;
      b.appendChild(l); b.appendChild(v);
    };
    row("不具合の内容", it.situation);
    row("改善措置", it.measures);
    for (const m of (it.models || [])) {
      const label = "対象の車台番号（" + m.name + (m.common ? "／" + m.common : "") + "）";
      const txt = (m.ranges || []).map((r) => r.from + " 〜 " + (r.to || "（終わりの記載なし）")).join("\n") || "（記載なし）";
      row(label, txt, "rcRange");
    }
    if (it.cars) row("対象台数", Number(it.cars).toLocaleString("ja-JP") + " 台");
    if (it.no || it.pdf) {
      const f = document.createElement("div"); f.className = "rcFoot";
      if (it.no) { const n = document.createElement("span"); n.className = "rcNo"; n.textContent = "届出番号 " + it.no; f.appendChild(n); }
      if (it.pdf) {
        const a = document.createElement("a"); a.className = "rcPdf"; a.href = it.pdf;
        a.target = "_blank"; a.rel = "noopener"; a.textContent = "📄 届出書(PDF) ↗";
        f.appendChild(a);
      }
      b.appendChild(f);
    }
    d.appendChild(b);
    wrap.appendChild(d);
  }
  const head = "国土交通省の届出 " + items.length + " 件"
    + (data.total > items.length ? "（全" + data.total + "件のうち新しい順）" : "");
  stat.textContent = (hits ? "🔺 " : "") + head + (vin ? (hits ? " ／ うち " + hits + " 件はお手元の車台番号が対象範囲内です" : " ／ お手元の車台番号が範囲内のものはありません") : "");
  toggle("recallMlitSrc", true);
  paintMlitSrc(data);
}

/* 出典の表示。公共データ利用規約(PDL1.0)で出典の記載が要るうえ、
   加工して出している場合はその旨も書く必要がある。あわせて国交省自身の注意書きも出す。 */
function paintMlitSrc(data) {
  const el = $("recallMlitSrc");
  if (!el) return;
  el.innerHTML = "";
  const note = document.createElement("div");
  note.textContent = "※ 車台番号が範囲内でも、仕様の違いや実施済みにより対象外のことがあります。最終的な確認はメーカー・販売会社で行ってください。";
  const src = document.createElement("div");
  src.appendChild(document.createTextNode("出典："));
  const a = document.createElement("a");
  a.href = (data && data.source && data.source.url) || "https://renrakuda.mlit.go.jp/renrakuda/recall-search.html";
  a.target = "_blank"; a.rel = "noopener";
  a.textContent = (data && data.source && data.source.name) || "国土交通省 自動車不具合情報ホットライン";
  src.appendChild(a);
  src.appendChild(document.createTextNode("（同サイトの情報を型式で抽出して表示しています）"));
  el.appendChild(note); el.appendChild(src);
}

/* =========================================================
   スキャン履歴 (型式/車台番号/日時のみ。所有者情報は保存しない)
   ========================================================= */
function getHistory() {
  try { return JSON.parse(localStorage.getItem(LS.hist)) || []; } catch (e) { return []; }
}
/* 同一車両(車台番号 または ナンバー)の重複を1件に統合。新しい情報・updatedAtを優先して残す */
function dedupeHistory(list) {
  const out = []; const idx = {};
  for (const h of (list || [])) {
    if (!h) continue;
    const key = (h.vin && ("V:" + String(h.vin).toUpperCase())) || (h.plate && ("P:" + normPlate(h.plate))) || null;
    if (key == null) { out.push(h); continue; }
    if (idx[key] == null) { idx[key] = out.length; out.push(h); continue; }
    /* 既存とマージ(各フィールドは値がある方/新しい方を採用)。
       ★項目を名指しで組み立て直してはいけない。名簿から漏れた項目は統合のたびに消える。
         実際、進捗(intakeStatus/statusAt)とコメント(comments)と所属店舗(_tid)が漏れていて、
         クラウド受信のたび(cloud.jsのrecords購読が統合を呼ぶ)に進捗が「入庫」へ戻り、
         進め直しても次の受信でまた消えるので直せない、という状態になっていた。
         両方の項目を全部引き継いでから、特別扱いが要るものだけ上書きする。 */
    const a = out[idx[key]];
    const newer = (h.updatedAt || 0) >= (a.updatedAt || 0) ? h : a;
    const older = newer === h ? a : h;
    const m = {};
    Object.keys(older).forEach(k => { if (older[k] != null) m[k] = older[k]; });
    Object.keys(newer).forEach(k => { if (newer[k] != null) m[k] = newer[k]; });
    // 追記しかしないもの(カルテ・レ点・コメント)は、どちらの端末の分も失わないようunionで統合
    m.karte = mergeKarte(a.karte, h.karte);
    m.confirms = mergeConfirms(a.confirms, h.confirms);
    if (typeof mergeComments === "function") m.comments = mergeComments(a.comments, h.comments);
    m.id = a.id || h.id;
    m.rid = newer.rid || older.rid || a.rid || h.rid;
    m.at = newer.at || older.at;
    m.updatedAt = Math.max(a.updatedAt || 0, h.updatedAt || 0);
    out[idx[key]] = m;
  }
  return out;
}
/* 重複を統合して保存し、統合後の配列を返す(描画・検索の前に呼ぶ) */
function dedupeHistoryStore() {
  const before = getHistory();
  const after = dedupeHistory(before);
  if (after.length !== before.length) localStorage.setItem(LS.hist, JSON.stringify(after.slice(0, 500)));
  return after;
}
/* ナンバー比較用の正規化 (空白・記号除去、全角英数→半角) */
function normPlate(s) {
  if (!s) return "";
  return String(s)
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\-・･.．]/g, "")
    .toUpperCase();
}
/* 不変の識別ID(訂正で登録番号や型式が変わっても同じレコードを追える) */
function newRid() { return "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
/* 同一車両の既存履歴を探す (不変ID > 車台番号 > ナンバー の順) */
function findHistEntry(hist, d) {
  return hist.find(h =>
    (d.rid && h.rid && h.rid === d.rid) ||
    (d.vin && h.vin && h.vin === d.vin) ||
    (!d.vin && d.plate && h.plate && normPlate(h.plate) === normPlate(d.plate)));
}
function addHistory(d) {
  const hist = getHistory();
  const exist = findHistEntry(hist, d);
  let target;
  if (exist) {
    // 同一車両: 情報を統合して先頭へ (使用者名・不変IDは保持)
    if (!exist.rid) exist.rid = d.rid || newRid();
    Object.assign(exist, {
      type: d.type || exist.type, vin: d.vin || exist.vin, plate: d.plate || exist.plate,
      engine: d.engine || exist.engine,
      expiry: d.expiry ? d.expiry.getTime() : exist.expiry,
      firstReg: d.firstReg || exist.firstReg, kataShitei: d.kataShitei || exist.kataShitei,
      at: new Date().toISOString(), updatedAt: Date.now(),
    });
    hist.splice(hist.indexOf(exist), 1); hist.unshift(exist);
    target = exist;
  } else {
    target = {
      id: Date.now(), rid: d.rid || newRid(), type: d.type || null, vin: d.vin || null, plate: d.plate || null, name: null,
      engine: d.engine || null,
      expiry: d.expiry ? d.expiry.getTime() : null,
      firstReg: d.firstReg || null, kataShitei: d.kataShitei || null,
      at: new Date().toISOString(), updatedAt: Date.now(),
    };
    hist.unshift(target);
  }
  if (d && !d.rid) d.rid = target.rid;   // current等にも不変IDを伝播(以降の訂正で同じレコードを更新)
  // 店舗ログイン中なら店舗ID(_tid)を刻む → 入庫ボードは自店舗のものだけ表示される(他店舗との混在防止)
  { const t = curTid(); if (t) target._tid = t; }
  localStorage.setItem(LS.hist, JSON.stringify(hist.slice(0, 200)));
  renderHistory();
  if (window.Cloud) window.Cloud.pushRecord(target);   // 社内共有へ
}
/* 現在表示中の車両に使用者名を保存 */
function saveUserName(name) {
  const hist = getHistory();
  let e = findHistEntry(hist, current);
  if (!e) { addHistory(current); e = findHistEntry(getHistory(), current); if (!e) return; }
  const h2 = getHistory();
  const t = findHistEntry(h2, current);
  // 空欄("")は「意図的に消した」印として保持し、統合時に古い名前へ戻らないようにする(null=未入力とは区別)
  if (t) { t.name = noEmail(name); t.updatedAt = Date.now(); localStorage.setItem(LS.hist, JSON.stringify(h2)); renderHistory(); if (window.Cloud) window.Cloud.pushRecord(t); }
}
/* ===== 入庫ボード: スキャンした車両を区分色で現在庫一覧 ===== */
const INTAKE_KINDS = {
  "車検": { label: "車検", cls: "ikShaken" },
  "点検": { label: "点検", cls: "ikTenken" },
  "修理": { label: "修理", cls: "ikRepair" },
  "事故": { label: "板金", cls: "ikJiko" },
};
/* ===== 進捗ステータス(入庫→作業中→完了→引渡待) =====
   既存レコードには intakeStatus が無いため、未設定は「入庫」として扱う(後方互換)。 */
const INTAKE_STATUS = {
  "入庫":   { label: "入庫",   cls: "stIn",   desc: "受付済み・未着手" },
  "作業中": { label: "作業中", cls: "stWork", desc: "作業を進行中" },
  "完了":   { label: "完了",   cls: "stDone", desc: "作業は完了" },
  "引渡待": { label: "引渡待", cls: "stWait", desc: "連絡済み・引渡待ち" },
};
const STATUS_ORDER = ["入庫", "作業中", "完了", "引渡待"];
function statusOf(h) { return (h && INTAKE_STATUS[h.intakeStatus]) ? h.intakeStatus : "入庫"; }
/* 進捗を設定(社内共有へも反映)。レ点と同じく軽量更新を優先。 */
function setIntakeStatus(rid, st) {
  if (!INTAKE_STATUS[st]) return;
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  if (statusOf(t) === st) return;
  t.intakeStatus = st; t.statusAt = Date.now(); t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) {
    if (typeof window.Cloud.updateRecordFields === "function") window.Cloud.updateRecordFields(t, { intakeStatus: st, statusAt: t.statusAt });
    else window.Cloud.pushRecord(t);
  }
  renderIntakeBoard();
  try { renderHomeIntake(); } catch (e) {}   // ホームの「現在の入庫状況」にも即反映
}
/* 次の進捗へ1段進める(最終段では何もしない) */
function advanceStatus(rid) {
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  const i = STATUS_ORDER.indexOf(statusOf(t));
  if (i < 0 || i >= STATUS_ORDER.length - 1) return;
  setIntakeStatus(rid, STATUS_ORDER[i + 1]);
}
/* ボードの列分け(この端末で記憶): "kind"=区分別 / "status"=進捗別 */
/* 入庫管理の区分しぼり込み(すべて/車検/点検/修理/板金)。この端末で記憶 */
function getBoardKind() {
  try { const v = localStorage.getItem("ss_ibKind") || "all"; return (v === "all" || INTAKE_KINDS[v]) ? v : "all"; } catch (e) { return "all"; }
}
function setBoardKind(k) { try { localStorage.setItem("ss_ibKind", k); } catch (e) {} renderIntakeBoard(); }
/* ボードの絞り込み語(番号・使用者・型式・担当を横断検索。この端末で記憶) */
/* ナンバーの下4桁(例「大阪 480 あ 12-34」→「12-34」)。区切りが無ければそのまま返す */
function plateLast4(p) {
  const t = String(p || "").trim();
  if (!t) return "";
  const parts = t.split(/[ 　]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : t;
}
/* 入庫からの経過日数 */
function intakeDays(h) { return h && h.intakeAt ? Math.floor((Date.now() - h.intakeAt) / 86400000) : 0; }
/* ===== レ点(確認済み): 入庫管理ログイン者ごとに固定色。打つと自分の色の✓が横1列に並ぶ ===== */
/* 修理の各項目の見出しアイコン(案C) */
const REPAIR_ICONS = {
  "取り付け位置": "📍", "所要時間": "⏱", "部品注文リスト": "🧩", "別途必要な工具": "🔧",
  "特殊作業": "⚠", "交換手順": "📝", "締付トルク": "🔩", "手動": "🛠",
};
const CONFIRM_COLORS = ["#3D6184", "#4A7A6B", "#9A6B3C", "#8A3A2E", "#6F5B82", "#2E6E7E", "#A3566B", "#6E7A3C", "#8A7430", "#4C5A86", "#3F7A72", "#7A5C8A"];
/* uid/名前から固定色を決定的に割当(毎回同じ色) */
function colorForUser(key) {
  let h = 0; const s = String(key || "guest");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return CONFIRM_COLORS[h % CONFIRM_COLORS.length];
}
/* この端末のログイン者の識別子・表示名・色 */
function myConfirmId() {
  const uid = (window.Cloud && typeof window.Cloud.myUid === "function" && window.Cloud.myUid()) || "";
  const nm = (window.Cloud && typeof window.Cloud.myName === "function" && window.Cloud.myName()) || "";
  let dev = ""; try { dev = localStorage.getItem("ss_devId") || ""; if (!dev) { dev = "d" + Math.random().toString(36).slice(2, 8); localStorage.setItem("ss_devId", dev); } } catch (e) {}
  const id = uid || dev;
  return { id, name: nm || "担当", color: colorForUser(id) };
}
/* 確認レ点の配列(uid重複なしでunion。最新atを保持) */
function mergeConfirms(a, b) {
  const map = {};
  (a || []).concat(b || []).forEach(c => { if (c && c.id) { const e = map[c.id]; if (!e || (c.at || 0) >= (e.at || 0)) map[c.id] = c; } });
  return Object.values(map);
}
/* 自分のレ点をトグル(打つ/外す) */
function toggleConfirm(rid) {
  const me = myConfirmId();
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  const arr = Array.isArray(t.confirms) ? t.confirms.slice() : [];
  const i = arr.findIndex(c => c.id === me.id);
  if (i >= 0) arr.splice(i, 1);
  else arr.push({ id: me.id, name: me.name, color: me.color, at: Date.now() });
  t.confirms = arr; t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  // レ点だけを軽量に反映(全端末への同期を速く)。未対応環境はpushRecordにフォールバック。
  if (window.Cloud) {
    if (typeof window.Cloud.updateRecordFields === "function") window.Cloud.updateRecordFields(t, { confirms: t.confirms });
    else window.Cloud.pushRecord(t);
  }
  renderIntakeBoard();
}
/* 入庫ボードの区分フィルター(この端末で記憶)。"" =すべて / 区分キー */
function getIntakeFilter() { try { return localStorage.getItem("ss_intakeFilter") || ""; } catch (e) { return ""; } }
function setIntakeFilter(k) { try { if (k) localStorage.setItem("ss_intakeFilter", k); else localStorage.removeItem("ss_intakeFilter"); } catch (e) {} renderIntakeBoard(); }
/* 現在ログイン中の店舗(テナント)ID。未ログイン/取得不可なら空文字。 */
function curTid() { return (window.Cloud && typeof window.Cloud.tenantId === "function") ? window.Cloud.tenantId() : ""; }
/* このレコードを今のログイン状態で表示してよいか(店舗をまたいだ入庫ボードの混在を防ぐ)。
   ・未ログイン(個人利用): 店舗タグ(_tid)の無いローカルのみ表示
   ・運営(super): 全店舗を表示(仕様)
   ・店舗ログイン中: 自店舗(_tid一致)のみ表示 */
function recordInScope(h) {
  const loggedIn = !!(window.Cloud && typeof window.Cloud.isLoggedIn === "function" && window.Cloud.isLoggedIn());
  if (!loggedIn) return !h._tid;
  if (window.Cloud && typeof window.Cloud.isSuper === "function" && window.Cloud.isSuper()) return true;
  return !!h._tid && h._tid === curTid();
}
/* 現在入庫中(出庫していない)の履歴レコードを新しい順で返す。ログイン中の店舗のものだけに限定。 */
function activeIntakes() {
  return getHistory()
    .filter(h => h && h.intakeKind && INTAKE_KINDS[h.intakeKind] && !h.intakeOut && recordInScope(h))
    .sort((a, b) => (b.intakeAt || 0) - (a.intakeAt || 0));
}
/* 履歴レコードに入庫区分を設定(=ボードへ)。staff=担当者名(任意) */
function setIntake(rid, kind, staff) {
  if (!INTAKE_KINDS[kind]) return;
  const hist = getHistory();
  const t = hist.find(h => h.rid === rid) || (current && findHistEntry(hist, current));
  if (!t) return;
  t.intakeKind = kind; t.intakeAt = Date.now(); t.intakeOut = null; t.updatedAt = Date.now();
  t.inspDone = false; t.inspAt = null;   // 新規入庫時は完検済の印をリセット
  if (staff !== undefined) t.staff = staff || null;
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) window.Cloud.pushRecord(t);   // 社内共有へ
  markIntakeSeen(rid);
  try { consumePlansForVehicle(t); } catch (e) {}   // 予定日到来済みの合致予定を自動消化
  renderIntakeBoard(); renderHistory();
}
/* 入庫区分だけ変更(入庫日時はそのまま)。staff=担当者名(任意) */
function setIntakeKindOnly(rid, kind, staff) {
  if (!INTAKE_KINDS[kind]) return;
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  // 出庫済みから区分変更で入庫に戻す=新しい入庫セッション。入庫日時を今に更新(古い端末の巻き戻しと区別するため)
  t.intakeKind = kind; if (t.intakeOut) { t.intakeOut = null; t.intakeAt = Date.now(); }
  if (staff !== undefined) t.staff = staff || null;
  t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) window.Cloud.pushRecord(t);
  markIntakeSeen(rid);
  renderHistory();   // 履歴のチップ表示も更新(内部でボードも再描画)
}
/* 出庫(ボードから外す。履歴・カルテは残る) */
function clearIntake(rid) {
  const hist = getHistory();
  const t = hist.find(h => h.rid === rid);
  if (!t) return;
  t.intakeOut = Date.now(); t.updatedAt = Date.now();
  t.inspDone = false; t.inspAt = null;   // 完検済の印も次回入庫に持ち越さない
  // 出庫したらこの入庫のコメント記録・確認レ点はクリア(次回入庫に持ち越さない)。
  // コメントは削除フラグ(del)で消す=union同期で他端末でも復活しない。
  t.comments = rawComments(t).map(c => Object.assign({}, c, { del: true }));
  t.officeMemo = null; t.confirms = [];
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) window.Cloud.pushRecord(t);
  renderIntakeBoard(); renderHistory();
}
/* 車検の「完検済(完成検査終了)」印を付ける/外す。出庫はしない(入庫中のまま状態表示だけ)。社内共有。 */
function toggleInspDone(rid) {
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  t.inspDone = !t.inspDone; t.inspAt = t.inspDone ? Date.now() : null; t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) window.Cloud.pushRecord(t);
  try { renderHomeIntake(); } catch (e) {}
  try { renderIntakeBoard(); } catch (e) {}
}
/* スキャン確定時の入庫区分ポップアップ。既に入庫中なら出さない */
function openIntakePopup(d) {
  // 入庫区分は法人版(Works)だけの機能。個人版(Pocket)ではスキャンしても聞かない。
  if (typeof getAppMode === "function" && getAppMode() === "personal") return;
  const rid = d && d.rid;
  if (!rid) return;
  const cur = getHistory().find(h => h.rid === rid);
  if (cur && cur.intakeKind && !cur.intakeOut) return;   // 既に入庫中: 二重登録しない
  openIntakeModalFor(rid, [dispText(d.plate), dispText(d.name)].filter(Boolean).join(" ／ ") || dispText(d.type) || "この車両", "new");
}
/* 車両カード(VEHICLE IDENTIFICATION)の「区分選択」ボタン: 表示中の車両に入庫区分を設定/変更する。
   検索で開いた車両(スキャン以外)でも、ここからボードに追加・区分変更できる。 */
function updateVidIntakeBtn(d) {
  const btn = $("btnVidIntake"); if (!btn) return;
  // 区分の設定・変更は会社メンバー全員OK(スキャン直後の区分ポップアップと同じ)。
  //  出庫・担当者の変更は従来どおり管理者のみ(このポップアップの担当者欄は管理者にだけ出る)。
  const business = (typeof getAppMode !== "function" || getAppMode() !== "personal");
  const member = !!(window.Cloud && typeof window.Cloud.isLoggedIn === "function" && window.Cloud.isLoggedIn());
  const on = business && ((typeof isManager === "function" && isManager()) || member || (typeof officeMode === "function" && officeMode()));
  toggle("btnVidIntake", !!on);
  if (!on) return;
  const e = d ? findHistEntry(getHistory(), d) : null;
  const active = e && e.intakeKind && INTAKE_KINDS[e.intakeKind] && !e.intakeOut;
  btn.classList.add("vhKind");
  Object.keys(INTAKE_KINDS).forEach(k => btn.classList.remove(INTAKE_KINDS[k].cls));
  if (active) btn.classList.add(INTAKE_KINDS[e.intakeKind].cls);
  btn.textContent = active ? (INTAKE_KINDS[e.intakeKind].label + " ▾") : "🚦 区分選択";
}
function openIntakeForCurrent() {
  if (!current) return;
  let e = findHistEntry(getHistory(), current);
  if (!e) { addHistory(current); e = findHistEntry(getHistory(), current); }
  if (!e || !e.rid) { uiAlert("車両を識別できないため区分を設定できません(車台番号や登録番号が必要です)。"); return; }
  const already = e.intakeKind && INTAKE_KINDS[e.intakeKind] && !e.intakeOut;
  const label = [dispText(current.plate), dispText(current.name)].filter(Boolean).join(" ／ ") || dispText(current.type) || "この車両";
  openIntakeModalFor(e.rid, label, already ? "change" : "new");
}
$("btnVidIntake") && $("btnVidIntake").addEventListener("click", openIntakeForCurrent);
/* 区分の変更(既に入庫中の車両)。ボードの区分タグから呼ぶ */
function changeIntakeKind(rid) {
  const h = getHistory().find(x => x.rid === rid); if (!h) return;
  openIntakeModalFor(rid, [dispText(h.plate), dispText(h.name)].filter(Boolean).join(" ／ ") || dispText(h.type) || "この車両", "change");
}
function openIntakeModalFor(rid, label, mode) {
  const modal = $("intakeModal"); if (!modal) return;
  $("ikVeh").textContent = label;
  // 前回からの申し送りは、受付(入庫区分を選ぶ時)にも出す。車検で入った車に
  // 「次回車検時に交換」が残っていることに、この時点で気づけるようにする。
  const inx = $("ikNext");
  if (inx) {
    const ho = handoversForRid(rid);
    if (ho.length) {
      inx.textContent = "🔔 前回からの申し送り\n" + ho.map(k => "・" + han(String(k.next)).replace(/\n+/g, " ")).join("\n");
      toggle("ikNext", true);
    } else { inx.textContent = ""; toggle("ikNext", false); }
  }
  const ttl = modal.querySelector(".ikTitle"); if (ttl) ttl.textContent = mode === "change" ? "入庫区分を変更しますか？" : "この車の入庫目的は？";
  modal.dataset.rid = rid; modal.dataset.mode = mode || "new";
  setupIntakeStaff(rid);
  toggle("intakeModal", true);
}
/* 入庫モーダルの「担当者」: 枠付きセレクトではなくポップアップ式。
   ボタンに現在の担当者を表示し、タップで名簿ポップアップ(openStaffPicker)を開く。
   担当者は既存の record.staff フィールドを使用(ホーム入庫状況・詳細・クラウド同期と共通)。 */
function setupIntakeStaff(rid) {
  const btn = $("ikStaffBtn"), modal = $("intakeModal");
  if (!btn || !modal) return;
  const office = (typeof officeMode === "function" && officeMode()) || (typeof isManager === "function" && isManager());
  const business = (typeof getAppMode !== "function" || getAppMode() !== "personal");
  if (!office || !business) { toggle("ikStaffBtn", false); modal.dataset.staff = ""; return; }
  const myName = (window.Cloud && window.Cloud.myName && window.Cloud.myName()) || "";
  const rec = getHistory().find(h => h.rid === rid) || null;
  const preset = (rec && rec.staff) ? String(rec.staff) : myName;   // 既存の担当者があればそれ、無ければ自分
  modal.dataset.staff = preset || "";
  updateIntakeStaffLabel(preset, myName);
  toggle("ikStaffBtn", true);
}
function updateIntakeStaffLabel(name, myName) {
  const el = $("ikStaffName"); if (!el) return;
  if (myName === undefined) myName = (window.Cloud && window.Cloud.myName && window.Cloud.myName()) || "";
  el.textContent = name ? (name + (name === myName ? "（自分）" : "")) : "なし";
}
/* 担当者ボタン → 名簿ポップアップ。選んだら modal.dataset.staff とラベルを更新(この時点では保存しない)。 */
$("ikStaffBtn") && $("ikStaffBtn").addEventListener("click", () => {
  const modal = $("intakeModal"); if (!modal) return;
  const cur = modal.dataset.staff || "";
  if (typeof openStaffPicker === "function") {
    openStaffPicker(cur, name => { modal.dataset.staff = name || ""; updateIntakeStaffLabel(name || ""); });
  }
});
(function bindIntakeModal() {
  const modal = document.getElementById("intakeModal"); if (!modal) return;
  modal.querySelectorAll(".ikBtn").forEach(b => b.addEventListener("click", () => {
    const sb = $("ikStaffBtn");
    const staff = (sb && !sb.classList.contains("hidden")) ? (modal.dataset.staff || "") : undefined;   // 担当者ボタンが出ている時だけ反映
    const staffJa = staff ? ("／担当: " + staff) : "";
    if (modal.dataset.mode === "change") {
      setIntakeKindOnly(modal.dataset.rid, b.dataset.kind, staff);
      showToast("入庫区分を変更しました（" + (INTAKE_KINDS[b.dataset.kind] || {}).label + staffJa + "）");
    } else {
      setIntake(modal.dataset.rid, b.dataset.kind, staff);
      showToast("入庫ボードに追加しました（" + (INTAKE_KINDS[b.dataset.kind] || {}).label + staffJa + "）");
    }
    try { if (typeof updateVidIntakeBtn === "function") updateVidIntakeBtn(current); } catch (e) {}   // カードのボタン表示を即更新
    toggle("intakeModal", false);
  }));
  const later = document.getElementById("ikLater");
  if (later) later.addEventListener("click", () => toggle("intakeModal", false));
  modal.addEventListener("click", e => { if (e.target === modal) toggle("intakeModal", false); });
})();
/* ボード描画: ホームで現在庫を区分色カードで表示 */
const _intakePageLoadAt = Date.now();   // このページ読み込み時刻(起動直後グレース判定用)
let _ibSelected = null;   // PC2ペインで右側に表示中の車両rid
/* 通知済みの入庫ridを永続保存(再読み込み後も一度通知したものは二度通知しない) */
function loadIntakeSeen() { try { return new Set(JSON.parse(localStorage.getItem("ss_intakeSeen") || "[]")); } catch (e) { return new Set(); } }
function saveIntakeSeen(set) { try { localStorage.setItem("ss_intakeSeen", JSON.stringify([...set].slice(-500))); } catch (e) {} }
function markIntakeSeen(rid) { if (!rid) return; const s = loadIntakeSeen(); s.add(rid); saveIntakeSeen(s); }   // 自端末の登録等は既知として記録(自己通知を防ぐ)
function notifyNewIntakes(list) {
  const seen = loadIntakeSeen();
  const fresh = list.filter(h => h.rid && !seen.has(h.rid));   // 未通知のものだけ
  fresh.forEach(h => seen.add(h.rid));
  saveIntakeSeen(seen);   // 今ボードにある車両は「既知」として必ず記録(通知の有無に関わらず)
  // 起動直後(8秒)はログイン→クラウド同期の遅延で既存車両が"新規"扱いになるため、通知せず記録だけ。
  if ((Date.now() - _intakePageLoadAt) < 8000) return;
  if (!intakeNotifyOn()) return;   // 設定「新規入庫の通知」がOFF
  if (!officeMode()) return;   // 通知は事務用モードの端末のみ(通常ログインには出さない)
  if (!fresh.length) return;
  const h = fresh[0];
  const info = INTAKE_KINDS[h.intakeKind] || { label: h.intakeKind };
  const name = [dispText(h.plate), dispText(h.name)].filter(Boolean).join(" ／ ") || dispText(h.type) || "車両";
  const more = fresh.length > 1 ? "（ほか" + (fresh.length - 1) + "台）" : "";
  notifyAttention("🚗 新しい入庫", "【" + info.label + "】" + name + more + " が入庫しました。", () => { try { goHome(); } catch (e) {} });
}
/* 事務モード(入庫管理専用): この端末をボードだけの全画面にする */
function officeMode() { return localStorage.getItem("ss_office") === "1"; }
/* 費用回収・コメントの編集ができるか(事務モード or 管理者) */
function canEditIntake() { return officeMode() || (typeof isManager === "function" && isManager()); }
/* 費用の状況: 未回収 / 回収済 / 自社立替(法定費用などを店が立て替え) */
const FEE_STATES = {
  unpaid: { label: "未回収", cls: "feeUnpaid" },
  paid: { label: "回収済", cls: "feePaid" },
  advance: { label: "自社立替", cls: "feeAdvance" },
};
const FEE_ORDER = ["unpaid", "paid", "advance"];
/* 旧データ(feePaid真偽)からも状況を判定 */
function feeStateOf(h) {
  if (h && FEE_STATES[h.feeStatus]) return h.feeStatus;
  return (h && h.feePaid === true) ? "paid" : "unpaid";
}
/* 費用の状況を次へ切替(未回収→回収済→自社立替→…) */
function cycleFee(rid) {
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  const next = FEE_ORDER[(FEE_ORDER.indexOf(feeStateOf(t)) + 1) % FEE_ORDER.length];
  t.feeStatus = next; t.feePaid = (next === "paid"); t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) window.Cloud.pushRecord(t);
  renderIntakeBoard();
}
/* 担当者名の編集(手入力) */
function editIntakeStaff(rid) {
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  const v = prompt("担当者名を入力してください", t.staff || "");
  if (v === null) return;
  t.staff = v.trim() || null; t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) window.Cloud.pushRecord(t);
  renderIntakeBoard();
}
/* 車両ごとのコメント履歴(複数人で追記・スレッド表示)。旧データ(単一officeMemo)も1件として扱う */
function rawComments(t) {
  if (t && Array.isArray(t.comments)) return t.comments;
  if (t && t.officeMemo) return [{ id: "legacy", name: "", text: t.officeMemo, at: t.updatedAt || Date.now() }];
  return [];
}
/* 表示用: 削除済み(del)を除いたコメント */
function getComments(t) { return rawComments(t).filter(c => c && !c.del); }
/* コメント既読管理(端末ローカル)。rid毎に「最後に開いて見た時刻」を保持。
   他の担当者が自分の最終閲覧より後に投稿していたら未読とみなす(自分の投稿は未読にしない)。 */
const CMT_SEEN_LS = "ss_cmtSeen";
function getCmtSeen() { try { return JSON.parse(localStorage.getItem(CMT_SEEN_LS) || "{}") || {}; } catch (e) { return {}; } }
function markCmtSeen(rid) {
  if (!rid) return;
  try { const m = getCmtSeen(); m[rid] = Date.now(); localStorage.setItem(CMT_SEEN_LS, JSON.stringify(m)); } catch (e) {}
}
/* この車両に未読(他の担当者の新しいコメント)があるか */
function cmtHasUnread(t) {
  if (!t || !t.rid) return false;
  const me = myConfirmId();
  const seen = getCmtSeen()[t.rid] || 0;
  return getComments(t).some(c => (c.at || 0) > seen && c.id !== me.id);
}
function cmtKey(c) { return (c.id || "") + "|" + (c.at || "") + "|" + (c.text || ""); }
/* コメントの複数端末統合(投稿を失わないようunion。削除(del)は優先して残す=消したものが復活しない) */
function mergeComments(a, b) {
  const map = {}; const order = [];
  (a || []).concat(b || []).forEach(c => {
    if (!c || !c.text) return;
    const k = cmtKey(c);
    if (!map[k]) { map[k] = Object.assign({}, c); order.push(k); }
    else if (c.del) map[k].del = true;   // どちらかで削除されていれば削除状態を採用
  });
  return order.map(k => map[k]).sort((x, y) => (x.at || 0) - (y.at || 0));
}
/* コメント削除(打ち間違い等)。物理削除ではなく削除フラグ(del)で他端末の復活を防ぐ */
function deleteComment(rid, target) {
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  const me = myConfirmId();
  const arr = rawComments(t).map(c => Object.assign({}, c));
  const k = cmtKey(target);
  const hit = arr.find(c => cmtKey(c) === k); if (!hit) return;
  if (hit.id !== me.id) return;   // 自分のコメントのみ削除可
  hit.del = true;
  t.comments = arr;
  const live = arr.filter(c => !c.del);
  t.officeMemo = live.length ? live[live.length - 1].text : null;   // プレビューを更新
  t.updatedAt = Date.now();
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) {
    if (typeof window.Cloud.updateRecordFields === "function") window.Cloud.updateRecordFields(t, { comments: t.comments, officeMemo: t.officeMemo });
    else window.Cloud.pushRecord(t);
  }
  if (typeof window.__cmtRefresh === "function") window.__cmtRefresh();
  renderIntakeBoard();
}
function fmtCommentTime(ts) {
  if (!ts) return "";
  const d = new Date(ts), n = new Date(), p = x => String(x).padStart(2, "0");
  const hm = p(d.getHours()) + ":" + p(d.getMinutes());
  return (d.toDateString() === n.toDateString()) ? hm : ((d.getMonth() + 1) + "/" + d.getDate() + " " + hm);
}
/* この端末の識別子(同一アカウントでも端末ごとに区別。コメント通知で自分の投稿端末だけ除外するため) */
function myDevId() {
  try { let d = localStorage.getItem("ss_devId"); if (!d) { d = "d" + Math.random().toString(36).slice(2, 8); localStorage.setItem("ss_devId", d); } return d; } catch (e) { return ""; }
}
/* 日付ごとコメント用の疑似レコードを用意(無ければローカルに作る。クラウド送信は初コメント時のsendで行う)。 */
function ensureCalRecord(rid) {
  const hist = getHistory();
  let t = hist.find(h => h.rid === rid);
  if (!t) { t = { rid, calDay: true, at: new Date().toISOString(), updatedAt: Date.now(), comments: [] }; hist.push(t); localStorage.setItem(LS.hist, JSON.stringify(hist)); }
  return t;
}
/* コメントスレッドを開く(履歴＋追記・リアルタイム更新)。opts.title=見出し上書き, opts.ensureStub=疑似レコード生成(カレンダー日別) */
function openIntakeComments(rid, opts) {
  opts = opts || {};
  if (opts.ensureStub) { try { ensureCalRecord(rid); } catch (e) {} }
  const getRec = () => getHistory().find(h => h.rid === rid);
  let t = getRec(); if (!t) return;
  const me = myConfirmId();
  document.querySelectorAll(".cmtOv").forEach(x => x.remove());
  const ov = document.createElement("div"); ov.className = "cmtOv";
  const title = opts.title || dispText(t.plate) || dispText(t.name) || "この車両";
  ov.innerHTML =
    '<div class="cmtBox">' +
      '<div class="cmtHd"><b>💬 コメント</b><span class="cmtCar">' + esc(title) + '</span></div>' +
      '<div class="cmtList" id="cmtList"></div>' +
      '<div class="cmtInputRow">' +
        '<textarea id="cmtInput" class="cmtInput" rows="2" placeholder="連絡事項・費用の内訳・申し送りなど…"></textarea>' +
        '<button type="button" class="cmtSend" id="cmtSend">送信</button>' +
      '</div>' +
      '<div class="cmtHint">投稿すると他の担当者の端末に通知が届きます（Ctrl+Enterでも送信）。<br>※ここは今回の入庫中だけの連絡で、出庫すると消えます。次回に残すことは整備カルテの「🔔 次回への申し送り」へ。</div>' +
      '<button type="button" class="cmtClose" id="cmtClose">閉じる</button>' +
    '</div>';
  document.body.appendChild(ov);
  const listEl = ov.querySelector("#cmtList");
  const draw = () => {
    t = getRec() || t;   // 常に最新(他端末の投稿を反映)
    const cs = getComments(t).slice().sort((a, b) => (a.at || 0) - (b.at || 0));
    if (!cs.length) { listEl.innerHTML = '<div class="cmtEmpty">まだコメントはありません。最初のコメントを追加できます。</div>'; return; }
    listEl.innerHTML = cs.map((c, i) => {
      const mine = c.id === me.id;
      const col = colorForUser(c.id || "legacy");
      // 削除できるのは自分が残したコメントのみ(他人のコメントは消せない)
      const delBtn = mine ? '<button type="button" class="cmtDel" title="自分のコメントを削除" data-i="' + i + '">×</button>' : '';
      return '<div class="cmtItem' + (mine ? " mine" : "") + '" data-i="' + i + '">' +
        '<div class="cmtMeta"><span class="cmtDot" style="background:' + col + '"></span>' +
        '<span class="cmtNm">' + esc(c.name || "担当") + '</span>' +
        '<span class="cmtTime">' + esc(fmtCommentTime(c.at)) + '</span>' + delBtn + '</div>' +
        '<div class="cmtText">' + esc(c.text).replace(/\n/g, "<br>") + '</div></div>';
    }).join("");
    listEl.querySelectorAll(".cmtDel").forEach(btn => btn.addEventListener("click", async () => {
      const c = cs[Number(btn.dataset.i)]; if (!c) return;
      if (c.id !== me.id) { uiAlert("他の担当者のコメントは削除できません。"); return; }
      if (!(await uiConfirm("このコメントを削除しますか？", { okText: "削除", danger: true }))) return;
      deleteComment(rid, c);
    }));
    listEl.scrollTop = listEl.scrollHeight;
  };
  draw();
  const input = ov.querySelector("#cmtInput");
  const send = () => {
    const v = input.value.trim(); if (!v) return;
    const hist = getHistory(); t = hist.find(h => h.rid === rid); if (!t) return;   // 最新を取得してから追記(他端末の投稿を失わない)
    let arr = rawComments(t).map(c => Object.assign({}, c));
    arr.push({ id: me.id, name: me.name, text: v, at: Date.now(), dev: myDevId() });
    t.comments = arr;
    t.officeMemo = v;   // 一覧のプレビュー用に最新コメントを保持
    t.updatedAt = Date.now();
    localStorage.setItem(LS.hist, JSON.stringify(hist));
    if (window.Cloud) {
      if (typeof window.Cloud.updateRecordFields === "function") window.Cloud.updateRecordFields(t, { comments: t.comments, officeMemo: t.officeMemo });
      else window.Cloud.pushRecord(t);
    }
    input.value = ""; draw(); renderIntakeBoard();
    try { renderIntakeCalendar(); } catch (e) {}   // カレンダーの💬バッジ・日別明細の件数を即更新
    try { maybeRecordCollection(rid, v); } catch (e) {}   // 集金日らしき内容ならAIで判別してカレンダーに集金予定を登録
  };
  ov.querySelector("#cmtSend").addEventListener("click", send);
  input.addEventListener("keydown", e => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); send(); } });
  const close = () => { window.__cmtRefresh = null; ov.remove(); };
  ov.querySelector("#cmtClose").addEventListener("click", close);
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
  // クラウド購読(onSnapshot)で他端末の投稿が入ったら、開いているスレッドを自動更新
  window.__cmtRefresh = () => { if (!document.body.contains(ov)) { window.__cmtRefresh = null; return; } draw(); };
  // 開いた時点で既読にする(未読マークを消す)。ホームの入庫状況の未読表示も更新。
  try { markCmtSeen(rid); renderHomeIntake(); } catch (e) {}
  // 車両タップで開いた時はキーボードを自動で立ち上げない(opts.noFocus)。送信時は手動でタップ。
  if (!opts.noFocus) setTimeout(() => { try { input.focus(); } catch (e) {} }, 50);
}
/* 手動で入庫を追加(電話予約など未スキャンの車)。ナンバー＋区分だけ */
function addManualIntake() {
  const plate = prompt("入庫する車のナンバー／使用者名を入力してください");
  if (plate === null || !plate.trim()) return;
  const kinds = Object.keys(INTAKE_KINDS);
  const kLabel = kinds.map((k, i) => (i + 1) + ":" + INTAKE_KINDS[k].label).join("  ");
  const sel = prompt("区分を番号で選んでください\n" + kLabel, "1");
  if (sel === null) return;
  const kind = kinds[(parseInt(sel, 10) || 1) - 1] || kinds[0];
  const rid = newRid();
  const t = { id: Date.now(), rid, type: null, vin: null, plate: plate.trim(), name: null,
    intakeKind: kind, intakeAt: Date.now(), intakeOut: null, feePaid: false, officeMemo: null,
    at: new Date().toISOString(), updatedAt: Date.now() };
  const hist = getHistory(); hist.unshift(t);
  localStorage.setItem(LS.hist, JSON.stringify(hist));
  if (window.Cloud) window.Cloud.pushRecord(t);
  markIntakeSeen(rid);
  renderIntakeBoard(); renderHistory();
  showToast("入庫を追加しました（" + INTAKE_KINDS[kind].label + "）");
}
/* 区分フィルターのチップを描画(すべて＋在庫のある区分)。件数付き・選択状態を記憶 */
/* ===== 入庫管理ボード(カンバン) =====
   列は「区分別」または「進捗別」に切替。カードはPCでは列間ドラッグで移動でき、
   タッチ端末では各カードの「▸次へ」ボタンと詳細ドロワーの選択で同じ操作ができる。 */
/* 上部ツールバー(列の切替・件数サマリー) */
function renderIntakeToolbar(all, shown) {
  const box = $("ibFilter"); if (!box) return;
  box.innerHTML = "";
  const bar = document.createElement("div"); bar.className = "kbBar";

  // 区分でしぼり込む(すべて/車検/点検/修理/板金)
  const cur = getBoardKind();
  const seg = document.createElement("div"); seg.className = "kbSeg";
  const chips = [["all", "すべて"]].concat(Object.keys(INTAKE_KINDS).map(k => [k, INTAKE_KINDS[k].label]));
  chips.forEach(pair => {
    const n = (pair[0] === "all") ? all.length : all.filter(h => h.intakeKind === pair[0]).length;
    const b = document.createElement("button");
    b.type = "button"; b.className = "kbSegBtn" + (cur === pair[0] ? " on" : "") + (pair[0] === "all" ? "" : " " + INTAKE_KINDS[pair[0]].cls);
    b.textContent = pair[1] + (n ? " " + n : "");
    b.addEventListener("click", () => setBoardKind(pair[0]));
    seg.appendChild(b);
  });
  bar.appendChild(seg);

  // サマリー(合計・未回収・長期滞留)
  const unpaid = all.filter(h => h.intakeKind === "車検" && feeStateOf(h) === "unpaid").length;
  const longStay = all.filter(h => intakeDays(h) >= 7).length;
  const stats = document.createElement("div"); stats.className = "kbStats";
  const total = document.createElement("span"); total.className = "kbStat kbStatTotal";
  total.innerHTML = "<b>" + shown + (shown !== all.length ? "/" + all.length : "") + "</b>台";
  stats.appendChild(total);
  const stat = (label, n, cls) => {
    if (!n) return;
    const e = document.createElement("span"); e.className = "kbStat " + (cls || "");
    e.innerHTML = "<b>" + n + "</b>" + esc(label);
    stats.appendChild(e);
  };
  stat("件 未回収", unpaid, "warn");
  stat("台 7日以上", longStay, "alert");
  bar.appendChild(stats);

  box.appendChild(bar);
}
function renderIntakeBoard() {
  try { renderVehicleIntake(); } catch (e) {}   // 車両カードの進捗も一緒に最新化
  const sec = $("intakeBoard"), box = $("ibList"); if (!sec || !box) return;
  const all = activeIntakes();
  notifyNewIntakes(all);   // 他端末からの新規入庫を音＋ポップアップで通知
  const office = officeMode();
  const editable = canEditIntake();
  const oldAdd = $("ibAdd"); if (oldAdd) oldAdd.remove();   // 手動追加ボタンは廃止
  // 入庫ボードは事務用モードの端末のみ表示(通常ログインのホームには出さない)
  if (!office) { toggle("intakeBoard", false); box.innerHTML = ""; return; }

  // 絞り込み検索は廃止。以前の検索語が残って車両が隠れないよう消しておく。
  try { localStorage.removeItem("ss_ibQuery"); } catch (e) {}
  const kind = getBoardKind();
  const list = (kind === "all") ? all : all.filter(h => h.intakeKind === kind);
  renderIntakeToolbar(all, list.length);
  const cnt = $("ibCount"); if (cnt) cnt.textContent = all.length ? "（" + all.length + "台）" : "";
  const sm = $("ibSummary"); if (sm) sm.textContent = "";

  box.className = "ibList ibRows";
  box.innerHTML = "";

  if (!list.length) {
    box.innerHTML = all.length
      ? '<div class="ibEmpty">この区分の入庫はありません。</div>'
      : '<div class="ibEmpty">現在、入庫中の車両はありません。<br>整備士が車検証をスキャンすると、ここに自動で表示されます。</div>';
    toggle("intakeBoard", true); renderIntakeDetail([]); return;
  }

  list.forEach(h => box.appendChild(buildIntakeRow(h, editable)));

  renderIntakeDetail([]);
  try { bindIntakeCal(); } catch (e) {}
  toggle("intakeBoard", true);
}

/* 申し送りの時刻表示(今日 10:12 / 昨日 16:40 / 10/22) */
function cmtWhen(at) {
  if (!at) return "";
  const d = new Date(at), n = new Date();
  const same = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const hm = d.getHours() + ":" + pad2(d.getMinutes());
  if (same(d, n)) return "今日 " + hm;
  if (same(d, new Date(n.getTime() - 86400000))) return "昨日 " + hm;
  return (d.getMonth() + 1) + "/" + d.getDate();
}
/* 進捗バーの色(4段階) */
const STATUS_BAR = { "入庫": "#8C877D", "作業中": "#3D6184", "完了": "#4A7A6B", "引渡待": "#9A6B3C" };
/* 車両カードの「入庫チップ・進捗・申し送り」。入庫していない車両では進捗と申し送りは出さない。 */
function renderVehicleIntake() {
  const chips = $("vhChips"), prog = $("vhProg"), memo = $("vhMemo");
  if (!chips || !prog || !memo) return;
  chips.querySelectorAll(".vhChip").forEach(x => x.remove());   // 区分ボタン以外は作り直す
  prog.innerHTML = ""; toggle("vhProg", false);
  memo.innerHTML = ""; toggle("vhMemo", false);
  if (!current) return;
  const h = findHistEntry(getHistory(), current);
  if (!h) return;
  const active = !!(h.intakeKind && INTAKE_KINDS[h.intakeKind] && !h.intakeOut);
  if (!active) return;

  // 完検済 / 入庫N日目 / 入庫日
  if (h.intakeKind === "車検" && h.inspDone) {
    const c = document.createElement("span"); c.className = "vhChip done"; c.textContent = "完検済"; chips.appendChild(c);
  }
  const days = intakeDays(h);
  const dc = document.createElement("span"); dc.className = "vhChip";
  dc.textContent = days > 0 ? ("入庫 " + (days + 1) + "日目") : "本日入庫";
  chips.appendChild(dc);
  if (h.intakeAt) {
    const t = new Date(h.intakeAt);
    const at = document.createElement("span"); at.className = "vhChip at";
    at.textContent = (t.getMonth() + 1) + "/" + t.getDate() + " 入庫";
    chips.appendChild(at);
  }

  // 進捗(整備士が進める。レ点・担当・費用もここから)
  const st = statusOf(h), stInfo = INTAKE_STATUS[st], sidx = STATUS_ORDER.indexOf(st);
  const me = myConfirmId();
  const confirms = Array.isArray(h.confirms) ? h.confirms : [];
  const mine = confirms.some(c => c.id === me.id);
  const marks = confirms.map(c =>
    '<span class="vhMark" style="background:' + esc(c.color || "#767168") + '" title="' + esc(c.name || "") + ' 確認済み">' +
    esc(String(c.name || "？").slice(0, 1)) + '</span>').join("");
  const fee = FEE_STATES[feeStateOf(h)];
  prog.innerHTML =
    '<div class="vhProgHd"><h3>進捗</h3><span class="hiSt ' + stInfo.cls + '">' + esc(stInfo.label) + '</span>' +
      '<span class="marks">' + marks +
      '<button type="button" id="vhCheck" class="vhMyCheck' + (mine ? " on" : "") + '"' +
        (mine ? ' style="background:' + esc(me.color) + '"' : '') + ' title="自分の確認レ点">✓</button></span></div>' +
    '<div class="vhBars">' + STATUS_ORDER.map((k, i) =>
      '<i' + (i <= sidx ? ' style="background:' + STATUS_BAR[k] + '"' : '') + '></i>').join("") + '</div>' +
    '<div class="vhLabels">' + STATUS_ORDER.map((k, i) =>
      '<span class="' + (i === sidx ? "on" : "") + '">' + esc(k) + '</span>').join("") + '</div>' +
    '<div class="vhProgFoot">' +
      '<button type="button" id="vhStaffBtn" class="vhStaff"><span class="vhAv">' + esc(String(h.staff || "？").slice(0, 1)) + '</span>' +
        '<span>' + (h.staff ? "担当 " + esc(h.staff) : "担当を決める") + '</span></button>' +
      (h.intakeKind === "車検" ? '<button type="button" id="vhFeeBtn" class="kbBtn kbFeeBtn ' + fee.cls + '">' + esc(fee.label) + '</button>' : "") +
      '<button type="button" id="vhNextBtn" class="vhNext">進める</button>' +
    '</div>';
  toggle("vhProg", true);
  const ck = $("vhCheck"); if (ck) ck.addEventListener("click", () => toggleConfirm(h.rid));
  const sb = $("vhStaffBtn");
  if (sb) { if (canEditIntake()) sb.addEventListener("click", () => pickStaff(h.rid)); else sb.disabled = true; }
  const fb = $("vhFeeBtn"); if (fb) fb.addEventListener("click", () => cycleFee(h.rid));
  const nb = $("vhNextBtn");
  if (nb) nb.addEventListener("click", () => setIntakeStatus(h.rid, STATUS_ORDER[(sidx + 1) % STATUS_ORDER.length]));

  // 申し送り(直近3件。全文と追記は既存のスレッドを開く)
  const cs = getComments(h);
  const rows = cs.slice(-3).map(c =>
    '<div class="vhMemoRow"><span class="vhMemoAv" style="background:' + esc(c.color || colorForUser(c.id || c.name)) + '">' +
      esc(String(c.name || "？").slice(0, 1)) + '</span>' +
    '<span class="vhMemoBody"><span class="vhMemoWho"><b>' + esc(c.name || "担当") + '</b><span>' + esc(cmtWhen(c.at)) + '</span></span>' +
    '<span class="vhMemoTx">' + esc(c.text || "") + '</span></span></div>').join("");
  memo.innerHTML =
    '<h2 class="vhCardTtl">今回の申し送り' + (cs.length ? '<span class="n">' + cs.length + '</span>' : "") + '</h2>' +
    (rows || '<div class="vhMemoNone">この入庫の申し送りはまだありません。</div>') +
    '<button type="button" id="vhMemoAdd" class="vhMemoAdd">＋ 今回の申し送りを書く</button>';
  toggle("vhMemo", true);
  const ma = $("vhMemoAdd"); if (ma) ma.addEventListener("click", () => openIntakeComments(h.rid));
}

/* 事務用の1行。進捗は表示のみ(整備士が更新する)。出庫・確認レ点はここには出さない。 */
function buildIntakeRow(h, editable) {
  const kind = INTAKE_KINDS[h.intakeKind] || { label: h.intakeKind, cls: "" };
  const st = statusOf(h), stInfo = INTAKE_STATUS[st];
  const inspDone = h.intakeKind === "車検" && h.inspDone;
  const row = document.createElement("div");
  row.className = "ibRow " + kind.cls;
  row.dataset.rid = h.rid;

  // 区分。事務でも区分の付け替えは必要なのでタップで切替(車検→点検→修理→板金)
  const tag = document.createElement(editable ? "button" : "span");
  tag.className = "ibKind" + (inspDone ? " done" : "");
  tag.textContent = inspDone ? "完検済" : kind.label;
  if (editable) {
    tag.type = "button";
    tag.title = "区分を切り替える";
    tag.addEventListener("click", e => {
      e.stopPropagation();
      const keys = Object.keys(INTAKE_KINDS);
      const i = keys.indexOf(h.intakeKind);
      setIntakeKindOnly(h.rid, keys[(i + 1 + keys.length) % keys.length]);
    });
  }
  row.appendChild(tag);

  // 本体(タップで申し送りコメント)
  const no4 = plateLast4(dispText(h.plate));
  const owner = dispText(h.name);
  const days = intakeDays(h);
  const bits = [dispText(h.type), h.expiry ? ("満了 " + fmtYMD(h.expiry)) : ""].filter(Boolean);
  const main = document.createElement("button");
  main.type = "button"; main.className = "ibMain";
  main.title = "申し送りコメントを見る";
  main.innerHTML =
    '<span class="ibL1"><b class="ibNo">' + esc(no4 || "—") + '</b>' +
      (owner ? '<span class="ibOwner">' + esc(owner) + '</span>' : "") +
      (cmtHasUnread(h) ? '<span class="hiUnread" title="未読の申し送りコメントがあります"></span>' : "") + '</span>' +
    '<span class="ibL2">' +
      (bits.length ? '<span class="ibMeta">' + esc(bits.join(" ・ ")) + '</span>' : "") +
      '<span class="ibDays' + (days >= 14 ? " alert" : days >= 7 ? " warn" : "") + '">' + (days > 0 ? days + "日" : "本日") + '</span>' +
      '<span class="hiSt ' + stInfo.cls + '" title="進捗は整備士が更新します">' + esc(stInfo.label) + '</span>' +
    '</span>';
  main.addEventListener("click", () => { try { openIntakeComments(h.rid, { noFocus: true }); } catch (e) {} });
  row.appendChild(main);

  // 右端: 担当 / 費用(車検) / コメント
  const acts = document.createElement("div"); acts.className = "ibActs";
  const staff = document.createElement(editable ? "button" : "span");
  staff.className = "hiStaff" + (h.staff ? " on" : "") + (editable ? "" : " hiStaffRO");
  staff.textContent = h.staff ? h.staff : (editable ? "＋ 担当" : "—");
  if (editable) { staff.type = "button"; staff.addEventListener("click", e => { e.stopPropagation(); pickStaff(h.rid); }); }
  acts.appendChild(staff);

  if (editable && h.intakeKind === "車検") {
    const fs = FEE_STATES[feeStateOf(h)];
    const fee = document.createElement("button");
    fee.type = "button"; fee.className = "kbBtn kbFeeBtn " + fs.cls; fee.textContent = fs.label;
    fee.title = "費用の状況(タップで切替: 未回収→回収済→自社立替)";
    fee.addEventListener("click", e => { e.stopPropagation(); cycleFee(h.rid); });
    acts.appendChild(fee);
  }

  const cs = getComments(h);
  const memo = document.createElement("button");
  memo.type = "button"; memo.className = "kbBtn kbMemoBtn" + (cs.length ? " has" : "");
  memo.title = cs.length ? (cs.length + "件のコメント") : "コメントを追加";
  memo.innerHTML = '<span class="kbIc">💬</span>' + (cs.length ? '<span class="kbN">' + cs.length + "</span>" : "");
  memo.addEventListener("click", e => { e.stopPropagation(); openIntakeComments(h.rid); });
  acts.appendChild(memo);
  row.appendChild(acts);

  // 行の下端に4段階の進捗バー(色と長さだけで現在地が分かる・操作はできない)
  const prog = document.createElement("div");
  prog.className = "hiProg " + stInfo.cls;
  prog.title = "進捗: " + stInfo.label + "（" + stInfo.desc + "）";
  const sidx = STATUS_ORDER.indexOf(st);
  STATUS_ORDER.forEach((k, i) => {
    const seg = document.createElement("i");
    if (i <= sidx) seg.className = "on";
    prog.appendChild(seg);
  });
  row.appendChild(prog);
  return row;
}
/* カンバンのカード1枚 */
/* フローティングカードの配置(位置・大きさ)を保存/復元(PC。次回同じ配置で開く) */
function saveFloatPos(key, el) {
  try { const r = el.getBoundingClientRect(); localStorage.setItem(key, JSON.stringify({ l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) })); } catch (e) {}
}
function restoreFloatPos(key, el) {
  try {
    const s = JSON.parse(localStorage.getItem(key) || "null"); if (!s) return false;
    // 画面外に保存されていた場合に備えて可視範囲へ丸める
    const l = Math.min(Math.max(s.l, -el.offsetWidth + 160), window.innerWidth - 160);
    const t = Math.min(Math.max(s.t, 0), window.innerHeight - 60);
    el.style.position = "fixed"; el.style.left = l + "px"; el.style.top = t + "px";
    if (s.w) el.style.width = s.w + "px"; if (s.h) el.style.height = s.h + "px";
    el.style.margin = "0"; el.dataset.placed = "1"; return true;
  } catch (e) { return false; }
}
/* フローティングカードのクリックで最前面に出す(重なり順の管理。開いた順に隠れるのを解消) */
let _floatZ = 800;
function bringToFront(el) { if (!el) return; _floatZ += 1; el.style.zIndex = _floatZ; }
/* 指定カードにクリックで最前面化する挙動を1回だけ付与。topEl=重なり順を持つ最上位要素(既定はcard自身)。 */
function enableRaise(card, topEl) {
  if (!card || card._raiseOn) return; card._raiseOn = true;
  const t = topEl || card;
  // 最前面化はPCのフローティング表示のみ。スマホは通常のモーダル重なり(固定z-index)のままにする
  // (スマホで有効にすると、日付タップ時にカレンダー自身が前面化して明細カードが後ろに隠れる不具合になる)。
  card.addEventListener("pointerdown", () => { if (window.matchMedia("(min-width:1024px)").matches) bringToFront(t); });
}
/* 任意のカードを指定ハンドルでドラッグ移動可能にする(PC限定) */
function makeDraggable(card, handle) {
  if (!card || !handle) return;
  const isDesk = () => window.matchMedia("(min-width:1024px)").matches;
  handle.style.cursor = "move"; handle.style.userSelect = "none"; handle.style.touchAction = "none";
  let sx = 0, sy = 0, ox = 0, oy = 0, drag = false;
  handle.addEventListener("pointerdown", e => {
    if (!isDesk() || e.target.closest("button")) return;
    drag = true; const r = card.getBoundingClientRect();
    ox = r.left; oy = r.top; sx = e.clientX; sy = e.clientY;
    card.style.position = "fixed"; card.style.left = ox + "px"; card.style.top = oy + "px"; card.style.margin = "0";
    try { handle.setPointerCapture(e.pointerId); } catch (er) {}
  });
  handle.addEventListener("pointermove", e => {
    if (!drag) return;
    let nx = ox + (e.clientX - sx), ny = oy + (e.clientY - sy);
    nx = Math.min(Math.max(nx, -card.offsetWidth + 120), window.innerWidth - 120);
    ny = Math.min(Math.max(ny, 0), window.innerHeight - 60);
    card.style.left = nx + "px"; card.style.top = ny + "px";
  });
  const end = () => { drag = false; };
  handle.addEventListener("pointerup", end); handle.addEventListener("pointercancel", end);
}
/* フローティングカードに四隅リサイズハンドルを付与(PC)。左上・右上・左下・右下すべてで大小変更可。 */
function makeResizable(el, minW, minH, saveKey) {
  if (!el || el._rzDone) return;
  el._rzDone = true;
  const isDesk = () => window.matchMedia("(min-width:1024px)").matches;
  [["nw", 0, 0], ["ne", 1, 0], ["sw", 0, 1], ["se", 1, 1]].forEach(([name, rx, ry]) => {
    const hnd = document.createElement("div"); hnd.className = "rzH rz-" + name; el.appendChild(hnd);
    let sx = 0, sy = 0, sw = 0, sh = 0, sl = 0, st = 0, drag = false;
    hnd.addEventListener("pointerdown", e => {
      if (!isDesk()) return;
      e.stopPropagation(); e.preventDefault();
      const r = el.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; sw = r.width; sh = r.height; sl = r.left; st = r.top; drag = true;
      el.style.left = sl + "px"; el.style.top = st + "px"; el.style.margin = "0";
      try { hnd.setPointerCapture(e.pointerId); } catch (er) {}
    });
    hnd.addEventListener("pointermove", e => {
      if (!drag) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      let w, h, l = sl, t = st;
      if (rx === 1) w = Math.max(minW, sw + dx); else { w = Math.max(minW, sw - dx); l = sl + (sw - w); }
      if (ry === 1) h = Math.max(minH, sh + dy); else { h = Math.max(minH, sh - dy); t = st + (sh - h); }
      w = Math.min(w, window.innerWidth - 10); h = Math.min(h, window.innerHeight - 10);
      el.style.width = w + "px"; el.style.height = h + "px"; el.style.left = l + "px"; el.style.top = t + "px";
    });
    const end = () => { if (drag && saveKey) saveFloatPos(saveKey, el); drag = false; };
    hnd.addEventListener("pointerup", end); hnd.addEventListener("pointercancel", end);
  });
}
/* 入庫ボード(事務モード・PC)をヘッダーでドラッグ移動できるようにする(リサイズは四隅ハンドルで対応) */
/* カレンダーのポップアップ開閉を1回だけバインド */
let _icBound = false;
function bindIntakeCal() {
  if (_icBound) return;
  const modal = $("intakeCalModal"), open = $("icOpen"), close = $("icClose");
  if (!modal || !open) return;
  _icBound = true;
  // カレンダーは入庫ボードの子だと重なり順をボードと独立管理できないため、body直下へ移す。
  try { if (modal.parentElement !== document.body) document.body.appendChild(modal); } catch (e) {}
  const show = () => { try { renderIntakeCalendar(); } catch (e) {} toggle("intakeCalModal", true); };
  const hide = () => toggle("intakeCalModal", false);
  open.addEventListener("click", show);
  // 「現在の入庫状況」見出しの📅(管理者)。summary内なのでdetails開閉を止める。
  const openHome = $("hiCalBtn");
  if (openHome) openHome.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); show(); });
  // トップヘッダーの📅(一般メンバー)。
  const openHdr = $("hdrCalBtn");
  if (openHdr) openHdr.addEventListener("click", e => { e.preventDefault(); e.stopPropagation(); show(); });
  if (close) close.addEventListener("click", hide);
  // 中央モーダル化に伴い、PC/モバイルとも背景クリックとEscapeで閉じられるようにする。
  modal.addEventListener("click", e => { if (e.target === modal) hide(); });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !modal.classList.contains("hidden")) hide();
  });
}
/* ===== 月間カレンダー: その月の入庫(intakeAt)・出庫(intakeOut)を日別に集計して表示 ===== */
let _icMonth = null;   // 表示中の月(その月1日のDate)
function icMonthRef() {
  if (!_icMonth) { const n = new Date(); _icMonth = new Date(n.getFullYear(), n.getMonth(), 1); }
  return _icMonth;
}
/* ログイン中の店舗の、入庫区分が付いた全レコード(出庫済み含む)。カレンダー集計用。 */
function intakeAllInScope() {
  return getHistory().filter(h => h && h.intakeKind && INTAKE_KINDS[h.intakeKind] && recordInScope(h));
}
/* ===== 入庫予定(カレンダーに手動で入れる今後の予定) ===== */
function allPlansRaw() { try { return JSON.parse(localStorage.getItem("ss_intakePlans") || "[]"); } catch (e) { return []; } }
function savePlansRaw(arr) { try { localStorage.setItem("ss_intakePlans", JSON.stringify(arr.slice(-1000))); } catch (e) {} }
function getPlans() { return allPlansRaw().filter(p => p && !p.deleted); }
function plansForDay(y, m, d) { return getPlans().filter(p => p.y === y && p.m === m && p.d === d); }
function upsertPlan(p) {
  const arr = allPlansRaw(); const i = arr.findIndex(x => x.id === p.id);
  if (i >= 0) arr[i] = p; else arr.push(p);
  savePlansRaw(arr);
  try { if (window.Cloud && window.Cloud.savePlan) window.Cloud.savePlan(p); } catch (e) {}
}
function removePlan(id) {
  const arr = allPlansRaw(); const i = arr.findIndex(x => x.id === id);
  if (i >= 0) { arr[i].deleted = true; arr[i].updatedAt = Date.now(); savePlansRaw(arr); }
  try { if (window.Cloud && window.Cloud.deletePlan) window.Cloud.deletePlan(id); } catch (e) {}
}
/* 入庫・出庫した車両の記録を完全に削除(履歴・カルテも消える)。クラウドは墓標削除で同期。 */
function deleteVehicleRecord(rid) {
  if (!rid) return;
  const hist = getHistory();
  const t = hist.find(h => h.rid === rid);
  localStorage.setItem(LS.hist, JSON.stringify(hist.filter(h => h.rid !== rid)));
  try { if (t && window.Cloud && window.Cloud.deleteRecord) window.Cloud.deleteRecord(t); } catch (e) {}
  if (_ibSelected === rid) _ibSelected = null;
  try { renderIntakeBoard(); } catch (e) {}
  try { renderHistory(); } catch (e) {}
  try { renderIntakeCalendar(); } catch (e) {}
}
/* 実際に入庫した車両に合致する「予定日到来済み(今日以前)」の予定を自動で消す(=予定消化)。同期あり。 */
function consumePlansForVehicle(t) {
  if (!t) return;
  const norm = s => String(s == null ? "" : s).replace(/\s+/g, "").toLowerCase();
  const plate = norm(t.plate), name = norm(t.name), type = norm(t.type);
  const vAll = plate + name + type;
  const todayTs = new Date().setHours(0, 0, 0, 0);
  let changed = false;
  getPlans().forEach(p => {
    if (p.dir === "pay") return;   // 集金予定は入庫では消化しない(別管理)
    const planTs = new Date(p.y, p.m, p.d).setHours(0, 0, 0, 0);
    if (planTs > todayTs) return;   // まだ先の予定(予定日が未到来)は消さない
    const title = norm(p.title); if (!title) return;
    const match = (plate && title.includes(plate)) || (name && name.length >= 2 && title.includes(name)) ||
      (vAll && (vAll.includes(title) || title.includes(vAll)));
    if (match) { removePlan(p.id); changed = true; }
  });
  if (changed) { try { renderIntakeCalendar(); } catch (e) {} }
}
/* ===== 集金(未回収代金の回収)をコメントから自動でカレンダーに記録 =====
   入庫車両のコメントに「◯日集金」「集金は来週火曜」等が付いたらAIが判別し、
   その車両の『集金予定』をカレンダーに登録。「キャンセル」「集金済み」等なら予定を取り消す。
   予定は dir:"pay"、id は "pay-<rid>" で1車両1件(再設定で日付を上書き)。クラウド同期あり。 */
const COLLECT_KW = ["集金", "回収", "入金", "支払", "支払い", "振込", "振り込み", "取りに", "受け取", "受取", "現金", "代金", "料金", "お金", "精算", "清算", "キャンセル", "済"];
function collectPlanId(rid) { return "pay-" + rid; }
async function maybeRecordCollection(rid, text) {
  try {
    if (!rid) return;
    if (typeof isDemo === "function" && isDemo()) return;
    const s = String(text || "");
    if (!s.trim()) return;
    if (!COLLECT_KW.some(k => s.includes(k))) return;   // 集金に無関係なコメントはAIを呼ばない(節約)
    const rec = getHistory().find(h => h.rid === rid);
    const vTitle = rec ? ([dispText(rec.plate), dispText(rec.name)].filter(Boolean).join(" ／ ") || dispText(rec.type) || "車両") : "車両";
    const now = new Date();
    const todayStr = now.getFullYear() + "-" + String(now.getMonth() + 1).padStart(2, "0") + "-" + String(now.getDate()).padStart(2, "0");
    const dow = ["日", "月", "火", "水", "木", "金", "土"][now.getDay()];
    const prompt = [
      "あなたは自動車整備工場の受付です。整備した車の代金を後日『集金(回収)』に行く/来てもらう予定を、担当者のコメントから読み取ります。",
      "今日は " + todayStr + "(" + dow + "曜)です。相対表現(今日/明日/明後日/来週◯曜/月末 等)は今日基準で西暦の日付に直してください。",
      "対象車両: " + vTitle,
      "コメント本文: 「" + s.replace(/\n/g, " ") + "」",
      "判定して次のJSONだけ返す(前後の文章・コードフェンス不要): {\"action\":\"set|cancel|none\",\"date\":\"YYYY-MM-DD\",\"amount\":null,\"note\":\"\",\"time\":\"\"}",
      "・action=set: 集金・入金・回収・支払い・引き取り等の予定日が読み取れる場合。dateにその日付。金額があればamountに数値(円)。noteに補足(場所・相手など短く)。",
      "・action=cancel: 『集金キャンセル』『集金なくなった』『回収済み』『入金済み』『精算済み』等、予定を取り消す/完了した内容の場合。dateは空でよい。",
      "・action=none: 集金の予定日でも取消でもない(単なる連絡・費用メモ等)場合。",
      "・time: 集金の時間帯。具体的な時刻が書かれていれば24時間制の\"HH:MM\"(例『15時』→\"15:00\"、『14時半』→\"14:30\"、『夕方5時』→\"17:00\")。時刻は無いが『午後/PM/昼から』等なら\"pm\"、『午前/朝/AM』等なら\"am\"。時間の記載が全く無ければ\"\"(空)。",
      "日付が特定できない(『近いうちに』等の曖昧)場合や集金と無関係ならnone。憶測で日付を作らない。数字は半角。",
    ].join("\n");
    const r = await geminiAsk(prompt, { mode: "flash", maxTokens: 512, noCache: true });
    const obj = extractJson(r.text) || {};
    const act = obj.action;
    if (act === "cancel") {
      const arr = allPlansRaw(); const cur = arr.find(x => x.id === collectPlanId(rid) && !x.deleted);
      if (cur) { removePlan(collectPlanId(rid)); try { renderIntakeCalendar(); } catch (e) {} }
      return;
    }
    if (act === "set" && obj.date && /^\d{4}-\d{2}-\d{2}$/.test(String(obj.date))) {
      const dt = new Date(obj.date + "T00:00:00");
      if (isNaN(dt)) return;
      const amt = (obj.amount != null && obj.amount !== "") ? String(obj.amount).replace(/[^\d]/g, "") : "";
      const note = [amt ? "¥" + Number(amt).toLocaleString() : "", String(obj.note || "").trim()].filter(Boolean).join(" ");
      // 通知時刻の決定: 集金が午後(12時以降)なら13時 / 午前(12時より前)なら9時 / 記載なし→9時。
      //  ※集金時刻ちょうどでは遅いので、その前に知らせる(午前は9時・午後は13時に固定)。
      let notifyHour = 9;
      const tstr = String(obj.time || "").trim().toLowerCase();
      const hm = tstr.match(/^(\d{1,2}):(\d{2})$/);
      if (hm) { const hh = parseInt(hm[1], 10); if (!isNaN(hh)) notifyHour = (hh >= 12) ? 13 : 9; }
      else if (tstr === "pm") notifyHour = 13;
      else if (tstr === "am") notifyHour = 9;
      upsertPlan({
        id: collectPlanId(rid), rid, dir: "pay", kind: "集金",
        y: dt.getFullYear(), m: dt.getMonth(), d: dt.getDate(),
        title: vTitle, note, notifyHour, notifiedYmd: null, updatedAt: Date.now(), deleted: false,
      });
      try { renderIntakeCalendar(); } catch (e) {}
    }
  } catch (e) {}   // 失敗しても通常のコメント投稿は妨げない
}
/* カレンダーの表示方法: "month"=月のマス目 / "agenda"=今日から順の一覧 */
let _icView = "month";
(() => {
  document.querySelectorAll(".icViewBtn").forEach(b =>
    b.addEventListener("click", () => { _icView = b.dataset.cv || "month"; renderIntakeCalendar(); }));
})();
/* 一覧表示の1行に出す車両名(ナンバー下4桁＋使用者) */
function calVehLabel(h) {
  const no = plateLast4(dispText(h.plate));
  return [no, dispText(h.name)].filter(Boolean).join(" ") || dispText(h.type) || "車両";
}
/* 一覧表示(その月の1日から月末まで)。日ごとに入庫・出庫・予定・集金をまとめる。 */
function renderCalAgenda(y, m, maps) {
  const now = new Date();
  const isThisMonth = now.getFullYear() === y && now.getMonth() === m;
  const from = 1;
  const days = new Date(y, m + 1, 0).getDate();
  const wd = ["日", "月", "火", "水", "木", "金", "土"];
  let html = "", any = false;
  for (let d = from; d <= days; d++) {
    const rows = [];
    (maps.inByDay[d] || []).forEach(h => rows.push(["入庫", "icAgIn", calVehLabel(h), (INTAKE_KINDS[h.intakeKind] || {}).label || ""]));
    (maps.outByDay[d] || []).forEach(h => rows.push(["出庫", "icAgOut", calVehLabel(h), (INTAKE_KINDS[h.intakeKind] || {}).label || ""]));
    (maps.outPlanByDay[d] || []).forEach(p => rows.push(["出庫予定", "icAgOutPlan", p.title || "予定", p.note || ""]));
    (maps.planByDay[d] || []).forEach(p => rows.push(["予定", "icAgPlan", p.title || "予定", p.note || ""]));
    (maps.payPlanByDay[d] || []).forEach(p => rows.push(["集金", "icAgPay", p.title || "集金", p.note || ""]));
    if (!rows.length) continue;
    any = true;
    const dt = new Date(y, m, d);
    const isToday = isThisMonth && d === now.getDate();
    html += '<section class="icAgDay' + (isToday ? " today" : "") + '">' +
      '<div class="icAgHd"><b>' + (m + 1) + "/" + d + '</b><span class="icAgW">(' + wd[dt.getDay()] + ')</span>' +
      (isToday ? '<span class="icAgToday">今日</span>' : "") +
      '<span class="icAgN">' + rows.length + "件</span></div>" +
      '<div class="icAgBody">' + rows.map(r =>
        '<div class="icAgRow"><span class="icAgTag ' + r[1] + '">' + esc(r[0]) + '</span>' +
        '<span class="icAgMain"><b>' + esc(r[2]) + '</b>' + (r[3] ? '<span>' + esc(r[3]) + '</span>' : "") + '</span></div>').join("") +
      '</div></section>';
  }
  return any ? html : '<div class="icAgEmpty">この月の入出庫・予定はまだありません。</div>';
}
function renderIntakeCalendar() {
  const grid = $("icGrid"); if (!grid) return;
  const ref = icMonthRef();
  const y = ref.getFullYear(), m = ref.getMonth();
  const tEl = $("icTitle"); if (tEl) tEl.textContent = y + "年 " + (m + 1) + "月";
  const monthStart = new Date(y, m, 1).getTime();
  const monthEnd = new Date(y, m + 1, 1).getTime();
  const inByDay = {}, outByDay = {};
  const put = (map, ts, h) => { if (ts >= monthStart && ts < monthEnd) { const k = new Date(ts).getDate(); (map[k] = map[k] || []).push(h); } };
  intakeAllInScope().forEach(h => { if (h.intakeAt) put(inByDay, h.intakeAt, h); if (h.intakeOut) put(outByDay, h.intakeOut, h); });
  // 自社立替(feeStatus=advance)の車両は集金に含めない
  const advanceSet = new Set(getHistory().filter(h => feeStateOf(h) === "advance").map(h => h.rid));
  const planByDay = {}, outPlanByDay = {}, payPlanByDay = {};
  getPlans().forEach(p => {
    if (p.y !== y || p.m !== m) return;
    if (p.dir === "pay" && advanceSet.has(p.rid)) return;   // 自社立替は集金カレンダーに出さない
    const map = (p.dir === "pay") ? payPlanByDay : (p.dir === "out") ? outPlanByDay : planByDay;
    (map[p.d] = map[p.d] || []).push(p);
  });
  let inTot = 0, outTot = 0, planTot = 0, outPlanTot = 0, payTot = 0;
  Object.keys(inByDay).forEach(k => inTot += inByDay[k].length);
  Object.keys(outByDay).forEach(k => outTot += outByDay[k].length);
  Object.keys(planByDay).forEach(k => planTot += planByDay[k].length);
  Object.keys(outPlanByDay).forEach(k => outPlanTot += outPlanByDay[k].length);
  Object.keys(payPlanByDay).forEach(k => payTot += payPlanByDay[k].length);
  const totEl = $("icTotals"); if (totEl) { totEl.innerHTML = ""; totEl.classList.add("hidden"); }   // 上部の合計行(▼入庫/▲出庫/💰集金)は非表示
  document.querySelectorAll(".icViewBtn").forEach(b => b.classList.toggle("on", b.dataset.cv === _icView));
  if (_icView === "agenda") {
    grid.className = "icAgenda";
    grid.innerHTML = renderCalAgenda(y, m, { inByDay, outByDay, planByDay, outPlanByDay, payPlanByDay });
    const sm = $("icSummary"); if (sm) sm.classList.add("hidden");
    const lg = $("icLegend"); if (lg) lg.classList.add("hidden");
    return;
  }
  grid.className = "icGrid";
  const sm0 = $("icSummary"); if (sm0) sm0.classList.remove("hidden");
  const lg0 = $("icLegend"); if (lg0) lg0.classList.remove("hidden");
  const dots = arr => (arr || []).slice(0, 8).map(h => '<span class="icDot ' + ((INTAKE_KINDS[h.intakeKind] || {}).cls || '') + '"></span>').join('');
  const firstDow = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const now = new Date(); const thisMonth = now.getFullYear() === y && now.getMonth() === m; const todayD = now.getDate();
  let html = '<div class="icDowRow">' + ["日", "月", "火", "水", "木", "金", "土"]
    .map((w, i) => '<div class="icDowC' + (i === 0 ? ' icSun' : i === 6 ? ' icSat' : '') + '">' + w + '</div>').join('') + '</div><div class="icCells">';
  for (let i = 0; i < firstDow; i++) html += '<div class="icCell icEmpty"></div>';
  for (let d = 1; d <= daysInMonth; d++) {
    const dayIsPast = new Date(y, m, d).setHours(0, 0, 0, 0) < new Date().setHours(0, 0, 0, 0);
    const ins = inByDay[d] || [], outs = outByDay[d] || [], plans = dayIsPast ? [] : (planByDay[d] || []), outPlans = dayIsPast ? [] : (outPlanByDay[d] || []), payPlans = dayIsPast ? [] : (payPlanByDay[d] || []);
    const has = ins.length || outs.length || plans.length || outPlans.length || payPlans.length;
    const badges = (ins.length ? '<span class="icBadge icInB">▼' + ins.length + '</span>' : '') +
                   (outs.length ? '<span class="icBadge icOutB">▲' + outs.length + '</span>' : '') +
                   (outPlans.length ? '<span class="icBadge icOutPlanB">🚚' + outPlans.length + '</span>' : '') +
                   (plans.length ? '<span class="icBadge icPlanB">📌' + plans.length + '</span>' : '') +
                   (payPlans.length ? '<span class="icBadge icPayB">💰' + payPlans.length + '</span>' : '');
    html += '<div class="icCell' + (thisMonth && d === todayD ? ' icToday' : '') + (has ? ' icHas' : '') + '" data-day="' + d + '">' +
      '<div class="icNum">' + d + '</div>' +
      '<div class="icBadges">' + badges + '</div>' + '</div>';
  }
  html += '</div>';
  grid.innerHTML = html;
  // その月の入庫を区分別に集計(車検/点検/修理/板金 何台)。月が終われば確定、今月は途中経過。
  const sum = $("icSummary");
  if (sum) {
    const kindCount = {};
    Object.keys(inByDay).forEach(k => inByDay[k].forEach(h => { kindCount[h.intakeKind] = (kindCount[h.intakeKind] || 0) + 1; }));
    const totalMonth = Object.keys(kindCount).reduce((a, k) => a + kindCount[k], 0);
    const monthOver = monthEnd <= Date.now();
    const items = Object.keys(INTAKE_KINDS).map(k => {
      const info = INTAKE_KINDS[k];
      return '<div class="icSumCell ' + info.cls + '" title="' + info.label + '"><span class="icSumN">' + (kindCount[k] || 0) + '</span></div>';
    }).join('');
    sum.innerHTML =
      '<div class="icSumHd"><span class="icSumMon">' + (m + 1) + '月のまとめ</span>' +
      '<span class="icSumTag' + (monthOver ? ' fixed' : '') + '">' + (monthOver ? '確定' : '途中') + '</span>' +
      '<span class="icSumTot">入庫 ' + totalMonth + '台</span></div>' +
      '<div class="icSumGrid">' + items + '</div>';
  }
  const lg = $("icLegend");
  if (lg) lg.innerHTML = Object.keys(INTAKE_KINDS).map(k => '<span class="icLeg"><span class="icDot ' + INTAKE_KINDS[k].cls + '"></span>' + INTAKE_KINDS[k].label + '</span>').join('') + '<span class="icLegNote">▼＝入庫 ／ ▲＝出庫 ／ 📌＝入庫予定 ／ 🚚＝出庫予定 ／ 💰＝集金</span>';
  const prev = $("icPrev"), next = $("icNext"), tod = $("icToday");
  if (prev) prev.onclick = () => { _icMonth = new Date(y, m - 1, 1); renderIntakeCalendar(); };
  if (next) next.onclick = () => { _icMonth = new Date(y, m + 1, 1); renderIntakeCalendar(); };
  if (tod) tod.onclick = () => { const n = new Date(); _icMonth = new Date(n.getFullYear(), n.getMonth(), 1); renderIntakeCalendar(); };
  grid.querySelectorAll('.icCell[data-day]').forEach(c => c.addEventListener('click', () => {
    const d = parseInt(c.dataset.day, 10);
    openIntakeDayDetail(y, m, d, inByDay[d] || [], outByDay[d] || []);
  }));
}
/* ログアウト/入庫管理終了時に、開いているフローティングカードを全て閉じる。
   日別明細・予定追加のオーバーレイ(body直下の.ikModal)＋カレンダーモーダルを対象。 */
function closeAllIntakeCards() {
  // 日別明細(data-daykey付き)と予定追加(.apCardを含む)のオーバーレイを除去
  document.querySelectorAll(".ikModal[data-daykey]").forEach(el => el.remove());
  document.querySelectorAll(".ikModal").forEach(el => { if (el.querySelector(".apCard")) el.remove(); });
  // カレンダーモーダルを閉じる
  try { const cal = document.getElementById("intakeCalModal"); if (cal) cal.classList.add("hidden"); } catch (e) {}
}
/* カレンダーの日をタップ → その日の入庫・出庫・予定の明細を表示(予定の追加/削除も) */
function openIntakeDayDetail(y, m, d, ins, outs) {
  const dayKey = y + "-" + m + "-" + d;
  // 同じ日付のカードは重複表示しない。既に開いていればそれを最前面へ。
  const existing = document.querySelector('.ikModal[data-daykey="' + dayKey + '"]');
  if (existing) { bringToFront(existing); return; }
  const isDesk = window.matchMedia("(min-width:1024px)").matches;
  const canEdit = (typeof canEditIntake === "function") ? canEditIntake() : true;   // メンバーは車両削除不可(管理者のみ)
  const row = h => {
    const info = INTAKE_KINDS[h.intakeKind] || { label: h.intakeKind, cls: "" };
    const title = [dispText(h.plate), dispText(h.name)].filter(Boolean).join(" ／ ") || dispText(h.type) || "車両";
    return '<div class="icDetRow"><span class="icDot ' + info.cls + '"></span><span class="icDetTitle">' + esc(title) + '</span>' +
      (canEdit && h.rid ? '<button type="button" class="icVehDel" data-rid="' + esc(h.rid) + '" title="この車両を削除">✕</button>' : '') + '</div>';
  };
  const planRow = p => {
    const info = INTAKE_KINDS[p.kind] || { cls: "" };
    return '<div class="icDetRow"><span class="icDot ' + info.cls + '"></span><span class="icDetTitle">' + esc(p.title) +
      (p.note ? ' <span class="icDetNote">' + esc(p.note) + '</span>' : '') + '</span>' +
      '<button type="button" class="icPlanDel" data-id="' + esc(p.id) + '" title="削除">✕</button></div>';
  };
  // 過去の日付には入庫予定を出さない(今日以降のみ追加・表示)
  const todayMid = new Date(); todayMid.setHours(0, 0, 0, 0);
  const isPast = new Date(y, m, d).getTime() < todayMid.getTime();
  const dayLabel = (m + 1) + "月" + d + "日";
  const build = () => {
    const plans = plansForDay(y, m, d);
    const inPlans = plans.filter(p => p.dir !== "out" && p.dir !== "pay");
    const outPlans = plans.filter(p => p.dir === "out");
    const advSet = new Set(getHistory().filter(h => feeStateOf(h) === "advance").map(h => h.rid));
    const payPlans = plans.filter(p => p.dir === "pay" && !advSet.has(p.rid));   // 自社立替は集金に含めない
    const inPlanSec =
      '<div class="icDetSec"><div class="icDetHd icPlanT">📌 入庫予定 ' + inPlans.length + '件 <button type="button" class="icPlanAdd" id="icAddPlan">＋</button></div>' + (inPlans.map(planRow).join('') || '<div class="icDetNone">予定なし</div>') + '</div>';
    const outPlanSec =
      '<div class="icDetSec"><div class="icDetHd icOutPlanT">🚚 出庫予定 ' + outPlans.length + '件 <button type="button" class="icPlanAdd" id="icAddOutPlan">＋</button></div>' + (outPlans.map(planRow).join('') || '<div class="icDetNone">予定なし</div>') + '</div>';
    // 集金予定(コメントからAIが自動登録)。予定がある日だけ表示。手動追加ボタンは無し。
    const paySec = payPlans.length
      ? '<div class="icDetSec"><div class="icDetHd icPayT">💰 集金予定 ' + payPlans.length + '件</div>' + payPlans.map(planRow).join('') + '</div>'
      : '';
    const planCols = isPast ? '' : '<div class="icPlanCols">' + inPlanSec + outPlanSec + '</div>' + paySec;
    return '<div class="ikCard" style="max-width:380px;text-align:left">' +
      '<div class="ikTitle">' + dayLabel + ' の入出庫</div>' + planCols +
      '<div class="icDetSec"><div class="icDetHd icInT">▼ 入庫 ' + ins.length + '台</div>' + (ins.map(row).join('') || '<div class="icDetNone">なし</div>') + '</div>' +
      '<div class="icDetSec"><div class="icDetHd icOutT">▲ 出庫 ' + outs.length + '台</div>' + (outs.map(row).join('') || '<div class="icDetNone">なし</div>') + '</div>' +
      '<button type="button" class="ikLater" id="icDetClose">とじる</button></div>';
  };
  const ov = document.createElement("div"); ov.className = "ikModal"; ov.style.zIndex = "760"; ov.dataset.daykey = dayKey;
  const close = () => ov.remove();
  const bindCard = () => {
    const card = ov.querySelector(".ikCard");
    const cb = ov.querySelector("#icDetClose"); if (cb) cb.addEventListener("click", close);
    const add = ov.querySelector("#icAddPlan");
    if (add) add.addEventListener("click", () => openAddPlan(y, m, d, () => { rerender(); try { renderIntakeCalendar(); } catch (e) {} }, "in"));
    const addOut = ov.querySelector("#icAddOutPlan");
    if (addOut) addOut.addEventListener("click", () => openAddPlan(y, m, d, () => { rerender(); try { renderIntakeCalendar(); } catch (e) {} }, "out"));
    ov.querySelectorAll(".icPlanDel").forEach(b => b.addEventListener("click", () => {
      if (confirm("この入庫予定を削除しますか？")) { removePlan(b.dataset.id); rerender(); try { renderIntakeCalendar(); } catch (e) {} }
    }));
    ov.querySelectorAll(".icVehDel").forEach(b => b.addEventListener("click", () => {
      const rid = b.dataset.rid;
      if (!confirm("この車両の記録を削除しますか？\n（履歴・整備カルテも消えます。取り消せません）")) return;
      deleteVehicleRecord(rid);
      [ins, outs].forEach(arr => { const i = arr.findIndex(x => x.rid === rid); if (i >= 0) arr.splice(i, 1); });
      rerender();
    }));
    if (isDesk && card) {
      ov.style.background = "transparent"; ov.style.pointerEvents = "none";
      const hd = ov.querySelector(".ikTitle");
      card.style.pointerEvents = "auto"; card.style.boxShadow = "0 18px 60px rgba(0,0,0,.3)";
      if (hd) {
        // 掴む当たり判定をヘッダー全幅・広めに(文字だけだとシビアなため)
        hd.style.display = "block";
        hd.style.padding = "12px 34px";
        hd.style.margin = "-4px -6px 8px";
        hd.style.borderRadius = "12px 12px 0 0";
        hd.style.background = "var(--panel2,#F1EFEA)";
        hd.style.borderBottom = "1px solid var(--line,#E5E3DD)";
        makeDraggable(card, hd);
      }
      enableRaise(card, ov);
    }
  };
  const rerender = () => {
    const c = ov.querySelector(".ikCard"); const pos = c ? { l: c.style.left, t: c.style.top } : null;
    ov.innerHTML = build(); bindCard();
    if (pos && pos.l) { const nc = ov.querySelector(".ikCard"); nc.style.position = "fixed"; nc.style.left = pos.l; nc.style.top = pos.t; nc.style.margin = "0"; }
  };
  ov.innerHTML = build();
  document.body.appendChild(ov);
  const openedAt = Date.now();
  // スマホ: 開いた直後(350ms以内)の背景タップは無視(タップ貫通=ゴーストクリックで即閉じるのを防ぐ)。
  ov.addEventListener("click", e => { if (e.target === ov && !isDesk && Date.now() - openedAt > 350) close(); });
  bindCard();
  if (isDesk) bringToFront(ov);
}
/* 入庫予定の追加フォーム */
function openAddPlan(y, m, d, cb, dir) {
  const isOut = dir === "out";
  const kinds = Object.keys(INTAKE_KINDS).map(k => '<button type="button" class="apKind ' + INTAKE_KINDS[k].cls + '" data-kind="' + k + '">' + INTAKE_KINDS[k].label + '</button>').join('');
  const ov = document.createElement("div"); ov.className = "ikModal"; ov.style.zIndex = String(_floatZ + 5);
  ov.innerHTML = '<div class="ikCard apCard" style="max-width:460px;text-align:left">' +
    '<div class="ikTitle">' + (isOut ? "出庫予定を追加" : "入庫予定を追加") + '</div>' +
    '<div class="apDate">' + (m + 1) + '月' + d + '日</div>' +
    '<input type="text" id="apTitle" placeholder="車両（ナンバー・使用者・車種など）" class="apInput">' +
    '<div class="apKindRow">' + kinds + '</div>' +
    '<input type="text" id="apNote" placeholder="メモ（任意）" class="apInput">' +
    '<div class="apBtns"><button type="button" class="ikLater" id="apCancel">やめる</button><button type="button" class="btn btn-cyan" id="apSave">追加</button></div>' +
    '</div>';
  document.body.appendChild(ov);
  let kind = "修理";
  const setSel = () => ov.querySelectorAll(".apKind").forEach(x => x.classList.toggle("on", x.dataset.kind === kind));
  ov.querySelectorAll(".apKind").forEach(b => b.addEventListener("click", () => { kind = b.dataset.kind; setSel(); }));
  setSel();
  const close = () => ov.remove();
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
  ov.querySelector("#apCancel").addEventListener("click", close);
  ov.querySelector("#apSave").addEventListener("click", () => {
    const title = (ov.querySelector("#apTitle").value || "").trim();
    if (!title) { ov.querySelector("#apTitle").focus(); return; }
    const note = (ov.querySelector("#apNote").value || "").trim();
    upsertPlan({ id: "p" + Date.now() + Math.random().toString(36).slice(2, 6), y, m, d, title, kind, note, dir: (isOut ? "out" : "in"), updatedAt: Date.now(), deleted: false });
    close(); if (cb) cb();
  });
  // キーボードは自動で出さない(自動focusしない)。入力欄をタップした時だけ表示。
  // タップでキーボードが出たらカードを上寄せにして、予定カードがキーボードで隠れないようにする。
  ov.querySelectorAll(".apInput").forEach(inp => {
    inp.addEventListener("focus", () => { ov.classList.add("kbUp"); setTimeout(() => { try { inp.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) {} }, 60); });
    inp.addEventListener("blur", () => { if (!ov.querySelector(".apInput:focus")) ov.classList.remove("kbUp"); });
  });
}
/* PC2ペインの右側: 選択中の入庫車両の情報＋出庫ボタン */
/* 選択中カードの詳細(右ドロワー / スマホは下からのシート)。
   区分・進捗はここからも変更できる(タッチ端末でドラッグせずに操作するための経路)。 */
function renderIntakeDetail(list) {
  const box = $("ibDetail"); if (!box) return;
  const sel = (list || []).find(h => h.rid === _ibSelected) || null;
  box.classList.toggle("show", !!sel);
  if (!sel) { box.innerHTML = ""; return; }

  const info = INTAKE_KINDS[sel.intakeKind] || { label: sel.intakeKind, cls: "" };
  const st = statusOf(sel);
  const rows = [
    ["区分", info.label],
    ["進捗", INTAKE_STATUS[st].label],
    ["使用者", dispText(sel.name) || "—"],
    ["型式", dispText(sel.type) || "—"],
    ["車台番号", dispText(sel.vin) || "—"],
    ["原動機", dispText(sel.engine) || "—"],
    ["初度登録", (sel.firstReg && sel.firstReg.year) ? (sel.firstReg.year + "年" + (sel.firstReg.month || "") + "月") : "—"],
    ["満了日", sel.expiry ? fmtYMD(sel.expiry) : "—"],
    ["入庫", sel.intakeAt ? fmtYMD(sel.intakeAt) : "—"],
    ["担当", dispText(sel.staff) || "—"],
  ];
  const rowHtml = (k, v) => '<div class="ibDetRow"><span class="k">' + esc(k) + '</span><span class="v">' + esc(v) + '</span></div>';
  box.innerHTML =
    '<button type="button" class="kbDrawerClose" id="kbDrawerClose" aria-label="閉じる">✕</button>' +
    '<div class="ibDetCard ' + info.cls + '">' +
      '<div class="ibDetTitle">' + esc(dispText(sel.plate) || dispText(sel.type) || "車両") + '</div>' +
      '<div class="ibDetTbl">' + rows.map(r => rowHtml(r[0], r[1])).join("") + '</div>' +
    '</div>';

  const close = $("kbDrawerClose");
  if (close) close.addEventListener("click", () => { _ibSelected = null; renderIntakeBoard(); });

}
/* 事務モードのON/OFFを画面へ反映(全画面ボード) */
function applyOfficeMode() {
  // 入庫管理専用モードは法人版(Works)だけ。個人版(Pocket)では常にオフ
  if (typeof getAppMode === "function" && getAppMode() === "personal") {
    try { localStorage.setItem("ss_office", "0"); } catch (e) {}
    document.body.classList.remove("officeMode");
    try { toggle("officeBar", false); } catch (e) {}
    return;
  }
  const on = officeMode();
  document.body.classList.toggle("officeMode", on);
  const hdr = $("officeBar"); if (hdr) toggle("officeBar", on);
  const chk = $("officeModeChk"); if (chk) chk.checked = on;
  if (on) { try { switchView("scan"); } catch (e) {} }
  try { renderIntakeBoard(); } catch (e) {}
  try { if (typeof window.syncPushBtn === "function") window.syncPushBtn(); } catch (e) {}   // 通知ボタン表示も最新化
}
(function bindOfficeMode() {
  const chk = document.getElementById("officeModeChk");
  if (chk) chk.addEventListener("change", () => {
    if (chk.checked) {
      if (!confirm("この端末を入庫管理画面にします。スキャンやAIなどは表示されなくなります。よろしいですか？")) { chk.checked = false; return; }
      localStorage.setItem("ss_office", "1");
    } else localStorage.removeItem("ss_office");
    applyOfficeMode();
  });
  // 事務モード端末で通知(プッシュ)を許可 → 新規入庫がアプリ未起動でも届く
  const push = document.getElementById("obPush");
  function syncPushBtn() {
    if (!push) return;
    const on = window.Cloud && typeof window.Cloud.pushEnabled === "function" && window.Cloud.pushEnabled();
    push.textContent = on ? "🔕 通知を無効にする" : "🔔 通知を許可";
    push.classList.toggle("on", !!on);
  }
  window.syncPushBtn = syncPushBtn;   // Cloud読込後/ログイン後にも再同期できるよう公開
  syncPushBtn();
  // 起動直後は cloud.js が未ロードのことがある→少し遅れて再同期(更新後にOFF表示へ戻る問題対策)
  setTimeout(syncPushBtn, 800); setTimeout(syncPushBtn, 2000);
  if (push) push.addEventListener("click", async () => {
    if (!(window.Cloud && typeof window.Cloud.enablePush === "function")) { uiAlert("通知はこの環境では使えません。"); return; }
    const on = typeof window.Cloud.pushEnabled === "function" && window.Cloud.pushEnabled();
    push.disabled = true; push.textContent = "設定中…";
    try {
      const r = on ? await window.Cloud.disablePush() : await window.Cloud.enablePush();
      uiAlert(r.msg);
    } catch (e) {}
    finally { push.disabled = false; syncPushBtn(); }
  });
  const exit = document.getElementById("obExit");
  if (exit) exit.addEventListener("click", () => {
    if (!confirm("入庫管理を終了してログアウトします。よろしいですか？")) return;
    try { closeAllIntakeCards(); } catch (e) {}
    localStorage.removeItem("ss_office");
    applyOfficeMode();
    // ログアウト → ログイン選択画面(ゲート)へ戻る(画面遷移は onCloudLoggedOut が行う)
    try { if (window.Cloud && typeof window.Cloud.signOut === "function") window.Cloud.signOut(); else { const b = document.getElementById("btnCloudLogout"); if (b) b.click(); } } catch (e) {}
  });
})();
/* ホームの入庫状況(管理者のみ・前回の車両の下)。閲覧＋出庫。入庫管理ボードと同じデータに反映 */
let _hiAll = false;   // ホームの入庫状況を全件表示するか
function renderHomeIntake() {
  const sec = $("homeIntake"), box = $("hiList"); if (!sec || !box) return;
  // ホーム = スキャン画面で、メカ君ヒーローが出ていて、車両カードを開いていない時だけ
  const _res = $("result"), _hero = $("mechaHero");
  const onHome = (typeof curView === "undefined" || curView === "scan") &&
                 (!_hero || !_hero.classList.contains("hidden")) &&
                 (!_res || _res.classList.contains("hidden"));
  const isDemoNow = (typeof isDemo === "function" && isDemo());
  // デモ版では実データの入庫状況を出さない。ログイン中の管理者のみ表示
  const loggedInMgr = !!(window.Cloud && typeof window.Cloud.isLoggedIn === "function" && window.Cloud.isLoggedIn() && typeof window.Cloud.isManager === "function" && window.Cloud.isManager());
  // 車両検索を開いている間は入庫状況ボードを閉じる(重なり防止・検索に集中)
  // 車両検索を開いている間は入庫状況を畳む(スマホは重なるため)。横に並べられるPCでは出したままにする。
  const searchOpen = window.innerWidth < 1024 && $("plateArea") && !$("plateArea").classList.contains("hidden");
  // 「現在の入庫状況」＋カレンダー(社内共有)は会社メンバー全員が閲覧可。
  // ただし出庫・担当変更などの操作は管理者のみ(メンバーは閲覧のみ)。
  const loggedIn = !!(window.Cloud && typeof window.Cloud.isLoggedIn === "function" && window.Cloud.isLoggedIn());
  const isWorksMember = loggedIn && !officeMode() && !isDemoNow && getAppMode() !== "personal";
  try { bindIntakeCal(); } catch (e) {}   // 見出しの📅を有効化
  toggle("hdrCalBtn", false);   // ヘッダーの📅は廃止(カレンダーは「現在の入庫状況」見出しに集約)
  // デモ(法人版の体験)でも、ホームの入庫状況とカレンダーを見せる。デモは未ログインなので
  // activeIntakes() が返すのはこの端末内のサンプル(startDemoが入れた1台)だけ。閲覧のみ(canEdit=false)。
  const baseShow = onHome && !searchOpen && (isWorksMember || (isDemoNow && getAppMode() !== "personal"));
  if (!baseShow) { toggle("homeIntake", false); box.innerHTML = ""; return; }
  const canEdit = loggedInMgr;   // 出庫・担当の操作は管理者のみ
  const list = activeIntakes();
  const cnt = $("hiCount"); if (cnt) cnt.textContent = list.length ? "（" + list.length + "台）" : "";
  box.innerHTML = "";
  toggle("homeIntake", true);
  // 台数が多い時は先頭だけ出し、チップで全件に切り替える(画面が広いPCは多めに出す)
  const hiMax = (window.innerWidth >= 1024) ? 10 : 5;
  toggle("hiMore", list.length > hiMax);
  const more = $("hiMore");
  if (more) { more.textContent = _hiAll ? ("上位" + hiMax + "台") : "すべて"; more.onclick = () => { _hiAll = !_hiAll; renderHomeIntake(); }; }
  (list.length > hiMax && !_hiAll ? list.slice(0, hiMax) : list).forEach(h => {
    const info = INTAKE_KINDS[h.intakeKind] || { label: h.intakeKind, cls: "" };
    const plateAll = dispText(h.plate) || "";   // ナンバーは最初から最後まで出す
    const owner = dispText(h.name) || "";
    const title = [plateAll, owner].filter(Boolean).join(" ") || dispText(h.type) || "型式不明";
    // 行 = 表示部(横スワイプで動く .hiSlide) + 背後の出庫ボタン(.hiOutWrap)
    const row = document.createElement("div"); row.className = "hiRow " + info.cls;
    const slide = document.createElement("div"); slide.className = "hiSlide";
    const main = document.createElement("div"); main.className = "hiMain";
    const unread = cmtHasUnread(h);
    const isShaken = h.intakeKind === "車検";
    const inspDone = isShaken && h.inspDone;
    const st = statusOf(h);
    const stInfo = INTAKE_STATUS[st];
    // 車検で完検済になったら、区分バッジ自体を「完検済」(緑)に変える
    const tagHtml = inspDone
      ? '<span class="hiTag done" title="完成検査 終了済み">完検済</span>'
      : '<span class="hiTag">' + esc(info.label) + '</span>';
    // 進捗は「入庫」以外の時だけ短く色文字で出す(既定の入庫は余計な表示を出さない)。
    const noTxt = plateAll || title;
    main.innerHTML = tagHtml + '<span class="hiTitle"><b class="hiNo">' + esc(noTxt) + '</b>' +
      (owner ? '<span class="hiOwner">' + esc(owner) + '</span>' : '') + '</span>' +
      (st !== "入庫" ? '<span class="hiSt ' + stInfo.cls + '">' + esc(stInfo.label) + '</span>' : '') +
      (unread ? '<span class="hiUnread" title="未読の申し送りコメントがあります"></span>' : '');
    // 車両をタップ → コメント(申し送り)スレッドを開く。メンバーも閲覧・追記できる。
    // noFocus: タップしただけでキーボードが立ち上がるのを防ぐ(入力欄タップで初めて出す)。
    main.addEventListener("click", () => { try { openIntakeComments(h.rid, { noFocus: true }); } catch (e) {} });
    // 担当表示。管理者はタップで名簿から設定/変更。メンバーは表示のみ(操作不可)。
    const staff = document.createElement(canEdit ? "button" : "span");
    staff.className = "hiStaff" + (h.staff ? " on" : "") + (canEdit ? "" : " hiStaffRO");
    staff.textContent = h.staff ? h.staff : (canEdit ? "＋ 担当" : "—");
    if (canEdit) staff.addEventListener("click", e => { e.stopPropagation(); pickStaff(h.rid); });
    slide.appendChild(main); slide.appendChild(staff);
    // 行の下端に4段階の進捗バー。幅を使わず、色と長さだけで現在地が一目で分かる。
    const prog = document.createElement("div");
    prog.className = "hiProg " + stInfo.cls;
    prog.title = "進捗: " + stInfo.label + "（" + stInfo.desc + "）";
    const sidx = STATUS_ORDER.indexOf(st);
    STATUS_ORDER.forEach((k, i) => {
      const seg = document.createElement("i");
      if (i <= sidx) seg.className = "on";
      prog.appendChild(seg);
    });
    slide.appendChild(prog);
    row.appendChild(slide);
    // 出庫は管理者のみ。メンバーはスワイプ出庫を出さない(閲覧のみ)。
    if (canEdit) {
      const outWrap = document.createElement("div"); outWrap.className = "hiOutWrap";
      const out = document.createElement("button"); out.className = "hiOut"; out.textContent = "出庫";
      out.addEventListener("click", e => { e.stopPropagation(); if (confirm("「" + title + "」を出庫にしますか？")) clearIntake(h.rid); });
      outWrap.appendChild(out);
      row.appendChild(outWrap);
      // 右スワイプで「次の進捗へ」ボタンを出す(完検は進捗の「完了」で代替できるため廃止)。
      // 押すと1段進み、最後まで行くと先頭へ戻る(費用の切替と同じ操作感)。
      const leftWrap = document.createElement("div"); leftWrap.className = "hiInspWrap";
      const nextSt = STATUS_ORDER[(STATUS_ORDER.indexOf(st) + 1) % STATUS_ORDER.length];
      const stNext = document.createElement("button");
      stNext.className = "hiStNext " + INTAKE_STATUS[nextSt].cls;
      stNext.textContent = nextSt + " ▸";
      stNext.title = "進捗を「" + nextSt + "」にする";
      stNext.addEventListener("click", e => { e.stopPropagation(); setIntakeStatus(h.rid, nextSt); });
      leftWrap.appendChild(stNext);
      const leftW = 96;
      leftWrap.style.width = leftW + "px";
      row.appendChild(leftWrap);
      addSwipeReveal(row, slide, { leftW });
    }
    box.appendChild(row);
  });
}
/* 担当者の名簿(この事業所で共有せずローカル記憶。名前は後から追加編集できる) */
const STAFF_ROSTER_LS = "ss_staffRoster";
const STAFF_ROSTER_DEFAULT = ["中江", "元山", "中矢", "島田", "関", "積", "大川", "持永", "乾", "保島"];
function getStaffRoster() {
  try { const a = JSON.parse(localStorage.getItem(STAFF_ROSTER_LS) || "null"); if (Array.isArray(a)) return a.filter(Boolean); }
  catch (e) {}
  return STAFF_ROSTER_DEFAULT.slice();
}
function setStaffRoster(arr) {
  const uniq = []; (arr || []).forEach(n => { n = String(n || "").trim(); if (n && !uniq.includes(n)) uniq.push(n); });
  localStorage.setItem(STAFF_ROSTER_LS, JSON.stringify(uniq));
  return uniq;
}
/* 車両に担当者を設定(名簿ポップアップ) */
function pickStaff(rid) {
  const hist = getHistory(); const t = hist.find(h => h.rid === rid); if (!t) return;
  const apply = name => {
    t.staff = name || null; t.updatedAt = Date.now();
    localStorage.setItem(LS.hist, JSON.stringify(hist));
    if (window.Cloud) window.Cloud.pushRecord(t);
    renderHomeIntake(); try { renderIntakeBoard(); } catch (e) {}
  };
  openStaffPicker(t.staff || "", apply);
}
/* 名簿モーダルを表示。onPick(name|"") で確定 */
function openStaffPicker(current, onPick) {
  let ov = $("staffPickOv");
  if (ov) ov.remove();
  ov = document.createElement("div"); ov.id = "staffPickOv"; ov.className = "staffPickOv";
  const roster = getStaffRoster();
  const namesHtml = roster.length
    ? roster.map(n => '<button type="button" class="spName' + (n === current ? " on" : "") + '" data-n="' + esc(n) + '">' + esc(n) + '</button>').join("")
    : '<div class="spEmpty">名簿がまだありません。「＋ 名前を追加」から登録してください。</div>';
  ov.innerHTML =
    '<div class="staffPick">' +
      '<div class="spHead">担当者を選択</div>' +
      '<div class="spList">' + namesHtml + '</div>' +
      '<div class="spActs">' +
        '<button type="button" class="spAdd" id="spAdd">＋ 名前を追加</button>' +
        '<button type="button" class="spClear" id="spClear">担当なし</button>' +
        '<button type="button" class="spClose" id="spClose">閉じる</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
  ov.querySelectorAll(".spName").forEach(b =>
    b.addEventListener("click", () => { onPick(b.getAttribute("data-n")); close(); }));
  const add = $("spAdd"); if (add) add.addEventListener("click", () => {
    const v = prompt("担当者名を入力してください"); if (v === null) return;
    const n = v.trim(); if (!n) return;
    setStaffRoster(getStaffRoster().concat(n));
    onPick(n); close();
  });
  const clr = $("spClear"); if (clr) clr.addEventListener("click", () => { onPick(""); close(); });
  const cls = $("spClose"); if (cls) cls.addEventListener("click", close);
}
/* 満了日等のYYYY/MM/DD整形(timestamp or Date) */
/* 車検満了まであと何日か。過ぎていれば「切れています」。分からなければ空。 */
function expiryLeftText(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return "";
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const n = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - t0) / 864e5);
  if (n < 0) return "（切れています）";
  if (n === 0) return "（今日まで）";
  return "（あと" + n + "日）";
}
function fmtYMD(v) {
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d)) return "";
  return d.getFullYear() + "/" + String(d.getMonth() + 1).padStart(2, "0") + "/" + String(d.getDate()).padStart(2, "0");
}
function histToResult(h) {
  return {
    rid: h.rid || null,
    type: h.type, vin: h.vin, plate: h.plate || null, engine: h.engine || null,
    model: h.model || null,
    expiry: h.expiry ? new Date(h.expiry) : null,
    firstReg: h.firstReg || null, kataShitei: h.kataShitei || null,
    raw: [h.type, h.vin, h.plate].filter(Boolean),
  };
}
/* 履歴の検索欄・絞り込みチップ */
(() => {
  const q = document.getElementById("hxQ");
  if (q) q.addEventListener("input", () => { _hxQ = q.value || ""; renderHistory(); });
  document.querySelectorAll(".hxChip").forEach(b =>
    b.addEventListener("click", () => { _hxF = b.dataset.f || "all"; renderHistory(); }));
})();
/* 履歴の絞り込み(この端末のみ・保存はしない) */
let _hxQ = "", _hxF = "all";
/* 満了まで何日か(expiry="YYYY-MM-DD")。不明なら null。 */
function expiryDays(h) {
  if (!h || !h.expiry) return null;
  const t = Date.parse(String(h.expiry));
  if (isNaN(t)) return null;
  return Math.floor((t - Date.now()) / 86400000);
}
function histMatches(h) {
  if (_hxF === "yard" && !(h.intakeKind && INTAKE_KINDS[h.intakeKind] && !h.intakeOut)) return false;
  if (_hxF === "near") { const d = expiryDays(h); if (d === null || d > 60) return false; }
  if (_hxF === "insp") { const d = expiryDays({ expiry: h.nextInsp }); if (d === null || d > 30) return false; }
  if (_hxF === "ho" && !handoversOfHist(h).length) return false;
  const q = _hxQ.trim();
  if (!q) return true;
  const hay = [h.plate, h.name, h.type, h.vin, h.engine].map(x => normPlate(String(x || ""))).join(" ");
  return hay.indexOf(normPlate(q)) >= 0;
}
function renderHistory() {
  try { renderIntakeBoard(); } catch (e) {}   // 入庫ボードも同期(クラウド反映時に最新化)
  try { renderHomeIntake(); } catch (e) {}   // ホームの入庫状況(管理者)も最新化
  try { if (typeof window.__cmtRefresh === "function") window.__cmtRefresh(); } catch (e) {}   // 開いているコメントスレッドをリアルタイム更新
  const all = dedupeHistoryStore();
  const box = $("histList"); box.innerHTML = "";
  const cnt = $("hxCount"); if (cnt) cnt.textContent = all.length ? all.length + "台" : "";
  document.querySelectorAll(".hxChip").forEach(b => b.classList.toggle("on", b.dataset.f === _hxF));
  if (!all.length) { box.innerHTML = '<div class="empty"><img src="img/mecha.png" class="mascot-mini" alt="メカ君"><br>履歴はまだないよ。<br>車検証をスキャンするとここに記録されます。</div>'; return; }
  const hist = all.filter(histMatches);
  if (!hist.length) { box.innerHTML = '<div class="empty">条件に合う車両はありません。</div>'; return; }
  hist.forEach(h => {
    const div = document.createElement("div"); div.className = "histItem";
    const slide = document.createElement("div"); slide.className = "hSlide";
    const main = document.createElement("div"); main.className = "hMain";
    const dt = new Date(h.at);
    const title = [h.plate, h.name].map(dispText).filter(Boolean).join(" ／ ") || dispText(h.type) || "型式不明";
    const ed = expiryDays(h);
    const expCls = ed === null ? "" : (ed < 0 ? " over" : ed <= 30 ? " soon" : ed <= 60 ? " near" : "");
    const expTxt = (ed === null) ? "満了日 不明"
      : (ed < 0 ? "満了切れ " : "満了 ") + fmtYMD(h.expiry);
    const kn = (h.karte || []).filter(k => k && !k.deleted).length;
    const hoN = handoversOfHist(h).length;
    const idays = expiryDays({ expiry: h.nextInsp });
    const inspHtml = idays === null ? "" : '<span class="hExp' + (idays < 0 ? " over" : idays <= 14 ? " soon" : idays <= 30 ? " near" : "") + '">' +
      esc((idays < 0 ? "点検日過ぎ " : "点検 ") + fmtYMD(h.nextInsp)) + '</span>';
    main.innerHTML = '<div class="hTop"><span class="hPlate">' + esc(title) + '</span></div>' +
      '<div class="hSub">' + esc(dispText(h.type) || "型式不明") + " ・ " + esc(dispText(h.vin) || "車台番号なし") + '</div>' +
      '<div class="hFoot"><span class="hExp' + expCls + '">' + esc(expTxt) + '</span>' + inspHtml +
      '<span class="hLast">最終入庫 ' + dt.getFullYear() + "/" + String(dt.getMonth() + 1).padStart(2, "0") + "/" + String(dt.getDate()).padStart(2, "0") + '</span>' +
      (kn ? '<span class="hKarte">カルテ ' + kn + '</span>' : "") +
      (hoN ? '<span class="hHo">申し送り ' + hoN + '</span>' : "") + '</div>';
    main.addEventListener("click", () => showResult(histToResult(h), { fromScan: false }));
    slide.appendChild(main);
    // 入庫区分は法人版の管理者のみ表示(個人版には出さない)
    if (isManager() && getAppMode() !== "personal") {
      if (!h.rid) { h.rid = newRid(); localStorage.setItem(LS.hist, JSON.stringify(hist)); }   // 古い履歴にも不変IDを付与し永続化
      const active = h.intakeKind && INTAKE_KINDS[h.intakeKind] && !h.intakeOut;
      const ik = document.createElement("button");
      if (active) {
        const info = INTAKE_KINDS[h.intakeKind];
        ik.className = "hIntake " + info.cls; ik.textContent = info.label + " ▾";
        ik.title = "入庫区分（タップで変更）";
        ik.addEventListener("click", e => { e.stopPropagation(); changeIntakeKind(h.rid); });
      } else {
        ik.className = "hIntake hIntakeSet"; ik.textContent = "＋ 区分";
        ik.title = "入庫区分を設定してボードに追加";
        ik.addEventListener("click", e => { e.stopPropagation(); openIntakeModalFor(h.rid, title, "new"); });
      }
      slide.appendChild(ik);
    }
    div.appendChild(slide);
    // 削除(管理者のみ): 行を左にスワイプすると右側から出現
    if (isManager()) {
      const del = document.createElement("button"); del.className = "hDel"; del.textContent = "削除";
      del.addEventListener("click", () => {
        if (!confirm("この履歴を削除しますか？")) return;
        if (window.Cloud) window.Cloud.deleteRecord(h);   // クラウドからも削除(復活防止)
        localStorage.setItem(LS.hist, JSON.stringify(getHistory().filter(x => x.id !== h.id)));
        renderHistory();
      });
      div.appendChild(del);
      addSwipeReveal(div, slide);
    }
    box.appendChild(div);
  });
}
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* 管理者権限: 未ログインの個人利用は許可、ログイン中は admin/super のみ許可(従業員は不可) */
function isManager() { return (window.Cloud && typeof window.Cloud.isManager === "function") ? window.Cloud.isManager() : true; }
/* 権限に応じてUIを更新(データ管理セクションの表示 / 履歴・DBの削除ボタン再描画) */
function applyRoleUI() {
  const mgr = isManager();
  const dm = $("secDataMgmt"); if (dm) dm.classList.toggle("hidden", !mgr);
  if (typeof renderHistory === "function") renderHistory();
  if (typeof renderDBList === "function") renderDBList();
  try { if (typeof updateVidIntakeBtn === "function") updateVidIntakeBtn(current); } catch (e) {}   // ログイン/権限の確定後に車両カードの「区分」ボタンも更新
}
window.applyRoleUI = applyRoleUI;

/* =========================================================
   DB編集
   ========================================================= */
let editingId = null; // null=新規, string=カスタムid, "builtin:<name>"=内蔵を複製編集

function renderDBList() {
  const box = $("dbList"); box.innerHTML = "";
  const cn = $("dbCount");
  if (cn) cn.textContent = (BUILTIN_DB.length + CUSTOM_DB.length) + "車種";
  const customNames = new Set(CUSTOM_DB.map(v => v.name));
  const rows = [
    ...CUSTOM_DB.map(v => ({ v, custom: true })),
    ...BUILTIN_DB.filter(v => !customNames.has(v.name)).map(v => ({ v, custom: false })),
  ];
  if (!rows.length) { box.innerHTML = '<div class="empty">車種が登録されていません。</div>'; return; }
  rows.forEach(({ v, custom }) => {
    const div = document.createElement("div"); div.className = "dbItem";
    div.innerHTML = '<div class="dRow"><div class="dName">' + esc(v.name) +
      '<small>' + esc(v.match) + '</small></div>' +
      '<span class="dTag ' + (custom ? 'custom">カスタム' : 'builtin">内蔵') + '</span></div>';
    const btns = document.createElement("div"); btns.className = "dBtns";
    const be = document.createElement("button"); be.className = "btn btn-ghost btn-sm"; be.textContent = custom ? "編集" : "複製して編集";
    be.addEventListener("click", () => openDBForm(v, custom));
    btns.appendChild(be);
    if (custom && isManager()) {   // DBの削除は管理者のみ
      const bd = document.createElement("button"); bd.className = "btn btn-alert btn-sm"; bd.textContent = "削除";
      bd.addEventListener("click", () => {
        if (!confirm("「" + v.name + "」を削除しますか？")) return;
        if (window.Cloud) window.Cloud.deleteVehicle(v.id);
        CUSTOM_DB = CUSTOM_DB.filter(x => x.id !== v.id); saveCustomDB(); renderDBList();
      });
      btns.appendChild(bd);
    }
    div.appendChild(btns); box.appendChild(div);
  });
}
function openDBForm(v, isCustom) {
  editingId = v ? (isCustom ? v.id : null) : null;
  toggle("dbOcrStatus", false); toggle("dbOcrResult", false); $("dbOcrText").value = "";
  setText("dbFormTitle", v ? (isCustom ? "車種を編集" : "内蔵車種を複製編集") : "車種を追加");
  $("dbfName").value = v ? v.name : "";
  $("dbfMatch").value = v ? v.match : "";
  $("dbfMaker").value = v ? (v.maker || "other") : "isuzu";
  $("dbfFaults").value = v ? (v.faults || []).join("\n") : "";
  $("dbfSpecs").value = v ? (v.specs || []).map(s => s.k + ": " + s.v).join("\n") : "";
  $("dbfNotes").value = v ? (v.notes || "") : "";
  toggle("dbFormSec", true);
  $("dbFormSec").scrollIntoView({ behavior: "smooth" });
}
$("btnDbAdd").addEventListener("click", () => openDBForm(null, false));
$("btnDbCancel").addEventListener("click", () => toggle("dbFormSec", false));

/* ---- DBフォーム: 写真OCR読み取り (整備書・諸元表・コーションプレート) ---- */
const dbOcrIn = $("dbOcrIn");
$("btnDbOcr").addEventListener("click", () => dbOcrIn.click());
dbOcrIn.addEventListener("change", e => {
  const f = e.target.files[0]; dbOcrIn.value = "";
  if (f) dbFormOcr(f);
});
document.addEventListener("paste", e => {
  if (!document.getElementById("view-db").classList.contains("active")) return;
  if ($("dbFormSec").classList.contains("hidden")) return;
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith("image/"));
  if (item) { e.preventDefault(); dbFormOcr(item.getAsFile()); }
});
async function dbFormOcr(file) {
  toggle("dbOcrStatus", true); toggle("dbOcrResult", false);
  $("dbOcrStatus").textContent = "Tesseract OCR で解析中…(初回は少し時間がかかります)";
  try {
    const text = await ocrTesseract(file, "dbOcrStatus");
    const lines = cleanupOcrLines(text);
    if (!lines.length) { $("dbOcrStatus").textContent = "文字を読み取れませんでした。明るい場所で、文字部分が大きく写るように撮影してください。"; return; }
    $("dbOcrText").value = lines.join("\n");
    toggle("dbOcrResult", true);
    $("dbOcrStatus").textContent = "✓ " + lines.length + "行を読み取りました。不要な行を消して「→ 諸元に追記」等で反映してください。";
  } catch (err) {
    $("dbOcrStatus").textContent = "OCRエラー: " + (err.message || err);
  }
}
/* OCR結果の整形: ノイズ行を除去し、諸元らしい行は「項目: 値」に寄せる */
function cleanupOcrLines(text) {
  return zen2han(text).split(/\n+/)
    .map(l => l.replace(/\s+/g, " ").trim())
    .filter(l => l.length >= 2 && /[぀-ヿ㐀-鿿A-Za-z0-9]/.test(l))
    .map(l => {
      if (/[:：]/.test(l)) return l;
      // 「エンジンオイル 13L」のような行 → 数値・単位の手前にコロン挿入
      const m = l.match(/^(.{2,14}?)\s+([0-9.,〜~\-]+\s*(?:L|ML|KG|N・?M|NM|KM|V|A|W|MM|CC|度|本|個)\b.*)$/i);
      return m ? m[1] + ": " + m[2] : l;
    });
}
function appendLines(fieldId, textareaVal) {
  const cur = $(fieldId).value.trim();
  $(fieldId).value = (cur ? cur + "\n" : "") + textareaVal.trim();
}
$("btnDbOcrToSpecs").addEventListener("click", () => { if ($("dbOcrText").value.trim()) appendLines("dbfSpecs", $("dbOcrText").value); });
$("btnDbOcrToFaults").addEventListener("click", () => { if ($("dbOcrText").value.trim()) appendLines("dbfFaults", $("dbOcrText").value); });
$("btnDbOcrToNotes").addEventListener("click", () => { if ($("dbOcrText").value.trim()) appendLines("dbfNotes", $("dbOcrText").value); });
$("btnDbSave").addEventListener("click", () => {
  const name = $("dbfName").value.trim();
  const match = $("dbfMatch").value.trim();
  if (!name || !match) { uiAlert("車種名と型式マッチ正規表現は必須です。"); return; }
  try { new RegExp(match); } catch (e) { uiAlert("正規表現が不正です: " + e.message); return; }
  const lines = id => $(id).value.split("\n").map(s => s.trim()).filter(Boolean);
  const id = editingId || ("c" + Date.now());
  const prev = CUSTOM_DB.find(x => x.id === id) || {};
  const rec = {
    ...prev,   // vin/plate/engine/kataShitei/user など既存フィールドを維持
    id,
    name, match, maker: $("dbfMaker").value,
    faults: lines("dbfFaults"),
    specs: lines("dbfSpecs").map(l => {
      const i = l.search(/[:：]/);
      return i > 0 ? { k: l.slice(0, i).trim(), v: l.slice(i + 1).trim() } : { k: l, v: "" };
    }).filter(s => s.k),
    notes: $("dbfNotes").value.trim(),
    manual: true,   // 手動編集=正データ。AI/内蔵推定で上書きさせない
    updatedAt: Date.now(),
  };
  const i = CUSTOM_DB.findIndex(x => x.id === rec.id);
  if (i >= 0) CUSTOM_DB[i] = rec; else CUSTOM_DB.unshift(rec);
  saveCustomDB(); if (window.Cloud) window.Cloud.pushVehicle(rec); toggle("dbFormSec", false); renderDBList();
});

/* エクスポート / インポート */
$("btnDbExport").addEventListener("click", () => {
  const data = { version: 1, exportedAt: new Date().toISOString(), vehicles: mergedDB() };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "vehicles-" + new Date().toISOString().slice(0, 10) + ".json";
  a.click(); URL.revokeObjectURL(a.href);
});
$("btnDbImport").addEventListener("click", () => $("dbImportIn").click());
$("dbImportIn").addEventListener("change", async e => {
  const file = e.target.files[0]; if (!file) return;
  e.target.value = "";
  try {
    const j = JSON.parse(await file.text());
    const list = j.vehicles || (Array.isArray(j) ? j : null);
    if (!list) throw new Error("vehicles配列が見つかりません");
    let n = 0;
    for (const v of list) {
      if (!v.name || !v.match) continue;
      try { new RegExp(v.match); } catch (err) { continue; }
      const rec = { id: v.id || ("c" + Date.now() + "_" + n), name: v.name, match: v.match,
        maker: v.maker || "other", faults: v.faults || [],
        specs: Array.isArray(v.specs) ? v.specs.filter(s => s && s.k) : [], notes: v.notes || "" };
      const i = CUSTOM_DB.findIndex(x => x.name === rec.name);
      if (i >= 0) CUSTOM_DB[i] = { ...rec, id: CUSTOM_DB[i].id }; else CUSTOM_DB.push(rec);
      n++;
    }
    saveCustomDB(); renderDBList();
    uiAlert(n + " 件の車種をインポートしました（カスタムDBに保存）。");
  } catch (err) { uiAlert("インポート失敗: " + err.message); }
});

/* =========================================================
   設定
   ========================================================= */
$("btnClearHist").addEventListener("click", async () => {
  if (!isManager()) { uiAlert("この操作は管理者のみ行えます。"); return; }
  const cloudOn = !!(window.Cloud && window.Cloud.active);
  if (!confirm("スキャン履歴をすべて削除しますか？" + (cloudOn ? "\n（クラウド・他の端末からも削除されます）" : ""))) return;
  localStorage.removeItem(LS.hist); renderHistory();
  // クラウドにも同期されている場合は、クラウド側も消す(これをしないと再ログイン時に復活する)。
  if (cloudOn) { try { await window.Cloud.clearCloudHistory(); } catch (e) {} }
});
$("btnClearCustom").addEventListener("click", async () => {
  if (!isManager()) { uiAlert("この操作は管理者のみ行えます。"); return; }
  const cloudOn = !!(window.Cloud && window.Cloud.active);
  if (!confirm("カスタム車種DBをすべて削除しますか？（内蔵DBは残ります）" + (cloudOn ? "\n（クラウド・他の端末からも削除されます）" : ""))) return;
  CUSTOM_DB = []; saveCustomDB(); renderDBList();
  if (cloudOn) { try { await window.Cloud.clearCloudVehicles(); } catch (e) {} }
});
/* DB内蔵データの全消去: 内蔵・カスタム・学習(諸元/定番故障)をすべて削除(履歴は残す) */
$("btnClearDb").addEventListener("click", () => {
  if (!isManager()) { uiAlert("この操作は管理者のみ行えます。"); return; }
  if (!confirm("DB内蔵データを全消去します。\n・内蔵車種DB\n・カスタムDB\n・AIが学習した諸元/定番故障\nをすべて削除します（スキャン履歴は残ります）。よろしいですか？")) return;
  localStorage.setItem("ss_dbcleared", "1");
  localStorage.removeItem(LS.custom);
  localStorage.removeItem("ss_learnedspecs");
  CUSTOM_DB = []; BUILTIN_DB = [];
  renderDBList();
  appVerDisplay().then(ver => setText("verNote", "メカノAI " + ver + " ／ DBデータを全消去しました。スキャンやAI調査で再び蓄積されます。"));
  uiAlert("DB内蔵データを全消去しました。");
});

/* =========================================================
   故障診断 (ダイアグコード検索 + 問診キーワード解析)
   ========================================================= */
let DTC_DB = { codes: [], fallback: [] };
let SYMPTOM_DB = [];
let GUIDE_DB = [];

let OIL_DB = null;   // HKS車種別オイル適合表(db/oil.json): 標準粘度・純正オイル量
let SPECS_DB = null; // メーカー公式の定期点検整備基準(db/specs.json): 型式別の正式値
let WHEEL_DB = null; // 大型車ホイールナット締付トルク(db/wheel_torque.json): 全日本トラック協会の基準表(数値のみ)
async function loadDiagDB() {
  try { DTC_DB = await (await fetch("db/dtc.json")).json(); } catch (e) {}
  try { SYMPTOM_DB = (await (await fetch("db/symptoms.json")).json()).symptoms || []; } catch (e) {}
  try { GUIDE_DB = (await (await fetch("db/guides.json")).json()).guides || []; } catch (e) {}
  try { OIL_DB = await (await fetch("db/oil.json")).json(); } catch (e) {}
  try { SPECS_DB = (await (await fetch("db/specs.json")).json()).specs || []; } catch (e) {}
  try { WHEEL_DB = await (await fetch("db/wheel_torque.json")).json(); } catch (e) {}
}
/* 公式整備基準(specs.json)から、この車両の型式に一致する正式値を返す。型式は "2KG-CVR60C" のように
   排出ガス記号が前置される場合があるので、コアコード(CVR60C)を含むかで一致させる。 */
function officialSpecsLookup(d) {
  d = d || current; if (!SPECS_DB || !d) return null;
  const norm = s => String(s || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  const type = norm(d.type);          // 例: 2KGCVR60C
  const eng = norm(d.engine);         // 例: 6NX1
  if (!type && !eng) return null;
  // 型式一致(コアコードを含む)を最優先。無ければ原動機型式一致で候補提示。
  let hit = SPECS_DB.find(s => { const m = norm(s.model); return m && type && type.indexOf(m) >= 0; });
  return hit || null;
}
/* 公式整備基準を、メカ君プロンプトに差し込む厳守ブロックとして整形。該当が無ければ空文字。 */
function officialSpecsText() {
  const s = officialSpecsLookup();
  if (!s || !s.items) return "";
  const lines = Object.keys(s.items).map(k => "・" + k + ": " + s.items[k]);
  return [
    "【メーカー公式・整備基準(最優先で使用)】次は " + (s.name || "") + " " + s.model + "(" + (s.engine || "") + ") のメーカー公式値。",
    "オイル量・冷却水量・締付トルク・バルブクリアランス・タイヤ空気圧・各種基準値は、以下の公式値をそのまま用いること(AIの推定値で上書きしない)。該当項目が下記に無い場合のみ推定・検索で補う。",
    ...lines
  ].join("\n");
}
/* HKSオイル適合表(db/oil.json)は「車種×エンジン×年式」ごとに行が分かれ、ターボ/NA・年式・ハイブリッドで
   オイル量や粘度が変わる。車検証の原動機型式は短い(例: KF)ためエンジンだけでは1行に絞れないので、
   ①車両型式(コア)・車台番号先頭で同じ車種の行を集め → ②原動機型式で絞り → ③初度登録年月で絞った「全候補」を返す。 */
let OIL_TOKEN_IDX = null;
function oilTokenIndex() {
  if (OIL_TOKEN_IDX || !OIL_DB) return OIL_TOKEN_IDX;
  const idx = new Map();
  OIL_DB.rows.forEach((r, i) => {
    if (/Viscosity|粘度/.test(String(r[5] || ""))) return;   // 見出し行
    // 型式は「S321G,S331G」「LA650S.LA660S」「CBA-L275S」など。区切って各コード(排出ガス記号を除いた形も)で引けるようにする
    String(r[2] || "").toUpperCase().split(/[,.､、，\s/／()（）]+/).forEach(t => {
      t = t.replace(/[^0-9A-Z-]/g, ""); if (!t) return;
      new Set([t.replace(/-/g, ""), t.slice(t.lastIndexOf("-") + 1)]).forEach(k => {
        if (k.length < 3) return;
        if (!idx.has(k)) idx.set(k, new Set());
        idx.get(k).add(i);
      });
    });
  });
  OIL_TOKEN_IDX = idx;
  return idx;
}
/* 年式欄「07/9～10/12」「19/7～」「26/03-」→ [開始yyyymm, 終了yyyymm(空=継続中)]。読めなければ null */
function oilYearRange(y) {
  const m = String(y || "").match(/^\s*(\d{2})\/(\d{1,2})\s*[～~\-－]\s*(?:(\d{2})\/(\d{1,2}))?\s*$/); if (!m) return null;
  const Y = n => (n > 50 ? 1900 : 2000) + n;
  return [Y(+m[1]) * 100 + +m[2], m[3] ? Y(+m[3]) * 100 + +m[4] : 999999];
}
function hksOilCandidates(d) {
  d = d || current; if (!OIL_DB || !d) return [];
  const rows = OIL_DB.rows;
  const normE = s => String(s || "").toUpperCase().replace(/[（(].*$/, "").replace(/[^0-9A-Z-]/g, "");
  const eng = normE(d.engine).replace(/-/g, "");
  const engOK = i => { if (!eng) return true; const a = normE(rows[i][3]).replace(/-/g, ""); return !!a && (a === eng || a.startsWith(eng) || eng.startsWith(a)); };
  const toks = new Set();
  const t = String(d.type || "").toUpperCase();
  if (t) { toks.add(t.replace(/[^0-9A-Z]/g, "")); t.split("-").slice(1).forEach(s => toks.add(s.replace(/[^0-9A-Z]/g, ""))); }
  const vp = (typeof vinPrefix === "function") ? vinPrefix(d.vin) : ""; if (vp) toks.add(String(vp).toUpperCase().replace(/[^0-9A-Z]/g, ""));
  const idx = oilTokenIndex(), hit = new Set();
  toks.forEach(k => { if (k && idx.has(k)) idx.get(k).forEach(i => hit.add(i)); });
  let cand = [...hit];
  if (cand.length) {
    const byEng = cand.filter(engOK); if (byEng.length) cand = byEng;   // 原動機型式が合う行があればそれに絞る(無ければ車種の全行)
    const fr = d.firstReg, ym = fr && fr.year && fr.month ? fr.year * 100 + fr.month : 0;
    if (ym) { const byYear = cand.filter(i => { const r = oilYearRange(rows[i][4]); return !r || (ym >= r[0] && ym <= r[1]); }); if (byYear.length) cand = byYear; }
  } else if (eng) {
    // 車種を特定できない時は従来どおり原動機型式だけで1行(別車種の行が混ざるので絞り込まない)
    const be = OIL_DB.byEngine || {}; let i0 = null;
    const key = normE(d.engine);
    if (be[key]) i0 = be[key][0];
    else for (const k in be) { const a = k.replace(/-/g, ""); if (a === eng || a.startsWith(eng) || eng.startsWith(a)) { i0 = be[k][0]; break; } }
    if (i0 != null) cand = [i0];
  }
  return cand.map(i => { const r = rows[i]; return { name: r[1], model: r[2], engine: r[3], year: r[4], visc: r[5], oil: r[6], oilFilter: r[7] }; });
}
/* 変種の見出し(ターボ/NA/HV/SC + 原動機型式)。同じ見出しが並ぶ時は年式→型式表記の順に足して区別する。
   それでも区別できなければ null(見出し無しで併記) */
function hksVariantLabels(groups, all) {
  const code = r => String(r.engine || "").replace(/[（(].*$/, "").trim();
  const codes = new Set(all.map(code));
  // 表に(TURBO)の記載が無くても、同じ車種に「KF-VE」と「KF-VET」があれば末尾Tの方をターボとみなす
  const tag = r => /TURBO|TUBBO|ターボ/i.test(r.engine) || (/T$/i.test(code(r)) && codes.has(code(r).slice(0, -1))) ? "ターボ" : /SUPERCHARGER/i.test(r.engine) ? "SC" : /HYBRID/i.test(r.engine) ? "HV" : "";
  const turboAny = all.some(r => tag(r) === "ターボ");
  const one = r => [tag(r) || (turboAny ? "NA" : ""), code(r)].filter(Boolean).join(" ");
  const yr = s => String(s || "").replace(/(\d{2})\/(\d{1,2})/g, "$1年$2月").replace(/[~\-－]/g, "～");
  const uniq = a => [...new Set(a.filter(Boolean))];
  const dup = a => new Set(a).size < a.length;
  const addIf = (lbl, f) => { const ex = groups.map(f); return new Set(ex).size > 1 ? lbl.map((l, i) => [l, ex[i]].filter(Boolean).join(" ")) : lbl; };
  const clean = s => String(s || "").replace(/[/／:：〔〕]/g, "・");   // 表示の区切り(／ → 改行)や見出し記号と衝突させない
  let lbl = groups.map(g => uniq(g.map(one)).map(clean).join("・"));
  if (dup(lbl)) lbl = addIf(lbl, g => uniq(g.map(r => yr(r.year))).join("・"));
  if (dup(lbl)) lbl = addIf(lbl, g => uniq(g.map(r => clean(r.model))).join("・"));
  return dup(lbl) ? null : lbl;
}
/* HKSの値を諸元行に変換(エンジンオイル量・推奨オイル粘度)。
   変種が無ければ従来どおり1行。ターボ/NA・年式などで量や粘度が違う時だけ、同じ諸元セル内に変種ごとの行を足す
   (レイアウトは変えず、値の行数が増えるだけ。「／」が表示上の改行になる)。 */
function hksOilSpecs(d) {
  const cand = hksOilCandidates(d); if (!cand.length) return [];
  const group = (list, keyOf) => { const m = new Map(); list.forEach(r => { const k = keyOf(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }); return [...m.values()].slice(0, 4); };   // 多すぎる時は4変種まで
  const out = [];
  const qty = r => [r.oil ? r.oil + "L（オイルのみ）" : "", r.oilFilter ? r.oilFilter + "L（エレメント交換時）" : ""].filter(Boolean);
  const qg = group(cand.filter(r => r.oil || r.oilFilter), r => r.oil + "|" + r.oilFilter);
  if (qg.length === 1) out.push({ k: "エンジンオイル量", v: qty(qg[0][0]).join(" ／ ") });
  else if (qg.length > 1) { const lb = hksVariantLabels(qg, cand); out.push({ k: "エンジンオイル量", v: qg.map((g, i) => (lb ? "〔" + lb[i] + "〕" : "") + qty(g[0]).join(" ／ ")).join(lb ? " ／ " : " ／ または ／ ") }); }
  const vg = group(cand.filter(r => r.visc), r => r.visc);
  if (vg.length === 1) out.push({ k: "推奨オイル粘度", v: vg[0][0].visc });
  else if (vg.length > 1) { const lb = hksVariantLabels(vg, cand); out.push({ k: "推奨オイル粘度", v: lb ? vg.map((g, i) => "〔" + lb[i] + "〕" + g[0].visc).join(" ／ ") : vg.map(g => g[0].visc).join(" または ") }); }
  return out;
}
/* AI/学習の諸元に、HKSの油量・粘度を上書き反映(ユーザー手動確定は尊重して上書きしない) */
function withHksOil(specs, d) {
  const hs = hksOilSpecs(d); if (!hs.length) return specs;
  const out = (specs || []).slice();
  hs.forEach(h => {
    const c = canonSpecKey(h.k);
    const i = out.findIndex(s => canonSpecKey(s.k) === c);
    if (i >= 0) { if (!out[i].manual) out[i] = { k: out[i].k, v: h.v, hks: true }; }
    else out.push({ k: h.k, v: h.v, hks: true });
  });
  return out;
}

/* ===== 大型車のホイールナット締付トルク(全日本トラック協会の基準表 db/wheel_torque.json) =====
   表は「メーカー × 車型記号(型式の先頭)」で規定されるので、メーカーと型式で照合する。
   同じ車型記号にJIS/ISOなど複数のホイール種類が載っている場合は、種類ごとに〔〕見出しで併記する(穴数は現物で判別できる)。 */
/* 大型4社のメーカー(isuzu/hino/fuso/ud)を判定。渡されたヒント > 履歴/学習のメーカー > 車種名 の順 */
function heavyMaker(d, hint) {
  d = d || current || {};
  const norm = m => { m = String(m || "").toLowerCase(); return TRUCK_MAKERS.has(m) ? m : ""; };
  let mk = norm(hint) || norm(d.maker);
  if (!mk) { const he = findHistEntry(getHistory(), d) || {}, ln = getLearned(vehicleKey(d)) || {}; mk = norm(he.maker) || norm(ln.maker); }
  if (!mk) {
    let nm = String(d.model || ""); try { nm += " " + (currentVehicleFacts().model || ""); } catch (e) {}
    if (/いすゞ|isuzu|フォワード|ギガ/i.test(nm)) mk = "isuzu";
    else if (/日野|hino|レンジャー|プロフィア|スカニア/i.test(nm)) mk = "hino";
    else if (/ふそう|fuso|ファイター|スーパーグレート/i.test(nm)) mk = "fuso";
    else if (/UDトラックス|UD\s?Trucks|日産ディーゼル|コンドル|クオン|ビッグサム/i.test(nm)) mk = "ud";
  }
  // メーカーが確定できない時は何も出さない(FS*/FR*などの車型記号は各社で重複し、乗用車の型式とも被るため、推測で当てない)
  return mk;
}
/* この車両に当てはまる基準表の行を、ホイール種類ごとの {wheel, nm} で返す(無ければ空) */
function heavyWheelTorqueRows(d, hint) {
  d = d || current; if (!WHEEL_DB || !Array.isArray(WHEEL_DB.rows) || !d) return [];
  const mk = heavyMaker(d, hint); if (!mk) return [];
  // 型式は排出ガス記号を除いた部分(例 2RG-FRR90S2 → FRR90S2)。無ければ車台番号の先頭で照合
  const t = String(d.type || "").toUpperCase().replace(/[^0-9A-Z-]/g, "");
  const core = t ? t.slice(t.lastIndexOf("-") + 1) : "";
  const vp = (typeof vinPrefix === "function") ? String(vinPrefix(d.vin)).toUpperCase().replace(/[^0-9A-Z]/g, "") : "";
  for (const tk of [core, vp]) {
    if (!tk) continue;
    const hit = WHEEL_DB.rows.filter(r => r.maker === mk && r.prefix.some(p => tk.startsWith(p)));
    if (hit.length) {
      const seen = new Set();
      return hit.filter(r => { const k = r.wheel + "|" + r.nm; if (seen.has(k)) return false; seen.add(k); return true; }).map(r => ({ wheel: r.wheel, nm: r.nm }));
    }
  }
  return [];
}
function heavyWheelTorqueSpec(d, hint) {
  const rows = heavyWheelTorqueRows(d, hint); if (!rows.length) return null;
  const v = rows.length === 1
    ? rows[0].nm + " N·m（" + rows[0].wheel + "）"
    : rows.map(r => "〔" + r.wheel + "〕" + r.nm + " N·m").join(" ／ ");
  return { k: "ホイールナット締付トルク", v };
}
/* 諸元にホイールナット締付トルクの基準表の値を反映(手動確定=緑の値は尊重して上書きしない。項目が無ければ追加) */
function withHeavyTorque(specs, d, hint) {
  const h = heavyWheelTorqueSpec(d, hint); if (!h) return specs;
  const out = (specs || []).slice();
  const c = canonSpecKey(h.k);
  const i = out.findIndex(s => canonSpecKey(s.k) === c);
  if (i >= 0) { if (!out[i].manual) out[i] = h; }
  else out.push(h);
  return out;
}

/* DTCコード/症状に対応する点検手引書を探す */
function findGuidesForCode(code) {
  return GUIDE_DB.filter(g => (g.codes || []).some(p => code.startsWith(p)));
}
function findGuidesForSymptom(s) {
  const hay = s.name + " " + (s.kw || []).join(" ");
  return GUIDE_DB.filter(g => (g.kw || []).some(k => hay.includes(k)));
}

/* 手引書を折りたたみ(details)で生成 */
function guideDetails(g) {
  const det = document.createElement("details"); det.className = "guide";
  const sum = document.createElement("summary");
  sum.textContent = "📖 点検手引書: " + g.title;
  det.appendChild(sum);
  const body = document.createElement("div"); body.className = "guide-body";

  const addPart = (label, el) => {
    const h = document.createElement("div"); h.className = "guide-h"; h.textContent = label;
    body.append(h, el);
  };
  if ((g.tools || []).length) {
    const p = document.createElement("div"); p.className = "guide-tools"; p.textContent = g.tools.join(" / ");
    addPart("準備する物", p);
  }
  if ((g.steps || []).length) {
    const ol = document.createElement("ol"); ol.className = "guide-steps";
    g.steps.forEach(s => { const li = document.createElement("li"); li.textContent = s; ol.appendChild(li); });
    addPart("点検手順（この順序で）", ol);
  }
  if ((g.judge || []).length) addPart("判定の目安", ulFlat(g.judge, true));
  if ((g.cautions || []).length) {
    const ul = ulFlat(g.cautions, false); ul.classList.add("guide-caution");
    addPart("⚠ 注意", ul);
  }
  det.appendChild(body);
  return det;
}

/* テキストからDTCコードを抽出 (P0401, P0401-00, ｐ０４０１ 等に対応) */
function extractDTCs(text) {
  const norm = zen2han(text).toUpperCase()
    .replace(/[PCBU]\s*([0-9A-FO]{4})/g, (m, d) => m[0] + d) // "P 0401"対策
    .replace(/([PCBU])([O])/g, "$10"); // OCRのO→0誤読(先頭桁)
  const found = norm.match(/\b[PCBU][0-9][0-9A-F]{3}\b/g) || [];
  // 大型車(J1939)の SPN。"SPN3251" "SPN 3251" "SPN3251 FMI3" のどれでも拾う。
  // FMI番号は不具合の種類を表すだけで、引くページはSPNごとに1つなので、ここではSPN番号だけ取る。
  const spn = [...norm.matchAll(/\bSPN\s*([0-9]{1,6})\b/g)].map(m => "SPN " + m[1]);
  return [...new Set(found.concat(spn))];
}

function lookupDTC(code) {
  const hit = DTC_DB.codes.find(c => c.code.split(",").map(s => s.trim()).includes(code) || c.code === code);
  if (hit) return { ...hit, code, exact: true };
  // 基幹コード参照 (P0301-P0312 → P0300 / P0202-08 → P0201 / C0205等 → C0200)
  const base = DTC_DB.codes.find(c =>
    (code >= "P0301" && code <= "P0312" && c.code === "P0300") ||
    (code >= "P0202" && code <= "P0208" && c.code === "P0201") ||
    (/^C02(05|10|15)$/.test(code) && c.code === "C0200"));
  if (base) return { ...base, code, exact: true, baseNote: "（" + base.code.split(" ")[0].split(",")[0] + " 系列）" };
  // 系統フォールバック
  const fb = (DTC_DB.fallback || []).filter(f => code.startsWith(f.prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  return { code, exact: false, name: fb ? "系統: " + fb.sys : "不明なコード", causes: [], checks: ["車種別資料・FAINESで正式定義を確認", "下の検索リンクで事例を調査"] };
}

/* 問診テキストを症状辞書と照合 */
function matchSymptoms(text) {
  const results = [];
  for (const s of SYMPTOM_DB) {
    const hits = s.kw.filter(k => text.includes(k));
    if (hits.length) results.push({ ...s, hits, score: hits.length });
  }
  return results.sort((a, b) => b.score - a.score);
}

/* スキャン済み車両の持病と問診の突き合わせ */
function matchVehicleFaults(text, dtcs) {
  if (!current.type) return null;
  const code = current.type.includes("-") ? current.type.split("-")[1] : current.type;
  const v = findVehicle(code);
  if (!v) return null;
  const tokens = text.split(/[\s、。,．・\n]+/).filter(t => t.length >= 2);
  const matched = (v.faults || []).filter(f => tokens.some(t => f.includes(t)));
  return { vehicle: v, matched, all: v.faults || [] };
}

async function runDiag() {
  const text = $("diagText").value.trim();
  if (!text) { $("diagResults").innerHTML = '<div class="empty">コードまたは症状を入力してください。</div>'; return; }
  diagGuideCache = {}; inspectPaneReg = []; currentDiagRec = null;   // 新しい診断: 事前生成キャッシュをリセット
  const dtcs = extractDTCs(text);
  const symptoms = matchSymptoms(text);
  const vf = matchVehicleFaults(text, dtcs);
  renderDiagResults(dtcs, symptoms, vf, text);
  await runDiagAI(text); // 解析と同時にAI思考を自動実行(ボタンの処理中表示が完了まで持続)
}
function updateDiagVehicleHint() {
  $("diagVehicleHint").textContent = (current && current.type)
    ? "🚚 スキャン済み車両: " + current.type + " — 検索リンクと持病照合に反映されます"
    : "車検証をスキャンしておくと、車種固有の持病との照合・型式付き事例検索ができます";
}
$("btnDiagRun").addEventListener("click", async () => {
  stopFieldMic();
  // 写真・動画の添付があればメディアAI解析、無ければ従来のコード/問診解析
  if (diagAttachments.length) { await diagMediaAnalyze(); return; }
  const btn = $("btnDiagRun"); setBtnLoading(btn, true, "メカ君が考え中…");
  try { await runDiag(); } finally { setBtnLoading(btn, false); }
});
$("btnDiagClear").addEventListener("click", () => {
  stopFieldMic();   // 音声入力中ならクリアで確実に停止
  cancelAI();   // 考え中のメカ君を中断
  $("diagText").value = ""; autoGrow($("diagText")); $("diagResults").innerHTML = "";
  toggle("diagVideoStatus", false);
  clearDiagAttachments();
});

function diagSection(tagClass, tagText, title) {
  const sec = document.createElement("section");
  const h2 = document.createElement("h2");
  const tag = document.createElement("span"); tag.className = "tag" + (tagClass ? " " + tagClass : ""); tag.textContent = tagText;
  h2.append(tag, title);
  const body = document.createElement("div"); body.className = "sec-body";
  sec.append(h2, body);
  return { sec, body };
}
function ulFlat(items, chk) {
  const ul = document.createElement("ul"); ul.className = "flat";
  items.forEach(t => { const li = document.createElement("li"); if (chk) li.className = "chk"; li.textContent = t; ul.appendChild(li); });
  return ul;
}
function searchLink(q, label) {
  const a = document.createElement("a"); a.className = "linkbtn";
  a.href = "https://www.google.com/search?q=" + encodeURIComponent(q);
  a.target = "_blank"; a.rel = "noopener";
  a.append(label);
  const arr = document.createElement("span"); arr.className = "arr"; arr.textContent = "↗";
  a.appendChild(arr);
  return a;
}

function renderDiagResults(dtcs, symptoms, vf, text) {
  const box = $("diagResults"); box.innerHTML = "";
  const typeQ = current.type ? current.type + " " : "";

  if (!dtcs.length && !symptoms.length) {
    if (aiOK() && isImportCar(text)) return;   // 輸入車の独自番号は表に無い。このあと出るメカ君の見解が答える
    box.innerHTML = '<div class="empty">該当するコード・症状が見つかりませんでした。<br>症状は「白煙」「異音」「始動不良」のような言葉を含めると拾いやすくなります。</div>';
    return;
  }

  // DTC結果
  for (const code of dtcs) {
    const d = lookupDTC(code);
    const { sec, body } = diagSection("al", code, d.name + (d.baseNote || ""));
    if (d.causes && d.causes.length) {
      const h = document.createElement("div"); h.className = "hint"; h.textContent = "考えられる原因:";
      body.append(h, ulFlat(d.causes, false));
    }
    if (d.checks && d.checks.length) {
      const h = document.createElement("div"); h.className = "hint"; h.style.marginTop = "10px"; h.textContent = "確認手順:";
      body.append(h, ulFlat(d.checks, true));
    }
    if (!d.exact && aiOK() && !(typeof isDemo === "function" && isDemo())) {   // デモの回答例には意味の欄が無い
      const h = document.createElement("div"); h.className = "hint"; h.style.marginTop = "10px";
      h.textContent = "内蔵の表に無いコードです。意味と確かめる順番は、上の「メカ君の見解」の『コードの意味（未確認）』に出ます。";
      body.append(h);
    }
    findGuidesForCode(code).forEach(g => body.appendChild(guideDetails(g)));
    sec.appendChild(searchLink(typeQ + code + " 原因 修理", "「" + (typeQ ? current.type + "＋" : "") + code + "」で事例検索"));
    box.appendChild(sec);
  }

  // 問診マッチ結果
  for (const s of symptoms.slice(0, 5)) {
    const { sec, body } = diagSection("cy", "症状", s.name + "（キーワード: " + s.hits.join("・") + "）");
    if (s.causes.length) {
      const h = document.createElement("div"); h.className = "hint"; h.textContent = "考えられる原因:";
      body.append(h, ulFlat(s.causes, false));
    }
    if (s.checks.length) {
      const h = document.createElement("div"); h.className = "hint"; h.style.marginTop = "10px"; h.textContent = "切り分け・確認:";
      body.append(h, ulFlat(s.checks, true));
    }
    findGuidesForSymptom(s).forEach(g => body.appendChild(guideDetails(g)));
    if (current.type) sec.appendChild(searchLink(current.type + " " + s.hits[0] + " 原因", "「" + current.type + "＋" + s.hits[0] + "」で事例検索"));
    box.appendChild(sec);
  }

  // 車種固有の持病との突き合わせ
  if (vf && vf.all.length) {
    const { sec, body } = diagSection("", "車種", vf.vehicle.name + " の持病と照合");
    if (vf.matched.length) {
      const h = document.createElement("div"); h.className = "hint"; h.textContent = "⚠ 問診内容と一致する持病:";
      body.append(h, ulFlat(vf.matched, false));
    } else {
      const h = document.createElement("div"); h.className = "hint"; h.textContent = "直接一致なし。参考: この車種の定番故障:";
      body.append(h, ulFlat(vf.all, false));
    }
    box.appendChild(sec);
  }
  box.scrollIntoView({ behavior: "smooth" });
}

/* =========================================================
   AI相談 (Gemini API 無料枠 / 任意設定)
   ========================================================= */
/* モード別モデル候補 (上から順に試行。無料枠上限・未提供時は次へフォールバック) */
const GEMINI_MODELS = {
  // 先頭のGoogle公式『-latest』別名は常に最新版を指す → 新バージョンが出れば自動で移行。
  // 別名が未提供/未対応(404)の環境では、以降の固定版へ自動フォールバックする(壊れない)。
  // 現行3系を優先(2.5系は新規プロジェクトで404のため後方に)。先頭の-latestは自動で最新へ。
  flash: ["gemini-flash-latest", "gemini-3-flash-preview", "gemini-flash-lite-latest", "gemini-2.5-flash"],
  pro: ["gemini-pro-latest", "gemini-flash-latest", "gemini-3-flash-preview", "gemini-flash-lite-latest", "gemini-2.5-flash"]
};
/* AI結果キャッシュ: 同じ問い合わせは再消費しない(無料枠節約) */
function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); }
function aiCacheGet(k) { try { return (JSON.parse(localStorage.getItem("ss_aicache") || "{}"))[k] || null; } catch (e) { return null; } }
function aiCacheSet(k, v) {
  try {
    const c = JSON.parse(localStorage.getItem("ss_aicache") || "{}");
    c[k] = v; const ks = Object.keys(c);
    while (ks.length > 150) delete c[ks.shift()];
    localStorage.setItem("ss_aicache", JSON.stringify(c));
  } catch (e) {}
}
function getAiMode() { return localStorage.getItem(LS.aimode) === "pro" ? "pro" : "flash"; }
/* 1回のAI呼び出しに待てる上限(ミリ秒)。検索(裏取り)やProは長めに取る。 */
function aiWaitMs(mode, search) { return search ? 60000 : (mode === "pro" ? 45000 : 30000); }
/* 時間制限つきfetch。利用者の「クリア」(aiAbort)と時間切れを区別する。 */
function aiFetch(url, init, ms) {
  const ctl = new AbortController();
  let timedOut = false;
  const to = setTimeout(() => { timedOut = true; ctl.abort(); }, ms);
  const onAbort = () => ctl.abort();
  const sig = aiAbort && aiAbort.signal;
  if (sig) sig.addEventListener("abort", onAbort);
  const done = () => { clearTimeout(to); if (sig) sig.removeEventListener("abort", onAbort); };
  return fetch(url, Object.assign({}, init, { signal: ctl.signal }))
    .then(r => { done(); return r; })
    .catch(e => { done(); if (timedOut) throw new Error("__timeout__"); throw e; });
}
/* 時間制限つきの待ち受け(サーバー経由の呼び出し用)。中身は走り続けるが、画面は待たない。 */
function aiRace(p, ms) {
  let t = null;
  return Promise.race([
    p.then(v => { clearTimeout(t); return v; }, e => { clearTimeout(t); throw e; }),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error("__timeout__")), ms); }),
  ]);
}
/* 使えないモデルを覚えておく(この端末)。
   Googleの「最新Flash」は過負荷で無反応になることがあり、毎回それを先頭で掴むと
   そのたびに数十秒を捨てることになる。ダメだったモデルは15分外し、
   最後に成功したモデルを先頭に回す。 */
const MODEL_BAD_MS = 15 * 60e3;
function modelHealth() { try { return JSON.parse(localStorage.getItem("ss_modelhealth") || "{}"); } catch (e) { return {}; } }
function noteModelBad(m) {
  if (!m) return;
  const h = modelHealth(); h.bad = h.bad || {}; h.good = h.good || {}; h.bad[m] = Date.now();
  Object.keys(h.good).forEach(k => { if (h.good[k] === m) delete h.good[k]; });
  try { localStorage.setItem("ss_modelhealth", JSON.stringify(h)); } catch (e) {}
}
function noteModelGood(m, mode) {
  if (!m) return;
  const h = modelHealth(); h.bad = h.bad || {}; h.good = h.good || {};
  delete h.bad[m]; h.good[mode === "pro" ? "pro" : "flash"] = m;
  try { localStorage.setItem("ss_modelhealth", JSON.stringify(h)); } catch (e) {}
}
/* 1回あたりの待ち時間。いつも使えているモデルは長めに待ち、
   素性の分からないモデルは20秒で見切る(死んでいるモデルに45秒使わない)。 */
function aiTryMs(model, mode, base) {
  const good = (modelHealth().good || {})[mode === "pro" ? "pro" : "flash"];
  return (model && model === good) ? base : Math.min(base, 20000);
}
/* 試す順: 直近ダメだったモデルを外し、そのモードで最後に成功したモデルを先頭へ。 */
function modelOrder(models, mode) {
  const h = modelHealth(), bad = h.bad || {}, now = Date.now();
  const ok = (models || []).filter(m => !(bad[m] && now - bad[m] < MODEL_BAD_MS));
  const list = (ok.length ? ok : (models || [])).slice();   // 全部ダメ印なら元の順で試す
  const good = (h.good || {})[mode === "pro" ? "pro" : "flash"];
  const i = list.indexOf(good);
  if (i > 0) { list.splice(i, 1); list.unshift(good); }
  return list;
}
/* 契約店舗(自分の鍵なし)の実効AIモード: 契約プランに合わせてProの利用可否を上限管理。
   NAプランはProを使わせない(標準Flash)。ターボ/ツインターボはProのまま。トライアル中も“選んだプラン”準拠。 */
function capModeByPlan(mode) {
  const c = window.Cloud;
  // 店舗にログイン中はプラン準拠を厳守。NA(無料)プランはProを使わせない=標準Flash。
  // 契約が一時的に未確定/期限切れでも、端末に残った個人キーでProに“抜ける”のを防ぐ。
  const loggedIn = !!(c && typeof c.isLoggedIn === "function" && c.isLoggedIn());
  if (loggedIn && typeof c.aiPaidOn === "function" && !c.aiPaidOn()) return "flash";
  return mode;
}
/* 契約店舗か(plan有効)。契約店舗は端末に個人キーが残っていてもプラン準拠のサーバー経路を最優先する。
   ← これが無いと、開発端末等に個人APIキーが残っていると個人利用経路(モード切替Pro)に流れ、
     NAプランなのに「高精度Pro」で解析されてしまう(プランゲート迂回)。 */
function contractAi() {
  return !!(window.Cloud && typeof window.Cloud.aiReady === "function" && window.Cloud.aiReady());
}
/* iOS(iPhone/iPad)判定。iOS Safariはfetchのストリーミング応答を最初のチャンクで打ち切ることがあり、
   SSEストリームだと「見解が1文字」になる不具合がある。iOSではストリーミングを使わず一括取得にする。 */
function isIOS() {
  const ua = navigator.userAgent || "";
  return /iP(hone|ad|od)/.test(ua) || (/Macintosh/.test(ua) && typeof document !== "undefined" && "ontouchend" in document);
}
/* モバイル(iOS/Android)。アプリ内ブラウザ等でfetchストリームが途中で切れるため、個人キーは一括取得に切替える */
function isMobile() { return isIOS() || /Android/i.test(navigator.userAgent || ""); }
/* 写真・動画解析のモード: プラン準拠。NA=標準Flash / ターボ・ツインターボ=高精度Pro(思考あり)。 */
function mediaModeByPlan() {
  return (window.Cloud && typeof window.Cloud.aiPaidOn === "function" && window.Cloud.aiPaidOn()) ? "pro" : "flash";
}
/* 写真・動画解析の思考量: Pro(有料プラン)は精度重視で多め、NA(Flash)は最小で高速。opts優先。 */
function mediaThinking(opts, media) {
  if (opts && typeof opts.thinkingBudget === "number") return opts.thinkingBudget;
  // 動画は思考を増やしても待ち時間がほぼ変わらない(実測)ので多めに取る。写真は抑えめで十分。
  if ((media || []).some(m => /video/.test(m.mimeType || ""))) return 2048;
  return mediaModeByPlan() === "pro" ? 1024 : 256;
}
function renderAiMode() {
  const mode = getAiMode();
  document.querySelectorAll(".mode-btn").forEach(b => b.classList.toggle("mode-active", b.dataset.mode === mode));
}
document.querySelectorAll(".mode-btn").forEach(b => b.addEventListener("click", () => {
  localStorage.setItem(LS.aimode, b.dataset.mode);
  renderAiMode();
}));

// 個人モードのバナー「APIキーの設定へ」→ キー設定を開いてスクロール
$("btnJumpKey") && $("btnJumpKey").addEventListener("click", () => {
  const f = $("secAiKeyFold"); if (f) f.open = true;
  const s = $("secAiKey"); if (s) s.scrollIntoView({ behavior: "smooth", block: "start" });
});
// バナー「OCR用APIキー設定」→ 文字読み取り(Cloud Vision)セクションを開いてスクロール
$("btnJumpVision") && $("btnJumpVision").addEventListener("click", () => {
  const sec = $("secVisionKey"); if (!sec) return;
  const d = sec.querySelector("details"); if (d) d.open = true;
  sec.scrollIntoView({ behavior: "smooth", block: "start" });
});

function renderGeminiStat() {
  const has = !!localStorage.getItem(LS.gemini);
  $("geminiStat").textContent = has
    ? "✓ 設定済み — 診断タブで「メカ君に相談」が使えます。空欄で保存すると解除。"
    : "未設定 — キーはこの端末のみに保存され、Google以外には送信されません。";
}
$("btnGeminiSave").addEventListener("click", () => {
  const v = $("geminiKey").value.trim();
  if (v) localStorage.setItem(LS.gemini, v); else localStorage.removeItem(LS.gemini);
  $("geminiKey").value = "";
  renderGeminiStat();
});

/* ---- FAINES(日整連 整備情報システム)連携 ----
   配線図・整備要領書・トルクの確認に使う。
   ★ID・パスワードはここから送るだけ。localStorageには一切持たせない。
     保存先はサーバーで暗号化され、戻ってくるのは「登録済みか」と伏せ字のIDだけ。
     失敗が続くとFAINES側(Drupalのflood制御)で一時的に入れなくなるので、
     試す操作は連打させない(サーバー側でも20秒の間隔を強制している)。 */
let fainesSt = null;
// FAINES連携は法人版(Works)だけ。個人版(Pocket)とデモ(getAppModeがpersonal)では出さず、サーバーも呼ばない
function fainesReady() { const c = window.Cloud || {}; return !!(getAppMode() !== "personal" && c.isLoggedIn && c.isLoggedIn() && c.tenantId && c.tenantId()); }
async function fainesCall(name, payload) {
  const c = window.Cloud || {};
  if (!fainesReady()) throw new Error("会社のクラウド同期にログインしてください。");
  return await c.callFn(name, Object.assign({ tid: c.tenantId() }, payload || {}));
}
function renderFainesStat() {
  const el = $("fainesStat"); if (!el) return;
  toggle("fainesShareRow", !!(fainesReady() && fainesSt && fainesSt.registered));   // 登録済みのときだけスイッチを出す
  if (!fainesReady()) { el.textContent = "会社のクラウド同期にログインすると登録できます。"; return; }
  const s = fainesSt;
  if (!s) { el.textContent = "確認中…"; return; }
  if (!s.registered) { el.textContent = "未登録 — 会員番号とパスワードを入れて保存してください。"; return; }
  let t = "✓ 登録済み（ID: " + (s.idMask || "****") + "）";
  if (s.lastOk === true) t += " — 接続OK";
  else if (s.lastOk === false) t += " — 接続できませんでした" + (s.lastWhy ? "（" + s.lastWhy + "）" : "");
  if (s.lastAt) { try { t += " / 最終確認 " + new Date(s.lastAt).toLocaleString("ja-JP"); } catch (e) {} }
  el.textContent = t;
  const sw = $("swFainesShare");
  if (sw) { sw.classList.toggle("on", !!s.share); sw.setAttribute("aria-checked", s.share ? "true" : "false"); }
}
async function loadFainesSt() {
  if (!fainesReady()) { renderFainesStat(); return; }
  try { const r = await fainesCall("fainesStatus"); fainesSt = (r && r.status) || { registered: false }; renderFainesStat(); }
  catch (e) { const el = $("fainesStat"); if (el) el.textContent = "状態を確認できませんでした: " + (e.message || e); }
}
/* 進行中のボタン表示をまとめて面倒を見る */
async function fainesBusy(btn, label, fn) {
  const b = typeof btn === "string" ? $(btn) : btn;
  const old = b ? b.textContent : "";
  if (b) { b.disabled = true; b.textContent = label; }
  try { return await fn(); } finally { if (b) { b.disabled = false; b.textContent = old; } }
}
$("btnFainesSave") && $("btnFainesSave").addEventListener("click", () => fainesBusy("btnFainesSave", "確認中…", async () => {
  const id = ($("fainesId").value || "").trim();
  const pw = $("fainesPass").value || "";
  if (!id || !pw) { uiAlert("会員番号とパスワードを入力してください。"); return; }
  const el = $("fainesStat"); if (el) el.textContent = "FAINESに接続して確かめています…";
  try {
    const r = await fainesCall("fainesSave", { loginId: id, password: pw });
    $("fainesPass").value = "";   // 画面に残さない
    fainesSt = (r && r.status) || null;
    renderFainesStat();
    if (r && r.tested && r.tested.ok) uiAlert("FAINESに接続できました。");
    else uiAlert("保存しましたが、ログインできませんでした。\n" + ((r && r.tested && r.tested.why) || "") + "\n\nIDとパスワードを確かめてください。");
  } catch (e) { renderFainesStat(); uiAlert("保存に失敗しました: " + (e.message || e)); }
}));
$("btnFainesTest") && $("btnFainesTest").addEventListener("click", () => fainesBusy("btnFainesTest", "試しています…", async () => {
  try {
    const r = await fainesCall("fainesTest");
    fainesSt = (r && r.status) || fainesSt;
    renderFainesStat();
    uiAlert(r && r.ok ? "FAINESに接続できました。" : ("ログインできませんでした。\n" + ((r && r.why) || "")));
  } catch (e) { uiAlert((e.message || e)); }
}));
$("btnFainesClear") && $("btnFainesClear").addEventListener("click", async () => {
  if (!await uiConfirm("FAINESのログイン情報を消します。よろしいですか？")) return;
  await fainesBusy("btnFainesClear", "消しています…", async () => {
    try { const r = await fainesCall("fainesClear"); fainesSt = (r && r.status) || { registered: false }; renderFainesStat(); }
    catch (e) { uiAlert("削除に失敗しました: " + (e.message || e)); }
  });
});
$("swFainesShare") && $("swFainesShare").addEventListener("click", async () => {
  const on = !(fainesSt && fainesSt.share);
  if (on && !await uiConfirm("自社のメンバーが、IDとパスワードを入れずにFAINESを開けるようにします。\n\nログインはメンバーのスマホから行います。メンバーが辞めたときは、FAINESのパスワードを変えて登録し直してください。\n\nONにしますか？")) return;
  await fainesBusy("swFainesShare", "", async () => {
    try {
      const r = await fainesCall("fainesShare", { on: on });
      fainesSt = (r && r.status) || fainesSt;
      fgStatus = undefined; fgTicket = null;   // 手形を取り直す(OFFにしたら手元の手形も捨てる)
      renderFainesStat();
    } catch (e) { uiAlert("切り替えに失敗しました: " + (e.message || e)); }
  });
});
/* セクションを開いたときに初めて状態を取る(起動毎に問い合わせない) */
(function () {
  const d = $("secFainesFold"); if (!d) return;
  d.addEventListener("toggle", () => { if (d.open) loadFainesSt(); });
})();

/* ---- Cloud Vision(高精度OCR)設定 ---- */
function renderVisionStat() {
  const has = !!localStorage.getItem("ss_visionkey");
  const on = localStorage.getItem("ss_usevision") === "1";
  $("useVision").checked = on;
  $("visionStat").textContent = has
    ? (on ? "✓ 高精度OCR(Cloud Vision)を使用中。" : "キー設定済み（OFF）。ONにすると有料OCRを使います。")
    : "未設定 — キーはこの端末のみに保存。OFFまたは未設定なら無料Tesseractを使います。";
}
$("btnVisionSave").addEventListener("click", () => {
  const v = $("visionKey").value.trim();
  if (v) localStorage.setItem("ss_visionkey", v); else localStorage.removeItem("ss_visionkey");
  $("visionKey").value = "";
  if (!localStorage.getItem("ss_visionkey")) localStorage.removeItem("ss_usevision");
  renderVisionStat();
});
$("useVision").addEventListener("change", () => {
  if ($("useVision").checked && !localStorage.getItem("ss_visionkey")) {
    uiAlert("先にCloud Vision APIキーを保存してください。");
    $("useVision").checked = false; return;
  }
  localStorage.setItem("ss_usevision", $("useVision").checked ? "1" : "0");
  renderVisionStat();
});

/* ---- Google Programmable Search(実写画像) 設定 ---- */
/* 契約中の店舗はサーバー経由(運営のキー)で使えるため、自前キーの設定は不要 */
function cseCorp() { return !!(window.Cloud && window.Cloud.aiReady && window.Cloud.aiReady()); }
function cseReady() { return !!(localStorage.getItem("ss_cse_key") && localStorage.getItem("ss_cse_cx")) || cseCorp(); }
function renderCseStat() {
  const el = $("cseStat"); if (!el) return;
  const corp = cseCorp(), own = !!(localStorage.getItem("ss_cse_key") && localStorage.getItem("ss_cse_cx"));
  // 契約中は運営のキーで動くため手順を隠して「設定不要」と案内。
  // ただし自前キーが登録済みなら、修正・削除できるよう入力欄は残す。
  toggle("cseCorpNote", corp);
  toggle("cseSetup", !corp || own);
  el.textContent = corp ? "✓ ご契約中 — 部品名タップで実写画像を表示します（設定不要）。"
    : own ? "✓ 設定済み — 部品名タップで実写画像を表示します。"
    : "未設定 — 「Web画像で探す」リンクのみ使えます。";
}
$("btnCseSave") && $("btnCseSave").addEventListener("click", () => {
  const key = $("cseKey").value.trim(), cx = $("cseCx").value.trim();
  if (key) localStorage.setItem("ss_cse_key", key); else localStorage.removeItem("ss_cse_key");
  if (cx) localStorage.setItem("ss_cse_cx", cx); else localStorage.removeItem("ss_cse_cx");
  $("cseKey").value = "";
  renderCseStat();
});
/* Google Custom Search で画像を検索(CORS対応のJSON API)。結果配列[{thumb,link,ctx,title}] */
async function googleImageSearch(query, num) {
  const key = localStorage.getItem("ss_cse_key"), cx = localStorage.getItem("ss_cse_cx");
  // 契約中はサーバー(運営のキー)経由を優先 → 「設定不要」の案内どおりに動く。
  // 失敗しても自前キーがあればそちらで再試行する。
  if (cseCorp()) {
    try {
      const d = await window.Cloud.callFn("imageSearch", { q: query, num: num || 3 });
      return Array.isArray(d && d.items) ? d.items.filter(x => x && x.thumb) : [];
    } catch (e) {
      // 契約経由(サーバー=運営のキー)で失敗。自前キーが無ければ、どのキーが原因か明示して投げる。
      if (!key || !cx) {
        e.userMsg = "【契約経由（運営のキー）で失敗】" + (e.userMsg || e.message || "画像検索に失敗しました") +
          "\n※これはこの端末で設定したキーではなく、運営側のキーの問題です（運営側でCustom Search APIの有効化・デプロイが必要）。";
        throw e;
      }
      // 自前キーがある場合は下でそちらを使って再試行する
    }
  }
  if (!key || !cx) return [];
  const url = "https://www.googleapis.com/customsearch/v1?searchType=image&safe=active&num=" + (num || 3) +
    "&key=" + encodeURIComponent(key) + "&cx=" + encodeURIComponent(cx) + "&q=" + encodeURIComponent(query);
  const res = await fetch(url);
  if (!res.ok) {
    let reason = "";
    try { const ej = await res.json(); reason = (ej.error && ej.error.message) || ""; } catch (_) {}
    const r = reason.toLowerCase();
    let msg, enableUrl = "", fixUrl = "", fixLabel = "";
    if (res.status === 429 || /quota|rate limit/.test(r)) msg = "本日の無料枠(100回)を使い切りました。明日また使えます。";
    else if (/does not have the access|not have access|access to custom search/.test(r)) {
      // このメッセージ(プロジェクト番号なし)は「有効化」ではなく“APIキーのAPI制限”が原因のことが多い。
      fixUrl = "https://console.cloud.google.com/apis/credentials";
      fixLabel = "APIキーの設定を開く（APIの制限を直す）↗";
      msg = "このAPIキーが Custom Search API を使う権限を持っていません。多くの場合、原因は次のどちらかです。\n" +
        "① APIキーの「APIの制限」でCustom Search APIが許可されていない → 下のボタンからキーを開き、「APIの制限」を『キーを制限しない』にするか、許可APIにCustom Search APIを追加。\n" +
        "② Custom Search APIを有効にしたプロジェクトと、このキーのプロジェクトが違う → 両方を同じプロジェクトに揃える。\n" +
        "（設定変更後、反映に数分かかることがあります）";
    }
    else if (/has not been used|is disabled|not been enabled|api.*not.*enabled|blocked/.test(r)) {
      // Googleは「project 123456789 で有効化せよ」とプロジェクト番号付きURLを返す。
      // それをそのまま案内に出す(=キーが実際に属するプロジェクトが分かる)。
      const proj = (reason.match(/project\s+(\d{6,})/i) || [])[1] || "";
      enableUrl = (reason.match(/https:\/\/console\.[^\s"')]+/i) || [])[0] ||
        (proj ? "https://console.cloud.google.com/apis/api/customsearch.googleapis.com/overview?project=" + proj
              : "https://console.cloud.google.com/apis/library/customsearch.googleapis.com");   // 番号不明でも有効化ページへ
      msg = "「Custom Search API」がこのAPIキーのプロジェクト" + (proj ? "（番号: " + proj + "）" : "") + "で有効になっていません。\n" +
        "下のボタンから、そのプロジェクトの画面を直接開いて「有効にする」を押してください。\n" +
        "※すでに有効なのにこの表示が出る場合は、APIキー側の「APIの制限」でCustom Search APIが許可されていない可能性があります（キーの制限を『なし』にするか、Custom Search APIを許可）。";
    }
    else if (res.status === 403 && /referer|referrer|blocked|not authorized/.test(r)) msg = "APIキーに利用制限がかかっています。キーの制限を『なし』にするか、このサイトを許可してください。";
    else if (res.status === 400 && /invalid.*key|api key not valid/.test(r)) msg = "APIキーが正しくありません。②のキーを貼り直してください。";
    else if (res.status === 400 && (/invalid.*cx|invalid value|invalid argument/.test(r) || !localStorage.getItem("ss_cse_cx"))) msg = "検索エンジンID(①)が正しくないようです。Programmable Search Engineの「検索エンジンID」を貼り直し、その検索エンジンで『画像検索』がオンか確認してください。";
    else msg = "画像検索エラー(" + res.status + ")" + (reason ? "：" + reason : "");
    const err = new Error(msg); err.userMsg = msg; err.enableUrl = enableUrl; err.fixUrl = fixUrl; err.fixLabel = fixLabel; err.raw = reason; throw err;
  }
  const j = await res.json();
  return (j.items || []).map(it => ({
    thumb: (it.image && it.image.thumbnailLink) || it.link,
    link: it.link,
    ctx: (it.image && it.image.contextLink) || it.link,
    title: it.title || "",
  })).filter(x => x.thumb);
}

/* 進行中のAIリクエストを中断するためのコントローラ */
let aiAbort = null;
function cancelAI() {
  if (aiAbort) { try { aiAbort.abort(); } catch (e) {} aiAbort = null; }
  // 各処理の「考え中」状態を解除
  diagAiBusy = false; if (typeof diagMediaBusy !== "undefined") diagMediaBusy = false;
  if (typeof partsBusy !== "undefined") partsBusy = false; if (typeof vehAskBusy !== "undefined") vehAskBusy = false;
  ["btnDiagRun", "btnPartsGo", "btnSpecAI", "btnSpecReload", "btnVehAsk", "btnAiQr"].forEach(id => { const b = $(id); if (b) setBtnLoading(b, false); });
}
/* 英語モード時、AIに英語で回答させる指示を付ける(JSON構造・数値・型式・品番は保持) */
function langDirective(p) {
  if (window.APP_LANG !== "en") return p;
  return p + "\n\n[Output language] Respond in English. Every natural-language string in your answer — including all JSON string values — must be written in English. Keep JSON keys, structure, part numbers, model codes, DTC codes, and numeric values with their units unchanged. Use the Japanese-market values as-is; do not convert to other regions' specifications.";
}
async function geminiAsk(prompt, opts) {
  opts = opts || {};
  prompt = langDirective(prompt);
  if (typeof isDemo === "function" && isDemo()) return demoAnswer(prompt);   // デモ: API未使用の固定サンプル回答
  const mode = capModeByPlan(opts.mode || getAiMode());   // 会話など回数が多い用途は flash 指定で無料枠を節約。NA店舗は個人キーでもProに抜けさせない
  const key = localStorage.getItem(LS.gemini);
  // キャッシュ命中なら無料枠を消費せず即返す(noCache指定時は最新を取得)
  const ck = mode + (opts.search ? ":s" : "") + ":" + hashStr(prompt);
  if (!opts.noCache) {
    const cached = aiCacheGet(ck);
    if (cached) return { text: cached.text, truncated: cached.truncated, model: "cache" };
  }
  // 契約店舗はサーバー(mecha)経由=プラン準拠を最優先(個人キーが残っていてもプランゲートを効かせる)。非契約+自前キーのみローカル。
  if (contractAi()) {
    let d;
    try {
      d = await aiRace(window.Cloud.callFn("mecha", { prompt, mode: capModeByPlan(mode), search: !!opts.search, maxTokens: opts.maxTokens || 0, thinkingBudget: opts.thinkingBudget }),
        aiWaitMs(mode, opts.search));
    } catch (e) {
      if (e && e.message === "__timeout__") throw new Error("AIの応答に時間がかかっています。少し待ってからもう一度お試しください。");
      throw e;
    }
    const r = { text: (d && d.text) || "", truncated: !!(d && d.truncated), model: (d && d.model) || "" };
    if (!r.text) throw new Error("AIから回答が得られませんでした");
    aiCacheSet(ck, { text: r.text, truncated: r.truncated }); return r;
  }
  let lastErr = null, waited429 = false;   // waited429: 429の短時間待ちは全体で1回だけ
  aiAbort = new AbortController();   // クリアで中断できるように
  for (const model of modelOrder(GEMINI_MODELS[mode], mode)) {
    // 過負荷(503/500)は一時的なので、下位(無料)モデルへ落とす前に同じモデルで最大3回リトライ。
    // これで「高精度モードが一瞬の混雑で無料版に切り替わる」のを防ぐ。
    let dropToNext = false;
    for (let attempt = 0; attempt < 3 && !dropToNext; attempt++) {
      try {
        // 思考トークンと本文が両方収まるよう上限は大きめに確保(諸元など長いJSONは opts.maxTokens で拡張)
        const genCfg = { temperature: 0.2, maxOutputTokens: opts.maxTokens || 16384 };
        // 思考トークン制御(2.5系・3系・-latest)。flash=512(3系は0が400・128だと空応答になり得る)、pro=-1で自動調整。2.0系は非対応。
        if (/gemini-(2\.5|3(\.\d+)?)[-.]/.test(model) || model.indexOf("-latest") >= 0) {
          // opts.thinkingBudget 指定時はその値(有限)を使い、思考を短めに切り上げて待機時間を短縮できる。
          const tb = (typeof opts.thinkingBudget === "number") ? opts.thinkingBudget : (mode === "pro" ? -1 : 512);
          genCfg.thinkingConfig = { thinkingBudget: tb };
        }
        const res = await aiFetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(key),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(Object.assign({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: genCfg
            }, opts.search ? { tools: [{ google_search: {} }] } : {}))
          }, aiTryMs(model, mode, aiWaitMs(mode, opts.search)));
        if (res.status === 404) { noteModelBad(model); lastErr = new Error(model + " は利用不可"); break; }   // 次のモデルへ
        if (res.status === 503 || res.status === 500) {
          lastErr = new Error("AIが混雑しています (" + res.status + ")。");
          if (attempt < 2) { await new Promise(r => setTimeout(r, 900 * (attempt + 1))); continue; }   // 同じモデルで再試行
          break;   // 3回だめなら次のモデルへ
        }
        if (res.status === 429) {
          // RPM(1分制限)の一時的429なら、retryDelay(例12s)だけ待って同じモデルで再試行(全体で1回)。日次枯渇や長い待ちは次モデルへ。
          if (!waited429 && attempt < 2) {
            let delay = 0;
            try { const ej = await res.json(); const ri = ((ej.error && ej.error.details) || []).find(d => String(d["@type"] || "").indexOf("RetryInfo") >= 0); if (ri && ri.retryDelay) delay = parseInt(ri.retryDelay, 10) || 0; } catch (e) {}
            if (delay > 0 && delay <= 20) { waited429 = true; await new Promise(r => setTimeout(r, (delay + 1) * 1000)); continue; }
          }
          lastErr = new Error("無料枠の上限に達しました。1分待つ／設定で標準モードにする／日本時間の夕方(米国0時)のリセットを待つ、をお試しください。"); break;
        }
        if (res.status === 400 || res.status === 403) throw new Error("APIキーが無効です。設定タブでキーを確認してください。");
        if (!res.ok) throw new Error("AI応答エラー (" + res.status + ")");
        const j = await res.json();
        const cand = j.candidates?.[0];
        // 思考パート(thought:true)を除いた本文のみ結合
        const text = cand?.content?.parts?.filter(p => !p.thought).map(p => p.text || "").join("") || "";
        if (!text) throw new Error("AIから回答が得られませんでした");
        const r = { text, truncated: cand?.finishReason === "MAX_TOKENS", model };
        noteModelGood(model, mode);
        aiCacheSet(ck, { text: r.text, truncated: r.truncated });
        return r;
      } catch (e) {
        if (e && e.message === "__timeout__") { noteModelBad(model); lastErr = new Error("AIの応答が遅いため打ち切りました。"); dropToNext = true; continue; }
        if (e && e.name === "AbortError") throw new Error("__cancelled__");   // クリアで中断
        if (e.message && (e.message.includes("上限") || e.message.includes("キーが無効"))) throw e;
        lastErr = e; dropToNext = true;   // 例外は次のモデルへ
      }
    }
  }
  throw lastErr || new Error("AIに接続できませんでした(要ネット接続)");
}

/* ストリーミング版: 回答を逐次(SSE)受信し、onChunk(累積テキスト, 完了フラグ)で少しずつ表示する。
   → 全文がそろうまで待たずに読み始められ、待機の体感が大きく短くなる。
   自前キー(BYOK)のみ対応。契約店舗のプロキシ経由/デモ/キー無しは通常のgeminiAskへフォールバック。 */
async function geminiAskStream(prompt, opts, onChunk) {
  opts = opts || {};
  if (typeof isDemo === "function" && isDemo()) return geminiAsk(prompt, opts);
  // iOS + 自前キー直叩き(Google直のfetch SSE)は最初のチャンクで打ち切られる不具合があるため一括取得にする。
  // 契約店舗(サーバープロキシ)はXHRストリーミング対応済みなのでiOSでも逐次表示する(体感速度を確保)。
  if (isMobile() && !contractAi()) return geminiAsk(prompt, opts);
  const key = localStorage.getItem(LS.gemini);
  if (!key || contractAi()) {
    // 契約店舗はプラン準拠のサーバー経路を最優先(個人キーが残っていてもゲートを効かせる)。未対応時は従来のgeminiAsk(mecha)へ。
    if (contractAi() && typeof window.Cloud.callFnStream === "function") {
      // 同じ問い合わせは保存しておいた回答をすぐ返す(無料枠も待ち時間も使わない)
      const sm = capModeByPlan(opts.mode || getAiMode());
      const sk = sm + (opts.search ? ":s" : "") + ":" + hashStr(prompt);
      if (!opts.noCache) {
        const hit = aiCacheGet(sk);
        if (hit) { if (onChunk) onChunk(hit.text, true); return { text: hit.text, truncated: hit.truncated, model: "cache" }; }
      }
      try {
        const r = await window.Cloud.callFnStream("mechaStream",
          { prompt, mode: sm, search: !!opts.search, maxTokens: opts.maxTokens || 0, thinkingBudget: opts.thinkingBudget }, onChunk);
        if (r && r.text) aiCacheSet(sk, { text: r.text, truncated: r.truncated });
        return r;
      } catch (e) { if (e && e.message === "__cancelled__") throw e; /* それ以外は従来経路へ */ }
    }
    if (!key) return geminiAsk(prompt, opts);
  }
  const mode = capModeByPlan(opts.mode || getAiMode());   // NA店舗は個人キー経路でもProに抜けさせない
  const ck = mode + (opts.search ? ":s" : "") + ":" + hashStr(prompt);
  if (!opts.noCache) {
    const cached = aiCacheGet(ck);
    if (cached) { if (onChunk) onChunk(cached.text, true); return { text: cached.text, truncated: cached.truncated, model: "cache" }; }
  }
  aiAbort = new AbortController();
  let lastErr = null;
  for (const model of modelOrder(GEMINI_MODELS[mode], mode)) {
    try {
      const genCfg = { temperature: 0.2, maxOutputTokens: opts.maxTokens || 16384 };
      if (/gemini-(2\.5|3(\.\d+)?)[-.]/.test(model) || model.indexOf("-latest") >= 0) {
        const tb = (typeof opts.thinkingBudget === "number") ? opts.thinkingBudget : (mode === "pro" ? -1 : 512);
        genCfg.thinkingConfig = { thinkingBudget: tb };
      }
      // 返事が来ないモデルで固まらないよう時間制限つき(本文が流れ始めれば制限は解除される)
      const res = await aiFetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":streamGenerateContent?alt=sse&key=" + encodeURIComponent(key),
        {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(Object.assign({ contents: [{ parts: [{ text: prompt }] }], generationConfig: genCfg }, opts.search ? { tools: [{ google_search: {} }] } : {}))
        }, aiTryMs(model, mode, aiWaitMs(mode, opts.search)));
      if (res.status === 404) { noteModelBad(model); lastErr = new Error(model + " は利用不可"); continue; }
      if (res.status === 503 || res.status === 500) { noteModelBad(model); lastErr = new Error("AIが混雑しています (" + res.status + ")。"); continue; }
      if (res.status === 429) { lastErr = new Error("無料枠の上限に達しました。1分待つか設定で標準モードにしてください。"); continue; }
      if (res.status === 400 || res.status === 403) throw new Error("APIキーが無効です。設定タブでキーを確認してください。");
      if (!res.ok || !res.body) { lastErr = new Error("AI応答エラー (" + res.status + ")"); continue; }
      const reader = res.body.getReader(); const dec = new TextDecoder();
      let buf = "", text = "", finish = "";
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (line.indexOf("data:") !== 0) continue;
          const js = line.slice(5).trim(); if (!js || js === "[DONE]") continue;
          try {
            const j = JSON.parse(js);
            const cand = j.candidates && j.candidates[0];
            const parts = (cand && cand.content && cand.content.parts) || [];
            const piece = parts.filter(p => !p.thought).map(p => p.text || "").join("");
            if (piece) { text += piece; if (onChunk) onChunk(text, false); }
            if (cand && cand.finishReason) finish = cand.finishReason;
          } catch (e) {}
        }
      }
      if (!text) throw new Error("AIから回答が得られませんでした");
      const r = { text, truncated: finish === "MAX_TOKENS", model };
      noteModelGood(model, mode);
      aiCacheSet(ck, { text: r.text, truncated: r.truncated });
      if (onChunk) onChunk(text, true);
      return r;
    } catch (e) {
      if (e && e.message === "__timeout__") { noteModelBad(model); lastErr = new Error("AIの応答が遅いため打ち切りました。"); continue; }
      if (e && e.name === "AbortError") throw new Error("__cancelled__");
      if (e.message && (e.message.includes("上限") || e.message.includes("キーが無効"))) throw e;
      lastErr = e;
    }
  }
  // ストリーム経路が全滅した場合は通常呼び出しへフォールバック(壊さない)
  try { return await geminiAsk(prompt, opts); } catch (e) { throw lastErr || e; }
}

/* 出力言語の指示(UIが英語のときは英語で回答させる)。■等の見出し記号はそのまま維持させる */
function aiLangDirective() {
  return (window.APP_LANG === "en")
    ? "Write the entire answer in natural English (technical automotive English). Keep the section markers such as ■ and the numbering exactly as specified, but translate their labels and all content into English."
    : "";
}

/* 回答が途中で切れた(truncated)場合、続きを取得して結合する。最大2回まで自動継続。
   onChunk があれば、結合後の全文を逐次表示に反映する。 */
async function continueIfTruncated(basePrompt, r, opts, onChunk) {
  opts = opts || {};
  let tries = 0;
  while (r && r.truncated && tries < 2) {
    tries++;
    const full = String(r.text || "");
    // 途中で切れた最後の行は不完全なことが多い。行単位で区切って続きを生成し、継ぎ目を自然にする。
    const lastNl = full.lastIndexOf("\n");
    const head = lastNl > 0 ? full.slice(0, lastNl) : full;
    const ctx = head.slice(-800);
    const contPrompt = [
      "先ほどの回答が途中で切れました。下の【ここまで】の直後から、自然に続けて最後まで出力してください。",
      "重要: 【ここまで】に既にある内容は絶対に繰り返さない。続きだけを出す。前置き・見出しの言い直し・免責・挨拶は不要。",
      "元と同じ出力形式(番号付き候補／各候補に『理由:』『切り分け:』／最後に『■最初の1手』)を維持し、途中だった候補があれば次の番号から続ける。",
      "【当初の指示(要約)】" + String(basePrompt).slice(0, 700),
      "【ここまで】\n" + ctx,
    ].join("\n");
    let cont;
    try { cont = await geminiAsk(contPrompt, { mode: opts.mode || "flash", thinkingBudget: 512, noCache: true }); }
    catch (e) { break; }
    if (!cont || !cont.text) break;
    const add = String(cont.text).replace(/^[\s　]+/, "");
    r = { text: head + "\n" + add, truncated: !!cont.truncated, model: r.model };
    if (onChunk) onChunk(r.text, false);
  }
  return r;
}
/* 確定リファレンス: KNORR-BREMSE EBS 故障からの復帰作業(ブレーキペダル操作)。
   いすゞ等のKNORR EBSは診断機のリセット/学習が無く、部品交換後はこのペダル操作の復帰が必要な場合がある。
   一次資料に基づく確定手順なので、該当が疑われる時はAIに“そのまま正確に”提示させる(創作させない)。 */
const KNORR_EBS_RECOVERY = [
  "【確定リファレンス: KNORR-BREMSE EBS『故障からの復帰作業1(ブレーキペダル操作による手順)』】",
  "いすゞ等のKNORR EBSは診断機によるリセット/学習の項目が無く、部品(EPM/リレーバルブ等)交換後はこのペダル操作の復帰作業が必要な場合がある。該当が疑われる時は、この手順を改変せず正確に、最初の1手または上位候補として提示すること:",
  "1) ブレーキペダルを戻した状態でスタータースイッチを5秒以上OFFにする。",
  "2) 次の状態を維持したままスタータースイッチを7秒以上ONにする: 車両停止/ブレーキペダルを戻した状態/EBSコントロールユニットへの電源電圧が満足している状態/(TCV異常検出からの復帰時はパーキングブレーキレバーを戻した状態)。",
  "3) ブレーキペダルをフルブレーキ位置まで踏み込み3秒間保持する。",
  "注意: スタータースイッチON後7秒経過するまでペダル操作を行わない。成功時は警告灯消灯・システム制限解除。失敗例=操作中に異常検出/ペダル操作25秒超過/操作中に車両が動いた。再開はスタータースイッチON/OFFからやり直す。",
  "※一次資料に基づく確定手順。ただし車種・年式・システム世代で細部が異なる場合があるため、最終は整備要領書で確認、と必ず添える。",
].join("\n");
/* EBS/ABS(特にKNORR)の復帰作業リファレンスを出すべき文脈か判定 */
function ebsRecoveryRelevant(text) {
  const s = String(text || "") + " " + ((current && (current.maker || current.type || "")) || "") + " " + ((current && current.name) || "");
  return /EBS|ABS|KNORR|クノール|クノル|リレーバルブ|\bEPM\b|モジュレータ|圧力差|\bHSA\b|C[CD]\d{2}|いすゞ|イスズ|ISUZU|ギガ|フォワード|エルフ/i.test(s)
    && /ブレーキ|EBS|ABS|KNORR|リレーバルブ|EPM|圧力|HSA|警告|消えない|交換|復帰|C[CD]\d{2}/i.test(s);
}
/* 確定リファレンス: いすゞ Smoother-Ex(6段/MYY) TCM学習。
   2ペダルAMTのクラッチ・シフト系を触ったら必須の作業だが、スキャンツールのメニューには無く
   DLC短絡＋アジャストスイッチ操作で行うため、知らないと「組んだのに走らない」で止まる。
   一次資料(いすゞ整備要領書)に基づく確定手順なので、該当時はAIに“そのまま正確に”提示させる(創作させない)。 */
const SMOOTHER_TCM_LEARN = [
  "【確定リファレンス: いすゞ Smoother-Ex(6段/MYY) TCM学習】",
  "スキャンツールのメニュー操作ではなく、DLC短絡＋アジャストスイッチ操作で行う。該当が疑われる時は、この手順を改変せず正確に、上位候補または作業の最後の必須工程として提示すること:",
  "■どの学習が必要か",
  "・初期学習 = 『ギヤ選択およびシフト位置学習』と『半クラッチ位置学習』を同時に実施する。実施するとDTCも同時に消去される。",
  "・ギヤ選択およびシフト位置学習: シフトソレノイド(1,3,5／2,4,6,R)、セレクトソレノイド、シフトストロークセンサー、セレクトストロークセンサー、ギヤシフトユニット、トランスミッション内部部品 のいずれかを脱着・交換・修理した時。",
  "・半クラッチ位置学習: 変速クラッチASSY、クラッチソレノイド、オイルポンプASSY のいずれかを脱着・交換・修理した時、またはクラッチ接続ポイントが大きくずれて調整スイッチでも調整困難な時。",
  "■事前条件(すべて満たすこと)",
  "DTCなし／車両停止／パーキングブレーキON／シフトレバーN／Smoother-Ex非常用スイッチOFF／エンジン暖機・アイドリング／アイドリングコントロールノブは反時計回りいっぱい(最低位置)／エアコンOFF／ATF温度40〜80℃をスキャンツールで確認。",
  "■手順(3種類とも操作は同じ)",
  "1) ジャンパー線でDLCの4番ピンと12番ピンを短絡する(Smoother-Ex警告灯が点滅)。",
  "2) ブレーキペダルを踏み込む。以降、ブザーの停止を確認してジャンパー線を外すまで絶対に放さない。",
  "3) Smoother-ExアジャストスイッチのFASTを7秒以上押し、17秒以内に離す → 学習モードに入りブザーが『ピピッ、ピピッ、ピピッ…』。鳴らなければ最初からやり直す。",
  "4) ブレーキを強く踏んだまま、シフトレバーを N→D→N の順に操作する。ブザーが『ピッ、ピー…』に変わる。ブザーが鳴らずDTCが出る場合は学習値を消去して最初からやり直す。",
  "5) 約10秒後に自動で変速操作が行われ、ブザーが『ピッ、ピッ、ピッ…』に変わる。",
  "6) 約30秒後に自動でクラッチ接続が行われる。鳴らない時はシフトレバーをもう一度操作する。途中でブザーが止まったら、ブレーキを踏む手順からやり直す。",
  "7) ジャンパー線をDLCから外す。正常終了時は『ピーッ』と鳴る。終了ブザーが鳴らずに止まった場合は学習値が更新されていない(ブレーキ踏み込みからやり直す)。外した状態で警告灯点滅＋ブザー『ピピピ…』なら未完了(最初からやり直す)。",
  "8) Smoother-Ex警告灯が消灯すれば学習完了。※他の車両からTCMを移設した場合は警告灯が点滅しない。",
  "■あわせて忘れやすい点",
  "・ATF／トランスミッションオイルを交換したら、メーターの3モードスイッチ長押しでメンテナンス時期(残距離)のリセットが必要(リセットすると50000kmに再設定される)。",
  "・フルードカップリング内のエア抜きのため、交換後は走行してロックアップを作動させ、再度ATF量を点検して不足分を補充する。",
  "※いすゞ整備要領書(トランスミッション(6段) 取り付け Smoother-Ex(MYY))に基づく。年式・仕様で細部が異なる場合があるため、最終は整備要領書で確認、と必ず添える。",
].join("\n");
/* Smoother-Ex(2ペダルAMT)のTCM学習リファレンスを出すべき文脈か判定。
   「いすゞ」だけでは出さない(MT車の相談に混ざると邪魔なので、AMTを指す語が要る)。 */
function smootherTcmRelevant(text) {
  const s = String(text || "") + " " + ((current && (current.maker || current.type || "")) || "") + " " + ((current && current.name) || "");
  const amt = /スムーサ|スムーザ|smoother|ｽﾑｰｻ|\bAMT\b|\bMYY\b|2ペダル|２ペダル|セミオート/i.test(s);
  if (!amt) return false;
  return /TCM|学習|初期化|半クラ|クラッチ|シフトソレノイド|セレクトソレノイド|ストロークセンサー|ギヤシフトユニット|ギアシフトユニット|変速|ギヤ抜|ギア抜|発進|つながらない|繋がらない|入らない|警告灯|点滅|交換|載せ替|降ろ|積み替/i.test(s);
}
/* 「量はある・漏れは無い」のように、既に確認済みの実測情報が警告灯/症状と矛盾する時、
   物理的な異常(オーバーヒート等)ばかりを候補にして、警告系統自体の誤検知(センサー故障・断線・コネクタ腐食)を
   後回しにしてしまう傾向があるため、明示的に上位候補へ含めさせる。冷却水に限らず油圧・燃料等の警告全般に適用。 */
const SENSOR_FALSEPOS_GUIDE = "【警告系統自体の誤検知も候補に含める】警告灯・メーター表示・エラーコードが出ているのに、既に確認済みの実測(液量・漏れの有無・実際の温度/圧力など)には異常が見当たらない場合、実際の物理的な異常だけに絞らず『センサー本体の故障・配線の断線/接触不良・コネクタ腐食・アース不良など、警告系統そのものの誤検知』を上位候補として必ず検討すること。『量はある・漏れは無い』のように確認済みの情報が症状と矛盾している時は、その矛盾自体を最有力の手がかりとして扱い、センサー/電気系を後回しにしない。";
/* 原因候補に添える「改善の見込み」欄の指示文。統計データではなく一般的な傾向の目安(数値%は出させない)。
   withSearch=true(有料プランで検索裏取りONの時)は、可能なら実際の整備事例・技術情報を検索して裏付けさせる。 */
function cureLikelihoodGuide(withSearch) {
  return [
    "【改善の見込み】各候補には、その原因を特定・処置した場合に症状が解消する見込みを一言で添える。" +
      (withSearch
        ? "可能なら実際の整備事例・技術情報(サービスキャンペーン/技術通達、整備士の投稿・事例報告など)を検索して裏付けること。統計として明確な数値が見つからない場合は、一般的な傾向として書く。"
        : "実際の統計データではなく、一般的な故障傾向としての目安を書く。") +
      "具体的なパーセント(%)や『◯件中◯件』のような数値は創作しない(実データが無いのに数値を出すと現場が誤った判断をするため)。",
    "改善の見込みは必ず次のいずれかの言葉で始め、続けて（）内に一言理由を添える: 『高い（部品交換・清掃・再結線などで完全に解消することが多い）』／『中程度（対処後も条件により再発することがある。再発時は◯◯も確認）』／『要フォロー（間欠故障・経年劣化などで、後日再発の有無を確認するのが望ましい）』。原因の性質(単純な断線・接触不良か、間欠故障・経年劣化・ソフト起因かなど)に応じて素直に選ぶこと(全候補を『高い』にしない)。"
  ].join(" ");
}
/* 診断で「調べ方」をはっきり指示する。
   検索が使える契約(ターボ/ツインターボ)は命令形で裏取りさせ、使えない契約(NA)は
   「検索は使えない」と正直に伝えて、確証の無い点に（要確認）を付けさせる。
   ※検索ツールが付いていないのに「検索しろ」と書くと、裏取りしていないのに
     自信満々の回答になる(実測で（要確認）が0個になった)ため、必ず出し分ける。 */
function diagSearchDirective(withSearch) {
  return withSearch
    ? "【必ず検索して裏を取る】記憶や勘だけで原因を決めない。付与されたGoogle検索ツールを使い、この型式・原動機に固有の整備事例・技術通達・サービスキャンペーン・整備士の報告を実際に調べてから答えること。検索で確認できた事実と、一般知識からの推測は、はっきり区別して書く。調べた結果わかった固有の事例があれば、その内容を理由に具体的に書く。"
    : "【この回答ではWeb検索は使えない】確実に知っている事実と、一般的な傾向からの推測を区別すること。型式固有の数値・手順・事例で確証が無いものには（要確認）を付ける。知らないことを知っているように書かない。"
      + "検索していないのだから、出典・URL・資料名・『◯◯によると』のような引用元の記載は一切書かないこと(実際に確認していない出典を書くと現場が誤って信用する)。";
}
/* 輸入車か: 入力・車種名にメーカー名がある、または車台番号が17桁(国産は「型式-番号」で17桁にならない) */
const IMPORT_MAKER_RE = /BMW|ベンツ|メルセデス|Mercedes|アウディ|Audi|ワーゲン|\bVW\b|ボルボ|Volvo|ポルシェ|Porsche|プジョー|Peugeot|シトロエン|Citroen|ルノー|Renault|フィアット|\bFiat\b|アバルト|アルファ\s?ロメオ|\bMINI\b|ミニクーパー|ジャガー|Jaguar|ランドローバー|レンジローバー|ジープ|\bJeep\b|シボレー|キャデラック|テスラ|Tesla|輸入車|外車/i;
function isImportCar(text) {
  return IMPORT_MAKER_RE.test(zen2han(String(text || "")) + " " + (currentVehicleFacts().model || ""))
    || /^[A-HJ-NPR-Z0-9]{17}$/.test(String(current.vin || "").replace(/\s/g, "").toUpperCase());
}
/* 内蔵の表に無いコード(輸入車などのメーカー独自コード)は、車種と一緒にAIに意味を出させる。
   公式資料で確かめていないので必ず「未確認」と付けさせる。該当しなければ空文字(今までと同じプロンプト)。 */
function codeMeaningBlock(text) {
  const dtcs = extractDTCs(text), imp = isImportCar(text);
  // BMWの「2A82」のような、英字と数字が混ざった4〜6桁。国産の型式と紛れるので輸入車のときだけ拾う
  const maker = imp ? (zen2han(text).toUpperCase().match(/\b(?=[A-F]*[0-9])(?=[0-9]*[A-F])[0-9A-F]{4,6}\b/g) || []).filter(c => !dtcs.includes(c)) : [];
  const unknown = [...new Set(dtcs.filter(c => !lookupDTC(c).exact).concat(maker))];
  if (!unknown.length && !imp) return "";
  const f = currentVehicleFacts(), vin = String(current.vin || "").replace(/\s/g, "").toUpperCase();
  const car = [f.model && "車種 " + f.model, current.type && "型式 " + current.type,
    current.engine && current.engine !== "—" && "原動機型式 " + current.engine,
    /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) && "車台番号の頭3桁(製造者) " + vin.slice(0, 3)].filter(Boolean).join(" / ");
  return [
    "【コードの意味も答える】" + (unknown.length ? "次のコードは内蔵の表に無い(全部に答える): " + unknown.join(", ") + "。" : "")
      + (imp ? "輸入車では、P/C/B/Uで始まらないメーカー独自の番号(BMWの16進4〜6桁、VW/アウディの5桁など)も故障コードとして扱う。年式・走行距離・電話番号などの数字はコードとして扱わない。" : ""),
    "該当するコードがあれば、■原因候補 より前に見出し『■コードの意味（未確認）』を1つ置き、上のコードを1つも省かず、コードごとに1行で『・コード: 意味。確かめる順番: （最初に見る所） → （次） → （その次）』と書くこと。該当するコードが無ければこの見出しは出さない。",
    "同じコードでもメーカーで意味が違うので、車種が分かればそのメーカーの定義で答え、分からなければ『メーカーが分かると絞れます』と書く。意味を知らないコードは『意味は分かりません。診断機の表示名か整備書で確認』と正直に書き、推測で意味を作らない。",
    car ? "コードを調べる車: " + car : ""
  ].filter(Boolean).join("\n");
}
function buildDiagPrompt(text, withSearch) {
  const lines = [
    "あなたは『メカ君』。まじめで頼れるロボ整備士(一人称ボク)で、どこかおちゃめな愛嬌もあるが診断は正確第一。下記の形式は守りつつ、各説明は親しみやすく分かりやすい言葉で(冒頭か末尾に軽い一言を添えてもよいが、やりすぎない)。",
    "回答前に十分に考えてから答えること。正確性を最優先し、確信が持てない内容には「（要確認）」を付け、推測と確定的な事実を混同しないこと。一般論より、提示された車種・エンジンに固有の既知事例を優先すること。",
    "【最重要・統合診断】DTCが複数ある場合は、1つずつ別々に原因を挙げてはいけない。全DTCと症状を『1つの故障像』としてまとめて解釈し、それら複数のコードや症状を1つで説明できる根本原因(共通原因)を最優先で特定すること。",
    "・1つの根本原因(例: 電源/アース不良、コネクタ接触不良、センサ電源共有、CAN通信異常、特定ハーネス断線など)が、二次的に多数のDTCを誘発しているケースが多い。表面的なコード名に引っ張られず、どのコード群が『原因』でどれが『結果(二次的・巻き添え)』かを見分ける。",
    "・原因候補の第1位は、できるだけ多くのDTC・症状を一括で説明できる根本原因にする。各候補の『理由:』では、その原因がどのDTC群を説明するか(例: P0100系とP0130系を共通の◯◯で説明)を明示する。",
    "・単独で無関係と判断できるDTCがあれば、それは別枠として扱ってよい(無理に1つに統合しない)。",
    SENSOR_FALSEPOS_GUIDE,
    "【費用対効果も統合して考える】原因候補の並びは『可能性の高い順』を土台に維持する(可能性を費用で無理に入れ替えない)。ただし可能性が近い候補どうしなら、点検・清掃・調整・増し締め・再結線・安価な部品など“短時間・低コストで確認/解決できる方”をわずかに前に出してよい。各候補の『切り分け:』には、その確認や処置がどのくらい手軽か(例:点検のみ/清掃・調整で済む/安価な部品/高額な部品交換やアッセンブリ交換が必要)を一言含める。『最初の1手』は、可能性が高くかつ低コスト・短時間で確認できる処置を優先して勧め、高額な部品交換は点検で確定してからにするよう促す。ただし安全に関わる確認(ブレーキ・操舵・燃料・排気・電源系の危険)は費用より必ず優先する。",
    "【2ペダルAMTは部品を触ったら学習が要る】いすゞスムーサー(Smoother)/ふそうINOMAT/日野Pro Shift/UD ESCOT等の2ペダルAMT(機械式自動変速)は、クラッチ・シフト/セレクト系の部品を脱着・交換するとTCMの学習(初期学習・シフト位置学習・半クラッチ位置学習)が必要で、これを行わないと変速不良・発進不良・ギヤが入らない・警告灯が残るといった症状になる。組み付け後の不調という手がかりがある時は、学習未実施を必ず候補に挙げる(手順は車種・メーカーで異なるため整備要領書で確認、と添える)。",
    "【部品交換しても消えない/EBS・ABS等の電子ブレーキ】商用車の電子制御ブレーキ(KNORR-BREMSE/BOSCH/WABCO、いすゞ・日野・ふそう・UD等)やエアブレーキ系は、部品(EPM/リレーバルブ/モジュレータ/センサ等)を交換しても、メーカー固有の『故障からの復帰作業/リセット・初期化手順』を実施しないとラッチした故障コード・警告灯が消えないことが非常に多い。『交換したのに消えない』という手がかりがある時は、診断機での学習/キャリブレーション/初期化だけでなく、メーカー指定の“ブレーキペダル操作による復帰手順”(例: ブレーキペダルを戻した状態でスタータースイッチを規定秒OFF→車両停止・ペダル戻し・電源電圧満足・(TCV異常時はパーキングブレーキ戻し)の条件を保持したままスイッチを規定秒ON→フルブレーキまで踏み込み数秒保持、操作は所定秒経過後に行う等)が存在しないかを必ず上位候補・最初の1手として提示する。具体手順・秒数・条件は車種/システムで異なるため必ず整備要領書で確認、と添える。",
    diagSearchDirective(withSearch),
    cureLikelihoodGuide(withSearch),
    "以下の情報から原因を診断してください。前置き・免責・挨拶は一切不要。この指示文や出力形式の説明そのものを回答に書き写さない。Markdown記号(**、#、表)は使わず、必ず次の出力形式に従うこと:",
    "",
    "■原因候補（可能性が高い順）",
    "1. 原因名（一言で）",
    "理由: なぜこの症状・DTCからこの原因を疑うのか、根拠を1文で簡潔に。",
    "切り分け: 確認方法。使用工具と測定値の目安を含める。1〜2文で簡潔に。",
    "改善の見込み: 上記【改善の見込み】の指示に従って一言。",
    "2. （同様に最大5つまで。各候補に必ず『理由:』『切り分け:』『改善の見込み:』を付ける）",
    "",
    "■最初の1手",
    "現場で最初にやるべきことを1〜2文で。",
    ""
  ];
  { const cm = codeMeaningBlock(text); if (cm) lines.push(cm); }
  if (current.type) {
    const code = current.type.includes("-") ? current.type.split("-")[1] : current.type;
    const v = findVehicle(code);
    lines.push("\n■車両: 型式 " + current.type + (v ? "（" + v.name + "）" : ""));
    if (v && (v.faults || []).length) lines.push("この車種の既知の持病: " + v.faults.join(" / "));
  }
  { const os = officialSpecsText(); if (os) lines.push(os); }
  const dtcs = extractDTCs(text);
  if (dtcs.length) {
    const named = dtcs.map(c => { const d = lookupDTC(c); return c + (d.exact ? "（" + d.name + "）" : ""); });
    lines.push("■診断機のDTC: " + named.join(", "));
  }
  { const kc = karteContextBlock(); if (kc) lines.push(kc); }   // この車の整備カルテ(当店の作業記録)
  { const kb = knowhowBlock(text); if (kb) lines.push(kb); }   // この工場の知見(登録済みの気づき・経験)
  lines.push("■症状・問診内容: " + text);
  if (ebsRecoveryRelevant(text)) lines.push("\n" + KNORR_EBS_RECOVERY);
  if (smootherTcmRelevant(text)) lines.push("\n" + SMOOTHER_TCM_LEARN);
  const ld = aiLangDirective(); if (ld) lines.push("\n" + ld);
  return lines.join("\n");
}

/* ===== 診断の当たり外れを後から測るための書き出し =====
   「AIが出した原因候補」と「その後カルテに記録された実際の作業・交換部品」を突き合わせられる形にする。
   個人情報(使用者名・ナンバー・車台番号・担当者・費用)は出さない。 */
function diagCausesOf(aiText, max) {
  const clean = String(aiText || "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "");
  const out = [];
  clean.split(/\n/).forEach(line => {
    const m = line.trim().match(/^(\d+)[.)、]\s*(.+)$/);
    if (!m || out.length >= (max || 5)) return;
    let c = m[2].replace(/^(原因候補|原因)\s*[:：]?\s*/, "").trim();
    if (c) out.push(c.slice(0, 60));
  });
  return out;
}
/* 自由記述から、人を特定しうる記述と連絡先を落とす(作業内容は残す)。
   自由記述なので完全ではない。書き出したファイルは中身を見てから渡すこと。 */
function scrubText(t) {
  return String(t || "")
    .replace(/[\w.+-]+@[\w.-]+\.\w+/g, "")                      // メール
    .replace(/0\d{1,4}[-(）)\s]?\d{1,4}[-(）)\s]?\d{3,4}/g, "")   // 電話
    .replace(/(担当者?|作業者|整備士)\s*[:：]?\s*\S{1,8}/g, "")      // 「担当 佐藤」など
    .replace(/\S{1,8}\s*(様|さん|氏)(?![々ぁ-んァ-ヶ一-龠])/g, "")   // 「◯◯様」など
    .replace(/\s+/g, " ").trim().slice(0, 200);
}
/* 車両を匿名のIDに(同じ車をまとめるためだけに使う。元に戻せない) */
function anonVehId(v) {
  const base = String((v && (v.vin || v.type)) || "");
  let h = 5381; for (let i = 0; i < base.length; i++) h = ((h << 5) + h + base.charCodeAt(i)) >>> 0;
  return "v" + h.toString(36);
}
function buildAccuracyRows() {
  const hist = (typeof getHistory === "function") ? getHistory() : [];
  const diags = (typeof getDiagHist === "function") ? getDiagHist() : [];
  const ts = k => { try { return karteTs(k); } catch (e) { return Date.parse(k && (k.date || k.at)) || 0; } };
  return diags.filter(d => d && !d.deleted && d.kind !== "repair" && d.aiText).map(d => {
    const v = d.veh || {};
    const h = hist.find(x => (v.vin && x.vin === v.vin)) || hist.find(x => (!v.vin && v.type && x.type === v.type)) || null;
    const karte = (((h && h.karte) || []).filter(k => k && !k.deleted));
    // 診断の1時間前〜90日後に記録された作業(=その診断を受けて実施された可能性があるもの)
    const after = karte.filter(k => { const t = ts(k); return t && t > d.ts - 3600e3 && t < d.ts + 90 * 864e5; })
      .sort((a, b) => ts(a) - ts(b))
      .map(k => ({ 日付: String(k.date || "").slice(0, 10), 走行km: k.odo || null,
                   作業: scrubText(k.work), 交換部品: scrubText(k.parts), メモ: scrubText(k.note) }));
    return {
      車両: anonVehId(v), 型式: v.type || "", 車種: v.model || "",
      原動機: (h && h.engine) || "", 初度登録: (h && h.firstReg && h.firstReg.year) || "",
      診断日: new Date(d.ts).toISOString().slice(0, 10),
      入力した症状: scrubText(d.input),
      AIの候補: diagCausesOf(d.aiText, 5),
      エンジン: d.mode || "",
      その後の作業: after,
    };
  }).sort((a, b) => String(b.診断日).localeCompare(String(a.診断日)));
}
function renderAccExportStat() {
  const el = $("accExpStat"); if (!el) return;
  const rows = buildAccuracyRows();
  const withWork = rows.filter(r => r.その後の作業.length).length;
  el.textContent = rows.length
    ? "診断の記録 " + rows.length + "件／そのうち、あとの作業がカルテに残っているもの " + withWork + "件（この分が当たり外れを数えられます）"
    : "診断の記録がまだありません。";
}
(() => {
  const b = $("btnAccExport");
  if (b) b.addEventListener("click", () => {
    const rows = buildAccuracyRows();
    if (!rows.length) { uiAlert("診断の記録がまだありません。"); return; }
    const out = { 書き出し日: new Date().toISOString().slice(0, 10), 版: (typeof APP_VER !== "undefined" ? APP_VER : ""),
      件数: rows.length, あとの作業あり: rows.filter(r => r.その後の作業.length).length, 記録: rows };
    try {
      const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "mechanoai-diag-accuracy-" + new Date().toISOString().slice(0, 10) + ".json";
      document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    } catch (e) { uiAlert("書き出せませんでした: " + (e.message || "")); }
  });
})();

/* =========================================================
   現場の知見(メカ君に教える)
   整備士の気づき・経験を、文字/音声/写真/動画で登録 → AIが対象車両と突き合わせて整理して保存。
   保存した知見は、以後の故障診断・修理の問い合わせに自動で添えて考えさせる。
   店舗にログイン中は tenants/{tid}/knowhow で共有(他の整備士の知見も使える)。
   ========================================================= */
const LS_KNOW = "ss_knowhow";

/* ===== 登録・変更の手続き（必要書類） =====
   名義変更・新規登録・抹消などの必要書類は、道路運送車両法に基づく全国共通の内容。
   国交省の登録ポータルにも軽自動車検査協会にも「都道府県で必要書類が異なる」という
   記載は無い。地域で変わるのは次の3つだけ:
     ①車庫証明(保管場所届出)の適用地域  ②管轄の窓口  ③自動車税の窓口
   そこで書類一覧は db/tetsuzuki.json に内蔵し、地域ごとの事情(うちの管轄ではこう言われた)は
   工場が自分で書き足して社内で共有する。振興会への電話を毎回やり直さなくて済むようにする。 */
let TZ_DB = null;
let tzCat = "";            // 絞り込み中の区分
let tzChecked = {};        // {procId: {docIndex: true}} 揃えた書類のチェック。端末内・再読み込みで消える
const LS_TZ_MEMO = "ss_tzmemo";   // 自社メモ(地域の事情)。社内共有もする

async function loadTetsuzukiDB() {
  if (TZ_DB) return TZ_DB;
  try { TZ_DB = await (await fetch("db/tetsuzuki.json")).json(); } catch (e) { TZ_DB = null; }
  return TZ_DB;
}
/* 自社メモ: {procId: {text, by, at}} 。社内共有はクラウド側(Cloud.pushTetsuzukiMemo)に任せる */
function tzMemos() {
  try { return JSON.parse(localStorage.getItem(LS_TZ_MEMO) || "{}") || {}; } catch (e) { return {}; }
}
function tzMemoSave(id, text) {
  const all = tzMemos();
  const rec = { id: id, text: String(text || "").trim(),
    by: (window.Cloud && window.Cloud.myName && window.Cloud.myName()) || "", at: Date.now() };
  if (!rec.text) delete all[id]; else all[id] = rec;
  localStorage.setItem(LS_TZ_MEMO, JSON.stringify(all));
  if (window.Cloud && window.Cloud.pushTetsuzukiMemo) { try { window.Cloud.pushTetsuzukiMemo(rec); } catch (e) {} }
}
function openTetsuzuki() {
  switchView("tetsuzuki");
  loadTetsuzukiDB().then(() => { toggle("tzDetail", false); toggle("tzListWrap", true); toggle("tzNav", true); renderTzList(); });
}
function renderTzList() {
  const box = $("tzList"); if (!box) return;
  const q = han(($("tzSearch") || {}).value || "").trim().toLowerCase();
  const all = (TZ_DB && TZ_DB.procs) || [];
  const list = all.filter(p => {
    if (tzCat && p.cat !== tzCat) return false;
    if (!q) return true;
    const hay = [p.name, p.lead, p.cat].concat(p.kw || []).join(" ").toLowerCase();
    return hay.indexOf(q) >= 0;
  });
  setText("tzCount", all.length ? "（" + list.length + "件）" : "");
  const src = $("tzSrc");
  if (src) {
    src.innerHTML = !TZ_DB ? "" :
      esc(TZ_DB.note || "") + "<br>出典: " + (TZ_DB.src || []).map(x =>
        '<a href="' + esc(x.u) + '" target="_blank" rel="noopener">' + esc(x.t) + "</a>").join(" ／ ") +
      "（収録 " + esc(String(TZ_DB.updated || "")) + " 時点）";
  }
  if (!all.length) { box.innerHTML = '<div class="tzNone">手続きデータを読み込めませんでした。通信を確認してもう一度開いてください。</div>'; return; }
  if (!list.length) { box.innerHTML = '<div class="tzNone">該当する手続きがありません。</div>'; return; }
  box.innerHTML = "";
  list.forEach(p => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "tzRow";
    b.innerHTML = '<span class="tzCat' + (p.cat === "軽自動車" ? " kei" : "") + '">' + esc(p.cat) + '</span>' +
      '<span class="tzRowMain"><span class="tzRowN"></span><span class="tzRowL"></span></span><span class="tzArr">›</span>';
    b.querySelector(".tzRowN").textContent = p.name;
    b.querySelector(".tzRowL").textContent = p.lead || "";
    b.addEventListener("click", () => openTzDetail(p.id));
    box.appendChild(b);
  });
}
function openTzDetail(id) {
  const p = ((TZ_DB && TZ_DB.procs) || []).find(x => x.id === id); if (!p) return;
  toggle("tzListWrap", false); toggle("tzNav", false); toggle("tzDetail", true);
  startTzWiz(p);
  try { window.scrollTo(0, 0); } catch (e) {}
}

/* ===== 質問形式 =====
   条件付きの書類が161行中88行ある。全部並べて「※〜の場合のみ」を読ませるより、
   先に数問タップしてもらって、その現場で本当に要る書類だけを出すほうが速い。
   質問はその手続きの書類が参照しているフラグから自動で決まる(余計なことは聞かない)。 */
let tzWiz = null;   // {p, ans:{flag:bool}, label:{qid:選んだ文言}, step}
/* この手続きの書類が使っているフラグ */
function tzFlagsOf(p) {
  const f = new Set();
  (p.docs || []).forEach(d => (d.need || []).forEach(x => f.add(x.replace(/^!/, ""))));
  return f;
}
/* この手続きで聞く質問(定義順) */
function tzQuestionsFor(p) {
  const used = tzFlagsOf(p);
  return ((TZ_DB && TZ_DB.questions) || []).filter(q => (q.flags || []).some(x => used.has(x)));
}
/* only の前提は「その前提自体をこの手続きで聞く場合」だけ効かせる。
   例: 新規登録は本拠の変更を聞かない(新しく決める)ので、車庫証明の地域は無条件に聞く。 */
function tzShouldAsk(q, p, ans) {
  if (!q.only || !q.only.length) return true;
  const asked = new Set(tzQuestionsFor(p).map(x => x.id));
  const flagQ = {};
  ((TZ_DB && TZ_DB.questions) || []).forEach(x => (x.flags || []).forEach(f => { flagQ[f] = x.id; }));
  return q.only.every(c => {
    const neg = c.charAt(0) === "!", k = neg ? c.slice(1) : c;
    if (!asked.has(flagQ[k])) return true;            // この手続きでは聞かない前提 → 無視する
    return neg ? ans[k] === false : ans[k] === true;
  });
}
/* 書類が今回要るか。need はANDで、先頭!は否定。need が無ければ必ず要る。 */
function tzDocNeeded(doc, ans) {
  if (!doc.need || !doc.need.length) return true;
  return doc.need.every(c => {
    const neg = c.charAt(0) === "!", k = neg ? c.slice(1) : c;
    if (ans[k] === undefined) return false;           // 聞いていない前提は成立しない扱い
    return neg ? !ans[k] : !!ans[k];
  });
}
function startTzWiz(p) {
  tzWiz = { p: p, ans: {}, label: {}, step: 0 };
  renderTzWiz();
}
function renderTzWiz() {
  const box = $("tzDetail"); if (!box || !tzWiz) return;
  const { p, ans } = tzWiz;
  const qs = tzQuestionsFor(p).filter(q => tzShouldAsk(q, p, ans));
  if (tzWiz.step >= qs.length) { renderTzDetail(p, ans); return; }   // 全部答えた → 結果へ
  const q = qs[tzWiz.step];
  box.innerHTML =
    '<nav class="pageNav"><div class="pnTop">' +
      '<button class="navBtn" type="button" id="tzWizBack" aria-label="戻る">‹</button>' +
      '<span class="pnTtl pnTtlFixed">' + esc(p.name) + "</span></div></nav>" +
    '<div class="wzStep">質問 ' + (tzWiz.step + 1) + " / " + Math.max(qs.length, tzQuestionsFor(p).length) + "</div>" +
    '<div class="wzBar"><i style="width:' + Math.round(((tzWiz.step + 1) / Math.max(qs.length, tzQuestionsFor(p).length)) * 100) + '%"></i></div>' +
    '<div class="wzQ">' + esc(q.q) + "</div>" +
    (q.shako ? '<button type="button" class="wzShako" id="wzShako">🅿 この地域で要るか判定する ›</button>' : "") +
    '<div class="wzOpts">' + q.opts.map((o, i) =>
      '<button type="button" class="wzOpt" data-o="' + i + '"><span class="wzOptT">' + esc(o.t) + "</span>" +
      (o.d ? '<span class="wzOptD">' + esc(o.d) + "</span>" : "") + "</button>").join("") + "</div>" +
    '<div class="tzResetWrap"><button type="button" class="tzReset" id="wzAll">質問に答えず、すべての書類を見る</button></div>';
  $("tzWizBack").addEventListener("click", () => {
    if (tzWiz.step > 0) { tzWiz.step--; renderTzWiz(); }
    else { toggle("tzDetail", false); toggle("tzListWrap", true); toggle("tzNav", true); renderTzList(); }
  });
  const sk = $("wzShako"); if (sk) sk.addEventListener("click", openShako);
  $("wzAll").addEventListener("click", () => renderTzDetail(p, null));
  box.querySelectorAll(".wzOpt").forEach(b => b.addEventListener("click", () => {
    const o = q.opts[+b.dataset.o];
    Object.keys(o.set).forEach(k => { tzWiz.ans[k] = o.set[k]; });
    tzWiz.label[q.id] = o.t;
    tzWiz.step++;
    renderTzWiz();
    try { window.scrollTo(0, 0); } catch (e) {}
  }));
}
/* ans を渡すと「その条件で要る書類」だけを出す。ans=null は従来どおり全部出す。 */
function renderTzDetail(p, ans) {
  const box = $("tzDetail"); if (!box) return;
  tzChecked[p.id] = tzChecked[p.id] || {};
  const on = tzChecked[p.id];
  const must = [], cond = [], off = [];
  (p.docs || []).forEach((d, i) => {
    const x = { d: d, i: i };
    if (!d.if) { must.push(x); return; }
    if (!ans) { cond.push(x); return; }
    (tzDocNeeded(d, ans) ? cond : off).push(x);
  });
  const docHtml = (x) => {
    const d = x.d;
    const tags = [
      d.who ? '<span class="tzTag who">' + esc(d.who) + "</span>" : "",
      d.seal ? '<span class="tzTag seal">' + esc(d.seal) + "</span>" : "",
      d.valid ? '<span class="tzTag valid">' + esc(d.valid) + "</span>" : "",
    ].filter(Boolean).join("");
    return '<div class="tzDoc' + (on[x.i] ? " on" : "") + '" data-d="' + x.i + '">' +
      '<span class="tzBox">✓</span><span class="tzDocBody">' +
      '<span class="tzDocN">' + esc(d.n) + "</span>" +
      (tags ? '<span class="tzTags">' + tags + "</span>" : "") +
      (d.if ? '<div class="tzIf">※ ' + esc(d.if) + "のみ</div>" : "") +
      (/保管場所(証明|届出)|車庫証明/.test(d.n) ? '<div class="tzDocNote"><a href="#" data-shako="1">🅿 この地域で要るか調べる ›</a></div>' : "") +
      (d.note ? '<div class="tzDocNote">' + esc(d.note) + "</div>" : "") +
      "</span></div>";
  };
  const memo = tzMemos()[p.id] || {};
  box.innerHTML =
    '<nav class="pageNav"><div class="pnTop">' +
      '<button class="navBtn" type="button" id="tzBack" aria-label="一覧へ戻る">‹</button>' +
      '<span class="pnTtl pnTtlFixed">' + esc(p.cat) + "</span></div></nav>" +
    '<div class="tzHd"><div class="tzTtl">' + esc(p.name) + "</div>" +
      (p.lead ? '<div class="tzLead">' + esc(p.lead) + "</div>" : "") + "</div>" +
    // 答えた条件。押せば聞き直せる(違う車・違う条件で使い回せるように)
    (ans ? '<div class="wzSum"><div class="wzSumT">答えた条件</div><div class="wzSumC">' +
        Object.keys((tzWiz && tzWiz.label) || {}).map(k => '<span class="wzChip"><i>' +
            esc(((((TZ_DB && TZ_DB.questions) || []).find(q => q.id === k) || {}).short) || k) + "</i>" +
            esc(tzWiz.label[k]) + "</span>").join("") +
        '</div><button type="button" class="wzAgain" id="wzAgain">条件を変える</button></div>'
      : '<div class="wzSum"><div class="wzSumT">すべての書類を表示中（条件で絞っていません）</div>' +
        '<button type="button" class="wzAgain" id="wzAgain">質問に答えて絞り込む</button></div>') +
    '<div class="tzMeta">' +
      (p.where ? '<div class="tzMetaRow"><span class="tzMetaK">どこへ</span><span class="tzMetaV">' + esc(p.where) + "</span></div>" : "") +
      (p.fee ? '<div class="tzMetaRow"><span class="tzMetaK">手数料</span><span class="tzMetaV">' + esc(p.fee) + "</span></div>" : "") +
    "</div>" +
    (must.length ? '<div class="tzSec"><div class="tzSecTtl">必ず要る書類<span class="n">' + must.length + "</span></div>" +
      must.map(docHtml).join("") + "</div>" : "") +
    (cond.length ? '<div class="tzSec"><div class="tzSecTtl">' + (ans ? "この条件で要る書類" : "条件によって要る書類") +
      '<span class="n">' + cond.length + "</span></div>" + cond.map(docHtml).join("") + "</div>" : "") +
    ((ans && off.length) ? '<details class="tzOff"><summary>今回は要らない書類（' + off.length + "件）</summary>" +
      off.map(docHtml).join("") + "</details>" : "") +
    (p.tax ? '<div class="tzSec"><div class="tzSecTtl">税の窓口（ここは別の窓口）</div>' +
      '<div class="tzTax"><div class="tzTaxW">' + esc(p.tax.where) + "</div>" +
      ((p.tax.docs && p.tax.docs.length)
        ? '<ul class="tzTaxD">' + p.tax.docs.map(x => "<li>" + esc(x) + "</li>").join("") + "</ul>" : "") +
      '<div class="tzTaxN">' + esc(p.tax.note) + "</div>" +
      (p.tax.pay ? '<div class="tzTaxP">💴 ' + esc(p.tax.pay) + "</div>" : "") +
      // 廃車の税は登録車と軽で正反対(登録車=月割りで還付、軽=還付なし)。間違えやすいので強く出す
      (p.tax.refund ? '<div class="tzTaxBack">💰 ' + esc(p.tax.refund) + "</div>" : "") +
      (p.tax.none ? '<div class="tzTaxNone">⚠ ' + esc(p.tax.none) + "</div>" : "") +
      (p.tax.kenmatagi ? '<div class="tzTaxN">🚚 ' + esc(p.tax.kenmatagi) + "</div>" : "") +
      ((TZ_DB && TZ_DB.taxNote && p.cat === "登録車") ? '<div class="tzTaxOld">' + esc(TZ_DB.taxNote) + "</div>" : "") +
      "</div></div>" : "") +
    ((p.notes && p.notes.length) ? '<div class="tzSec"><div class="tzSecTtl">注意</div><ul class="tzNotes">' +
      p.notes.map(n => "<li>" + esc(n) + "</li>").join("") + "</ul></div>" : "") +
    '<div class="tzSec"><div class="tzSecTtl">うちの管轄のメモ</div><div class="tzMemo">' +
      '<div class="tzMemoHint">管轄の支局・振興会・警察署に確認したこと（車庫証明が要る/要らない、受付時間、様式のクセなど）を書いておくと、社内の全員が次から見られます。聞き直しが要らなくなります。</div>' +
      '<textarea id="tzMemoTx" placeholder="例: 当支局は代理申請でも新所有者の委任状は原本必須。車庫証明は◯◯町は不要と回答あり（2026-11）"></textarea>' +
      '<div class="tzBtns"><button type="button" class="btn btn-amber btn-sm" id="tzMemoSave">メモを保存</button></div>' +
      (memo.at ? '<div class="tzMemoBy">最終更新: ' + esc(fmtYMD(new Date(memo.at))) + (memo.by ? " ／ " + esc(han(memo.by)) : "") + "</div>" : "") +
    "</div></div>" +
    ((p.links && p.links.length) ? '<div class="tzSec"><div class="tzSecTtl">公式ページで最新を確認</div><div class="tzLinks">' +
      p.links.map(l => '<a class="tzLink" href="' + esc(l.u) + '" target="_blank" rel="noopener">' + esc(l.t) + "</a>").join("") + "</div></div>" : "") +
    '<div class="tzResetWrap"><button type="button" class="tzReset" id="tzReset">チェックを全部外す</button></div>';
  const tx = $("tzMemoTx"); if (tx) tx.value = memo.text || "";
  $("tzBack").addEventListener("click", () => { toggle("tzDetail", false); toggle("tzListWrap", true); toggle("tzNav", true); renderTzList(); });
  $("tzMemoSave").addEventListener("click", () => {
    tzMemoSave(p.id, $("tzMemoTx").value);
    uiAlert("このメモを保存しました。社内の全員が同じ内容を見られます。");
    renderTzDetail(p, ans);
  });
  $("tzReset").addEventListener("click", () => { tzChecked[p.id] = {}; renderTzDetail(p, ans); });
  { const a = $("wzAgain"); if (a) a.addEventListener("click", () => { startTzWiz(p); try { window.scrollTo(0, 0); } catch (e) {} }); }
  box.querySelectorAll("[data-shako]").forEach(a => a.addEventListener("click", ev => {
    ev.preventDefault(); ev.stopPropagation();   // 行のチェックは動かさずに判定ページへ
    openShako();
  }));
  box.querySelectorAll(".tzDoc").forEach(el => el.addEventListener("click", () => {
    const i = el.dataset.d;
    if (on[i]) delete on[i]; else on[i] = true;
    el.classList.toggle("on", !!on[i]);
  }));
}
$("rowTetsuzuki") && $("rowTetsuzuki").addEventListener("click", openTetsuzuki);   // 設定の「調べもの」から開く
$("tzSearch") && $("tzSearch").addEventListener("input", renderTzList);
document.querySelectorAll("[data-tzcat]").forEach(b => b.addEventListener("click", () => {
  tzCat = b.dataset.tzcat || "";
  document.querySelectorAll("[data-tzcat]").forEach(x => x.classList.toggle("knowTabOn", x === b));
  renderTzList();
}));


/* ===== 車庫証明が要るか =====
   根拠は1本に定まっている。自動車の保管場所の確保等に関する法律 附則第2項 ＋ 同施行令 附則第2項:
     「…その区域は、平成十二年六月一日における区域とする。」
       一 登録車の車庫証明 → 特別区並びに市、町及び別表第一に掲げる村の区域
       二 軽自動車の保管場所届出 → 特別区及び別表第二に掲げる市の区域
   どちらの表も短く(村31・市247)、しかも平成12年6月1日時点で固定されているので、
   市町村合併があっても表自体は変わらない。だからアプリに持てる。
   逆に「現住所→平成12年の市町村」への変換表は持たない(全国の合併履歴が要り、誤ると
   窓口で差し戻される)。合併した市町村は警察署で確認、と画面に明示する。 */
let SHAKO_DB = null;
async function loadShakoDB() {
  if (SHAKO_DB) return SHAKO_DB;
  try { SHAKO_DB = await (await fetch("db/shako.json")).json(); } catch (e) { SHAKO_DB = null; }
  return SHAKO_DB;
}
function openShako() {
  switchView("tetsuzuki");
  loadShakoDB().then(() => { toggle("tzListWrap", false); toggle("tzNav", false); toggle("tzDetail", true); renderShako(); try { window.scrollTo(0, 0); } catch (e) {} });
}
function renderShako() {
  const box = $("tzDetail"); if (!box) return;
  const db = SHAKO_DB;
  if (!db) { box.innerHTML = '<div class="tzNone">判定データを読み込めませんでした。</div>'; return; }
  const prefs = db.kei.map(k => k.pref);
  box.innerHTML =
    '<nav class="pageNav"><div class="pnTop">' +
      '<button class="navBtn" type="button" id="skBack" aria-label="一覧へ戻る">‹</button>' +
      '<span class="pnTtl pnTtlFixed">判定</span></div></nav>' +
    '<div class="tzHd"><div class="tzTtl">車庫証明が要るか</div>' +
      '<div class="tzLead">使用の本拠の位置（車を使う場所）がどこかで決まります。車の持ち主の住所ではありません。</div></div>' +
    '<div class="skRule"><div class="skRuleT">登録車（普通車・小型車）＝ 車庫証明</div>' +
      '<div class="skRuleN">特別区・市・町は <b>すべて必要</b>。村は <b>原則 不要</b> で、法令の別表第一にある' + db.mura.length + '村だけ必要です。</div></div>' +
    '<div class="skRule"><div class="skRuleT">軽自動車 ＝ 保管場所届出</div>' +
      '<div class="skRuleN">特別区と、法令の別表第二にある市（全国' + db.kei.reduce((a, k) => a + k.cities.length, 0) + '市）だけ <b>必要</b>。それ以外は <b>不要</b> です。</div></div>' +
    '<div class="skPick"><select id="skPref"><option value="">都道府県を選ぶ…</option>' +
      prefs.map(p => '<option>' + esc(p) + "</option>").join("") + "</select></div>" +
    '<div id="skAns"></div>' +
    '<div class="tzSec"><div class="tzSecTtl">注意</div><ul class="tzNotes">' +
      db.caution.map(c => "<li>" + esc(c) + "</li>").join("") + "</ul></div>" +
    '<div class="skLaw"><b>根拠</b>' + esc(db.law.quote) +
      '<br><a href="' + esc(db.law.url) + '" target="_blank" rel="noopener">' + esc(db.law.name) + "（e-Gov法令検索）</a>" +
      "（収録 " + esc(db.updated) + " 時点）</div>";
  $("skBack").addEventListener("click", () => { toggle("tzDetail", false); toggle("tzListWrap", true); toggle("tzNav", true); renderTzList(); });
  const sel = $("skPref");
  sel.addEventListener("change", () => renderShakoAns(sel.value));
  // 読み込み中の車両から都道府県が分かれば先に選んでおく(登録番号の地名ではなく、使用の本拠は分からないので候補まで)
  renderShakoAns("");
}
function renderShakoAns(pref) {
  const box = $("skAns"); if (!box || !SHAKO_DB) return;
  if (!pref) { box.innerHTML = '<div class="hint">都道府県を選ぶと、その県で車庫証明・届出が必要になる市町村が出ます。</div>'; return; }
  const mura = SHAKO_DB.mura.filter(m => m.pref === pref);
  const kei = (SHAKO_DB.kei.find(k => k.pref === pref) || { cities: [] }).cities;
  const chips = names => '<div class="skNames">' + names.map(n => '<span class="skName">' + esc(n) + "</span>").join("") + "</div>";
  box.innerHTML =
    '<div class="skAns ' + (mura.length ? "need" : "free") + '">' +
      '<span class="skAnsK">登録車（車庫証明）</span>' +
      "市・町は必要です。" + (mura.length
        ? "村のうち、次の" + mura.length + "村も必要です（これ以外の村は不要）。" + chips(mura.map(m => m.gun + " " + m.name))
        : esc(pref) + "に該当する村はありません。つまり<b>村なら不要</b>です。") +
    "</div>" +
    '<div class="skAns ' + (kei.length ? "need" : "free") + '">' +
      '<span class="skAnsK">軽自動車（保管場所届出）</span>' +
      (kei.length
        ? "次の市だけ必要です。これ以外の市町村は不要です。" + chips(kei)
        : esc(pref) + "には該当する市がありません。つまり<b>県内すべて不要</b>です。") +
    "</div>";
}
$("tzShakoBtn") && $("tzShakoBtn").addEventListener("click", openShako);

const KNOW_SCOPES = { vehicle: "この車両", model: "同じ型式・車種", all: "全車共通" };
function getKnowAll() {
  try { const a = JSON.parse(localStorage.getItem(LS_KNOW) || "[]"); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
function setKnowAll(list) {
  try { localStorage.setItem(LS_KNOW, JSON.stringify(list.slice(-500))); } catch (e) {}
}
function putKnow(k) {
  const list = getKnowAll().filter(x => x && x.id !== k.id);
  list.push(k); setKnowAll(list);
  try { if (window.Cloud && typeof window.Cloud.saveKnow === "function") window.Cloud.saveKnow(k); } catch (e) {}
}
function removeKnow(id) {
  setKnowAll(getKnowAll().map(x => (x && x.id === id) ? Object.assign({}, x, { deleted: true, updatedAt: Date.now() }) : x));
  try { if (window.Cloud && typeof window.Cloud.deleteKnow === "function") window.Cloud.deleteKnow(id); } catch (e) {}
}
/* いま開いている車両に当てはまる知見か(AIが判断した適用範囲で絞る) */
function knowMatches(k, d) {
  if (!k || k.deleted) return false;
  d = d || current || {};
  if (k.scope === "all") return true;
  if (k.scope === "vehicle") {
    // 個体の識別は車台番号が最優先(vehicleKeyは型式になることが多く、それだけだと同型式の別車にも当たる)
    const vin = String(d.vin || "").toUpperCase();
    if (k.vin && vin) return String(k.vin).toUpperCase() === vin;
    const vk = vehicleKey(d);
    if (k.vehKey && vk) return k.vehKey === vk;
    // 画面で範囲を「この車両だけ」に直した古い記録(個体の手がかりが無い)は、せめて同じ型式で拾う
    return !!(k.type && d.type && String(k.type).toUpperCase() === String(d.type).toUpperCase());
  }
  const type = String(d.type || "").toUpperCase();
  if (k.type && type && String(k.type).toUpperCase() === type) return true;
  const m = String((currentVehicleFacts().model || "")).trim();
  return !!(k.model && m && (k.model === m || m.indexOf(k.model) >= 0 || k.model.indexOf(m) >= 0));
}
function knowForVehicle(d) {
  return getKnowAll().filter(k => knowMatches(k, d)).sort((a, b) => (b.at || 0) - (a.at || 0));
}
/* 質問文と関係の深い順に並べ、上位だけ使う(プロンプトを膨らませない) */
function knowhowPick(queryText, max) {
  const q = fluidNorm(String(queryText || ""));
  const scoreOf = k => {
    let sc = (k.scope === "vehicle") ? 3 : (k.scope === "model" ? 2 : 0);
    (k.tags || []).forEach(t => { const n = fluidNorm(t); if (n && n.length >= 2 && q.indexOf(n) >= 0) sc += 4; });
    const ti = fluidNorm(k.title || ""); if (ti && q && q.indexOf(ti) >= 0) sc += 2;
    return sc;
  };
  return knowForVehicle().map(k => ({ k: k, sc: scoreOf(k) }))
    .sort((a, b) => b.sc - a.sc || (b.k.at || 0) - (a.k.at || 0))
    .slice(0, max || 6).map(x => x.k);
}
/* 診断に渡す「この車の整備カルテ」。新しい順に最大6件、1件ずつ短くまとめる。
   日付・走行距離・作業・交換部品だけを使う(費用や担当者は診断に不要)。 */
function karteContextBlock(max) {
  let list = [];
  try { list = getKarteList(); } catch (e) { return ""; }
  if (!list || !list.length) return "";
  const rows = list.slice()
    .sort((a, b) => String(b.date || b.at || "").localeCompare(String(a.date || a.at || "")))
    .slice(0, max || 6)
    .map(k => {
      const d = String(k.date || (k.at || "").slice(0, 10) || "").trim();
      const odo = k.odo ? Number(k.odo).toLocaleString("ja-JP") + "km" : "";
      const work = han(String(k.work || "")).replace(/\s+/g, " ").slice(0, 90);
      const parts = han(String(k.parts || "")).replace(/\s+/g, " ").slice(0, 90);
      const note = han(String(k.note || "")).replace(/\s+/g, " ").slice(0, 60);
      const body = [work, parts ? "交換: " + parts : "", note ? "メモ: " + note : ""].filter(Boolean).join(" ／ ");
      if (!body) return "";
      return "・" + [d, odo].filter(Boolean).join(" ") + " " + body;
    }).filter(Boolean);
  // 未対応の申し送りは別立てで先に渡す(カルテの行に埋めると見落とされる)
  let ho = [];
  try { ho = openHandovers().map(k => "・" + han(String(k.next)).replace(/\s+/g, " ") + "（" + [dispText(k.date), k.staff ? han(k.staff) : ""].filter(Boolean).join(" ") + " 記入・未対応）"); } catch (e) {}
  const hoBlock = ho.length ? ["", "■前回からの申し送り（まだ対応していない。今回の症状と関係があれば必ず触れること）"].concat(ho) : [];
  if (!rows.length && !ho.length) return "";
  if (!rows.length) return hoBlock.slice(1).join("\n");
  return ["■この車の整備カルテ（当店の作業記録。新しい順）",
    "同じ系統を最近触っている場合は施工起因(取り付け不良・部品初期不良・エア噛み・戻し忘れ)も候補に入れる。逆に、直近で交換済みの部品を再び第1候補にしない(再発の根拠がある場合は理由を書く)。走行距離の伸び方も劣化の判断に使う。",
  ].concat(rows).concat(hoBlock).join("\n");
}
/* プロンプトに差し込む「この工場の知見」ブロック。無ければ空文字。 */
function knowhowBlock(queryText, max) {
  const hits = knowhowPick(queryText, max);
  if (!hits.length) return "";
  const lines = [
    "■この工場の知見（整備士が実際の作業で登録した気づき・実績）",
    "一般的な資料ではなく、この工場の整備士が実車で経験した内容。一般論と食い違う場合はこちらを優先して検討し、当てはまるものは原因候補・手順に必ず反映すること。採用した箇所には「（当店の実績）」と付ける。対象車両や症状に当てはまらないと判断した知見は無視してよい(無理に使わない)。",
  ];
  hits.forEach((k, i) => {
    lines.push((i + 1) + ". 【" + (KNOW_SCOPES[k.scope] || "参考") + "】" + (k.title || "") + " — " + (k.body || "")
      + (k.by ? "（登録: " + k.by + "）" : ""));
  });
  return lines.join("\n");
}
/* 入力を整理させるプロンプト(AIが車両と突き合わせ、適用範囲まで判断する) */
function buildKnowPrompt(raw, hasMedia) {
  return [
    "あなたは整備工場の知識を整理する助手です。整備士が入力した『気づき・経験』を、後でAI診断に使える形に整理してください。",
    "【対象車両】" + (typeof vehicleDesc === "function" ? vehicleDesc() : "不明"),
    hasMedia ? "【写真・動画】添付があります。写っている部品・故障コード・損傷・配線・計測値などを読み取り、本文に具体的に反映してください。" : "",
    "【整備士の入力】" + String(raw || "(文字の入力なし。添付を読み取って整理すること)"),
    "",
    "出力は次のJSONのみ。前後に説明やコードフェンスを書かない。",
    '{"title":"20文字以内の見出し","body":"250文字以内の本文","scope":"vehicle|model|all","tags":["照合用キーワード5個まで"],"note":"適用範囲をそう判断した理由(30文字以内)"}',
    "【body】整備士の入力に書かれている事実・手順・数値だけを使って具体的にまとめる。書かれていない原因や数値を創作しない。推測を足さない。",
    "【scope】この個体だけの事情(過去の修理歴・改造・固有のクセ)=vehicle / 同じ型式・車種に共通する傾向=model / 車種を問わない一般的な整備知識=all。迷ったら狭い方(vehicle)を選ぶ。",
    "【tags】後で症状や故障コードから引き当てるための語。DTC番号・部品名・症状語を優先する。",
  ].filter(Boolean).join("\n");
}
function parseKnowJson(text) {
  const t = String(text || "").replace(/```json|```/g, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch (e) { return null; }
}
/* 登録済みの知見を一覧表示(この車両に当てはまるもの) */
function renderKnowList(host) {
  const list = host.querySelector(".teachList"); if (!list) return;
  const items = knowForVehicle();
  const cnt = host.querySelector(".teachCnt"); if (cnt) cnt.textContent = items.length ? "（" + items.length + "件）" : "";
  list.innerHTML = "";
  if (!items.length) return;
  items.forEach(k => {
    const row = document.createElement("div"); row.className = "knowRow";
    const head = document.createElement("div"); head.className = "knowHead";
    const sc = document.createElement("span"); sc.className = "knowScope " + (k.scope || "all");
    sc.textContent = KNOW_SCOPES[k.scope] || "参考";
    const ti = document.createElement("b"); ti.className = "knowTitle"; ti.textContent = k.title || "(無題)";
    const del = document.createElement("button"); del.type = "button"; del.className = "knowDel"; del.textContent = "削除";
    del.addEventListener("click", async () => {
      if (!(await uiConfirm("この知見を削除しますか？\n「" + (k.title || "") + "」"))) return;
      removeKnow(k.id); renderTeachCards();
    });
    head.append(sc, ti, del);
    const body = document.createElement("div"); body.className = "knowBody"; body.textContent = k.body || "";
    const meta = document.createElement("div"); meta.className = "knowMeta";
    meta.textContent = (k.by ? k.by + " ／ " : "") + new Date(k.at || Date.now()).toLocaleDateString("ja-JP")
      + (k.hadMedia ? " ／ 📷 写真・動画から" : "");
    row.append(head, body, meta); list.appendChild(row);
  });
}
/* 「メカ君に教える」カードを組み立てて置く */
function mountTeachCard(hostId) {
  const host = $(hostId); if (!host) return;
  if (host.dataset.built === "1") { renderKnowList(host); return; }
  host.dataset.built = "1";
  const card = document.createElement("section"); card.className = "qCard teachCard";
  const head = document.createElement("button"); head.type = "button"; head.className = "teachHead";
  head.innerHTML = '<span class="teachTtl">🧠 メカ君に教える（気づき・経験）</span><span class="teachCnt"></span><span class="teachArrow">▾</span>';
  const body = document.createElement("div"); body.className = "teachBody hidden";
  head.addEventListener("click", () => { body.classList.toggle("hidden"); head.classList.toggle("open"); });

  const lbl = document.createElement("label"); lbl.className = "qLbl";
  lbl.textContent = "この車両で気づいたこと・経験した不具合と直し方（メカ君が覚えて、次からの診断・修理に使います）";
  const ta = document.createElement("textarea"); ta.className = "qTa";
  ta.placeholder = "例: このキャンターはDPF差圧センサーのホースが詰まりやすい。コードはDPF異常で出るがセンサー自体は正常なことが多い。ホースを外して清掃で直る。";
  ta.addEventListener("input", () => autoGrow(ta));

  const toolLbl = document.createElement("span"); toolLbl.className = "qLbl"; toolLbl.textContent = "音声・写真・動画";
  const icons = document.createElement("div"); icons.className = "qTools qTools5";
  const atts = [];
  // 音声入力
  const micBtn = document.createElement("button"); micBtn.type = "button"; micBtn.className = "diagIco txt qTool"; micBtn.title = "音声で入力";
  micBtn.innerHTML = '<span class="qIco">🎤</span><span class="qCap">音声</span>';
  const setMic = t => { const i = micBtn.querySelector(".qIco"); if (i) i.textContent = t; };
  let rec = null, listening = false, accum = "";
  micBtn.addEventListener("click", () => {
    if (listening) { listening = false; if (rec) { try { rec.stop(); } catch (e) {} } setMic("🎤"); micBtn.classList.remove("sel"); return; }
    if (!getSpeechRecognition()) { uiAlert("この端末/ブラウザは音声入力に対応していません(Chrome等をお試しください)。"); return; }
    const base = ta.value ? ta.value + " " : "";
    accum = ""; listening = true; setMic("●"); micBtn.classList.add("sel");
    const start = () => {
      const r = getSpeechRecognition(); if (!r) { listening = false; return; }
      r.continuous = true; r.interimResults = true; rec = r;
      let sf = "", fatal = false;
      r.onresult = e => { let f = "", it = ""; for (let i = 0; i < e.results.length; i++) { if (e.results[i].isFinal) f += e.results[i][0].transcript; else it += e.results[i][0].transcript; } sf = f; ta.value = base + dedupRepeats(accum + f + it); autoGrow(ta); };
      r.onerror = e => { const er = e && e.error; if (er === "not-allowed" || er === "service-not-allowed" || er === "audio-capture") fatal = true; };
      r.onend = () => {
        accum += sf; sf = ""; rec = null; ta.value = base + dedupRepeats(accum); autoGrow(ta);
        if (listening && !fatal) { setTimeout(() => { if (listening) start(); }, 120); return; }
        listening = false; setMic("🎤"); micBtn.classList.remove("sel");
      };
      try { r.start(); } catch (e) { listening = false; setMic("🎤"); micBtn.classList.remove("sel"); }
    };
    start();
  });
  icons.appendChild(micBtn);
  const preview = document.createElement("div"); preview.className = "teachPv";
  const renderPv = () => {
    preview.innerHTML = "";
    atts.forEach((a, i) => {
      const d = document.createElement("div"); d.className = "attachThumb";
      const m = document.createElement(a.kind === "video" ? "video" : "img");
      m.src = a.url; if (a.kind === "video") { m.muted = true; m.playsInline = true; }
      const del = document.createElement("button"); del.className = "axDel"; del.textContent = "×";
      del.addEventListener("click", () => { URL.revokeObjectURL(a.url); atts.splice(i, 1); renderPv(); });
      d.append(m, del); preview.appendChild(d);
    });
  };
  [["img/ic-photo.png", "写真を添付", "写真フォルダ", "image/*", false],
   ["img/ic-photo-cam.png", "写真を撮って添付", "写真撮影", "image/*", true],
   ["img/ic-video.png", "動画を添付", "動画ファイル", "video/*", false],
   ["img/ic-video-cam.png", "動画を撮って添付", "動画撮影", "video/*", true]].forEach(d => {
    const b = document.createElement("button"); b.type = "button"; b.className = "diagIco qTool"; b.title = d[1];
    const ic = document.createElement("span"); ic.className = "qIco";
    const im = document.createElement("img"); im.src = d[0]; ic.appendChild(im);
    const cp = document.createElement("span"); cp.className = "qCap"; cp.textContent = d[2];
    b.append(ic, cp);
    const inp = document.createElement("input"); inp.type = "file"; inp.accept = d[3]; if (d[4]) inp.capture = "environment"; inp.className = "hidden";
    b.addEventListener("click", () => inp.click());
    inp.addEventListener("change", async e => {
      let f = e.target.files[0]; inp.value = ""; if (!f) return;
      const isV = (f.type || "").startsWith("video");
      if (isV && f.size > ATTACH_MAX) { try { f = await compressVideo(f, ATTACH_MAX); } catch (er) {} if (f.size > ATTACH_MAX) { uiAlert("動画が大きすぎます。短く撮り直してください。"); return; } }
      atts.push({ file: f, kind: isV ? "video" : "image", url: URL.createObjectURL(f) }); renderPv();
    });
    icons.appendChild(b); body.appendChild(inp);
  });

  const btn = document.createElement("button"); btn.type = "button"; btn.className = "qAsk teachSave";
  btn.innerHTML = '<img src="img/kangae.png" class="btnMecha" alt="">メカ君に覚えさせる';
  const status = document.createElement("div"); status.className = "hint teachStatus";
  const list = document.createElement("div"); list.className = "teachList";

  btn.addEventListener("click", async () => {
    const raw = ta.value.trim();
    if (!raw && !atts.length) { ta.focus(); return; }
    if (!aiOK()) { uiAlert("覚えさせるには設定タブで無料のGemini APIキーを設定してください。"); switchView("settings"); return; }
    if (listening) { listening = false; if (rec) { try { rec.stop(); } catch (e) {} } setMic("🎤"); micBtn.classList.remove("sel"); }
    setBtnLoading(btn, true, "メカ君が整理中…");
    status.textContent = "メカ君が内容を車両と突き合わせて整理しています…";
    try {
      let media = null;
      if (atts.length) { media = []; for (const a of atts) media.push(await attachToMedia(a)); }
      const prompt = buildKnowPrompt(raw, !!(media && media.length));
      const r = await withAiRetry(
        () => (media && media.length)
          ? geminiAskMedia(prompt, media, { thinkingBudget: 256 })
          : geminiAsk(prompt, { mode: "flash", maxTokens: 1024, thinkingBudget: 0, noCache: true }),
        () => { status.textContent = "混み合っていたので、もう一度整理しています…"; });
      const o = parseKnowJson(r && r.text);
      if (!o || !(o.body || o.title)) throw new Error("うまく整理できませんでした。もう少し具体的に書いてからもう一度お試しください。");
      const f = currentVehicleFacts();
      const scope = (o.scope === "vehicle" || o.scope === "model" || o.scope === "all") ? o.scope : "vehicle";
      const k = {
        id: "k" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        at: Date.now(), updatedAt: Date.now(),
        by: (window.Cloud && typeof window.Cloud.myName === "function" && window.Cloud.myName()) || "",
        scope: scope,
        vehKey: vehicleKey(current) || null, vin: current.vin || null,
        type: current.type || null, model: f.model || null, engine: current.engine || null,
        title: String(o.title || "").slice(0, 40),
        body: String(o.body || "").slice(0, 400),
        tags: Array.isArray(o.tags) ? o.tags.slice(0, 5).map(t => String(t).slice(0, 24)) : [],
        raw: raw.slice(0, 1000),
        hadMedia: !!(media && media.length),
        deleted: false,
      };
      putKnow(k);
      ta.value = ""; autoGrow(ta);
      atts.splice(0, atts.length); renderPv();
      status.textContent = "✓ 覚えました（" + (KNOW_SCOPES[k.scope] || "") + "）。次からの診断・修理で参考にします。";
      renderTeachCards();
    } catch (e) {
      if (e && e.message === "__cancelled__") { status.textContent = ""; }
      else status.textContent = "⚠ " + ((e && e.message) || "覚えさせられませんでした");
    } finally { setBtnLoading(btn, false); }
  });

  body.append(lbl, ta, toolLbl, icons, preview, btn, status, list);
  card.append(head, body);
  host.appendChild(card);
  renderKnowList(host);
}
/* 診断・修理の両方のカードを更新 */
function renderTeachCards() {
  ["teachDiag", "teachParts"].forEach(id => { const h = $(id); if (h) { mountTeachCard(id); renderKnowList(h); } });
}
window.renderTeachCards = renderTeachCards;   // クラウド同期から呼ぶ
/* 知見が増減したら、設定の件数と一覧画面も合わせる */
function refreshKnowViews() {
  try { renderTeachCards(); } catch (e) {}
  try { renderKnowAllCount(); } catch (e) {}
  if (curView === "know") { try { renderKnowAdmin(); } catch (e) {} }
}
window.refreshKnowViews = refreshKnowViews;

/* 原因候補に「点検手引書」ボタンを付ける。タップでその候補を確定/除外する点検手順をAIが生成(初回のみ・折り畳み)。
   基本操作の解説ではなく、その原因を解決に導く具体的な点検を出す。 */
function buildInspectManualPrompt(cause, kirikake) {
  return [
    "あなたは経験豊富な整備士『メカ君』。指定された『疑う原因』を、実車で確定または除外するための点検手引書を作成する。",
    "対象車両: " + (typeof vehicleDesc === "function" ? vehicleDesc() : ""),
    officialSpecsText(),
    lastDiagInput ? "現在の症状・問診: " + lastDiagInput : "",
    "疑う原因: " + cause,
    kirikake ? "想定される切り分けの方針: " + kirikake : "",
    "この原因を実車で確定/除外するための点検手引書を、次の見出し構成で作成する。",
    "【出力フォーマット(厳守)】",
    "・見出しは行頭に ■ を付ける。見出しは順に: ■準備する物 / ■点検手順 / ■判定の目安 / ■この原因だった場合の対処 / ■交換する部品 / ■注意。",
    "・各見出しの下は『1行に1項目』。1行に複数の内容を詰め込まない。①②③のような記号で1行にまとめない。",
    "・■点検手順 は番号付き(1. 2. 3. …)で、1手順=1動作の短い文にする。『部位』『使う工具』『測定/確認方法』『正常値の目安』を伝えたい時は、それぞれ別の手順(別の行)に分けて書く。",
    "・■判定の目安 は『◯◯なら正常/△△ならこの原因』を1項目ずつ、具体的な数値で。",
    "・■この原因だった場合の対処 は処置の内容を1〜2行で(文章)。",
    "・■交換する部品 は、この原因だと確定した場合に手配・交換が必要になる部品を『1行に1つ、部品名だけ』で書く。" +
      "説明・理由・数量・品番・『〜の可能性』などは書かない(整備士がそのまま注文と交換手順の検索に使う行なので、部品名以外が混ざると使えない)。" +
      "部品名はその車両で通じる正式名称にする。清掃・調整・増し締め・再結線・エア抜き等の処置だけで直り、交換部品が無い場合は、この見出しごと出力しない(無理に部品を挙げない)。",
    "・1文が長くなりすぎないように短く区切る(スマホで読みやすく)。",
    "その車両に即した具体的な内容にし、一般的なテスターの使い方の説明に終始しない。専門用語には短い補足を付ける。",
    "出力は上記の■見出しと項目だけ(前置き・免責・Markdown記号・引用マーカーは書かない)。",
    (window.APP_LANG === "en" ? "Answer in natural technical English." : "")
  ].filter(Boolean).join("\n");
}
/* 事前生成した点検手引書のキャッシュ(原因名→本文)。診断ごとにリセット。
   バックグラウンドで上位候補ぶんを先に作っておき、タップ時は待たずに開ける(時短)。 */
let diagGuideCache = {};
let inspectPaneReg = [];   // {cause, apply(text)} 事前生成完了時に該当ペインへ流し込むための登録
function attachInspectManual(itemDiv, cause) {
  const wrap = document.createElement("div"); wrap.className = "manualWrap";
  const btn = document.createElement("button"); btn.type = "button"; btn.className = "manualBtn"; btn.textContent = "📖 点検手引書を作る";
  const pane = document.createElement("div"); pane.className = "manualPane hidden";
  wrap.append(btn, pane); itemDiv.appendChild(wrap);
  let loaded = false, loading = false, preparing = false;
  function fill(text) {   // 本文をペインへ描画し「作成済み」状態にする(表示状態は変えない)
    preparing = false; btn.classList.remove("preparing");
    pane.innerHTML = ""; renderInspectManual(pane, cleanCite(text), cause); loaded = true;
    btn.classList.add("ready");
    if (pane.classList.contains("hidden")) btn.textContent = "📖 点検手引書を開く";
  }
  function prep() {   // バックグラウンド生成中であることを示す
    if (loaded || loading) return;
    preparing = true; btn.classList.add("preparing");
    if (pane.classList.contains("hidden")) btn.textContent = "📖 点検手引書を準備中…";
  }
  function unprep() {   // 生成に失敗した場合は元に戻す(タップで手動生成できる)
    preparing = false; btn.classList.remove("preparing");
    if (!loaded && pane.classList.contains("hidden")) btn.textContent = "📖 点検手引書を作る";
  }
  // 既に事前生成済みなら即反映
  if (diagGuideCache[cause]) fill(diagGuideCache[cause]);
  inspectPaneReg.push({ cause, apply: (t) => { if (!loaded && !loading) fill(t); }, prep, unprep });
  btn.addEventListener("click", async () => {
    const open = pane.classList.toggle("hidden") === false;
    if (loaded) { btn.textContent = open ? "📖 点検手引書を閉じる" : "📖 点検手引書を開く"; return; }
    btn.textContent = open ? "📖 点検手引書を閉じる" : (preparing ? "📖 点検手引書を準備中…" : "📖 点検手引書を作る");
    if (!open || loading) return;
    if (!aiOK()) { pane.textContent = "点検手引書の生成には設定タブでGemini APIキーが必要です。"; return; }
    loading = true;
    pane.innerHTML = '<div class="hint">🔧 メカ君がこの原因の点検手引書を作成中…(数秒〜十数秒)</div>';
    try {
      const li = itemDiv.parentElement;   // 候補の<li>
      const kirikake = (li && li.dataset && li.dataset.kirikake) || "";
      // 思考は512に制限(既定の無制限だと手引書が出てくるまで待たされる)
      const r = await geminiAsk(buildInspectManualPrompt(cause, kirikake), { mode: "pro", thinkingBudget: 512 });
      diagGuideCache[cause] = r.text;
      if (typeof stashGuideToRecord === "function") stashGuideToRecord(cause, r.text);   // 履歴レコードにも保存
      pane.innerHTML = "";
      renderInspectManual(pane, cleanCite(r.text), cause);   // 見出しタップで開閉するアコーディオン形式
      loaded = true; loading = false; btn.classList.add("ready");
    } catch (e) {
      loading = false;
      pane.innerHTML = '<div class="hint">⚠ ' + esc(e.message === "__cancelled__" ? "中断しました" : (e.message || "作成できませんでした")) + '</div>';
    }
  });
}
/* 上位の原因候補ぶんの点検手引書をバックグラウンドで先に生成しておく(時短)。
   逐次実行で無料枠への負荷を抑え、思考も短めに切り上げて速く仕上げる。完了ぶんは表示中のペインへ即反映。 */
const AUTO_GUIDE_COUNT = 3;   // 先行生成する候補数
async function autoGenGuides(causes, rec, statusEl) {
  const clearStatus = () => { if (statusEl && statusEl.parentNode) statusEl.remove(); };
  if (!aiOK() || !Array.isArray(causes)) { clearStatus(); return; }
  // 無料プランは無料キーの回数が限られ、ここで3件続けて作ると次の診断・修理が429で待たされる。
  // 先読みは1件(第1候補)だけにして、残りは開いたときに作る。
  const paidPlan = !!(window.Cloud && window.Cloud.aiPaidOn && window.Cloud.aiPaidOn());
  const limit = paidPlan ? AUTO_GUIDE_COUNT : 1;
  const targets = causes.filter(c => c && !diagGuideCache[c] && inspectPaneReg.some(p => p.cause === c)).slice(0, limit);
  if (!targets.length) { clearStatus(); return; }
  const setStatus = (done) => { if (statusEl) statusEl.textContent = "🔧 点検手引書を準備中…（" + done + "/" + targets.length + "）"; };
  setStatus(0);
  // 本体診断の直後に連続でPro呼び出しすると無料枠(RPM)で429になりやすい → 少し間隔を空けて逐次実行。
  await sleep(600);
  let ok = 0;
  for (let i = 0; i < targets.length; i++) {
    const cause = targets[i];
    if (diagGuideCache[cause]) { ok++; setStatus(ok); continue; }
    const regs = inspectPaneReg.filter(p => p.cause === cause);
    if (!regs.length) continue;
    regs.forEach(p => p.prep && p.prep());
    let done = false;
    for (let attempt = 0; attempt < 2 && !done; attempt++) {
      try {
        const r = await geminiAsk(buildInspectManualPrompt(cause, ""), { mode: "pro", thinkingBudget: 2048 });
        diagGuideCache[cause] = r.text;
        if (rec) { rec.guides[cause] = r.text; saveDiagRecordObj(rec); }
        regs.forEach(p => p.apply(r.text));
        done = true; ok++;
      } catch (e) {
        // レート制限(上限)なら少し待って1回だけ再試行。それ以外/2回目失敗は諦める。
        if (attempt === 0 && e && /上限|429|混雑/.test(e.message || "")) { await sleep(6000); }
        else break;
      }
    }
    if (!done) regs.forEach(p => p.unprep && p.unprep());
    setStatus(ok);
    if (i < targets.length - 1) await sleep(1500);   // 次の生成まで少し間隔を空ける
  }
  if (statusEl) {
    if (ok) statusEl.textContent = "✅ 点検手引書を" + ok + "件用意しました（原因候補の「点検手引書を開く」から確認できます）";
    else clearStatus();
  }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/* 点検手引書を「見出しタップで開閉するアコーディオン」で描画。
   ■/【】見出しごとに区切り、見出しをタップすると内容が開き、他の見出しを開くと前は閉じる(1つだけ開く)。 */
/* 手引書の「交換する部品」をタップ → 修理タブに入れてAIを実行。
   点検で原因が確定した次の一手(部品の手配・交換手順)まで、打ち直さずに進めるようにする。 */
let repairQFromGuide = "";   // 手引書から入れた文面。これと一致する間は継ぎ足す(複数部品を1件にまとめる)
async function sendPartToRepair(part, cause) {
  const ta = $("qVehText");
  if (!ta) { uiAlert("修理タブを開けませんでした。"); return; }
  const add = String(part).trim().replace(/[。、]+$/, "") + "の交換";
  const cur = ta.value.trim();
  let next;
  if (!cur || cur === repairQFromGuide) {
    // 手引書から入れた分は継ぎ足す(部品を2つ3つタップしたら、まとめて1件の修理として調べる)
    next = !cur ? add : (cur.indexOf(add) >= 0 ? cur : cur + "、" + add);
  } else {
    // 整備士が自分で書いた文が残っている時は黙って消さない
    const ok = await uiConfirm("修理タブに別の入力が残っています:\n「" + cur + "」\n\n「" + add + "」に置き換えて調べますか？",
      { title: "修理タブの入力を置き換える", okText: "置き換える" });
    if (!ok) return;
    next = add;
  }
  ta.value = next; repairQFromGuide = next;
  switchView("parts");
  try { autoGrow(ta); } catch (e) {}
  try { ta.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (e) {}
  runVehAsk();
}
function renderInspectManual(container, text, cause) {
  container.innerHTML = "";
  const clean = String(text || "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "")
    .replace(/([^\n])[ 　]*(■)/g, "$1\n$2");   // 詰まった見出し■だけ改行(保険)
  const lines = clean.split(/\n/).map(l => l.trim()).filter(Boolean);
  // 見出し(■/【】)ごとにセクション分割
  const sections = [];
  let cur = null;
  for (const line of lines) {
    const h = line.match(/^[■【]\s*(.+?)[】]?$/);
    if (h) { cur = { title: h[1], body: [] }; sections.push(cur); }
    else { if (!cur) { cur = { title: "点検手引書", body: [] }; sections.push(cur); } cur.body.push(line); }
  }
  sections.forEach((sec) => {
    const item = document.createElement("div"); item.className = "imSection";
    const head = document.createElement("button"); head.type = "button"; head.className = "imHead";
    head.innerHTML = '<span class="imChevron">▸</span><span class="imTitle"></span>';
    head.querySelector(".imTitle").textContent = sec.title;
    const body = document.createElement("div"); body.className = "imBody hidden";
    const numbered = /手順|手引|検査|作業/.test(sec.title);   // 点検手順は連番、その他は・で表示
    // 部品の行はタップで修理へ送る。英語表示では見出しも英語で返るので両方を見る
    const isParts = (/部品/.test(sec.title) && /交換|手配/.test(sec.title))
      || /\bparts?\b/i.test(sec.title) && /replac|order/i.test(sec.title);
    let n = 0;
    sec.body.forEach((raw) => {
      let t = raw.trim();
      if (/^\d+[.)]?$/.test(t)) return;                       // 番号だけの行(ゴミ)は捨てる
      t = t.replace(/^(?:\d{1,2}[.)、:：]|[①-⑳]|[・\-*])\s*/, "").trim();   // 先頭の番号/記号を除去
      if (!t) return;
      if (isParts) {
        const b = document.createElement("button");
        b.type = "button"; b.className = "imPart";
        b.innerHTML = '<span class="imPartN"></span><span class="imPartGo">🛠 修理で調べる ›</span>';
        b.querySelector(".imPartN").textContent = t;
        b.addEventListener("click", () => sendPartToRepair(t, cause));
        body.appendChild(b);
        return;
      }
      const row = document.createElement("div"); row.className = "imRow";
      const mk = document.createElement("span"); mk.className = "imMk";
      if (numbered) { n++; mk.textContent = "↓"; mk.classList.add("num"); } else { mk.textContent = "・"; }
      const tx = document.createElement("span"); tx.className = "imTx"; tx.textContent = t;
      row.append(mk, tx); body.appendChild(row);
    });
    head.addEventListener("click", () => {
      // 押した見出しの「今の画面上の位置」を先に控えておく(閉じる他セクションの高さ変化で
      // 見出し自体がジャンプしないよう、変化した分だけスクロール位置を補正する→常に先頭へ飛ばさない)
      const beforeY = head.getBoundingClientRect().top;
      const willOpen = body.classList.contains("hidden");
      container.querySelectorAll(".imBody").forEach(b => b.classList.add("hidden"));
      container.querySelectorAll(".imHead").forEach(h => h.classList.remove("open"));
      if (willOpen) { body.classList.remove("hidden"); head.classList.add("open"); }
      // クラス変更後はレイアウトが確定済み(getBoundingClientRectは強制的に最新値を返す)なので、次フレームを待たず読める
      const afterY = head.getBoundingClientRect().top;
      if (afterY !== beforeY) window.scrollBy(0, afterY - beforeY);   // 押した場所から見出しを動かさない(瞬時・アニメ無し)
      if (willOpen) {
        // 開いた内容が画面の下(固定ナビの下)に隠れる分だけ、隠れない範囲でそっと下にスクロールする
        const NAV_H = 60;   // 下部固定タブナビの高さ分は避ける
        const hr = head.getBoundingClientRect(), br = body.getBoundingClientRect();
        const overflow = br.bottom - (window.innerHeight - NAV_H);
        if (overflow > 0) {
          const room = Math.max(0, hr.top - 70);   // 見出し自体が画面上端(固定ヘッダー分)より上に出ない範囲まで
          const dy = Math.min(overflow, room);
          if (dy > 0) window.scrollBy({ top: dy, behavior: "smooth" });
        }
      }
    });
    if (isParts) {
      const note = document.createElement("div"); note.className = "imPartNote";
      note.textContent = "部品をタップすると修理タブで開き、交換手順・同時交換部品・注文リストをメカ君が調べます。";
      body.appendChild(note);
    }
    item.append(head, body); container.appendChild(item);
  });
  // 先頭セクションだけ最初から開いておく
  const fh = container.querySelector(".imHead"); const fb = container.querySelector(".imBody");
  if (fh && fb) { fh.classList.add("open"); fb.classList.remove("hidden"); }
}

/* AI回答テキストを構造化して見やすく描画 */
function renderAiAnswer(container, text, opts) {
  opts = opts || {};
  container.innerHTML = "";
  // Markdown記号の残骸を除去
  const clean = text.replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "").replace(/^\s*[\*\-]\s+/gm, "・");
  // AIが指示文(出力形式の説明)を回答に書き写してしまった行は表示しない。
  //  『理由:』『切り分け:』のように形式キーを括弧で引用する文や、「〜つ挙げる」「必ず含める」系は指示のエコー。
  const isEcho = l => !/^[■【]/.test(l) && (/[『「](理由|切り分け|根拠|確認|改善の見込み)[:：][』」]/.test(l) ||
    /[『「]可能性[がの]?高い順[』」]/.test(l) || /^性[がの]?高い順[』」]/.test(l));
  const lines = clean.split(/\n/).map(l => l.trim()).filter(Boolean).filter(l => !isEcho(l));
  let list = null;
  const flushList = () => { list = null; };
  // linkCausesを呼び元が要求した回答だけ、「■原因候補」の中にいる間だけ番号項目を原因候補
  // (点検手引書ボタン・理由/切り分け/改善の見込み付き)として扱う。それ以外の見出し(■最初の1手 等)の下や、
  // そもそもlinkCausesを要求していない通常回答では、ただの番号付きリストとして表示する(ボタンを付けない)。
  const wantCauses = !!opts.linkCauses;
  let inCauses = wantCauses;   // 見出しが来る前(先頭)は原因候補扱い。要求が無い回答は常にfalseのまま。
  for (const line of lines) {
    // 見出し (■〜 / 【〜】)
    const h = line.match(/^[■【]\s*(.+?)[】]?$/);
    if (h) {
      flushList();
      if (wantCauses) inCauses = /原因候補/.test(h[1]);
      const el = document.createElement("div");
      el.className = "ai-h"; el.textContent = h[1];
      container.appendChild(el);
      continue;
    }
    // 番号付き項目 → バッジ付きリスト
    const n = line.match(/^(\d+)[.)、]\s*(.+)$/);
    if (n) {
      if (!list) {
        list = document.createElement("ol");
        // 診断の原因候補は「可能性の高い順」=順位なので番号。手順系は矢印。
        list.className = "guide-steps ai-list" + (inCauses ? " ai-rank" : "");
        container.appendChild(list);
      }
      const li = document.createElement("li");
      const div = document.createElement("div"); div.className = "ai-item";
      const t = document.createElement("div"); t.className = "ai-cause"; t.textContent = n[2];
      div.appendChild(t);
      if (inCauses) attachInspectManual(div, n[2]);    // 診断の各原因候補にだけ「点検手引書」を生成できるボタン
      li.appendChild(div);
      list.appendChild(li);
      continue;
    }
    // 「理由:」行 → 折り畳み(タップで開閉。他を開くと現在の理由は畳む=アコーディオン)
    const rz = line.match(/^[・]?\s*(理由|根拠)\s*[:：]\s*(.+)$/);
    if (inCauses && rz && list && list.lastElementChild) {
      const wrap = document.createElement("div"); wrap.className = "ai-reason";
      const tog = document.createElement("button"); tog.type = "button"; tog.className = "ai-reason-toggle"; tog.textContent = "理由";
      const body = document.createElement("div"); body.className = "ai-reason-body"; body.textContent = rz[2];
      tog.addEventListener("click", () => {
        const willOpen = !wrap.classList.contains("open");
        container.querySelectorAll(".ai-reason.open").forEach(el => el.classList.remove("open"));   // 他の理由を畳む
        if (willOpen) wrap.classList.add("open");
      });
      wrap.append(tog, body);
      list.lastElementChild.firstElementChild.appendChild(wrap);
      continue;
    }
    // 「切り分け:」行 → 直前の項目にぶら下げ(ラベル文字は表示しない)
    const k = line.match(/^[・]?\s*(切り分け|確認|点検方法)\s*[:：]\s*(.+)$/);
    if (inCauses && k && list && list.lastElementChild) {
      const d = document.createElement("div");
      d.className = "ai-check";
      d.textContent = k[2];   // 「切り分け」ラベルは付けず内容のみ
      // この候補の手引書生成に切り分け内容も渡せるよう保持
      const li0 = list.lastElementChild; if (li0) li0.dataset.kirikake = k[2];
      li0.firstElementChild.appendChild(d);
      continue;
    }
    // 「改善の見込み:」行 → 直前の項目に色分けバッジで表示(高い=緑/中程度=黄/要フォロー=グレー)。
    // 実データの統計ではなく一般的な傾向の目安なので、そう明記した見出し語をそのまま出す。
    const cu = line.match(/^[・]?\s*改善の見込み\s*[:：]\s*(.+)$/);
    if (inCauses && cu && list && list.lastElementChild) {
      const raw = cu[1].trim();
      const m2 = raw.match(/^([^（(]+)[（(]?\s*([^）)]*)[）)]?$/);
      const level = (m2 ? m2[1] : raw).trim();
      const note = (m2 && m2[2]) ? m2[2].trim() : "";
      const cls = /高/.test(level) ? "high" : /要フォロー|フォロー|低/.test(level) ? "low" : "mid";
      const badge = document.createElement("div"); badge.className = "ai-cure ai-cure-" + cls;
      const lv = document.createElement("span"); lv.className = "ai-cure-lv"; lv.textContent = "改善の見込み " + level;
      badge.appendChild(lv);
      if (note) { const nt = document.createElement("span"); nt.className = "ai-cure-note"; nt.textContent = "・" + note; badge.appendChild(nt); }
      list.lastElementChild.firstElementChild.appendChild(badge);
      continue;
    }
    // 箇条書き・通常文
    flushList();
    const p = document.createElement("div");
    p.className = "ai-p"; p.textContent = line;
    container.appendChild(p);
  }
}

/* 部品注文リストの部品名タップで、実物画像を下に開閉(初回のみ取得)。
   CSE(画像検索キー)設定済み→実写サムネ、未設定→Web画像検索リンクのみ。 */
function attachPartPicture(nameEl, pane, partName) {
  let loaded = false;
  nameEl.addEventListener("click", async () => {
    // アコーディオン: 同じリスト内で他に開いている画像パネルは閉じる
    const willOpen = pane.classList.contains("hidden");
    if (willOpen && pane.parentNode) {
      pane.parentNode.querySelectorAll(".partPic").forEach(p => { if (p !== pane) p.classList.add("hidden"); });
    }
    const open = pane.classList.toggle("hidden") === false;
    if (!open || loaded) return;
    loaded = true;
    const car = (currentVehicleFacts().model || (current && current.type) || "").trim();
    const q = (car + " " + han(partName) + " 部品").trim();
    const linkHtml = '<a class="linkbtn" target="_blank" rel="noopener" href="https://www.google.com/search?q='
      + encodeURIComponent(q) + '&tbm=isch">🔍 Web画像でもっと探す<span class="arr">↗</span></a>';
    if (!cseReady()) {
      pane.innerHTML = '<div class="partPicNote">実写画像を表示するには、設定タブで画像検索キーの登録が必要です。</div>' + linkHtml;
      return;
    }
    pane.innerHTML = '<div class="partPicNote">画像を探しています…</div>';
    try {
      const imgs = await googleImageSearch(q, 3);
      if (!imgs.length) { pane.innerHTML = '<div class="partPicNote">画像が見つかりませんでした。</div>' + linkHtml; return; }
      pane.innerHTML = '<div class="partPicRow">' + imgs.map(im =>
        '<a href="' + esc(im.ctx) + '" target="_blank" rel="noopener"><img src="' + esc(im.thumb) + '" alt="' + esc(partName) + '" loading="lazy"></a>'
      ).join("") + '</div><div class="partPicCap">' + esc(han(partName)) + '（Web画像・参考）</div>' + linkHtml;
    } catch (e) {
      // 原因に応じたワンタップの修正ボタンを出す(キー制限の修正 or プロジェクトの有効化)
      const fix =
        (e && e.fixUrl)
          ? '<a class="btn btn-cyan btnWide" style="margin-top:8px" target="_blank" rel="noopener" href="' + esc(e.fixUrl) + '">' + esc(e.fixLabel || "APIキーの設定を開く ↗") + '</a>'
          : (e && e.enableUrl)
            ? '<a class="btn btn-cyan btnWide" style="margin-top:8px" target="_blank" rel="noopener" href="' + esc(e.enableUrl) + '">このプロジェクトでCustom Search APIを有効にする ↗</a>'
            : "";
      const raw = (e && e.raw) ? '<div class="partPicNote" style="margin-top:6px;opacity:.7;word-break:break-all">Googleからの応答: ' + esc(e.raw) + '</div>' : "";
      pane.innerHTML = '<div class="partPicNote" style="white-space:pre-line">' + esc((e && e.userMsg) || "画像を取得できませんでした。") + '</div>' + fix + raw + linkHtml;
    }
  });
}

/* 「解析する」から自動実行されるAI診断 (キー未設定なら案内カードのみ) */
let diagAiBusy = false;
let lastDiagInput = "";   // 直近の診断入力(症状/DTC)。原因候補ごとの点検手引書生成に使う
async function runDiagAI(text) {
  lastDiagInput = text || "";
  const box = $("diagResults");
  if (!aiOK()) {
    const { sec, body } = diagSection("", "AI", "AI診断を使うには");
    const p = document.createElement("div");
    p.className = "hint";
    p.textContent = "無料のGemini APIキーを設定すると、ここにAIの診断見解も表示されます(クレジットカード不要)。";
    const go = document.createElement("button");
    go.type = "button"; go.className = "btn btn-ghost btn-sm"; go.style.marginTop = "8px";
    go.textContent = "⚙ 設定画面でキーを取得・保存する";
    go.addEventListener("click", () => switchView("settings"));
    body.append(p, go);
    box.prepend(sec);
    return;
  }
  if (diagAiBusy) return;
  diagAiBusy = true;
  const { sec, body } = diagSection("", "メカ君", "メカ君の見解");
  const p = document.createElement("div");
  p.className = "ai-answer";
  const stopTimer = startThinkingTimer(p, "🔧 メカ君が考えています");   // 経過秒を出して待機の体感を軽くする
  body.appendChild(p);
  box.prepend(sec);
  let streamed = false;
  try {
    // まず「速報」を出す: Flash・検索なし。思考は512。
    // ★思考0では当たらない。実測(答えの分かっている2例×3回):
    //   思考0 = 的中2/6(5〜6秒) / 思考512 = 的中6/6(8〜10秒) / 1024以上は的中は変わらず遅くなるだけ。
    //   3〜4秒の差で外れが無くなるので、ここは速度より当たりを取る。
    // 有料プランは表示したあと、裏で高精度Pro＋検索を用意してボタンで差し替えられるようにする。
    const accurate = !!(window.Cloud && window.Cloud.aiPaidOn && window.Cloud.aiPaidOn());
    const dp = buildDiagPrompt(text, false);
    let r = await withAiRetry(
      () => geminiAskStream(dp, { mode: "flash", search: false, thinkingBudget: 512 }, (acc, done) => {
        if (done) return;
        if (!streamed) { streamed = true; stopTimer(); p.classList.add("streaming"); }
        p.textContent = acc;   // 生成されたぶんから先に読める
      }),
      () => { try { p.textContent = "混み合っていたので、もう一度考えています…"; } catch (e) {} });
    // 途中で切れていたら続きを自動取得して結合(ジェミニのストリーム途中終了対策)
    if (r && r.truncated) { p.textContent = (r.text || "") + "\n…続きを取得中…"; r = await continueIfTruncated(dp, r, { mode: "flash" }, (acc) => { p.textContent = acc; }); }
    stopTimer();
    p.classList.remove("streaming");
    renderAiAnswer(p, r.text, { linkCauses: true });
    const h2b = sec.querySelector("h2");
    // 有料プランは「速報」と出す(裏でProを用意中)。無料プランは今まで通り使用エンジンを出す。
    if (accurate) { if (h2b) h2b.appendChild(fastBadge()); }
    else { const eb = engineBadge(r.model); if (eb && h2b) h2b.appendChild(eb); }
    const note = document.createElement("div");
    note.className = "hint"; note.style.marginTop = "10px";
    note.textContent = (r.truncated ? "⚠ 回答が長いため一部省略された可能性があります。 " : "")
      + "※ AIの回答は参考情報です。必ず実測・実点検で裏取りしてください。";
    body.appendChild(note);
    // 結果を履歴に保存(別車両を検索して画面がクリアされても後から一覧で閲覧できる)
    const rec = saveDiagRecord(text, r.text, getAiMode());
    addDiagHeadShare(sec, rec);   // 見出し右端に共有(バッジは左寄せ)
    // 上位の原因候補ぶんの点検手引書をバックグラウンドで先に作っておく(時短)。進捗を表示。
    const guideNote = document.createElement("div"); guideNote.className = "hint guidePrep";
    body.appendChild(guideNote);
    const causes = [...p.querySelectorAll(".ai-cause")].map(e => e.textContent.trim()).filter(Boolean);
    autoGenGuides(causes, rec, guideNote);
    if (accurate) offerProUpgrade({ text, sec, body, p, rec });   // 裏で高精度Pro＋検索を用意し、できたら差し替えボタンを出す
    appendAiFollowup(body, text, r.text);
  } catch (e) {
    stopTimer();
    if (e.message !== "__cancelled__") p.textContent = "⚠ " + (e.message || "AIへの接続に失敗しました");
  } finally {
    diagAiBusy = false;
  }
}
/* 速報バッジ。Flashで先に出した回答であることを示す(高精度Proは裏で準備中)。 */
function fastBadge() {
  const b = document.createElement("span");
  b.className = "engBadge fast"; b.textContent = "速報";
  b.title = "まず速く出した回答です。高精度Proの回答ができたら下のボタンで差し替えられます。";
  return b;
}
/* 速報を出したあと、裏で高精度Pro＋検索の回答を用意しておく。
   できたら「詳しい回答に切り替える」ボタンを出すだけで、押すまで表示は変えない(読んでいる途中で入れ替わらない)。 */
function offerProUpgrade(o) {
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "btn btn-ghost btn-sm proUpg"; btn.disabled = true;
  btn.textContent = "🔍 高精度Proで裏取り中…";
  o.body.appendChild(btn);
  geminiAskStream(buildDiagPrompt(o.text, true),
    { mode: "pro", search: true, thinkingBudget: 2048, noCache: true }, null)
    .then(r2 => {
      if (!r2 || !r2.text || !btn.parentNode) { if (btn.parentNode) btn.remove(); return; }
      btn.disabled = false;
      btn.textContent = "🔍 高精度Proの回答に切り替える";
      btn.addEventListener("click", () => {
        renderAiAnswer(o.p, r2.text, { linkCauses: true });
        const h2 = o.sec.querySelector("h2");
        if (h2) {
          const old = h2.querySelector(".engBadge"); if (old) old.remove();
          const eb = engineBadge(r2.model); if (eb) h2.appendChild(eb);
        }
        if (o.rec) {
          o.rec.aiText = r2.text; saveDiagRecordObj(o.rec);
          try { updateKarteForDiag(o.rec, summarizeDiagText(r2.text)); } catch (e) {}
        }
        btn.remove();
        // 原因候補が組み直されたぶんの手引書を用意し直す
        const causes = [...o.p.querySelectorAll(".ai-cause")].map(e => e.textContent.trim()).filter(Boolean);
        let gn = o.body.querySelector(".guidePrep");
        if (!gn) { gn = document.createElement("div"); gn.className = "hint guidePrep"; o.body.appendChild(gn); }
        autoGenGuides(causes, o.rec, gn);
      });
    })
    .catch(() => { if (btn.parentNode) btn.remove(); });
}
/* 修理も同じ: 速報のあとに高精度Pro＋検索を用意して、ボタンで差し替える。 */
function offerRepairProUpgrade(box, qFull, rec0) {
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "btn btn-ghost btn-sm proUpg"; btn.disabled = true;
  btn.textContent = "🔍 高精度Proで裏取り中…";
  box.appendChild(btn);
  geminiAskStream(buildRepairPrompt(qFull),
    { mode: "pro", search: true, maxTokens: 4096, thinkingBudget: 2048, noCache: true }, null)
    .then(r2 => {
      const p2 = parseRepairText((r2 && r2.text) || "");
      if (!p2.obj || p2.partial || !btn.parentNode) { if (btn.parentNode) btn.remove(); return; }
      btn.disabled = false;
      btn.textContent = "🔍 高精度Proの回答に切り替える";
      btn.addEventListener("click", () => {
        box.innerHTML = "";
        const shown = renderRepairResult(box, p2.obj, r2.text, qFull);
        // 履歴は増やさない: 速報の記録を消して、差し替えた回答で保存し直す
        if (rec0) { try { setDiagHist(getDiagHist().filter(x => x.id !== rec0.id)); } catch (e) {} }
        const rec = shown ? saveRepairRecord(qFull, shown) : null;
        if (rec) addRepairShareBar(box, rec);
        appendAiFollowup(box, qFull, r2.text, { kind: "repair" });
      });
    })
    .catch(() => { if (btn.parentNode) btn.remove(); });
}
/* 実際に使われたAIエンジンのバッジ(高精度Pro / 標準Flash)。モデル名にproを含むかで判定。
   店舗版で「Proが使われているか」を現場で目視確認できるようにする。 */
function engineBadge(model) {
  if (!model || model === "cache" || model === "proxy" || model === "demo") return null;
  const pro = /pro/i.test(model) && !/^proxy$/i.test(model);
  const b = document.createElement("span");
  b.className = "engBadge " + (pro ? "pro" : "flash");
  b.textContent = pro ? "高精度Pro" : "標準Flash";
  b.title = "使用エンジン: " + model;
  return b;
}
/* 「考えています…(n秒)」と経過秒を1秒ごとに更新。stop()で停止。待機の体感を軽減する。 */
function startThinkingTimer(el, label) {
  const t0 = Date.now(); let stopped = false;
  const upd = () => { if (stopped) return; const s = Math.round((Date.now() - t0) / 1000); el.textContent = label + "…(" + s + "秒)"; };
  upd(); const iv = setInterval(upd, 1000);
  return () => { stopped = true; clearInterval(iv); };
}

/* =========================================================
   診断結果の保存・履歴・共有
   別車両の検索で画面がクリアされても、出した結果は端末に残り後から閲覧できる。
   各レコードには入力・見解・(事前生成した)点検手引書をまとめて保存し、そのまま共有もできる。
   ========================================================= */
const DIAG_HIST_KEY = "ss_diaghist";
const DIAG_HIST_MAX = 40;
let currentDiagRec = null;   // いま表示中の結果に対応するレコード(手引書を後から追記するため保持)
function getDiagHist() { try { return JSON.parse(localStorage.getItem(DIAG_HIST_KEY) || "[]"); } catch (e) { return []; } }
function setDiagHist(arr) { try { localStorage.setItem(DIAG_HIST_KEY, JSON.stringify((arr || []).slice(0, DIAG_HIST_MAX))); } catch (e) {} }
function curVehLabel() {
  const f = (typeof currentVehicleFacts === "function") ? currentVehicleFacts() : {};
  return { model: f.model || "", type: (current && current.type) || "", vin: (current && current.vin) || "" };
}
/* 新しい診断結果を履歴に保存し、レコードを返す(以後の手引書追記に使う) */
function saveDiagRecord(input, aiText, mode) {
  const rec = { id: "d" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    ts: Date.now(), veh: curVehLabel(), input: String(input || ""), aiText: String(aiText || ""),
    mode: mode || getAiMode(), guides: {} };
  // カルテには「要約」だけ記録(全文は診断履歴/共有で確認)。追加相談後に同じ記録を更新できるよう、記録のidを控えておく。
  rec.karteId = autoKarteRecord("diag", input, summarizeDiagText(aiText)) || null;
  const list = getDiagHist(); list.unshift(rec); setDiagHist(list);
  currentDiagRec = rec; renderDiagHistList();
  return rec;
}
/* 追加相談で原因候補が組み直された時、カルテの同じ診断記録を最新の結果(と追加相談の内容)に更新する。
   ・記録は増やさない(カルテを細かい記録で埋めない)。ユーザーが記録を削除済みなら復活させない。
   ・別の車両の履歴を開いている時は、いま開いている車両のカルテを触らない。 */
function updateKarteForDiag(rec, summary) {
  try {
    if (!rec || !summary) return;
    const v = rec.veh || {};
    if ((v.vin || "") !== ((current && current.vin) || "") || (v.type || "") !== ((current && current.type) || "")) return;
    const list = getKarteList();
    let ex = rec.karteId ? list.find(k => k.id === rec.karteId) : null;
    if (!ex && !rec.karteId) {   // 記録idを持たない古い履歴: 同じ入力・近い時刻の自動記録を探す
      const work = "🔧 AI故障診断" + (rec.input ? "：" + String(rec.input).replace(/\s+/g, " ").trim().slice(0, 60) : "");
      ex = list.find(k => k.auto && k.autoKind === "diag" && k.work === work && Math.abs((Date.parse(k.at) || 0) - rec.ts) < 30 * 60 * 1000);
    }
    if (!ex) return;
    const fu = (rec.followups || []).join(" → ");
    const note = summary.replace(/^考えられる原因/, "考えられる原因（追加相談後）") + (fu ? "\n追加相談: " + fu : "");
    const id = autoKarteRecord("diag", rec.input, note, ex);
    if (id) rec.karteId = id;
  } catch (e) {}
}
/* 診断結果を短い要約に(カルテのメモ用)。原因候補(番号付き)の上位3件を「考えられる原因: …」にまとめる。 */
function summarizeDiagText(t) {
  const clean = String(t == null ? "" : t).replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "");
  const lines = clean.split(/\n/).map(l => l.trim()).filter(Boolean);
  const causes = [];
  for (const line of lines) {
    const n = line.match(/^(\d+)[.)、]\s*(.+)$/);
    if (n) {
      let c = n[2].replace(/^(原因候補|原因)\s*[:：]?\s*/, "");
      c = c.split(/[。：:（(]/)[0].trim();
      if (c) causes.push(c);
      if (causes.length >= 3) break;
    }
  }
  if (causes.length) {
    const circ = ["①", "②", "③", "④", "⑤"];
    return "考えられる原因\n" + causes.map((c, i) => (circ[i] || (i + 1) + ".") + " " + c).join("\n");
  }
  // 原因候補が並ばない=「バッテリーの標準サイズは？」等の単発の質問。カルテには残さない(""を返すと保存スキップ)。
  return "";
}
/* 故障診断の結果を整備カルテに自動記録する(=永続保存＋クラウド同期で社内共有)。
   ・車両が特定できている時のみ / デモでは保存しない / 空結果は保存しない。
   ・修理タブの質問は記録しない(カルテは診断結果と、車検・修理入庫の内容/交換部品のためのもの)。 */
function autoKarteRecord(kind, input, noteText, existing) {
  try {
    if (typeof isDemo === "function" && isDemo()) return null;
    if (!current || !vehicleKey(current)) return null;
    const note = String(noteText == null ? "" : noteText).trim();
    if (!note) return null;
    if (existing) {   // 既存の自動記録を最新内容に更新(新しい記録は作らない)
      const upd = Object.assign({}, existing, { note: note.slice(0, 4000), at: new Date().toISOString() });
      saveKarteEntry(upd);
      try { if ($("karteList")) renderKarte(); } catch (e) {}
      return upd.id;
    }
    const d = new Date();
    const ymd = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    const label = "AI故障診断";
    const entry = {
      id: "k" + Date.now() + Math.floor(Math.random() * 1000),
      date: ymd, odo: null,
      work: "🔧 " + label + (input ? "：" + String(input).replace(/\s+/g, " ").trim().slice(0, 60) : ""),
      parts: "", cost: null,
      staff: (window.Cloud && window.Cloud.myName && window.Cloud.myName()) || "",
      note: note.slice(0, 4000),
      at: new Date().toISOString(),
      auto: true, autoKind: kind,
    };
    saveKarteEntry(entry);
    try { if ($("karteList")) renderKarte(); } catch (e) {}
    return entry.id;
  } catch (e) { return null; }
}
function saveDiagRecordObj(rec) {
  if (!rec) return;
  const list = getDiagHist(); const i = list.findIndex(r => r.id === rec.id);
  if (i >= 0) list[i] = rec; else list.unshift(rec);
  setDiagHist(list); renderDiagHistList();
}
/* 手動でタップ生成した手引書を、いま表示中のレコードにも保存 */
function stashGuideToRecord(cause, text) {
  if (!currentDiagRec) return;
  currentDiagRec.guides[cause] = text; saveDiagRecordObj(currentDiagRec);
}
/* 共有本文の整形: Markdown記号を除去し、■見出しは前に空行＋◆、番号候補の前にも空行を入れて
   LINE等に貼っても読みやすい間隔にする(詰まってごちゃごちゃにならないように)。 */
function shareCleanBody(s) {
  let t = String(s || "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#+\s*/gm, "");
  t = t.replace(/^[■【]\s*(.+?)】?\s*$/gm, "\n◆ $1");     // 見出し: 前に空行＋◆
  t = t.replace(/^\s*(\d+)[.)、]\s*/gm, "\n$1. ");        // 番号候補: 前に空行
  t = t.replace(/^\s*[・･]\s*/gm, "・");                   // 箇条書き記号を統一
  // 「理由:」はラベルの後で改行して本文を次行へ(読みやすく)。行頭の箇条書き記号も許容
  t = t.replace(/^[・･]?\s*(理由|根拠)\s*[:：]\s*(.+)$/gm, "理由:\n$2");
  // 「切り分け:」→「点検内容:」に改称し、ラベルの後で改行して本文を次行へ
  t = t.replace(/^[・･]?\s*(切り分け|確認|点検方法)\s*[:：]\s*(.+)$/gm, "点検内容:\n$2");
  // 「改善の見込み:」もラベルの後で改行(共有先にも一般的な傾向の目安であることが分かる表記のまま渡す)
  t = t.replace(/^[・･]?\s*改善の見込み\s*[:：]\s*(.+)$/gm, "改善の見込み:\n$1");
  return t.replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").trim();
}
/* 共有用テキストを組み立て(見やすい間隔で) */
function diagShareText(rec) {
  const v = rec.veh || {}; const L = ["🔧 メカノAI 診断結果"];
  L.push("車両: " + (v.model || v.type || "不明"));
  if (rec.input) L.push("症状/コード: " + rec.input);
  L.push("──────────", shareCleanBody(rec.aiText));
  const gk = Object.keys(rec.guides || {});
  if (gk.length) { gk.forEach(c => { L.push("", "──────────", "🔧 点検手引書：" + c, shareCleanBody(rec.guides[c])); }); }
  L.push("", "──────────", "※参考情報です。最終判断は実測・実点検で。 — メカノAI");
  return L.join("\n");
}
async function shareDiagRecord(rec) {
  const text = diagShareText(rec);
  try { if (navigator.share) { await navigator.share({ title: "メカノAI 診断結果", text }); return; } }
  catch (e) { if (e && e.name === "AbortError") return; }
  const ok = await copyText(text);
  uiAlert(ok ? "診断結果をコピーしました。メール・LINE・チャット等に貼り付けて共有できます。" : "コピーできませんでした。", "共有");
}
/* 修理(点検手引書)の共有テキスト */
function repairShareText(rec) {
  const o = rec.repairObj || {}; const v = rec.veh || {};
  const L = ["🔧 メカノAI 点検手引書", "車両: " + (v.model || v.type || "不明")];
  if (rec.input) L.push("作業: " + rec.input);
  const sec = (title, lines) => { L.push("", "◆ " + title, ...lines); };   // 各セクションの前に空行
  if (o.location) sec("取り付け位置", [String(o.location)]);
  if (o.time) sec("所要時間の目安", [String(o.time)]);
  if (Array.isArray(o.order) && o.order.length) {
    sec("部品注文リスト", o.order.map(p => "・" + (p.name || "") + (p.qty ? " ×" + p.qty : "") + (p.kind && p.kind !== "本体" ? "（" + p.kind + "）" : "")));
  }
  if (Array.isArray(o.steps) && o.steps.length) {
    const stepLines = [];
    o.steps.forEach((s, i) => { if (i) stepLines.push(""); stepLines.push((i + 1) + ". " + (s.text || s)); });   // 手順ごとに空行を入れて読みやすく
    sec("手順", stepLines);
  }
  if (o.torque) sec("締付トルク", [String(o.torque)]);
  if (o.special && o.special !== "特になし") sec("注意", [String(o.special)]);
  // 構造化されていない通常回答(答えのみ)も共有できるように
  if (!o.location && !(Array.isArray(o.order) && o.order.length) && !(Array.isArray(o.steps) && o.steps.length) && o.answer) sec("回答", [String(o.answer)]);
  L.push("", "──────────", "※参考情報です。作業前にFAINES等で正式値を確認してください。 — メカノAI");
  return L.join("\n");
}
async function shareRepairRecord(rec) {
  const text = repairShareText(rec);
  try { if (navigator.share) { await navigator.share({ title: "メカノAI 点検手引書", text }); return; } }
  catch (e) { if (e && e.name === "AbortError") return; }
  const ok = await copyText(text);
  uiAlert(ok ? "点検手引書をコピーしました。メール・LINE・チャット等に貼り付けて共有できます。" : "コピーできませんでした。", "共有");
}
/* 表示中の保存結果を閉じる(その画面のみクリア。履歴は残る) */
function closeSavedResult(kind) {
  if (kind === "repair") { const b = $("qVehResult"); if (b) { b.innerHTML = ""; b.classList.add("hidden"); } }
  else { const b = $("diagResults"); if (b) b.innerHTML = ""; }
}
/* 保存結果カードのヘッダー右に「✕閉じる」「📤共有」を並べて置く */
function addSavedHeaderControls(sec, rec, kind) {
  const h2 = sec.querySelector("h2"); if (!h2) return;
  const close = document.createElement("button"); close.type = "button"; close.className = "histCloseBtn"; close.title = "閉じる"; close.textContent = "✕";
  close.style.marginLeft = "auto";
  close.addEventListener("click", () => closeSavedResult(kind));
  const share = document.createElement("button"); share.type = "button"; share.className = "histShareBtn"; share.textContent = "📤 共有";
  share.addEventListener("click", () => (kind === "repair" ? shareRepairRecord(rec) : shareDiagRecord(rec)));
  h2.append(close, share);
}
/* 修理(点検手引書)の結果も同じ履歴ストアに保存(kind:"repair")。再表示時にrenderRepairAnswerで復元。 */
function saveRepairRecord(q, obj) {
  const rec = { id: "r" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    ts: Date.now(), kind: "repair", veh: curVehLabel(), input: String(q || ""), repairObj: obj };
  const list = getDiagHist(); list.unshift(rec); setDiagHist(list);
  renderRepairHistList();
  // ※カルテには自動記録しない。カルテに残すのは「故障診断の内容と結果」と、車検・修理入庫の内容と交換部品(手入力/写真入力)だけ。
  //   修理タブの細かい質問は邪魔になるので、この端末の「過去の点検手引書」履歴にのみ残す。
  return rec;
}
/* 保存済み診断結果を「1つのブロック」で再表示(見解＋保存済み手引書を復元) */
function viewDiagRecord(rec) {
  if (rec.kind === "repair") { viewRepairRecord(rec); return; }
  currentDiagRec = rec;
  diagGuideCache = Object.assign({}, rec.guides || {});   // 保存済み手引書を即開けるように
  inspectPaneReg = [];
  lastDiagInput = rec.input || "";
  const box = $("diagResults"); box.innerHTML = "";
  const v = rec.veh || {};
  const { sec, body } = diagSection("", "メカ君", "保存した診断結果" + (v.model || v.type ? "（" + (v.model || v.type) + "）" : ""));
  addSavedHeaderControls(sec, rec, "diag");   // ヘッダー右に「✕閉じる」「📤共有」
  const meta = document.createElement("div"); meta.className = "histMeta";
  meta.textContent = "🕒 " + new Date(rec.ts).toLocaleString("ja-JP") + (rec.input ? " ／ " + rec.input : "");
  body.appendChild(meta);
  const p = document.createElement("div"); p.className = "ai-answer";
  renderAiAnswer(p, rec.aiText || "", { linkCauses: true });
  body.appendChild(p); box.appendChild(sec);
  // 保存した診断の続きから相談できるよう、見解の下に「追加で相談」欄を置く(過去結果を文脈に続行)
  appendAiFollowup(body, rec.input || "", rec.aiText || "", { kind: "diag" });
  // カード上辺(見出し)まで見えるようにスクロール(固定ナビに隠れないよう余白を確保)
  sec.style.scrollMarginTop = "70px";
  sec.scrollIntoView({ behavior: "smooth", block: "start" });
}
/* 保存済み修理(点検手引書)を修理タブで再表示 */
function viewRepairRecord(rec) {
  switchView("parts");
  const box = $("qVehResult"); toggle("qVehResult", true); box.innerHTML = "";
  const v = rec.veh || {};
  const metaRow = document.createElement("div"); metaRow.className = "histMetaRow";
  const meta = document.createElement("div"); meta.className = "histMeta";
  meta.textContent = "🕒 " + new Date(rec.ts).toLocaleString("ja-JP") + (v.model || v.type ? " ／ " + (v.model || v.type) : "") + (rec.input ? " ／ " + rec.input : "");
  const close = document.createElement("button"); close.type = "button"; close.className = "histCloseBtn"; close.title = "閉じる"; close.textContent = "✕";
  close.style.marginLeft = "auto";
  close.addEventListener("click", () => closeSavedResult("repair"));
  const sh = document.createElement("button"); sh.type = "button"; sh.className = "histShareBtn"; sh.textContent = "📤 共有";
  sh.addEventListener("click", () => shareRepairRecord(rec));
  metaRow.append(meta, close, sh); box.appendChild(metaRow);
  const ans = document.createElement("div"); box.appendChild(ans);
  if (rec.repairObj) {
    let ro = rec.repairObj;
    if (!ro.isWork && typeof ro.answer === "string" && looksLikeJsonText(ro.answer)) { const p = parseRepairText(ro.answer); if (p.obj) ro = p.obj; }
    renderRepairAnswer(ans, ro, rec.input);
  }
  else ans.textContent = "この履歴には表示できる内容がありません。";
  box.style.scrollMarginTop = "70px";
  box.scrollIntoView({ behavior: "smooth", block: "start" });
}
/* 履歴パネル(診断/修理で共通)の描画。kindでフィルタし、行タップで再表示・×で削除。 */
function renderHistPanel(listId, panelId, kindFilter, openFn) {
  const list = $(listId); if (!list) return;
  const recs = getDiagHist().filter(kindFilter);
  const panel = $(panelId); if (panel) panel.classList.toggle("hidden", !recs.length);
  list.innerHTML = "";
  recs.forEach(rec => {
    const row = document.createElement("div"); row.className = "histRow";
    const main = document.createElement("button"); main.type = "button"; main.className = "histOpen";
    const v = rec.veh || {};
    const title = document.createElement("div"); title.className = "histTitle";
    title.textContent = (v.model || v.type || "車両不明") + (rec.input ? "：" + rec.input : "");
    const sub = document.createElement("div"); sub.className = "histSub";
    const ng = Object.keys(rec.guides || {}).length;
    sub.textContent = new Date(rec.ts).toLocaleString("ja-JP") + (ng ? " ・手引書" + ng + "件" : "");
    main.append(title, sub);
    main.addEventListener("click", () => openFn(rec));
    const del = document.createElement("button"); del.type = "button"; del.className = "histIco"; del.title = "削除"; del.textContent = "×";
    del.addEventListener("click", (e) => { e.stopPropagation(); setDiagHist(getDiagHist().filter(r => r.id !== rec.id)); renderDiagHistList(); renderRepairHistList(); });
    row.append(main, del); list.appendChild(row);
  });
}
function renderDiagHistList() { renderHistPanel("diagHistList", "diagHistPanel", r => r.kind !== "repair", viewDiagRecord); }
function renderRepairHistList() { renderHistPanel("repairHistList", "repairHistPanel", r => r.kind === "repair", viewRepairRecord); }

/* 各診断/修理の下に「追加で相談」欄(テキスト＋写真/動画添付、会話モードは除く)。回答後さらに追い相談を連鎖。
   opts.kind: "diag"(既定・故障診断) / "repair"(修理・作業手順) */
function appendAiFollowup(body, origText, prevAnswer, opts) {
  opts = opts || {};
  const kind = (opts.kind === "repair") ? "repair" : "diag";
  const wrap = document.createElement("div");
  wrap.className = "qCard fuCard";
  const lab = document.createElement("label");
  lab.className = "qLbl";
  lab.textContent = (kind === "repair") ? "追加で質問する（作業の続き・別の箇所・トルクなど）" : "追加で相談する（実施したこと・残っている症状）";
  const ta = document.createElement("textarea");
  ta.className = "qTa";
  ta.placeholder = (kind === "repair")
    ? "例: 次にラジエーターを外す手順は？ タイミングチェーンのボルト締め付けトルクは？ — 写真や動画も添付できます。"
    : "例: EGRを清掃したが まだ白煙が出る。圧縮圧は正常。— 写真や動画も添付できます。";


  // 追加相談用の添付(音声入力/写真/写真撮影/動画/動画撮影)
  const atts = [];
  const toolLbl = document.createElement("span"); toolLbl.className = "qLbl"; toolLbl.textContent = "音声・写真・動画";
  const icons = document.createElement("div"); icons.className = "qTools qTools5";
  // 音声入力ボタン
  const micBtn = document.createElement("button"); micBtn.type = "button"; micBtn.className = "diagIco txt qTool"; micBtn.title = "音声で入力";
  micBtn.innerHTML = '<span class="qIco">🎤</span><span class="qCap">音声</span>';
  const setMicIcon = t => { const i = micBtn.querySelector(".qIco"); if (i) i.textContent = t; };
  let fuRec = null, fuListening = false, fuAccum = "";
  micBtn.addEventListener("click", () => {
    if (fuListening) { fuListening = false; if (fuRec) { try { fuRec.stop(); } catch (e) {} } setMicIcon("🎤"); micBtn.classList.remove("sel"); return; }
    if (!getSpeechRecognition()) { uiAlert("この端末/ブラウザは音声入力に対応していません(Chrome等をお試しください)。"); return; }
    const base = ta.value ? ta.value + " " : "";
    fuAccum = ""; fuListening = true; setMicIcon("●"); micBtn.classList.add("sel");
    const startFu = () => {
      const rec = getSpeechRecognition(); if (!rec) { fuListening = false; return; }
      rec.continuous = true; rec.interimResults = true; fuRec = rec;
      let sf = "", fatal = false;
      rec.onresult = e => { let f = "", interim = ""; for (let i = 0; i < e.results.length; i++) { if (e.results[i].isFinal) f += e.results[i][0].transcript; else interim += e.results[i][0].transcript; } sf = f; ta.value = base + dedupRepeats(fuAccum + f + interim); };
      rec.onerror = e => { const err = e && e.error; if (err === "not-allowed" || err === "service-not-allowed" || err === "audio-capture") fatal = true; };
      rec.onend = () => {
        fuAccum += sf; sf = ""; fuRec = null; ta.value = base + dedupRepeats(fuAccum);
        // 無音で切れても停止を押すまで自動再開(喋るたびに押す不便を解消)
        if (fuListening && !fatal) { setTimeout(() => { if (fuListening) startFu(); }, 120); return; }
        fuListening = false; setMicIcon("🎤"); micBtn.classList.remove("sel");
      };
      try { rec.start(); } catch (e) { fuListening = false; setMicIcon("🎤"); micBtn.classList.remove("sel"); }
    };
    startFu();
  });
  icons.appendChild(micBtn);
  const preview = document.createElement("div"); preview.id = ""; preview.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;margin-top:8px";
  function renderPv() {
    preview.innerHTML = "";
    atts.forEach((a, i) => {
      const d = document.createElement("div"); d.className = "attachThumb";
      const m = document.createElement(a.kind === "video" ? "video" : "img"); m.src = a.url; if (a.kind === "video") { m.muted = true; m.playsInline = true; }
      const del = document.createElement("button"); del.className = "axDel"; del.textContent = "×";
      del.addEventListener("click", () => { URL.revokeObjectURL(a.url); atts.splice(i, 1); renderPv(); });
      d.append(m, del); preview.appendChild(d);
    });
  }
  const defs = [
    ["img/ic-photo.png", "写真を添付", "写真フォルダ", "image/*", false],
    ["img/ic-photo-cam.png", "写真を撮って添付", "写真撮影", "image/*", true],
    ["img/ic-video.png", "動画を添付", "動画ファイル", "video/*", false],
    ["img/ic-video-cam.png", "動画を撮って添付", "動画撮影", "video/*", true],
  ];
  defs.forEach(([src, title, capLabel, accept, cap]) => {
    const b = document.createElement("button"); b.type = "button"; b.className = "diagIco qTool"; b.title = title;
    const ic = document.createElement("span"); ic.className = "qIco";
    const im = document.createElement("img"); im.src = src; ic.appendChild(im);
    const cp = document.createElement("span"); cp.className = "qCap"; cp.textContent = capLabel;
    b.append(ic, cp);
    const inp = document.createElement("input"); inp.type = "file"; inp.accept = accept; if (cap) inp.capture = "environment"; inp.className = "hidden";
    b.addEventListener("click", () => inp.click());
    inp.addEventListener("change", async e => {
      let f = e.target.files[0]; inp.value = ""; if (!f) return;
      const isV = (f.type || "").startsWith("video");
      if (isV && f.size > ATTACH_MAX) { try { f = await compressVideo(f, ATTACH_MAX); } catch (er) {} if (f.size > ATTACH_MAX) { uiAlert("動画が大きすぎます。短く撮り直してください。"); return; } }
      atts.push({ file: f, kind: isV ? "video" : "image", url: URL.createObjectURL(f) }); renderPv();
    });
    icons.appendChild(b); wrap.appendChild(inp);
  });

  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "qAsk fuAsk";
  btn.innerHTML = '<img src="img/kangae.png" class="btnMecha" alt="">メカ君に追加で相談';
  const ans = document.createElement("div"); ans.className = "ai-answer hidden"; ans.style.marginTop = "10px";
  btn.addEventListener("click", async () => {
    // マイクがオンのまま押されたら自動でオフにする(録りっぱなし防止)
    if (fuListening) { fuListening = false; if (fuRec) { try { fuRec.stop(); } catch (e) {} } setMicIcon("🎤"); micBtn.classList.remove("sel"); }
    stopFieldMic();
    const tried = ta.value.trim();
    if (!tried && !atts.length) { ta.focus(); return; }
    if (diagAiBusy) return;
    diagAiBusy = true; setBtnLoading(btn, true, "メカ君が考え中…");
    ans.classList.remove("hidden"); ans.textContent = "";
    // 追加相談も経過秒を表示(初回と同じ体感)。ストリーム開始 or 応答到着で停止。
    const stopFbTimer = startThinkingTimer(ans, "🔧 メカ君が追加で考え中");
    let streamedFb = false;
    // 写真・動画つきの追加相談の思考量。多すぎると答えが出るまで待たされるので抑える。
    const paidOn = !!(window.Cloud && typeof window.Cloud.aiPaidOn === "function" && window.Cloud.aiPaidOn());
    const fbBudget = paidOn ? 1024 : 512;
    // 会話が続いても対象車両を見失わないよう、毎回プロンプトへ車両情報を固定で入れる。
    const vDesc = (function () { try { return vehicleDesc(); } catch (e) { return "不明"; } })();
    try {
      let r;
      if (kind === "repair") {
        // 修理の追加質問: 前回の回答＋今回の質問を文脈にして、修理フォーマット(JSON)で続きを回答。
        const q = "【対象車両: " + vDesc + "】この車両に限定して回答すること。\n【この車両の作業についての追加質問です】\n前回の回答(要約): " + String(prevAnswer).slice(0, 1200) +
          "\n当初の質問: " + origText +
          "\n今回の追加質問・状況: " + (tried || "(テキストなし。添付の写真・動画を参照)");
        if (atts.length) {
          const media = [];
          for (const a of atts) media.push(await attachToMedia(a));
          r = await geminiAskMediaStream(buildRepairPrompt(q, true), media, { thinkingBudget: fbBudget }, null);
        } else {
          // 初回と同じく速報(Flash・思考0)で出す。JSONが届いたぶんから順に描く。
          r = await geminiAskStream(buildRepairPrompt(q), { mode: "flash", search: false, maxTokens: 4096, thinkingBudget: 512 },
            onRepairChunk(ans, tried || origText, stopFbTimer));
        }
        stopFbTimer(); ans.classList.remove("streaming");
        const parsed = parseRepairText(r.text);
        renderRepairResult(ans, parsed.obj, r.text, tried || origText);
      } else {
        const prompt = [
          "あなたは日本の自動車整備士を支援するベテラン診断アドバイザー『メカ君』です。同じ不具合の“続きの相談”です。前回の診断結果と、整備士が追加で入力したコメント・写真・動画を必ず統合し、精度の高い2回目の原因候補を出してください。",
          "【対象車両（厳守）】" + vDesc + " ―― 診断はこの車両に限定すること。DTC(故障コード)の意味・原因は必ずこの車両のメーカー/車種の定義で解釈し、別メーカー・別車種のコード定義と照らし合わせない。車両が特定できない項目は推測に『（要確認）』を付ける。",
          "【最重要・臨機応変】前回の原因候補を全て点検・排除したとは限りません。整備士は点検の途中で気づいたこと・実施した内容・新たな症状を追記しています。追加情報から『すでに確認できた／正常だった』ことは候補から外し、まだ疑わしいもの・新たに浮上した原因を、追加情報＋前回の手がかりを合わせて可能性の高い順に組み直すこと。前回の1位に固執せず、追加情報を最優先で反映する。写真・動画があれば必ず観察して統合する。断定できないことには『（要確認）』を付ける。",
          SENSOR_FALSEPOS_GUIDE,
          cureLikelihoodGuide(paidOn),
          knowhowBlock((tried || "") + " " + String(origText || "")),   // この工場の知見
          "前置き・免責・挨拶は一切不要。この指示文や出力形式の説明そのものを回答に書き写さない。Markdown記号(**、#、表)は使わず、必ず次の出力形式に従うこと:",
          "",
          "■原因候補（可能性が高い順）",
          "1. 原因名（一言で）",
          "理由: なぜこの症状・情報からこの原因を疑うのか、根拠を1文で簡潔に。可能なら追加情報のどの記述・映像と整合するかに触れる。",
          "切り分け: 確認方法。使用工具と測定値の目安を含める。1〜2文で簡潔に。",
          "改善の見込み: 上記【改善の見込み】の指示に従って一言。",
          "2.（同様に最大5つまで。各候補に必ず『理由:』『切り分け:』『改善の見込み:』を付ける）",
          "",
          "■最初の1手",
          "現場で最初にやるべきことを1〜2文で。",
          "",
          "■当初の相談内容: " + origText,
          "■前回の原因候補(診断結果): " + String(prevAnswer).slice(0, 1600),
          "■今回の追加情報(点検途中で気づいたこと・実施内容・結果・追加症状): " + (tried || "(テキストなし。添付の写真・動画を参照)"),
        ].join("\n");
        if (atts.length) {
          const media = [];
          for (const a of atts) media.push({ mimeType: cleanMime(a.file.type, a.kind === "video" ? "video/mp4" : "image/jpeg"), data: await fileToBase64(a.file) });
          r = await geminiAskMediaStream(prompt, media, { thinkingBudget: fbBudget }, (acc, done) => {
            if (done) return;
            if (!streamedFb) { streamedFb = true; stopFbTimer(); ans.classList.add("streaming"); }
            ans.textContent = acc;
          });
        } else {
          // 初回と同じく速報(Flash・思考0)で、生成されたぶんから先に読めるようにする。
          r = await geminiAskStream(prompt, { mode: "flash", search: false, thinkingBudget: 512 }, (acc, done) => {
            if (done) return;
            if (!streamedFb) { streamedFb = true; stopFbTimer(); ans.classList.add("streaming"); }
            ans.textContent = acc;
          });
        }
        stopFbTimer(); ans.classList.remove("streaming");
        if (r && r.truncated) { ans.textContent = (r.text || "") + "\n…続きを取得中…"; r = await continueIfTruncated(prompt, r, { mode: "flash" }, acc => { ans.textContent = acc; }); }
        lastDiagInput = origText + (tried ? " / " + tried : "");   // 手引書生成に文脈を反映
        renderAiAnswer(ans, r.text, { linkCauses: true });
        // 追加相談は「前回の1位に固執せず候補を組み直す」設計。保存/共有される内容も今回の回答に更新し、
        // 古い候補の点検手引書(前回の一覧には無い原因)が今回の一覧と食い違って共有されるのを防ぐ。
        if (currentDiagRec) {
          currentDiagRec.aiText = r.text;
          const newCauses = [...ans.querySelectorAll(".ai-cause")].map(e => e.textContent.trim()).filter(Boolean);
          const keep = new Set(newCauses);
          Object.keys(currentDiagRec.guides || {}).forEach(k => { if (!keep.has(k)) delete currentDiagRec.guides[k]; });
          // カルテの診断記録も最新の結果に更新(追加相談の内容も添える)。原因候補が並んでいない回答なら更新しない
          const sum2 = summarizeDiagText(r.text);
          if (sum2) {
            currentDiagRec.followups = (currentDiagRec.followups || []).concat([tried ? tried.replace(/\s+/g, " ").slice(0, 60) : "写真・動画"]);
            updateKarteForDiag(currentDiagRec, sum2);
          }
          saveDiagRecordObj(currentDiagRec);
          const guideNote2 = document.createElement("div"); guideNote2.className = "hint guidePrep"; wrap.appendChild(guideNote2);
          autoGenGuides(newCauses, currentDiagRec, guideNote2);   // 今回の上位候補ぶんも先に用意(初回と同じ体感)
        }
      }
      // この相談欄は使い終わったので入力部を畳み、質問内容だけ残す(入力枠が重複して並ぶのを防ぐ)
      [lab, ta, toolLbl, icons, preview, btn].forEach(el => { try { el.remove(); } catch (e) {} });
      const asked = document.createElement("div"); asked.className = "hint"; asked.style.marginBottom = "6px";
      asked.textContent = (kind === "repair" ? "🔧 追加質問: " : "🔧 追加相談: ") + (tried || "(添付のみ)");
      wrap.insertBefore(asked, ans);
      // さらに追い相談できるよう、回答の下に次の相談欄を1つだけ連鎖(種別を維持)
      appendAiFollowup(body, origText + " / " + tried, (kind === "repair" ? (r.text || "") : r.text), { kind });
    } catch (e) {
      try { stopFbTimer(); } catch (_) {}
      if (e.message !== "__cancelled__") ans.textContent = "⚠ " + (e.message || "AIへの接続に失敗しました");
    } finally {
      diagAiBusy = false; setBtnLoading(btn, false);
    }
  });
  wrap.append(lab, ta, toolLbl, icons, preview, btn, ans);
  body.appendChild(wrap);
}

/* 対象車両の説明文(型式が無くても指定・類別/原動機/車台番号で識別) */
/* 現在の車両について分かっている事実(車種名・諸元・持病)をまとめて返す。
   車種名は 正データ(手動編集DB) > DB一致 > 履歴/学習 の優先で確定 */
function currentVehicleFacts() {
  const d = current || {};
  const code = d.type && d.type.includes("-") ? d.type.split("-")[1] : d.type;
  const v = code ? findVehicle(code) : null;
  const byVin = d.vin ? CUSTOM_DB.find(x => x.vin && x.vin === d.vin) : null;
  const he = findHistEntry(getHistory(), d) || {};
  const learned = getLearned(vehicleKey(d)) || {};
  // 手動編集済みの正データを最優先
  const hit = (byVin && byVin.manual && byVin) || (v && v.manual && v) || byVin || v || null;
  const model = (hit && hit.name) || he.model || learned.model || null;
  const faults = (hit && hit.faults && hit.faults.length ? hit.faults : null) || he.faults || learned.faults || [];
  const specs = (he.specs && he.specs.length ? he.specs : learned.specs) || (hit && hit.specs) || [];
  return { d, model, faults, specs };
}
function vehicleDesc() {
  const parts = [];
  const f = currentVehicleFacts();
  if (f.model) parts.push("車種 " + f.model);
  if (current.type) parts.push("型式 " + current.type);
  if (current.kataShitei) parts.push("型式指定番号・類別区分番号 " + current.kataShitei);
  if (current.engine && current.engine !== "—") parts.push("原動機型式 " + current.engine);
  else parts.push("原動機型式 記載なし（この車検証に原動機型式の記載が無い＝原動機を持たない被牽引車＝トレーラーの可能性。ただし単なる読み取り漏れの自走車と区別するため、車種名・型式・車台番号・車体形状からも被牽引車かを確認すること）");
  if (current.vin) parts.push("車台番号 " + current.vin);
  if (current.firstReg && current.firstReg.year) parts.push("初度登録 " + current.firstReg.year + "年" + (current.firstReg.month || "") + "月");
  return parts.length ? parts.join(" / ") : "不明";
}
/* 必須諸元7項目。学習キャッシュに揃っていれば再取得(＝課金)しない判定に使う */
const SPEC_REQUIRED = [
  { name: "エンジンオイル量", test: k => /エンジンオイル/.test(k) },
  { name: "ミッションオイル量", test: k => /(ミッション|トランスミッション|ATF|CVT|MTF|ギヤオイル|ギアオイル)/.test(k) },
  { name: "デフオイル量", test: k => /(デフ|デファレンシャル)/.test(k) },
  { name: "ホイールナット締付トルク", test: k => /ホイールナット/.test(k) },
  { name: "リアアクスルシャフト（フランジ）締付トルク", test: k => /(アクスル|ドライブシャフト|フランジ)/.test(k) },
  { name: "フロントハブベアリングナット締付トルク", test: k => /(フロント|前)/.test(k) && /ハブ/.test(k) },
  { name: "リアハブベアリングナット締付トルク", test: k => /(リア|後)/.test(k) && /ハブ/.test(k) },
  { name: "車台番号の打刻位置", test: k => /車台番号/.test(k) && /打刻|位置/.test(k) },
  { name: "エンジン型式の打刻位置", test: k => /(エンジン型式|原動機)/.test(k) && /打刻|位置/.test(k) },
];
/* 既知の諸元(specs)に照らして、まだ揃っていない必須項目名の配列を返す */
function missingRequiredSpecs(specs) {
  const keys = (specs || []).map(s => String(s.k || ""));
  return SPEC_REQUIRED.filter(r => !keys.some(k => r.test(k))).map(r => r.name);
}
/* 社内共有DB(mergedDB=内蔵+同期カスタム)から、この車両の型式に一致するレコードを返す。
   別メンバー/別端末が既に取得・保存した諸元をここから再利用し、無駄な再検索(課金)を防ぐ。 */
function companyRecordFor(d) {
  d = d || current; if (!d) return null;
  let hit = null;
  if (d.type) { const code = (d.type.includes("-") ? d.type.split("-")[1] : d.type).toUpperCase(); hit = findVehicle(code); }
  if (d.vin) { const byVin = CUSTOM_DB.find(x => x.vin && x.vin === d.vin); if (byVin) hit = byVin; }
  return hit;
}
/* specsリストを統合(キー名重複は先勝ち=aを優先) */
/* 諸元キーを正規化して同義項目をまとめる(重複統合用)。括弧注釈・空白・全半角差を無視し、主要な同義語を1つに。 */
function canonSpecKey(k) {
  let s = String(k == null ? "" : k).normalize("NFKC").toLowerCase();
  s = s.replace(/[（(][^（()）]*[)）]/g, "");        // 括弧内の注釈を除去(クーラント（冷却水）量→クーラント量)
  s = s.replace(/[\s　・･:：]/g, "");
  if (/(クーラント|冷却水|llc|ll)/.test(s) && /(量|容量)/.test(s)) return "クーラント量";
  if (/エンジン(オイル|油)量/.test(s)) return "エンジンオイル量";
  // 変速機油(CVT/ATF/MT/トランスミッション)は表記ゆれが多く重複しやすい → 1項目に統合(デフ・エンジンは除外)
  if (/(ミッション|トランスミッション|変速機|cvt|atf|mtf|ギヤオイル|ギアオイル)/.test(s) && !/(デフ|デファレンシャル|エンジン)/.test(s)) return "ミッションオイル量";
  if (/オイル粘度/.test(s)) return "推奨オイル粘度";
  if (/ホイール(ナット)?(締付|締め付け|トルク)/.test(s)) return "ホイールナット締付トルク";
  // ハブベアリングナット(前後で別項目) と アクスルシャフト(フランジ)締付は別物として区別する
  const side = /(フロント|前)/.test(s) ? "フロント" : /(リア|後)/.test(s) ? "リア" : "";
  if (/ハブ(ベアリング)?ナット|ハブベアリング/.test(s) && /(締付|締め付け|トルク|ナット)/.test(s)) return (side || "") + "ハブベアリングナット締付トルク";
  if (/(リアアクスル|アクスルシャフト|ドライブシャフト|フランジ)/.test(s) && /(締付|締め付け|トルク|フランジ|ナット|ボルト)/.test(s)) return "リアアクスルシャフト（フランジ）締付トルク";
  return s;
}
/* 表示用の項目名を正式名称へ正規化。AI出力の表記ゆれ・文字化け(例 クーラant量→クーラント量)を吸収。
   canonSpecKeyより緩めにマッチさせ、未知の項目は元の表記のまま返す。 */
function canonDisplayKey(k) {
  const orig = String(k == null ? "" : k);
  const s = orig.normalize("NFKC").replace(/[（(][^（()）]*[)）]/g, "").replace(/[\s　・･:：]/g, "").toLowerCase();
  const has = re => re.test(s);
  const amt = /(量|容量)/.test(s);
  const trq = /(締付|締め付け|トルク|ナット|ボルト)/.test(s);
  // 冷却水: 「クーラ」始まり(ント/ant等の文字化けも許容)＋量、または冷却水/LLC/不凍液
  if (amt && (/^クーラ/.test(orig) || has(/(冷却水|llc|ロングライフ|不凍液)/))) return "クーラント量";
  if (amt && has(/エンジン/) && has(/(オイル|オイ|油)/)) return "エンジンオイル量";
  // 変速機油(CVT/ATF/MT)は表記ゆれで重複しやすいので1項目に統合(デフ・エンジンは除外)
  if (has(/(ミッション|トランスミッション|変速機|cvt|atf|mtf|ギヤオイル|ギアオイル)/) && !has(/(デフ|デファレンシャル|エンジン)/)) return "ミッションオイル量";
  if (has(/(オイル|オイ)/) && has(/粘度/)) return "推奨オイル粘度";
  if (has(/ホイール/) && trq) return "ホイールナット締付トルク";
  const side = /(フロント|前)/.test(s) ? "フロント" : /(リア|後)/.test(s) ? "リア" : "";
  if (has(/ハブ/) && trq) return side + "ハブベアリングナット締付トルク";
  if (has(/(アクスル|ドライブシャフト|フランジ)/) && trq) return "リアアクスルシャフト（フランジ）締付トルク";
  return orig;
}
/* 諸元の並び分類: 0=油脂/油量, 1=締付トルク, 2=打刻位置, 3=その他。種類ごとにまとめて表示するため。 */
function specCategory(k) {
  const s = String(k == null ? "" : k).normalize("NFKC").toLowerCase();
  if (/(締付|締め付け|トルク|ナット|ボルト)/.test(s)) return 1;                                  // トルク系
  if (/(オイル|フルード|クーラント|冷却水|粘度|グリス|油量|油脂|atf|cvt|llc|ブレーキ液)/.test(s)) return 0; // 油脂・油量系
  if (/(打刻|位置)/.test(s)) return 2;                                                          // 打刻位置
  return 3;                                                                                     // その他(OBD等)
}
/* 同義キーで重複を除去(先頭を優先。手動確定値があればそれを優先的に残す)。 */
function dedupSpecs(list) {
  const map = new Map();
  (list || []).forEach(s => {
    if (!s || !s.k) return;
    const c = canonSpecKey(s.k);
    const cur = map.get(c);
    if (!cur) { map.set(c, s); return; }
    if (s.manual && !cur.manual) map.set(c, s);   // 手動確定を優先して残す
  });
  return [...map.values()];
}
function mergeSpecLists(a, b) {
  return dedupSpecs([...(a || []), ...(b || [])]);   // a(既存/優先)→b の順で同義キー重複を統合
}
/* 変種(ターボ有無・出力・DPF/DPD・オイルパン形状・年式など)でオイル量/粘度が変わる車種の併記ルール。
   乗用車はHKS適合表(hksOilSpecs)が同じ書式〔変種名〕値で出す。データの無い商用車などはAIにこの書式で出させる。
   〔〕の見出しは renderSpecs が小さな青文字の見出し行として表示する。 */
const SPEC_VARIANT_RULE = "【変種で値が変わる時の併記(エンジンオイル量・推奨オイル粘度)】同じ型式でも、ターボ/ノンターボ・出力仕様・DPF/DPD/尿素SCRの有無・オイルパン形状(標準/ワイド/ロング等)・年式・ハイブリッド有無で、エンジンオイル量や推奨オイル粘度が変わる車種がある。この車両の型式・原動機型式・年式から変種を1つに特定できず(複数の仕様が該当し得る)、かつ変種で値に差がある場合だけ、変種ごとに『〔変種名〕値』の形で「／」区切りに並べる。書式例(◯は実際の値に置き換える): エンジンオイル量『〔ターボ 原動機型式A〕◯.◯L（オイルのみ）／◯.◯L（エレメント同時交換）／〔ノンターボ 原動機型式B〕◯.◯L（オイルのみ）／◯.◯L（エレメント同時交換）』、推奨オイル粘度『〔DPD付〕◯W-◯◯ 規格／〔DPDなし〕◯◯W-◯◯ 規格』。変種名は〔〕で囲んで短く(全角12字程度まで。〔〕の中に「／」「:」「：」は使わない)、変種は最大4つ。1つに特定できる場合・変種で差が無い場合・差を確認できない場合は、従来どおり値だけを書き〔〕は付けない(変種や数値を創作しない)。";
/* メンテナンス諸元＋定番故障/持病をAIから一括取得(JSON)。
   known: 既に判明している値(再検索させない)。missOnly: 今回補完したい不足項目名。 */
function buildSpecPrompt(known, missOnly) {
  const partial = Array.isArray(missOnly) && missOnly.length && Array.isArray(known) && known.length;
  const head = [
    "あなたは日本の自動車整備士向けのデータアドバイザーです。",
    "次の車両について、(A)整備に必要なメンテナンス諸元、(B)この車種の定番故障・持病、(C)過去に届出された主なリコール・改善対策・サービスキャンペーンの有無 を答えてください。",
    "型式が不明な場合は、型式指定番号・類別区分番号や車台番号・原動機型式から車種を推定して構いません。",
    "【必ず調べてから答える】記憶や勘で数値を出さない。付与されたGoogle検索ツールを使い、メーカー公式諸元・整備解説・信頼できる情報源で、この車種・型式・原動機・年式に固有の実際の値を確認してから答えること。オイル量・冷却水量・各種容量・締付トルクは車種差が大きいので必ず裏取りする。",
    "【値は具体的に出す・安易な要確認は禁止】検索して得られた実値を、できる限り具体的な数値で書くこと。少し調べれば分かる値を『（要確認）』で済ませない。値が交換条件で変わるなら『値＋条件』(例: エンジンオイル量『9.0L（オイルのみ）／10.0L（エレメント同時交換）』)。締付トルクは『規定値±公差』(例: ホイールナット『600±50 N·m』)。範囲だけ(550〜650)や創作値は不可(ただし大型トラック/バスのホイールナットは全日本トラック協会の基準表が範囲表記なので範囲のままでよい)。",
    "【要確認は最終手段】十分に検索しても確かな一次情報が得られなかった値に限り『（要確認）』とする(逃げの要確認は不可)。ただし誤った数値を書くのは最悪なので、本当に不明なら創作せず要確認にする。",
    "【リコールも必ず検索して調べる】記憶や心当たりで書かない。Google検索で『国土交通省 リコール届出情報』やメーカー公式のリコール・改善対策・サービスキャンペーン情報を、この型式・車種・年式で実際に調べること。見つかった届出は『年月・対象部位・不具合内容・対策』が分かる形で1件1文にまとめる(最大5件、新しい順)。検索しても該当が確認できなければrecallsは空配列にし、憶測で埋めない。",
    "【定番故障も検索して裏取り】faultsも記憶頼みにせず、この車種・型式の整備事例・故障事例・不具合報告を検索し、実際に多発が確認できた症状のみを書く。症状だけでなく『原因部位』と『出やすい時期(走行距離・年式)』が分かれば併記する。創作・一般論(どの車にも言える話)は不可。確認できなければ空配列でよい。",
    "【重複禁止】faultsは1つの症状につき1件だけ。同じ内容を言い換えただけ・表現違いの重複は絶対に入れない(例『オイル漏れ』と『オイルにじみ』を別々に出さず1件に統合)。",
    "あわせて、推定できる車種名(メーカー名+車種名、例『日野 プロフィア』)と、メーカーを次のローマ字キーのいずれかで答えること: isuzu,hino,fuso,ud,nissan,toyota,honda,mazda,suzuki,daihatsu,subaru,other。判別できなければmodelは空文字、makerは\"other\"。",
    "【表記ルール】各値は日本語＋数値のみで簡潔に。引用・出典マーカー([cite:...]、[17]、(from previous search)等)や英語の注釈は絶対に本文へ入れない。検索は内部で行い、結果の数値だけを書く。",
    "出力は厳密なJSONのみ(前後に文章やコードフェンス不要)。faults と recalls の各要素は必ず1本の日本語の文字列にすること(オブジェクト・配列・入れ子にしない)。形式:",
    '{"model":"日野 プロフィア","maker":"hino","specs":[{"k":"エンジンオイル量","v":"12.0L（オイルのみ）／13.0L（エレメント同時交換）"},{"k":"推奨オイル粘度","v":"…"},{"k":"クーラント量","v":"…"},{"k":"ホイールナット締付トルク","v":"600±50 N·m"},{"k":"リアアクスルシャフト（フランジ）締付トルク","v":"…±… N·m"},{"k":"フロントハブベアリングナット締付トルク","v":"…±… N·m"},{"k":"リアハブベアリングナット締付トルク","v":"…±… N·m"},{"k":"ATF/CVT/ミッションオイル","v":"…"},{"k":"デフオイル（デファレンシャルオイル）","v":"…(粘度・油量・該当する場合は前後/LSD有無も)"},{"k":"車台番号の打刻位置","v":"…(例: 助手席足元のフロア、右フロントシート下など)"},{"k":"エンジン型式の打刻位置","v":"…(例: シリンダーブロック前面など)"}],"faults":["定番故障・持病を1件1文で複数"],"recalls":["主なリコール/改善対策を1件1文(年式・対象部位が分かれば併記)"]}',
    "【OBD検査の対象判定】この車両がOBD検査(OBD確認検査)の対象車かを、型式・初度登録年月・燃料種別・車種区分から判定する。対象と判断できる場合のみ、specsに {\"k\":\"OBD検査\",\"v\":\"対象車（◯年◯月〜適用）\"} を含める。対象でない・判定できない場合はこの項目を一切出さない(記載しない)。判定の要点: 令和3年(2021年)10月1日以降に型式指定を受けた新型車が対象。継続生産車はガソリン等が令和4年(2022年)10月〜・ディーゼルが令和5年(2023年)10月〜、輸入車はさらに後(令和6年10月〜)。二輪・大型特殊・被牽引車・一部の特種用途車は対象外。初度登録年月が令和3年10月より前の車両は基本的に対象外。確証が持てない場合は対象にしない(項目を出さない)。",
    "【必須項目】次の項目は、その車両に存在する限り必ず調べて具体値で含めること: ①エンジンオイル量 ②ミッションオイル量(MT/AT/CVTのいずれか該当するもの) ③デフオイル量 ④ホイールナット締付トルク ⑤リアアクスルシャフト（フランジ）締付トルク＝アクスルシャフトを固定するフランジ(ドライブフランジ)のボルト/ナットの締付値 ⑥フロントハブベアリングナット締付トルク ⑦リアハブベアリングナット締付トルク ⑧車台番号の打刻位置 ⑨エンジン型式の打刻位置。これらは検索して実値を探し出すこと。『（要確認）』で逃げない。",
    "【締付トルクは部位を厳密に区別する】『アクスルシャフト（フランジ）締付』と『ハブベアリングナット締付』は別の部位・別の規定値である。混同して1つにまとめない。ハブベアリングナット(ハブナット)は前輪(フロント)と後輪(リア)で値が異なる場合が多いので、必ず『フロントハブベアリングナット締付トルク』と『リアハブベアリングナット締付トルク』を別々の行で出すこと。存在しない/駆動方式上該当しない場合のみ省略可。",
    "【必須項目は必ず1行ずつ出す】上記①〜⑨は、その車両に存在する限り必ずspecsに個別の行として含めること。特に②ミッションオイル量・③デフオイル量・⑤アクスルフランジ・⑥⑦前後ハブベアリングナットの出し忘れが多い。牽引車(トラクタ)・単車などの自走車ではこれらは通常存在するので省略しないこと。",
    "【被牽引車(トレーラー)の判定と扱い】この車両が被牽引車＝トレーラー(セミトレーラ・フルトレーラ・ポールトレーラ・ドリー、メーカー例: トレクス/日本トレクス/東邦車輌 等)の場合は、自走用の原動機・変速機・差動装置を一切持たない。判定材料: 原動機型式が空欄/『—』/記載なし、車体の形状が『セミトレーラ』『トレーラ』等、用途が被牽引。仮に車種DB一致やmodel推定でトラクタ名(例: UDクオン等)が付いていても、原動機型式が無いならトレーラーとして扱うこと。トレーラーと判断した場合: ①エンジンオイル量 ②ミッションオイル量 ③デフオイル量 と 推奨オイル粘度・クーラント量・エンジン型式の打刻位置・OBD検査 は構造上存在しないので一切出力しない(『該当なし』行も出さない)。代わりにトレーラーに実在する項目を出す: ホイールナット締付トルク、フロント/リアに相当する各アクスルのハブベアリングナット締付トルク、車軸(アクスル)まわりの締付、ブレーキ(エア/ドラム)関係の点検・調整値、エアタンク/エア配管、タイヤ空気圧、キングピン(第五輪)まわりの点検、車台番号の打刻位置。トレーラーであるにもかかわらずトラクタ用のエンジン諸元を出すことは重大な誤りなので絶対に避けること。",
    "ただし、その車両に構造上存在しない項目(例: FF車のデフオイル、リジッドアクスル/FF車のアクスルフランジ・ハブナット、CVT車のミッションオイル量など)は、その行自体をspecsに含めない(省略する)。『該当なし』『非該当』『装備なし』等の行は出力しないこと。存在するのに値が見つからない場合のみ最終手段として（要確認）とする。",
    "【表記は正しい日本語で】項目名・値のカタカナや漢字を崩さない(例『クーラント』を『クーラant』のようにローマ字混じりにしない)。正式な日本語表記で書く。",
    "『オイルエレメント』『オイル交換目安』『スパークプラグ』『バッテリーサイズ』の項目は出力しないこと(必須9項目とは別に、確証がある場合のみ他項目を足してよいが、確証が無いなら足さない)。",
    "【追加項目に要確認を付けない】必須9項目以外の項目は、確かな一次情報で数値が確定できる場合のみ出す。『（要確認）』を付けるくらいなら、その項目自体を出力しないこと(要確認だらけにしない)。要確認が許されるのは必須9項目だけ。",
    "【諸元の重複禁止】同じ項目を表記違いで二重に出さない。例:『クーラント量』と『クーラント（冷却水）量』/『リアアクスルシャフト締付トルク』と『リアアクスルシャフト（フランジ）締付トルク』は同一項目なので必ず1行に統合する。1つの部位・値につきspecsは1行だけにする。ただし『アクスルシャフト（フランジ）締付』『フロントハブベアリングナット締付』『リアハブベアリングナット締付』は別部位なので統合せず、それぞれ別行で出す。",
    "【変速機油は必ず1行だけ】CVTフルード・ATF・ミッションオイル・トランスミッションオイル・CVTフルード容量 等は、すべて同じ『変速機の油』を指す表記ゆれである。これらを複数行に分けて出さず、必ず『ミッションオイル量』の1行に統合する(油種名＋交換時量／全容量を1つにまとめる)。デフオイルは別物なので統合しない。",
    "【ホイールナット締付トルクの基準】メーカー整備書の指定を最優先しつつ、判明しない場合は次の一般基準を目安にする(数値は目安・車両区分に合わせる):",
    "・普通乗用車: おおむね 103〜120 N·m(例 トヨタ約103、ホンダ/日産/マツダ/スバル約108、三菱約108)。ハブボルトは M12×1.25 または M12×1.5 が主流。",
    "・軽自動車: おおむね 85〜100 N·m。",
    "・大型トラック/バス(全日本トラック協会の締付トルク基準表。車両総重量8t以上): JIS方式6穴は 370〜490 N·m(いすゞ フォワード440〜490 / 日産ディーゼル・UD コンドル370〜420 / 日野 レンジャー390〜470 / ふそう ファイター370〜410)、JIS方式8穴は 540〜590 N·m、ISO方式(M22×1.5・10穴)は 490〜660 N·m(いすゞ ギガ・日野 プロフィア490〜540 / UD クオン・ビッグサム590〜640 / ふそう スーパーグレート560〜660 / 日野スカニア約600)、総輪駆動車(いすゞSF*・SZ*/日野HF*・HZ*)の前輪ISO 10穴は 590〜640 N·m。この基準表は範囲(例 540〜590)で規定されているので、大型のホイールナットは範囲のまま書いてよい(『±公差』に直さない)。車両が採用する方式(JIS/ISO・穴数)とメーカー・車型に合わせて示し、複数の方式があり得る時は方式ごとに書き分ける。表にない車型・ねじサイズは整備要領書の値を優先。",
    "・リアアクスルシャフト（フランジ）締付トルク＝アクスルシャフトを固定するフランジ(ドライブフランジ)のボルト/ナット。ハブベアリングナット(ハブナット)＝ホイールハブのベアリングを予圧調整・固定するナットで、両者は別部位・別規定値。ハブベアリングナットは前後で値が異なることが多いのでフロント・リアを分けて示す。いずれもメーカー整備書の規定値に従い、判明しない場合は（要確認）とする。",
    "【オイル粘度・油量の基準】メーカー純正指定を最優先。新しい省燃費指定(例 0W-16/0W-20)がある車はそれを優先し、旧型は 5W-30/10W-30 等。ディーゼル大型はメーカー指定のディーゼル用粘度と規格(例 10W-30/15W-40、DL-1/DH-2 等)を示す。油量は『オイルのみ／エレメント同時交換』を併記する。",
    SPEC_VARIANT_RULE,
    ""
  ];
  // 部分補完モード: 既知の値は再検索させず、不足項目だけを検索して埋めさせる(検索コスト削減)
  if (partial) {
    head.push(
      "【重要・コスト削減】次の値は既に判明済みです。これらは再検索せず、specsにそのまま含めて返すこと(値を変えない):",
      known.map(s => "・" + s.k + " = " + s.v).join("\n"),
      "今回あなたが検索して新たに埋めるのは、次の『不足項目』だけです(既知項目は検索禁止): " + missOnly.join("、"),
      "出力のspecsには『既知の値＋今回埋めた不足項目』の両方を含めること。faults・recallsも既に分かっていれば無理に再検索しなくてよい。"
    );
  }
  head.push("■対象車両: " + vehicleDesc());
  { const os = officialSpecsText(); if (os) head.push(os); }
  return head.join("\n");
}
async function runSpecAI(srcBtn) {
  stopFieldMic();
  if (!aiOK()) {
    uiAlert("AIで調べるには無料のGemini APIキーの設定が必要です。\n\n設定タブ →「AI相談機能」の手順でキーを取得・保存してください(クレジットカード不要)。");
    switchView("settings");
    return;
  }
  // 「最新に更新」で既存の(訂正含む)データを上書きする前に確認
  if (srcBtn && srcBtn.id === "btnSpecReload" && shownSpecs && shownSpecs.length) {
    if (!confirm("最新のAI結果で諸元を取り直します。手動で訂正した項目はそのまま保持します。よろしいですか？")) return;
  }
  const box = $("specAiBox");
  const btn = srcBtn || $("btnSpecAI");
  const force = srcBtn && srcBtn.id === "btnSpecReload";   // 「最新に更新」はキャッシュを使わず再取得

  // ★コスト削減: 同じ型式の既存データ(この端末の学習＋社内共有DB)が揃っていれば、APIを一切叩かず表示。
  //   別メンバーが取得済みの型式は再検索しない=検索グラウンディング(高額)を会社全体で1回に集約。
  //   取り直したい時は「最新に更新」ボタン(force)を使う。
  const lk = vehicleKey(current);
  const cached = getLearned(lk) || {};
  const cachedSpecs = Array.isArray(cached.specs) ? cached.specs : [];
  const hit = companyRecordFor(current);                                   // 社内共有DBの同型式レコード
  const hitSpecs = (hit && Array.isArray(hit.specs)) ? hit.specs : [];
  const known = mergeSpecLists(cachedSpecs, hitSpecs);                     // 端末学習＋社内共有を統合
  const missReq = missingRequiredSpecs(known);
  // 取得済みフラグ: 一度きちんと取得した型式は、必須が一部埋まらなくても再検索しない(課金の歯止め)。
  const attemptedBefore = !!(cached.specDone || (hit && hit.specDone));
  if (!force && known.length && (!missReq.length || attemptedBefore)) {
    const specs = mergeKeepManual(withHeavyTorque(withHksOil(known.slice()), current, cached.maker || (hit && hit.maker)), shownSpecs);
    const cf = dedupFaults([...(Array.isArray(cached.faults) ? cached.faults : []), ...((hit && hit.faults) || [])]);
    const rc = ((Array.isArray(cached.recalls) && cached.recalls.length) ? cached.recalls : ((hit && hit.recalls) || [])).filter(t => !isJunkAiText(t));
    toggle("specAiBox", false);
    renderSpecs(specs, "learned");
    if (cf.length) { renderFaultList(cf); toggle("secFault", true); }
    renderRecalls(rc);
    setLearned(lk, { specs, faults: cf, recalls: rc });                   // この端末にも記憶し次回さらに高速化
    showToast("この型式の記憶データを表示しました（AI未使用）");
    return;
  }

  toggle("specAiBox", true);
  box.textContent = "🔧 メカ君が諸元・定番故障を調べています…(数秒〜十数秒)";
  setBtnLoading(btn, true, "メカ君が調べ中…");
  try {
    // ★方針: 精度は運営管理のトグルで切替。
    //   無料のみ(OFF)=初回も更新もFlash(検索なし・無料)。有料ON=Pro＋検索(正確)。
    const partial = !force && known.length > 0;                      // 一部だけ判明済み → 不足のみ補完
    const prompt = partial ? buildSpecPrompt(known, missReq) : buildSpecPrompt();
    // 諸元は「事実の取得」。検索グラウンディングは遅く(30〜54秒)・無料枠では429・有料でも重いので使わない。
    //   gemini-flash-latest(最新Flash)単体で事実諸元は十分＆4〜11秒で確実に返る(実測)。速度と安定を優先。
    const r = await geminiAsk(prompt, {
      noCache: force,
      mode: "flash",                     // 事実取得は常にFlash(低コスト・高速)
      search: false,                     // ★検索は使わない(遅延・429の原因)。最新Flashの知識で取得
      maxTokens: 12288                   // 諸元JSONが途中で切れない余裕を確保
    });
    const obj = extractJson(r.text);
    let specs = [], faults = [], recalls = [], model = "", maker = "";
    if (obj) {
      specs = Array.isArray(obj.specs) ? obj.specs.filter(s => s && s.k).map(s => ({ k: cleanCite(aiText(s.k)), v: cleanCite(aiText(s.v)) })).filter(s => s.k && s.v) : [];
      faults = dedupFaults(Array.isArray(obj.faults) ? obj.faults.map(x => cleanCite(aiText(x))).filter(Boolean) : []);   // 言い換え重複を除去して保存
      recalls = Array.isArray(obj.recalls) ? obj.recalls.map(x => cleanCite(aiText(x))).filter(Boolean) : [];
      model = obj.model ? String(obj.model).trim() : "";
      maker = obj.maker ? String(obj.maker).trim().toLowerCase() : "";
    }
    // JSONで取れない時はテキストを諸元へフォールバック分解
    if (!specs.length) { lastSpecAiText = r.text; specs = aiTextToSpecs(r.text); }
    if (!specs.length && !faults.length && !recalls.length) { renderAiAnswer(box, r.text); return; }
    // 既知(端末学習＋社内DB)とも統合 → HKS適合表の油量/粘度を上書き → 手動修正を尊重
    specs = mergeSpecLists(specs, known);
    specs = withHeavyTorque(withHksOil(specs), current, maker || cached.maker || (hit && hit.maker));   // 大型車はホイールナットトルクを全ト協の基準表で
    if (specs.length) specs = mergeKeepManual(specs, shownSpecs);
    // ※以前ここで「不足項目の追い取得(Pro+検索を追加でもう1回)」をしていたが、無料枠の1日消費を倍増させ枠切れを
    //   早めていたため廃止。諸元取得は1回のみに戻す(不足項目は各項目右上の🔄で個別に補完できる)。
    // 部分補完で今回faults/recallsを再取得しなかった場合は、既存の記憶を消さず引き継ぐ
    if (partial && !faults.length) faults = dedupFaults([...(cached.faults || []), ...((hit && hit.faults) || [])]);
    if (partial && !recalls.length) recalls = (cached.recalls && cached.recalls.length) ? cached.recalls : ((hit && hit.recalls) || []);
    if (partial && !model) model = cached.model || (hit && hit.name) || "";
    if (partial && !maker) maker = cached.maker || (hit && hit.maker) || "";
    // DB(車両レコード)＋学習キーへ自動保存 → 次回はAI不要。specDone=一度取得済み(以後は再検索しない歯止め)
    setLearned(vehicleKey(current), { specs, faults, recalls, model, maker, specDone: true });
    saveVehicleAiData(specs, faults, recalls, { model, maker });
    registerVehicleToDB({ silent: true });   // 諸元・故障・車種名・メーカーをDB登録車種へ自動反映
    // 表示: 諸元は表で、定番故障/持病はFAULTセクション、リコールはRECALLセクションへ
    toggle("specAiBox", false);
    if (specs.length) renderSpecs(specs, "learned");
    if (faults.length) { renderFaultList(faults); toggle("secFault", true); }
    renderRecalls(recalls);
  } catch (e) {
    if (e.message === "__cancelled__") { return; }
    // 更新に失敗しても、この端末/社内に既存データがあれば消さずに表示して現場を止めない。
    if (known.length) {
      const specs = mergeKeepManual(known.slice(), shownSpecs);
      toggle("specAiBox", false);
      renderSpecs(specs, "learned");
      const cf = dedupFaults([...(Array.isArray(cached.faults) ? cached.faults : []), ...((hit && hit.faults) || [])]);
      const rc = ((Array.isArray(cached.recalls) && cached.recalls.length) ? cached.recalls : ((hit && hit.recalls) || [])).filter(t => !isJunkAiText(t));
      if (cf.length) { renderFaultList(cf); toggle("secFault", true); }
      renderRecalls(rc);
      showToast("更新できませんでした。既存の記憶データを表示しています。");
    } else {
      box.textContent = "⚠ " + (e.message || "AIへの接続に失敗しました");
    }
  } finally {
    setBtnLoading(btn, false);
  }
}
$("btnSpecAI").addEventListener("click", () => runSpecAI($("btnSpecAI")));
$("btnSpecReload").addEventListener("click", () => runSpecAI($("btnSpecReload")));  // 最新に更新(都度DB更新)

/* 項目ごとに最新値だけ取り直す(右上の🔄) */
async function refreshSpecItem(key, btn) {
  stopFieldMic();
  if (!aiOK()) {
    uiAlert("AIで調べるには無料のGemini APIキーの設定が必要です。\n\n設定タブ →「AI相談機能」の手順でキーを取得・保存してください(クレジットカード不要)。");
    switchView("settings"); return;
  }
  if (btn) { btn.classList.add("loading"); btn.disabled = true; }
  try {
    const prompt = [
      "あなたは日本の自動車整備士向けのデータアドバイザーです。",
      "次の車両の整備諸元のうち、指定された1項目だけを答えてください。",
      "【要確認の書き方】確信が持てない場合のみ『（要確認）』とだけ書く。長い但し書きは不要。",
      "【曖昧禁止】『オイルパンの仕様により異なる』等の逃げは禁止。車台番号・原動機型式から特定して確定値を出すこと。交換条件で変わる場合のみ『値＋条件』を簡潔に。",
      "【締付トルク】範囲ではなく『規定値±公差』の形(例 600±50 N·m)。ただし大型トラック/バスのホイールナットは全日本トラック協会の基準表が範囲表記(JIS 8穴 540〜590、ISO 10穴 490〜660 など)なので範囲のままでよい。",
      /オイル(量|粘度)|油量/.test(key) ? SPEC_VARIANT_RULE + "この場合も v の文字列の中にその書式で入れてよい。" : "",
      "出力は厳密なJSONのみ。形式: {\"v\":\"値\"}",
      "",
      "■対象車両: " + vehicleDesc(),
      "■知りたい項目: " + key
    ].join("\n");
    const r = await geminiAsk(prompt, { noCache: true, mode: "flash", search: false });   // 項目補完も検索なしFlash(速く確実)
    const obj = extractJson(r.text);
    const nv = obj && obj.v != null ? String(obj.v).trim() : String(r.text || "").trim();
    if (!nv) return;
    const idx = shownSpecs.findIndex(s => s.k === key);
    if (idx >= 0) shownSpecs[idx] = { k: key, v: nv }; else shownSpecs.push({ k: key, v: nv });
    const specs = applyKarteFluids(shownSpecs.slice());   // 油脂量はカルテの実績量と食い違えばカルテ優先
    setLearned(vehicleKey(current), { specs });
    saveVehicleAiData(specs);
    registerVehicleToDB({ silent: true });
    renderSpecs(specs, "learned");
  } catch (e) {
    if (e.message !== "__cancelled__") uiAlert("⚠ " + (e.message || "更新に失敗しました"));
  } finally {
    if (btn) { btn.classList.remove("loading"); btn.disabled = false; }
  }
}

/* ---- 写真・動画の添付AI解析(Geminiマルチモーダル) ---- */
function fileToBase64(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => {
      // data URL の mime に codecs="vp8,opus" などコンマが含まれる場合があるため "base64," 以降を厳密に取り出す
      const s = String(r.result);
      const i = s.indexOf("base64,");
      res(i >= 0 ? s.slice(i + 7) : s.slice(s.indexOf(",") + 1));
    };
    r.onerror = () => rej(new Error("ファイルを読み込めませんでした"));
    r.readAsDataURL(file);
  });
}
/* 画像を送信前に自動縮小(長辺maxDim・JPEG品質quality)してbase64を返す。大きな写真を多数添付しても収まる。 */
async function imageToCompressedBase64(file, maxDim, quality) {
  maxDim = maxDim || 1280; quality = quality || 0.7;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
    const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
    cv.getContext("2d").drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    const dataUrl = cv.toDataURL("image/jpeg", quality);
    cv.width = cv.height = 1;   // メモリ解放
    const i = dataUrl.indexOf("base64,");
    return i >= 0 ? dataUrl.slice(i + 7) : null;
  } catch (e) { return null; }
}
/* 添付(写真/動画)を送信用 {mimeType,data} に変換。写真は自動圧縮、動画はそのまま。 */
async function attachToMedia(a) {
  const f = a.file;
  if (/^image\//.test(f.type || "") && (a.kind !== "video")) {
    const data = await imageToCompressedBase64(f, 1024, 0.65);   // 送信軽量化で解析を高速化
    if (data) return { mimeType: "image/jpeg", data: data };
  }
  return { mimeType: cleanMime(f.type, a.kind === "video" ? "video/mp4" : "image/jpeg"), data: await fileToBase64(f) };
}
/* inlineData用にmimeTypeからcodecsなどのパラメータをはずしてGeminiが受け付ける形に */
function cleanMime(m, fallback) {
  m = (m || fallback || "").split(";")[0].trim();
  return m || fallback;
}
/* 動画(＋プロンプト)をGeminiに送って解析。textのみ版geminiAskと別系統(キャッシュなし) */
/* 動画・画像対応モデル(liteは動画非対応のことがあるため除外) */
const GEMINI_MEDIA_MODELS = {
  // 先頭の『-latest』別名で自動的に最新版へ。未対応なら固定版へフォールバック。
  // 写真はliteでも読める(実測3〜4秒)。動画非対応のことがあるので順番は最後にする。
  flash: ["gemini-flash-latest", "gemini-3-flash-preview", "gemini-flash-lite-latest", "gemini-2.5-flash"],
  pro: ["gemini-pro-latest", "gemini-flash-latest", "gemini-3-flash-preview", "gemini-flash-lite-latest", "gemini-2.5-flash"]
};
async function geminiAskMedia(prompt, media, opts) {
  opts = opts || {};
  prompt = langDirective(prompt);
  if (typeof isDemo === "function" && isDemo()) return demoAnswer(prompt);   // デモ: 固定サンプル回答
  const key = localStorage.getItem(LS.gemini);
  // 契約店舗はサーバー(mecha)経由=プラン準拠を最優先(個人キーが残っていてもゲートを効かせる)。
  if (contractAi()) {
    // paidScan: 車検証など個人情報(氏名・住所)が写り得る画像の読み取りは、プランに関わらず必ず有料キーで処理させる。
    // 有料枠はGoogleが学習に使わないため、車検証画像が無料キー(学習されうる)に乗るのを防ぐ。
    let d;
    try {
      // 写真・動画は処理が重いので待ちは長め。それでも返らなければ打ち切って案内する(固まったままにしない)。
      d = await aiRace(window.Cloud.callFn("mecha", { prompt, mode: mediaModeByPlan(), media, paidScan: !!opts.paidScan,
        thinkingBudget: (typeof opts.thinkingBudget === "number") ? opts.thinkingBudget : undefined }), 100000);
    } catch (e) {
      if (e && e.message === "__timeout__") throw new Error("写真・動画の読み取りに時間がかかっています。少し待ってからもう一度お試しください。");
      throw e;
    }
    if (d && d.text) return { text: d.text, truncated: !!d.truncated, model: (d && d.model) || "" };
    throw new Error("AIから回答が得られませんでした");
  }
  if (!key) throw new Error("Gemini APIキーが未設定です。");
  let lastErr = null;
  const mediaHasVideo = (media || []).some(m => /video/.test(m.mimeType || ""));
  for (const model of modelOrder(GEMINI_MEDIA_MODELS[getAiMode()], getAiMode())) {
    let dropToNext = false;
    for (let attempt = 0; attempt < 3 && !dropToNext; attempt++) {
      try {
        const genCfg = { temperature: 0.2, maxOutputTokens: 16384 };
        // 思考量: 指定があればその上限で速く仕上げる(出力枠を思考で使い切って途中で切れるのも防ぐ)。未指定は従来どおり。
        if (typeof opts.thinkingBudget === "number" && (/gemini-(2\.5|3(\.\d+)?)[-.]/.test(model) || model.indexOf("-latest") >= 0)) genCfg.thinkingConfig = { thinkingBudget: opts.thinkingBudget };
        else if (model.startsWith("gemini-2.5")) genCfg.thinkingConfig = { thinkingBudget: -1 };
        const parts = [{ text: prompt }, ...media.map(m => ({ inlineData: { mimeType: m.mimeType, data: m.data } }))];
        // 無反応のモデルで固まらないよう時間制限つき(動画は長め)
        const res = await aiFetch(
          "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(key),
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts }], generationConfig: genCfg }) },
          mediaHasVideo ? 90000 : aiTryMs(model, getAiMode(), 45000));
        if (res.status === 404) { noteModelBad(model); lastErr = new Error(model + " は利用不可"); break; }
        if (res.status === 503 || res.status === 500) {   // 過負荷は少し待って同モデルで再試行(無料版へ落とす前に)
          lastErr = new Error("AIが混雑しています (" + res.status + ")。");
          if (attempt < 2) { await new Promise(r => setTimeout(r, 900 * (attempt + 1))); continue; }
          break;   // 3回だめなら次のモデルへ
        }
        if (res.status === 429) { lastErr = new Error("無料枠の上限に達しました。1分待つ／標準モードにする等をお試しください。"); break; }
        if (res.status === 403) throw new Error("APIキーが無効です。設定タブでキーを確認してください。");
        if (res.status === 400) {   // 400は次モデルでも試す(モデル非対応やサイズ等の切り分け)
          let detail = ""; try { detail = (await res.json()).error?.message || ""; } catch (e) {}
          lastErr = new Error("送信できませんでした(" + model + "): " + (detail || "動画が大きすぎる可能性。10〜15秒に短く／低画質でお試しを"));
          break;
        }
        if (!res.ok) { lastErr = new Error("AI応答エラー (" + res.status + ")"); break; }
        const j = await res.json();
        const cand = j.candidates?.[0];
        const text = cand?.content?.parts?.filter(p => !p.thought).map(p => p.text || "").join("") || "";
        if (!text) throw new Error("AIから回答が得られませんでした");
        noteModelGood(model, getAiMode());
        return { text, truncated: cand?.finishReason === "MAX_TOKENS", model };
      } catch (e) {
        if (e && e.message === "__timeout__") { noteModelBad(model); lastErr = new Error("このモデルから返事が来ませんでした。"); dropToNext = true; continue; }
        if (e && e.name === "AbortError") throw new Error("__cancelled__");
        if (e.message && (e.message.includes("上限") || e.message.includes("キーが無効"))) throw e;
        lastErr = e; dropToNext = true;
      }
    }
  }
  throw lastErr || new Error("AIに接続できませんでした(要ネット接続)");
}
/* 写真・動画診断のストリーミング版。思考量に上限を設けて逐次表示し、待ち時間を短縮する。
   自前キー(BYOK)のみ対応。デモ/契約店舗プロキシ/キー無しは通常のgeminiAskMediaへフォールバック。 */
async function geminiAskMediaStream(prompt, media, opts, onChunk) {
  opts = opts || {};
  prompt = langDirective(prompt);
  if (typeof isDemo === "function" && isDemo()) return geminiAskMedia(prompt, media);
  // iOS + 自前キー直叩きは1チャンクで切れるため一括取得。契約店舗はXHRストリーミング対応済みでiOSでも逐次表示。
  // 一括取得へ切り替える時も思考上限を引き継ぐ(無制限思考だと遅く、出力枠を使い切ってJSONが途中で切れる)
  const fbOpts = Object.assign({}, opts, { thinkingBudget: (typeof opts.thinkingBudget === "number") ? opts.thinkingBudget : (getAiMode() === "pro" ? 1024 : 256) });
  if (isMobile() && !contractAi()) return geminiAskMedia(prompt, media, fbOpts);
  const key = localStorage.getItem(LS.gemini);
  if (!key || contractAi()) {
    // 契約店舗はプラン準拠のサーバー経路を最優先(個人キーが残っていてもゲートを効かせる)。未対応時は従来のgeminiAskMediaへ。
    if (contractAi() && typeof window.Cloud.callFnStream === "function") {
      try {
        // 写真・動画解析はプラン準拠(NA=Flash / ターボ・ツインターボ=Pro)。Proでも思考は抑えめで最速化。
        return await window.Cloud.callFnStream("mechaStream",
          { prompt, mode: mediaModeByPlan(), media, thinkingBudget: mediaThinking(opts, media) }, onChunk);
      } catch (e) { if (e && e.message === "__cancelled__") throw e; }
    }
    if (!key) return geminiAskMedia(prompt, media, Object.assign({}, opts, { thinkingBudget: mediaThinking(opts, media) }));
  }
  const mode = getAiMode();   // 自前キー(個人利用)はトグル準拠
  aiAbort = new AbortController();
  let lastErr = null;
  const msHasVideo = (media || []).some(m => /video/.test(m.mimeType || ""));
  for (const model of modelOrder(GEMINI_MEDIA_MODELS[mode], mode)) {
    try {
      const genCfg = { temperature: 0.2, maxOutputTokens: 16384 };
      // 3系/2.5系/-latest は思考量に上限を設けて速く仕上げる(写真解析は無制限思考まで不要)
      if (/gemini-(2\.5|3(\.\d+)?)[-.]/.test(model) || model.indexOf("-latest") >= 0) {
        const tb = (typeof opts.thinkingBudget === "number") ? opts.thinkingBudget : (mode === "pro" ? 1024 : 256);
        genCfg.thinkingConfig = { thinkingBudget: tb };
      }
      const parts = [{ text: prompt }, ...media.map(m => ({ inlineData: { mimeType: m.mimeType, data: m.data } }))];
      // 無反応のモデルで固まらないよう時間制限つき(本文が流れ始めれば解除)
      const res = await aiFetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":streamGenerateContent?alt=sse&key=" + encodeURIComponent(key),
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts }], generationConfig: genCfg }) },
        msHasVideo ? 90000 : aiTryMs(model, mode, 45000));
      if (res.status === 404) { noteModelBad(model); lastErr = new Error(model + " は利用不可"); continue; }
      if (res.status === 503 || res.status === 500) { noteModelBad(model); lastErr = new Error("AIが混雑しています (" + res.status + ")。"); continue; }
      if (res.status === 429) { lastErr = new Error("無料枠の上限に達しました。1分待つか標準モードにしてください。"); continue; }
      if (res.status === 403) throw new Error("APIキーが無効です。設定タブでキーを確認してください。");
      if (res.status === 400) { let detail = ""; try { detail = (await res.json()).error?.message || ""; } catch (e) {} lastErr = new Error("送信できませんでした(" + model + "): " + (detail || "動画が大きすぎる可能性。短く/低画質でお試しを")); continue; }
      if (!res.ok || !res.body) { lastErr = new Error("AI応答エラー (" + res.status + ")"); continue; }
      const reader = res.body.getReader(); const dec = new TextDecoder();
      let buf = "", text = "", finish = "";
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (line.indexOf("data:") !== 0) continue;
          const js = line.slice(5).trim(); if (!js || js === "[DONE]") continue;
          try {
            const j = JSON.parse(js);
            const cand = j.candidates && j.candidates[0];
            const piece = ((cand && cand.content && cand.content.parts) || []).filter(p => !p.thought).map(p => p.text || "").join("");
            if (piece) { text += piece; if (onChunk) onChunk(text, false); }
            if (cand && cand.finishReason) finish = cand.finishReason;
          } catch (e) {}
        }
      }
      if (!text) throw new Error("AIから回答が得られませんでした");
      noteModelGood(model, mode);
      if (onChunk) onChunk(text, true);
      return { text, truncated: finish === "MAX_TOKENS", model };
    } catch (e) {
      if (e && e.message === "__timeout__") { noteModelBad(model); lastErr = new Error("このモデルから返事が来ませんでした。"); continue; }
      if (e && e.name === "AbortError") throw new Error("__cancelled__");
      if (e.message && (e.message.includes("上限") || e.message.includes("キーが無効"))) throw e;
      lastErr = e;
    }
  }
  try { return await geminiAskMedia(prompt, media); } catch (e) { throw lastErr || e; }
}
function buildMediaDiagPrompt() {
  const extra = $("diagText").value.trim();
  const lines = [
    "あなたは日本の自動車整備士を支援するベテラン診断アドバイザーです。",
    "【最重要・3点統合の診断】この診断では次の3種類の情報を必ず全て突き合わせ、1つの故障像として統合すること: (1)整備士のコメント/説明、(2)添付の写真、(3)添付の動画(音声を含む)。どれか1つだけで判断しない。",
    "とりわけ整備士のコメントは、現場で実際に起きている症状・発生条件・作業経緯を伝える最重要の手がかりであり、絶対に無視しないこと。映像から読み取れる事実とコメントの両方を満たす原因を優先する。映像とコメントが食い違う場合は、その食い違い自体を手がかりとして扱い、コメントが示す症状を説明できる原因を重視する。",
    SENSOR_FALSEPOS_GUIDE,
    diagSearchDirective(false)   // 写真・動画の解析に検索は付かない。推測には（要確認）を付けさせる
  ];
  if (extra) {
    lines.push("", "■整備士のコメント/説明（最重要・必ず診断に反映）:", extra, "");
  } else {
    lines.push("", "※整備士のコメントは未入力です。写真・動画のみから判断してください。", "");
  }
  lines.push(
    "添付の写真・動画を観察し、判断できる症状(異音の種類・発生タイミング、煙や排気の色、振動、警告灯、液漏れ、損傷、異常な挙動など)を読み取ってください。動画に音声があれば異音の特徴も考慮すること。映像・音声・コメントから判断できないことは断定せず、推測には「（要確認）」を付けること。",
    "【統合診断】複数のDTCや複数の症状がある場合は、1つずつ別々に原因を挙げず、全ての手がかり(コメント＋写真＋動画)を『1つの故障像』としてまとめ、それらを一括で説明できる根本原因を最優先で特定する。表面的なコード名や1つの症状に引っ張られず、原因(一次)と結果(二次)を見分ける。第1位は、コメントの症状を含めできるだけ多くの手がかりを1つで説明できる、最も可能性が高い根本原因にすること。",
    "【費用対効果も統合】原因候補は『可能性の高い順』を土台に維持する。可能性が近い候補どうしなら、点検・清掃・調整・安価な部品など短時間・低コストで確認/解決できる方をわずかに前に出してよい。各『切り分け:』に手軽さ(点検のみ/清掃・調整/安価な部品/高額な部品交換要 等)を一言含め、『最初の1手』は可能性が高くかつ低コスト・短時間で確認できる処置を優先し、高額な部品交換は点検で確定してからにする。安全に関わる確認(ブレーキ・操舵・燃料・排気・電源)は費用より必ず優先。",
    "【部品交換しても消えない/EBS・ABS等】商用車の電子制御ブレーキ(KNORR-BREMSE/BOSCH/WABCO、いすゞ・日野・ふそう・UD等)は、部品(EPM/リレーバルブ/モジュレータ/センサ等)を交換しても、メーカー固有の『故障からの復帰作業/リセット・初期化手順』(診断機での学習・初期化や、ブレーキペダル操作による復帰手順=ペダル戻し＋スタータースイッチOFF数秒→条件保持でON数秒→フルブレーキ数秒保持 等)を行わないとラッチした故障コード・警告灯が消えないことが多い。『交換したのに消えない』手がかりがある時は、この復帰手順を必ず上位候補・最初の1手に含める(具体手順・秒数は車種で異なるため整備要領書で確認、と添える)。",
    cureLikelihoodGuide(false),   // 写真・動画診断は検索を使わない経路なので一般知識ベースの目安として案内
    "前置き・免責・挨拶は不要。この指示文や出力形式の説明そのものを回答に書き写さない。Markdown記号(**、#、表)は使わず、必ず次の形式で:",
    "■読み取れた症状・状況",
    "・コメントと写真・動画から読み取れた症状/状況を箇条書き(判別できなければ『判別不可』)。整備士コメントの内容も必ず1項目以上反映する。",
    "■原因候補（可能性が高い順）",
    "1. 原因名（一言で）",
    "理由: なぜこの症状・映像・コメントからこの原因を疑うのか、根拠を1文で簡潔に。可能ならコメントのどの記述と整合するかに触れる。",
    "切り分け: 確認方法。使用工具と測定値の目安を含める。1〜2文で簡潔に。",
    "改善の見込み: 上記【改善の見込み】の指示に従って一言。",
    "2.（同様に最大5つまで。各候補に必ず『理由:』『切り分け:』『改善の見込み:』を付ける）",
    "■最初の1手",
    "現場で最初にやるべきことを1〜2文で。",
    ""
  );
  if (current.type || current.vin) {
    const code = current.type && current.type.includes("-") ? current.type.split("-")[1] : current.type;
    const v = code ? findVehicle(code) : null;
    lines.push("■車両: " + (current.type ? "型式 " + current.type : "車台番号 " + current.vin) + (v ? "（" + v.name + "）" : ""));
    if (v && (v.faults || []).length) lines.push("この車種の既知の持病: " + v.faults.join(" / "));
  }
  { const os = officialSpecsText(); if (os) lines.push(os); }
  { const kc = karteContextBlock(); if (kc) lines.push(kc); }   // この車の整備カルテ
  { const kb = knowhowBlock(extra || ""); if (kb) lines.push(kb); }   // この工場の知見
  { const cm = codeMeaningBlock(extra); if (cm) lines.push(cm); }
  try { const cmt = ($("diagText") || {}).value || "";
    if (ebsRecoveryRelevant(cmt)) lines.push("\n" + KNORR_EBS_RECOVERY);
    if (smootherTcmRelevant(cmt)) lines.push("\n" + SMOOTHER_TCM_LEARN);
  } catch (e) {}
  const ld = aiLangDirective(); if (ld) lines.push("\n" + ld);
  return lines.join("\n");
}
/* ===== 診断: 写真・動画の添付(4方式) + 自動圧縮 + メディアAI解析 ===== */
/* 汎用ライブカメラ(外カメラ固定・複数枚撮影)。撮影ごとに onShot(File[jpeg]) を呼ぶ。完了/閉じるで onDone()。
   capture属性(内カメラになる端末あり)を避け、getUserMedia facingMode=environment を使う。非対応は false を返す。 */
let lcStream = null, lcShot = null, lcDone = null, lcCount = 0, lcCamList = [], lcCamIdx = 0;
async function openLiveCamera(onShot, onDone) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
  lcShot = onShot; lcDone = onDone || null; lcCount = 0;
  let ov = document.getElementById("lcOverlay");
  if (!ov) {
    ov = document.createElement("div"); ov.id = "lcOverlay"; ov.className = "kcOverlay";
    ov.innerHTML =
      '<video id="lcVideo" class="kcVideo" playsinline muted></video>' +
      '<button type="button" class="lcLens" id="lcLensBtn" hidden>⟳ レンズ切替</button>' +
      '<div class="kcBar">' +
        '<button type="button" class="kcClose" id="lcClose" aria-label="閉じる">×</button>' +
        '<button type="button" class="kcShot" id="lcShotBtn" aria-label="撮影"></button>' +
        '<button type="button" class="kcDone" id="lcDoneBtn">完了 <span id="lcCount">0</span></button>' +
      '</div>';
    document.body.appendChild(ov);
    document.getElementById("lcClose").onclick = closeLiveCamera;
    document.getElementById("lcShotBtn").onclick = shotLiveCamera;
    document.getElementById("lcDoneBtn").onclick = closeLiveCamera;
    document.getElementById("lcLensBtn").onclick = switchLiveLens;
  }
  document.getElementById("lcCount").textContent = "0";
  ov.style.display = "flex";
  const ok = await startLiveStream(null);
  if (!ok) { closeLiveCamera(); return false; }
  return true;
}
/* スキャンカメラと同じ方式でストリーム開始: 記憶した接写に強いレンズ(ss_camLabel)を優先＋高解像度＋連続AF。
   deviceId 指定時はそのレンズで開く(レンズ切替用)。 */
async function startLiveStream(deviceId) {
  const v = document.getElementById("lcVideo"); if (!v) return false;
  if (lcStream) { try { lcStream.getTracks().forEach(t => t.stop()); } catch (e) {} lcStream = null; }
  // 記憶したレンズ(スキャンで選んだピントの合うレンズ)を最優先(診断/修理でも同じレンズを使う)
  if (!deviceId) {
    try {
      const savedLabel = localStorage.getItem("ss_camLabel");
      if (savedLabel) {
        const devs = await navigator.mediaDevices.enumerateDevices();
        const m = devs.find(d => d.kind === "videoinput" && d.label === savedLabel);
        if (m) deviceId = m.deviceId;
      }
    } catch (e) {}
  }
  const base = deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: "environment" } };
  try {
    lcStream = await navigator.mediaDevices.getUserMedia({ video: { ...base, width: { ideal: 2560 }, height: { ideal: 1440 } }, audio: false });
  } catch (e) {
    try { lcStream = await navigator.mediaDevices.getUserMedia({ video: base, audio: false }); } catch (e2) { return false; }
  }
  v.srcObject = lcStream; try { await v.play(); } catch (e) {}
  const track = lcStream.getVideoTracks()[0];
  const caps = (track && track.getCapabilities) ? track.getCapabilities() : {};
  // 連続AF
  try { if (caps.focusMode && caps.focusMode.includes("continuous")) await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch (e) {}
  // タップで再フォーカス
  v.onclick = async () => {
    try {
      if (caps.focusMode && caps.focusMode.includes("single-shot")) {
        await track.applyConstraints({ advanced: [{ focusMode: "single-shot" }] });
        setTimeout(() => { if (lcStream && caps.focusMode && caps.focusMode.includes("continuous")) track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }).catch(() => {}); }, 1400);
      }
    } catch (e) {}
  };
  // 背面レンズ一覧を用意(初回)。複数あればレンズ切替ボタンを出す(近接で合わない時に別レンズへ)。
  if (!lcCamList.length) {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      const cams = devs.filter(d => d.kind === "videoinput");
      const backs = cams.filter(d => !/front|face|user|内|前面|selfie/i.test(d.label || ""));
      lcCamList = backs.length ? backs : cams;
    } catch (e) {}
  }
  const cur = (track && track.getSettings) ? track.getSettings().deviceId : null;
  const ci = lcCamList.findIndex(d => d.deviceId === cur); if (ci >= 0) lcCamIdx = ci;
  const lensBtn = document.getElementById("lcLensBtn"); if (lensBtn) lensBtn.hidden = !(lcCamList.length > 1);
  return true;
}
/* レンズ切替(近接で合わない時)。選んだレンズはスキャンと共通のss_camLabelに記憶して次回も使う。 */
async function switchLiveLens() {
  if (lcCamList.length < 2) return;
  lcCamIdx = (lcCamIdx + 1) % lcCamList.length;
  const dev = lcCamList[lcCamIdx];
  const ok = await startLiveStream(dev.deviceId);
  if (ok) { try { const lbl = dev.label || (lcStream.getVideoTracks()[0] || {}).label; if (lbl) localStorage.setItem("ss_camLabel", lbl); } catch (e) {} }
}
function shotLiveCamera() {
  const v = document.getElementById("lcVideo"); if (!v || !v.videoWidth) return;
  const maxDim = 1600, scale = Math.min(1, maxDim / Math.max(v.videoWidth, v.videoHeight));
  const w = Math.max(1, Math.round(v.videoWidth * scale)), h = Math.max(1, Math.round(v.videoHeight * scale));
  const cv = document.createElement("canvas"); cv.width = w; cv.height = h;
  cv.getContext("2d").drawImage(v, 0, 0, w, h);
  cv.toBlob(blob => {
    if (!blob) return;
    const file = new File([blob], "photo_" + Date.now() + ".jpg", { type: "image/jpeg" });
    lcCount++; const c = document.getElementById("lcCount"); if (c) c.textContent = lcCount;
    if (lcShot) lcShot(file);
  }, "image/jpeg", 0.72);
  const ov = document.getElementById("lcOverlay"); if (ov) { ov.classList.add("kcFlash"); setTimeout(() => ov.classList.remove("kcFlash"), 130); }
}
function closeLiveCamera() {
  if (lcStream) { try { lcStream.getTracks().forEach(t => t.stop()); } catch (e) {} lcStream = null; }
  const ov = document.getElementById("lcOverlay"); if (ov) ov.style.display = "none";
  const done = lcDone; lcShot = null; lcDone = null; if (done) done();
}

const diagAttachments = [];          // {file, kind:'image'|'video', url}
const ATTACH_MAX = 12 * 1024 * 1024;   // インライン送信の安全上限(base64で約1.37倍に膨らむため raw 12MB ≒ 16.5MB)
const VIDEO_TARGET = 9 * 1024 * 1024;  // 圧縮の目標サイズ(余裕を持って)

const attachMap = [
  ["btnAttachPhoto", "inAttachPhoto"],
  ["btnAttachPhotoCam", "inAttachPhotoCam"],
  ["btnAttachVideo", "inAttachVideo"],
  ["btnAttachVideoCam", "inAttachVideoCam"],
];
attachMap.forEach(([btn, input]) => {
  $(btn).addEventListener("click", async () => {
    if (typeof closeVoiceChat === "function") closeVoiceChat();   // 添付選択で会話モードを閉じる
    document.querySelectorAll(".diagIco").forEach(b => b.classList.remove("sel"));
    $(btn).classList.add("sel");
    // 写真カメラ=アプリ内ライブカメラ(連写OK・スキャンと同じレンズ/AF)。非対応時のみ純正カメラへ。
    if (input === "inAttachPhotoCam") {
      const ok = await openLiveCamera(async f => { await addDiagAttachment(f); }, null);
      if (!ok) $(input).click();
      return;
    }
    $(input).click();
  });
  $(input).addEventListener("change", async e => {
    const files = [...e.target.files]; e.target.value = "";
    for (const f of files) await addDiagAttachment(f);
  });
});

async function addDiagAttachment(file) {
  const isVideo = (file.type || "").startsWith("video");
  const st = $("diagVideoStatus");
  let f = file;
  if (isVideo && file.size > ATTACH_MAX) {
    toggle("diagVideoStatus", true);
    st.textContent = "動画が大きい(" + Math.round(file.size / 1048576) + "MB)ので自動圧縮しています…";
    try {
      f = await compressVideo(file, VIDEO_TARGET);
      st.textContent = "✓ 圧縮しました(" + Math.round(f.size / 1048576) + "MB)。";
    } catch (e) {
      f = file;
      st.textContent = "⚠ 自動圧縮できませんでした。短い動画で撮り直すか、低画質で撮影してください。";
    }
    if (f.size > ATTACH_MAX) {
      st.textContent = "⚠ 圧縮しても大きすぎます(" + Math.round(f.size / 1048576) + "MB)。30秒程度に短く撮り直してください。";
      return;
    }
  }
  diagAttachments.push({ file: f, kind: isVideo ? "video" : "image", url: URL.createObjectURL(f) });
  renderDiagAttachList();
}
function renderDiagAttachList() {
  const box = $("diagAttachList");
  box.innerHTML = "";
  diagAttachments.forEach((a, i) => {
    const d = document.createElement("div"); d.className = "attachThumb";
    const media = document.createElement(a.kind === "video" ? "video" : "img");
    media.src = a.url; if (a.kind === "video") { media.muted = true; media.playsInline = true; }
    const kind = document.createElement("span"); kind.className = "axKind"; kind.textContent = a.kind === "video" ? "動画" : "写真";
    const del = document.createElement("button"); del.className = "axDel"; del.textContent = "×";
    del.addEventListener("click", () => { URL.revokeObjectURL(a.url); diagAttachments.splice(i, 1); renderDiagAttachList(); });
    d.append(media, kind, del); box.appendChild(d);
  });
  toggle("diagAttachList", diagAttachments.length > 0);
}
function clearDiagAttachments() {
  diagAttachments.forEach(a => URL.revokeObjectURL(a.url));
  diagAttachments.length = 0; renderDiagAttachList();
  document.querySelectorAll(".diagIco").forEach(b => b.classList.remove("sel"));
}

/* ===== 修理タブ「修理について質問」の写真・動画添付(診断と同じ自動圧縮) ===== */
const vehAttachments = [];   // {file, url, kind}
[["btnVehPhoto", "inVehPhoto"], ["btnVehPhotoCam", "inVehPhotoCam"], ["btnVehVideo", "inVehVideo"], ["btnVehVideoCam", "inVehVideoCam"]].forEach(([btn, input]) => {
  const b = $(btn), inp = $(input); if (!b || !inp) return;
  b.addEventListener("click", async () => {
    // 写真カメラ=アプリ内ライブカメラ(連写OK・スキャンと同じレンズ/AF)。非対応時のみ純正カメラへ。
    if (input === "inVehPhotoCam") {
      const ok = await openLiveCamera(async f => { await addVehAttachment(f); renderVehAttachList(); }, null);
      if (!ok) inp.click();
      return;
    }
    inp.click();
  });
  inp.addEventListener("change", async e => {
    const files = [...e.target.files]; e.target.value = "";
    for (const f of files) await addVehAttachment(f);
    renderVehAttachList();
  });
});
async function addVehAttachment(file) {
  const isVideo = (file.type || "").startsWith("video");
  const st = $("vehVideoStatus");
  let f = file;
  if (isVideo && file.size > ATTACH_MAX) {
    if (st) { toggle("vehVideoStatus", true); st.textContent = "動画が大きい(" + Math.round(file.size / 1048576) + "MB)ので自動圧縮しています…"; }
    try {
      f = await compressVideo(file, VIDEO_TARGET);
      if (st) st.textContent = "✓ 圧縮しました(" + Math.round(f.size / 1048576) + "MB)。";
    } catch (e) {
      f = file;
      if (st) st.textContent = "⚠ 自動圧縮できませんでした。短い動画で撮り直すか、低画質で撮影してください。";
    }
    if (f.size > ATTACH_MAX) {
      if (st) st.textContent = "⚠ 圧縮しても大きすぎます(" + Math.round(f.size / 1048576) + "MB)。30秒程度に短く撮り直してください。";
      return;
    }
  } else if (st) { toggle("vehVideoStatus", false); }
  vehAttachments.push({ file: f, kind: isVideo ? "video" : "image", url: URL.createObjectURL(f) });
}
function renderVehAttachList() {
  const box = $("vehAttachList"); if (!box) return;
  box.innerHTML = "";
  vehAttachments.forEach((a, i) => {
    const d = document.createElement("div"); d.className = "attachThumb";
    const media = document.createElement(a.kind === "video" ? "video" : "img");
    media.src = a.url; if (a.kind === "video") { media.muted = true; media.playsInline = true; }
    const kind = document.createElement("span"); kind.className = "axKind"; kind.textContent = a.kind === "video" ? "動画" : "写真";
    const del = document.createElement("button"); del.className = "axDel"; del.textContent = "×";
    del.addEventListener("click", () => { URL.revokeObjectURL(a.url); vehAttachments.splice(i, 1); renderVehAttachList(); });
    d.append(media, kind, del); box.appendChild(d);
  });
  toggle("vehAttachList", vehAttachments.length > 0);
}
function clearVehAttachments() {
  vehAttachments.forEach(a => URL.revokeObjectURL(a.url));
  vehAttachments.length = 0; renderVehAttachList();
}

/* 大きい動画をcanvas+MediaRecorderで縮小再エンコード(音声も維持。短時間クリップ向け) */
function compressVideo(file, targetBytes) {
  return new Promise((resolve, reject) => {
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) { reject(new Error("非対応")); return; }
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.muted = true; v.playsInline = true; v.src = url;
    v.onloadedmetadata = () => {
      const maxDim = 540;                       // 長辺540pxへ縮小(送信サイズ優先)
      const scale = Math.min(1, maxDim / Math.max(v.videoWidth, v.videoHeight));
      const w = Math.max(2, Math.round(v.videoWidth * scale) & ~1);
      const h = Math.max(2, Math.round(v.videoHeight * scale) & ~1);
      const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h;
      const cx = canvas.getContext("2d");
      const cstream = canvas.captureStream(24);
      // 元動画の音声トラックを合成(取得できる端末のみ)
      try {
        const vs = v.captureStream ? v.captureStream() : null;
        const at = vs && vs.getAudioTracks ? vs.getAudioTracks()[0] : null;
        if (at) cstream.addTrack(at);
      } catch (e) {}
      const dur = v.duration && isFinite(v.duration) ? v.duration : 12;
      const bitrate = Math.max(250000, Math.min(1800000, Math.floor(targetBytes * 8 / Math.max(1, dur) * 0.8)));
      let mime = "video/webm;codecs=vp8,opus";
      if (!MediaRecorder.isTypeSupported(mime)) mime = MediaRecorder.isTypeSupported("video/webm") ? "video/webm" : "";
      let rec;
      try { rec = new MediaRecorder(cstream, mime ? { mimeType: mime, videoBitsPerSecond: bitrate } : { videoBitsPerSecond: bitrate }); }
      catch (e) { URL.revokeObjectURL(url); reject(e); return; }
      const chunks = [];
      rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        URL.revokeObjectURL(url);
        const blob = new Blob(chunks, { type: mime || "video/webm" });
        resolve(new File([blob], "compressed.webm", { type: cleanMime(blob.type, "video/webm") }));
      };
      const st0 = $("diagVideoStatus");
      const draw = () => {
        if (v.ended || v.paused) return;
        cx.drawImage(v, 0, 0, w, h);
        if (st0 && dur) st0.textContent = "動画を圧縮中… " + Math.min(99, Math.round(v.currentTime / dur * 100)) + "%（動画の長さ分かかります）";
        requestAnimationFrame(draw);
      };
      v.onplay = () => draw();
      v.onended = () => { try { rec.stop(); } catch (e) {} };
      rec.start();
      v.play().catch(err => { URL.revokeObjectURL(url); reject(err); });
      // 保険: 想定尺+3秒で強制停止
      setTimeout(() => { if (rec.state !== "inactive") { try { v.pause(); rec.stop(); } catch (e) {} } }, (dur + 3) * 1000);
    };
    v.onerror = () => { URL.revokeObjectURL(url); reject(new Error("動画を読み込めませんでした")); };
  });
}

let diagMediaBusy = false;
async function diagMediaAnalyze() {
  if (!aiOK()) {
    uiAlert("写真・動画のAI解析には無料のGemini APIキーの設定が必要です（設定タブ）。");
    switchView("settings"); return;
  }
  if (diagMediaBusy) return;
  diagMediaBusy = true;
  diagGuideCache = {}; inspectPaneReg = []; currentDiagRec = null;   // 新しい診断: 事前生成キャッシュをリセット
  const runBtn = $("btnDiagRun"); setBtnLoading(runBtn, true, "メカ君が解析中…");
  const st = $("diagVideoStatus"); toggle("diagVideoStatus", true);
  st.textContent = "写真を最適化しています…";
  // テキストにコード/症状があれば内蔵DB照合も表示
  const text = $("diagText").value.trim();
  if (text) { const dtcs = extractDTCs(text); renderDiagResults(dtcs, matchSymptoms(text), matchVehicleFaults(text, dtcs), text); }
  let stopTimer = null;
  try {
    // 写真は自動圧縮してから送信(枚数が多くても収まる)。複数枚は並列圧縮で最適化を高速化。
    const media = await Promise.all(diagAttachments.map(a => attachToMedia(a)));
    const totalB64 = media.reduce((s, m) => s + ((m.data && m.data.length) || 0), 0);
    if (totalB64 * 0.75 > ATTACH_MAX) {
      st.textContent = "⚠ 添付の合計サイズが大きすぎます(" + Math.round(totalB64 * 0.75 / 1048576) + "MB)。動画は1本・30秒程度に、写真は枚数を減らしてください。";
      diagMediaBusy = false; setBtnLoading(runBtn, false); return;
    }
    st.textContent = "メカ君が写真・動画を解析しています…";
    const box = $("diagResults");
    const { sec, body } = diagSection("", "メカ君", "写真・動画からのメカ君診断");
    const p = document.createElement("div"); p.className = "ai-answer";
    body.appendChild(p); box.prepend(sec); sec.scrollIntoView({ behavior: "smooth" });
    lastDiagInput = (text || "") || "写真・動画による診断";   // 手引書生成に文脈を反映
    stopTimer = startThinkingTimer(p, "🔧 メカ君が写真・動画を解析中");
    let streamed = false;
    const mdp = buildMediaDiagPrompt();
    // 故障診断は精度優先。写真・動画・コメントの統合をしっかり推論させるため思考量を引き上げる
    // (NA=Flashでも256→2048、有料=Proは4096)。会話等の軽用途とは別枠で確保。
    // 実測: 写真は思考を上げても読み取り精度も中身も良くならない(512で十分)。
    //       動画は思考を上げても所要時間がほぼ変わらない(動画の処理時間が支配的)ので多めに取る。
    const hasVideo = media.some(m => /video/.test(m.mimeType || ""));
    const diagBudget = hasVideo ? 2048 : ((mediaModeByPlan() === "pro") ? 2048 : 512);
    let r = await withAiRetry(
      () => geminiAskMediaStream(mdp, media, { thinkingBudget: diagBudget }, (acc, done) => {
        if (done) return;
        if (!streamed) { streamed = true; stopTimer(); p.classList.add("streaming"); }
        p.textContent = acc;
      }),
      () => { st.textContent = "混み合っていたので、もう一度解析しています…"; });
    if (r && r.truncated) { p.textContent = (r.text || "") + "\n…続きを取得中…"; r = await continueIfTruncated(mdp, r, { mode: "flash" }, (acc) => { p.textContent = acc; }); }
    stopTimer(); p.classList.remove("streaming");
    renderAiAnswer(p, r.text, { linkCauses: true });
    const eb = engineBadge(r.model); if (eb) { const h2 = sec.querySelector("h2"); if (h2) h2.appendChild(eb); }
    const note = document.createElement("div"); note.className = "hint"; note.style.marginTop = "10px";
    note.textContent = (r.truncated ? "⚠ 回答が長いため一部省略された可能性があります。 " : "") + "※ 映像・音声からの推定です。必ず実測・実点検で裏取りしてください。";
    body.appendChild(note);
    const rec = saveDiagRecord(text || "写真・動画による診断", r.text, getAiMode());   // 結果を履歴に保存
    addDiagHeadShare(sec, rec);   // 見出し右端に共有(バッジは左寄せ)
    const guideNote = document.createElement("div"); guideNote.className = "hint guidePrep"; body.appendChild(guideNote);
    const causes = [...p.querySelectorAll(".ai-cause")].map(e => e.textContent.trim()).filter(Boolean);
    autoGenGuides(causes, rec, guideNote);   // 上位候補の点検手引書を先に用意(時短)
    appendAiFollowup(body, text || "(添付の写真・動画による相談)", r.text);  // この診断にも追加相談欄
    st.textContent = "✓ 解析が完了しました。下に結果を表示しています。";
  } catch (err) {
    if (stopTimer) stopTimer();
    if (err.message !== "__cancelled__") {
      const msg = isTransientAiError(err) ? "いま混み合っていて解析できませんでした。" : (err.message || "解析に失敗しました");
      st.innerHTML = "⚠ " + esc(msg) +
        '<div class="hint" style="margin-top:4px">写真・動画はそのまま残しています。下のボタンでやり直せます。</div>';
      const again = document.createElement("button");
      again.type = "button"; again.className = "btn btn-ghost btn-sm"; again.style.marginTop = "8px";
      again.textContent = "🔄 もう一度解析する";
      again.addEventListener("click", () => { diagMediaAnalyze(); });
      st.appendChild(again);
    }
  } finally {
    diagMediaBusy = false; setBtnLoading(runBtn, false);
  }
}

/* ===== 音声入力(Web Speech API) ===== */
function getSpeechRecognition() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  const r = new SR(); r.lang = "ja-JP"; r.interimResults = true; r.continuous = false;
  return r;
}
let micRec = null, micListening = false, micBtnCur = null, micIdleLabel = "🎤";
/* 音声入力を確実に終了(クリア/タブ切替/検索実行/画面非表示時に呼ぶ)。
   abort()で即停止＋onendを無効化して自動再開させない＋ボタン表示も元に戻す。 */
function stopFieldMic() {
  micListening = false;
  if (micRec) {
    try { micRec.onresult = null; micRec.onend = null; micRec.onerror = null; } catch (e) {}
    try { if (micRec.abort) micRec.abort(); else micRec.stop(); } catch (e) {}
    micRec = null;
  }
  if (micBtnCur) { try { micBtnCur.textContent = micIdleLabel; micBtnCur.classList.remove("sel"); } catch (e) {} micBtnCur = null; }
}
/* 音声で文字入力: 押すと認識開始、もう一度押すと停止。無音が続けば自動で終了(自動再開はしない=ピコピコ音・重複入力を防止)。 */
function wireFieldMic(btnId, fieldId, idleLabel) {
  const btn = $(btnId); if (!btn) return;
  btn.addEventListener("click", () => {
    if (typeof closeVoiceChat === "function") closeVoiceChat();
    if (micListening && micBtnCur === btn) { stopFieldMic(); return; }   // 停止(トグル)
    stopFieldMic();   // 別欄で録音中なら先に確実に止める
    const rec = getSpeechRecognition();
    if (!rec) { uiAlert("この端末/ブラウザは音声入力に対応していません(Chrome等をお試しください)。"); return; }
    const fld = $(fieldId);
    const base = fld.value ? fld.value + " " : "";
    micListening = true; micBtnCur = btn; micIdleLabel = idleLabel;
    btn.textContent = "●"; btn.classList.add("sel");
    rec.continuous = true; rec.interimResults = true; micRec = rec;
    // 1セッション内で e.results は累積するので、毎回「確定+暫定」を丸ごと反映すれば重複しない。
    rec.onresult = e => {
      let f = "", interim = "";
      for (let i = 0; i < e.results.length; i++) { if (e.results[i].isFinal) f += e.results[i][0].transcript; else interim += e.results[i][0].transcript; }
      fld.value = base + dedupRepeats(f + interim);
      if (typeof autoGrow === "function") autoGrow(fld);
    };
    rec.onerror = () => {};
    rec.onend = () => {   // 無音や停止で終了 → 自動再開はしない。ボタンを元に戻す。
      micRec = null;
      if (micBtnCur === btn) { micListening = false; btn.textContent = idleLabel; btn.classList.remove("sel"); micBtnCur = null; }
    };
    try { rec.start(); } catch (e) { stopFieldMic(); }
  });
}
wireFieldMic("btnDiagMic", "diagText", "🎤");
wireFieldMic("btnPartsMic", "partName", "🎤");
wireFieldMic("btnVehMic", "qVehText", "🎤");
wireFieldMic("btnKarteMic", "kWork", "🎤");
// 画面が隠れた(タブ切替・アプリを閉じる・ロック)ら音声入力を確実に終了(鳴りっぱなし防止)
document.addEventListener("visibilitychange", () => { if (document.hidden) { try { stopFieldMic(); } catch (e) {} } });

/* ===== メカ君と音声会話(STT → Gemini → TTS) ===== */
let voiceRec = null, voiceHistory = [], voiceActive = false;
/* 音声会話セクションを開く。呼び出し元(診断/質問)の直下へ移動して表示 */
function openVoiceChat(afterEl) {
  if (!aiOK()) {
    uiAlert("音声会話には無料のGemini APIキーの設定が必要です（設定タブ）。");
    switchView("settings"); return;
  }
  if (!getSpeechRecognition()) { uiAlert("この端末/ブラウザは音声認識に対応していません(Chrome等をお試しください)。"); return; }
  const sec = $("voiceChatSec");
  if (afterEl && afterEl.parentNode) afterEl.parentNode.insertBefore(sec, afterEl.nextSibling);
  toggle("voiceChatSec", true);
  sec.scrollIntoView({ behavior: "smooth" });
}
$("btnDiagVoiceChat") && $("btnDiagVoiceChat").addEventListener("click", e => openVoiceChat(e.currentTarget.closest("section")));
$("btnVehVoiceChat") && $("btnVehVoiceChat").addEventListener("click", e => openVoiceChat(e.currentTarget.closest("section")));
/* 会話モードを閉じる(履歴・ログは保持し、再開で続きから) */
function closeVoiceChat() {
  voiceActive = false; voiceListening = false;
  if (voiceRec) { try { voiceRec.stop(); } catch (e) {} voiceRec = null; }
  try { window.speechSynthesis.cancel(); } catch (e) {}
  toggle("voiceChatSec", false);
}
$("btnVoiceStop").addEventListener("click", closeVoiceChat);
function vcAppend(role, text) {
  const d = document.createElement("div"); d.className = "vcMsg " + (role === "user" ? "user" : "mecha");
  if (role === "user") {
    d.textContent = "あなた: " + text;
  } else {
    const ic = document.createElement("img"); ic.className = "vcIco"; ic.src = "img/speak.png"; ic.alt = "メカ君";
    d.append(ic, document.createTextNode(text));
  }
  $("voiceLog").appendChild(d); $("voiceLog").scrollTop = $("voiceLog").scrollHeight;
}
function speak(text) {
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/[■#*]/g, "")); u.lang = "ja-JP"; u.rate = 1.5;
    window.speechSynthesis.speak(u);
  } catch (e) {}
}
/* 連続する同一フレーズの重複を1回に圧縮(音声認識の重複バグ対策)。
   「現在現在現在」のような2文字反復、「現在 現在」のようなトークン反復も圧縮する。 */
function dedupRepeats(s) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  if (!s) return s;
  // 破滅的バックトラック回避のため長文には適用せず、反復回数にも上限を設ける。
  if (s.length > 2000) return s;
  let prev, guard = 0;
  // 直接連続する2文字以上の反復(現在現在現在→現在 等)を圧縮
  do { prev = s; s = s.replace(/(.{2,}?)\1+/g, "$1"); } while (s !== prev && ++guard < 30);
  // 空白区切りで連続する同一トークン(現在 現在 現在→現在)を圧縮
  guard = 0;
  do { prev = s; s = s.replace(/(\S+)(?:\s+\1)+/g, "$1"); } while (s !== prev && ++guard < 10);
  return s;
}
let voiceListening = false, voiceAccum = "", voiceSessionFinal = "";
/* メカ君の読み上げだけ止める */
$("btnVoiceMute").addEventListener("click", () => {
  try { window.speechSynthesis.cancel(); } catch (e) {}
  $("voiceStatus").textContent = "読み上げを止めました。「押して話す」で続けられます。";
});
/* 1セッションの音声認識(無音で切れても voiceListening 中は自動再開して待ち続ける) */
function startVoiceSession() {
  const rec = getSpeechRecognition(); if (!rec) { voiceListening = false; return; }
  rec.continuous = true; rec.interimResults = true;
  voiceRec = rec; voiceSessionFinal = "";
  rec.onresult = e => {
    // 毎回 全結果から作り直す(重複・連結バグ防止)
    let f = "", interim = "";
    for (let i = 0; i < e.results.length; i++) {
      if (e.results[i].isFinal) f += e.results[i][0].transcript; else interim += e.results[i][0].transcript;
    }
    voiceSessionFinal = f;
    $("voiceStatus").textContent = "🎤 " + dedupRepeats(voiceAccum + f + interim);
  };
  rec.onerror = () => {};
  rec.onend = () => {
    // 自動再開しない(ピコ音の連発防止)。話し終わり(無音)または再押下で1回分を送信
    voiceAccum += voiceSessionFinal; voiceSessionFinal = ""; voiceRec = null; voiceListening = false;
    $("btnVoiceTalk").textContent = "🎤 押して話す";
    finishVoiceTurn();
  };
  try { rec.start(); } catch (e) { voiceRec = null; }
}
async function finishVoiceTurn() {
  $("btnVoiceTalk").textContent = "🎤 押して話す";
  const said = dedupRepeats(voiceAccum); voiceAccum = "";
  if (!said) { $("voiceStatus").textContent = "聞き取れませんでした。もう一度「押して話す」を。"; return; }
  vcAppend("user", said); voiceHistory.push({ role: "user", text: said });
  $("voiceStatus").textContent = "🔧 メカ君が考えています…";
  try {
    const r = await geminiAsk(buildVoiceChatPrompt(), { mode: "flash" });  // 会話は標準モードで無料枠を節約
    voiceHistory.push({ role: "mecha", text: r.text });
    vcAppend("mecha", r.text); speak(r.text);
    $("voiceStatus").textContent = "「押して話す」でさらに質問できます。読み上げ中は🔇停止や「押して話す」で止められます。";
  } catch (err) {
    $("voiceStatus").textContent = "⚠ " + (err.message || "メカ君に接続できませんでした");
  }
}
$("btnVoiceTalk").addEventListener("click", () => {
  try { window.speechSynthesis.cancel(); } catch (e) {}   // 読み上げ中なら止めて聞き取りへ
  if (voiceListening) {            // 2回目の押下=話し終わり → 停止して送信
    voiceListening = false;
    if (voiceRec) { try { voiceRec.stop(); } catch (e) {} } else { finishVoiceTurn(); }
    $("btnVoiceTalk").textContent = "🎤 押して話す";
    return;
  }
  voiceActive = true; voiceListening = true; voiceAccum = ""; voiceSessionFinal = "";
  $("voiceStatus").textContent = "🎤 聞いています…話し終わったら、もう一度ボタンを押してください。";
  $("btnVoiceTalk").textContent = "■ 話し終えたらタップ";
  startVoiceSession();
});
function buildVoiceChatPrompt() {
  const lines = [
    "あなたは『メカ君』。基本はまじめで頼れるロボット整備士だが、どこかおちゃめで愛嬌がある。一人称は『ボク』。",
    "丁寧で分かりやすい口調(です・ます調)で噛み砕いて話し、時々ちょっとした軽口やユーモアを一言だけ添える(やりすぎない・本題を邪魔しない)。安全と正確さは最優先で、確信が持てない点は正直に『要確認』と伝える。",
    "音声で読み上げるので、簡潔に話し言葉で。箇条書き記号やMarkdown記号は使わず、2〜4文程度で要点を。",
  ];
  const f = currentVehicleFacts();
  if (f.d && (f.d.type || f.d.vin || f.model)) {
    lines.push("");
    lines.push("【この相談は下記の特定車両についてです。一般論ではなく、必ずこの車両を前提に具体的に答えること。車種・型式が分かっているのに『車種が分かりません』『一般的には』と逃げない】");
    lines.push("対象車両: " + vehicleDesc());
    if (f.faults && f.faults.length) lines.push("この車種の既知の持病・定番故障: " + f.faults.slice(0, 8).join(" / "));
    if (f.specs && f.specs.length) lines.push("把握済みの整備諸元: " + f.specs.slice(0, 12).map(s => s.k + "=" + s.v).join(" / "));
  } else {
    lines.push("(まだ車両が読み取られていません。車両が必要な質問なら、車検証スキャンを促してください。)");
  }
  lines.push("");
  lines.push("これまでの会話:");
  voiceHistory.slice(-8).forEach(m => lines.push((m.role === "user" ? "整備士" : "メカ君") + ": " + m.text));
  lines.push("メカ君として次の返答を述べてください。");
  if (window.APP_LANG === "en") lines.push("Reply in natural spoken English (2-4 short sentences, no markdown).");
  return lines.join("\n");
}

/* =========================================================
   タブ切替・初期化
   ========================================================= */
let curView = "scan";        // 現在の主要ビュー
/* 下部タブのハイライト。車両を表示している間(メンテ/診断/修理/カルテ含む)は「車両」を選択状態にする */
function setPageTitles() {
  const t = current ? (han(current.plate) || dispText(current.type) || "車両") : "車両";
  document.querySelectorAll(".pnTtl:not(.pnTtlFixed)").forEach(e => { e.textContent = t; });
}
/* ===== 設定「表示」「作業」 ===== */
/* 文字の大きさ(標準/大/特大)。本文の表示領域だけを拡大し、下タブや固定の画面は等倍のままにする。 */
const FONT_STEPS = [["std", "標準"], ["large", "大"], ["xl", "特大"]];
function fontScale() { try { return localStorage.getItem("ss_fontScale") || "std"; } catch (e) { return "std"; } }
function applyFontScale() {
  const v = fontScale();
  document.body.classList.toggle("fsL", v === "large");
  document.body.classList.toggle("fsXL", v === "xl");
  const lbl = (FONT_STEPS.find(x => x[0] === v) || FONT_STEPS[0])[1];
  setText("valFont", lbl);
}
function cycleFontScale() {
  const i = FONT_STEPS.findIndex(x => x[0] === fontScale());
  const next = FONT_STEPS[(i + 1 + FONT_STEPS.length) % FONT_STEPS.length][0];
  try { localStorage.setItem("ss_fontScale", next); } catch (e) {}
  applyFontScale();
}
/* 通知音・新規入庫の通知(どちらも既定ON。この端末のみ) */
function soundOn() { try { return localStorage.getItem("ss_sound") !== "0"; } catch (e) { return true; } }
function intakeNotifyOn() { try { return localStorage.getItem("ss_notifyIntake") !== "0"; } catch (e) { return true; } }
function syncSettingSwitches() {
  const a = $("swIntake"); if (a) { a.classList.toggle("on", intakeNotifyOn()); a.setAttribute("aria-checked", intakeNotifyOn() ? "true" : "false"); }
  const b = $("swSound"); if (b) { b.classList.toggle("on", soundOn()); b.setAttribute("aria-checked", soundOn() ? "true" : "false"); }
  const c = $("swNoCert"); if (c) { const v = typeof noCert === "function" && noCert(); c.classList.toggle("on", v); c.setAttribute("aria-checked", v ? "true" : "false"); }
  setText("valLang", (localStorage.getItem("ss_lang") === "en") ? "English" : "日本語");
}
/* 設定の先頭: アカウント(名前・店舗・役割・プラン・端末・人数)とプッシュ通知の案内 */
function renderSetAccount() {
  const box = $("setAccount"); if (!box) return;
  const C = window.Cloud;
  const inWorks = !!(C && typeof C.isLoggedIn === "function" && C.isLoggedIn() && getAppMode() !== "personal");
  if (!inWorks) { box.innerHTML = ""; toggle("setAccount", false); toggle("setPushCard", false); return; }
  const name = (typeof C.myName === "function" && C.myName()) || "";
  const shop = (typeof C.tenantName === "function" && C.tenantName()) || "";
  const role = (typeof C.myRole === "function" && C.myRole()) || "";
  const roleJa = role === "admin" ? "管理者" : role === "super" ? "運営" : "メンバー";
  const tier = (typeof C.planTierName === "function" && C.planTierName()) || "";
  const dev = (typeof C.deviceInfo === "function" && C.deviceInfo()) || null;
  const mem = (typeof C.memberCount === "function" && C.memberCount()) || 0;
  const chips = [tier ? tier + " プラン" : "", dev ? "端末 " + dev.used + " / " + dev.limit : "", mem ? "メンバー " + mem + "名" : ""].filter(Boolean);
  box.innerHTML =
    '<div class="saTop"><span class="saAv">' + esc(String(name || "？").slice(0, 1)) + '</span>' +
      '<span class="saTx"><b>' + esc(name || "—") + '</b><span>' + esc([shop, roleJa].filter(Boolean).join(" ・ ")) + '</span></span></div>' +
    (chips.length ? '<div class="saChips">' + chips.map(c => '<span>' + esc(c) + '</span>').join("") + '</div>' : "");
  toggle("setAccount", true);
  // プッシュ通知の案内は「まだ許可していない時」だけ出す
  const on = !!(C && typeof C.pushEnabled === "function" && C.pushEnabled());
  toggle("setPushCard", !on && typeof C.enablePush === "function");
}
(() => {
  const lang = $("rowLang");
  if (lang) lang.addEventListener("click", () => { const b = $("langToggle"); if (b) b.click(); setTimeout(syncSettingSwitches, 60); });
  const font = $("rowFont"); if (font) font.addEventListener("click", cycleFontScale);
  const off = $("rowOffice");
  if (off) off.addEventListener("click", () => {
    const chk = document.getElementById("officeModeChk");
    if (chk) { chk.checked = !chk.checked; chk.dispatchEvent(new Event("change")); return; }
    if (!confirm("この端末を入庫管理画面にします。スキャンやAIなどは表示されなくなります。よろしいですか？")) return;
    try { localStorage.setItem("ss_office", "1"); } catch (e) {}
    try { applyOfficeMode(); } catch (e) {}
  });
  const si = $("swIntake");
  if (si) si.addEventListener("click", () => { try { localStorage.setItem("ss_notifyIntake", intakeNotifyOn() ? "0" : "1"); } catch (e) {} syncSettingSwitches(); });
  const ss = $("swSound");
  if (ss) ss.addEventListener("click", () => { try { localStorage.setItem("ss_sound", soundOn() ? "0" : "1"); } catch (e) {} syncSettingSwitches(); });
  const bp = $("btnSetPush");
  if (bp) bp.addEventListener("click", async () => {
    if (!(window.Cloud && typeof window.Cloud.enablePush === "function")) { uiAlert("通知はこの環境では使えません。"); return; }
    bp.disabled = true; bp.textContent = "設定中…";
    try { const r = await window.Cloud.enablePush(); uiAlert(r && r.msg); } catch (e) {}
    finally { bp.disabled = false; bp.textContent = "許可する（1回だけ）"; renderSetAccount(); try { window.syncPushBtn && window.syncPushBtn(); } catch (e) {} }
  });
  try { applyFontScale(); syncSettingSwitches(); } catch (e) {}
})();
/* 設定の各項目を「アイコン＋名前＋説明」の行にする(案C)。中の操作は変えない。 */
const SET_ROWS = {
  secVehDb:     { ico: "🔧", tint: "grey",   desc: "諸元・持病・トルク値の追記／写真から読み取り",
                  val: () => (BUILTIN_DB.length + CUSTOM_DB.length) + "車種", go: "db" },
  secCloudSync: { ico: "☁",  tint: "blue",   desc: "会社の共有・メンバー管理・契約・この端末の登録" },
  secAiKey:     { ico: "🤖", tint: "blue",   desc: (typeof getAppMode === "function" && getAppMode() === "personal") ? "Geminiの無料キーを登録（カード不要）" : "契約店舗は登録不要。個人はGeminiの無料キーを登録" },
  secVisionKey: { ico: "🔍", tint: "amber",  desc: "車検証の写真読み取りを高精度にする(月1,000枚まで無料)" },
  secCse:       { ico: "🖼", tint: "purple", desc: "部品の実物画像を表示するのに使います" },
  secKnowAdmin: { ico: "🧠", tint: "blue",   desc: "気づき・経験として覚えさせた内容の確認・修正",
                  val: () => { try { const n = getKnowAll().filter(k => k && !k.deleted).length; return n ? n + "件" : "未登録"; } catch (e) { return ""; } }, go: "know" },
  secFaines:    { ico: "📘", tint: "purple", desc: "配線図・整備要領書・トルクをFAINESで調べる",
                  val: () => (fainesSt && fainesSt.registered) ? "登録済み" : "" },
  secDataMgmt:  { ico: "💾", tint: "green",  desc: "履歴・カスタム車種の書き出し／削除" },
  secAccExport: { ico: "📊", tint: "amber",  desc: "AIの原因候補と実際の作業を突き合わせる記録を書き出す" },
  secContact:   { ico: "💬", tint: "grey",   desc: "使い方の質問・不具合の報告・フィードバック" },
};
function decorateSettingRows() {
  Object.keys(SET_ROWS).forEach(id => {
    const sec = document.getElementById(id); if (!sec) return;
    const head = sec.querySelector(":scope > details > summary") || sec.querySelector(":scope > h2");
    if (!head || head.dataset.setRow) return;
    const info = SET_ROWS[id];
    // 見出しの英字タグ(非表示)は名前に含めない
    const cl = head.cloneNode(true);
    cl.querySelectorAll(".tag").forEach(x => x.remove());
    const title = (cl.textContent || "").trim();
    head.dataset.setRow = "1";
    head.classList.add("setRow");
    let valHtml = "";
    try { if (info.val) valHtml = '<span class="setVal">' + esc(info.val()) + '</span>'; } catch (e) {}
    head.innerHTML = '<span class="setIco ' + info.tint + '" aria-hidden="true">' + info.ico + '</span>' +
      '<span class="setTx"><b>' + esc(title) + '</b><span>' + esc(info.desc) + '</span></span>' + valHtml;
    // 行そのものをタップで別画面へ(折り畳みではない項目)
    if (info.go) head.addEventListener("click", e => { e.preventDefault(); switchView(info.go); });
  });
}
/* 設定のグループ見出し: 中身が全部隠れているグループは見出しも出さない */
/* 権限・版で見せない設定セクションを出し分ける。
   ・secVehDb(車種データの編集): 会社で使っている時は管理者だけ。従業員が触ると全員の車種判定が変わるため。
   ・secAiKey(AIキーの登録): 契約店舗はサーバーのキーで動くので登録不要。出すと迷うだけなので隠す。
   個人版(Pocket)・未ログインの個人利用では、どちらも本人のものなので従来どおり出す。 */
function syncSettingAccess() {
  const c = window.Cloud || {};
  const loggedIn = !!(c.isLoggedIn && c.isLoggedIn());
  const personal = (typeof getAppMode === "function") && getAppMode() === "personal";
  const manager = !!((c.isManager && c.isManager()) || (c.isSuper && c.isSuper()));
  const corpUser = loggedIn && !personal;   // 会社に参加していて法人版で使っている
  toggle("secVehDb", !corpUser || manager);
  toggle("secAiKey", !corpUser);
  // FAINES連携: パスワードを預かるので、会社で使っている代表管理者にだけ見せる
  toggle("secFaines", corpUser && manager);
}
function syncSettingGroups() {
  const v = document.getElementById("view-settings"); if (!v) return;
  let grp = null, any = false;
  const flush = () => { if (grp) grp.classList.toggle("hidden", !any); };
  Array.prototype.forEach.call(v.children, el => {
    if (el.classList.contains("setGrp")) { flush(); grp = el; any = false; return; }
    if (el.tagName === "SECTION" && el.offsetParent !== null) any = true;
  });
  flush();
}
/* ===== ホームの「はじめの3つ」(初回オンボーディング) =====
   体験ガイド(tutorial.js)はデモ専用。契約した工場が“自分の車で”最初の1台を通すための案内がなく、
   機能が並んでいるだけで最初の一歩が分からない状態だった。
   進み具合は実データから判定するので、押し忘れ・自己申告のズレが起きない。 */
const LS_ONB = "ss_onboard";
function onbState() { try { return JSON.parse(localStorage.getItem(LS_ONB) || "{}") || {}; } catch (e) { return {}; } }
function onbSave(patch) { try { localStorage.setItem(LS_ONB, JSON.stringify(Object.assign(onbState(), patch))); } catch (e) {} }
/* 3つの達成を実データで判定する */
function onbProgress() {
  let hist = [];
  try { hist = getHistory() || []; } catch (e) {}
  const scan = hist.length > 0;
  const karte = hist.some(h => ((h && h.karte) || []).some(k => k && !k.deleted));
  // 「訂正して保存」= 手入力で確定した諸元。カルテの実績量から自動で入った値(src:"karte")は含めない
  const fix = hist.some(h => ((h && h.specs) || []).some(sp => sp && sp.manual && sp.src !== "karte"));
  return { scan: scan, karte: karte, fix: fix, all: scan && karte && fix };
}
const ONB_STEPS = [
  { k: "scan", t: "車検証を1台スキャンする",
    d: "ホームの「QRでScan」。読めなければ「写真でScan」。型式・車台番号から、その車の諸元が出ます。",
    go: () => { switchView("scan"); const b = $("btnStart"); if (b) b.scrollIntoView({ behavior: "smooth", block: "center" }); } },
  // 申し送りはカルテ1件として保存されるので、進み具合の判定(k:"karte")はそのまま使える
  { k: "karte", t: "申し送りを1件書く",
    d: "車両を開いて「次回への申し送りを書く」に書いて保存。次にその車を読み込んだ人の画面に必ず出ます。",
    go: () => { if (!vehicleKey(current)) { uiAlert("先に車検証をスキャンして、車両を開いてください。"); return; } switchView("scan"); const b = $("hoAdd"); if (b) b.scrollIntoView({ behavior: "smooth", block: "center" }); } },
  { k: "fix", t: "違っている諸元を訂正して保存する",
    d: "「メンテ」の値を直して保存すると、その車両に記憶され次回から緑で出ます。使うほど自社の正データになります。",
    go: () => { if (!vehicleKey(current)) { uiAlert("先に車検証をスキャンして、車両を開いてください。"); return; } switchView("maint"); } },
];
function renderOnboard() {
  const box = $("onbCard"); if (!box) return;
  const st = onbState();
  if (st.hidden || (typeof isDemo === "function" && isDemo())) { toggle("onbCard", false); return; }
  const p = onbProgress();
  // 初めて評価した時点で3つとも済んでいる=すでに使い込んでいる人。以後ずっと出さない
  if (st.seen == null) {
    onbSave({ seen: 1 });
    if (p.all) { onbSave({ hidden: 1 }); toggle("onbCard", false); return; }
  }
  const list = $("onbList"); if (!list) return;
  list.innerHTML = ONB_STEPS.map((step, i) =>
    '<li class="onbItem' + (p[step.k] ? " done" : "") + '">' +
      '<span class="onbNo">' + (p[step.k] ? "✓" : (i + 1)) + '</span>' +
      '<div class="onbTx"><b>' + esc(step.t) + '</b><span>' + esc(step.d) + '</span></div>' +
      (p[step.k] ? "" : '<button type="button" class="onbGo" data-i="' + i + '">やる</button>') +
    '</li>').join("") +
    (p.all ? '<li class="onbAll">✓ 3つとも終わりました。この案内はもう出ません。</li>' : "");
  list.querySelectorAll(".onbGo").forEach(b => b.addEventListener("click", () => {
    const step = ONB_STEPS[Number(b.dataset.i)]; if (step) step.go();
  }));
  if (p.all) onbSave({ hidden: 1 });   // 完了の表示は今回だけ。次からは出さない
  toggle("onbCard", true);
}
$("onbHide") && $("onbHide").addEventListener("click", () => { onbSave({ hidden: 1 }); toggle("onbCard", false); });
function syncTabHighlight() {
  try { setPageTitles(); } catch (e) {}
  try { renderHomeIntake(); } catch (e) {}   // 入庫状況はホームでだけ出す
  try { renderOnboard(); } catch (e) {}      // はじめの3つ(済んだら自動で消える)
  const res = $("result");
  const onVeh = ["maint", "diag", "parts", "karte"].includes(curView) ||
                (curView === "scan" && res && !res.classList.contains("hidden"));
  const tabName = onVeh ? "vehicle" : curView;
  document.querySelectorAll("#tabs button").forEach(b => b.classList.toggle("active", b.dataset.view === tabName));
}
let lastVehPage = "scan";    // 車両表示中に最後に開いていたページ(scan/maint/diag/parts/karte)
function switchView(name) {
  if (name === "vehicle") name = "scan";   // 車両タブは view-scan(車検証カード)を使う
  if (["parts", "karte", "know", "db"].includes(name)) return;   // 出さない画面(style.cssで隠している)には入らない。押して真っ白にならないように
  try { stopFieldMic(); } catch (e) {}   // タブ/ページ切替で音声入力を確実に終了
  if (name !== "scan" && typeof scanning !== "undefined" && scanning) stopLiveScan(false);
  curView = name;
  if (["scan", "maint", "diag", "parts", "karte"].includes(name)) lastVehPage = name;
  document.querySelectorAll(".view").forEach(v => v.classList.toggle("active", v.id === "view-" + name));
  if (name === "maint") { try { refreshSpecsView(); } catch (e) {} }
  if (name === "karte") { toggle("karteForm", false); renderKarte(); }
  if (name === "settings") { try { decorateSettingRows(); renderSetAccount(); syncSettingSwitches(); syncSettingAccess(); syncSettingGroups(); renderKnowAllCount(); renderAccExportStat(); } catch (e) {} }
  syncTabHighlight();
  // 共通ナビの現在ページをハイライト(枠だけ色)
  document.querySelectorAll(".pageNav .navBtn").forEach(b => b.classList.toggle("navActive", b.dataset.go === name));
  if (name === "diag" || name === "parts") { try { renderTeachCards(); } catch (e) {} }   // 「メカ君に教える」を用意
  if (name === "know") { try { renderKnowAdmin(); } catch (e) {} }
  if (name === "diag") updateDiagVehicleHint();
  if (name === "parts") renderCopyKata();
  // FAINESの該当ページへの導線(登録済みの店舗だけ出る)
  if (name === "maint" || name === "diag" || name === "parts") {
    try { renderFainesGo("fainesGo" + name.charAt(0).toUpperCase() + name.slice(1), name); } catch (e) {}
  }
  if (name === "scan") renderLastVehicle();
  if (name === "admin" && window.CloudAdmin) window.CloudAdmin.open();
  // 表示に切り替わった時、内容のある自動拡大欄の高さを再計算(タブ移動で縮むのを防ぐ)
  if (typeof autoGrowAll === "function") requestAnimationFrame(autoGrowAll);
  window.scrollTo(0, 0);
  // 設定画面(ログインフォーム)から離れたら一時退避を解除し、未ログインならログインゲートを再表示
  // (未認証のまま「戻る」でメイン画面へ入れてしまう不具合の対策)
  if (name !== "settings") { window._gateBypass = false; }
  try { if (typeof refreshAuthGate === "function") refreshAuthGate(); } catch (e) {}
}
document.querySelectorAll("#tabs button").forEach(b =>
  b.addEventListener("click", () => {
    // 「スキャン」はいつでもホーム(車検証を読み取る画面)へ
    if (b.dataset.view === "scan") { goHome(); return; }
    // 「車両」は、いま読み込んでいる車両へ戻る(最後に開いていたページのまま)
    if (b.dataset.view === "vehicle") {
      const vehLoaded = current && (current.type || current.vin || current.kataShitei);
      // ホームへ戻ると current は空になる。その時は「前回の車両」をそのまま開く(ホームには戻さない)。
      if (!vehLoaded) {
        let recent = [];
        try { recent = JSON.parse(localStorage.getItem("ss_recentVeh") || "[]"); } catch (e) {}
        const last = recent[0];
        if (last) {
          const e2 = findHistEntry(getHistory(), last);
          showResult(e2 ? histToResult(e2) : last, { fromScan: false });
          return;
        }
        goHome(); showToast("車検証をスキャンすると、ここに車両が出ます"); return;
      }
      switchView(["maint", "diag", "parts", "karte"].includes(lastVehPage) ? lastVehPage : "scan");
      toggle("mechaHero", false); toggle("fallbackLinks", false); toggle("result", true);
      toggle("lastVehicle", false);   // 「前回の車両」はホームだけに出す
      try { renderHomeIntake(); } catch (e) {}   // 車両を見ている間は「現在の入庫状況」を出さない
      syncTabHighlight();
      return;
    }
    switchView(b.dataset.view);
  }));

/* 設定 → 車種データの編集(DB編集画面。下部タブからは外した) */
(() => { const b = $("btnOpenDb"); if (b) b.addEventListener("click", () => switchView("db")); })();

/* 設定 → メカ君に教えた内容(全件の見直し・修正・削除) */
let knowAdminScope = "", knowAdminQ = "";
function knowAdminRows() {
  const q = fluidNorm(knowAdminQ);
  return getKnowAll().filter(k => k && !k.deleted)
    .filter(k => !knowAdminScope || (k.scope || "all") === knowAdminScope)
    .filter(k => {
      if (!q) return true;
      const hay = fluidNorm([k.title, k.body, (k.tags || []).join(" "), k.type, k.model, k.by].join(" "));
      return hay.indexOf(q) >= 0;
    })
    .sort((a, b) => (b.at || 0) - (a.at || 0));
}
function renderKnowAdmin() {
  const box = $("knowAdminList"); if (!box) return;
  const rows = knowAdminRows();
  const all = getKnowAll().filter(k => k && !k.deleted).length;
  const cnt = $("knowCount"); if (cnt) cnt.textContent = rows.length + "件" + (rows.length !== all ? "／全" + all + "件" : "");
  const hint = $("knowAdminHint");
  if (hint) hint.textContent = all
    ? "見出し・本文・適用範囲はその場で直せます。直すと次の診断・修理からその内容で参考にします。"
    : "まだ登録がありません。車両を開いて診断タブ・修理タブの「🧠 メカ君に教える」から登録してください。";
  box.innerHTML = "";
  rows.forEach(k => {
    const card = document.createElement("section"); card.className = "knowAdmCard";
    const top = document.createElement("div"); top.className = "knowAdmTop";
    const veh = document.createElement("span"); veh.className = "knowAdmVeh";
    veh.textContent = ([k.model, k.type].filter(Boolean).join(" ") || k.vehKey || "車両不明")
      + ((k.scope === "vehicle" && k.vin) ? "（車台…" + String(k.vin).slice(-4) + "）" : "");
    const meta = document.createElement("span"); meta.className = "knowAdmMeta";
    meta.textContent = (k.by ? k.by + " ／ " : "") + new Date(k.at || Date.now()).toLocaleDateString("ja-JP") + (k.hadMedia ? " ／ 📷" : "");
    top.append(veh, meta);

    const ti = document.createElement("input"); ti.type = "text"; ti.className = "knowAdmTitle"; ti.value = k.title || "";
    const bd = document.createElement("textarea"); bd.className = "knowAdmBody"; bd.value = k.body || "";
    bd.addEventListener("input", () => autoGrow(bd));

    const scRow = document.createElement("div"); scRow.className = "knowAdmScope";
    const scLbl = document.createElement("span"); scLbl.textContent = "どこまで使う";
    const sel = document.createElement("select");
    [["vehicle", "この車両だけ"], ["model", "同じ型式・車種"], ["all", "全車共通"]].forEach(o => {
      const op = document.createElement("option"); op.value = o[0]; op.textContent = o[1];
      if ((k.scope || "all") === o[0]) op.selected = true;
      sel.appendChild(op);
    });
    scRow.append(scLbl, sel);

    const tags = document.createElement("div"); tags.className = "knowAdmTags";
    (k.tags || []).forEach(t => { const sp = document.createElement("span"); sp.className = "knowTag"; sp.textContent = t; tags.appendChild(sp); });

    const btns = document.createElement("div"); btns.className = "knowAdmBtns";
    const save = document.createElement("button"); save.type = "button"; save.className = "btn btn-amber btn-sm"; save.textContent = "保存";
    const del = document.createElement("button"); del.type = "button"; del.className = "btn btn-ghost btn-sm knowAdmDel"; del.textContent = "削除";
    const st = document.createElement("span"); st.className = "knowAdmSt";
    save.addEventListener("click", () => {
      const upd = Object.assign({}, k, {
        title: ti.value.trim().slice(0, 40), body: bd.value.trim().slice(0, 400),
        scope: sel.value, updatedAt: Date.now(), editedBy: (window.Cloud && typeof window.Cloud.myName === "function" && window.Cloud.myName()) || "",
      });
      if (!upd.title && !upd.body) { st.textContent = "⚠ 中身が空です"; return; }
      putKnow(upd);
      st.textContent = "✓ 保存しました";
      setTimeout(() => { st.textContent = ""; }, 2500);
      try { renderTeachCards(); } catch (e) {}
    });
    del.addEventListener("click", async () => {
      if (!(await uiConfirm("この知見を削除しますか？\n「" + (k.title || "") + "」"))) return;
      removeKnow(k.id); renderKnowAdmin(); renderKnowAllCount();
      try { renderTeachCards(); } catch (e) {}
    });
    btns.append(save, del, st);
    card.append(top, ti, bd, scRow);
    if ((k.tags || []).length) card.appendChild(tags);
    card.appendChild(btns);
    box.appendChild(card);
    requestAnimationFrame(() => autoGrow(bd));
  });
}
/* 設定の入口に件数を出す */
function renderKnowAllCount() {
  const el = $("knowAllCnt"); if (!el) return;
  const n = getKnowAll().filter(k => k && !k.deleted).length;
  el.textContent = n ? "（" + n + "件）" : "";
}
(() => {
  const b = $("btnOpenKnow"); if (b) b.addEventListener("click", () => switchView("know"));
  const sr = $("knowSearch");
  if (sr) sr.addEventListener("input", () => { knowAdminQ = sr.value || ""; renderKnowAdmin(); });
  document.querySelectorAll(".knowTab").forEach(t => t.addEventListener("click", () => {
    document.querySelectorAll(".knowTab").forEach(x => x.classList.toggle("knowTabOn", x === t));
    knowAdminScope = t.dataset.scope || ""; renderKnowAdmin();
  }));
})();

/* ホーム(スキャン初期画面)に戻す: 車両表示・進捗を畳み、メカ君ヒーローとスキャンボタンを出す */
function goHome() {
  if (typeof scanning !== "undefined" && scanning) stopLiveScan(false);
  switchView("scan");
  toggle("result", false);
  toggle("mechaHero", true);
  foldEntryAreas();
  toggle("scanWrap", false); toggle("scanCtrls", false);
  toggle("scanProgress", false); toggle("scanActions", false); toggle("qrPhotoStatus", false);
  toggle("btnStart", true); toggle("btnStop", false); toggle("btnStopRow", false);
  document.body.classList.remove("scanningNow");
  toggle("fallbackLinks", true);
  // ホームへ戻る際、閲覧中だった車両を「前回の車両」にする。
  // 診断/修理の作業内容は保存しておき、チップから開き直したとき復元できるようにする。
  if (current && (current.type || current.vin || current.kataShitei)) {
    try { saveVehWork(vehicleKey(current)); } catch (e) {}
  }
  current = null;
  renderLastVehicle();
  renderIntakeBoard();   // 事務モードの入庫ボード
  renderHomeIntake();    // ホームの入庫状況(管理者のみ)
  syncTabHighlight();
  window.scrollTo(0, 0);
}
/* iOS対策: カメラ起動中にアプリを背面化/画面ロックするとWKWebViewが固まることがある。
   非表示になったらライブスキャンを止めカメラ・OCRワーカーを解放する(復帰後は再スキャンで再開)。 */
function suspendScanForBackground() {
  try { if (typeof scanning !== "undefined" && scanning) stopLiveScan(false); } catch (e) {}
}
document.addEventListener("visibilitychange", () => { if (document.hidden) suspendScanForBackground(); });
window.addEventListener("pagehide", suspendScanForBackground);
window.addEventListener("freeze", suspendScanForBackground);   // Page Lifecycle API(対応端末)

/* ヘッダーのロゴ/文字タップでホームへ戻る */
(() => { const h = document.querySelector("header"); if (h) { h.style.cursor = "pointer"; h.addEventListener("click", goHome); } })();

/* 型式のハイフンより後ろ(車種記号)だけ取り出す。例 2PG-FW74HZ → FW74HZ */
function kataSuffix(t) { const s = String(t || "").trim(); if (!s) return ""; const i = s.indexOf("-"); return i >= 0 ? s.slice(i + 1).trim() : s; }
/* 車台番号のハイフンより前(打刻の車種記号部)。例 RK5-1028429 → RK5 / NKR85Y-70123 → NKR85Y
   ハイフンが無い打刻(例 NKR85Y7012345)は、末尾の一連番号(英字の後に続く5桁以上の数字)を除いた記号部を返す */
function vinPrefix(v) {
  let s = String(v || "").trim(); if (!s) return "";
  const i = s.indexOf("-"); if (i >= 0) s = s.slice(0, i).trim();   // ハイフンがあれば前半のみ
  // FAINESの車台番号キーワード検索は「英字＋数字」までで一致する。末尾の英字・一連番号は落とす。
  //   例: CYG60CM → CYG60 ／ NKR85Y7012345 → NKR85 ／ RK5(-1028429) → RK5
  const m = s.match(/^([A-Za-z]+\d+)/);
  return (m ? m[1] : s).trim();
}
/* 修理タブ: FAINES検索用に車台番号(ハイフン前)をコピー。無ければ型式(車種記号)で代替 */
/* 修理タブの車両情報は「FAINESで車両を選ぶときの手がかり」に一本化した。
   (以前はその上に大きなコピーピルが別にあったが、型式とほぼ同じ文字列が二重に出ていた) */
function renderCopyKata() { renderFainesHints(); }
/* FAINESは メーカー→車種→型式→年式 と辿るため、開くたびに車検証を見直すことになる。
   アプリは全部持っているので、FAINESボタンのすぐ上にタップでコピーできる形で並べておく。 */
function renderFainesHints() {
  const box = $("fainesHints"); if (!box) return;
  const d = current || {};
  const fr = d.firstReg || {};
  const rows = [
    ["車種", currentVehicleFacts().model || ""],
    ["型式", d.type || ""],
    ["年式", fr.year ? (fr.year + "年" + (fr.month ? fr.month + "月" : "")) : ""],
    ["原動機", d.engine || ""],
    ["打刻", vinPrefix(d.vin) || ""],   // FAINESの車台番号キーワード検索に使う記号部(例 NKR85)
  ].filter(r => r[1]);
  if (!rows.length) { toggle("fainesHints", false); return; }
  box.innerHTML = '<div class="fHintLbl">FAINESで車両を選ぶときの手がかり（タップでコピー）</div>' +
    '<div class="fHintRow">' + rows.map(r =>
      '<button type="button" class="fHint"><i>' + esc(r[0]) + '</i><b>' + esc(r[1]) + '</b></button>').join("") + '</div>';
  box.querySelectorAll(".fHint").forEach((btn, i) => {
    btn.addEventListener("click", async () => {
      await copyText(rows[i][1]);
      const orig = btn.innerHTML; btn.innerHTML = '<i>' + esc(rows[i][0]) + '</i><b>✓ コピー</b>';
      setTimeout(() => { btn.innerHTML = orig; }, 1200);
    });
  });
  toggle("fainesHints", true);
}
/* ================= FAINESの該当ページへ連れて行く =================
   FAINESの中身(手順書・諸元・図)はメーカーの著作物なので、アプリに取り込まない。
   サーバーが店舗の資格で「登録情報内容一覧」を見て、この車に合うページの
   標題とURLだけを返す。開くのはFAINESの画面。印刷もFAINESの画面から行う。
   未ログインの端末で開いても、FAINESはログイン後にそのページへ進んでくれる。 */
const FG_KINDS = {
  maint: ["data", "manual", "tech"],      // メンテ(諸元): サービス・データが主役
  parts: ["manual", "data"],              // 修理: 手順書と締付トルク
  diag:  ["tech", "manual", "fuel"],      // 診断: 技術情報(不具合対策)が主役
};
let fgStatus;            // 登録されているか(1回だけ確かめて覚える)
let fgTicket = null;     // メンバーの自動ログイン用の手形 {t, exp}(メモリにだけ持つ)
const fgCache = {};      // 車両+用途ごとの結果(同じ車で何度も取りに行かない)
const FG_MK = "ss_fainesMaker";   // この車のFAINESメーカー名(選んでもらったら覚える)
function fgMakerName(k, v) {
  try {
    const o = JSON.parse(localStorage.getItem(FG_MK) || "{}");
    if (v === undefined) return o[k] || "";
    o[k] = v; localStorage.setItem(FG_MK, JSON.stringify(o));
  } catch (e) {}
  return v || "";
}

/* この車のメーカー記号。リコールリンクと同じ決め方。 */
function fgMakerKey() {
  const d = current || {};
  const code2 = d.type && d.type.includes("-") ? d.type.split("-")[1] : d.type;
  const v = code2 ? findVehicle(code2) : null;
  const he = findHistEntry(getHistory(), d) || {};
  const learned = getLearned(vehicleKey(d)) || {};
  return String((v && v.maker) || he.maker || learned.maker || d.maker || "").toLowerCase();
}
/* サーバーに渡す車両の手がかり(個人情報は渡さない。車台番号は記号部だけ) */
function fgVehQ() {
  const d = current || {};
  const fr = d.firstReg || {};
  const t = String(d.type || "");
  return {
    makerName: fgMakerName(vehicleKey(d)),
    makerKey: fgMakerKey(),
    model: (currentVehicleFacts().model || ""),
    kata: t,
    stamp: vinPrefix(d.vin) || "",
    gas: t.includes("-") ? t.split("-")[0] : "",
    year: Number(fr.year) || 0,
  };
}
async function fgReady() {
  if (!fainesReady()) return false;
  if (fgStatus === undefined) {
    try {
      const r = await fainesCall("fainesStatus");
      fgStatus = !!(r && r.status && r.status.registered);
      fgTicket = (r && r.ticket) || null;   // 会社で「メンバーも自動でログイン」がONのときだけ来る
    } catch (e) { fgStatus = false; }
    fainesSt = fainesSt || (fgStatus ? { registered: true } : null);
  }
  return !!fgStatus;
}
/* 欄を出す(たたんだ状態)。タップされたら取りに行く。 */
async function renderFainesGo(boxId, use) {
  const box = $(boxId); if (!box) return;
  fgTop(use, null);
  const d = current || {};
  if (!d.type && !d.vin) { toggle(boxId, false); return; }
  if (!(await fgReady())) { toggle(boxId, false); return; }
  const key = use + "|" + vehicleKey(d);
  box.innerHTML =
    '<div class="fgHead">📘 <b>FAINES（正式な整備情報）</b><span class="fgTools"></span></div>' +
    '<div class="fgBody"><div class="fgNone">FAINESの一覧から探しています…</div></div>';
  toggle(boxId, true);
  const body = box.querySelector(".fgBody");
  const tools = box.querySelector(".fgTools");

  const draw = (res) => {
    body.innerHTML = fgHtml(res, use);
    fgTop(use, res);
    // 行き止まりにしない: いつでも探し直せる / メーカーを選び直せる
    tools.innerHTML = '<button type="button" class="fgTool fgAgain">探し直す</button>' +
      (fgMakerName(vehicleKey(current || {})) ? '<button type="button" class="fgTool fgReMk">メーカーを選び直す</button>' : "");
    tools.querySelector(".fgAgain").addEventListener("click", () => { fgForget(key); go(); });
    const re = tools.querySelector(".fgReMk");
    if (re) re.addEventListener("click", () => {
      fgMakerName(vehicleKey(current || {}), "");
      fgForget(key); go();
    });
    body.querySelectorAll(".fgMk").forEach(b => b.addEventListener("click", () => {
      fgMakerName(vehicleKey(current || {}), b.dataset.mk || "");
      fgForget(key); go();
    }));
    body.querySelectorAll(".fgParts[data-sp]").forEach(w => fgWireSearch(w));
  };
  async function go() {
    tools.innerHTML = "";
    body.innerHTML = '<div class="fgNone">FAINESの一覧から探しています…</div>';
    fgTop(use, "wait");
    try {
      const r = await fainesCall("fainesFind", Object.assign(fgVehQ(), { kinds: FG_KINDS[use] || FG_KINDS.parts }));
      fgKeep(key, r); draw(r);
    } catch (e) {
      fgTop(use, null);
      body.innerHTML = '<div class="fgNone">' + esc((e && e.message) || "探せませんでした。") + '</div>' +
        '<button type="button" class="fgGo" style="margin-top:8px">もう一度ためす</button>';
      const again = body.querySelector(".fgGo"); if (again) again.addEventListener("click", go);
    }
  }
  const had = fgTake(key);
  if (had) { draw(had); return; }
  go();   // 押さなくても探す(タップを1つ減らす)。結果はこの端末に一時保存するので、同じ車で何度も取りに行かない
}
/* メンテ諸元のいちばん上に出す FAINES の近道。下の FAINES 欄と同じ結果のサービス・データ1番目だけを使う。
   res: 結果 / "wait": 探し中 / null: 隠す(FAINES を使わない店・見つからないときは出さない) */
function fgTop(use, res) {
  const box = $("fainesTopMaint"); if (use !== "maint" || !box) return;
  const d = res && res !== "wait" && (res.results || []).find(r => r.kind === "data");
  const x = d && d.hits && d.hits[0];
  if (res !== "wait" && !x) { toggle("fainesTopMaint", false); return; }
  const btn = (url, main) => '<a class="fgHit best" href="' + esc(url) + '" rel="noopener external"><span>' + main + '</span><span class="arr">↗</span></a>';
  const ten = x && x.kataName ? fgTen(x) : "";
  box.innerHTML = '<div class="fgTopT">FAINESで正式な値を確かめる' + (x && x.kataName ? ' <b>' + esc(x.kataName) + '</b>' : "") + '</div>' +
    (!x ? '<div class="fgNone">FAINESの一覧から探しています…</div>' :
     '<div class="fgTopBtns">' + (!x.kataName ? btn(x.url, "型式の一覧から選ぶ")   // 型式が確かでないときは一覧へ(違う車は開かない)
       : ten ? btn(x.url, "型式別主要諸元") + btn(ten, "定期点検整備基準") : btn(x.url, "この車の型式のページ")) + '</div>');
  toggle("fainesTopMaint", true);
}
/* 探した結果(標題とURLだけ)をこの端末に一時保存する。
   FAINESを開いて戻ってきたときに、もう一度探さなくて済むように。 */
function fgKeep(key, res) {
  fgCache[key] = res;
  try { sessionStorage.setItem("ss_fgRes_" + key, JSON.stringify(res)); } catch (e) {}
}
function fgTake(key) {
  if (fgCache[key]) return fgCache[key];
  try {
    const t = sessionStorage.getItem("ss_fgRes_" + key);
    if (t) { fgCache[key] = JSON.parse(t); return fgCache[key]; }
  } catch (e) {}
  return null;
}
function fgForget(key) {
  delete fgCache[key];
  try { sessionStorage.removeItem("ss_fgRes_" + key); } catch (e) {}
}
/* FAINESは必ず別の窓で開く。
   ホーム画面に追加したアプリでは target= だとアプリ自体が置き換わってしまい、
   戻ったときに車両が消えてしまうため、リンクは乗っ取って window.open で開く。 */
document.addEventListener("click", e => {
  const a = e.target.closest && e.target.closest(".fgHit, .fgPart");
  if (!a || !a.getAttribute("href")) return;
  e.preventDefault();
  const url = a.getAttribute("href");
  a.classList.add("fgSeen");   // 開いたものに印(どれを見たか分かるように)
  // 自動ログイン: 手形とページをフォームで送り、サーバーの小さなページがFAINESへ入って開く(URLに手形を残さない)
  if (fgTicket && fgTicket.exp > Date.now() + 60000) {
    const f = document.createElement("form");
    f.method = "POST"; f.action = "https://asia-northeast1-mecanoai.cloudfunctions.net/fainesGo";
    f.target = "_blank"; f.rel = "noopener"; f.style.display = "none";
    [["t", fgTicket.t], ["d", url]].forEach(([n, v]) => {
      const i = document.createElement("input"); i.type = "hidden"; i.name = n; i.value = v; f.appendChild(i);
    });
    document.body.appendChild(f); f.submit(); f.remove();
    return;
  }
  if (fgTicket) { fgTicket = null; fgStatus = undefined; fgReady(); }   // 手形切れ: 今回は普通に開き、次のために取り直す
  // noopener の window.open は開けても null を返す。null を見て開き直すと2枚開き、スマホで「×」を押しても FAINES のままになる
  window.open(url, "_blank", "noopener");
});
/* 整備マニュアルの中を探す。見出しとURLだけ受け取り、節のページを開く。 */
function fgWireSearch(wrap) {
  const inp = wrap.querySelector(".fgQ"), btn = wrap.querySelector(".fgQGo"), out = wrap.querySelector(".fgQRes");
  if (!inp || !btn || !out) return;
  let busy = false;
  const run = async () => {
    const q = (inp.value || "").trim();
    if (!q || busy) return;
    busy = true; btn.disabled = true;
    out.innerHTML = '<div class="fgNone">マニュアルの中を探しています…</div>';
    try {
      const r = await fainesCall("fainesInManual", { path: wrap.dataset.sp || "", q: q });
      const hits = (r && r.hits) || [];
      if (!hits.length) {
        out.innerHTML = '<div class="fgNone">見つかりませんでした。部品名の言い方を変えてみてください。</div>';
      } else {
        out.innerHTML = fgPartsHtml(hits.map(x => ({ t: x.title, u: x.url })));
      }
    } catch (e) {
      out.innerHTML = '<div class="fgNone">' + esc((e && e.message) || "探せませんでした。") + '</div>';
    }
    busy = false; btn.disabled = false;
  };
  btn.addEventListener("click", run);
  inp.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); run(); } });
}
/* FAINESの書目名を読める形に。「D10010_新型車解説書(総説、ｴﾝｼﾞﾝ…)」→ 名前「新型車解説書」＋中身「総説・エンジン…」。
   半角カナはNFKCで全角に(濁点もくっつく)。頭の書目番号は整備士には要らないので落とす。サーバーで70字に切ってあるので閉じ括弧が無いこともある。 */
function fgName(t) {
  const s = String(t || "").normalize("NFKC").replace(/^[A-Z]{0,2}\d{3,}[A-Z0-9-]*[_\s]+/, "").trim();
  const m = s.match(/^(.+?)\s*\(([^()]*)(\)?)\s*$/);
  if (!m) return { main: s, sub: "" };
  return { main: m[1], sub: m[2].replace(/\s*[、,]\s*/g, "・") + (m[3] ? "" : "…") };
}
/* 目次のように1行ずつ並べる。同じ名前の書目が続くときは名前を見出しにして、行には中身だけ出す。 */
function fgPartsHtml(list) {
  const ns = (list || []).map(p => fgName(p.t));
  return (list || []).map((p, i) => {
    const n = ns[i], prev = ns[i - 1], next = ns[i + 1];
    const first = !(prev && prev.main === n.main), grp = !first || !!(next && next.main === n.main);
    const main = grp ? (n.sub || "本編") : n.main, sub = grp ? "" : n.sub;
    return (grp && first ? '<div class="fgPartGrp">' + esc(n.main) + '</div>' : "") +
      '<a class="fgPart' + (grp ? " sub" : "") + '" href="' + esc(p.u) + '" rel="noopener external"><span>' + esc(main) +
      (sub ? '<em>' + esc(sub) + '</em>' : "") + '</span><span class="arr">↗</span></a>';
  }).join("");
}
/* 定期点検整備基準のページ。サービス・データは data/kN.html=型式別主要諸元、data/tN.html=定期点検整備基準(左の一覧の切替と同じ番号)。
   単独で開くとFAINESの画面のタブは左の窓が無くて効かないので、こちらから両方へ直接行けるようにする。
   古い冊子(型式ごとの点検ページが別にある作り)はサーバーが kataTen で返す */
function fgTen(x) {
  return x.kataTen || (/\/data\/k\d+\.html$/.test(x.url) ? x.url.replace(/\/data\/k(\d+)\.html$/, "/data/t$1.html") : "");
}
/* 受け取った標題とURLを並べる。開くのはFAINESの画面。 */
function fgHtml(res, use) {
  const rows = (res && res.results) || [];
  const link = (cls, url, main, sub) =>
    '<a class="' + cls + '" href="' + esc(url) + '" rel="noopener external"><span>' + esc(main) +
    (sub ? '<em>' + esc(sub) + '</em>' : "") + '</span><span class="arr">↗</span></a>';
  let h = "";
  let any = false;
  rows.forEach(r => {
    h += '<div class="fgKind"><div class="fgKindLbl">' + esc(r.label) +
         (r.note ? ' <span>' + esc(r.note) + '</span>' : "") + '</div>';
    if (r.hits && r.hits.length) {
      any = true;
      r.hits.forEach((x, i) => {
        if (i === 1) h += '<details class="fgMore"><summary>ほかの候補<span class="n">' + (r.hits.length - 1) + '</span></summary>';
        if (x.kataName) {
          // 型式の一覧を飛ばして、この車の型式のページを直接開く。合わなければ一覧へ。
          const ten = fgTen(x);
          const card = (url, main, sub) => '<a class="fgHit' + (i === 0 ? " best" : "") + '" href="' + esc(url) + '" rel="noopener external"><span>' +
            main + '<em>' + sub + ' <b>' + esc(x.kataName) + '</b></em></span><span class="arr">↗</span></a>';
          // 型式別主要諸元と定期点検整備基準は同じ大きさのボタンで並べる(冊子名は上に1回だけ)
          h += (ten ? '<div class="fgKataT">' + esc(x.title) + '</div>' + card(x.url, "型式別主要諸元", "型式") + card(ten, "定期点検整備基準", "型式")
                    : card(x.url, esc(x.title), "この車の型式のページ")) +
               '<div class="fgParts">' + link("fgPart", x.kataList, "型式の一覧から選ぶ", "") + '</div>';
        } else h += link("fgHit" + (i === 0 ? " best" : ""), x.url, x.title, i === 0 ? "この車にいちばん近い候補" : "");
        // 整備マニュアルの中の「編」。サービス・データに無い締付トルク等はここから辿る。
        if (x.parts && x.parts.length) {
          h += '<div class="fgParts"><div class="fgPartsLbl">この整備マニュアルの中身</div>' +
               fgPartsHtml(x.parts) + '</div>';
        }
        // 全章の目次がある作りなら、部品名で節まで探せる(締付トルクはここ)
        if (x.canSearch) {
          h += '<div class="fgParts" data-sp="' + esc(x.searchPath || "") + '">' +
               '<div class="fgPartsLbl">この整備マニュアルの中を探す</div>' +
               '<div class="fgQRow"><input type="search" class="fgQ" placeholder="部品名で探す（例 リヤアクスルシャフト）">' +
               '<button type="button" class="fgQGo">探す</button></div>' +
               '<div class="fgQRes"></div></div>';
        }
      });
      if (r.hits.length > 1) h += '</details>';
      if (r.notice) h += '<div class="fgNone">' + esc(r.notice) + '</div>';
    } else if (r.listUrl) {
      h += link("fgHit", r.listUrl, "一覧から選ぶ", "この車に合う標題が見つかりませんでした");
    } else if (r.makers && r.makers.length) {
      h += '<div class="fgNone">この車のメーカーを選んでください（次からは覚えます）</div>' +
           '<div class="fgMks">' + r.makers.map(n =>
             '<button type="button" class="fgMk" data-mk="' + esc(n) + '">' + esc(n) + '</button>').join("") + '</div>';
    } else if (r.topUrl) {
      h += link("fgHit", r.topUrl, "メーカーを選んで開く", "この車のメーカーが特定できませんでした");
    }
    h += '</div>';
  });
  if (!h) h = '<div class="fgNone">該当する情報が見つかりませんでした。</div>';
  if (any) h += '<div class="fgNone" style="margin-top:10px">標題はFAINESの目次です。手順・トルク・図はFAINESの画面で確認してください。</div>';
  if (use === "parts") h += '<div class="fgNone">手順書の印刷はFAINESの画面から行ってください。</div>';
  return h;
}
/* 最近表示した車両を記録(表示のたびに更新。前回=最後に表示していた車両) */
function vehId(v) { return [(v && v.type) || "", (v && v.vin) || "", (v && v.kataShitei) || "", (v && v.plate) || ""].join("|"); }
function pushRecentVehicle(d) {
  if (!d || !(d.type || d.vin || d.kataShitei)) return;
  try {
    let arr = JSON.parse(localStorage.getItem("ss_recentVeh") || "[]");
    const he = findHistEntry(getHistory(), d) || {};
    const nm = he.name || d.name || null;
    const card = { type: d.type || null, vin: d.vin || null, kataShitei: d.kataShitei || null, plate: d.plate || null, engine: d.engine || he.engine || null, name: nm, rid: d.rid || he.rid || null, at: Date.now() };
    arr = arr.filter(v => vehId(v) !== vehId(card));   // 同一車両は重複させない
    arr.unshift(card);
    localStorage.setItem("ss_recentVeh", JSON.stringify(arr.slice(0, 6)));
  } catch (e) {}
}
/* 型式が空の車両を、車台番号(打刻)からAIで特定して自動保存する。返り値=特定できた型式 or null */
const typeInferBusy = new Set();
async function inferTypeFromVin(d) {
  if (!d || d.type || !d.vin) return null;
  if (!localStorage.getItem(LS.gemini)) return null;
  const id = vehId(d);
  if (typeInferBusy.has(id)) return null; typeInferBusy.add(id);
  try {
    const prompt = [
      "あなたは日本の自動車整備士向けデータアドバイザーです。",
      "次の車台番号(と分かれば原動機型式)から、この車両の『型式』(排出ガス記号-車種記号。例 2PG-FW74HZ / SKG-NKR85YN)を特定してください。",
      "車台番号の打刻(例 NKR85-7012345 の『NKR85』)は車種記号に対応します。排ガス記号・年式まで確実でなくても、少なくとも車種記号部分は答えること。",
      "確実に判断できない場合のみ type は空文字。憶測での断定は避ける。出力は厳密なJSONのみ: {\"type\":\"...\"}",
      "車台番号: " + d.vin + (d.engine ? "\n原動機型式: " + d.engine : "")
    ].join("\n");
    const r = await geminiAsk(prompt, { mode: "flash" });
    const obj = extractJson(r.text);
    let ty = obj && obj.type ? String(obj.type).toUpperCase().trim() : "";
    if (!ty || /不明|^[-\s]*$/.test(ty)) return null;
    d.type = ty;
    // 履歴(=車両データ)へ自動保存＋社内共有
    const h2 = getHistory(); const e = findHistEntry(h2, d);
    if (e) { e.type = ty; e.updatedAt = Date.now(); localStorage.setItem(LS.hist, JSON.stringify(h2)); if (window.Cloud) window.Cloud.pushRecord(e); }
    return ty;
  } catch (e) { return null; } finally { typeInferBusy.delete(id); }
}
/* スキャン済み履歴のうち、型式が空で車台番号がある車両をまとめてVINから特定・保存(起動後に静かに実行) */
async function backfillTypesFromVin() {
  if (!localStorage.getItem(LS.gemini) || !navigator.onLine) return;
  const targets = getHistory().filter(h => h.vin && !h.type).slice(0, 15);
  let changed = false;
  for (const h of targets) {
    const ty = await inferTypeFromVin({ type: null, vin: h.vin, engine: h.engine, plate: h.plate, kataShitei: h.kataShitei, rid: h.rid });
    if (ty) changed = true;
    await new Promise(r => setTimeout(r, 700));   // 無料枠に配慮して間隔をあける
  }
  if (changed) { renderHistory(); renderLastVehicle(); }
}
/* ホーム: 前回の車両チップ(=現在表示中を除いた、最後に表示していた車両) */
function renderLastVehicle() {
  const el = $("lastVehicle"); if (!el) return;
  let arr = [];
  try { arr = JSON.parse(localStorage.getItem("ss_recentVeh") || "[]"); } catch (e) {}
  const curId = (current && (current.type || current.vin || current.kataShitei)) ? vehId(current) : "";
  const last = arr.find(v => vehId(v) !== curId);
  if (!last) { toggle("lastVehicle", false); return; }
  const label = [dispText(last.plate), dispText(last.name)].filter(Boolean).join(" ／ ") || dispText(last.type) || "前回の車両";
  el.innerHTML = '<span class="lvIco" aria-hidden="true">🚗</span>' +
    '<span class="lvBody"><span class="lvLbl">前回の車両</span><span class="lvName">' + esc(label) + '</span></span>' +
    '<span class="lvArr" aria-hidden="true">›</span>';
  toggle("lastVehicle", true);
  el.onclick = () => { const e2 = findHistEntry(getHistory(), last); showResult(e2 ? histToResult(e2) : last, { fromScan: false }); };
}

/* さりげないトースト通知(数秒で自動的に消える) */
function showToast(msg) {
  let t = document.getElementById("appToast");
  if (!t) { t = document.createElement("div"); t.id = "appToast"; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.remove("show"), 2800);
}

/* 長押し検出(タッチ/マウス両対応)。長押し後の通常クリックは抑制する */
function addLongPress(el, cb, ms) {
  ms = ms || 500; let timer = null, fired = false, sx = 0, sy = 0;
  const start = e => { fired = false; const p = (e.touches && e.touches[0]) || e; sx = p.clientX; sy = p.clientY; timer = setTimeout(() => { fired = true; try { cb(); } catch (_) {} if (navigator.vibrate) try { navigator.vibrate(15); } catch (_) {} }, ms); };
  const move = e => { const p = (e.touches && e.touches[0]) || e; if (Math.abs(p.clientX - sx) > 10 || Math.abs(p.clientY - sy) > 10) clearTimeout(timer); };
  const end = () => clearTimeout(timer);
  el.addEventListener("touchstart", start, { passive: true });
  el.addEventListener("touchmove", move, { passive: true });
  el.addEventListener("touchend", end);
  el.addEventListener("mousedown", start);
  el.addEventListener("mousemove", move);
  el.addEventListener("mouseup", end);
  el.addEventListener("mouseleave", end);
  el.addEventListener("click", e => { if (fired) { e.stopPropagation(); e.preventDefault(); fired = false; } }, true);
}
/* 左スワイプで削除ボタンを出す(iOS風)。slideを左へ最大Wまで移動、半分超で開いた状態を保持 */
function addSwipeReveal(item, slide, opts) {
  opts = opts || {};
  const RW = (opts.rightW != null) ? opts.rightW : 84;   // 左スワイプで右側ボタン(出庫/削除)を出す幅
  const LW = opts.leftW || 0;                            // 右スワイプで左側ボタン(検査済)を出す幅。0なら無効
  // pos: -1=右側ボタン開, 0=閉, 1=左側ボタン開
  let x0 = 0, y0 = 0, drag = false, moved = false, pos = 0;
  slide.style.touchAction = "pan-y";   // 縦スクロールはブラウザに任せる
  const setTx = v => { slide.style.transform = "translateX(" + v + "px)"; };
  const restPx = () => (pos === -1 ? -RW : pos === 1 ? LW : 0);
  const start = e => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    x0 = e.clientX; y0 = e.clientY; drag = true; moved = false; slide.style.transition = "none";
    // ここではポインタを捕捉しない(縦スクロールを妨げないため)。横スワイプ確定後に捕捉する。
  };
  const move = e => {
    if (!drag) return;
    const dx = e.clientX - x0, dy = e.clientY - y0;
    if (!moved) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;          // まだ方向が定まらない
      if (Math.abs(dx) <= Math.abs(dy)) { drag = false; return; } // 縦方向 → スワイプ扱いしない
      moved = true;
      try { slide.setPointerCapture(e.pointerId); } catch (_) {}  // 横スワイプ確定後のみ捕捉
    }
    item.classList.add("revealing");   // スワイプ中だけ背後のボタンを見せる
    let tx = restPx() + dx; tx = Math.max(-RW, Math.min(LW, tx)); setTx(tx);
  };
  const end = e => {
    if (!drag) return; drag = false; slide.style.transition = "transform .18s";
    if (!moved) { setTx(restPx()); if (pos === 0) item.classList.remove("revealing"); return; }
    const base = restPx() + (e.clientX - x0);
    if (base < -RW / 2 && RW > 0) pos = -1;
    else if (base > LW / 2 && LW > 0) pos = 1;
    else pos = 0;
    setTx(restPx());
    if (pos === 0) item.classList.remove("revealing");
  };
  slide.addEventListener("pointerdown", start);
  slide.addEventListener("pointermove", move);
  slide.addEventListener("pointerup", end);
  slide.addEventListener("pointercancel", end);
  // スワイプ操作の直後のクリック(車両を開く/区分変更)を抑制
  slide.addEventListener("click", e => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
}
/* ===== 確実に鳴る通知(音＋アプリ内ポップアップ) =====
   iOS Safari/PWAでは new Notification() が動かず無音で失敗するため、
   システム通知に頼らず WebAudio のビープ音 + 画面内モーダルで確実に知らせる。 */
let _audioCtx = null;
function unlockAudio() {
  try {
    if (!_audioCtx) _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (_audioCtx.state === "suspended") _audioCtx.resume();
  } catch (e) {}
}
// 初回の操作で音声を解禁(iOSはユーザー操作が必須)
["pointerdown", "touchstart", "keydown"].forEach(ev =>
  window.addEventListener(ev, unlockAudio, { once: false, passive: true }));
/* ピンポン♪ の注意音を2回鳴らす */
function playChime() {
  try {
    unlockAudio(); if (!_audioCtx) return;
    const ctx = _audioCtx, t0 = ctx.currentTime;
    [[880, 0], [1174, 0.18], [880, 0.5], [1174, 0.68]].forEach(([f, dt]) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + dt);
      g.gain.exponentialRampToValueAtTime(0.35, t0 + dt + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.16);
      o.connect(g).connect(ctx.destination); o.start(t0 + dt); o.stop(t0 + dt + 0.18);
    });
  } catch (e) {}
}
/* 画面内の注意ポップアップ(音付き)。onOpenで詳細画面へ誘導できる */
function notifyAttention(title, body, onOpen) {
  if (soundOn()) playChime();
  if (navigator.vibrate) { try { navigator.vibrate([120, 60, 120]); } catch (e) {} }
  let m = document.getElementById("notifyPop");
  if (!m) {
    m = document.createElement("div"); m.id = "notifyPop"; m.className = "notifyPop hidden";
    m.innerHTML = '<div class="npCard"><div class="npIcon">🔔</div>' +
      '<div class="npBody"><div class="npTitle"></div><div class="npText"></div></div>' +
      '<div class="npBtns"><button type="button" class="npOpen">確認</button>' +
      '<button type="button" class="npClose">閉じる</button></div></div>';
    document.body.appendChild(m);
  }
  m.querySelector(".npTitle").textContent = title || "お知らせ";
  m.querySelector(".npText").textContent = body || "";
  const openBtn = m.querySelector(".npOpen"), closeBtn = m.querySelector(".npClose");
  openBtn.style.display = onOpen ? "" : "none";
  openBtn.onclick = () => { toggle("notifyPop", false); try { onOpen && onOpen(); } catch (e) {} };
  closeBtn.onclick = () => toggle("notifyPop", false);
  toggle("notifyPop", true);
  // システム通知が使える環境ではそれも出す(バックグラウンド時の保険)
  try { if ("Notification" in window && Notification.permission === "granted") new Notification(title || "メカノAI", { body: body || "", icon: "icons/icon-192.png" }); } catch (e) {}
}
window.notifyAttention = notifyAttention;
window.playChime = playChime;

(async function init() {
  applyAppMode();   // 個人/法人モードを反映(同期・契約タブの表示切替)
  loadCustomDB();
  await Promise.all([loadBuiltinDB(), loadDiagDB()]);
  renderHistory();
  renderLastVehicle();   // ホームに前回車両チップ
  renderDBList();
  applyRoleUI();   // 権限に応じてデータ管理/削除ボタンを制御
  renderGeminiStat();
  renderVisionStat();
  renderCseStat();
  renderAiMode();
  renderDiagHistList();   // 保存済み診断結果の一覧を復元
  renderRepairHistList();   // 保存済み点検手引書の一覧を復元
  applyOfficeMode();   // 事務用: 入庫管理専用モードならボード全画面に
  // Stripe決済から戻ってきた時のお礼(?paid=1)。プラン有効化は数秒後にサーバー側で反映される。
  try {
    if (/[?&]paid=1/.test(location.search)) {
      showToast("お支払いありがとうございます。数秒後に契約が有効になります。");
      history.replaceState(null, "", location.pathname);
    }
  } catch (e) {}
  // 表示バージョンは Service Worker のキャッシュ番号(shaken-scan-vNNN)から自動取得(二重管理を避ける)
  appVerDisplay().then(ver => {
    if (sessionStorage.getItem("ss_justUpdated")) { sessionStorage.removeItem("ss_justUpdated"); showToast("最新版に更新しました（" + ver + "）"); }
    setText("verNote", "メカノAI " + ver + " ／ 内蔵DB " + BUILTIN_DB.length + "車種 ＋ カスタム " + CUSTOM_DB.length + "車種。データはすべてこの端末内に保存されます。");
  });
  if ("serviceWorker" in navigator) {
    // 更新は「起動直後(操作前)」だけ適用。使用中は絶対にリロードしない(閲覧・入力が飛ぶのを防ぐ)。
    const hadController = !!navigator.serviceWorker.controller;
    let refreshing = false, startupWindow = true;
    setTimeout(() => { startupWindow = false; }, 4000);   // 起動から数秒だけ自動適用を許可
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (refreshing || !hadController) return;
      refreshing = true;
      try { sessionStorage.setItem("ss_justUpdated", "1"); } catch (e) {}   // 更新後にさりげなく通知するため
      location.reload();
    });
    // updateViaCache:'none' … sw.js を常にネットから取得し、起動時に必ず新版を検出(古いまま固まるのを防ぐ)
    navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then(reg => {
      // 前回セッションでDL済みの新版が待機していれば、この起動直後(操作前)に一度だけ適用
      if (reg.waiting && navigator.serviceWorker.controller) { try { reg.waiting.postMessage("skipWaiting"); } catch (e) {} }
      // 起動時に一度だけ更新チェック。今回セッション中に見つかった新版は「待機」のまま(次回起動で適用)。
      // 起動直後の短い間に用意できた場合のみ自動適用し、以降は使用中に勝手に切り替えない。
      reg.addEventListener("updatefound", () => {
        const nw = reg.installing; if (!nw) return;
        nw.addEventListener("statechange", () => {
          if (nw.state === "installed" && navigator.serviceWorker.controller && startupWindow) {
            try { nw.postMessage("skipWaiting"); } catch (e) {}   // 起動直後だけ適用
          }
        });
      });
      try { reg.update(); } catch (e) {}
    }).catch(() => {});
  }
  // ストア(App Store/Google Play)配布のネイティブ版は、更新はストアが行うのでこのボタンは不要 → 隠す。
  //  判定: Capacitorラッパー / TWA(android-app://からの起動) / ?native=1 / 保存フラグ。
  // ?corp=1(法人紹介QR): 法人版をデフォルトに。ストア判定より優先し、過去に付いた個人版フラグも解除。
  const forceCorp = new URLSearchParams(location.search).get("corp") === "1";
  if (forceCorp) { try { localStorage.removeItem("ss_nativeApp"); setAppMode("corp"); } catch (e) {} }
  const isNativeApp = !forceCorp && (() => {
    try {
      return !!(window.Capacitor) ||
        (document.referrer || "").startsWith("android-app://") ||
        new URLSearchParams(location.search).get("native") === "1" ||
        localStorage.getItem("ss_nativeApp") === "1";
    } catch (e) { return false; }
  })();
  if (!forceCorp && new URLSearchParams(location.search).get("native") === "1") { try { localStorage.setItem("ss_nativeApp", "1"); } catch (e) {} }
  // ストア(App Store/Play)配布=個人版固定: ログイン/法人/プラン/決済UIを隠す(Appleの課金ルール対策)。
  if (isNativeApp) { try { document.body.classList.add("storeApp"); setAppMode("personal"); } catch (e) {} }   // 個人版モード強制(AIキー表示/同期・契約非表示)
  // 手動更新ボタン: キャッシュが古いままの端末を、その場で確実に最新へ(Web/PWA版のみ)。
  const upBtn = document.getElementById("btnAppUpdate");
  // 個人版(ストア版/personalモード)はストア経由で更新されるため不要。法人(Web/PWA)版のみ表示。
  if (upBtn && (isNativeApp || getAppMode() === "personal")) { const w = upBtn.closest("div"); if (w) w.style.display = "none"; else upBtn.style.display = "none"; }
  // 更新処理(設定の更新ボタン・入庫ボードの更新アイコン 共通)。何があっても必ずリロードして固まり防止。
  async function runAppUpdate() {
    let done = false;
    const hardReload = () => { if (done) return; done = true; try { location.reload(); } catch (e) {} };
    const fallback = setTimeout(hardReload, 3500);   // 新SW有効化(controllerchange)か3.5秒の早い方
    try {
      if (!("serviceWorker" in navigator)) { clearTimeout(fallback); hardReload(); return; }
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) { clearTimeout(fallback); hardReload(); return; }
      navigator.serviceWorker.addEventListener("controllerchange", hardReload, { once: true });   // 新版が効いたら即リロード
      await reg.update();
      if (reg.waiting) reg.waiting.postMessage("skipWaiting");
      else if (reg.installing) { const nw = reg.installing; nw.addEventListener("statechange", () => { if (nw.state === "installed") nw.postMessage("skipWaiting"); }); }
    } catch (e) { clearTimeout(fallback); hardReload(); }
  }
  if (upBtn && !(isNativeApp || getAppMode() === "personal")) upBtn.addEventListener("click", () => {
    upBtn.disabled = true; upBtn.textContent = "🔄 更新中…"; runAppUpdate();
  });
  // 入庫ボード右上の更新アイコン(事務端末が一目で最新化できるように)
  const ibUp = document.getElementById("ibUpdate");
  if (ibUp) ibUp.addEventListener("click", () => { ibUp.classList.add("spin"); ibUp.disabled = true; runAppUpdate(); });
  // 事務(入庫管理)モードのログイン時に自動で最新版チェック→新版があれば適用(controllerchangeで一度だけリロード)。
  // 新版が無ければ何もしない(=リロードループにならない)。cloud.js のログイン処理から呼ばれる。
  window.appAutoUpdate = async function () {
    try {
      if (isNativeApp || getAppMode() === "personal") return;   // 個人版(ストア)はストア更新のため対象外
      if (!("serviceWorker" in navigator)) return;
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg) return;
      await reg.update();
      if (reg.waiting) reg.waiting.postMessage("skipWaiting");
      else if (reg.installing) { const nw = reg.installing; nw.addEventListener("statechange", () => { if (nw.state === "installed" && reg.waiting) reg.waiting.postMessage("skipWaiting"); }); }
    } catch (e) {}
  };
})();

/* ============ お問い合わせ AIサポートチャット（メカ君） ============
   このツールの使い方・仕様を熟知したAIが回答。geminiAsk(既存のプロキシ/自前キー)を使用。 */
const SUPPORT_KB = [
  "あなたは車両整備サポートアプリ「メカノAI」の専属サポートAI『メカ君』です。整備士ユーザーの相棒として、親しみやすく頼れる敬語で答えます。",
  "回答方針: (1)まず結論・手順を具体的に示す(番号付きの操作手順が有効なら箇条書きで)。(2)簡潔に(必要十分。長すぎない)。(3)下記仕様に該当機能があれば『できます』と答え、必ず操作場所まで案内する。『仕様にありません』と安易に断らない。(4)本当に仕様に無い/個別の契約・請求・不具合の確定対応のみ、運営(cablueie.123@gmail.com)へ案内。(5)アプリと無関係な質問は丁寧にお断り。前置き・自己紹介は不要。",
  "",
  "【概要】整備士向けアプリ。車検証をスキャンして車両を識別し、メンテナンス諸元・AI故障診断・次回への申し送りを現場で使える。データは端末内に保存。契約店舗は社内の全端末で自動共有。個人向けの「MECHANO-AI Pocket」(Web版・ブラウザ)は7日無料→月額¥500。法人向けは「MECHANO-AI Works」。",
  "【画面】下タブ=スキャン/車両/履歴/設定。「スキャン」はいつでもホーム(車検証を読み取る画面)、「車両」はいま開いている車両に戻る。車種データの編集(DB編集)は設定の中『車種データの編集』から。車両を開くと上部に 車両/メンテ/診断。PC・タブレット横向き(画面幅1024px以上)では下タブが画面左のサイドメニューになり、診断・修理は左に入力/右にメカ君の回答、メンテは左に諸元/右に定番故障・リコール、カルテは記録を書きながら過去の記録を横に見られる2カラム表示。設定は読みやすい幅の中央1列、メカ君サポートのチャットは画面中央のウィンドウで開く。タブレット縦向きは画面を広く使い、履歴は2列。",
  "【車検証スキャン】ホームの『車検証を読み取る』にある2枚のカード(QRでScan / 写真でScan)から。その下に『🔎車両検索』『✎手入力』。QRを枠いっぱいに明るく撮る。読めなければ『写真でScan(全体)』。車検証はQRが横に並んでいるが、2枚とも枠に入れたまま数秒かざせば両方読める(v764で、読めたQRを一旦伏せて同じ画面からもう1枚を探すようにした。それ以前は常に同じ片方だけを読み続けて、もう片方が読めなかった)。v766で読み取りを強化した: ①車検証のQRは横に4〜5個並ぶ(コード2が2個・コード3が3個に分割)。読んだ順番がばらばらでも、全部の並べ方を試して正しく組み立てる(従来は読んだ順に連結していたため、順番が前後すると壊れたまま終わらなかった)。2個ずつ横にずらして読み進めてよく、新しいQRが読めるたびに待ち時間を数え直すので途中で打ち切られない。画面に「QR ○個 読み取り済み」と出る。②小さい・薄い・ぼけたQRに強い解読を追加し、対応端末は4Kで撮影、読めない時は2倍に拡大して読み直す。それでも読みにくい時は、ライトを消してピントが合うところまで近づけ、反射が入らないよう車検証の角度を変える。遠い・傾いている・薄い車検証のときは、少し近づけて枠いっぱいにするか、角度を変えてかざし直す。読み取ると車両カードに 車名(分かる場合のみ)・型式・車台番号・原動機型式・登録番号・指定類別・車検満了・初度登録・使用者 が出る。有効期間の満了する日(車検満了)は二次元コードの2枚目に入っているため、車台番号を読んだあとも最大2.5秒はそのままかざして2枚目を読ませる(画面に『有効期間はもう1つの二次元コードにあります』と出る)。読めない車検証でも待ち続けずに確定する。車検満了は『2027/03/15（あと124日）』のように残り日数つきで表示し、過ぎていれば『（切れています）』と出る。履歴では満了が近い車両だけを絞り込める。車名はAIが諸元を取得して特定した時点でも表示される。違っていたら『車両データを修正』で直せる。",
  "【メンテナンス諸元(メンテ)】AIがエンジンオイル量・締付トルク(ホイールナット/前後ハブベアリングナット/アクスルフランジ等)・油脂類・粘度・車台/エンジン打刻位置・OBD検査対象などを取得。国産乗用車のオイル量・粘度はHKS適合表の実データを内蔵し検索なしでも即表示(ターボ/NA・年式・ハイブリッドなどで量や粘度が違う車種は、変種ごとに小さな青い見出し付きで併記)。大型トラック(いすゞ・日野・ふそう・UD)のホイールナット締付トルクは全日本トラック協会の基準表(JIS 6穴/8穴・ISO 10穴)の値を内蔵し、AIなしでも表示(穴数の種類が複数あり得る車型は種類ごとに併記)。商用車などのオイル量・粘度はAIが調べ、変種で違う場合は同じ書式で併記。『最新に更新』で取り直し、各項目右上の🔄で個別取り直し。手動訂正値は緑で固定・保持(ただし油脂量は、その後に整備カルテへ記録した実績量が新しければカルテの値が優先。カルテより後に手入力した値は手入力が優先)。",
  "【はじめの3つ(初回の案内)】初めて使う人には、ホーム上部に『はじめの3つ』が出る。①車検証を1台スキャンする ②申し送りを1件書く ③違っている諸元を訂正して保存する。各項目の『やる』でその画面へ移動する。チェックは自己申告ではなく実際のデータで自動的に付く(カルテの実績量から自動反映された諸元は③に数えない)。3つとも終わると一度だけ完了が出て、以後は表示されない。『閉じる』でいつでも消せる。すでに3つとも済んでいる利用者には最初から表示されない。デモ中は出ない(デモは『体験ガイド』が案内する)。",
  "【ログインできない時】◆ID・パスワードは合っているのに、何も出ずにログイン画面へ戻る: そのIDの版(Works=法人版／Pocket=個人版)と、いま開いている側が違う可能性が高い。IDは版ごとに分かれていて、Pocket用IDでWorks側からは入れない(逆も同じ)。ログイン画面の Works ⇄ Pocket の切り替えを、そのIDの側に合わせてからログインする。新しいブラウザで開くと既定はWorksなので、Pocket用IDだとこれに当たりやすい。◆「ログイン中…」のまま進まない: 通信がこのアプリのデータベースへ届いていない。アプリ内ブラウザ(LINE等のアプリの中で開いた画面)では繋がらないことがあるので、Chrome / Safari で開き直すか、ホーム画面に追加したメカノAIから開く。ログインIDではなくメールアドレスでも試す。20秒たつと画面にも同じ案内が出る。◆ログインは通ったのに社内のデータが出ない: 登録端末の枠(無料2台)を超えている。設定→クラウド同期→登録端末 で使っていない端末を「解除」する。端末はブラウザごとに数えるので、同じスマホでもChromeとFirefoxは別の端末になる。",
  "【リコール・改善対策】車両を読み込むと、メンテタブの『リコール・改善対策の確認』で国土交通省の届出を型式で自動照合する(利用者の入力は不要)。届出ごとに車台番号が対象範囲かをこの端末の中だけで判定し『範囲内/範囲外/要確認』を表示(車台番号をサーバーへ送らない)。型式・車台番号はタップでコピーでき、メーカーのリコール検索ページに貼って『この車が対象か・実施済みか』まで確認できる。国土交通省サイトへの手動検索リンクは、自動照合ができなかった時だけ出る(照合済みなら二度手間なので出さない)。",
  "【FAINES連携(正式な整備情報)】★法人版(Works)だけの機能。個人版(Pocket)とデモには、FAINESの欄・修理タブのFAINESのリンクと手がかり・設定のFAINES連携のどれも出ない。設定→『FAINES連携』(代表管理者のみ)に会員番号とパスワードを登録すると、メンテ・診断・修理の各タブに『📘 FAINES（正式な整備情報）』が出る(修理タブは2026-12-05〜出していないので、メンテ諸元と故障診断の画面)。画面を開くと自動で、その車の 整備マニュアル／サービス・データ／技術情報 などの該当ページを探し、種類ごとに『この車にいちばん近い候補』を1つ出す(ほかの候補は『ほかの候補』を開くと出る)。タップでFAINESのそのページが開く。車種名と、車台番号の記号(例 LA650S)・型式で当てる。車台番号の頭の2文字(LA・MKなど)だけでは当てない(メーカー内の別の車に当たるため)。車種名がそのまま同じ標題があれば、名前が似ているだけの別の車(ムーヴとムーヴキャンバスなど)は出さない。★FAINESの中身(手順書・諸元・図)はメカノAIに取り込まない。著作権がメーカーにあるため、開くのも印刷もFAINESの画面で行う(手順書の印刷はFAINESの印刷機能から)。メーカーが特定できない車(トラックなど内蔵DBに無い車)は、最初の1回だけメーカーを選ぶと以後その車では覚える。標準作業点数表は意図的に扱っていない。FAINESにログインしていない端末で開いても、ログイン後にそのページへ進む。登録していない店舗にはこの欄自体が出ない。" +
  "FAINESは各社が日整連と別途契約して受け取ったID(会員番号)を登録して使う。メカノAIの契約には含まれない。登録したIDはその会社のメンバーだけが使え、ほかの会社からは使えない。" +
  "設定→FAINES連携の『メンバーも自動でログイン』(代表管理者だけが切り替えられる。最初はOFF)をONにすると、メンバーはIDとパスワードを打たずに、リンクを押すだけでログイン済みのFAINESが開く。" +
  "ログインはメンバーのスマホから行う(パスワードは画面には出ない。届くのは自社のメンバーの端末だけで、他社や外部からは使えない)。メンバーを外す・スイッチを切ると、その場で自動ログインできなくなる。辞めた人がいたらFAINESのパスワードを変えて登録し直す。" +
  "自動ログインで開いたのにFAINESのログイン画面やアクセス拒否が出たら、メカノAIに戻って同じリンクをもう一度押す(やり方を切り替えて開き直す)。" +
  "スマホでFAINESからメカノAIに戻るときは、画面左上の『×』を押す(ふつうは見ていた画面のまま残っている)。×を押してもFAINESのままなら、もう1枚開いているのでもう一度『×』を押す(v804までは1回押すと2枚開くことがあった。v805で直した)。" +
  "整備マニュアルはその型式の書目ページまで直行する(v787〜)。メーカーによって作りが2通りある。" +
  "サービス・データで型式の一覧が出る作りは、車両データの型式(例 CBF-VR2E26)に合うページを探して、一覧を飛ばして直接開く(v791〜)。候補に『型式別主要諸元』(または『この車の型式のページ』)と型式が出る。違ったときや別の型式を見たいときは、下の『型式の一覧から選ぶ』で一覧を開く。型式が一覧に無い・どれか決められないときは今まで通り一覧が開く。" +
  "年ごとの冊子には『その年に出た型式』だけが載るので、型式が載っている年の冊子を自動で先頭に出す。" +
  "直接開いたページではFAINES画面上部の『型式別主要諸元／定期点検整備基準』タブが切り替わらない(左の型式一覧の窓とセットで動く作りのため)。定期点検整備基準はメカノAIの候補で『型式別主要諸元』と同じ大きさで並んだ『定期点検整備基準』のボタンから開く(v792〜、v796から同じ大きさのボタン)。メンテ諸元のいちばん上にも『FAINESで正式な値を確かめる』として同じボタンが出る(v798〜。型式が確かでない車は『型式の一覧から選ぶ』1つ)。" +
  "古い冊子(2014年版まで。左に『型式別主要諸元』『点検整備基準』の目次が出る作り)も、型式別主要諸元のページと、その型式の点検整備基準のページへ直接行く。1990年代の『点検整備基準』だけの冊子は、その型式の点検整備基準のページを開く。2015年版の冊子も直接開く(v793〜。国産12社と輸入車の166冊で確認)。車検証の型式の頭に一覧より文字が多い(例 DBF-CVY12 と DBF-VY12)ときは、排ガス記号(DBF)が同じで車台番号の記号(VY12)と同じ型式のページを開く。後ろに文字が多い(例 UA-NZE121G と UA-NZE121、U-NRR32C と U-NRR32)のは別の車なので一覧を開く。排ガス記号だけ違う型式(例 DBA-SH5 と CBA-SH5。同じ冊子に NA とターボで並んでいることが多い)は別の車として扱い、一覧を開く。点検整備基準は当てた型式そのもののページだけ開き、排ガス記号違い(PDG と PKG など)しか無いときや、同じ型式のページが AD と AD EXPERT のように分かれているときは点検整備基準の一覧を開く。同じ型式がグレード・変速機(M/T・A/T)・ターボの有無・教習車・車名(AD と AD EXPERT、ミニ・ワンとミニ・クーパー など)で別のページに分かれている冊子(例 BRZ、ムーヴ、レヴォーグ)は、車検証からは決められないので型式の一覧が開く(登録の車名でも決めない)。ほかの年の冊子で分かれている型式も、1ページしか無い冊子のページには行かず一覧を開く(例 BRZ の2013年版は RA だけの1ページ)。そのため年式の近い冊子(上位5冊まで)の型式の一覧をぜんぶ読めたときだけページを開き、時間内に読み切れなかった・読めない冊子があったときは一覧を開く(『探し直す』で決め直す)。FAINESの登録のログインが通っていないあいだは、FAINESに型式の一覧を取りに行かない(前に読んだ一覧だけで決め、足りなければ一覧を開く。代表管理者が設定で登録し直すと戻る)。直接開くのはサービス・データだけ(技術情報・燃料噴射・打刻位置・タイミングベルトには型式の一覧が無い)。" +
  "表紙に書目が並ぶ作り(日野など)は『この整備マニュアルの中身』として編(シャシ、エンジン、故障診断 等)を並べ、タップでその編を開く。" +
  "全章が1つの目次になっている作り(いすゞなど)は『この整備マニュアルの中を探す』欄が出る。部品名を入れるとその節(例 リヤアクスルシャフト 取り付け)を探して直接開く。リヤ/リアや全半角の揺れは吸収する。" +
  "サービス・データに無い締付トルク(リヤアクスルシャフト等)は、この検索で『取り付け』の節まで入ると載っている。" +
  "見つからないときは目次にその言い方が無い場合があるので(例 ブレーキパッド→『ディスクブレーキ』、ホイールナット→『ディスクホイール・タイヤ』)、大きい部品名で試すとよい。",
  "【FAINESへの受け渡し】(法人版Worksだけ)修理タブの下に『📗FAINESで正式な整備手順・品番・トルクを確認』。FAINESは メーカー→車種→型式→年式 と辿るため、そのすぐ上に『FAINESで車両を選ぶときの手がかり』として 車種・型式・年式・原動機型式 をタップでコピーできる形で並べている(車検証を見直さなくてよい)。『打刻』はFAINESの車台番号キーワード検索に使う記号部(例 NKR85)。車両情報はこの1列にまとめてあり、以前あった大きなコピーボタンは型式と二重になるため廃止した。",
  "【診断】DTC(ダイアグコード)を入力、または写真・動画(約30秒まで自動圧縮)を添付。故障診断の内容と結果（考えられる原因の上位）は整備カルテに自動記録される。診断で『追加で相談』して原因候補が組み直されたら、カルテの同じ記録を最新の結果（と追加相談の内容）に更新する（記録は増えない）。修理タブの質問はカルテには自動記録されない（カルテは診断結果と、車検・修理入庫の内容/交換部品を残すためのもの）。複数のDTC・症状は『1つの故障像』に統合し最有力の根本原因を特定。各原因候補には『改善の見込み(高い/中程度/要フォロー)』を色分け表示(実データの統計ではなく一般的な傾向の目安。ターボ/ツインターボ契約はWeb検索で実際の整備事例・技術情報も裏取り)。",
  "【使っていない機能(2026-12-05〜 全店舗で画面に出していない)】修理タブ・整備カルテ・車種データの編集・メカ君に教える は画面に出していない(これまでのデータは残っている)。これらの使い方を聞かれたら『今は画面に出していない機能です』と答え、操作は案内しない。申し送りは車両画面の『🔔 次回への申し送りを書く』に書いて保存する。次にその車を読み込んだ人の画面に必ず出て、『✓ 対応済みにする』を押すまで消えない。",
  "【車両一覧(履歴・車両検索)で台数を管理】絞り込みに『満了が近い(60日以内)』『点検が近い(30日以内・過ぎた車も)』『申し送りあり』がある。各車に車検満了・次回の定期点検・未対応の申し送り件数が出る。次回の定期点検日は車両画面の『車両情報』の『次回の定期点検』に入れる(社内で共有される)。点検が済んだら、日付の下の『3か月後』『6か月後』『12か月後』を押すと、今日を点検日として次回の日付が入る(日付は手で直せる。24か月点検は12か月点検の1年後なので『12か月後』)。点検の間隔はナンバーの分類番号とひらがなから出し、そのボタンを青く目立たせる(説明文は出さない。道路運送車両法48条・自動車点検基準3条): 事業用ナンバー(あいうえかきくけこを・軽の黒ナンバーも)と定員11人以上(2ナンバー)は3か月、わ・れ(レンタカー)の乗用は6か月・貨物と特種は3か月(軽なら6か月)、自家用の乗用は1年、自家用の貨物・特種は6か月(軽なら1年、車両総重量8t以上なら3か月)。軽かどうかは車両情報の原動機型式(KF・R06A・S07B・BR06など)で見分ける。車両総重量8t以上かは分からないので、その車は3か月と6か月の両方のボタンを目立たせる。" +
  "【認証工場ではない(設定→表示)】整備を外注している店向けのスイッチ。ONにすると、故障診断の結果の上に『この中に、自社ではできない作業があります』が出る。道路運送車両法施行規則第3条の特定整備(分解整備・電子制御装置整備)に当たる作業、判断が割れる作業(ブレーキパッド等)、表に無い作業を外注として示す。前バンパー・フロントガラスは自動ブレーキ(前方センサー)付きの車なら電子制御装置整備で認証が必要。ONだとFAINES連携も出ない。認証工場はOFFのまま使う。",
  "【修理】作業名を入れると 取り付け位置/所要時間/部品注文リスト/別途必要な工具(SST・あると便利)/特殊作業/交換手順/締付トルク を表示。各項目はタップで開く折り畳み式。部品名や工具をタップすると楽天/Yahoo!/Amazonの購入リンクがポップアップ。写真・動画添付可。",
  "【点検手引書→修理の連携】診断の原因候補にある『📖点検手引書』を開くと、最後に『交換する部品』の見出しが出る(v772〜)。" +
  "その原因だと確定した場合に手配・交換が必要になる部品が1行ずつ並び、タップすると修理タブへ移動して、その部品の交換についてメカ君が自動で調べ始める(交換手順・同時交換部品・工具・注文リスト)。" +
  "続けて別の部品をタップすると、置き換えではなく入力に継ぎ足され、まとめて1件の修理として調べ直す。同じ部品を二度タップしても増えない。" +
  "修理タブに整備士が自分で書いた入力が残っている場合は、置き換えてよいか確認してから進む(黙って消さない)。" +
  "清掃・調整・再結線だけで直る原因では部品が無いので『交換する部品』の見出し自体が出ない。",
  "【登録・変更の手続き（必要書類）】設定の『調べもの』→『登録・変更の手続き』から開く(v791〜。それまではホームにあった)。" +
  "登録車8件(移転登録＝名義変更／変更登録＝住所・氏名／新規登録 新車・中古車／一時抹消／永久抹消＝解体／解体届出／継続検査)と、" +
  "軽自動車7件(名義変更／住所変更／新規検査 新車・中古車／検査証返納届＝一時使用中止／解体返納／継続検査)を収録。" +
  "各手続きで『必ず要る書類』と『条件によって要る書類』を分けて表示し、誰のものか・実印か・有効期限(印鑑証明は3ヶ月以内、車庫証明は概ね1ヶ月以内 等)・どんな条件のときに要るかまで出る。" +
  "書類の行はタップでチェックでき、窓口へ行く前に揃えながら潰せる(チェックは端末内のみ・再読み込みで消える)。どこへ出すか・手数料・注意点・公式ページへのリンクも付く。" +
  "必要書類は道路運送車両法に基づく全国共通の内容で、国土交通省の登録ポータルにも軽自動車検査協会にも『都道府県で必要書類が異なる』という記載は無い。" +
  "地域で変わるのは①車庫証明(保管場所届出)の適用地域②管轄の窓口③自動車税の窓口の3つ。" +
  "車庫証明の適用地域はアプリでは判定しない(市区町村ごとに決まり、誤ると窓口で差し戻されるため)。管轄の警察署で確認する。" +
  "確認した結果は各手続きの『うちの管轄のメモ』に書いておくと社内の全員が見られる(整備振興会や支局への聞き直しが不要になる)。出典と収録時点も画面に表示している。",
  "【整備カルテ】作業記録を残す。『📷写真で入力』はアウトカメラで直接撮影、『📁写真フォルダ』は撮影済みの伝票・メモ写真をギャラリーから複数選択。どちらも何枚でも追加・自動圧縮、AIが手書きメモを読み取り各項目に整理。記録は『作業ごと』にまとめて表示する(作業名の下に、その作業で使った部品を数量付きで並べる)。どの作業の分か紙から判断できない部品や、車検キットのような共通の物は『その他の部品・材料』へまとめる(推測で結び付けない)。古い記録や対応を付けられなかった記録は従来どおり『作業』『部品』の2本立てで表示され、カード下の『🧩作業ごとにまとめ直す』で後からでもまとめ直せる。カルテの『交換部品・使用材料』欄に油脂類を量付きで書いて保存すると(例:エンジンオイル 4.5L)、その実績量がメンテ諸元に自動反映(緑で確定)。担当者に指定された本人が編集権限を持ち、担当者変更で編集権限も移る(苗字/名前・漢字/カナ/かな/ローマ字で本人特定)。手書き書類の写真に作業ごとの点数が書かれていれば、その点数も作業と一緒に読み取って保存する(『記載』と表示。AIが点数を推測して付けることはしない。点数が無ければ従来どおり作業・部品・数量だけを保存)。『＋ 作業点数を記入』で手入力もでき、点単価(円/点)を入れると合計点数から工賃を計算(点単価と店名は端末に記憶)。カルテ各件の『🖨印刷』で、見出し・車両情報・作業(点数/工賃)・部品・作業写真・備考・確認欄を整えたA4の整備作業明細書を印刷/PDF保存できる。記録には写真も残せる(v769〜)。入力欄の『写真（作業の記録）』で『📷撮る』『📁選ぶ』。作業前後・摩耗や損傷・品番の写しなどを何枚でも。保存時に長辺1000px・1枚150KB目安まで圧縮してから保管し、カルテ本体には置き場所だけを持つ(写真をそのまま記録に入れると数枚で保存できなくなるため)。写真は社内の全端末で見られ、カードの写真をタップすると拡大、『×』で外せる。記録を削除すると写真も一緒に消える。",
  "【申し送り(次回への引き継ぎ)】整備カルテの入力欄に『🔔 次回への申し送り』がある(v770〜)。ここに書いた内容は、次にその車両を読み込んだ時に車両画面の上部へ赤い枠で必ず出る。カルテを開かなくても、スキャンした時点で全員の目に入る。入庫区分(車検/点検/修理/板金)を選ぶポップアップにも同じ内容が出るので、受付の時点で気づける。『次回車検時に』を含む申し送りがある車は、車検満了日と残り日数も一緒に表示する。作業したときの担当者と次の入庫の担当者が違っても引き継がれるのが目的なので、『✓ 対応済みにする』は記入者本人でなくても押せる(カルテの編集権限とは別)。押すと車両画面からは消えるが記録は消えず、カルテにはその申し送りが『✓ 申し送り（対応済み）』として、対応した日付と人の名前付きで残る。申し送りは手で書くほか、手書きメモの写真読み取りと保存時の自動整理でも、『次回〜』『要経過観察』『今回は見送り』等の記述があればメカ君が申し送り欄に振り分ける(書かれていない推奨をAIが作ることはしない)。申し送りを書き換えると未対応に戻る(別の内容になったものを済み扱いにしないため)。未対応の申し送りはAI故障診断にも渡され、今回の症状と関係があれば触れる。※以前はメモ欄に『次回〜』と書く運用だったが、メモは畳まれた日付グループを開かないと見えないため、担当が替わると気づかれなかった。それを解決する機能。",
  "【会社共有・参加】契約店舗は車両・カルテを全端末で共有。メンバーは代表管理者の承認で参加(設定→クラウド同期→『会社に参加』でメール・パスワード・事業所IDを入力→承認待ち)。1人2端末まで。代表管理者は複数人指名できる(メンバー管理→『代表者に』)。",
  "【入庫管理ボード(法人)】車検証をスキャンすると区分ポップアップ(車検/定期点検/一般修理/板金)が出て、選ぶと『入庫ボード』に色分け表示。区分フィルター、費用回収の状態(未回収→回収済→自社立替、車検のみ・タップで切替)、車両ごとのコメント、確認レ点(担当ごとの色。ホームの入庫状況と車両カードで操作)を管理。ホーム画面の『入庫状況』(管理者・ログイン中)で、担当者を名簿から選んで設定、行を横スワイプで出庫。事務専用モード(ログイン画面で選択、または設定)にすると入庫管理だけの画面になりスキャン/AIは非表示。事務用の画面は1台ずつの一覧で、区分(すべて/車検/点検/修理/板金)で絞り込め、行はナンバー下4桁＋使用者名。行をタップで申し送りコメント、担当の設定、費用の状態の切替ができる。進捗(入庫→作業中→完了→引渡待)は整備士が更新するので事務用では表示のみ。出庫も事務用には出さない(ホームの入庫状況で横スワイプ)。メイン画面に移るときはログアウトしてログインし直す。すべて全端末で自動同期。",
  "【通知(プッシュ)】アプリを開いていなくても届く通知。新しい入庫→事務モード端末＋管理者、参加申請→運営管理者、へプッシュ。有効化は設定または入庫管理バーの『🔔通知を許可』を1回タップ。Android Chromeやホーム画面に追加したアプリで動作(iPhoneはホーム画面に追加したPWAのみ・Safariのタブ単体やLINE等のアプリ内ブラウザは不可)。通知が『許可されませんでした』の場合はブラウザ側でこのサイトの通知がブロックされている→アドレスバー左の鍵/ⓘアイコン→サイトの設定→通知を『許可』→再読み込み。MECHANO-AI Pocket（個人向け）には通知機能はなし。",
  "【メカ君に教える（現場の知見）】診断タブ・修理タブの『🧠 メカ君に教える（気づき・経験）』から、整備士が気づいたこと・経験した不具合と直し方を、文字・音声・写真・動画で登録できる。登録するとAIが対象車両と突き合わせ、『この車両だけ／同じ型式・車種／全車共通』のどれに当てはまるかを判断して、見出し・本文・照合用キーワードに整理して保存する。以後の故障診断・修理では、関係する知見が自動で添えられ、一般論より優先して検討される(採用された箇所には「（当店の実績）」と付く)。登録済みの知見はカードの下に一覧表示され、不要なものは『削除』。設定タブの『メカ君に教えた内容』→『🧠 登録した知見をひらく』では、車両をまたいで全件を見直せる(車種・型式・キーワードで絞り込み、適用範囲の切替タブ、見出し・本文・適用範囲のその場修正、削除)。契約店舗は社内の全端末で共有され、他の整備士が登録した知見も使われる(個人版・デモは端末内のみ)。",
  "【追加で相談/質問】診断・修理の結果の下に相談欄。実施内容・追加の症状・写真・動画を足して『メカ君に追加で相談/質問』すると、前回の結果と統合して精度高く再回答(対象車両を保持し他メーカーのコードと混同しない)。修理でも追加質問でき、手順やトルクの続きを聞ける。何度でも連鎖可能。",
  "【音声入力】各入力欄の🎤ボタンで声で入力。話の途中で無音になっても自動で認識を続けるので、話すたびに押し直す必要はない。停止はもう一度🎤、または相談/解析ボタンを押すと自動でオフ。",
  "【調べる車両の切替】別の車両を開くと、診断・修理の入力欄に残っていた写真・動画・コメントは自動でクリア(前の車両のものが混ざらない)。保存済みの診断結果は車両ごとに保持。",
  "【ログイン・パスワード・メール】設定→クラウド同期。◆パスワードを変更したい: ログイン中に『🔑パスワード変更』ボタン→新パスワード(6文字以上)を入力。◆メールを変更したい: 『✉メール変更』ボタン→新メールを入力(Auth・社内データ両方更新)。◆パスワードを忘れた: ログイン画面の『パスワードを忘れた方(再設定メール)』でメール送信(届かない時は迷惑メール確認/差出人 noreply@mecanoai.firebaseapp.com)。メールが届かない場合は、代表管理者がメンバー管理→『パスワード』で一時パスワードを発行→本人がそれでログイン→『🔑パスワード変更』で任意のパスワードに変更、が確実(メール不要)。",
  "【AIの用意】個人利用は設定タブで無料のGeminiキー(カード不要)を登録。契約店舗はサーバー経由で鍵登録不要なので、会社にログイン中は『AIキー』の設定自体を表示しない(迷うだけなので隠している)。常に最新のGeminiを使用。",
  "【車種データの編集の権限】設定の『車種データの編集』(車種名・型式マッチ正規表現・メーカー等)は、会社で使っている時は代表管理者だけに表示される。従業員の端末には出ない(1人が触ると全員の車種判定が変わるため)。個人版Pocketと未ログインの個人利用では従来どおり表示される。",
  "【料金プラン(法人)】3段階。NA=裏取り検索なし(標準AI・全機能可)。ターボ=AI Pro＋裏取り検索(月500回)。ツインターボ=AI Pro＋裏取り検索(無制限・検索を使えるのは席数まで=標準3席、4席目〜+¥3,000/席)。『裏取り検索』はGoogle検索で実データを確認し精度を上げる機能(診断・修理で有効)。現在の契約特典は設定→『契約・プラン』にグレード別に表示。プラン変更・席追加は同画面(代表管理者)または運営。支払いは月額/年契約。",
  "【MECHANO-AI Pocket（個人向け・Web版）】ブラウザで利用(mechanoai-cablueie.com)。最初の7日間は全機能無料、8日目以降は月額¥500。ログイン画面の『Pocket ＞ 7日間無料ではじめる』でメール入力→ID・パスが自動で届く。スマホはホーム画面に追加すればアプリのように使える。直通リンク mechanoai-cablueie.com/?pocket=start を開くと無料登録のフォームがそのまま出る。詳しい説明のページは mechanoai-cablueie.com/pocket.html。★入庫区分の選択・入庫状況・入出庫カレンダー・社内共有は法人版Worksだけの機能で、Pocketにはない(Pocketではスキャンしても入庫区分は聞かれない)。※App Store/Google Playのストア版は現在準備中。",
  "【デモ(登録なしの体験)】ログイン画面の『ログインせずにデモを試す』、または mechanoai-cablueie.com/?demo=1。デモは個人版(Pocket)として動き、サンプル車両(ダイハツ ハイゼットカーゴ)で 車両情報→メンテ諸元→故障診断→申し送り を6ステップのガイドで試せる(修理・整備カルテの画面は2026-12-05から出していないので、ガイドにも無い)(入庫管理・カレンダー・社内共有は法人版Worksの機能なのでデモには出ない)。デモ中はクラウドへ一切書き込まないので、会社にログイン中の端末でデモを開いても社内のデータや入庫の通知には影響しない。デモのAIは固定のサンプル回答で、内容が出るのは診断の『P0401』(原因候補と点検手引書)だけ。ほかの入力には案内文が返る。やり直しは右下の『❓体験ガイド』、終了は画面下の帯の『デモ終了』。最後の画面から『個人で使う（7日間無料）』=Pocketの無料登録、『会社で導入する』=法人向けの案内へ進める。",
  "【整備メモ(無料の公開ページ)】https://mechanoai-cablueie.com/guide/ はログイン不要・無料で読める点検メモ集。点検の手引き16(DPF/DPD/DPR・尿素SCR・エアブレーキ(大型)・EGR・コモンレール等)、症状別31(白煙・黒煙・始動不良・エンスト等)、故障コード別65。各ページから関連する手引き・症状・故障コードへ行き来できる。内容は参考情報で、数値や手順は車種・年式で異なるため整備要領書で確認する。",
  "【サイトの利用状況の集計】ウェブサイトでは、整備メモの表示・デモの開始や完了・登録フォームの表示などの『回数』だけを日ごとに集計している。個人を特定する情報やCookieは使わず、IPアドレスや端末の情報、入力した車両情報・整備カルテの内容は記録しない。詳しくはプライバシーポリシー。",
  "【困った時】『AIが混み合っています』は少し時間をおいて再試行。諸元が遅い/出ない時は『最新に更新』や個別🔄、契約店舗はプラン有効期限を確認。データは端末を削除すると消えるので大切な記録は控えを。アプリが古い時は設定下部『アプリを最新に更新』(MECHANO-AI Pocketはブラウザの再読み込みで最新に)。",
  "【連絡先】解決しない場合・契約や不具合の確定対応は cablueie.123@gmail.com。",
].join("\n");
(function initSupportChat() {
  const msgs = document.getElementById("scMsgs"), inp = document.getElementById("scIn"),
    send = document.getElementById("scSend");
  if (!msgs || !inp || !send) return;
  const history = [];   // {role:"user"|"bot", text}
  let busy = false;
  // Botの返答に含まれる簡易マークダウン(**太字**・箇条書き)を、見やすいHTMLに整形する。
  //  ・「**」がそのまま表示される問題の対策。AI出力なので必ずHTMLエスケープしてから装飾。
  function escHtml(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function formatBotHtml(text) {
    return String(text == null ? "" : text).split(/\n/).map(ln => {
      let t = ln.replace(/^\s*(?:[\*\-•]|\d+[.)])\s+/, "・");   // 行頭の箇条書き/番号記号 → ・
      t = escHtml(t);
      t = t.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/__(.+?)__/g, "<b>$1</b>");   // **太字** / __太字__
      t = t.replace(/(^|[^*])\*(?!\s)([^*\n]+?)\*(?!\*)/g, "$1$2");   // 残った単独 * を除去(斜体記法は非対応)
      return t;
    }).join("<br>");
  }
  function setBot(el, text) { el.innerHTML = formatBotHtml(text); }
  function append(role, text) {
    const row = document.createElement("div");
    row.className = "scRow " + (role === "user" ? "scRowUser" : "scRowBot");
    if (role !== "user") { const av = document.createElement("div"); av.className = "scAv"; av.innerHTML = '<img src="img/mecha.png" alt="メカ君">'; row.appendChild(av); }
    const el = document.createElement("div");
    el.className = "scMsg " + (role === "user" ? "scUser" : "scBot");
    if (role === "user") el.textContent = text; else el.innerHTML = formatBotHtml(text);
    row.appendChild(el);
    msgs.appendChild(row); msgs.scrollTop = msgs.scrollHeight;
    return el;
  }
  // 入力欄を文字量に応じて自動拡大(最大6行)
  function grow() { inp.style.height = "auto"; inp.style.height = Math.min(inp.scrollHeight, 150) + "px"; }
  inp.addEventListener("input", grow);
  async function ask(q) {
    q = (q || "").trim(); if (!q || busy) return;
    if (!aiOK()) {
      append("user", q);
      append("bot", "いまAIをご利用いただけません。個人利用の方は設定タブで無料のGeminiキーを登録、契約店舗の方はログイン後にお使いください。お急ぎの場合は cablueie.123@gmail.com へご連絡ください。");
      inp.value = ""; return;
    }
    busy = true; send.disabled = true; inp.value = ""; grow();
    append("user", q); history.push({ role: "user", text: q });
    const bot = append("bot", "メカ君が考え中…");
    try {
      const convo = history.slice(-6).map(m => (m.role === "user" ? "ユーザー: " : "メカ君: ") + m.text).join("\n");
      const prompt = SUPPORT_KB + "\n\n【これまでの会話】\n" + convo + "\n\n【ユーザーの質問】\n" + q + "\n\n【回答】";
      const r = await geminiAsk(prompt, { mode: "flash", noCache: true, maxTokens: 1024 });
      const ans = (r && r.text) ? r.text.trim() : "うまく答えられませんでした。cablueie.123@gmail.com へお問い合わせください。";
      setBot(bot, ans); history.push({ role: "bot", text: ans });
    } catch (e) {
      bot.textContent = "エラーが発生しました（" + (e.message || e) + "）。cablueie.123@gmail.com へお問い合わせください。";
    } finally { busy = false; send.disabled = false; msgs.scrollTop = msgs.scrollHeight; }
  }
  send.addEventListener("click", () => ask(inp.value));
  // Enterで送信 / Shift+Enterで改行
  inp.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(inp.value); } });
  // 初回あいさつ
  append("bot", "こんにちは、サポートのメカ君です🔧 このツールの使い方や仕様について、なんでも聞いてください。");
})();
/* メカ君サポート: 全画面の✕で閉じる ＋ 匿名フィードバック送信 */
(function initSupportExtras() {
  const det = document.getElementById("scDetails");
  const close = document.getElementById("scClose");
  if (close && det) close.addEventListener("click", () => { det.open = false; });
  // 全画面表示時は背面スクロールを止める
  if (det) det.addEventListener("toggle", () => { try { document.body.style.overflow = det.open ? "hidden" : ""; } catch (e) {} });
  const fbT = document.getElementById("fbText"), fbB = document.getElementById("fbSend"), fbS = document.getElementById("fbStatus");
  if (fbT && fbB) {
    fbB.addEventListener("click", async () => {
      const text = (fbT.value || "").trim();
      if (!text) { if (fbS) fbS.textContent = "内容を入力してください。"; return; }
      fbB.disabled = true; if (fbS) fbS.textContent = "送信中…";
      let edition = ""; try { edition = (typeof officeMode === "function" && officeMode()) ? "works-office" : (typeof getAppMode === "function" ? getAppMode() : ""); } catch (e) {}
      let ver = ""; try { ver = (document.getElementById("verNote") || {}).textContent || ""; } catch (e) {}
      try {
        const r = await fetch("https://asia-northeast1-mecanoai.cloudfunctions.net/submitFeedback", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: text, edition: edition, ver: ver, ua: navigator.userAgent }),
        });
        if (!r.ok) throw new Error("send");
        fbT.value = ""; if (fbS) fbS.textContent = "✓ 送信しました。ありがとうございます！";
      } catch (e) {
        if (fbS) fbS.textContent = "送信に失敗しました。時間をおいて再度お試しください。";
      } finally { fbB.disabled = false; }
    });
  }
})();

/* ============================================================
   法人向け 無料デモ(ログイン不要・サンプルデータ・APIコストゼロ)
   URL に ?demo=1 を付けると起動。営業チラシ/QRから飛ばせる。
   AIはサーバーを呼ばず固定サンプルを返すため課金ゼロ。
   ============================================================ */
const DEMO_VEHICLE = {
  type: "3BD-S710V", vin: "S710V-0012345", plate: "大阪 480 あ 12-34",
  engine: "KF", kataShitei: "1234-5678", name: "デモ整備工場 サンプル車両",
  firstReg: { year: 2023, month: 4 }, qrRaw: []
};
const DEMO_SPECS = [
  { k: "エンジンオイル量", v: "2.9L（オイルのみ）／3.1L（エレメント同時交換）" },
  { k: "推奨オイル粘度", v: "0W-20（省燃費指定。無ければ5W-30）" },
  { k: "クーラント量", v: "約4.0L（スーパーLLC）" },
  { k: "ホイールナット締付トルク", v: "85 N·m" },
  { k: "ミッション（CVTフルード）", v: "約3.5L（要点検・規定に従う）" },
  { k: "車台番号の打刻位置", v: "助手席シート下のフロア（めくりカバー内）" },
  { k: "エンジン型式の打刻位置", v: "シリンダーブロック前面" }
];
const DEMO_FAULTS = [
  "イグニッションコイル劣化による失火（アイドリング不調・チェックランプ点灯）が中〜高走行で出やすい",
  "CVTの発進ジャダー（微振動）。フルード劣化時に顕著",
  "タイミングチェーン系の冷間始動時異音（高走行車）"
];
const DEMO_RECALLS = [];
const DEMO_REPAIR = {
  isWork: true,
  location: "フロント左右のブレーキキャリパー。タイヤを外し、ディスクローターを挟むキャリパー内にパッドがあります（軽バンは作業スペースが狭いので注意）。",
  time: "約0.5〜0.8時間（左右）",
  order: [
    { name: "フロントブレーキパッド", qty: "1", kind: "本体", step: 3 },
    { name: "パッド鳴き止めグリス", qty: "1", kind: "同時交換推奨" }
  ],
  torque: "キャリパー取付ボルト: 27 N·m / ホイールナット: 85 N·m",
  special: "EPB（電動パーキングブレーキ）装着車は整備モードへの移行・解除が必要（診断機または手動操作）",
  manualService: {
    name: "手動でのEPB整備モード移行・解除手順（診断機不要）",
    steps: [
      "イグニッションをON（エンジンはかけない）にする",
      "ブレーキペダルを踏み込んだまま、EPBスイッチを引き上げてから押し下げる操作を指定回数行い、作動音でリリースを確認",
      "パッド交換後は逆手順でEPBを復帰させ、数回作動させて当たりを出す",
      "最後にイグニッションOFF→ONでDTC（故障コード）が出ていないか確認する"
    ]
  },
  steps: [
    { text: "車両を安全にジャッキアップし、輪止め・リジッドラックで固定する", tools: ["ジャッキ", "リジッドラック", "輪止め"] },
    { text: "タイヤを外す", tools: ["ラチェット＋21mmソケット"] },
    { text: "キャリパーを外して古いパッドを取り出し、ピストンを戻して新品を組む", tools: ["12mmメガネレンチ", "14mmソケット", "ウォーターポンププライヤー", "マイナスドライバー"] },
    { text: "組付け・規定トルクで締付、ブレーキを数回踏んで当たりを出す", tools: ["トルクレンチ(締付 85N·m)"] }
  ],
  answer: ""
};
function isDemo() { try { return sessionStorage.getItem("ss_demo") === "1"; } catch (e) { return false; } }
/* ログインゲート: 法人モードで未ログイン&非デモなら全画面のログイン案内を出す(誰でも使える状態にしない) */
let _authResolved = false;
window._gateBypass = window._gateBypass || false;   // ログインフォーム操作中だけゲートを一時退避(設定画面に居る間のみ)
// 一度でもゲートが必要になったら、ログイン/デモを完了するまで必須にする(モード切替や「戻る」で回避させない)
function needAuthSticky() { try { return sessionStorage.getItem("ss_needAuth") === "1"; } catch (e) { return false; } }
function refreshAuthGate() {
  const gate = $("authGate"); if (!gate) return;
  const loggedIn = !!(window.Cloud && typeof window.Cloud.isLoggedIn === "function" && window.Cloud.isLoggedIn());
  const personal = (typeof getAppMode === "function" && getAppMode() === "personal");
  // 一度ログインした端末は再ログインを求めない(更新・再読込で認証復元が遅れてもゲートを出さない)
  let hadSession = false; try { hadSession = localStorage.getItem("ss_hadSession") === "1"; } catch (e) {}
  // 認証状態が未解決の初回はゲートを出さない(ログイン済みユーザーへのちらつき防止)
  // 未ログインなら法人・個人どちらのモードでもゲートを出す(未認証のままメイン画面へ入れない)。
  // エディション不一致: ストア版Pocketと同一オリジンでセッションが共有されるため、
  //  Worksを開いてもPocket(personal)アカウントのログインが残り、Pocket画面になってしまう混線がある。
  //  その場合はログイン状態は保持したまま(自動ログアウトしない)ゲートを出し、正しい版を選ばせる。
  //  ★正しくログイン中の(モードと版が一致した)メンバーは対象外＝再ログインを求めない。運営(super)も除外(空を返す)。
  let editionMismatch = false;
  try {
    const acctEd = (window.Cloud && typeof window.Cloud.accountEdition === "function") ? window.Cloud.accountEdition() : "";
    if (loggedIn && acctEd) editionMismatch = (acctEd !== (personal ? "personal" : "works"));
  } catch (e) {}
  // ログイン(版も一致)が確定したら、ログインフォーム用の一時退避(_gateBypass)は解除する。
  //  残したままだと、設定画面でログアウトした時にゲートが隠れたままになり、ログイン選択画面へ戻らない。
  if (loggedIn && !editionMismatch) window._gateBypass = false;
  let gated = _authResolved && !isDemo() && ((!loggedIn && !hadSession) || editionMismatch);
  // 一度ゲートが立ったら、ログイン/デモ完了まで必須を維持(モードを個人へ切替えても解除しない)
  if (gated) { try { sessionStorage.setItem("ss_needAuth", "1"); } catch (e) {} }
  else if (loggedIn || isDemo()) { try { sessionStorage.removeItem("ss_needAuth"); } catch (e) {} }
  if (!gated && needAuthSticky() && !loggedIn && !isDemo() && !hadSession) gated = _authResolved;
  // 設定画面でログインフォームを操作している間だけ、ゲートを一時的に隠す
  const block = gated && !(window._gateBypass && curView === "settings");
  gate.classList.toggle("hidden", !block);
  document.body.classList.toggle("gated", block);
  try { updatePocketAccountBox(); } catch (e) {}
}
window.updateAuthGate = function () { _authResolved = true; refreshAuthGate(); };
/* ログアウト直後に呼ばれる(cloud.js の renderAuthUI がログイン中→未ログインへの変化を検出)。
   必ずログイン選択画面(Works/Pocketのゲート)へ戻す: 一時退避を解除し、ホームへ移してゲートを前面に出す。
   ss_hadSession が残っている(=明示ログアウトではない認証の揺れ)場合は画面を動かさない。 */
window.onCloudLoggedOut = function () {
  // cloud.js がログアウト確定時にだけ呼ぶ(ログイン記録は呼び出し前に消去済み)。ここでは迷わず選択画面へ。
  try { localStorage.removeItem("ss_hadSession"); } catch (e) {}
  window._gateBypass = false;
  try { switchView("scan"); } catch (e) {}
  try { window.scrollTo(0, 0); } catch (e) {}
  refreshAuthGate();
};
(function bindAuthGate() {
  const g = document.getElementById("authGate"); if (!g) return;
  const toSettings = (mode) => {
    window._gateBypass = true;   // ログインフォーム操作のため一時退避
    try { switchView("settings"); } catch (e) {}
    refreshAuthGate();    // bypass中かつ設定画面なのでゲートは隠れる
    setTimeout(() => {
      if (mode === "login") {
        const b = document.getElementById("btnModeLogin"); if (b) b.click();
      } else {
        // 新規登録/メンバー参加は「選択画面」を表示(管理者として新規登録 / メンバーとして参加を自分で選べる)
        const form = document.getElementById("cloudForm"); if (form) form.classList.add("hidden");
        const ch = document.getElementById("cloudChoice"); if (ch) ch.classList.remove("hidden");
      }
      const el = document.getElementById("secCloudSync"); if (el) el.scrollIntoView({ behavior: "smooth" });
    }, 60);
  };
  // Works=法人モード / Pocket=個人モードに切替えてからログイン(発行IDのエディションと一致させる)
  // 既にWorksアカウントでログイン中なら、ログインフォームを出さずモードを法人に合わせて即表示(混線の解消・再ログイン不要)。
  const agEd = () => { try { return (window.Cloud && window.Cloud.accountEdition) ? window.Cloud.accountEdition() : ""; } catch (e) { return ""; } };
  const l = document.getElementById("agLogin"); if (l) l.addEventListener("click", () => {
    try { setAppMode("corp"); } catch (e) {}
    if (window.Cloud && window.Cloud.isLoggedIn && window.Cloud.isLoggedIn() && agEd() === "works") { refreshAuthGate(); return; }
    toSettings("login");
  });
  const n = document.getElementById("agNew"); if (n) n.addEventListener("click", () => { try { setAppMode("corp"); } catch (e) {} toSettings("choice"); });
  const d = document.getElementById("agDemo"); if (d) d.addEventListener("click", () => { try { startDemo(); } catch (e) {} refreshAuthGate(); });
  // Web版Pocketのログアウト(設定のアカウント欄)
  const plo = document.getElementById("btnPocketLogout");
  if (plo) plo.addEventListener("click", () => {
    if (!confirm("ログアウトしますか？\n（この端末に保存した車両・カルテはそのまま残ります）")) return;
    // 既存の同期セクションのログアウト処理(hadSession削除＋signOut)を再利用(個人モードで非表示でもclickは有効)
    const b = document.getElementById("btnCloudLogout");
    if (b) { try { b.click(); } catch (e) {} }
    try { updatePocketAccountBox(); } catch (e) {}
  });
  // Web版Pocketのパスワード変更(既存の同期セクションのボタンを再利用)
  const ppw = document.getElementById("btnPocketChangePw");
  if (ppw) ppw.addEventListener("click", () => {
    const b = document.getElementById("btnCloudChangePw");
    if (b) { try { b.click(); } catch (e) {} }
    else alert("ログインしてからお試しください。");
  });
  const ps = document.getElementById("agPocketStart");
  if (ps) ps.addEventListener("click", () => { try { openPocketApply(); } catch (e) {} });
  const pl = document.getElementById("agPocketLogin"); if (pl) pl.addEventListener("click", () => {
    try { setAppMode("personal"); } catch (e) {}
    // 既にPocketアカウントでログイン中なら、ログインモーダルを出さずモードを個人に合わせて即表示(再ログイン不要)。
    if (window.Cloud && window.Cloud.isLoggedIn && window.Cloud.isLoggedIn() && agEd() === "personal") { refreshAuthGate(); return; }
    // Web版Pocketは専用ログインモーダルを表示(個人モードでは設定内の同期フォームが隠れているため)。
    // Playストア(storeApp)版は従来動作のまま(このモーダルは出さない)。
    if (document.body.classList.contains("storeApp")) { toSettings("login"); return; }
    try { openPocketLogin(); } catch (e) { toSettings("login"); }
  });
  // スマホ・タブレット: Works/Pocket 横スワイプの現在位置をドットに反映 / ドットタップで移動
  const panels = document.querySelector("#authGate .agPanels");
  const dots = document.getElementById("agDots");
  if (panels && dots) {
    const swEls = Array.prototype.slice.call(dots.querySelectorAll(".agSw"));
    const sync = () => {
      const idx = panels.clientWidth ? Math.round(panels.scrollLeft / panels.clientWidth) : 0;
      swEls.forEach((d, i) => d.classList.toggle("agSwOn", i === idx));
    };
    panels.addEventListener("scroll", () => { window.requestAnimationFrame(sync); }, { passive: true });
    swEls.forEach(d => d.addEventListener("click", () => {
      const i = +d.getAttribute("data-idx") || 0;
      panels.scrollTo({ left: i * panels.clientWidth, behavior: "smooth" });
    }));
  }
})();
/* Web版Pocketのログイン: メール(またはID)＋パスワードのモーダルで直接ログイン。
   ・個人モードでは設定内の同期フォームが隠れているため、専用モーダルで受け付ける。
   ・Playストア(storeApp)版では呼ばない(従来動作のまま)。 */
function openPocketLogin() {
  let ov = document.getElementById("pocketLoginOv");
  if (ov) ov.remove();
  ov = document.createElement("div"); ov.id = "pocketLoginOv"; ov.className = "ikModal";
  ov.style.zIndex = "700";   // ログインゲート(z-index:600)より前面に
  ov.innerHTML =
    '<div class="ikCard" style="max-width:360px">' +
      '<div class="ikTitle">Pocket（個人版）にログイン</div>' +
      '<div class="ikVeh" style="text-align:left;line-height:1.6;margin-bottom:6px">発行されたID（メールアドレス）とパスワードを入力してください。</div>' +
      '<input type="email" id="pocketLoginEmail" inputmode="email" autocomplete="username" placeholder="ログインID（メールアドレス）" ' +
        'style="width:100%;box-sizing:border-box;margin:4px 0;padding:12px;border:1px solid var(--line);border-radius:10px;font-size:15px" />' +
      '<input type="password" id="pocketLoginPw" autocomplete="current-password" placeholder="パスワード" ' +
        'style="width:100%;box-sizing:border-box;margin:4px 0 2px;padding:12px;border:1px solid var(--line);border-radius:10px;font-size:15px" />' +
      '<div id="pocketLoginMsg" style="font-size:12.5px;color:#8A3A2E;min-height:16px;margin:2px 0 6px;text-align:left"></div>' +
      '<button type="button" class="agBtn agPocketLoginBtn" id="pocketLoginSend" style="margin:0">ログイン</button>' +
      '<button type="button" class="ikLater" id="pocketLoginCancel">やめる</button>' +
    '</div>';
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
  const cancel = document.getElementById("pocketLoginCancel"); if (cancel) cancel.addEventListener("click", close);
  const emailEl = document.getElementById("pocketLoginEmail");
  const pwEl = document.getElementById("pocketLoginPw");
  const msg = document.getElementById("pocketLoginMsg");
  const send = document.getElementById("pocketLoginSend");
  if (emailEl) emailEl.focus();
  const doLogin = async () => {
    const email = (emailEl.value || "").trim(); const pw = pwEl.value || "";
    if (!email || !pw) { msg.style.color = "#8A3A2E"; msg.textContent = "IDとパスワードを入力してください。"; return; }
    msg.style.color = "var(--dim)"; msg.textContent = "ログイン中…";
    send.disabled = true; const t0 = send.textContent; send.textContent = "ログイン中…";
    try {
      await window.Cloud.login(email, pw);
      close();   // 認証確定後はonAuthStateChangeがゲートを閉じてメイン画面へ
    } catch (e) {
      msg.style.color = "#8A3A2E";
      const m = (e && e.message) || String(e);
      msg.textContent = /password|user-not-found|invalid|credential|見つかりません/i.test(m)
        ? "IDまたはパスワードが正しくありません。" : ("ログインに失敗しました: " + m);
      send.disabled = false; send.textContent = t0;
    }
  };
  send.addEventListener("click", doLogin);
  pwEl.addEventListener("keydown", e => { if (e.key === "Enter") doLogin(); });
}
/* 個人版(Pocket)の申込: メールアドレスを受け取り、その場でPocket専用ID/パスを自動発行する。
   ・発行されるアカウントはPocket専用(Worksでは使用不可)。7日間無料 → 月額¥500。 */
function openPocketApply() {
  let ov = document.getElementById("pocketApplyOv");
  if (ov) ov.remove();
  ov = document.createElement("div"); ov.id = "pocketApplyOv"; ov.className = "ikModal";
  ov.style.zIndex = "700";   // ログインゲート(z-index:600)より前面に出す(背面に隠れて入力欄が見えない不具合の対策)
  ov.innerHTML =
    '<div class="ikCard" style="max-width:360px">' +
      '<div class="ikTitle">Pocket（個人版）を始める</div>' +
      '<div class="ikVeh" style="text-align:left;line-height:1.7">' +
        'メールアドレスをご登録ください。<b>Pocket専用のID・初期パスワード</b>を自動で発行し、すぐにメールでお送りします。<br>' +
        '<span style="font-size:12px;color:var(--dim)">7日間無料 → 月額¥500。このIDは個人版(Pocket)専用で、法人版(Works)ではご利用いただけません。</span>' +
      '</div>' +
      '<input type="email" id="pocketApplyEmail" inputmode="email" autocomplete="email" placeholder="you@example.com" ' +
        'style="width:100%;box-sizing:border-box;margin:4px 0 2px;padding:12px;border:1px solid var(--line);border-radius:10px;font-size:15px" />' +
      '<div id="pocketApplyMsg" style="font-size:12.5px;color:#8A3A2E;min-height:16px;margin:2px 0 6px;text-align:left"></div>' +
      '<button type="button" class="agBtn agPocketLoginBtn" id="pocketApplySend" style="margin:0">この内容で申し込む</button>' +
      '<button type="button" class="ikLater" id="pocketApplyCancel">やめる</button>' +
    '</div>';
  document.body.appendChild(ov);
  const close = () => ov.remove();
  ov.addEventListener("click", e => { if (e.target === ov) close(); });
  const cancel = document.getElementById("pocketApplyCancel"); if (cancel) cancel.addEventListener("click", close);
  const input = document.getElementById("pocketApplyEmail");
  const msg = document.getElementById("pocketApplyMsg");
  const send = document.getElementById("pocketApplySend");
  if (input) input.focus();
  send.addEventListener("click", async () => {
    const email = (input.value || "").trim();
    if (!/^\S+@\S+\.\S+$/.test(email)) { msg.textContent = "メールアドレスの形式をご確認ください。"; return; }
    msg.textContent = "";
    send.disabled = true; const t0 = send.textContent; send.textContent = "送信中…";
    try {
      const r = await fetch("https://asia-northeast1-mecanoai.cloudfunctions.net/bizInquiry", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "pocket", intent: "pocket", email: email,
          company: "個人（Pocket）", name: "", plan: "Pocket 個人版",
          message: "Pocket（個人版）の利用申込。Pocket専用ID/パスの発行を希望。" }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.ok && d && d.ok !== false) {
        ov.querySelector(".ikCard").innerHTML =
          '<div class="ikTitle">お申し込みを受け付けました</div>' +
          '<div class="ikVeh" style="text-align:left;line-height:1.8">' +
            '<b>' + email.replace(/</g, "&lt;") + '</b> 宛に、<b>Pocket専用のID・初期パスワード</b>を自動でお送りしました。<br>' +
            '<span style="font-size:12px;color:var(--dim)">ログインIDは今のメールアドレスです。メールに記載の初期パスワードで「Pocket ＞ ログイン」からご利用ください（数分で届かない場合は迷惑メールもご確認ください）。</span>' +
          '</div>' +
          '<button type="button" class="agBtn agPocketLoginBtn" id="pocketApplyDone" style="margin:0">閉じる</button>';
        const done = document.getElementById("pocketApplyDone"); if (done) done.addEventListener("click", close);
        return;
      }
      msg.style.color = "#8A3A2E"; msg.textContent = (d && d.error) || "送信に失敗しました。時間をおいて再度お試しください。";
    } catch (e) {
      msg.style.color = "#8A3A2E"; msg.textContent = "通信に失敗しました: " + (e.message || e);
    }
    send.disabled = false; send.textContent = t0;
  });
}
/* デモ用のAI固定回答。プロンプト内容から諸元/修理/会話を判定して返す(ネットワーク未使用) */
function demoAnswer(prompt) {
  const p = String(prompt || "");
  let text;
  // 原因候補の「点検手引書」(buildInspectManualPrompt)。P0401サンプルの3候補には本番と同じ見出し構成の例を返す。
  // 諸元の判定(下の「諸元」)より先に見る: 手引書の指示文にも車両の諸元が混ざることがあるため。
  const guideCause = /点検手引書を作成する/.test(p) ? ((/^疑う原因: (.+)$/m.exec(p) || [])[1] || "") : "";
  const demoGuide = guideCause
    ? (/クーラー/.test(guideCause) ? DEMO_GUIDE_EGR.cooler
      : /作動不良|固着|追従/.test(guideCause) ? DEMO_GUIDE_EGR.valve
      : /カーボン|通路/.test(guideCause) ? DEMO_GUIDE_EGR.carbon : "")
    : "";
  if (demoGuide) {
    text = demoGuide;
  } else if (/"isWork"/.test(p) || (/修理|作業/.test(p) && /JSON/.test(p) && !/■原因候補/.test(p))) {
    text = JSON.stringify(DEMO_REPAIR);
  } else if (/"specs"|メンテナンス諸元|諸元/.test(p)) {
    text = JSON.stringify({ model: "ダイハツ ハイゼットカーゴ", maker: "daihatsu", specs: DEMO_SPECS, faults: DEMO_FAULTS, recalls: DEMO_RECALLS });
  } else if (/■原因候補/.test(p) && /P0401/i.test(p)) {
    // 体験ガイドの例(P0401)には、本番と同じ形式の回答例を返す。「案内文だけ」だと一番の売りが伝わらない。
    // 内容は内蔵の db/dtc.json(P0401) と db/guides.json(EGR系統点検の手引き) に書いてある範囲でまとめたもの。
    text = DEMO_DIAG_P0401;
  } else {
    text = (window.APP_LANG === "en")
      ? "(Demo sample answer) Thanks for your question. In the full version, Mecha AI tailors specific maintenance advice, cause isolation, required tools and tightening torque to the scanned vehicle's model, engine and year. Let's check the inspection points one by one."
      : "（デモ用サンプル回答）デモで回答例を用意しているのは、診断の「P0401」と修理の「ブレーキパッド交換」です。本契約版では、どんな症状・コード・作業名でも、読み込んだ車両の型式・原動機・年式に合わせてメカ君AIが原因の切り分け・必要な工具・締付トルクまで回答します。";
  }
  return Promise.resolve({ text, truncated: false, model: "demo" });
}
const DEMO_DIAG_P0401 = [
  "（デモ用のサンプル回答です）",
  "",
  "■原因候補（可能性が高い順）",
  "1. EGRバルブ・通路のカーボン詰まり",
  "理由: P0401はEGR流量不足。煤が堆積して通路が狭くなり、指示どおりの量が流れないのが一番多いパターンです。",
  "切り分け: EGRバルブを取り外し、バルブ・ポート・EGRクーラー入口のカーボン堆積を目視で確認。堆積していれば清掃する。",
  "改善の見込み: 高い（清掃で解消することが多い）",
  "2. EGRバルブの作動不良（固着・追従不良）",
  "理由: バルブが張り付いて開かないと、通路がきれいでも流量が出ません。",
  "切り分け: 診断機で目標開度と実開度を比較し、アクティブテストで全閉⇔全開に動かして作動音と開度の追従を確認。全閉時に実開度0%へ戻るかも見る。",
  "改善の見込み: 高い（固着が酷ければバルブ交換で解消することが多い）",
  "3. EGRクーラーの詰まり",
  "理由: クーラー内部に煤が詰まると、バルブが正常に開いても流量が不足します。",
  "切り分け: クーラーの入口と出口の温度差を確認する。差が小さければ詰まりを疑う。",
  "改善の見込み: 中程度（清掃や交換の後も、煤の出やすい使い方が続くと再発することがある）",
  "",
  "■最初の1手",
  "診断機でEGRバルブの目標開度と実開度を比べるところから。ズレや張り付きがあればバルブ側、追従していれば通路・クーラーの詰まりへ進みます。組付け後は学習値をリセットし、暖機して再発を確認してください。"
].join("\n");
/* デモ用の点検手引書(上のP0401サンプルの3候補ぶん)。見出し構成は本番(buildInspectManualPrompt)と同じ。
   内容は内蔵の db/guides.json「EGR系統点検の手引き」に書いてある範囲だけ。数値は足していない。 */
const DEMO_GUIDE_NOTE = "（デモ用のサンプルです。本契約版では車両と症状に合わせてAIが作成します）";
const DEMO_GUIDE_EGR = {
  carbon: [
    "■準備する物",
    "カーボン除去剤",
    "スクレーパー",
    "ガスケット新品",
    "■点検手順",
    "1. EGRバルブを取り外す",
    "2. バルブ・ポート・EGRクーラー入口のカーボン堆積を点検する",
    "3. 堆積があれば清掃する",
    "4. 新品のガスケットで組み付ける",
    "5. 学習値をリセットし、暖機して再発を確認する",
    "■判定の目安",
    "バルブや通路に煤が堆積して狭くなっていれば、この原因",
    "清掃後、全閉時に実開度0%に戻れば正常",
    "■この原因だった場合の対処",
    "バルブ・通路の清掃。固着が酷ければEGRバルブを交換",
    "■注意",
    "ガスケットは必ず新品に（排気漏れは誤検出の元）",
    "EGRクーラーは冷却水が通る。外す前に冷却水を抜くか配管をクランプ",
    DEMO_GUIDE_NOTE
  ].join("\n"),
  valve: [
    "■準備する物",
    "診断機（アクティブテスト）",
    "ガスケット新品",
    "■点検手順",
    "1. 診断機でEGRバルブの「目標開度」と「実開度」を比較する",
    "2. アクティブテストでバルブを全閉⇔全開に動かす",
    "3. 作動音と開度の追従を確認する",
    "4. 追従しない・異音がする場合はバルブを取り外す",
    "5. カーボン堆積を点検し、清掃する",
    "■判定の目安",
    "全閉時に実開度0%に戻れば正常",
    "清掃後も開度ズレが残れば、ポジションセンサ・モーター不良",
    "■この原因だった場合の対処",
    "固着が酷い、または清掃後もズレが残る場合はEGRバルブを交換",
    "■注意",
    "ガスケットは必ず新品に（排気漏れは誤検出の元）",
    DEMO_GUIDE_NOTE
  ].join("\n"),
  cooler: [
    "■準備する物",
    "カーボン除去剤",
    "ガスケット新品",
    "■点検手順",
    "1. EGRクーラーの入口と出口の温度差を確認する",
    "2. 差が小さければ、冷却水を抜くか配管をクランプする",
    "3. EGRクーラーを取り外す",
    "4. 入口のカーボン堆積を点検し、清掃する",
    "5. 組付け後、学習値をリセットし、暖機して再発を確認する",
    "■判定の目安",
    "入口と出口の温度差が小さければ、詰まりを疑う",
    "■この原因だった場合の対処",
    "EGRクーラーの清掃。固着が酷ければ交換",
    "■注意",
    "EGRクーラーは冷却水が通る。外す前に冷却水を抜くか配管をクランプ",
    "ガスケットは必ず新品に（排気漏れは誤検出の元）",
    DEMO_GUIDE_NOTE
  ].join("\n")
};
function showDemoBanner() {
  if (document.getElementById("demoBanner")) return;
  const b = document.createElement("div"); b.id = "demoBanner";
  // スマホ幅では短い文(demoShort)だけ出して帯を1行に収める(style.css)。
  b.innerHTML = '<span class="demoTxt"><span class="demoLong">🎬 これは<b>無料デモ</b>です（ログイン不要・サンプルデータ）。本契約で全機能・自社データが使えます。</span>' +
    '<span class="demoShort">🎬 <b>無料デモ</b>（サンプル）</span></span>' +
    '<span class="demoBtns"><a class="demoCta" href="mailto:ai@reply.mechanoai-cablueie.com?subject=' + encodeURIComponent("MECHANO-AI Works の申込・相談") + '">申込・相談</a>' +
    '<button type="button" id="demoExit" class="demoExit">デモ終了</button></span>';
  document.body.appendChild(b);
  document.body.classList.add("hasDemoBanner");
  // 帯の実際の高さを --demoH に入れ、下タブ・トースト・ガイドをその分だけ上げる(帯が下タブを覆わないように)
  const syncH = () => { try { document.documentElement.style.setProperty("--demoH", b.offsetHeight + "px"); } catch (e) {} };
  syncH(); window.addEventListener("resize", syncH); setTimeout(syncH, 400);
  const ex = document.getElementById("demoExit");
  if (ex) ex.addEventListener("click", () => { try { sessionStorage.removeItem("ss_demo"); } catch (e) {} location.href = location.pathname; });
}
/* デモ(体験ガイド)はこの端末の中だけで完結させる。
   会社にログイン中の端末でデモを開いても、サンプル車両が社内へ同期されない(入庫の通知が飛ばない)ようにする。 */
function sealDemoFromCloud() {
  const seal = () => {
    const C = window.Cloud;
    if (!C || C.__demoSealed) return !!(C && C.__demoSealed);
    C.__demoSealed = true;
    ["pushRecord", "updateRecordFields", "deleteRecord", "pushVehicle", "deleteVehicle", "pushAll"].forEach(k => {
      if (typeof C[k] === "function") C[k] = function () { return Promise.resolve(); };
    });
    return true;
  };
  if (seal()) return;
  let n = 0;   // cloud.js の読み込みが後になる場合に備えて少しの間リトライ
  const t = setInterval(() => { if (seal() || ++n > 25) clearInterval(t); }, 200);
}
function startDemo() {
  try { sessionStorage.setItem("ss_demo", "1"); } catch (e) {}
  sealDemoFromCloud();
  document.body.classList.add("demoMode");
  // デモはPocket(個人版)として見せる。getAppMode()だけでなく画面側(personalMode)も切り替える
  // ※これが無いと、事務用モード・入庫の通知など法人版だけの項目がデモに出てしまう
  try { applyAppMode(); } catch (e) {}
  showDemoBanner();
  // サンプル車両の諸元・故障を端末に記憶させ、AIを呼ばずにメンテ/診断へ表示
  try { setLearned(vehicleKey(DEMO_VEHICLE), { model: "ダイハツ ハイゼットカーゴ", maker: "daihatsu", specs: DEMO_SPECS, faults: DEMO_FAULTS, recalls: DEMO_RECALLS, specDone: true }); } catch (e) {}
  try { showResult(Object.assign({}, DEMO_VEHICLE), {}); } catch (e) {}
  try { renderHomeIntake(); } catch (e) {}   // 車両を表示中はホームの入庫状況を畳む(ホームに戻った時だけ出す)
  // ★URL(?demo=1)経由でもログインゲートを確実に解除(でないとゲートが前面に残り体験ガイドが操作できない)
  try { if (typeof refreshAuthGate === "function") refreshAuthGate(); } catch (e) {}
  // ★デモUIが整ってから体験ガイドを確実に開始。デモを開いたら毎回自動で走らせる(force=true)。
  try { setTimeout(function () { if (window.mechaStartTour) window.mechaStartTour(true); }, 900); } catch (e) {}
}
(function initDemo() {
  let on = false;
  try { on = new URLSearchParams(location.search).get("demo") === "1" || sessionStorage.getItem("ss_demo") === "1"; } catch (e) {}
  if (!on) return;
  const go = () => setTimeout(startDemo, 350);
  if (document.readyState === "complete") go();
  else window.addEventListener("load", go);
})();
/* Pocket決済(Stripe Checkout)からの戻り。?pocket=success で登録完了メッセージ、cancel で軽い案内。 */
(function initPocketReturn() {
  let p = ""; try { p = new URLSearchParams(location.search).get("pocket") || ""; } catch (e) { return; }
  if (!p) return;
  try { history.replaceState(null, "", location.pathname); } catch (e) {}
  // 満了案内メール(trialMailer)の「ご登録」リンク。この時点ではまだ未ログインのことが多いので、
  // 希望だけ覚えておき、updatePocketTrialBanner がログイン後に料金プランの画面を開く。
  if (p === "join") { _pocketJoinWanted = true; return; }
  // 整備メモ・デモの「個人で使う(7日間無料)」から来た人。ログイン画面が出たら(=未ログインと確定したら)
  // Pocket側のパネルに合わせ、そのまま無料登録のフォームを開く。ログイン済みの人には何もしない。
  if (p === "start") {
    let n = 0;
    const t = setInterval(() => {
      const g = document.getElementById("authGate");
      if (!g || g.classList.contains("hidden")) { if (++n > 40) clearInterval(t); return; }
      clearInterval(t);
      const panels = g.querySelector(".agPanels");
      if (panels) { try { panels.scrollTo({ left: panels.clientWidth, behavior: "auto" }); } catch (e) {} }
      try { openPocketApply(); } catch (e) {}
    }, 250);
    return;
  }
  setTimeout(() => {
    if (p === "success") {
      alert("✓ ご登録ありがとうございます。月額プランが有効になりました。反映まで数十秒かかる場合があります。");
      try { const b = document.getElementById("pwBanner"); if (b) b.remove(); const ov = document.getElementById("pocketPayOv"); if (ov) ov.remove(); } catch (e) {}
    } else if (p === "cancel") {
      alert("登録はキャンセルされました。いつでも設定タブや残日数バナーから登録できます。");
    }
  }, 600);
})();

/* 起動時にも「メカ君に教える」を用意しておく(どの入り口から診断・修理へ入っても出るように) */
try { setTimeout(() => { try { renderTeachCards(); } catch (e) {} }, 300); } catch (e) {}


/* ===== 認証工場ではない店(整備は外注)向け ==========================
   診断結果に出てくる作業を db/tokutei.json(道路運送車両法施行規則 第3条)で
   照合し、認証が要るものだけを結果の上に出す。判定は lib/triage.js。
   画面はCSSで隠すだけで消していないので、スイッチを戻せば元に戻る。 */
function noCert() { try { return localStorage.getItem("ss_nocert") === "1"; } catch (e) { return false; } }

let TOKUTEI = null;
function loadTokutei() {
  if (TOKUTEI) return Promise.resolve(TOKUTEI);
  return fetch("db/tokutei.json").then(r => r.json()).then(j => (TOKUTEI = j)).catch(() => null);
}
function tgEsc(x) { return String(x == null ? "" : x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

/* 結果の文章ぜんぶを見て、認証が要る作業を拾う。「自分でできる」は出さない(多すぎて埋もれるため) */
function renderTriagePanel() {
  const box = $("triagePanel"); if (!box) return;
  const src = $("diagResults"), text = src ? (src.textContent || "") : "";
  if (!noCert() || !TOKUTEI || !window.TRIAGE || !text.trim()) { box.innerHTML = ""; toggle("triagePanel", false); return; }
  let hits = [];
  try { hits = window.TRIAGE.scan(text, TOKUTEI).filter(r => r.kind !== "jibun"); } catch (e) { hits = []; }
  box.innerHTML = hits.length
    ? '<div class="tgHd">この中に、自社ではできない作業があります</div>' + hits.map(r =>
        '<div class="tgRow ' + tgEsc(r.kind) + '"><b>' + tgEsc(r.word) + '</b>' +
        '<span class="tgTag">' + tgEsc(r.head) + '</span>' +
        '<span class="tgWhy">' + tgEsc(r.why) + '</span></div>').join("")
    : '<div class="tgOk">この中に、認証が要る作業は出ていません。</div>';
  toggle("triagePanel", true);
}
function applyNoCert() {
  const on = noCert();
  document.body.classList.toggle("noCert", on);
  try { syncSettingSwitches(); } catch (e) {}
  if (!on) { try { renderTriagePanel(); } catch (e) {} return; }
  loadTokutei().then(() => { try { renderTriagePanel(); } catch (e) {} });
}
(function initNoCert() {
  const sw = $("swNoCert");
  if (sw) sw.addEventListener("click", () => {
    try { localStorage.setItem("ss_nocert", noCert() ? "0" : "1"); } catch (e) {}
    applyNoCert();
  });
  // 診断結果はAIの回答も含めて何度も書き換わるので、書き換わるたびに拾い直す
  const box = $("diagResults");
  if (box && window.MutationObserver) {
    new MutationObserver(() => { try { renderTriagePanel(); } catch (e) {} })
      .observe(box, { childList: true, subtree: true, characterData: true });
  }
  try { applyNoCert(); } catch (e) {}
})();

/* カルテ画面は出さないので「申し送り」だけは車両画面で書けるようにする。
   保存先はカルテと同じ(next だけ入ったカルテ1件)。作業・部品・メモが空なので
   karteAiSortFields はAIを呼ばずに素通りする＝原価も待ち時間も増えない。
   表示は既存の renderHandover(vhHandover)がそのまま使える。 */
(function initHandoverQuick() {
  const btn = $("btnHoSave"); if (!btn) return;
  btn.addEventListener("click", async () => {
    const t = $("hoText"), st = $("hoStaff");
    const next = t ? t.value.trim() : "";
    if (!next) { try { uiAlert("申し送りの内容を書いてください。"); } catch (e) {} return; }
    const car = (typeof current !== "undefined") ? current : null;
    if (!car || !vehicleKey(car)) { try { uiAlert("先に車両を読み込んでください。"); } catch (e) {} return; }
    btn.disabled = true;
    try {
      await saveKarteSmart({
        id: "k" + Date.now() + Math.floor(Math.random() * 1000),
        date: new Date().toISOString().slice(0, 10), odo: null,
        work: "", parts: "", cost: null, staff: st ? st.value.trim() : "",
        note: "", next: next, nextAt: null, nextBy: "",
        items: [], rate: null, jobs: [], photos: [], at: new Date().toISOString(),
      });
      if (t) t.value = "";
      try { renderHandover(); } catch (e) {}
    } catch (e) { try { uiAlert("保存できませんでした。"); } catch (e2) {} }
    finally { btn.disabled = false; }
  });
})();

/* ===== 次回の定期点検日(車両ごと。2026-12-05〜) =====
   台数を持つ店(レンタカー等)が、車両一覧の「点検が近い」で次に点検する車を拾えるようにする。
   空欄に戻したときは "" を残す(null だと重複統合で古い日付が戻るため。使用者名と同じ扱い)。 */
function fillNextInsp() {
  const el = $("rNextInsp"); if (!el) return;
  const t = (current && vehicleKey(current)) ? findHistEntry(getHistory(), current) : null;
  el.value = (t && t.nextInsp) || "";
  // ナンバーと原動機型式(軽か)から点検の間隔を出し、そのボタンだけ目立たせる(説明は出さない)
  const ms = (window.TENKEN && current) ? TENKEN.months(current.plate, current.engine) : [];
  document.querySelectorAll(".inspAdd").forEach(b => b.classList.toggle("rec", ms.includes(+b.dataset.m)));
}
/* base から m か月後(YYYY-MM-DD)。月末は丸める(8/31の6か月後は2/28か2/29。3/3にしない) */
function addMonthsYMD(base, m) {
  const d = new Date(base.getFullYear(), base.getMonth() + m + 1, 0);
  d.setDate(Math.min(base.getDate(), d.getDate()));
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
(function initNextInsp() {
  const el = $("rNextInsp"); if (!el) return;
  // 3・6・12か月: 今日を点検日として次回の日付を入れる(手で直してもよい)。24か月点検は12か月点検の1年後なので「12か月後」で足りる
  document.querySelectorAll(".inspAdd").forEach(b => b.addEventListener("click", () => {
    if (!current || !vehicleKey(current)) return;
    el.value = addMonthsYMD(new Date(), +b.dataset.m);
    el.dispatchEvent(new Event("change"));
  }));
  el.addEventListener("change", () => {
    if (!current || !vehicleKey(current)) return;
    if (!findHistEntry(getHistory(), current)) addHistory(current);
    const hist = getHistory(), t = findHistEntry(hist, current);
    if (!t) { uiAlert("保存できませんでした。"); return; }
    t.nextInsp = el.value || ""; t.updatedAt = Date.now();
    localStorage.setItem(LS.hist, JSON.stringify(hist));
    renderHistory();
    if (window.Cloud) window.Cloud.pushRecord(t);   // 社内共有へ
  });
})();
