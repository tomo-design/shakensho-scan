/* メンバーの自動ログイン(手形とFAINESを開くページ)の自己確認。 node functions/faines_go.test.js で動く。
   Firestoreは偽物に差し替える(本物のFAINESにもデータベースにも触らない)。 */
const crypto = require("crypto");
const vm = require("vm");
const Module = require("module");

process.env.FAINES_KEY = crypto.randomBytes(32).toString("base64");

// firebase-admin の firestore() だけ偽物にする
const DB = {};
const fakeDb = {
  collection: (c) => ({
    doc: (id) => ({
      get: async () => ({ exists: !!(DB[c] && DB[c][id]), data: () => DB[c] && DB[c][id] }),
      set: async (v, opt) => { DB[c] = DB[c] || {}; DB[c][id] = (opt && opt.merge) ? Object.assign({}, DB[c][id], v) : v; },
      delete: async () => { if (DB[c]) delete DB[c][id]; },
    }),
  }),
};
const load = Module._load;
Module._load = function (req) {
  if (req === "firebase-admin") return { firestore: () => fakeDb, auth: () => ({}) };
  return load.apply(this, arguments);
};
const core = require("./faines_core");

let ng = 0;
function eq(got, want, label) {
  const ok = got === want;
  if (!ok) ng++;
  console.log((ok ? "  ok  " : "  NG  ") + label + "  → " + got + (ok ? "" : "  (期待 " + want + ")"));
}

(async () => {
  await core.saveCred("T1", "AB12345", 'p"a<ss&', "admin1");
  DB.users = { u1: { active: true, tenantId: "T1" }, u2: { active: false, tenantId: "T1" } };

  // スイッチOFFのままでは使えない
  const t0 = await core.ticketFor("u1", "T1");
  eq((await core.redeemTicket(t0.t)).why, "代表管理者が「メンバーも自動でログイン」を切っています。", "OFFなら開かない");
  eq((await core.statusOf("T1")).share, false, "既定はOFF");

  await core.setShare("T1", true);
  eq((await core.statusOf("T1")).share, true, "ONにできる");
  const t1 = await core.ticketFor("u1", "T1");
  eq(t1.t, t0.t, "残りがある手形は同じものを返す(スマホとPCで取り合わない)");
  const r = await core.redeemTicket(t1.t);
  eq(r.id + " / " + r.pass, 'AB12345 / p"a<ss&', "正しい手形ならIDとパスワード");

  eq((await core.redeemTicket(t1.t.slice(0, -1) + "x")).why.slice(0, 7), "期限が切れまし", "1文字違う手形は通さない");
  eq((await core.redeemTicket("")).why.slice(0, 7), "期限が切れまし", "空は通さない");
  eq((await core.redeemTicket("../x.y")).why.slice(0, 7), "期限が切れまし", "uidに変な文字は通さない");
  DB.fainesTickets.u1.exp = Date.now() - 1;
  eq((await core.redeemTicket(t1.t)).why.slice(0, 7), "期限が切れまし", "期限切れは通さない");
  const t2 = await core.ticketFor("u1", "T1");
  eq(t2.t !== t1.t, true, "期限切れなら新しい手形");

  const t3 = await core.ticketFor("u2", "T1");
  eq((await core.redeemTicket(t3.t)).why, "この会社のメンバーとして確認できませんでした。", "外されたメンバーは開けない");
  DB.users.u1.tenantId = "T2";
  eq((await core.redeemTicket(t2.t)).why, "この会社のメンバーとして確認できませんでした。", "別の会社に移った人は開けない");
  DB.users.u1.tenantId = "T1";
  await core.noteResult("T1", false, "x");
  eq((await core.redeemTicket(t2.t)).why.slice(0, 13), "登録されているFAINES", "ログインが通らない情報なら送らない");
  await core.noteResult("T1", true, "");
  eq(!!(await core.redeemTicket(t2.t)).id, true, "通るようになれば開ける");

  // FAINESを開くページ
  const dest = core.safePath("https://faines.jaspa.or.jp/enduser/contents/1?rid=0");
  const html = core.handoffHtml("AB12345", 'p"a<ss&', dest);
  eq(html.includes('action="https://faines.jaspa.or.jp/enduser/user/login?destination=contents/1%3Frid%3D0"'), true,
    "ログイン後の行き先はFAINES自身と同じ書き方");
  eq(html.includes('name="pass" value="p&quot;a&lt;ss&amp;"'), true, "パスワードの記号はエスケープ");
  let bad = false; try { core.safePath("https://evil.example/enduser/x"); } catch (e) { bad = true; }
  eq(bad, true, "FAINES以外のページは開かせない");

  // 「ログインして開く／直接開く」の切り替え
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const CH = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
  const SF = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  function run(ua, now, store, page) {
    const out = {};
    const src = page ? script.replace(/var D="[^"]*"/, 'var D="' + page + '"') : script;
    vm.runInNewContext(src, {
      navigator: { userAgent: ua }, Date: { now: () => now },
      localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
      location: { replace: () => { out.how = "直接"; } },
      document: { getElementById: () => ({ submit: () => { out.how = "ログイン"; } }) },
    });
    return out.how;
  }
  const T = 1.8e12;
  let S = {};
  eq(run(CH, T + 0, S), "ログイン", "Chrome 初めて → ログインして開く");
  eq(run(CH, T + 60000, S, "https://faines.jaspa.or.jp/enduser/other"), "直接", "Chrome 1分後に別のページ → 直接(入ったまま)");
  eq(run(CH, T + 400000, S, "https://faines.jaspa.or.jp/enduser/other2"), "ログイン", "Chrome 7分後 → ログインし直す(POSTにCookieが付かない)");
  S = {};
  eq(run(SF, T + 0, S), "ログイン", "Safari 初めて → ログインして開く");
  eq(run(SF, T + 3600000, S, "https://faines.jaspa.or.jp/enduser/other"), "直接", "Safari 1時間後 → 直接");
  eq(run(SF, T + 3630000, S, "https://faines.jaspa.or.jp/enduser/other"), "ログイン", "Safari 同じページを30秒で押し直し → ログインに切り替え");
  eq(run(SF, T + 3660000, S, "https://faines.jaspa.or.jp/enduser/other"), "直接", "さらに押し直し → また直接");

  console.log(ng ? "\nNG " + ng + " 件" : "\nぜんぶ ok");
  process.exit(ng ? 1 : 0);
})();
