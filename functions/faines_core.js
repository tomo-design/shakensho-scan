/* ===== FAINES(日整連 整備情報システム)連携の中身 ==============================
   各店舗が自分のFAINESのID・パスワードを設定画面に登録すると、サーバーがその店舗の
   資格でFAINESにログインする。配線図・整備要領書・トルクの確認に使う。

   ★取り扱いの約束(ここを崩さない)
     ・保存先は fainesCreds/{tid}。firestore.rules でクライアントからは一切読めない。
       読み書きできるのは Admin SDK(=このサーバー)だけ。同じ店舗のメンバーにも見えない。
     ・AES-256-GCMで暗号化して保存する。鍵は functions/.env の FAINES_KEY。
       リポジトリは公開なので、鍵は絶対にコードへ書かない。
     ・パスワードは画面へ返さない。ログにも出さない。返すのは「登録済みか」だけ。
     ・ログインはDrupal 7の素のフォーム送信(name/pass/form_build_id/form_id/op)。
       送信前の加工は無い(faines_user_login.jsは保存済みIDの復元だけ)ので素のPOSTで足りる。
     ・失敗が続くとFAINES側(Drupalのflood制御)で一時的に入れなくなる。
       テストを連打させない。画面側でも間隔をあける。

   このファイルは Firebase の関数として公開しない(module.exportsが関数化されるため、
   公開する入口は faines.js だけに置く)。 */
"use strict";
const crypto = require("crypto");
const admin = require("firebase-admin");

const BASE = "https://faines.jaspa.or.jp/enduser";
// 実在のブラウザとして扱われる必要があるため一般的なUAを送る。店舗名・メールなどは一切載せない。
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const COL = "fainesCreds";

/* ---- 暗号化(AES-256-GCM) ---- */
function keyBuf() {
  const k = String(process.env.FAINES_KEY || "");
  if (!k) throw new Error("FAINES_KEY が未設定です。");
  const b = Buffer.from(k, "base64");
  if (b.length !== 32) throw new Error("FAINES_KEY が不正です(32バイトのbase64が必要)。");
  return b;
}
function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", keyBuf(), iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}
function open(s) {
  const b = Buffer.from(String(s || ""), "base64");
  if (b.length < 29) throw new Error("保存されたFAINESの情報が壊れています。");
  const d = crypto.createDecipheriv("aes-256-gcm", keyBuf(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
}

/* ---- 保存・読み出し ---- */
// 画面に出す用のID伏せ字。先頭2文字だけ残す(本人が「どのIDを入れたか」を確かめられる程度)。
function maskId(id) {
  const s = String(id || "");
  if (s.length <= 2) return s ? s[0] + "*" : "";
  return s.slice(0, 2) + "*".repeat(Math.min(8, s.length - 2));
}
async function saveCred(tid, loginId, password, byUid) {
  await admin.firestore().collection(COL).doc(tid).set({
    enc: seal({ id: loginId, pass: password }),
    idMask: maskId(loginId),
    savedAt: Date.now(),
    savedBy: byUid || null,
  }, { merge: true });
}
async function readCred(tid) {
  const s = await admin.firestore().collection(COL).doc(tid).get();
  if (!s.exists) return null;
  const d = s.data() || {};
  if (!d.enc) return null;
  const v = open(d.enc);
  return { id: String(v.id || ""), pass: String(v.pass || ""), doc: d };
}
async function statusOf(tid) {
  const s = await admin.firestore().collection(COL).doc(tid).get();
  if (!s.exists) return { registered: false };
  const d = s.data() || {};
  return {
    registered: !!d.enc,
    idMask: d.idMask || "",
    savedAt: d.savedAt || null,
    lastOk: typeof d.lastOk === "boolean" ? d.lastOk : null,
    lastAt: d.lastAt || null,
    lastWhy: d.lastWhy || "",
    share: d.share === true,
  };
}
async function clearCred(tid) {
  await admin.firestore().collection(COL).doc(tid).delete();
}
// 接続結果の記録。失敗理由はFAINESが返した文面のみ。パスワードは絶対に書かない。
async function noteResult(tid, ok, why) {
  try {
    await admin.firestore().collection(COL).doc(tid).set({
      lastOk: !!ok, lastAt: Date.now(), lastWhy: ok ? "" : String(why || "").slice(0, 300),
    }, { merge: true });
  } catch (e) { /* 記録に失敗しても本処理は妨げない */ }
}

/* ---- メンバーの自動ログイン(会社ごとのスイッチ。既定はOFF) ----
   ONの会社では、メンバーがFAINESのリンクを押すと、そのスマホのブラウザからFAINESの
   ログインフォームを送ってページを開く(メンバーはIDを打たない)。
   ★そのためパスワードが一瞬メンバーのブラウザを通る(画面には出ないが開発者ツールなら読める)。
     だから既定はOFFで、ONにするのは代表管理者の判断。設定画面にもそう書いてある。
   手形はメンバー(uid)ごとに1つ、24時間で切れる。使うたびに「その会社の有効なメンバーか」
   「スイッチがONか」を確かめるので、メンバーを外す・スイッチを切ると、その場で使えなくなる。
   fainesTickets は firestore.rules に記述が無い=クライアントからは読み書きできない。 */
const TICKETS = "fainesTickets";
const TICKET_TTL = 24 * 3600 * 1000;
async function setShare(tid, on) {
  await admin.firestore().collection(COL).doc(tid).set({ share: !!on }, { merge: true });
}
async function ticketFor(uid, tid) {
  const ref = admin.firestore().collection(TICKETS).doc(uid);
  const s = await ref.get();
  const d = s.exists ? s.data() : null;
  // 残りが1時間以上ある手形はそのまま返す(スマホとPCで同じ人が使っても互いに無効にしない)
  if (d && d.tid === tid && d.exp - Date.now() > 3600 * 1000) {
    try { return { t: uid + "." + open(d.enc).t, exp: d.exp }; } catch (e) { /* 壊れていれば作り直す */ }
  }
  const t = crypto.randomBytes(24).toString("base64url");
  const exp = Date.now() + TICKET_TTL;
  await ref.set({ enc: seal({ t: t }), tid: tid, exp: exp });
  return { t: uid + "." + t, exp: exp };
}
/* 手形を確かめて、送るIDとパスワードを返す。使えないときは why(利用者に見せる文)だけ。 */
async function redeemTicket(ticket) {
  const s = String(ticket || "");
  const i = s.indexOf(".");
  const uid = i > 0 ? s.slice(0, i) : "", t = i > 0 ? s.slice(i + 1) : "";
  const expired = { why: "期限が切れました。メカノAIに戻って、もう一度リンクを押してください。" };
  if (!/^[\w-]{1,128}$/.test(uid) || !t) return expired;
  const db = admin.firestore();
  const ts = await db.collection(TICKETS).doc(uid).get();
  if (!ts.exists) return expired;
  const d = ts.data() || {};
  let want = "";
  try { want = String(open(d.enc).t || ""); } catch (e) { want = ""; }
  const a = Buffer.from(t), b = Buffer.from(want);
  if (!want || a.length !== b.length || !crypto.timingSafeEqual(a, b) || !(d.exp > Date.now())) return expired;
  const me = (await db.collection("users").doc(uid).get()).data();
  if (!me || me.active !== true || me.tenantId !== d.tid) return { why: "この会社のメンバーとして確認できませんでした。" };
  const c = await readCred(d.tid);
  if (!c || c.doc.share !== true) return { why: "代表管理者が「メンバーも自動でログイン」を切っています。" };
  // 通らないと分かっている情報で送らない(失敗が続くとFAINES側でそのスマホが止められる)
  if (c.doc.lastOk === false) return { why: "登録されているFAINESのログイン情報が通っていません。代表管理者に確認してください。" };
  return { id: c.id, pass: c.pass };
}

/* メンバーのブラウザでFAINESへ入って、そのページを開く小さなページ。
   ログイン中の人がログインフォームを送ると、Drupalは「アクセス拒否」を返す。だから
   ログインして間もない(=入ったまま)なら送らずに直接開く。Chrome系は別サイトからのPOSTに
   FAINESのCookieを付けない(付くのはCookieができて2分以内だけ)ので、2分半を過ぎたら毎回入り直せば確実。
   Safari等は付けるので、ログイン後8時間は直接開く。
   同じページを90秒以内に押し直した(=開けなかった)ときは、前回と逆のやり方で開く。 */
function handoffHtml(id, pass, dest) {
  const e = (x) => String(x).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const action = BASE + "/user/login?destination=" + encodeURIComponent(dest.replace(/^\/enduser\//, "")).replace(/%2F/g, "/");
  const direct = "https://faines.jaspa.or.jp" + dest;
  return '<!doctype html><html lang="ja"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">' +
    '<title>FAINESを開いています</title>' +
    '<body style="font:15px/1.7 system-ui,sans-serif;color:#333;padding:28px 20px">' +
    '<p>FAINESを開いています…</p>' +
    '<form id="f" method="post" accept-charset="UTF-8" action="' + e(action) + '">' +
    '<input type="hidden" name="name" value="' + e(id) + '">' +
    '<input type="hidden" name="pass" value="' + e(pass) + '">' +
    '<input type="hidden" name="form_id" value="user_login">' +
    '<input type="hidden" name="op" value="ログイン">' +
    '<noscript><button type="submit">FAINESを開く</button></noscript></form>' +
    '<script>(function(){var D=' + JSON.stringify(direct).replace(/</g, "\\u003c") + ',K="fgIn",now=Date.now(),ua=navigator.userAgent;' +
    'var lax=/Chrome\\/\\d/.test(ua)&&!/CriOS|FxiOS/.test(ua),s={};' +
    'try{s=JSON.parse(localStorage.getItem(K)||"{}")||{}}catch(x){}' +
    'var fresh=!!s.login&&now-s.login<(lax?150000:28800000),retry=s.d===D&&now-(s.at||0)<90000,direct=retry?!s.direct:fresh;' +
    'try{localStorage.setItem(K,JSON.stringify({d:D,at:now,direct:direct,login:direct?(s.login||0):now}))}catch(x){}' +
    'if(direct)location.replace(D);else document.getElementById("f").submit();})();</script>';
}

/* ---- ログイン ---- */
function addCookies(jar, res) {
  let list = [];
  try { list = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : []; } catch (e) { list = []; }
  if (!list.length) { const one = res.headers.get("set-cookie"); if (one) list = [one]; }
  list.forEach((line) => {
    const kv = String(line).split(";")[0];
    const i = kv.indexOf("=");
    if (i > 0) jar[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  });
  return jar;
}
const cookieHeader = (jar) => Object.keys(jar).map((k) => k + "=" + jar[k]).join("; ");

/* FAINESへログインし、以後のページ取得に使うCookieを返す。
   成功: {ok:true, jar}  失敗: {ok:false, why:"理由"} */
async function login(loginId, password) {
  const jar = {};
  const g = await fetch(BASE + "/user/login", { headers: { "User-Agent": UA }, redirect: "manual" });
  addCookies(jar, g);
  const html = await g.text();
  const pick = (re, d) => { const m = html.match(re); return m ? m[1] : d; };
  const body = new URLSearchParams();
  body.set("name", loginId);
  body.set("pass", password);
  body.set("form_build_id", pick(/name="form_build_id"\s+value="([^"]*)"/, ""));
  body.set("form_id", pick(/name="form_id"\s+value="([^"]*)"/, "user_login"));
  body.set("op", pick(/id="edit-submit"[^>]*value="([^"]*)"/, "\u30ed\u30b0\u30a4\u30f3"));
  const p = await fetch(BASE + "/user/login", {
    method: "POST",
    redirect: "manual",
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "Cookie": cookieHeader(jar),
      "Referer": BASE + "/user/login",
    },
    body: body.toString(),
  });
  addCookies(jar, p);
  // Drupalは成功で302+セッションCookie、失敗は200でフォームごと返す
  const hasSess = Object.keys(jar).some((k) => /^S?SESS/.test(k));
  if (p.status >= 300 && p.status < 400 && hasSess) return { ok: true, jar: jar };
  let t = "";
  try { t = await p.text(); } catch (e) { t = ""; }
  let why = "";
  const em = t.match(/<div class="messages error[^"]*">([\s\S]*?)<\/div>/);
  if (em) why = em[1].replace(/<[^>]*>/g, " ").replace(/&[a-z]+;/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  if (!why && p.status >= 300 && p.status < 400) why = "\u30bb\u30c3\u30b7\u30e7\u30f3\u304c\u53d6\u5f97\u3067\u304d\u307e\u305b\u3093\u3067\u3057\u305f\u3002";
  return { ok: false, why: why || ("\u30ed\u30b0\u30a4\u30f3\u3067\u304d\u307e\u305b\u3093\u3067\u3057\u305f(HTTP " + p.status + ")") };
}

/* 店舗の登録情報でログインする。配線図・要領書の取得はこのjarを使って続ける。 */
async function loginForTenant(tid) {
  const c = await readCred(tid);
  if (!c) return { ok: false, why: "FAINESのログイン情報が未登録です。" };
  const r = await login(c.id, c.pass);
  await noteResult(tid, r.ok, r.why);
  return r;
}

/* ---- ログイン状態の使い回し ----
   取りに行くたびにログインし直すと、FAINES側のflood制御に触れるうえ遅い。
   関数インスタンスのメモリにだけ短時間持つ(Firestoreには置かない=漏れる面を増やさない)。
   インスタンスが入れ替われば消えるが、その時は入り直すだけなので困らない。 */
const SESS = new Map();              // tid -> { jar, at }
const SESS_TTL = 20 * 60 * 1000;     // 20分
async function sessionFor(tid, force) {
  const hit = SESS.get(tid);
  if (!force && hit && Date.now() - hit.at < SESS_TTL) return hit.jar;
  const r = await loginForTenant(tid);
  if (!r.ok) { SESS.delete(tid); const e = new Error(r.why || "FAINESにログインできません。"); e.faines = true; throw e; }
  SESS.set(tid, { jar: r.jar, at: Date.now() });
  return r.jar;
}

/* 取りに行ってよいのは faines.jaspa.or.jp の /enduser/ 配下だけ。
   外部のURLを渡されてサーバーから叩かせない(踏み台にさせない)ための制限。 */
function safePath(path) {
  let p = String(path || "").trim();
  if (!p) throw new Error("パスがありません。");
  if (p.indexOf("://") >= 0) {
    if (p.indexOf("https://faines.jaspa.or.jp/") !== 0) throw new Error("FAINES以外は取得できません。");
    p = p.slice("https://faines.jaspa.or.jp".length);
  }
  if (p[0] !== "/") p = "/" + p;
  if (p.indexOf("..") >= 0) throw new Error("取得できないパスです。");
  if (p.indexOf("/enduser/") !== 0) throw new Error("/enduser/ 配下のみ取得できます。");
  return p;
}

/* FAINESのページを取る。postを渡せばフォーム送信。
   セッション切れでログイン画面へ飛ばされたら、一度だけ入り直して取り直す。 */
async function fetchPath(tid, path, post) {
  let p = safePath(path);
  const go = async (jar, path2) => {
    const init = {
      headers: { "User-Agent": UA, "Cookie": cookieHeader(jar), "Referer": "https://faines.jaspa.or.jp" + p },
      redirect: "manual",
    };
    if (post) {
      init.method = "POST";
      init.headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
      init.body = (typeof post === "string") ? post : new URLSearchParams(post).toString();
    }
    return fetch("https://faines.jaspa.or.jp" + path2, init);
  };
  let jar = await sessionFor(tid);
  let res = await go(jar, p);
  let redirected = false;
  // 転送を自分でたどる(最大4回)。ログイン画面へ落ちたら入り直す。
  for (let i = 0; i < 4; i++) {
    if (res.status < 300 || res.status >= 400) break;
    const loc = res.headers.get("location") || "";
    if (!loc) break;
    addCookies(jar, res);
    let next = loc;
    if (next.indexOf("://") >= 0) {
      if (next.indexOf("https://faines.jaspa.or.jp") !== 0) break;
      next = next.slice("https://faines.jaspa.or.jp".length);
    }
    if (/\/user\/login/.test(next)) {
      if (redirected) break;              // 入り直しても落ちる → あきらめて結果を返す
      redirected = true;
      jar = await sessionFor(tid, true);
      res = await go(jar, p);
      continue;
    }
    p = next;
    res = await go(jar, p);
  }
  addCookies(jar, res);
  return { res: res, path: p };
}

/* 応答を文字として読む。FAINESの中身は Shift_JIS のページが多い。
   Content-Type に charset が無いときは、先頭の meta から拾う。 */
async function readText(res) {
  const buf = Buffer.from(await res.arrayBuffer());
  let cs = ((res.headers.get("content-type") || "").match(/charset=["']?([\w-]+)/i) || [, ""])[1].toLowerCase();
  if (!cs) {
    const head = buf.subarray(0, 4096).toString("latin1");
    cs = (((head.match(/charset=["']?([\w-]+)/i) || [, ""])[1]) || "").toLowerCase();
  }
  if (!cs || cs === "utf8") cs = "utf-8";
  if (cs === "sjis" || cs === "x-sjis" || cs === "ms_kanji") cs = "shift_jis";
  try { return { text: new TextDecoder(cs).decode(buf), charset: cs }; }
  catch (e) { return { text: buf.toString("utf8"), charset: "utf-8(" + cs + "は読めず)" }; }
}

/* ページを取って「形」にして返す。
   FAINESは メーカー→車種→型式→年式 と選んでいく作りなので、
   フォームの項目名と選択肢、リンクの行き先が分かれば、あとは組み立てられる。
   PDFや画像は中身を返さない(大きいだけで形は分からない)。種類と大きさだけ。 */
async function lookAt(tid, path, post, textLimit, opt) {
  opt = opt || {};
  const r = await fetchPath(tid, path, post);
  const ct = r.res.headers.get("content-type") || "";
  const out = { ok: true, status: r.res.status, path: r.path, contentType: ct };
  if (!/text\/html|text\/plain|json/i.test(ct)) {
    const buf = Buffer.from(await r.res.arrayBuffer());
    out.bytes = buf.length;
    out.head = buf.subarray(0, 8).toString("hex");   // %PDF などの先頭の目印
    const cd = r.res.headers.get("content-disposition") || "";
    if (cd) out.fileName = cd;
    return out;
  }
  const rt = await readText(r.res);
  const html = rt.text;
  out.charset = rt.charset;
  const m0 = html.match(/<title>([\s\S]*?)<\/title>/i);
  out.title = m0 ? m0[1].trim() : "";
  const body = (html.match(/<body[\s\S]*?>([\s\S]*)<\/body>/i) || [, html])[1] || "";
  out.text = body
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
    .slice(0, Number(textLimit) || 9000);
  const links = [];
  const re = /<a\b[^>]*\shref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  // 一覧ページは1ページに200件近く並ぶ(例 サービス・データ いすゞ=186件)ので上限は広めに取る
  while ((m = re.exec(html)) && links.length < 800) {
    const hf = m[1];
    if (/^(javascript:|#|mailto:)/i.test(hf)) continue;
    if (hf.indexOf("://") >= 0 && hf.indexOf("https://faines.jaspa.or.jp") !== 0) continue;
    links.push({ href: hf, text: m[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) });
  }
  out.links = links;
  const forms = [];
  const fre = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  while ((m = fre.exec(html)) && forms.length < 10) {
    const attr = m[1], inner = m[2];
    const at = (n) => { const x = attr.match(new RegExp(n + '="([^"]*)"', "i")); return x ? x[1] : ""; };
    const fields = [];
    const ire = /<(input|select|textarea|button)\b([^>]*)>/gi;
    let im;
    while ((im = ire.exec(inner)) && fields.length < 60) {
      const a2 = im[2];
      const nm = (a2.match(/(?:^|\s)name=["']([^"']*)["']/i) || [, ""])[1];   // list_name= に当てないよう前に空白
      if (!nm) continue;
      const ty = (a2.match(/(?:^|\s)type=["']([^"']*)["']/i) || [, im[1]])[1];
      const f = { name: nm, type: ty };
      if (/password/i.test(ty)) f.value = "(省略)";
      else { const v = (a2.match(/(?:^|\s)value=["']([^"']*)["']/i) || [, ""])[1]; if (v) f.value = v.slice(0, 60); }
      fields.push(f);
    }
    forms.push({ action: at("action"), method: (at("method") || "get").toLowerCase(), id: at("id"), fields: fields });
  }
  out.forms = forms;
  const sels = [];
  const sre = /<(?:select|datalist)\b([^>]*)>([\s\S]*?)<\/(?:select|datalist)>/gi;
  while ((m = sre.exec(html)) && sels.length < 12) {
    const nm = (m[1].match(/(?:^|\s)name=["']([^"']*)["']/i) || [, ""])[1] ||
               ("#" + ((m[1].match(/(?:^|\s)id=["']([^"']*)["']/i) || [, ""])[1]));   // 一覧はidで引く(maker_list 等)
    const opts = [];
    const ore = /<option\b[^>]*\svalue=["']([^"']*)["'][^>]*>([\s\S]*?)<\/option>/gi;
    let om;
    while ((om = ore.exec(m[2])) && opts.length < 40) opts.push({ v: om[1], t: om[2].replace(/<[^>]*>/g, "").trim().slice(0, 40) });
    sels.push({ name: nm, options: opts });
  }
  out.selects = sels;
  /* 生のHTMLの一部。find(正規表現)を渡すと、当たった所の前後だけを切り出す。
     画面の作りを調べるときにだけ使う。 */
  if (opt.find) {
    try {
      const fre = new RegExp(opt.find, "gi");
      const hits = [];
      let fm;
      while ((fm = fre.exec(html)) && hits.length < 12) {
        const a0 = Math.max(0, fm.index - Number(opt.before || 200));
        hits.push(html.slice(a0, fm.index + Number(opt.after || 500)));
        if (fre.lastIndex === fm.index) fre.lastIndex++;
      }
      out.hits = hits;
    } catch (e) { out.hits = ["正規表現が不正: " + e.message]; }
  }
  if (opt.raw) out.raw = html.slice(0, Number(opt.raw) || 4000);
  out.htmlBytes = html.length;
  return out;
}

module.exports = { BASE, UA, maskId, saveCred, readCred, statusOf, clearCred, noteResult, setShare, ticketFor, redeemTicket, handoffHtml, login, loginForTenant, cookieHeader, addCookies, sessionFor, safePath, fetchPath, readText, lookAt };
