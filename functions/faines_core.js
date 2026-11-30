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

module.exports = { BASE, UA, maskId, saveCred, readCred, statusOf, clearCred, noteResult, login, loginForTenant, cookieHeader, addCookies };
