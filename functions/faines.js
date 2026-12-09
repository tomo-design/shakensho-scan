/* ===== FAINES連携の入口(HTTP関数) ============================================
   設定画面からの「登録 / 状態の確認 / 接続テスト / 削除」の4つ。
   中身(暗号化・ログイン)は faines_core.js。取り扱いの約束はそちらの先頭に書いた。

   このファイルの module.exports は Firebase の関数として公開されるので、
   関数以外(ヘルパー等)をここに足してはいけない。 */
"use strict";
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const core = require("./faines_core");
const find = require("./faines_find");

const REGION = "asia-northeast1";

function setCors(res) {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
}
async function uidFromReq(req) {
  const h = req.headers.authorization || "";
  const m = h.match(/^Bearer (.+)$/);
  if (!m) return null;
  try { return (await admin.auth().verifyIdToken(m[1])).uid; } catch (e) { return null; }
}
/* 呼び出し元の確認。needAdmin=true は代表管理者(admin)か運営(super)のみ。
   登録・削除・テストは代表管理者だけ。状態の確認は同じ店舗のメンバーでも可
   (「FAINESで調べる」を出すかどうかの判断に使うため)。 */
async function gate(req, tid, needAdmin) {
  const uid = await uidFromReq(req);
  if (!uid) return { err: "\u30ed\u30b0\u30a4\u30f3\u304c\u5fc5\u8981\u3067\u3059\u3002", code: 401 };
  if (!tid) return { err: "\u5e97\u8217\u304c\u7279\u5b9a\u3067\u304d\u307e\u305b\u3093\u3002", code: 400 };
  const me = (await admin.firestore().collection("users").doc(uid).get()).data();
  if (!me || me.active !== true) return { err: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093\u3002", code: 403 };
  const isSuper = me.role === "super";
  const same = me.tenantId === tid;
  const isAdmin = me.role === "admin" && same;
  if (needAdmin && !(isSuper || isAdmin)) return { err: "\u4ee3\u8868\u7ba1\u7406\u8005\u306e\u307f\u64cd\u4f5c\u3067\u304d\u307e\u3059\u3002", code: 403 };
  if (!needAdmin && !(isSuper || same)) return { err: "\u6a29\u9650\u304c\u3042\u308a\u307e\u305b\u3093\u3002", code: 403 };
  return { uid: uid, same: same };
}

/* ID・パスワードを登録する。そのまま一度ログインを試して結果も返す。
   ★受け取ったパスワードは暗号化して保存するだけ。応答にもログにも出さない。 */
exports.fainesSave = functions.region(REGION).runWith({ timeoutSeconds: 60, memory: "256MB" }).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const b = req.body || {};
  const tid = String(b.tid || "").trim();
  const g = await gate(req, tid, true);
  if (g.err) return res.status(g.code).json({ error: g.err });
  const loginId = String(b.loginId || "").trim();
  const password = String(b.password || "");
  if (!loginId || !password) return res.status(400).json({ error: "\u4f1a\u54e1\u756a\u53f7\u3068\u30d1\u30b9\u30ef\u30fc\u30c9\u3092\u5165\u529b\u3057\u3066\u304f\u3060\u3055\u3044\u3002" });
  if (loginId.length > 60 || password.length > 128) return res.status(400).json({ error: "\u5165\u529b\u304c\u9577\u3059\u304e\u307e\u3059\u3002" });
  try {
    await core.saveCred(tid, loginId, password, g.uid);
  } catch (e) {
    return res.status(500).json({ error: "\u4fdd\u5b58\u306b\u5931\u6557\u3057\u307e\u3057\u305f: " + (e.message || e) });
  }
  // 登録直後に1回だけ試す(連打はさせない。失敗が続くとFAINES側で一時的に止められる)
  let tested = null;
  try {
    const r = await core.login(loginId, password);
    await core.noteResult(tid, r.ok, r.why);
    tested = { ok: r.ok, why: r.ok ? "" : String(r.why || "") };
  } catch (e) {
    await core.noteResult(tid, false, e.message || String(e));
    tested = { ok: false, why: "\u63a5\u7d9a\u3092\u78ba\u304b\u3081\u3089\u308c\u307e\u305b\u3093\u3067\u3057\u305f: " + (e.message || e) };
  }
  const st = await core.statusOf(tid);
  return res.json({ ok: true, status: st, tested: tested });
});

/* 登録されているかどうかだけ返す。パスワードは返さない。
   「メンバーも自動でログイン」がONなら、その会社のメンバーには手形(fainesGo用)も渡す。
   運営(super)は他社の手形を受け取らない(同じ会社の人だけ)。 */
exports.fainesStatus = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const tid = String((req.body || {}).tid || "").trim();
  const g = await gate(req, tid, false);
  if (g.err) return res.status(g.code).json({ error: g.err });
  try {
    const st = await core.statusOf(tid);
    const ticket = (st.registered && st.share && g.same) ? await core.ticketFor(g.uid, tid) : null;
    return res.json({ ok: true, status: st, ticket: ticket });
  } catch (e) {
    return res.status(500).json({ error: "\u72b6\u614b\u306e\u53d6\u5f97\u306b\u5931\u6557: " + (e.message || e) });
  }
});

/* 保存済みの情報で実際にログインしてみる。 */
exports.fainesTest = functions.region(REGION).runWith({ timeoutSeconds: 60, memory: "256MB" }).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const tid = String((req.body || {}).tid || "").trim();
  const g = await gate(req, tid, true);
  if (g.err) return res.status(g.code).json({ error: g.err });
  try {
    const st0 = await core.statusOf(tid);
    if (!st0.registered) return res.status(400).json({ error: "FAINES\u306e\u30ed\u30b0\u30a4\u30f3\u60c5\u5831\u304c\u672a\u767b\u9332\u3067\u3059\u3002" });
    // 直前に試した直後の連打を防ぐ(FAINES側のflood制御に触らせない)
    if (st0.lastAt && Date.now() - st0.lastAt < 20000) {
      return res.status(429).json({ error: "\u9023\u7d9a\u3067\u8a66\u3059\u3068FAINES\u5074\u3067\u4e00\u6642\u7684\u306b\u5236\u9650\u3055\u308c\u307e\u3059\u300220\u79d2\u307b\u3069\u304a\u3044\u3066\u304b\u3089\u304a\u8a66\u3057\u304f\u3060\u3055\u3044\u3002" });
    }
    const r = await core.loginForTenant(tid);
    return res.json({ ok: !!r.ok, why: r.ok ? "" : String(r.why || ""), status: await core.statusOf(tid) });
  } catch (e) {
    return res.status(500).json({ error: "\u63a5\u7d9a\u30c6\u30b9\u30c8\u306b\u5931\u6557: " + (e.message || e) });
  }
});

/* FAINESのページを、その店舗の資格で取って中身の形を返す。
   メンテ諸元・手順書・トルクを作るために、まずFAINESの画面の作り
   (検索フォームの項目、メーカーや車種の選択肢、リンクの行き先)を知る必要がある。
   ★返すのは構造(題名・リンク・フォーム・選択肢)と本文の一部まで。
     取得できるのは faines.jaspa.or.jp の /enduser/ 配下だけに制限してある。 */
exports.fainesFetch = functions.region(REGION).runWith({ timeoutSeconds: 120, memory: "512MB" }).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const b = req.body || {};
  const tid = String(b.tid || "").trim();
  const g = await gate(req, tid, true);
  if (g.err) return res.status(g.code).json({ error: g.err });
  try {
    return res.json(await core.lookAt(tid, b.path, b.post || null, b.textLimit, b.opt));
  } catch (e) {
    return res.status(e && e.faines ? 400 : 500).json({ error: (e && e.message) || String(e) });
  }
});

/* この車に合うFAINESのページを言い当てて、標題とURLだけを返す。
   ★FAINESの中身(手順書・諸元・図)はアプリに取り込まない。連れて行くだけ。
     返すのはFAINESが付けている標題と、そのページのURLのみ。
   店舗のメンバー全員が使う(整備士が現場で開くもの)。 */
exports.fainesFind = functions.region(REGION).runWith({ timeoutSeconds: 120, memory: "512MB" }).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const b = req.body || {};
  const tid = String(b.tid || "").trim();
  const g = await gate(req, tid, false);
  if (g.err) return res.status(g.code).json({ error: g.err });
  const cut = (x, n) => String(x == null ? "" : x).trim().slice(0, n);
  try {
    const st = await core.statusOf(tid);
    if (!st.registered) return res.status(400).json({ error: "\u672a\u767b\u9332", needSetup: true });
    const out = await find.find(tid, {
      makerName: cut(b.makerName, 30),
      makerKey: cut(b.makerKey, 20),
      model: cut(b.model, 40),
      kata: cut(b.kata, 30),
      stamp: cut(b.stamp, 20),
      gas: cut(b.gas, 10),
      year: Number(b.year) || 0,
      kinds: Array.isArray(b.kinds) ? b.kinds.slice(0, 6).map((k) => cut(k, 12)) : null,
      loginBad: st.lastOk === false,
    });
    return res.json(out);
  } catch (e) {
    return res.status(e && e.faines ? 400 : 500).json({ error: (e && e.message) || String(e) });
  }
});

/* 整備マニュアルの中を言葉で探す。
   サービス・データに無い締付トルク(リアアクスルシャフト等)は、
   マニュアルの節まで入らないと出てこないため。
   ★返すのはFAINESが付けている見出しと、その節のURLだけ。 */
exports.fainesInManual = functions.region(REGION).runWith({ timeoutSeconds: 300, memory: "1GB" }).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const b = req.body || {};
  const tid = String(b.tid || "").trim();
  const g = await gate(req, tid, false);
  if (g.err) return res.status(g.code).json({ error: g.err });
  try {
    const st = await core.statusOf(tid);
    if (!st.registered) return res.status(400).json({ error: "\u672a\u767b\u9332", needSetup: true });
    return res.json(await find.searchInManual(tid, String(b.path || "").slice(0, 300), String(b.q || "").slice(0, 60)));
  } catch (e) {
    return res.status(e && e.faines ? 400 : 500).json({ error: (e && e.message) || String(e) });
  }
});

/* 「メンバーも自動でログイン」のスイッチ。代表管理者だけ。 */
exports.fainesShare = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const b = req.body || {};
  const tid = String(b.tid || "").trim();
  const g = await gate(req, tid, true);
  if (g.err) return res.status(g.code).json({ error: g.err });
  try {
    const st0 = await core.statusOf(tid);
    if (!st0.registered) return res.status(400).json({ error: "FAINESのログイン情報が未登録です。" });
    await core.setShare(tid, b.on === true);
    return res.json({ ok: true, status: await core.statusOf(tid) });
  } catch (e) {
    return res.status(500).json({ error: "切り替えに失敗: " + (e.message || e) });
  }
});

/* メンバーのスマホでFAINESを開く(ログインフォームを送ってそのページへ)。
   アプリからは手形(t)と開きたいページ(d)をフォームで送ってくる(URLに手形を残さない)。
   ★ここで返すページにはパスワードが入る。保存させない・他から埋め込ませない・送り先はFAINESだけ。 */
exports.fainesGo = functions.region(REGION).https.onRequest(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Robots-Tag", "noindex");
  res.set("X-Frame-Options", "DENY");
  res.set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action https://faines.jaspa.or.jp; frame-ancestors 'none'");
  const b = Object.assign({}, req.query || {}, req.body || {});
  const msg = (code, text, link) => res.status(code).type("html").send(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<body style="font:15px/1.7 system-ui,sans-serif;color:#333;padding:28px 20px"><p>' + text + '</p>' +
    (link ? '<p><a href="' + link + '">FAINESのログイン画面から開く</a></p>' : "") + '</body>');
  let dest;
  try { dest = core.safePath(String(b.d || "").slice(0, 600)); } catch (e) { return msg(400, "開けないページです。"); }
  const link = ("https://faines.jaspa.or.jp" + dest).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  try {
    const r = await core.redeemTicket(String(b.t || "").slice(0, 300));
    if (!r.id) return msg(403, r.why, link);
    return res.status(200).type("html").send(core.handoffHtml(r.id, r.pass, dest));
  } catch (e) {
    return msg(500, "FAINESを開けませんでした。", link);
  }
});

/* 登録を消す。 */
exports.fainesClear = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const tid = String((req.body || {}).tid || "").trim();
  const g = await gate(req, tid, true);
  if (g.err) return res.status(g.code).json({ error: g.err });
  try {
    await core.clearCred(tid);
    return res.json({ ok: true, status: { registered: false } });
  } catch (e) {
    return res.status(500).json({ error: "\u524a\u9664\u306b\u5931\u6557: " + (e.message || e) });
  }
});
