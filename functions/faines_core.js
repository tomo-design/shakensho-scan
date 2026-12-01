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

module.exports = { BASE, UA, maskId, saveCred, readCred, statusOf, clearCred, noteResult, login, loginForTenant, cookieHeader, addCookies, sessionFor, safePath, fetchPath };
