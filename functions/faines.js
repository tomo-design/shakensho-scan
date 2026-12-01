/* ===== FAINES連携の入口(HTTP関数) ============================================
   設定画面からの「登録 / 状態の確認 / 接続テスト / 削除」の4つ。
   中身(暗号化・ログイン)は faines_core.js。取り扱いの約束はそちらの先頭に書いた。

   このファイルの module.exports は Firebase の関数として公開されるので、
   関数以外(ヘルパー等)をここに足してはいけない。 */
"use strict";
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const core = require("./faines_core");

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
  return { uid: uid };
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

/* 登録されているかどうかだけ返す。パスワードは返さない。 */
exports.fainesStatus = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const tid = String((req.body || {}).tid || "").trim();
  const g = await gate(req, tid, false);
  if (g.err) return res.status(g.code).json({ error: g.err });
  try {
    return res.json({ ok: true, status: await core.statusOf(tid) });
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
    const r = await core.fetchPath(tid, b.path, b.post || null);
    const ct = r.res.headers.get("content-type") || "";
    const out = { ok: true, status: r.res.status, path: r.path, contentType: ct };
    if (!/text\/html|text\/plain|json/i.test(ct)) {
      // PDFや画像は中身を返さない(大きいだけで形は分からない)。種類と大きさだけ。
      const buf = Buffer.from(await r.res.arrayBuffer());
      out.bytes = buf.length;
      out.head = buf.subarray(0, 8).toString("hex");   // %PDF など先頭の目印
      return res.json(out);
    }
    const html = await r.res.text();
    const pick = (re) => { const m = html.match(re); return m ? m[1].trim() : ""; };
    out.title = pick(/<title>([\s\S]*?)<\/title>/i);
    // 本文(タグを外してつめる)
    const body = (html.match(/<body[\s\S]*?>([\s\S]*)<\/body>/i) || [, html])[1] || "";
    out.text = body
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
      .slice(0, Number(b.textLimit) || 9000);
    // リンク(/enduser/ 配下だけ)
    const links = [];
    const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html)) && links.length < 200) {
      const href = m[1];
      if (href.indexOf("/enduser/") !== 0) continue;
      const tx = m[2].replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      links.push({ href: href, text: tx.slice(0, 80) });
    }
    out.links = links;
    // フォーム(検索の項目を知るため)
    const forms = [];
    const fre = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
    while ((m = fre.exec(html)) && forms.length < 10) {
      const attr = m[1], inner = m[2];
      const at = (n) => { const x = attr.match(new RegExp(n + '="([^"]*)"', "i")); return x ? x[1] : ""; };
      const fields = [];
      const ire = /<(input|select|textarea)\b([^>]*)>/gi;
      let im;
      while ((im = ire.exec(inner)) && fields.length < 60) {
        const a2 = im[2];
        const nm = (a2.match(/name="([^"]*)"/i) || [, ""])[1];
        if (!nm) continue;
        const ty = (a2.match(/type="([^"]*)"/i) || [, im[1]])[1];
        const f = { name: nm, type: ty };
        if (/password/i.test(ty)) f.value = "(省略)";
        else { const v = (a2.match(/value="([^"]*)"/i) || [, ""])[1]; if (v) f.value = v.slice(0, 60); }
        fields.push(f);
      }
      forms.push({ action: at("action"), method: (at("method") || "get").toLowerCase(), id: at("id"), fields: fields });
    }
    out.forms = forms;
    // 選択肢(メーカー・車種などの絞り込みに使う)
    const sels = [];
    const sre = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
    while ((m = sre.exec(html)) && sels.length < 12) {
      const nm = (m[1].match(/name="([^"]*)"/i) || [, ""])[1];
      const opts = [];
      const ore = /<option\b[^>]*value="([^"]*)"[^>]*>([\s\S]*?)<\/option>/gi;
      let om;
      while ((om = ore.exec(m[2])) && opts.length < 40) {
        opts.push({ v: om[1], t: om[2].replace(/<[^>]*>/g, "").trim().slice(0, 40) });
      }
      sels.push({ name: nm, options: opts });
    }
    out.selects = sels;
    return res.json(out);
  } catch (e) {
    return res.status(e && e.faines ? 400 : 500).json({ error: (e && e.message) || String(e) });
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
