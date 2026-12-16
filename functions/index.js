/* 参加申請があったら、その会社の代表管理者(admin)と運営(super)にプッシュ通知を送る。
   users ドキュメントが「承認待ち(active=false, rejected!=true)」に“なった瞬間”だけ送信。
   デプロイ: firebase deploy --only functions   (Blazeプランが必要・無料枠内で運用可) */
const functions = require("firebase-functions/v1");   // v6でも従来(v1)記法をそのまま使う
const admin = require("firebase-admin");
admin.initializeApp();
const pure = require("./lib/pure");   // 依存なしの純粋ロジック(単体テスト対象)

exports.notifyJoin = functions.firestore
  .document("users/{uid}")
  .onWrite(async (change) => {
    const after = change.after.exists ? change.after.data() : null;
    const before = change.before.exists ? change.before.data() : null;
    if (!after) return null;

    const isPendingNow = after.active === false && after.rejected !== true;
    const wasPending = !!before && before.active === false && before.rejected !== true;
    if (!isPendingNow || wasPending) return null;   // 新たに承認待ちになった時だけ

    const tid = after.tenantId;
    if (!tid) return null;

    const db = admin.firestore();
    // 参加申請(既存会社へのメンバー加入)の通知先: その会社の代表管理者(admin)のみ。
    // 新規会社の申請など運営向けの通知は別経路(運営メール/super)で扱う。
    const tokens = [];
    try {
      const admins = await db.collection("users").where("tenantId", "==", tid).where("role", "==", "admin").get();
      admins.forEach((d) => (d.data().fcmTokens || []).forEach((t) => tokens.push(t)));
    } catch (e) {}
    const uniq = [...new Set(tokens)].filter(Boolean);
    if (!uniq.length) return null;

    const name = after.name || after.email || "新しい申請者";
    const res = await admin.messaging().sendEachForMulticast({
      tokens: uniq,
      data: {
        title: "メカノAI 参加申請",
        body: name + " さんが参加申請しました。アプリの会社管理から承認してください。",
        link: "/",
      },
      webpush: { headers: { Urgency: "high", TTL: "3600" }, fcmOptions: { link: "/" } },
    });

    // 無効になったトークンを掃除(任意)
    const stale = [];
    res.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error && r.error.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") stale.push(uniq[i]);
      }
    });
    if (stale.length) {
      const all = await db.collection("users").get();
      const batch = db.batch();
      all.forEach((d) => {
        const toks = d.data().fcmTokens || [];
        if (toks.some((t) => stale.includes(t))) {
          batch.update(d.ref, { fcmTokens: toks.filter((t) => !stale.includes(t)) });
        }
      });
      await batch.commit();
    }
    return null;
  });

/* 新しい入庫が入ったら、その店舗の「事務(入庫管理)モード端末」と「管理者端末」にプッシュ通知を送る。
   records ドキュメントが「入庫中(intakeKind有り・出庫していない・削除でない)」に“なった瞬間”だけ送信。
   配信先は tenants/{tid}/pushTokens の office==true か admin==true のトークン(個人版は登録されない)。 */
exports.notifyIntake = functions.firestore
  .document("tenants/{tid}/records/{rid}")
  .onWrite(async (change, context) => {
    const after = change.after.exists ? change.after.data() : null;
    const before = change.before.exists ? change.before.data() : null;
    if (!after || after.deleted === true) return null;

    const isIntakeNow = !!after.intakeKind && !after.intakeOut;
    const wasIntake = !!before && !!before.intakeKind && !before.intakeOut && before.deleted !== true;
    if (!isIntakeNow || wasIntake) return null;   // 新たに入庫状態になった時だけ

    const tid = context.params.tid;
    const db = admin.firestore();
    let tokens = [];
    try {
      const pt = await db.collection("tenants").doc(tid).collection("pushTokens").get();
      pt.forEach((d) => { const v = d.data() || {}; if (v.office === true || v.admin === true) tokens.push(d.id); });
    } catch (e) {}
    const uniq = [...new Set(tokens)].filter(Boolean);
    console.log("notifyIntake: tokens=" + uniq.length + " tid=" + tid);
    if (!uniq.length) { console.log("notifyIntake: 宛先トークンが0件(通知未許可/事務・管理者端末が未登録)"); return null; }

    const kindJa = { "車検": "車検", "点検": "定期点検", "修理": "一般修理", "事故": "板金" }[after.intakeKind] || after.intakeKind;
    const who = after.plate || after.name || after.type || "車両";
    const res = await admin.messaging().sendEachForMulticast({
      tokens: uniq,
      data: { title: "新しい入庫（" + kindJa + "）", body: who + " が入庫しました。入庫管理ボードをご確認ください。", link: "/", tag: "intake" },
      webpush: { headers: { Urgency: "high", TTL: "3600" }, fcmOptions: { link: "/" } },
    });
    console.log("notifyIntake: success=" + res.successCount + " fail=" + res.failureCount +
      (res.failureCount ? " errors=" + JSON.stringify(res.responses.filter((r) => !r.success).map((r) => r.error && r.error.code)) : ""));

    // 無効トークンを台帳から掃除
    const stale = [];
    res.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error && r.error.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") stale.push(uniq[i]);
      }
    });
    if (stale.length) {
      const batch = db.batch();
      stale.forEach((t) => batch.delete(db.collection("tenants").doc(tid).collection("pushTokens").doc(t)));
      try { await batch.commit(); } catch (e) {}
    }
    return null;
  });

/* 入庫予定(カレンダー)が新規追加されたら、店舗の事務/管理者端末に通知。
   配信先は pushTokens の office/admin。 */
exports.notifyPlan = functions.firestore
  .document("tenants/{tid}/intakePlans/{pid}")
  .onWrite(async (change, context) => {
    const after = change.after.exists ? change.after.data() : null;
    const before = change.before.exists ? change.before.data() : null;
    if (!after || after.deleted === true) return null;
    if (before && before.deleted !== true) return null;   // 新規追加(または復活)時のみ

    const tid = context.params.tid;
    const db = admin.firestore();
    let tokens = [];
    try {
      const pt = await db.collection("tenants").doc(tid).collection("pushTokens").get();
      pt.forEach((d) => { const v = d.data() || {}; if (v.office === true || v.admin === true) tokens.push(d.id); });
    } catch (e) {}
    const uniq = [...new Set(tokens)].filter(Boolean);
    console.log("notifyPlan: tokens=" + uniq.length + " tid=" + tid);
    if (!uniq.length) return null;

    const kindJa = { "車検": "車検", "点検": "点検", "修理": "修理", "事故": "板金" }[after.kind] || after.kind || "";
    const md = (Number(after.m) + 1) + "月" + Number(after.d) + "日";
    const who = after.title || "車両";
    const res = await admin.messaging().sendEachForMulticast({
      tokens: uniq,
      data: { title: "入庫予定が追加されました", body: md + "：" + who + (kindJa ? "（" + kindJa + "）" : "") + " の入庫予定が登録されました。", link: "/", tag: "plan" },
      webpush: { headers: { Urgency: "high", TTL: "3600" }, fcmOptions: { link: "/" } },
    });
    console.log("notifyPlan: success=" + res.successCount + " fail=" + res.failureCount);
    const stale = [];
    res.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error && r.error.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") stale.push(uniq[i]);
      }
    });
    if (stale.length) {
      const batch = db.batch();
      stale.forEach((t) => batch.delete(db.collection("tenants").doc(tid).collection("pushTokens").doc(t)));
      try { await batch.commit(); } catch (e) {}
    }
    return null;
  });

/* 入庫ボードのコメントが追加されたら、店舗の事務/管理者端末に通知(投稿者本人の端末は除く)。
   comments 配列が増えた時だけ送信。配信先は pushTokens の office/admin。 */
exports.notifyComment = functions.firestore
  .document("tenants/{tid}/records/{rid}")
  .onWrite(async (change, context) => {
    const after = change.after.exists ? change.after.data() : null;
    const before = change.before.exists ? change.before.data() : null;
    if (!after || after.deleted === true) return null;
    const aLive = (Array.isArray(after.comments) ? after.comments : []).filter((c) => c && !c.del);
    const bLive = (Array.isArray(before && before.comments) ? before.comments : []).filter((c) => c && !c.del);
    if (aLive.length <= bLive.length) return null;   // 有効なコメントが増えた時だけ(削除では通知しない)
    const added = aLive[aLive.length - 1] || {};     // 追加された最新コメント
    if (added.del) return null;
    const authorId = added.id || "";
    const authorDev = added.dev || "";

    const tid = context.params.tid;
    const db = admin.firestore();
    let entries = [];
    try {
      const pt = await db.collection("tenants").doc(tid).collection("pushTokens").get();
      pt.forEach((d) => { const v = d.data() || {}; if (v.office === true || v.admin === true) entries.push({ token: d.id, uid: v.uid || null, dev: v.dev || null }); });
    } catch (e) {}
    // 投稿した“端末”だけ除外(同一アカウントの別端末や他の担当者には届く)。端末IDが無い旧データはuidで除外。
    const excluded = (e) => authorDev ? (!!e.dev && e.dev === authorDev) : (!!authorId && e.uid === authorId);
    const tokens = [...new Set(entries.filter((e) => !excluded(e)).map((e) => e.token))].filter(Boolean);
    console.log("notifyComment: entries=" + entries.length + " sendTo=" + tokens.length + " authorDev=" + authorDev + " tid=" + tid);
    if (!tokens.length) { console.log("notifyComment: 宛先0件(投稿端末のみ登録/他端末が未登録)"); return null; }

    let who = after.plate || after.name || after.type || "車両";
    // 日付ごとカレンダーのコメント(rid=cal-YYYY-M-D)は「M月D日のカレンダー」と表示する
    if (after.rid && /^cal-/.test(String(after.rid))) {
      const mm = String(after.rid).match(/^cal-(\d+)-(\d+)-(\d+)/);
      who = mm ? (Number(mm[2]) + "月" + Number(mm[3]) + "日のカレンダー") : "カレンダー";
    }
    const nm = added.name ? (added.name + "さん") : "担当者";
    let text = String(added.text || "").replace(/\s+/g, " ").trim();
    if (text.length > 60) text = text.slice(0, 60) + "…";
    const res = await admin.messaging().sendEachForMulticast({
      tokens: tokens,
      data: { title: "💬 " + who + " に新しいコメント", body: nm + "：" + text, link: "/", tag: "comment" },
      webpush: { headers: { Urgency: "high", TTL: "3600" }, fcmOptions: { link: "/" } },
    });
    console.log("notifyComment: success=" + res.successCount + " fail=" + res.failureCount +
      (res.failureCount ? " errors=" + JSON.stringify(res.responses.filter((r) => !r.success).map((r) => r.error && r.error.code)) : ""));
    const stale = [];
    res.responses.forEach((r, i) => {
      if (!r.success) {
        const code = r.error && r.error.code;
        if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") stale.push(tokens[i]);
      }
    });
    if (stale.length) {
      const batch = db.batch();
      stale.forEach((t) => batch.delete(db.collection("tenants").doc(tid).collection("pushTokens").doc(t)));
      try { await batch.commit(); } catch (e) {}
    }
    return null;
  });

/* =========================================================================
   AIプロキシ + Stripe自動有効化 (プロキシ方式: 鍵はサーバー内のみ。契約中の店舗だけ利用可)
   設定: functions/.env に鍵を記入する(.env.example を参照。.envはgit管理しない)。
   デプロイ: firebase deploy --only functions
   ========================================================================= */
const REGION = "asia-northeast1";
// 秘密情報は functions/.env から process.env に読み込まれる(Firebaseが自動ロード)
const cfg = () => ({
  gemini: { key: process.env.GEMINI_KEY },              // 無料キー(1本目・後方互換)
  // 無料キーのプール: GEMINI_KEY, GEMINI_KEY_2..8 を順番に使い、枠切れ(429)なら次のキーへ。実質 無料枠×本数。
  geminiFree: [process.env.GEMINI_KEY, process.env.GEMINI_KEY_2, process.env.GEMINI_KEY_3, process.env.GEMINI_KEY_4, process.env.GEMINI_KEY_5, process.env.GEMINI_KEY_6, process.env.GEMINI_KEY_7, process.env.GEMINI_KEY_8].filter(Boolean),
  geminiPaid: { key: process.env.GEMINI_KEY_PAID },     // 有料キー(全無料キーが枠切れした時の受け皿。任意)
  // Cloudflare Workers AI(営業まわりの画像生成)。無料枠=1日10,000 Neurons。Geminiの画像生成は無料枠が無いためこちらを使う。
  cfAi: { account: process.env.CF_ACCOUNT_ID, token: process.env.CF_AI_TOKEN },
  vision: { key: process.env.VISION_KEY },
  cse: { key: process.env.CSE_KEY, cx: process.env.CSE_CX },
  stripe: {
    secret: process.env.STRIPE_SECRET,
    wh: process.env.STRIPE_WH,
    price_month: process.env.STRIPE_PRICE_MONTH,   // 旧単一プラン(後方互換)
    price_year: process.env.STRIPE_PRICE_YEAR,
    // 3プラン×月/年の price ID
    prices: {
      na: { month: process.env.STRIPE_PRICE_NA_MONTH, year: process.env.STRIPE_PRICE_NA_YEAR },
      turbo: { month: process.env.STRIPE_PRICE_TURBO_MONTH, year: process.env.STRIPE_PRICE_TURBO_YEAR },
      twinturbo: { month: process.env.STRIPE_PRICE_TWIN_MONTH, year: process.env.STRIPE_PRICE_TWIN_YEAR },
    },
    // 個人版(Pocket)の price ID。月額¥500 / 年額¥5,500。
    pocket: { month: process.env.STRIPE_PRICE_POCKET_MONTH, year: process.env.STRIPE_PRICE_POCKET_YEAR },
  },
  app: { url: process.env.APP_URL },
  // 営業ファネルのメール送信(SendGrid)。key=APIキー / from=認証済み送信元 / notify=運営通知先
  sendgrid: {
    key: process.env.SENDGRID_API_KEY,
    from: process.env.SENDGRID_FROM,
    fromName: process.env.SENDGRID_FROM_NAME || "メカノAI",
    notify: process.env.INQUIRY_NOTIFY || "cablueie.123@gmail.com",
    // 返信の受け口(SendGrid Inbound Parse用サブドメインのアドレス)。未設定ならnotify(Gmail)へ返信が届く従来動作。
    reply: process.env.REPLY_INBOUND || "",
    // あれば送信は Brevo で行う（SendGrid の無料枠切れ 2026-12-03）。受信(Inbound Parse)は SendGrid のまま
    brevoKey: process.env.BREVO_API_KEY || "",
  },
});
// 送信メールの Reply-To。Inbound Parse用アドレスがあればそちら(=AI自動返信の受け口)、無ければ運営Gmail。
const replyAddr = () => cfg().sendgrid.reply || cfg().sendgrid.notify;
/* SendGrid でメール送信(依存ライブラリ不要・HTTP API直叩き)。成功でtrue。fromName を渡すと差出人名をそれにする */
async function sendMail(to, subject, text, replyTo, fromName) {
  const sg = cfg().sendgrid;
  const name = fromName || sg.fromName;
  if (sg.brevoKey && sg.from) {
    try {
      const r = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": sg.brevoKey, "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify(pure.brevoMailBody(sg.from, name, to, subject, text, replyTo)),
      });
      if (!r.ok) { console.error("Brevo送信失敗", r.status, await r.text().catch(() => "")); return false; }
      return true;
    } catch (e) { console.error("Brevo例外", e); return false; }
  }
  if (!sg.key || !sg.from) { console.error("SendGrid未設定のため送信スキップ"); return false; }
  try {
    const body = {
      personalizations: [{ to: [{ email: to }] }],
      from: { email: sg.from, name: name },
      subject: subject,
      content: [{ type: "text/plain", value: text }],
    };
    if (replyTo) body.reply_to = { email: replyTo };
    // クリック/開封トラッキングを無効化 → リンクが長い追跡URLに書き換えられず、本来の短いURLのまま届く。
    body.tracking_settings = { click_tracking: { enable: false, enable_text: false }, open_tracking: { enable: false } };
    const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: { "Authorization": "Bearer " + sg.key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) { console.error("SendGrid送信失敗", r.status, await r.text().catch(() => "")); return false; }
    return true;
  } catch (e) { console.error("SendGrid例外", e); return false; }
}

/* ---- ③ 受信メール自動返信 用ヘルパー ---- */
// SendGrid Inbound Parse の multipart/form-data を解析(添付は無視)。
function parseInbound(req) {
  return new Promise((resolve, reject) => {
    let bb;
    try { bb = require("busboy")({ headers: req.headers }); }
    catch (e) { return reject(e); }
    const fields = {};
    bb.on("field", (name, val) => { fields[name] = val; });
    bb.on("file", (name, stream) => { stream.resume(); }); // 添付は捨てる
    bb.on("close", () => resolve(fields));
    bb.on("finish", () => resolve(fields));
    bb.on("error", reject);
    if (req.rawBody) bb.end(req.rawBody); else req.pipe(bb);
  });
}
// SendGrid Inbound Parse は各フィールドの文字コードを charsets(JSON)で通知する。
// busboyはUTF-8前提で復号するため、ISO-2022-JP等の本文が化ける。charsetsを見て正しく再変換する。
// (ISO-2022-JPは7bitなのでlatin1でバイト列を復元→TextDecoderで変換。Shift_JIS/EUC-JPにも対応)
function decodeInbound(fields, key) {
  let v = fields[key];
  if (v == null) return "";
  v = String(v);
  let cs = {};
  try { cs = JSON.parse(fields.charsets || "{}"); } catch (e) { /* 無ければUTF-8扱い */ }
  const c = String(cs[key] || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (!c || c === "utf8" || c === "utf-8" || c === "usascii" || c === "us-ascii" || c === "ascii") return v;
  try { return new TextDecoder(c).decode(Buffer.from(v, "latin1")); }
  catch (e) { return v; } // 未知のコードはそのまま
}
// "山田太郎 <info@ex.com>" 等から素のメールアドレスを取り出す。
function extractEmail(s) {
  const m = String(s || "").match(/[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/);
  return m ? m[0].toLowerCase() : "";
}
// 返信本文から引用(過去のやりとり)を粗く落とし、相手が今回書いた部分だけ残す。
function stripQuoted(t) {
  if (!t) return "";
  const out = [];
  for (const ln of String(t).split(/\r?\n/)) {
    if (/^\s*>/.test(ln)) break;
    if (/^\s*-{2,}\s*(Original Message|元のメッセージ|返信元メッセージ)/i.test(ln)) break;
    if (/^\s*On .+wrote:\s*$/.test(ln)) break;
    if (/^\s*\d{4}[年/-].*(書きました|wrote)\s*[:：]?\s*$/.test(ln)) break;
    if (/^\s*From:\s.+@/.test(ln)) break;
    out.push(ln);
  }
  return out.join("\n").trim();
}
// 運営(super)へ通知メール(Gmail)を送る。
async function notifySuperMail(subject, text) {
  const to = cfg().sendgrid.notify;
  if (!to) return;
  await sendMail(to, subject, text + "\n\n" + MAIL_SIGN, cfg().sendgrid.from).catch(() => {});
}
// 運営(super)へプッシュ通知。
async function pushSuper(title, body) {
  try {
    const supers = await admin.firestore().collection("users").where("role", "==", "super").get();
    const tokens = [];
    supers.forEach((u) => (u.data().fcmTokens || []).forEach((t) => t && tokens.push(t)));
    const uq = [...new Set(tokens)];
    if (uq.length) await admin.messaging().sendEachForMulticast({ tokens: uq, notification: { title, body }, webpush: { fcmOptions: { link: "/sales.html" } } });
  } catch (e) { console.error("pushSuper失敗", e); }
}
// メール共通署名(プレーンテキスト・実データ固定)
const MAIL_SIGN = "――――――――――――\n" +
  "メカノAI（MECHANO-AI）\n" +
  "Cablueie（カブリエ）　担当：中江\n" +
  "〒894-0062 鹿児島県奄美市名瀬有屋町36-2\n" +
  "TEL：080-3692-0101　Mail：cablueie.123@gmail.com\n" +
  "詳細・お申し込み：https://mechanoai-cablueie.com/biz.html\n" +
  "――――――――――――";
// price ID → プランコード(webフックで購入プランを店舗に反映するため)
function tierFromPriceId(pid) { return pure.tierFromPriceId(pid, cfg().stripe.prices); }

/* ---- 通常HTTP(onRequest)方式。callable(onCall)はMessagingのSW取得を巻き込み、
       GitHub Pagesのサブパス配信で404になるため、fetch+IDトークン方式にする。 ---- */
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
// テナント(店舗)ごとの利用上限。.envで上書き可(未設定はこの既定値)。赤字防止の安全弁。
const usageLimits = () => ({
  // 契約店舗は実質無制限。以下はバグ暴走(無限ループ等)だけを止める高めの安全弁。.envで調整可。
  dayMecha: +(process.env.LIMIT_DAY_MECHA || 3000),
  monthMecha: +(process.env.LIMIT_MONTH_MECHA || 50000),
  dayVision: +(process.env.LIMIT_DAY_VISION || 400),
  monthVision: +(process.env.LIMIT_MONTH_VISION || 6000),
  dayImage: +(process.env.LIMIT_DAY_IMAGE || 100),
  monthImage: +(process.env.LIMIT_MONTH_IMAGE || 2000),
});
// 日次・月次カウントを記録しつつ上限判定。ok=falseなら上限超過。運営(super)は対象外。
// 記録先: usage/{tenantId} (Firestoreコンソールで各店舗の利用回数を確認できる=モニタリング)
async function enforceUsage(tid, kind, role) {
  if (role === "super") return { ok: true };   // 運営アカウントは制限しない
  const db = admin.firestore();
  const ref = db.collection("usage").doc(tid);
  const jst = new Date(Date.now() + 9 * 3600 * 1000);   // 日本時間で日次リセット
  const day = jst.toISOString().slice(0, 10);           // YYYY-MM-DD
  const month = day.slice(0, 7);                         // YYYY-MM
  const L = usageLimits();
  const dKey = kind === "vision" ? "dVision" : kind === "image" ? "dImage" : "dMecha";
  const mKey = kind === "vision" ? "mVision" : kind === "image" ? "mImage" : "mMecha";
  const dLimit = kind === "vision" ? L.dayVision : kind === "image" ? L.dayImage : L.dayMecha;
  const mLimit = kind === "vision" ? L.monthVision : kind === "image" ? L.monthImage : L.monthMecha;
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const u = snap.exists ? snap.data() : {};
      if (u.day !== day) { u.day = day; u.dMecha = 0; u.dVision = 0; u.dImage = 0; }        // 日が変われば日次リセット(画像検索dImageも忘れず0に)
      if (u.month !== month) { u.month = month; u.mMecha = 0; u.mVision = 0; u.mImage = 0; } // 月が変われば月次リセット(画像検索mImageも0に)
      if ((u[dKey] || 0) >= dLimit) return { ok: false, scope: "day", limit: dLimit };
      if ((u[mKey] || 0) >= mLimit) return { ok: false, scope: "month", limit: mLimit };
      u[dKey] = (u[dKey] || 0) + 1;
      u[mKey] = (u[mKey] || 0) + 1;
      u.updatedAt = Date.now();
      tx.set(ref, u, { merge: true });
      return { ok: true, used: u[dKey], dLimit };
    });
  } catch (e) { console.error("usage計測エラー", e); return { ok: true }; }   // 計測失敗時はブロックしない(サービス優先)
}
function usageErrMsg(cap) {
  const scope = cap.scope === "day" ? "本日" : "今月";
  return scope + "のAI利用上限（" + cap.limit + "回）に達しました。時間をおいて再度お試しください（上限は運営で調整できます）。";
}

// 有効アカウント＋契約中の店舗か検証。NGなら {err:[status,msg]} を返す。
async function checkPaid(uid) {
  if (!uid) return { err: [401, "ログインが必要です。"] };
  const db = admin.firestore();
  const u = (await db.collection("users").doc(uid).get()).data();
  if (!u || u.active !== true || !u.tenantId) return { err: [403, "有効なアカウントではありません。"] };
  const t = (await db.collection("tenants").doc(u.tenantId).get()).data() || {};
  const paid = (t.plan === "active" || t.plan === "trial");
  const notExpired = !t.paidUntil || Number(t.paidUntil) >= Date.now();
  if (!(paid && notExpired)) return { err: [402, "店舗の契約が有効ではありません。"] };
  return { u: u, t: t, tid: u.tenantId };
}

/* 指定キーでGeminiを呼ぶ。成功={text,truncated} / 枠切れ={failed,quota:true} / その他失敗={failed}/{httpErr} */
/* 使えないモデルを覚えておく(全インスタンス共有)。
   Googleの「最新Flash」は過負荷で無反応になることがあり、毎回それを先頭で掴むと
   1回あたり数十秒を捨てて関数のタイムアウトまで行ってしまう(=現場の「時間オーバー」)。
   応答なし/503/404が出たモデルは一定時間スキップし、最後に成功したモデルを先頭に回す。 */
const MODEL_BAD_MS = 15 * 60e3;
let _mh = { at: 0, bad: {}, good: {} };   // good は flash/pro 別に「最後に成功したモデル」
async function modelHealth() {
  if (Date.now() - _mh.at < 30e3) return _mh;   // 30秒はメモリのものを使う(毎回読みに行かない)
  try {
    const d = await admin.firestore().collection("usage").doc("_models").get();
    const v = (d.exists && d.data()) || {};
    _mh = { at: Date.now(), bad: v.bad || {}, good: v.good || {} };
  } catch (e) { _mh.at = Date.now(); }
  return _mh;
}
function saveModelHealth() {
  const old = Date.now() - MODEL_BAD_MS * 4;
  Object.keys(_mh.bad).forEach((k) => { if (_mh.bad[k] < old) delete _mh.bad[k]; });   // 古い印は掃除する
  try { admin.firestore().collection("usage").doc("_models").set({ bad: _mh.bad, good: _mh.good }, { merge: true }); } catch (e) {}
}
function markModelBad(model) {
  if (!model || (_mh.bad[model] && Date.now() - _mh.bad[model] < 60e3)) return;   // 連続書き込みはしない
  _mh.bad[model] = Date.now();
  Object.keys(_mh.good).forEach((k) => { if (_mh.good[k] === model) delete _mh.good[k]; });
  saveModelHealth();
}
function markModelGood(model, mode) {
  const k = mode === "pro" ? "pro" : "flash";
  if (!model || (_mh.good[k] === model && !_mh.bad[model])) return;
  delete _mh.bad[model]; _mh.good[k] = model;
  saveModelHealth();
}
/* 試す順を決める: 直近ダメだったモデルを外し、そのモードで最後に成功したモデルを先頭へ。 */
function orderModels(models, mode) {
  const now = Date.now();
  const ok = models.filter((m) => !(_mh.bad[m] && now - _mh.bad[m] < MODEL_BAD_MS));
  const list = (ok.length ? ok : models).slice();   // 全部ダメ印なら元の順で試す(完全停止を避ける)
  const good = _mh.good[mode === "pro" ? "pro" : "flash"];
  const i = list.indexOf(good);
  if (i > 0) { list.splice(i, 1); list.unshift(good); }
  return list;
}
/* 1回のGemini呼び出しに待てる上限(ms)。締め切りが近ければそれに合わせて短くする。 */
function aiTimeoutMs(mode, search, deadline) {
  let ms = search ? 55000 : (mode === "pro" ? 40000 : 15000);
  if (deadline) ms = Math.min(ms, Math.max(3000, deadline - Date.now()));
  return ms;
}
const pastDeadline = (deadline) => !!deadline && Date.now() > deadline;
function hasVideoPart(parts) {
  return (parts || []).some((p) => p && p.inlineData && /video/.test(p.inlineData.mimeType || ""));
}
/* 1回の呼び出しに待てる上限。
   ・動画つきは解析自体が長いので90秒
   ・いつも使えているモデルは長めに待つ(長い回答を途中で切らない)
   ・素性の分からないモデルは短めに見切る(死んでいるモデルに何十秒も使わない)
   ・Pro/検索つきは従来どおり(aiTimeoutMs) */
function callTimeoutMs(parts, mode, search, deadline, model, streaming) {
  const left = deadline ? Math.max(3000, deadline - Date.now()) : 1e9;
  if (hasVideoPart(parts)) return Math.min(90000, left);
  if (mode === "pro" || search) return aiTimeoutMs(mode, search, deadline);
  const known = !!model && _mh.good[mode === "pro" ? "pro" : "flash"] === model;
  const ms = streaming ? (known ? 20000 : 12000) : (known ? 40000 : 20000);
  return Math.min(ms, left);
}
async function callGeminiModels(key, models, parts, mode, search, maxTokens, thinkingBudget, temperature, deadline) {
  let lastErr = "", quota = false;
  await modelHealth();
  for (const model of orderModels(models, mode)) {
    if (pastDeadline(deadline)) { lastErr = lastErr || "deadline"; break; }   // 全体の締め切りを超えたら打ち切る
    const gc = { temperature: (typeof temperature === "number" ? temperature : 0.2), maxOutputTokens: maxTokens || 16384 };
    // 思考トークン制御(2.5系・3系・-latest)。flash=512(3系は0が400・128だと空応答になり得るため余裕を持たせる)、pro=-1(動的)。2.0系は非対応。
    // thinkingBudget が数値で渡された場合はそれを使い、思考を短く切り上げて待機時間を短縮する。
    if (/gemini-(2\.5|3(\.\d+)?)[-.]/.test(model) || model.indexOf("-latest") >= 0) {
      const tb = (typeof thinkingBudget === "number") ? thinkingBudget : (mode === "pro" ? -1 : 512);
      gc.thinkingConfig = { thinkingBudget: tb };
    }
    const reqBody = { contents: [{ parts }], generationConfig: gc };
    if (search) reqBody.tools = [{ google_search: {} }];   // 検索グラウンディング(指定時のみ)
    // 過負荷(503/500)は一時的。1回だけ短く待って再試行(=タイムアウト防止のため試行回数を絞る)。
    // 429(枠切れ)は待たずに即failで返す → 呼び出し側が「次の無料キー」へ素早く切り替える。
    let r = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(key), {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(reqBody),
          signal: AbortSignal.timeout(callTimeoutMs(parts, mode, search, deadline, model, false)),
        });
      } catch (e) {
        lastErr = (e && e.name === "TimeoutError") ? "timeout" : "network";
        if (e && e.name === "TimeoutError") markModelBad(model);   // 無反応のモデルはしばらく使わない
        r = null; break;
      }
      // 混雑(503/500)でもう一度試すのは「いつも使えているモデル」だけ。
      // 素性の分からないモデルで粘ると、最初の1回の待ち時間がそのぶん伸びる。
      const knownGood = _mh.good[mode === "pro" ? "pro" : "flash"] === model;
      if ((r.status === 503 || r.status === 500) && attempt < 1 && knownGood) { lastErr = "busy " + r.status; await new Promise((rs) => setTimeout(rs, 400)); continue; }
      break;
    }
    if (!r) continue;                                  // network例外は次のモデルへ
    if (r.status === 429) { quota = true; lastErr = "quota 429"; continue; }   // 枠切れ → 次モデル/次キーへ
    if (r.status === 404 || r.status === 503 || r.status === 500) { markModelBad(model); lastErr = "model " + model + " " + r.status; continue; }
    if (!r.ok) { lastErr = "http " + r.status; continue; }   // 400等も次モデルへ(1モデルの不調で全体を落とさない)
    const j = await r.json();
    const cand = j.candidates && j.candidates[0];
    const text = ((cand && cand.content && cand.content.parts) || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
    if (!text) { lastErr = "empty"; continue; }
    markModelGood(model, mode);
    return { text: text, truncated: cand.finishReason === "MAX_TOKENS", model: model };
  }
  return { failed: true, quota: quota, lastErr: lastErr };
}
/* 思考上限(thinkingBudget)を安全な範囲に丸める。未指定/不正は undefined(=既定挙動)。 */
function clampThinking(v) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return undefined;
  if (n < 0) return -1;                 // -1=動的(無制限)
  return Math.min(Math.max(n, 0), 24576);
}
/* ストリーミング版: GeminiのstreamGenerateContent(SSE)を受け、本文deltaだけをresへ逐次書き出す。
   実テキストが出た時に初めてSSEヘッダを送る(=それまでは別モデル/別キーへフォールバック可能)。
   成功(=本文を1文字でも流した)={started:true,truncated} / 失敗(未送信)={failed,quota,lastErr}。 */
async function callGeminiStream(key, models, parts, mode, search, maxTokens, thinkingBudget, res, deadline) {
  let lastErr = "", quota = false;
  await modelHealth();
  for (const model of orderModels(models, mode)) {
    if (pastDeadline(deadline)) { lastErr = lastErr || "deadline"; break; }   // 全体の締め切りを超えたら打ち切る
    const gc = { temperature: 0.2, maxOutputTokens: maxTokens || 16384 };
    if (/gemini-(2\.5|3(\.\d+)?)[-.]/.test(model) || model.indexOf("-latest") >= 0) {
      gc.thinkingConfig = { thinkingBudget: (typeof thinkingBudget === "number") ? thinkingBudget : (mode === "pro" ? -1 : 512) };
    }
    const reqBody = { contents: [{ parts }], generationConfig: gc };
    if (search) reqBody.tools = [{ google_search: {} }];
    let r = null;
    try {
      r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":streamGenerateContent?alt=sse&key=" + encodeURIComponent(key), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(reqBody),
        signal: AbortSignal.timeout(callTimeoutMs(parts, mode, search, deadline, model, true)),
      });
    } catch (e) {
      lastErr = (e && e.name === "TimeoutError") ? "timeout" : "network";
      if (e && e.name === "TimeoutError") markModelBad(model);   // 無反応のモデルはしばらく使わない
      continue;
    }
    if (r.status === 429) { quota = true; lastErr = "quota 429"; continue; }
    if (r.status === 404 || r.status === 503 || r.status === 500) { lastErr = "model " + model + " " + r.status; continue; }
    if (!r.ok || !r.body) { lastErr = "http " + r.status; continue; }
    let full = "", truncated = false, headed = false, buf = "", finishReason = "";
    const usedModel = model;
    const dec = new TextDecoder();
    try {
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (line.indexOf("data:") !== 0) continue;
          const js = line.slice(5).trim(); if (!js || js === "[DONE]") continue;
          try {
            const j = JSON.parse(js);
            const cand = j.candidates && j.candidates[0];
            const piece = ((cand && cand.content && cand.content.parts) || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
            if (piece) {
              full += piece;
              if (!headed) { sendSseHeaders(res); headed = true; }
              res.write("data: " + JSON.stringify({ t: piece }) + "\n\n");
            }
            if (cand && cand.finishReason) finishReason = cand.finishReason;
          } catch (e) {}
        }
      }
      // STOP(正常終了)以外は「途中で切れた」扱い(MAX_TOKENS/SAFETY/RECITATION/OTHER)。
      // finishReasonが一度も来ずに終わった=異常終了も切れ扱い。
      truncated = (finishReason !== "STOP");
    } catch (e) { lastErr = "stream " + (e && e.message); if (headed) return { started: true, truncated: true, model: usedModel }; continue; }
    if (full) { markModelGood(usedModel || model, mode); return { started: true, truncated: truncated, model: usedModel }; }
    lastErr = "empty"; continue;   // 本文ゼロ(ヘッダ未送信) → 次モデル/次キーへ
  }
  return { failed: true, quota: quota, lastErr: lastErr };
}
function sendSseHeaders(res) {
  if (res.headersSent) return;
  res.set("Content-Type", "text/event-stream; charset=utf-8");
  res.set("Cache-Control", "no-cache, no-transform");
  res.set("Connection", "keep-alive");
  res.set("X-Accel-Buffering", "no");   // プロキシのバッファリングを抑止(可能な環境で)
  if (res.flushHeaders) res.flushHeaders();
}
/* 有料キーで実行した回数を usage/{tid} に記録(管理画面で目視できるように) */
async function bumpPaidUsage(tid) {
  try {
    const db = admin.firestore();
    const ref = db.collection("usage").doc(tid);
    const jst = new Date(Date.now() + 9 * 3600 * 1000);
    const day = jst.toISOString().slice(0, 10), month = day.slice(0, 7);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref); const u = s.exists ? s.data() : {};
      if (u.pDay !== day) { u.pDay = day; u.dPaid = 0; }
      if (u.pMonth !== month) { u.pMonth = month; u.mPaid = 0; }
      u.dPaid = (u.dPaid || 0) + 1; u.mPaid = (u.mPaid || 0) + 1;
      u.lastPaidAt = Date.now();
      tx.set(ref, u, { merge: true });
    });
  } catch (e) {}
}
/* 今月の有料(Pro＋検索)実行回数を返す。赤字防止の月次上限判定に使う。 */
async function paidCountThisMonth(tid) {
  try {
    const u = (await admin.firestore().collection("usage").doc(tid).get()).data() || {};
    const month = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 7);
    return (u.pMonth === month) ? (u.mPaid || 0) : 0;
  } catch (e) { return 0; }
}
/* 無料枠を使い切った事実を記録(管理画面で目視できるように) */
async function markFreeExhausted(tid) {
  try {
    const jst = new Date(Date.now() + 9 * 3600 * 1000);
    const day = jst.toISOString().slice(0, 10);
    await admin.firestore().collection("usage").doc(tid).set({ freeExhaustedDay: day, freeExhaustedAt: Date.now() }, { merge: true });
  } catch (e) {}
}
/* 無料枠が復活(無料キーで成功)したら「使い切り」フラグを消す。以前の使い切り記録が残っている時だけ書き込む。 */
async function clearFreeExhausted(tid) {
  try {
    const db = admin.firestore();
    const ref = db.collection("usage").doc(tid);
    const cur = (await ref.get()).data() || {};
    if (!cur.freeExhaustedDay) return;   // 元々立っていなければ何もしない(無駄書き込み回避)
    await ref.set({ freeExhaustedDay: admin.firestore.FieldValue.delete(), freeExhaustedAt: admin.firestore.FieldValue.delete() }, { merge: true });
  } catch (e) {}
}

/* 常に最新のGeminiを使う: モデル一覧から「数字付きの最新flash/pro」を動的に選ぶ(新モデル発表に自動追従)。
   1時間キャッシュ。取得失敗時は -latest 別名にフォールバック。 */
let _modelCache = { at: 0, flash: "", pro: "" };
let _freeStart = 0;   // 前回成功した無料キーの位置。次回はそこから試して枠切れキーの巡回(待ち時間)を減らす。
async function latestModels(key) {
  const now = Date.now();
  if (_modelCache.flash && (now - _modelCache.at) < 3600e3) return _modelCache;
  try {
    const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?key=" + encodeURIComponent(key) + "&pageSize=200", { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const names = (j.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => String(m.name || "").replace("models/", ""));
    // 例: gemini-3.6-flash を選ぶ。lite/image/tts等は除外。flash/pro とも preview も対象
    // (3系flashは現状 gemini-3-flash-preview のみ提供。previewを除外すると旧2.5系(404)を掴むため許可する)。
    const flash = pure.pickHighestModel(names, pure.FLASH_RE);
    const pro = pure.pickHighestModel(names, pure.PRO_RE);
    // 無料枠では最新Flashが混雑して使えないことがあるため、1つ前・2つ前も候補に持つ
    const flashList = pure.pickModelsDesc(names, pure.FLASH_RE, 3);
    if (flash || pro) _modelCache = { at: now, flash: flash, pro: pro, flashList: flashList };
  } catch (e) {}
  return _modelCache;
}
const uniq = (a) => a.filter((x, i) => x && a.indexOf(x) === i);
/* 無料キーで試すモデルの順。最新Flash → lite(無料枠が空いていて速い) → 1つ前・2つ前 → 予備。
   最新が無料枠の混雑で使えない時期は、使えるものを見つけた時点でそれを覚えて先頭から使う。 */
function freeModelList(latest) {
  const fl = (latest && latest.flashList) || [(latest && latest.flash)] || [];
  // liteは速いが回答が薄い。本流のFlash(最新→1つ前→2つ前)を先に試し、全部ダメな時だけliteに落ちる。
  return uniq([fl[0], fl[1], fl[2], "gemini-3-flash-preview", "gemini-flash-lite-latest", "gemini-flash-latest"]);
}

/* 店舗のAIプラン設定を返す。aiPlan: "na"|"turbo"|"twinturbo"(旧 aiPaidFallback も互換解釈)。
   searchCap: 0=検索なし / 500=月上限 / -1=無制限。 seats: 0=人数制限なし / N=検索を使える人数(月内)。 */
function planConfig(t) { return pure.planConfig(t); }
function jstMonth() { return pure.jstMonth(); }
/* ツインターボの席(=月内に検索を使える人数)を確保。空席があればuidを登録してtrue。満席で未登録ならfalse。 */
async function claimSeat(tid, uid, seats) {
  if (!uid) return true;
  try {
    const db = admin.firestore(); const ref = db.collection("usage").doc(tid);
    return await db.runTransaction(async (tx) => {
      const s = await tx.get(ref); const u = s.exists ? s.data() : {};
      const month = jstMonth();
      const list = (u.seatMonth === month) ? (u.seatUids || []).slice() : [];
      if (list.indexOf(uid) >= 0) return true;   // 既に席あり
      if (list.length >= seats) return false;    // 満席
      list.push(uid);
      tx.set(ref, { seatMonth: month, seatUids: list }, { merge: true });
      return true;
    });
  } catch (e) { return true; }   // 計測失敗時はサービス優先で許可
}

/* メカ君(Gemini)プロキシ: POST {prompt, mode:"flash"|"pro", media, search} → {text, truncated, tier, freeExhausted}
   検索(裏取り)はプラン(searchCap/seats)の範囲でのみ有料キーで実行。範囲外は検索なしFlashに自動フォールバック。 */
exports.mecha = functions.runWith({ timeoutSeconds: 120, memory: "512MB" }).region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uidReq = await uidFromReq(req);
  const g = await checkPaid(uidReq);
  if (g.err) return res.status(g.err[0]).json({ error: g.err[1] });
  const freeKeys = cfg().geminiFree || [];               // 無料キーのプール(GEMINI_KEY, _2.._5)
  const paidKey = cfg().geminiPaid && cfg().geminiPaid.key;
  if (!freeKeys.length) return res.status(500).json({ error: "サーバーのGeminiキーが未設定です。" });
  const cap = await enforceUsage(g.tid, "mecha", g.u && g.u.role);   // 店舗ごとの回数上限(赤字防止の最終弁)
  if (!cap.ok) return res.status(429).json({ error: usageErrMsg(cap) });
  const data = req.body || {};
  const pc = planConfig(g.t);   // プラン: na(検索なし)/turbo(月500)/twinturbo(無制限・席数)
  // ★プラン準拠でPro可否を上限管理: NAはProを使わせず標準Flash。ターボ/ツインターボはPro(写真・動画も)。
  const mode = (data.mode === "pro" && pc.plan !== "na") ? "pro" : "flash";
  // 先頭のGoogle公式『-latest』別名は常に最新版を指す(新バージョンへ自動移行)。未対応時は固定版へフォールバック。
  // モデルは2つまで(先頭=最新の-latest / 予備1つ)。試行回数を絞ってタイムアウトを防ぐ。
  // 常に最新を先頭に。動的に取得した最新flash/pro(例 gemini-3.6-flash)→ -latest別名 → 安定版の順。
  // 全体の締め切り。関数そのものが120秒で強制終了する前に、こちらから打ち切って案内を返す。
  const deadline = Date.now() + 75000;
  const latest = await latestModels(freeKeys[0]);
  // 予備のモデルは絞る(多く並べるほど、落ちた時の総待ち時間が伸びるため)
  const models = mode === "pro"
    ? uniq([latest.pro, "gemini-pro-latest", latest.flash, "gemini-flash-lite-latest"])
    : freeModelList(latest);
  const parts = [{ text: String(data.prompt || "") }];
  (data.media || []).forEach((m) => { if (m && m.data) parts.push({ inlineData: { mimeType: m.mimeType || "image/jpeg", data: m.data } }); });
  const maxTokens = Math.min(Math.max(parseInt(data.maxTokens, 10) || 0, 0), 32768);   // 諸元など長いJSONの途中切れ防止(上限32k)
  let tb = clampThinking(data.thinkingBudget);   // 思考上限(指定時のみ。待機短縮)
  // ★NAは無料Flashで動くため、大きな思考予算(診断3072/2048等)は最初のトークンまで長くかかり遅くなる。
  //   NAは思考を1024にキャップして高速化(検索/Proの差別化はそのまま。品質より応答速度を優先)。
  // NAの思考上限。実測: 文字は512で頭打ち(それ以上は遅くなるだけ)、写真も上げても良くならない。
  // 動画だけは別で、思考を増やしても所要時間がほとんど変わらない(動画そのものの処理時間が支配的)ため上限を上げる。
  {
    const hasVideo = (data.media || []).some((m) => m && /video/.test(m.mimeType || ""));
    const cap = hasVideo ? 2048 : 512;
    if (pc.plan === "na") tb = (typeof tb === "number" && tb >= 0) ? Math.min(tb, cap) : cap;
  }

  const paidCapable = pc.plan !== "na" && !!paidKey;   // ターボ/ツインターボ=有料キー利用可(Pro・検索)
  const freeModels = freeModelList(latest);   // 無料キーはFlashのみ(Proは無料枠429)

  // 検索(裏取り)を実際に使えるか: 検索対応プラン && 今月上限内 && 席内。不可なら検索なしに落として必ず回答を返す。
  let effSearch = false;
  if (data.search && paidCapable && pc.searchCap !== 0) {
    const overCap = pc.searchCap > 0 && (await paidCountThisMonth(g.tid)) >= pc.searchCap;   // ターボ=月500回
    // ツインターボ=検索席を持つメンバーのみ(管理者が指名)。seatMembersにuidがあれば可。
    const seatOk = pc.seats > 0 ? (Array.isArray(g.t.seatMembers) && g.t.seatMembers.indexOf(uidReq) >= 0) : true;
    effSearch = !overCap && seatOk;
  }
  // 車検証など個人情報(氏名・住所)が写り得る画像の読み取りは、プランに関わらず必ず有料キーで処理する。
  // 有料枠はGoogleが入力を学習に使わないため、車検証画像が無料キー(学習されうる)に乗るのを防ぐ(NAプランでもここだけは有料)。
  const forcePaidScan = !!data.paidScan && !!paidKey;
  // 契約店舗(ターボ以上)は常に有料キーで実行する。無料キーは共有プールで429待ち→数十秒の遅延が出るため、
  // 検索なしのFlash諸元でも有料キーを使うことで安定して数秒で返す(検索課金はeffSearch時のみ計上)。na=常に無料Flash。
  const usePaid = paidCapable || forcePaidScan;

  let out = { failed: true, quota: true }, tier = "free", freeExhausted = false;

  // ① 有料キー(検索付き or Pro)。検索は無料枠では通らないので契約店舗のみここを通る。
  if (usePaid) {
    out = await callGeminiModels(paidKey, models, parts, mode, effSearch, maxTokens, tb, undefined, deadline);
    if (out.httpErr) return res.status(502).json({ error: "AI応答エラー (" + out.httpErr + ")" });
    if (!out.failed) { tier = "paid"; if (effSearch) await bumpPaidUsage(g.tid); }   // 課金カウントは検索のみ
    // 失敗しても下の無料Flashにフォールバックして回答を返す(out.failedのまま)。
  }

  // ★車検証など個人情報を含む画像(forcePaidScan)は、有料キーで失敗しても絶対に無料キーへ流さない。
  //   無料キーはGoogleが入力を学習に使い得るため、ここで停止して再試行を促す(プライバシー厳守)。
  if (forcePaidScan && out.failed) {
    if (out.httpErr) return res.status(502).json({ error: "AI応答エラー (" + out.httpErr + ")" });
    return res.status(503).json({ error: "個人情報を含む画像の読み取りが一時的に混み合っています。少し時間をおいて再度お試しください。" });
  }

  // ② 無料キーでFlash(通常/検索不可/①失敗フォールバック): 全キーを必ず試す。
  //    ★あるキーがそのモデルで404/429でも、他キーなら回答できることが多い。1キーの失敗で諦めない。
  if (out.failed) {
    out = { failed: true, quota: true };
    const start = _freeStart % freeKeys.length;   // 前回成功キーから開始(枠切れキーの無駄な巡回を減らす)
    for (let i = 0; i < freeKeys.length; i++) {
      const idx = (start + i) % freeKeys.length;
      if (pastDeadline(deadline)) break;   // 締め切りを超えたら次のキーへ行かない
      out = await callGeminiModels(freeKeys[idx], freeModels, parts, "flash", false, maxTokens, tb, undefined, deadline);
      if (!out.failed) { _freeStart = idx; break; }   // 成功で終了＋次回の開始位置を記憶。404/429等は次のキーへ
    }
    // 全無料キーで失敗 → 有料キーがあれば最後の砦として試す(モデル未提供の穴埋め)
    if (out.failed && paidKey && !pastDeadline(deadline)) { const o = await callGeminiModels(paidKey, freeModels, parts, "flash", false, maxTokens, tb, undefined, deadline); if (!o.failed) { out = o; tier = "paid"; } }
    if (out.failed) {
      if (out.quota) { freeExhausted = true; await markFreeExhausted(g.tid); return res.status(429).json({ error: "ただいまAIが混み合っています。時間をおいて再度お試しください。", freeExhausted: true }); }
      return res.status(502).json({ error: "AIから回答が得られませんでした (" + out.lastErr + ")" });
    }
  }
  if (tier === "free") clearFreeExhausted(g.tid);
  return res.json({ text: out.text, truncated: out.truncated, tier: tier, freeExhausted: freeExhausted, model: out.model || "" });
});

/* メカ君プロキシ(ストリーミング版): mechaと同じ判定で、本文を SSE(data:{t:"..."}) で逐次返す。
   最後に data:{done:true,truncated,tier} を送って終了。実テキストが出るまではヘッダを送らないので、
   失敗時は従来通りJSONエラーを返せる。ストリーム未対応の呼び出し側はmechaを使うこと。 */
exports.mechaStream = functions.runWith({ timeoutSeconds: 300, memory: "512MB" }).region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uidReq = await uidFromReq(req);
  const g = await checkPaid(uidReq);
  if (g.err) return res.status(g.err[0]).json({ error: g.err[1] });
  const freeKeys = cfg().geminiFree || [];
  const paidKey = cfg().geminiPaid && cfg().geminiPaid.key;
  if (!freeKeys.length) return res.status(500).json({ error: "サーバーのGeminiキーが未設定です。" });
  const cap = await enforceUsage(g.tid, "mecha", g.u && g.u.role);
  if (!cap.ok) return res.status(429).json({ error: usageErrMsg(cap) });
  const data = req.body || {};
  const pc = planConfig(g.t);
  // ★プラン準拠でPro可否を上限管理: NAはProを使わせず標準Flash。ターボ/ツインターボはPro(写真・動画も)。
  const mode = (data.mode === "pro" && pc.plan !== "na") ? "pro" : "flash";
  const deadline = Date.now() + 120000;   // ストリームは最大300秒だが、待たせすぎない所で打ち切る
  const latest = await latestModels(freeKeys[0]);
  const models = mode === "pro"
    ? uniq([latest.pro, "gemini-pro-latest", latest.flash, "gemini-flash-lite-latest"])
    : freeModelList(latest);
  const parts = [{ text: String(data.prompt || "") }];
  (data.media || []).forEach((m) => { if (m && m.data) parts.push({ inlineData: { mimeType: m.mimeType || "image/jpeg", data: m.data } }); });
  const maxTokens = Math.min(Math.max(parseInt(data.maxTokens, 10) || 0, 0), 32768);
  let tb = clampThinking(data.thinkingBudget);
  // NAの思考上限。実測: 文字は512で頭打ち(それ以上は遅くなるだけ)、写真も上げても良くならない。
  // 動画だけは別で、思考を増やしても所要時間がほとんど変わらない(動画そのものの処理時間が支配的)ため上限を上げる。
  {
    const hasVideo = (data.media || []).some((m) => m && /video/.test(m.mimeType || ""));
    const cap = hasVideo ? 2048 : 512;
    if (pc.plan === "na") tb = (typeof tb === "number" && tb >= 0) ? Math.min(tb, cap) : cap;
  }
  const paidCapable = pc.plan !== "na" && !!paidKey;
  const freeModels = freeModelList(latest);
  let effSearch = false;
  if (data.search && paidCapable && pc.searchCap !== 0) {
    const overCap = pc.searchCap > 0 && (await paidCountThisMonth(g.tid)) >= pc.searchCap;
    const seatOk = pc.seats > 0 ? (Array.isArray(g.t.seatMembers) && g.t.seatMembers.indexOf(uidReq) >= 0) : true;
    effSearch = !overCap && seatOk;
  }
  const usePaid = paidCapable;
  const finish = (truncated, tier, model) => { if (res.headersSent) { res.write("data: " + JSON.stringify({ done: true, truncated: !!truncated, tier: tier, model: model || "" }) + "\n\n"); res.end(); } };

  // ① 有料キー(Pro/検索)
  if (usePaid) {
    const out = await callGeminiStream(paidKey, models, parts, mode, effSearch, maxTokens, tb, res, deadline);
    if (out.started) { if (effSearch) await bumpPaidUsage(g.tid); finish(out.truncated, "paid", out.model); return; }
  }
  // ② 無料キー(Flash) → ①失敗のフォールバック。★全キーを必ず試す(1キーの404/429で諦めない)。
  const start = _freeStart % freeKeys.length;   // 前回成功キーから開始(枠切れキーの無駄な巡回を減らす)
  let quotaAll = true;
  for (let i = 0; i < freeKeys.length; i++) {
    const idx = (start + i) % freeKeys.length;
    if (pastDeadline(deadline)) break;
    const out = await callGeminiStream(freeKeys[idx], freeModels, parts, "flash", false, maxTokens, tb, res, deadline);
    if (out.started) { _freeStart = idx; clearFreeExhausted(g.tid); finish(out.truncated, "free", out.model); return; }
    if (!out.quota) quotaAll = false;   // 実エラー(404等)があった。それでも次のキーを試す
  }
  // 全無料キーで失敗 → 有料キーを最後の砦に
  if (paidKey && !pastDeadline(deadline)) { const out = await callGeminiStream(paidKey, freeModels, parts, "flash", false, maxTokens, tb, res, deadline); if (out.started) { finish(out.truncated, "paid", out.model); return; } }
  if (quotaAll) { await markFreeExhausted(g.tid); }
  // 一度も本文を送れていない(ヘッダ未送信) → JSONエラーで返す
  if (!res.headersSent) return res.status(429).json({ error: "ただいまAIが混み合っています。時間をおいて再度お試しください。" });
  res.end();
});

/* Cloud Vision OCR プロキシ: POST {imageBase64} → {text} */
exports.visionOcr = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const g = await checkPaid(await uidFromReq(req));
  if (g.err) return res.status(g.err[0]).json({ error: g.err[1] });
  const key = cfg().vision && cfg().vision.key;
  if (!key) return res.status(500).json({ error: "サーバーのVisionキーが未設定です。" });
  const cap = await enforceUsage(g.tid, "vision", g.u && g.u.role);
  if (!cap.ok) return res.status(429).json({ error: usageErrMsg(cap) });
  const r = await fetch("https://vision.googleapis.com/v1/images:annotate?key=" + encodeURIComponent(key), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requests: [{ image: { content: (req.body && req.body.imageBase64) || "" }, features: [{ type: "DOCUMENT_TEXT_DETECTION" }], imageContext: { languageHints: ["ja", "en"] } }] }),
  });
  if (!r.ok) return res.status(502).json({ error: "OCRエラー (" + r.status + ")" });
  const j = await r.json();
  const r0 = (j.responses || [])[0] || {};
  const text = (r0.fullTextAnnotation && r0.fullTextAnnotation.text) || ((r0.textAnnotations || [])[0] || {}).description || "";
  return res.json({ text: text });
});


/* 個人版(Google Play)サブスクの購入検証・承認。
   POST {token, sku} → Google Play Developer API で定期購入の状態を確認し、
   未承認なら acknowledge する。ログイン不要(有効な purchaseToken が本人性の担保)。
   ※事前準備: (1)functions のサービスアカウントを Play Console の
     「API アクセス」でユーザー招待し「財務データ/注文の閲覧」権限付与、
     (2)Google Play Android Developer API を GCP で有効化。 */
exports.verifyPlaySub = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const PKG = "com.cablueie.mechanoai";
  const token = (req.body && req.body.token) || "";
  const sku = (req.body && req.body.sku) || "personal_monthly";
  if (!token) return res.status(400).json({ error: "purchaseToken がありません。" });
  try {
    const { google } = require("googleapis");   // 遅延require(他関数のコールドスタートに影響させない)
    const auth = new google.auth.GoogleAuth({ scopes: ["https://www.googleapis.com/auth/androidpublisher"] });
    const ap = google.androidpublisher({ version: "v3", auth });
    // subscriptionsv2: token だけで購入全体の状態を取得できる
    const r = await ap.purchases.subscriptionsv2.get({ packageName: PKG, token });
    const d = r.data || {};
    const state = d.subscriptionState || "";
    const active = state === "SUBSCRIPTION_STATE_ACTIVE" || state === "SUBSCRIPTION_STATE_IN_GRACE_PERIOD";
    // 未承認なら acknowledge(3日以内に承認しないと自動返金される)
    if (d.acknowledgementState === "ACKNOWLEDGEMENT_STATE_PENDING") {
      try { await ap.purchases.subscriptions.acknowledge({ packageName: PKG, subscriptionId: sku, token, requestBody: {} }); } catch (e) {}
    }
    const expiry = (d.lineItems && d.lineItems[0] && d.lineItems[0].expiryTime) || null;
    return res.json({ ok: active, state: state, expiry: expiry });
  } catch (e) {
    return res.status(500).json({ error: "検証エラー: " + String((e && e.message) || e) });
  }
});

/* 部品の実写画像検索(Google Custom Search): POST {q, num} → {items:[{thumb,link,ctx,title}]}。
   契約中の店舗は自前キー不要で使える(運営のキーをサーバー側で使用)。 */
exports.imageSearch = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const g = await checkPaid(await uidFromReq(req));
  if (g.err) return res.status(g.err[0]).json({ error: g.err[1] });
  const c = cfg().cse || {};
  if (!c.key || !c.cx) return res.status(500).json({ error: "サーバーの画像検索キーが未設定です。" });
  const cap = await enforceUsage(g.tid, "image", g.u && g.u.role);
  if (!cap.ok) return res.status(429).json({ error: usageErrMsg(cap) });
  const q = String((req.body && req.body.q) || "").slice(0, 200);
  if (!q) return res.json({ items: [] });
  const num = Math.min(Math.max(parseInt((req.body && req.body.num) || 3, 10) || 3, 1), 10);
  const url = "https://www.googleapis.com/customsearch/v1?searchType=image&safe=active&num=" + num +
    "&key=" + encodeURIComponent(c.key) + "&cx=" + encodeURIComponent(c.cx) + "&q=" + encodeURIComponent(q);
  let r;
  try { r = await fetch(url); } catch (e) { return res.status(502).json({ error: "画像検索に接続できませんでした。" }); }
  if (!r.ok) {
    let reason = "";
    try { const ej = await r.json(); reason = (ej.error && ej.error.message) || ""; } catch (_) {}
    if (r.status === 429 || /quota|rate limit/i.test(reason)) return res.status(429).json({ error: "本日の画像検索の上限に達しました。明日また使えます。" });
    return res.status(502).json({ error: "画像検索エラー (" + r.status + ")" });
  }
  const j = await r.json();
  const items = (j.items || []).map((it) => ({
    thumb: (it.image && it.image.thumbnailLink) || it.link,
    link: it.link,
    ctx: (it.image && it.image.contextLink) || it.link,
    title: it.title || "",
  })).filter((x) => x.thumb);
  return res.json({ items: items });
});

/* ===================== 国土交通省のリコール届出を型式で照合する =====================
   車検証から拾った型式だけで引けるようにして、利用者には何も入力させない。
   ・国交省のリコール情報検索(renrakuda)が内部で使っているデータ取得口を叩く。
     公式に案内されたAPIではないので、先方の都合で変わりうる。失敗したら画面側は
     従来どおり外部リンクに落とす(落ちない作りにしておくこと)。
   ・応答は1回4秒ほど・200KB超あるため、型式ごとにFirestoreへ7日キャッシュする。
     これで国交省へ出ていくのは型式1つにつき週1回程度に収まる。
   ・車台番号はサーバーに送らせない。範囲内かどうかの判定はブラウザ側で行う。
     送る必要が無いうえ、端末の外に出さずに済む。
   ・国交省のコンテンツは公共データ利用規約(PDL1.0)。出典の表示が要るので、
     画面には必ず出典とリンクを出すこと(app.js側で出している)。
   ・先方は「18時〜翌8時頃はデータ更新で繋がりにくい」と告知しているが、
     キャッシュがあるので通常の利用では影響しない。 */
const MLIT_RECALL_API = "https://renrakuda.mlit.go.jp/mt/mt-estraier.cgi";
const MLIT_RECALL_TTL = 7 * 24 * 3600 * 1000;   // 7日

/* 型式の表記ゆれを吸収する。全角→半角、各種ダッシュ→ハイフン、空白除去、大文字化。
   OCRやユーザー入力で全角やダッシュ違いが混ざるため、照合前に必ず通す。 */
function normKata(s) {
  return String(s || "")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[‐‑‒–—―ー−]/g, "-")
    .replace(/\s+/g, "")
    .toUpperCase();
}
/* 排ガス記号(ハイフンより前)を落とした部分。DBA-LA150S → LA150S。
   車検証の読み取りで排ガス記号が欠けることがあるので、照合はこの部分で行う。
   国交省側も排ガス記号なしで引ける(LA150S と DBA-LA150S で同じ結果)。 */
const kataCore = (s) => normKata(s).split("-").pop();

/* 国交省の応答は前後にHTMLの空白が付き、配列の末尾カンマも残っているため、
   素の JSON.parse では読めない。中括弧の範囲を切り出して末尾カンマを落とす。 */
function parseMlitJson(text) {
  const s = String(text);
  const i = s.indexOf("{"), j = s.lastIndexOf("}");
  if (i < 0 || j <= i) throw new Error("応答の形式が変わっています");
  return JSON.parse(s.slice(i, j + 1).replace(/,\s*([}\]])/g, "$1"));
}

/* 国交省から型式ぶんの届出を取り、画面に出すぶんだけに削る。
   生の応答は typeList〜typeList60 に全型式(1件の届出で50型式を超えることがある)が
   入っていて200KBを超えるので、自分の型式ぶんだけ残さないとキャッシュに入らない。 */
async function mlitRecalls(kata) {
  const u = new URL(MLIT_RECALL_API);
  const params = {
    blog_id: "4", model_name: kata, notification_date: "0000/00/00 9999/12/31",
    class: "recalldatacar", offset: "1", limit: "20",
    order_by: "recall_data_car_mlit_notification_date", order_condition: "STRD",
  };
  Object.keys(params).forEach((k) => u.searchParams.set(k, params[k]));
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);   // 先方が重い時に関数を巻き込まない
  let r;
  try { r = await fetch(u.toString(), { signal: ctl.signal }); }
  catch (e) { throw new Error(ctl.signal.aborted ? "国土交通省のサーバーが応答しませんでした" : "国土交通省のサーバーに接続できませんでした"); }
  finally { clearTimeout(timer); }
  if (!r.ok) throw new Error("国土交通省のサーバーから取得できませんでした(" + r.status + ")");
  const rows = (parseMlitJson(await r.text()).data) || [];
  const core = kataCore(kata);
  const items = rows.map((rec) => {
    const g = (k) => rec["recall_data_car_mlit_" + k] || "";
    // 自分の型式の明細だけ拾う(型式ごとに車台番号の範囲が違う)
    const models = [];
    Object.keys(rec).forEach((k) => {
      if (!/^typeList\d*$/.test(k) || !Array.isArray(rec[k])) return;
      rec[k].forEach((t) => {
        const name = t.recall_type_data_car_mlit_model_name || "";
        if (kataCore(name) !== core) return;
        const ck = Object.keys(t).filter((x) => x.endsWith("chassis_list"))[0];
        const ranges = ((ck && t[ck]) || []).map((c) => ({
          from: String(c.mst_chassis_car_mlit_chassis_no_from || "").trim(),
          to: String(c.mst_chassis_car_mlit_chassis_to_to || "").trim(),
        })).filter((x) => x.from);
        models.push({ name: normKata(name), common: String(t.recall_type_data_car_mlit_common_name || ""), ranges: ranges });
      });
    });
    // PDFは file_name に <a href="../recallpdf/1153210.pdf"> の形で入っている。
    // 実体は /renrakuda/recallpdf/ 配下。../ のまま組み立てると404になるので番号だけ拾う
    const f = (String(g("file_name")).match(/recallpdf\/([0-9A-Za-z_-]+\.pdf)/i) || [])[1] || "";
    return {
      date: String(g("notification_date")),
      device: String(g("defective_device")),
      no: String(g("notification_no")),
      cars: String(g("recall_car_count")),
      kind: String(g("recall_campaign_flag")) === "1" ? "リコール" : "改善対策等",
      situation: String(g("situation_explanatory_text")).slice(0, 1200),
      measures: String(g("measures_explanatory_text")).slice(0, 600),
      pdf: f ? "https://renrakuda.mlit.go.jp/renrakuda/recallpdf/" + f : "",
      models: models,
    };
  }).filter((x) => x.models.length);   // 自分の型式が入っていない届出は出さない
  // 総件数は1件目の count に入っている(取得したのは最大20件ぶん)
  const total = rows.length ? (Number(rows[0].count) || rows.length) : 0;
  return { items: items, total: total };
}

/* 型式ごとに7日キャッシュして返す。キャッシュの書き込みに失敗しても結果は返す。 */
async function recallForKata(db, kata) {
  const key = normKata(kata);
  if (!key) return { items: [], total: 0 };
  const ref = db.collection("recallCache").doc(key.replace(/[^0-9A-Z-]/g, "_"));
  const now = Date.now();
  const snap = await ref.get().catch(() => null);
  if (snap && snap.exists) {
    const d = snap.data() || {};
    if (d.fetchedAt && now - d.fetchedAt < MLIT_RECALL_TTL) {
      return { items: d.items || [], total: d.total || 0, cached: true, at: d.fetchedAt };
    }
  }
  const got = await mlitRecalls(key);
  await ref.set({ fetchedAt: now, kata: key, total: got.total, items: got.items }).catch(() => {});
  return { items: got.items, total: got.total, cached: false, at: now };
}

/* POST {kata} → {kata,total,items,source}。車台番号は受け取らない(ブラウザ側で照合する)。 */
exports.recallLookup = functions.region(REGION).runWith({ timeoutSeconds: 60, memory: "256MB" }).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const kata = String((req.body && req.body.kata) || "").slice(0, 40);
  if (!normKata(kata)) return res.status(400).json({ error: "型式がありません。" });
  try {
    const out = await recallForKata(admin.firestore(), kata);
    console.log("[recall] " + normKata(kata) + " hit=" + out.items.length + "/" + out.total + (out.cached ? " (cache)" : " (mlit)"));
    return res.json({
      kata: normKata(kata), total: out.total, items: out.items, cached: !!out.cached,
      source: { name: "国土交通省 自動車不具合情報ホットライン", url: "https://renrakuda.mlit.go.jp/renrakuda/recall-search.html" },
    });
  } catch (e) {
    console.warn("[recall] ng " + normKata(kata) + " " + (e.message || e));
    return res.status(502).json({ error: String(e.message || e) });
  }
});

/* メンバーの一時パスワード発行: POST {targetUid} → {password}。
   代表管理者(admin)は自店舗のメンバーのみ、運営(super)は全員に対して実行可。
   メール配信に依存せず、その場でパスワードを再設定して管理者に知らせる(＝忘れた+メール来ない を解決)。 */
exports.setMemberPassword = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const me = (await db.collection("users").doc(uid).get()).data();
  if (!me) return res.status(403).json({ error: "有効なアカウントではありません。" });
  const isSuper = me.role === "super";
  const isAdmin = me.role === "admin";
  // 運営(super)は active フラグに関わらず許可。代表管理者は active===true 必須。
  if (!isSuper && me.active !== true) return res.status(403).json({ error: "有効なアカウントではありません。" });
  if (!isSuper && !isAdmin) return res.status(403).json({ error: "代表管理者または運営のみ実行できます。" });
  const targetUid = String((req.body && req.body.targetUid) || "");
  if (!targetUid) return res.status(400).json({ error: "対象ユーザーが指定されていません。" });
  if (targetUid === uid) return res.status(400).json({ error: "自分自身には発行できません。ログイン中の方はアプリの「パスワードを忘れた」をご利用ください。" });
  const target = (await db.collection("users").doc(targetUid).get()).data();
  if (!target) return res.status(404).json({ error: "対象ユーザーが見つかりません。" });
  // 代表管理者は「同じ店舗のメンバー」に限定。運営(super)への操作は不可(運営は対象外)。
  if (!isSuper) {
    if (target.tenantId !== me.tenantId) return res.status(403).json({ error: "自分の店舗のメンバーのみ対象にできます。" });
    if (target.role === "super") return res.status(403).json({ error: "この相手には実行できません。" });
  }
  // 読みやすい一時パスワードを生成(紛らわしい文字は除外)
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  let pw = "";
  for (let i = 0; i < 10; i++) pw += chars[Math.floor(Math.random() * chars.length)];
  try {
    await admin.auth().updateUser(targetUid, { password: pw });
    await db.collection("users").doc(targetUid).set({ pwResetAt: Date.now(), pwResetBy: uid }, { merge: true });
    return res.json({ password: pw });
  } catch (e) {
    return res.status(500).json({ error: "パスワード発行に失敗しました: " + (e.message || String(e)) });
  }
});

/* 本人のメールアドレス変更: POST {email} → Auth と users/{uid}.email を同時更新。
   認証済み本人のみ(uidはIDトークンから)。Firestoreルール上クライアントからは email を書けないためサーバーで実施。 */
exports.changeMyEmail = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const email = String((req.body && req.body.email) || "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "メールアドレスの形式が正しくありません。" });
  try {
    await admin.auth().updateUser(uid, { email: email, emailVerified: false });
    await admin.firestore().collection("users").doc(uid).set({ email: email }, { merge: true });
    return res.json({ ok: true });
  } catch (e) {
    if (e && e.code === "auth/email-already-exists") return res.status(409).json({ error: "このメールアドレスは既に使われています。" });
    if (e && e.code === "auth/invalid-email") return res.status(400).json({ error: "メールアドレスの形式が正しくありません。" });
    return res.status(500).json({ error: "変更に失敗しました: " + (e.message || String(e)) });
  }
});

/* Stripe Checkout セッション作成: POST {plan:"monthly"|"yearly", email} → {url}。代表管理者のみ。 */
exports.createCheckout = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const u = (await db.collection("users").doc(uid).get()).data();
  if (!u || !u.tenantId) return res.status(403).json({ error: "所属がありません。" });
  if (!(u.role === "admin" || u.role === "super")) return res.status(403).json({ error: "代表管理者のみ手続きできます。" });
  const data = req.body || {};
  const stripe = require("stripe")(cfg().stripe.secret);
  // tier: "na"|"turbo"|"twinturbo"(既定na) / plan: "yearly"|"monthly"
  const tier = ["na", "turbo", "twinturbo"].includes(data.tier) ? data.tier : "na";
  const interval = (data.plan === "yearly") ? "year" : "month";
  const P = cfg().stripe.prices[tier] || {};
  const priceId = P[interval] || ((interval === "year") ? cfg().stripe.price_year : cfg().stripe.price_month);
  if (!priceId) return res.status(500).json({ error: "価格(Price)が未設定です。" });
  const email = data.email || u.email;
  const tid = u.tenantId;
  try {
    // 顧客(Customer)を用意(店舗ごとに再利用)
    const tRef = db.collection("tenants").doc(tid);
    const tData = (await tRef.get()).data() || {};
    let customerId = tData.stripeCustomerId;
    if (customerId) { try { await stripe.customers.update(customerId, { email: email, preferred_locales: ["ja"] }); } catch (e) { customerId = null; } }
    if (!customerId) {
      const c = await stripe.customers.create({ email: email, preferred_locales: ["ja"], metadata: { tenantId: tid } });
      customerId = c.id;
      await tRef.set({ stripeCustomerId: customerId }, { merge: true });
    }
    // ★プラン変更: 既に有効な契約がある場合は「新規作成」せず既存サブスクの price を更新する。
    //   → 契約が2本並ぶ二重課金を防ぐ。差額はStripeが日割り精算(次回請求に計上)。
    const existSubs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 10 });
    const existingSub = (existSubs.data || []).find((s) => ["active", "trialing", "past_due", "unpaid"].includes(s.status));
    if (existingSub) {
      const mainItem = existingSub.items.data.find((it) => tierFromPriceId(it.price.id)) || existingSub.items.data[0];
      const items = [{ id: mainItem.id, price: priceId }];
      // プラン変更で不要になった席item(ツインターボ以外/間隔変更)を掃除
      const seatMonth = process.env.STRIPE_PRICE_SEAT_MONTH, seatYear = process.env.STRIPE_PRICE_SEAT_YEAR;
      existingSub.items.data.forEach((it) => {
        if ((it.price.id === seatMonth || it.price.id === seatYear) && tier !== "twinturbo") items.push({ id: it.id, deleted: true });
      });
      const upd = await stripe.subscriptions.update(existingSub.id, {
        items: items,
        proration_behavior: "create_prorations",   // 差額は次回請求にまとめて計上
        metadata: { tenantId: tid, aiPlan: tier },
      });
      const until = upd.current_period_end ? upd.current_period_end * 1000 : (Number(tData.paidUntil) || null);
      await tRef.set({ plan: "active", aiPlan: tier, aiPaidFallback: (tier !== "na"), paidUntil: until }, { merge: true });
      return res.json({ updated: true, tier: tier });
    }
    // 請求書送付方式のサブスク。請求書ページでカード/銀行振込/コンビニを選べる。
    const sub = await stripe.subscriptions.create({
      customer: customerId,
      items: [{ price: priceId }],
      trial_period_days: 7,          // ★契約から7日間は無料トライアル(status:trialing)。8日目に初回請求書。
      collection_method: "send_invoice",
      days_until_due: 14,
      metadata: { tenantId: tid, aiPlan: tier },   // 購入プランをwebフックで店舗に反映
      payment_settings: {
        payment_method_types: ["card", "customer_balance"],
        save_default_payment_method: "on_subscription",
        payment_method_options: {
          customer_balance: { bank_transfer: { type: "jp_bank_transfer" }, funding_type: "bank_transfer" },
        },
      },
      expand: ["latest_invoice"],
    });
    // トライアル中は初回請求が¥0のため請求書は送らない。実請求(amount_due>0)がある時だけ送付。
    const trial = sub.status === "trialing";
    let inv = sub.latest_invoice, url = null, invoiceSent = false;
    if (inv && (inv.amount_due || 0) > 0) {
      if (inv.status === "draft") { try { inv = await stripe.invoices.finalizeInvoice(inv.id); } catch (e) {} }
      if (inv && inv.id) { try { await stripe.invoices.sendInvoice(inv.id); invoiceSent = true; } catch (e) {} }
      url = inv && (inv.hosted_invoice_url || null);
    }
    return res.json({ url: url, invoiceSent: invoiceSent, trial: trial, trialEnd: sub.trial_end || null });
  } catch (e) {
    return res.status(500).json({ error: "請求書の作成に失敗: " + (e.message || e) });
  }
});

/* =========================================================================
   契約者の自動オンボーディング(専用リンク方式)。
   法人LPで「契約希望」が届いたら、テナント＋Stripe 7日トライアルを自動作成し、
   専用セットアップリンク(トークン)とログインIDを発行してメール送信。
   相手はリンクでパスワードだけ設定→即ログイン→7日お試し→8日目に決済(既存Stripe)。
   ========================================================================= */
const crypto = require("crypto");
function planCodeFromLabel(s) { s = String(s || ""); if (/ツイン|twin/i.test(s)) return "twinturbo"; if (/ターボ|turbo/i.test(s)) return "turbo"; return "na"; }
function planLabelFromCode(c) { return c === "twinturbo" ? "ツインターボ" : c === "turbo" ? "ターボ" : "NA"; }
function asciiSlug(s) { const a = (String(s || "").match(/[a-zA-Z0-9]+/g) || []).join("").toLowerCase().slice(0, 12); return a || "shop"; }
async function genLoginId(db, company) {
  const base = asciiSlug(company);
  for (let i = 0; i < 15; i++) {
    const cand = base + "-" + Math.random().toString(36).slice(2, 6);
    const q = await db.collection("users").where("loginId", "==", cand).limit(1).get();
    if (q.empty) return cand;
  }
  return base + "-" + Date.now().toString(36).slice(-5);
}
// 会社名ベースのシンプルな店舗コード(テナントID)を生成。既存のIDやコードと重複しないもの。
async function genTenantId(db, company) {
  const base = asciiSlug(company);
  const cands = [];
  if (base !== "shop") cands.push(base);
  for (let i = 0; i < 40; i++) cands.push(base + (Math.floor(Math.random() * 9000) + 1000));
  for (const c of cands) {
    const doc = await db.collection("tenants").doc(c).get();
    if (doc.exists) continue;
    const codeDup = await db.collection("tenants").where("code", "==", c).limit(1).get();
    if (codeDup.empty) return c;
  }
  return base + "-" + Date.now().toString(36).slice(-5);
}
/* 会社名の突き合わせ用キー。「株式会社」などの法人格と空白を外して比べる。
   営業リストは「〇〇自動車」、申込は「株式会社〇〇自動車」のように揺れるため。 */
const leadNameKey = (s) => String(s || "").toLowerCase()
  .replace(/[\s\u3000]/g, "")
  .replace(/株式会社|有限会社|合同会社|（株）|\(株\)|（有）|\(有\)|（合）|\(合\)/g, "");

/* 契約・トライアルが始まった会社を、見込み客リストの該当する枠へ移す。
   これが無いと、もう客になった相手が営業コンソールの「見込み」や「アプローチ中」に
   残り続け、件数も送信対象の判断も狂う。
   突き合わせはメールを優先。メールで当たらない時だけ会社名で探し、
   同名が複数ある時は動かさない(別会社を巻き込まないため)。
   失敗しても絶対に呼び出し元を止めないこと(契約処理・決済処理の本筋ではない)。 */
async function moveLeadStage(db, info, status, noteLine) {
  try {
    const email = String((info && info.email) || "").trim().toLowerCase();
    const key = leadNameKey((info && info.company) || "");
    if (!email && !key) return 0;
    const snap = await db.collection("salesLeads").limit(1000).get();
    let hits = snap.docs.filter((d) => email && String((d.data() || {}).email || "").trim().toLowerCase() === email);
    if (!hits.length && key) {
      const byName = snap.docs.filter((d) => leadNameKey((d.data() || {}).company) === key);
      if (byName.length === 1) hits = byName;
      else if (byName.length > 1) console.log("見込み客の会社名が複数一致。安全のため動かさない:", info.company);
    }
    let n = 0;
    for (const d of hits) {
      const l = d.data() || {};
      if (l.status === status) continue;
      const note = noteLine ? (String(l.note || "") + (l.note ? "\n" : "") + noteLine) : l.note;
      await d.ref.set({ status: status, note: String(note || "").slice(0, 4000), updatedAt: Date.now() }, { merge: true });
      n++;
    }
    if (n) console.log("見込み客を「" + status + "」へ移動: " + n + "件 " + (email || info.company));
    return n;
  } catch (e) { console.error("moveLeadStage失敗", e); return 0; }
}

// 契約者のテナントとStripeトライアルを自動作成し、オンボーディング用トークンを発行して返す。
async function provisionContract(db, info) {
  const planCode = planCodeFromLabel(info.plan);
  const tid = await genTenantId(db, info.company);
  let stripeCustomerId = null, trialEnd = null;
  // 個人版(Pocket)はStripeの請求書サブスクを作らない(＝勝手に請求されない)。
  //  7日間はFirestoreのトライアルのみ。8日目以降の課金はアプリ内 createPocketCheckout(Stripe Checkout)で行う。
  const isPersonal = info.edition === "personal";
  if (!isPersonal) {
    try {
      const stripe = require("stripe")(cfg().stripe.secret);
      const c = await stripe.customers.create({ email: info.email, preferred_locales: ["ja"], metadata: { tenantId: tid, company: info.company } });
      stripeCustomerId = c.id;
      const P = cfg().stripe.prices[planCode] || {};
      const priceId = P.month || cfg().stripe.price_month;
      if (priceId) {
        const sub = await stripe.subscriptions.create({
          customer: c.id, items: [{ price: priceId }], trial_period_days: 7,
          collection_method: "send_invoice", days_until_due: 14,
          metadata: { tenantId: tid, aiPlan: planCode },
          payment_settings: {
            payment_method_types: ["card", "customer_balance"],
            save_default_payment_method: "on_subscription",
            payment_method_options: { customer_balance: { bank_transfer: { type: "jp_bank_transfer" }, funding_type: "bank_transfer" } },
          },
        });
        trialEnd = sub.trial_end ? sub.trial_end * 1000 : null;
      }
    } catch (e) { console.error("provision Stripe失敗", e); }
  }
  if (!trialEnd) trialEnd = Date.now() + 7 * 86400000;
  const loginId = await genLoginId(db, info.company);
  const edition = info.edition === "personal" ? "personal" : "works";
  await db.collection("tenants").doc(tid).set({
    name: info.company, aiPlan: planCode, plan: "trial", aiPaidFallback: (planCode !== "na"),
    paidUntil: trialEnd, stripeCustomerId: stripeCustomerId, seats: 1,
    edition: edition,   // personal=Pocket専用 / works=法人。ログイン時にアプリ版と突き合わせて相互ログインを防ぐ。
    // Pocket(個人版)は自動発行なので運営承認は不要 → 発行時点で有効化する(運営コンソールで「承認待ち」と誤表示されるのを防ぐ)。
    active: isPersonal ? true : false,
    provisioned: true, provisionedAt: Date.now(), contactEmail: info.email,
  }, { merge: true });
  const token = crypto.randomBytes(24).toString("hex");
  await db.collection("onboardTokens").doc(token).set({
    tid, email: String(info.email || "").toLowerCase(), name: info.name || "", company: info.company,
    planCode, loginId, used: false, exp: Date.now() + 14 * 86400000, createdAt: Date.now(),
  });
  // 営業リスト側の枠も動かす。ここはまだ無料トライアルなので「契約」ではなく「お試し中」。
  await moveLeadStage(db, info, "お試し中", jstDateText(Date.now()) + " 無料トライアル開始(店舗コード " + tid + ")");
  return { token, loginId, planCode, trialEnd, tid };
}

// 契約者アカウントを直接発行(テナント＋7日トライアル＋Authユーザー＋初期パスワード)し、
// ログイン情報＋アプリQR＋案内メール本文一式を返す。自動返信・営業コンソール両方で共用。
async function issueContractAccount(db, info) {
  const pr = await provisionContract(db, info);
  const planLabel = planLabelFromCode(pr.planCode);
  const email = String(info.email || "").trim().toLowerCase();
  const name = String(info.name || "").trim();
  const company = String(info.company || "").trim();
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  let pw = ""; for (let i = 0; i < 10; i++) pw += chars[Math.floor(Math.random() * chars.length)];
  let uid = null, existedInAuth = false;
  try { const u = await admin.auth().getUserByEmail(email); uid = u.uid; existedInAuth = true; }
  catch (e) { uid = null; }
  if (existedInAuth) {
    // ★乗っ取り防止(厳格)★ 既に存在するアカウントのパスワード・役割・IDは、契約発行フローからは一切上書きしない。
    //   これをしないと「自分のメールで契約申込/テスト発行」→ 既存ログインのパスワードが勝手に変わる事故が起きる。
    //   既存Authが1件でもあれば自動発行は中止し、フォールバック(手動対応/受付メール)に回す。
    const existing = await db.collection("users").doc(uid).get();
    if (existing.exists && (existing.data() || {}).role === "super") {
      throw new Error("このメールアドレスは運営アカウントです。契約発行の対象にできません。");
    }
    throw new Error("このメールアドレスは既に登録済みです。既存ログイン(パスワード/ID)を保護するため自動発行を中止しました。別のメールで発行するか、手動でご対応ください。");
  }
  const u = await admin.auth().createUser({ email, password: pw, displayName: name || company });
  uid = u.uid;
  const edition = info.edition === "personal" ? "personal" : "works";
  // Pocket(個人版)はログインID＝申込メールアドレス。法人はテナント発行のログインID。
  let loginId = edition === "personal" ? email : pr.loginId;
  const dup = await db.collection("users").where("loginId", "==", loginId).limit(1).get();
  if (!dup.empty && dup.docs[0].id !== uid) loginId = loginId + "-" + Math.random().toString(36).slice(2, 5);
  await db.collection("users").doc(uid).set({ name: name || company, email, tenantId: pr.tid, role: "admin", active: true, rejected: false, loginId, deviceLimit: 2, edition: edition, createdAt: Date.now() }, { merge: true });
  try { await db.collection("onboardTokens").doc(pr.token).set({ used: true }, { merge: true }); } catch (e) {}
  const appUrl = (cfg().app.url || "https://mechanoai-cablueie.com/").replace(/\/?$/, "/");
  const corpUrl = appUrl + "?corp=1";
  const qrUrl = "https://quickchart.io/qr?size=300&margin=1&text=" + encodeURIComponent(corpUrl);
  const storeCode = pr.tid;   // 店舗コード(従業員の参加用) = テナントID
  // 個人版(Pocket)は専用の案内メール(店舗コード・従業員参加の説明なし)。IDはPocket専用。
  if (edition === "personal") {
    const subjectP = "【メカノAI Pocket】ログイン情報のご案内";
    const bodyP = (name ? name + " 様" : "お客様") + "\n\n" +
      "この度はメカノAI Pocket（個人版）にお申し込みいただき、誠にありがとうございます。\n" +
      "下記の情報で、すぐにご利用いただけます。\n\n" +
      "▼ログインID\n" + loginId + "\n\n" +
      "▼初期パスワード\n" + pw + "\n（安全のため、初回ログイン後に『設定タブ → 🔑パスワードを変更』で任意のパスワードへ変更してください）\n\n" +
      "▼ご利用方法\n" + appUrl + "\n　アプリを開き「Pocket ＞ ログイン」から上記ID・パスワードでログインしてください。\n\n" +
      "▼ご料金\n7日間は無料でお試しいただけます（以降は月額¥500）。\n\n" +
      "※このID・パスワードは個人版(Pocket)専用です。法人版(Works)ではご利用いただけません。\n\n" +
      "▼詳しい使い方\n" + appUrl + "manual.html\n\n" +
      MAIL_SIGN;
    return { loginId, email, password: pw, planLabel, tid: pr.tid, corpUrl: appUrl, qrUrl, subject: subjectP, body: bodyP };
  }
  const subject = "【メカノAI】お申し込みありがとうございます（ログイン情報のご案内）";
  const body = (name ? name + " 様" : company + " 御中") + "\n\n" +
    "この度はメカノAI（" + planLabel + "プラン）にお申し込みいただき、誠にありがとうございます。\n" +
    "下記の情報で、すぐにご利用いただけます。\n\n" +
    "▼ログインID\n" + loginId + "\n（メールアドレス " + email + " でもログインできます）\n\n" +
    "▼初期パスワード\n" + pw + "\n（安全のため、初回ログイン後に『設定 → クラウド同期 → 🔑パスワード変更』で任意のパスワードへ変更してください）\n\n" +
    "▼店舗コード（従業員の参加用）\n" + storeCode + "\n（従業員の方は、アプリの『設定 → クラウド同期 → 会社に参加』で、この店舗コードとご自身のメール・パスワードを入力して参加を申請します。代表管理者であるあなたが承認すると、車両データや申し送りが社内メンバー全員で共有されます）\n\n" +
    "▼ご契約プラン\n" + planLabel + "（お申し込みから7日間は無料でお試しいただけます。初回のご請求は8日目からで、請求書をメールでお送りします）\n\n" +
    "▼アプリを開く\n" + corpUrl + "\n" +
    "　スマホで下のQRコードを読み取っても開けます（社内メンバーへの参加案内にもお使いいただけます）:\n" + qrUrl + "\n\n" +
    "▼はじめ方\n① 設定 → クラウド同期 でログイン → 車検証をスキャンして開始。\n② 従業員の方は同じ画面の『会社に参加』から、上記の店舗コードで参加申請 →（代表管理者の）あなたが承認すると追加されます。\n\n" +
    "▼詳しい使い方・導入ガイド\n" + appUrl + "manual.html\n（初期設定から日々の使い方まで、画像つきで詳しく説明しています）\n\n" +
    MAIL_SIGN;
  return { loginId, email, password: pw, planLabel, tid: pr.tid, corpUrl, qrUrl, subject, body };
}

// 専用リンクを開いた時: トークンの内容(会社名・プラン・メール・ログインID)を返す。
exports.onboardStart = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const token = String((req.query && req.query.t) || (req.body && req.body.t) || "").trim();
  if (!token) return res.status(400).json({ error: "リンクが正しくありません。" });
  const db = admin.firestore();
  const d = (await db.collection("onboardTokens").doc(token).get()).data();
  if (!d) return res.status(404).json({ error: "リンクが無効です。お手数ですがお問い合わせください。" });
  if (d.used) return res.status(409).json({ error: "このリンクは既にセットアップ済みです。ログインしてご利用ください。" });
  if (d.exp && Date.now() > d.exp) return res.status(410).json({ error: "リンクの有効期限が切れています。お問い合わせください。" });
  return res.json({ ok: true, company: d.company, email: d.email, name: d.name || "", loginId: d.loginId, planLabel: planLabelFromCode(d.planCode) });
});

// パスワード設定後: 作成済みのFirebase認証アカウント(idToken)にadmin権限とテナントを付与し有効化。
exports.onboardActivate = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "POSTのみ。" });
  const b = req.body || {};
  const token = String(b.t || "").trim();
  const idToken = String(b.idToken || "").trim();
  if (!token || !idToken) return res.status(400).json({ error: "情報が不足しています。" });
  const db = admin.firestore();
  const ref = db.collection("onboardTokens").doc(token);
  const d = (await ref.get()).data();
  if (!d) return res.status(404).json({ error: "リンクが無効です。" });
  if (d.used) return res.status(409).json({ error: "既にセットアップ済みです。" });
  if (d.exp && Date.now() > d.exp) return res.status(410).json({ error: "リンクの有効期限が切れています。" });
  let decoded;
  try { decoded = await admin.auth().verifyIdToken(idToken); } catch (e) { return res.status(401).json({ error: "認証に失敗しました。" }); }
  const uid = decoded.uid;
  const email = String(decoded.email || "").toLowerCase();
  if (email !== String(d.email || "").toLowerCase()) return res.status(403).json({ error: "リンクのメールアドレスと一致しません。" });
  let loginId = d.loginId;
  const dup = await db.collection("users").where("loginId", "==", loginId).limit(1).get();
  if (!dup.empty && dup.docs[0].id !== uid) loginId = loginId + "-" + Math.random().toString(36).slice(2, 5);
  await db.collection("users").doc(uid).set({
    name: d.name || d.company, email: d.email, tenantId: d.tid, role: "admin",
    active: true, rejected: false, loginId: loginId, createdAt: Date.now(),
  }, { merge: true });
  await ref.set({ used: true, usedAt: Date.now(), uid: uid }, { merge: true });
  return res.json({ ok: true, tenantId: d.tid, loginId: loginId });
});

// ログインID → メールアドレス を引く(ログイン画面でID入力を許可するため)。
exports.loginIdLookup = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const id = String((req.body && req.body.loginId) || "").trim();
  if (!id) return res.status(400).json({ error: "IDを入力してください。" });
  const db = admin.firestore();
  const q = await db.collection("users").where("loginId", "==", id).limit(1).get();
  if (q.empty) return res.status(404).json({ error: "IDが見つかりません。" });
  return res.json({ email: q.docs[0].data().email || "" });
});

// 店舗コード(表示用の別名)を設定/変更する。
//  ・代表管理者(admin): 自店舗のみ、変更は1回だけ(2回目以降は運営へ)。
//  ・運営(super): 任意の店舗を何度でも変更可。
// ※実データのテナントID(ドキュメントID)は変えず、表示・参加用の別名 code を設定(データ移行不要)。
exports.setTenantCode = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "POSTのみ。" });
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const u = (await db.collection("users").doc(uid).get()).data();
  if (!u) return res.status(403).json({ error: "権限がありません。" });
  const isSup = u.role === "super";
  const tid = String((req.body && req.body.tid) || u.tenantId || "");
  if (!tid) return res.status(400).json({ error: "店舗が特定できません。" });
  if (!isSup && !(u.role === "admin" && u.tenantId === tid)) return res.status(403).json({ error: "代表管理者のみ変更できます。" });
  const tRef = db.collection("tenants").doc(tid);
  const t = (await tRef.get()).data() || {};
  if (!isSup && t.codeSetByAdmin) return res.status(409).json({ error: "店舗コードの変更は1回のみです。再変更は運営へお問い合わせください。" });
  let code = String((req.body && req.body.code) || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (code.length < 3 || code.length > 24) return res.status(400).json({ error: "コードは半角英数字・ハイフンで3〜24文字にしてください。" });
  if (code !== tid) {
    const asDoc = await tRef.firestore.collection("tenants").doc(code).get();
    if (asDoc.exists) return res.status(409).json({ error: "そのコードは既に使われています。別のコードをお試しください。" });
    const asCode = await db.collection("tenants").where("code", "==", code).limit(1).get();
    if (!asCode.empty && asCode.docs[0].id !== tid) return res.status(409).json({ error: "そのコードは既に使われています。別のコードをお試しください。" });
  }
  const patch = { code: code };
  if (!isSup) patch.codeSetByAdmin = true;   // 管理者の変更は1回で締める(super変更ではフラグを立てない=以後もsuperは可)
  await tRef.set(patch, { merge: true });
  return res.json({ ok: true, code: code, byAdminLocked: !isSup });
});

// 店舗コード(別名 or 実ID) → 実テナントID を解決(参加申請でコード入力を許可するため)。
exports.tenantResolve = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const q = String((req.query && req.query.q) || (req.body && req.body.q) || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  if (!q) return res.status(400).json({ error: "コードを入力してください。" });
  const db = admin.firestore();
  const doc = await db.collection("tenants").doc(q).get();
  if (doc.exists) return res.json({ tid: q });
  const byCode = await db.collection("tenants").where("code", "==", q).limit(1).get();
  if (!byCode.empty) return res.json({ tid: byCode.docs[0].id });
  return res.status(404).json({ error: "その店舗コードは見つかりません。" });
});

// ログイン中の本人が自分のログインIDを設定/変更する(重複不可)。
exports.setLoginId = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "POSTのみ。" });
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  let id = String((req.body && req.body.loginId) || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  if (id.length < 3 || id.length > 24) return res.status(400).json({ error: "IDは半角英数字・ハイフンで3〜24文字にしてください。" });
  const db = admin.firestore();
  const dup = await db.collection("users").where("loginId", "==", id).limit(1).get();
  if (!dup.empty && dup.docs[0].id !== uid) return res.status(409).json({ error: "このログインIDは既に使われています。別のIDをお試しください。" });
  await db.collection("users").doc(uid).set({ loginId: id }, { merge: true });
  return res.json({ ok: true, loginId: id });
});

// トライアル満了後の決済リンク(未払い/送付済みの請求書のURL)を返す。8日目の画面導線用。POST {tid}。
exports.getPayLink = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const u = (await db.collection("users").doc(uid).get()).data();
  const tid = (req.body && req.body.tid) || (u && u.tenantId);
  if (!u || !tid || (u.tenantId !== tid && u.role !== "super")) return res.status(403).json({ error: "権限がありません。" });
  const t = (await db.collection("tenants").doc(tid).get()).data() || {};
  if (!t.stripeCustomerId) return res.json({ url: null });
  try {
    const stripe = require("stripe")(cfg().stripe.secret);
    const invs = await stripe.invoices.list({ customer: t.stripeCustomerId, limit: 5 });
    const open = (invs.data || []).find((i) => i.status === "open") || (invs.data || []).find((i) => (i.amount_due || 0) > 0);
    return res.json({ url: open ? (open.hosted_invoice_url || null) : null });
  } catch (e) { return res.json({ url: null }); }
});

/* Stripeの現契約から店舗のプランを取り込んで同期(webフックの取りこぼし救済)。POST {tid}。
   運営(super) or 自店舗の代表管理者(admin)が実行可。契約のプラン(NA/ターボ/ツインターボ)・期限を反映する。 */
exports.syncPlan = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const me = (await db.collection("users").doc(uid).get()).data();
  const tid = (req.body || {}).tid;
  if (!tid) return res.status(400).json({ error: "店舗IDがありません。" });
  const allowed = me && (me.role === "super" || (me.role === "admin" && me.tenantId === tid));
  if (!allowed) return res.status(403).json({ error: "権限がありません。" });
  const tRef = db.collection("tenants").doc(tid);
  const t = (await tRef.get()).data() || {};
  if (!t.stripeCustomerId) return res.status(400).json({ error: "この店舗にStripe契約情報がありません（手動契約の可能性）。" });
  try {
    const stripe = require("stripe")(cfg().stripe.secret);
    const subs = await stripe.subscriptions.list({ customer: t.stripeCustomerId, status: "all", limit: 10 });
    const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due", "unpaid"].includes(s.status));
    if (!sub) return res.status(400).json({ error: "有効なStripe契約が見つかりません。" });
    // プラン判定: サブスクmetadata優先、無ければ price ID から判定
    let tier = (sub.metadata && sub.metadata.aiPlan) || "";
    if (!tier) { try { tier = tierFromPriceId(sub.items.data[0].price.id); } catch (e) {} }
    if (!tier) tier = "na";
    const until = sub.current_period_end ? sub.current_period_end * 1000 : null;
    const existing = Number(t.paidUntil) || 0;
    const patch = { plan: "active", paidUntil: Math.max(existing, Number(until) || 0) || null, aiPlan: tier, aiPaidFallback: (tier !== "na") };
    await tRef.set(patch, { merge: true });
    return res.json({ ok: true, aiPlan: tier, paidUntil: patch.paidUntil });
  } catch (e) { return res.status(500).json({ error: "同期に失敗: " + (e.message || e) }); }
});

/* 店舗の『追加端末数』(3台目以降の合計)をStripeサブスクに数量反映。席と同じ方式(proration=none・次サイクル合算)。
   追加端末数 = 店舗の全メンバーの Σ max(0, deviceLimit-2)。 */
async function syncDeviceQty(tid) {
  const db = admin.firestore();
  const snap = await db.collection("users").where("tenantId", "==", tid).get();
  let extra = 0; snap.forEach(d => { const dl = Number((d.data() || {}).deviceLimit) || 2; extra += Math.max(0, dl - 2); });
  const t = (await db.collection("tenants").doc(tid).get()).data() || {};
  const dm = process.env.STRIPE_PRICE_DEVICE_MONTH, dy = process.env.STRIPE_PRICE_DEVICE_YEAR;
  let billed = false, note = "";
  if (t.stripeCustomerId) {
    try {
      const stripe = require("stripe")(cfg().stripe.secret);
      const subs = await stripe.subscriptions.list({ customer: t.stripeCustomerId, status: "all", limit: 10 });
      const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due", "unpaid"].includes(s.status));
      if (sub) {
        const mainItem = sub.items.data.find((it) => tierFromPriceId(it.price.id)) || sub.items.data[0];
        const interval = (mainItem && mainItem.price.recurring && mainItem.price.recurring.interval) || "month";
        const devPrice = interval === "year" ? dy : dm;
        const devItem = sub.items.data.find((it) => it.price.id === dm || it.price.id === dy);
        const items = [];
        if (devItem) items.push({ id: devItem.id, deleted: true });
        if (extra > 0 && devPrice) items.push({ price: devPrice, quantity: extra });
        if (items.length) { await stripe.subscriptions.update(sub.id, { items: items, proration_behavior: "none" }); billed = extra > 0; }
      } else { note = "有効な契約が無いため端末枠のみ更新しました。"; }
    } catch (e) { note = "Stripe更新に失敗(端末枠のみ更新): " + (e.message || e); }
  } else { note = "Stripe契約が無いため端末枠のみ更新しました(手動契約)。"; }
  return { extra: extra, billed: billed, note: note };
}
/* 端末枠(deviceLimit)を増減し、追加端末分を自動でStripeに合算(次サイクル請求)。POST {uid?, delta}。
   本人=自分の端末を追加/削減。運営(super)/同店舗の代表管理者(admin)=対象メンバーを操作可。 */
exports.setDevices = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const me = (await db.collection("users").doc(uid).get()).data();
  if (!me || me.active !== true) return res.status(403).json({ error: "有効なアカウントではありません。" });
  const data = req.body || {};
  const targetUid = data.uid || uid;
  const delta = (parseInt(data.delta, 10) === -1) ? -1 : 1;
  const tu = (await db.collection("users").doc(targetUid).get()).data();
  if (!tu) return res.status(404).json({ error: "対象が見つかりません。" });
  const isSelf = targetUid === uid;
  const allowed = isSelf || me.role === "super" || (me.role === "admin" && me.tenantId === tu.tenantId);
  if (!allowed) return res.status(403).json({ error: "権限がありません。" });
  // Pocket(個人版)は端末2台固定。枠の増減は不可。
  if (tu.edition === "personal") return res.status(400).json({ error: "個人版(Pocket)は端末2台固定です。枠は変更できません。" });
  const newLimit = Math.max(2, (Number(tu.deviceLimit) || 2) + delta);
  await db.collection("users").doc(targetUid).update({ deviceLimit: newLimit });
  const bill = tu.tenantId ? await syncDeviceQty(tu.tenantId) : { extra: 0, billed: false, note: "" };
  return res.json({ ok: true, deviceLimit: newLimit, extra: bill.extra, billed: bill.billed, note: bill.note });
});

/* 対象ユーザーの登録端末を1台解除(枠を空ける)。POST {uid, devId}。
   運営(super) or 同店舗の代表管理者(admin)が実行可。誤ログインの解除などに使用。 */
exports.removeDevice = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const me = (await db.collection("users").doc(uid).get()).data();
  if (!me || me.active !== true) return res.status(403).json({ error: "有効なアカウントではありません。" });
  const data = req.body || {};
  const targetUid = data.uid, devId = data.devId;
  if (!targetUid || !devId) return res.status(400).json({ error: "パラメータ不足です。" });
  const tu = (await db.collection("users").doc(targetUid).get()).data();
  if (!tu) return res.status(404).json({ error: "対象が見つかりません。" });
  const allowed = me.role === "super" || (me.role === "admin" && me.tenantId === tu.tenantId);
  if (!allowed) return res.status(403).json({ error: "権限がありません。" });
  const devices = (Array.isArray(tu.devices) ? tu.devices : []).filter((d) => d && d.id !== devId);
  await db.collection("users").doc(targetUid).update({ devices });
  return res.json({ ok: true, count: devices.length });
});

/* ツインターボの検索席メンバーを指名/解除。POST {tid, uid, on}。運営 or 自店舗の代表管理者が実行可。
   tenants/{tid}.seatMembers に uid を追加/削除。指名数は searchSeats(既定3)まで。 */
exports.assignSeat = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const callerUid = await uidFromReq(req);
  if (!callerUid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const me = (await db.collection("users").doc(callerUid).get()).data();
  const data = req.body || {};
  const tid = data.tid, uid = data.uid, on = !!data.on;
  if (!tid || !uid) return res.status(400).json({ error: "パラメータ不足です。" });
  const allowed = me && (me.role === "super" || (me.role === "admin" && me.tenantId === tid));
  if (!allowed) return res.status(403).json({ error: "権限がありません。" });
  const tu = (await db.collection("users").doc(uid).get()).data();
  if (!tu || tu.tenantId !== tid) return res.status(400).json({ error: "対象メンバーが店舗に属していません。" });
  const tRef = db.collection("tenants").doc(tid);
  // この店舗に現在属するメンバーのuid集合。退職者・重複が seatMembers に残って
  // 席数を多重カウントする不具合(3人なのに4人)を防ぐため、有効メンバーだけを数える。
  const memSnap = await db.collection("users").where("tenantId", "==", tid).get();
  const validUids = new Set(memSnap.docs.map((d) => d.id));
  validUids.add(uid);
  try {
    const result = await db.runTransaction(async (tx) => {
      const t = (await tx.get(tRef)).data() || {};
      const seats = Math.max(1, +(t.searchSeats || 3));
      // 重複除去＋現メンバーのみに正規化してから数える(不正な席残りを掃除)
      let list = (Array.isArray(t.seatMembers) ? t.seatMembers : []).filter((x, i, a) => x && a.indexOf(x) === i && validUids.has(x));
      const idx = list.indexOf(uid);
      if (on) {
        if (idx < 0) {
          if (list.length >= seats) return { err: "検索席が上限（" + seats + "席）に達しています。先に席数を増やすか、他のメンバーを解除してください。" };
          list.push(uid);
        }
      } else if (idx >= 0) { list.splice(idx, 1); }
      tx.set(tRef, { seatMembers: list }, { merge: true });
      return { seatMembers: list, seats: seats };
    });
    if (result.err) return res.status(400).json({ error: result.err });
    return res.json({ ok: true, seatMembers: result.seatMembers, seats: result.seats });
  } catch (e) { return res.status(500).json({ error: "席の更新に失敗: " + (e.message || e) }); }
});

/* 匿名フィードバック受付。POST {text, edition, ver, ua}。認証不要=匿名。
   Firestore(feedback)に保存し、運営へメール通知。個人情報は要求しない。 */
exports.submitFeedback = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const data = req.body || {};
  const text = String(data.text || "").trim();
  if (!text) return res.status(400).json({ error: "内容が空です。" });
  const db = admin.firestore();
  const doc = {
    text: text.slice(0, 4000), edition: String(data.edition || "").slice(0, 40),
    ver: String(data.ver || "").slice(0, 40), ua: String(data.ua || "").slice(0, 300),
    at: Date.now(), anon: true,
  };
  try { await db.collection("feedback").add(doc); } catch (e) { console.error("submitFeedback save error", e); }
  try {
    const to = cfg().sendgrid.notify;
    if (to) await sendMail(to, "📝 メカノAI 匿名フィードバック",
      "匿名フィードバックが届きました。\n\n【内容】\n" + text +
      "\n\n【版】" + (doc.edition || "-") + "\n【バージョン】" + (doc.ver || "-") + "\n【環境】" + (doc.ua || "-") + "\n\n" + MAIL_SIGN,
      cfg().sendgrid.from).catch(() => {});
  } catch (e) {}
  return res.json({ ok: true });
});

/* 集金通知の宛先メンバーを設定(管理者/運営)。POST {tid, uid, on}。
   tenants/{tid}.collectNotifyUids にメンバーuidを出し入れする。集金日にこの人達だけへ通知。 */
exports.setCollectNotify = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const callerUid = await uidFromReq(req);
  if (!callerUid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const me = (await db.collection("users").doc(callerUid).get()).data();
  const data = req.body || {};
  const tid = data.tid, uid = data.uid, on = !!data.on;
  if (!tid || !uid) return res.status(400).json({ error: "パラメータ不足です。" });
  const allowed = me && (me.role === "super" || (me.role === "admin" && me.tenantId === tid));
  if (!allowed) return res.status(403).json({ error: "権限がありません。" });
  const tu = (await db.collection("users").doc(uid).get()).data();
  if (!tu || tu.tenantId !== tid) return res.status(400).json({ error: "対象メンバーが店舗に属していません。" });
  const tRef = db.collection("tenants").doc(tid);
  try {
    const result = await db.runTransaction(async (tx) => {
      const t = (await tx.get(tRef)).data() || {};
      let list = (Array.isArray(t.collectNotifyUids) ? t.collectNotifyUids : []).filter((x, i, a) => x && a.indexOf(x) === i);
      const idx = list.indexOf(uid);
      if (on) { if (idx < 0) list.push(uid); } else if (idx >= 0) { list.splice(idx, 1); }
      tx.set(tRef, { collectNotifyUids: list }, { merge: true });
      return list;
    });
    return res.json({ ok: true, collectNotifyUids: result });
  } catch (e) { return res.status(500).json({ error: "集金通知の更新に失敗: " + (e.message || e) }); }
});

/* 集金日の定時通知(毎時0分・JST起動)。当日・その時刻の集金予定を、店舗が指定した
   集金通知メンバー(collectNotifyUids)の端末だけへプッシュ。notifyHour: 明記時刻/午後13/午前9/既定9。 */
exports.collectNotifier = functions.region(REGION).pubsub.schedule("0 * * * *").timeZone("Asia/Tokyo").onRun(async () => {
  const db = admin.firestore();
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 3600 * 1000);   // GCFはUTC。JSTに変換して当日・現在時を判定
  const curY = jst.getUTCFullYear(), curM = jst.getUTCMonth(), curD = jst.getUTCDate(), curH = jst.getUTCHours();
  const ymd = curY + "-" + String(curM + 1).padStart(2, "0") + "-" + String(curD).padStart(2, "0");
  let snap;
  try { snap = await db.collectionGroup("intakePlans").where("dir", "==", "pay").get(); }
  catch (e) { console.error("collectNotifier query error", e); return null; }
  const targets = [];
  snap.forEach((doc) => {
    const p = doc.data() || {};
    if (p.deleted === true) return;
    if (p.y !== curY || p.m !== curM || p.d !== curD) return;
    const nh = (typeof p.notifyHour === "number") ? p.notifyHour : 9;
    if (nh !== curH) return;
    if (p.notifiedYmd === ymd) return;   // 同日二重送信の防止
    const tRef = doc.ref.parent.parent;  // tenants/{tid}
    if (!tRef) return;
    targets.push({ ref: doc.ref, plan: p, tid: tRef.id });
  });
  console.log("collectNotifier: ymd=" + ymd + " hour=" + curH + " targets=" + targets.length);
  for (const t of targets) {
    try {
      // 自社立替(feeStatus=advance / 旧feePaidと別)は集金に含めない → 通知しない
      let advance = false;
      try { if (t.plan.rid) { const rs = await db.collection("tenants").doc(t.tid).collection("records").where("rid", "==", t.plan.rid).limit(1).get(); if (!rs.empty) advance = (rs.docs[0].data() || {}).feeStatus === "advance"; } } catch (e) {}
      if (advance) { await t.ref.set({ notifiedYmd: ymd }, { merge: true }); continue; }
      const tenant = (await db.collection("tenants").doc(t.tid).get()).data() || {};
      const uids = Array.isArray(tenant.collectNotifyUids) ? tenant.collectNotifyUids : [];
      if (uids.length) {
        const ptSnap = await db.collection("tenants").doc(t.tid).collection("pushTokens").get();
        const tokens = [];
        ptSnap.forEach((d) => { const v = d.data() || {}; if (v.uid && uids.indexOf(v.uid) >= 0) tokens.push(d.id); });
        const uniq = [...new Set(tokens)].filter(Boolean);
        if (uniq.length) {
          const title = "💰 集金日: " + (t.plan.title || "車両");
          const body = (t.plan.note ? String(t.plan.note) + " ・ " : "") + "本日集金予定です";
          const res = await admin.messaging().sendEachForMulticast({
            tokens: uniq,
            data: { title: title, body: body, link: "/", tag: "collect-" + t.tid + "-" + ymd },
            webpush: { headers: { Urgency: "high", TTL: "3600" }, fcmOptions: { link: "/" } },
          });
          console.log("collectNotifier: tid=" + t.tid + " sent=" + res.successCount + " fail=" + res.failureCount);
        }
      }
      await t.ref.set({ notifiedYmd: ymd }, { merge: true });   // 宛先0でも既済にして毎時の再処理を止める
    } catch (e) { console.error("collectNotifier send error tid=" + t.tid, e); }
  }
  return null;
});

/* ツインターボの検索『席数』を設定(運営のみ)。POST {tid, seats}。
   3席は標準(無料)。4席目以降は Stripe のサブスクに『追加席』priceを“数量”として付与し、
   proration_behavior="none" で当月は請求せず、次サイクルでメイン料金にまとめて自動請求する。
   契約(サブスク)の請求間隔(月/年)に合わせて月額/年額の席priceを使い分ける。 */
exports.setSeats = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const u = (await db.collection("users").doc(uid).get()).data();
  const data = req.body || {};
  const tid = data.tid;
  // 運営(super)は全店舗、代表管理者(admin)は自店舗のみ席数を変更できる。
  const allowed = u && (u.role === "super" || (u.role === "admin" && u.tenantId === tid));
  if (!allowed) return res.status(403).json({ error: "運営または自店舗の代表管理者のみ設定できます。" });
  const seats = Math.max(1, parseInt(data.seats, 10) || 3);
  if (!tid) return res.status(400).json({ error: "店舗IDがありません。" });
  const extra = Math.max(0, seats - 3);   // 4席目以降が課金対象
  const tRef = db.collection("tenants").doc(tid);
  const t = (await tRef.get()).data() || {};
  let billed = false, note = "";
  const seatMonth = process.env.STRIPE_PRICE_SEAT_MONTH, seatYear = process.env.STRIPE_PRICE_SEAT_YEAR;
  const customerId = t.stripeCustomerId;
  if (customerId) {
    try {
      const stripe = require("stripe")(cfg().stripe.secret);
      const subs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 10 });
      const sub = (subs.data || []).find((s) => ["active", "trialing", "past_due", "unpaid"].includes(s.status));
      if (sub) {
        // 契約の請求間隔を判定(メインplanのpriceから)。席priceも同じ間隔に合わせる。
        const mainItem = sub.items.data.find((it) => tierFromPriceId(it.price.id)) || sub.items.data[0];
        const interval = (mainItem && mainItem.price.recurring && mainItem.price.recurring.interval) || "month";
        const seatPrice = interval === "year" ? seatYear : seatMonth;
        const seatItem = sub.items.data.find((it) => it.price.id === seatMonth || it.price.id === seatYear);
        const items = [];
        if (seatItem) items.push({ id: seatItem.id, deleted: true });   // 既存の席itemは一旦外す(間隔変更にも対応)
        if (extra > 0 && seatPrice) items.push({ price: seatPrice, quantity: extra });   // 正しい間隔で付け直す
        if (items.length) {
          await stripe.subscriptions.update(sub.id, { items: items, proration_behavior: "none" });   // 当月は請求せず次回にまとめる
          billed = extra > 0;
        }
      } else { note = "有効な契約が無いためStripe請求は付けず、席数のみ更新しました。"; }
    } catch (e) { note = "Stripe更新に失敗(席数のみ更新): " + (e.message || e); }
  } else { note = "Stripe契約が無いため席数のみ更新しました(手動契約)。"; }
  await tRef.set({ searchSeats: seats }, { merge: true });
  return res.json({ ok: true, seats: seats, extra: extra, billed: billed, note: note });
});

/* 解約(自動): POST {} → 現契約を期間終了で自動キャンセル。代表管理者のみ。
   cancel_at_period_end=true にするので、支払い済み期間の終了まで利用可→その後 webhook で自動停止。 */
exports.cancelPlan = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!uid) return res.status(401).json({ error: "ログインが必要です。" });
  const db = admin.firestore();
  const u = (await db.collection("users").doc(uid).get()).data();
  if (!u || !u.tenantId) return res.status(403).json({ error: "所属がありません。" });
  if (!(u.role === "admin" || u.role === "super")) return res.status(403).json({ error: "代表管理者のみ手続きできます。" });
  const tRef = db.collection("tenants").doc(u.tenantId);
  const tData = (await tRef.get()).data() || {};
  const customerId = tData.stripeCustomerId;
  if (!customerId) return res.status(400).json({ error: "契約情報が見つかりません。" });
  const stripe = require("stripe")(cfg().stripe.secret);
  try {
    const subs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 10 });
    const active = (subs.data || []).find((s) => s.status === "active" || s.status === "trialing" || s.status === "past_due" || s.status === "unpaid");
    if (!active) return res.status(400).json({ error: "有効な契約が見つかりません。" });
    const updated = await stripe.subscriptions.update(active.id, { cancel_at_period_end: true });
    const until = updated.current_period_end ? updated.current_period_end * 1000 : null;
    return res.json({ ok: true, until: until });
  } catch (e) {
    return res.status(500).json({ error: "解約に失敗: " + (e.message || e) });
  }
});

/* 個人版(Pocket)のWeb決済: ホスト型Checkoutで月額¥500 / 年額¥5,500のサブスクを開始。
   ログイン不要でも申込可(メールはStripe画面で入力)。ログイン済みなら uid を紐付ける。
   body: { plan: "month"|"year", uid?, email? } → { url } を返しクライアントがリダイレクト。 */
exports.createPocketCheckout = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  try {
    const data = req.body || {};
    const interval = (data.plan === "year") ? "year" : "month";
    const priceId = (cfg().stripe.pocket || {})[interval];
    if (!priceId) return res.status(500).json({ error: "Pocketの価格(Price)が未設定です。" });
    const stripe = require("stripe")(cfg().stripe.secret);
    // ログイン済みなら uid を取得(任意)。未ログインでも申込可。
    let uid = null; try { uid = await uidFromReq(req); } catch (e) {}
    if (!uid && data.uid) uid = String(data.uid);
    // ログイン中のPocketユーザーのテナントID・メール・無料期間の終了日を取得。
    let tid = "", userEmail = "", paidUntil = 0;
    if (uid) {
      try { const u = (await admin.firestore().collection("users").doc(uid).get()).data() || {}; tid = u.tenantId || ""; userEmail = u.email || ""; } catch (e) {}
      if (tid) { try { const t = (await admin.firestore().collection("tenants").doc(tid).get()).data() || {}; paidUntil = Number(t.paidUntil) || 0; } catch (e) {} }
    }
    // 「登録は今・課金は無料期間の満了日から」。残りの無料日数ぶんだけ Stripe のトライアルにする。
    //  ・アプリの残日数表示(ceil)と一致させるため trial_period_days = ceil(残りms/日) を使用。
    //  ・満了/未ログインなら即時課金開始(トライアルなし)。
    const remainingDays = paidUntil ? Math.ceil((paidUntil - Date.now()) / 86400000) : 0;
    const trialDays = Math.max(0, Math.min(7, remainingDays));
    const appUrl = (cfg().app.url || "https://mechanoai-cablueie.com/").replace(/\/?$/, "/");
    const subMeta = { product: "pocket", plan: interval, uid: uid || "", tenantId: tid || "" };
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      locale: "ja",
      line_items: [{ price: priceId, quantity: 1 }],
      subscription_data: Object.assign(
        { metadata: subMeta },
        trialDays > 0 ? { trial_period_days: trialDays } : {}
      ),
      client_reference_id: tid || uid || undefined,
      customer_email: data.email || userEmail || undefined,
      allow_promotion_codes: true,
      success_url: appUrl + "?pocket=success",
      cancel_url: appUrl + "?pocket=cancel",
      metadata: subMeta,
    });
    return res.json({ url: session.url });
  } catch (e) {
    console.error("createPocketCheckout失敗", e);
    return res.status(500).json({ error: "決済ページの作成に失敗しました: " + (e.message || e) });
  }
});

/* Stripe Webhook: 支払い成功で店舗プランを自動ON / 解約・失効で停止。
   Stripeダッシュボードで stripeWebhook のURLをエンドポイント登録し、署名シークレットを stripe.wh に設定する。 */
exports.stripeWebhook = functions.region(REGION).https.onRequest(async (req, res) => {
  const stripe = require("stripe")(cfg().stripe.secret);
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.rawBody, req.headers["stripe-signature"], cfg().stripe.wh);
  } catch (e) { console.error("署名検証失敗", e.message); return res.status(400).send("bad signature"); }
  const db = admin.firestore();
  const setPlan = async (tid, active, untilMs, tier) => {
    if (!tid) return;
    const ref = db.collection("tenants").doc(tid);
    const cur = (await ref.get()).data() || {};
    if (active) {
      // paidUntilは「延長のみ」。既存期限とStripe期限の“遅い方”を採用し、更新イベントで
      // 期間が短く上書きされて勝手に期限切れになるのを防ぐ。
      const existing = Number(cur.paidUntil) || 0;
      const next = Math.max(Number(untilMs) || 0, existing);
      const patch = { plan: "active", paidUntil: next || null };
      // 購入プラン(NA・ターボ・ツインターボ)を店舗に反映(検索上限/席数の切替)。
      if (tier) { patch.aiPlan = tier; patch.aiPaidFallback = (tier !== "na"); }
      await ref.set(patch, { merge: true });
      // 入金が確定した時だけ営業リストを「契約」へ移す。更新のたびに書かないよう、
      // まだ active でなかった回(＝初回の有効化)に限る。
      if (cur.plan !== "active") {
        await moveLeadStage(db, { email: cur.contactEmail, company: cur.name }, "契約", jstDateText(Date.now()) + " 入金確認・契約開始");
      }
      // ④ 契約時の自動お礼・はじめ方メール(初回のみ)。送信成功時だけwelcomeSentを立てる。
      if (tier && !cur.welcomeSent) {
        try {
          let toEmail = "";
          if (cur.stripeCustomerId) { const c = await stripe.customers.retrieve(cur.stripeCustomerId); toEmail = (c && c.email) || ""; }
          if (toEmail) {
            const TNAME = { na: "NA", turbo: "ターボ", twinturbo: "ツインターボ" }[tier] || tier;
            const welcome =
              "この度はメカノAI（" + TNAME + "プラン）にお申し込みいただき、誠にありがとうございます。\n\n" +
              "▼ ご利用の始め方\n" +
              "1. アプリを開く　https://mechanoai-cablueie.com/\n" +
              "2. 代表管理者のメール・パスワードでログイン\n" +
              "3. 車検証をスキャン → 諸元・故障診断・申し送りがすぐ使えます\n" +
              "　（従業員は『会社に参加』で店舗コードを入力し申請 → あなたが承認。1人2端末まで。車両DB・記録は社内で自動共有されます）\n\n" +
              "▼ 無料トライアル\n" +
              "お申し込みから7日間は無料です。自社の実データのまま全機能をお試しください（初回請求は8日目以降）。\n\n" +
              "▼ こまったときは\n" +
              "使い方のご相談・設定サポートは本メールへの返信、またはお電話で承ります。\n\n" +
              "今後ともよろしくお願いいたします。\n\n" +
              MAIL_SIGN;
            const ok = await sendMail(toEmail, "【メカノAI】お申し込みありがとうございます（はじめ方のご案内）", welcome, replyAddr());
            if (ok) await ref.set({ welcomeSent: true }, { merge: true });
          }
        } catch (e) { console.error("welcomeメール失敗", e); }
      }
    } else {
      await ref.set({ plan: "suspended" }, { merge: true });
    }
  };
  // サブスクから購入プランコードを取得(メタデータ優先、無ければprice IDから判定)
  const tierOfSub = (sub) => {
    if (!sub) return "";
    let t = (sub.metadata && sub.metadata.aiPlan) || "";
    if (!t) { try { t = tierFromPriceId(sub.items.data[0].price.id); } catch (e) {} }
    return t;
  };
  // metadataにtenantIdが無い契約でも、Stripe顧客IDから店舗を逆引きして紐付ける(取りこぼし防止)。
  const tidFromCustomer = async (customerId) => {
    if (!customerId) return "";
    try { const q = await db.collection("tenants").where("stripeCustomerId", "==", customerId).limit(1).get(); return q.empty ? "" : q.docs[0].id; } catch (e) { return ""; }
  };
  try {
    const o = event.data.object;
    if (event.type === "checkout.session.completed") {
      let tid = (o.metadata && o.metadata.tenantId) || o.client_reference_id;
      let until = null, tier = "";
      if (o.subscription) { try { const sub = await stripe.subscriptions.retrieve(o.subscription); until = sub.current_period_end * 1000; tier = tierOfSub(sub); } catch (e) {} }
      if (!tid) tid = await tidFromCustomer(o.customer);
      await setPlan(tid, true, until, tier);
    } else if (event.type === "invoice.paid") {
      // 支払い確定(カードは即時、コンビニ/銀行振込は入金後)で契約を有効化
      let tid = (o.subscription_details && o.subscription_details.metadata && o.subscription_details.metadata.tenantId) || (o.metadata && o.metadata.tenantId);
      let tier = ""; try { tier = tierFromPriceId(o.lines.data[0].price.id); } catch (e) {}
      if (!tid && o.subscription) { try { const sub = await stripe.subscriptions.retrieve(o.subscription); tid = sub.metadata.tenantId; if (!tier) tier = tierOfSub(sub); } catch (e) {} }
      if (!tid) tid = await tidFromCustomer(o.customer);
      let until = null; try { until = o.lines.data[0].period.end * 1000; } catch (e) {}
      if (tid) await setPlan(tid, true, until, tier);
      // 入金が確認できたら「決済の失敗」の印を消す(翌朝のお知らせメールが出ないようにする)
      if (tid) { try { await db.collection("tenants").doc(tid).set({ payFail: admin.firestore.FieldValue.delete() }, { merge: true }); } catch (e) {} }
      // カードで支払われた場合は、次回以降を自動更新(自動引き落とし)に切り替える
      try {
        if (o.subscription && o.payment_intent) {
          const pi = await stripe.paymentIntents.retrieve(o.payment_intent);
          if (pi && pi.payment_method) {
            const pm = await stripe.paymentMethods.retrieve(pi.payment_method);
            if (pm && pm.type === "card") {
              await stripe.subscriptions.update(o.subscription, { collection_method: "charge_automatically", default_payment_method: pi.payment_method });
            }
          }
        }
      } catch (e) { console.error("自動更新切替エラー", e); }
    } else if (event.type === "invoice.payment_failed") {
      /* ③ 決済の失敗。カードの期限切れ・限度額・振込の未入金など。
         この実装では past_due/unpaid でサービスを止めない方針なので、放っておくと
         「払われていないのに使われ続け、本人も運営も気づかない」状態になる。
         止める代わりに、必ず気づける経路を2つ作る:
           ・tenants.payFail に記録 → 翌朝の案内メール(trialMailer)がお客様へお知らせする
             (メールの文面確認・配信停止・送信上限といった安全装置をそのまま使うため、
              Webhookからは直接送らない)
           ・運営へは即時にメール＋プッシュ通知 */
      let tid = (o.subscription_details && o.subscription_details.metadata && o.subscription_details.metadata.tenantId) || (o.metadata && o.metadata.tenantId);
      if (!tid && o.subscription) { try { const sub = await stripe.subscriptions.retrieve(o.subscription); tid = sub.metadata.tenantId; } catch (e) {} }
      if (!tid) tid = await tidFromCustomer(o.customer);
      let name = o.customer_email || o.customer || "(不明)";
      if (tid) {
        try {
          const tRef = db.collection("tenants").doc(tid);
          name = ((await tRef.get()).data() || {}).name || tid;
          await tRef.set({ payFail: {
            invoiceId: o.id, count: Number(o.attempt_count) || 1, at: Date.now(),
            url: o.hosted_invoice_url || "", amount: Number(o.amount_due) || 0,
            nextAttempt: o.next_payment_attempt ? o.next_payment_attempt * 1000 : 0,
          } }, { merge: true });
        } catch (e) { console.error("payFail記録エラー", e); }
      }
      const amt = "¥" + (Number(o.amount_due) || 0).toLocaleString("ja-JP");
      const next = o.next_payment_attempt ? new Date(o.next_payment_attempt * 1000).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) : "予定なし";
      await notifySuperMail("【メカノAI】お支払いの失敗 " + name,
        "お支払いが失敗しました。サービスは止めていません。\n\n" +
        "店舗・お客様: " + name + (tid ? "（" + tid + "）" : "（テナント不明・要確認）") + "\n" +
        "金額: " + amt + "\n試行回数: " + (o.attempt_count || 1) + " 回目\n" +
        "Stripeの次回再試行: " + next + "\n" +
        (o.hosted_invoice_url ? "請求書: " + o.hosted_invoice_url + "\n" : "") +
        "\n※お客様へのお知らせは、翌朝の案内メール(満了案内の設定がONのとき)から送られます。\n" +
        (tid ? "" : "※テナントが特定できなかったため、お客様へのお知らせは送られません。Stripeの画面でご確認ください。\n"));
      await pushSuper("メカノAI お支払いの失敗", name + " / " + amt + " / " + (o.attempt_count || 1) + "回目");
    } else if (event.type === "customer.subscription.deleted") {
      const tid = o.metadata && o.metadata.tenantId;
      await setPlan(tid, false, null);   // 契約が完全終了 → 停止
    } else if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.created") {
      // 送付インボイス方式では作成時点でactiveになるため、created でもプランを反映(=契約したら即切替)。
      let tid = o.metadata && o.metadata.tenantId;
      if (!tid) tid = await tidFromCustomer(o.customer);
      // past_due/unpaid等の一時状態(再請求中)では止めない。canceled/失効のみ停止扱い。
      const ended = o.status === "canceled" || o.status === "incomplete_expired";
      await setPlan(tid, !ended, o.current_period_end ? o.current_period_end * 1000 : null, ended ? "" : tierOfSub(o));
    }
  } catch (e) {
    // ★処理失敗時は200を返さない。500を返すとStripeがこのイベントを自動再送してくれる(契約反映の取りこぼし防止)。
    console.error("webhook処理エラー", e);
    return res.status(500).json({ error: "処理に失敗しました。再送してください。" });
  }
  return res.json({ received: true });
});

/* 配信停止(オプトアウト): GET /unsub?e=メール → mailSuppress に登録して以後ドリップ送信しない。 */
exports.unsub = functions.region(REGION).https.onRequest(async (req, res) => {
  const email = String((req.query && req.query.e) || "").trim().toLowerCase();
  res.set("Content-Type", "text/html; charset=utf-8");
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).send("<meta charset='utf-8'><p style='font-family:sans-serif'>メールアドレスが正しくありません。</p>");
  }
  try {
    const id = Buffer.from(email).toString("base64").replace(/[^a-zA-Z0-9]/g, "");
    await admin.firestore().collection("mailSuppress").doc(id).set({ email: email, ts: Date.now() }, { merge: true });
  } catch (e) { console.error("unsub失敗", e); }
  return res.send("<meta charset='utf-8'><div style='font-family:sans-serif;max-width:480px;margin:60px auto;text-align:center;line-height:1.8'>" +
    "<h2 style='color:#1e5aa8'>配信を停止しました</h2><p>" + email.replace(/[<>&]/g, "") + " 宛の営業メールは今後お送りしません。<br>ご不便をおかけしました。</p>" +
    "<p style='color:#888;font-size:13px'>メカノAI（Cablueie）</p></div>");
});

/* 協力工場の募集メールの、登録ページへのリンク（1社ごと）。押された回数を数えてから登録ページへ送る。
   メールの安全確認の自動アクセス（届いたURLを先に開いて調べる仕組み）は、見分けられるものだけ数えない */
exports.rgo = functions.region(REGION).runWith({ timeoutSeconds: 30, memory: "128MB" }).https.onRequest(async (req, res) => {
  const id = String((req.query && req.query.l) || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 40);
  const db = admin.firestore();
  let url = "https://mechanoai-cablueie.com/";
  try {
    const conf = (await db.collection("salesConfig").doc("main").get()).data() || {};
    const ru = String(conf.recruitUrl || "");
    if (/^https:\/\/[^\s"<>]+$/.test(ru)) url = ru + (ru.indexOf("?") >= 0 ? "&" : "?") + "src=email";
    const ua = String(req.headers["user-agent"] || "");
    const bot = req.method === "HEAD" || /bot|crawl|spider|preview|scan|safelinks|proofpoint|mimecast|barracuda|headless|python|curl|wget/i.test(ua);
    if (id && !bot) {
      const ref = db.collection("salesLeads").doc(id);
      const snap = await ref.get();
      if (snap.exists) {
        const l = snap.data() || {};
        const patch = { recruitClicks: admin.firestore.FieldValue.increment(1), updatedAt: Date.now() };
        if (!l.recruitClickedAt) patch.recruitClickedAt = Date.now();
        await ref.set(patch, { merge: true });
        const v = parseInt((req.query && req.query.v) || "", 10);
        await db.collection("recruitClicks").add({ leadId: id, company: l.company || "", ts: Date.now(), ...(v === 1 || v === 2 ? { v: v } : {}) });
      }
    }
  } catch (e) { console.error("rgo", e.message); }
  return res.redirect(302, url);
});

/* 協力工場の募集の数字を、毎朝4:55に運営のメールへ送る（件名「【協力工場募集の数字】日付」）。
   Claudeの毎朝の予定タスク（5:07）がこのメールを読んでDriveの04に置き、マルの朝レポート（5:48）で使う */
exports.recruitDaily = functions.region(REGION).runWith({ timeoutSeconds: 120, memory: "256MB" })
  .pubsub.schedule("55 4 * * *").timeZone("Asia/Tokyo").onRun(async () => {
    const db = admin.firestore();
    const conf = (await db.collection("salesConfig").doc("main").get()).data() || {};
    if (conf.campaign !== "recruit") { console.log("recruitDaily: 募集中でないためスキップ"); return null; }
    if (!(cfg().sendgrid.key && cfg().sendgrid.from)) { console.log("recruitDaily: SendGrid未設定のためスキップ"); return null; }
    const since = Date.now() - 86400000;
    const outSnap = await db.collection("salesOutbound").where("ts", ">=", since).select("subject", "company", "campaign").get();
    // 12/9 から件名が工場ごとに変わるので campaign で数える（それより前の分は前の件名で）
    const sentDocs = outSnap.docs.filter((d) => d.get("campaign") === "recruit" || d.get("subject") === RECRUIT_SUBJECT);
    const sent = sentDocs.length;
    // マルのフォーム営業と同じ工場に二重に送らないよう、送った工場の名前も載せる
    const sentNames = [];
    sentDocs.forEach((d) => { const c = String(d.get("company") || "").trim(); if (c && sentNames.indexOf(c) < 0) sentNames.push(c); });
    const clSnap = await db.collection("recruitClicks").where("ts", ">=", since).get();
    const names = [];
    clSnap.docs.forEach((d) => { const c = String(d.get("company") || "").trim(); if (c && names.indexOf(c) < 0) names.push(c); });
    let totalSent = -1, totalClicked = -1;
    try { totalSent = (await db.collection("salesOutbound").where("subject", "==", RECRUIT_SUBJECT).count().get()).data().count + (await db.collection("salesOutbound").where("campaign", "==", "recruit").count().get()).data().count; } catch (e) { console.warn("recruitDaily 累計送信", e.message); }
    // 2案の比べ（12/16からの累計）。送信は salesOutbound の recruitV、クリックは recruitClicks の v で数える
    const ab = [];
    for (const v of [1, 2]) {
      let n = -1, c = -1;
      try { n = (await db.collection("salesOutbound").where("recruitV", "==", v).count().get()).data().count; } catch (e) { console.warn("recruitDaily 案" + v, e.message); }
      try { c = (await db.collection("recruitClicks").where("v", "==", v).count().get()).data().count; } catch (e) { console.warn("recruitDaily 案" + v + "クリック", e.message); }
      ab.push("案" + v + " 送信" + (n < 0 ? "不明" : n + "通") + "・クリック" + (c < 0 ? "不明" : c + "回"));
    }
    try { totalClicked = (await db.collection("salesLeads").where("recruitClicks", ">", 0).count().get()).data().count; } catch (e) { console.warn("recruitDaily 累計クリック", e.message); }
    // 登録の数（mitsumori 関数が mitsumoriShops に書く。registeredAt は ISO の文字列）。2026-12-01 社長「送った数・登録の数を毎朝」
    let regDay = -1, regTotal = -1;
    try { regDay = (await db.collection("mitsumoriShops").where("registeredAt", ">=", new Date(since).toISOString()).count().get()).data().count; } catch (e) { console.warn("recruitDaily 登録", e.message); }
    let regNames = [];
    try { const rs = await db.collection("mitsumoriShops").where("cancelled", "==", false).select("name").get(); regTotal = rs.size; regNames = rs.docs.map((d) => String(d.get("name") || "").trim()).filter(Boolean); } catch (e) { console.warn("recruitDaily 累計登録", e.message); }
    const day = pure.jstDay(Date.now());
    const text = [
      "協力工場の募集の数字（" + day + " 4:55 時点・過去24時間）",
      "送信：" + sent + "通",
      "登録（過去24時間）：" + (regDay < 0 ? "不明" : regDay + "社"),
      "登録ページへのクリック：" + clSnap.size + "回・" + names.length + "社",
      "クリックした工場：" + (names.length ? names.slice(0, 30).join("、") : "なし"),
      "メールを送った工場：" + (sentNames.length ? sentNames.slice(0, 400).join("、") : "なし"),
      "累計：送信" + (totalSent < 0 ? "不明" : totalSent + "通") + "・クリックした工場" + (totalClicked < 0 ? "不明" : totalClicked + "社") + "・登録した工場" + (regTotal < 0 ? "不明" : regTotal + "社（解除をのぞく）"),
      // クリックは募集メールのリンクだけを数える。フォーム営業や検索から来た登録はクリック0のまま増える
      "2案の比べ（12/16から）：" + ab.join("／"),
      "登録した工場：" + (regNames.length ? regNames.slice(0, 50).join("、") : "なし"),
      "1日の上限：" + rampCap(conf) + "通" + (conf.brakeTripped ? "（自動ブレーキで停止中：" + (conf.brakeReason || "") + "）" : ""),
      "※クリック数には、メールの安全確認の自動アクセスが混じることがあります",
    ].join("\n");
    await sendMail(cfg().sendgrid.notify, "【協力工場募集の数字】" + day, text, replyAddr());
    return null;
  });

/* ①-0 店舗リサーチの自動実行(半自動運用)。毎朝ドリップ送信の少し前(09:00)に走る。
   salesConfig/main.arEnabled=true のとき、arAreas(改行/カンマ区切り)×arKind を検索グラウンディングでリサーチし、
   連絡手段(メール/フォーム/FAX)のある"新規"候補だけを salesLeads(見込み)へ自動追加。以降ドリップが少量ずつ自動送信。
   ※捏造防止は researchCandidates 側で担保(出典URL必須)。メール宛の実送信はドリップの少量制限で安全運用。 */
exports.autoResearch = functions.region(REGION).runWith({ timeoutSeconds: 540, memory: "512MB" })
  .pubsub.schedule("every day 09:00").timeZone("Asia/Tokyo").onRun(async () => {
    const db = admin.firestore();
    const conf = (await db.collection("salesConfig").doc("main").get()).data() || {};
    if (!conf.arEnabled) { console.log("autoResearch: 無効のためスキップ"); return null; }
    const allAreas = String(conf.arAreas || "").split(/[\n,、]/).map((s) => s.trim()).filter(Boolean);
    if (!allAreas.length) { console.log("autoResearch: 地域未設定のためスキップ"); return null; }
    // 毎日リストの先頭3件だけを見ると掘り尽くして0件になるため、日ごとに次の3件へローテーションする
    const cursor = Math.max(parseInt(conf.arCursor, 10) || 0, 0) % allAreas.length;
    const areas = [];
    // 1日に調べる地域の数（arAreasPerDay・1〜10・既定3）。全国を回すときは増やす
    const perDayAreas = Math.min(Math.max(parseInt(conf.arAreasPerDay, 10) || 3, 1), 10);
    for (let i = 0; i < Math.min(perDayAreas, allAreas.length); i++) areas.push(allAreas[(cursor + i) % allAreas.length]);
    const nextCursor = (cursor + areas.length) % allAreas.length;
    const kind = String(conf.arKind || "整備工場");
    const perRun = Math.min(Math.max(parseInt(conf.arPerRun, 10) || 10, 1), 20);
    const norm = (s) => String(s || "").toLowerCase().replace(/[\s　]|株式会社|有限会社|（株）|\(株\)|（有）|\(有\)/g, "");
    const leadsSnap = await db.collection("salesLeads").select("company").limit(5000).get();
    const existNames = leadsSnap.docs.map((d) => d.data().company).filter(Boolean);
    const existSet = new Set(existNames.map(norm));
    let added = 0;
    for (const area of areas) {
      let cands = [];
      try { cands = await researchCandidates(area, kind, perRun, existNames, conf.arPaid === true); }
      catch (e) { console.error("autoResearch検索エラー", area, e.message); continue; }
      for (const c of cands) {
        if (existSet.has(norm(c.company))) continue;
        if (!(c.email || c.formUrl || c.fax)) continue;   // 連絡手段のある先だけ追加
        const noteLines = [];
        if (c.fax) noteLines.push("FAX: " + c.fax);
        if (c.formUrl) noteLines.push("問い合わせフォーム: " + c.formUrl);
        if (c.source) noteLines.push("出典: " + c.source);
        if (c.note) noteLines.push(c.note);
        noteLines.push("（自動リサーチで収集・要確認）");
        await db.collection("salesLeads").add({
          company: c.company, contact: "", phone: c.phone || "", email: c.email || "",
          kind: c.kind || kind, status: "見込み", note: noteLines.join("\n"),
          autoResearched: true, createdAt: Date.now(), updatedAt: Date.now(),
        });
        existSet.add(norm(c.company));
        added++;
      }
    }
    await db.collection("salesConfig").doc("main").set({ arLastRun: Date.now(), arLastAdded: added, arCursor: nextCursor }, { merge: true });
    console.log("autoResearch: 追加 " + added + " 件 (areas=" + areas.join("/") + " / next=" + nextCursor + ")");
    return null;
  });

/* 協力工場の募集（見積もり代行の受け皿）。salesConfig/main.campaign="recruit" のときは、メカノAIアプリの案内を送らず、募集の文面だけを送る。
   ・登録ページのURL(recruitUrl)が無いときは1通も送らない（受け皿が先）
   ・増やし方：最初に送った日(rampStart)から 1週目50通・2週目100通・3週目200通・4週目から400通／日（dripPerDay がそれより小さければ dripPerDay）
   ・自動ブレーキ：直近7日の送信に対して、Brevoの「届かなかった」が5%を超えた、または迷惑メールの報告が3件以上・0.3%超（200通以上のとき）
     → 自動送信を止めて(brakeTripped)運営に知らせる。解除は営業コンソールのボタンから
   ・FAXは募集用の文面ができるまで送らない（faxSend 側で止める） */
const RAMP_CAPS = [50, 100, 200, 400];
function rampCap(conf) {
  const st = Number(conf && conf.rampStart) || 0;
  if (!st) return RAMP_CAPS[0];
  const w = Math.floor((Date.now() - st) / (7 * 86400000));
  return RAMP_CAPS[Math.min(Math.max(w, 0), RAMP_CAPS.length - 1)];
}
// Brevo の直近7日の「届かなかった」と「迷惑メールの報告」。Brevo 以外のメールも含む（多めに数える側）。読めなければ null
// 「届かなかった」は募集・営業で送った宛先(sentTo)の分だけ数える。迷惑メールの報告は全体の数のまま（多めに数える側）
async function brevoBrakeCounts(sentTo) {
  const key = cfg().sendgrid.brevoKey;
  if (!key) return null;
  try {
    const H = { "api-key": key, "Accept": "application/json" };
    const r = await fetch("https://api.brevo.com/v3/smtp/statistics/aggregatedReport?days=7", { headers: H });
    if (!r.ok) { console.warn("Brevo の集計を読めません: " + r.status); return null; }
    const j = await r.json();
    let bounced = 0;
    // shortcut: 7日で2500件を超える不達は数えきれない。送信が1日400通を超えたら offset で続きを読む
    for (const ev of ["hardBounces", "blocked", "invalid"]) {
      const e = await fetch("https://api.brevo.com/v3/smtp/statistics/events?days=7&limit=2500&event=" + ev, { headers: H });
      if (!e.ok) { console.warn("Brevo の不達を読めません: " + e.status); return null; }
      bounced += pure.brakeBounces((await e.json()).events, sentTo);
    }
    return { bounced: bounced, spam: j.spamReports || 0 };
  } catch (e) { console.warn("Brevo の集計を読めません", e.message); return null; }
}
// 宛先ドメインの MX。"ok"＝ある、"none"＝無い（届かない）、"unknown"＝調べられなかった
async function mxState(domain) {
  try { const mx = await require("dns").promises.resolveMx(domain); return mx && mx.length ? "ok" : "none"; }
  catch (e) { return pure.mxDead(e && e.code) ? "none" : "unknown"; }
}
// Brevo の直近30日の「届かなかった」（hardBounces・blocked・invalid）の宛先を、名簿で「届かない」にする。読めなければ何もしない
async function markDeadLeads(db) {
  const key = cfg().sendgrid.brevoKey;
  if (!key) return 0;
  const dead = new Set();
  try {
    for (const ev of ["hardBounces", "blocked", "invalid"]) {
      const e = await fetch("https://api.brevo.com/v3/smtp/statistics/events?days=30&limit=2500&event=" + ev, { headers: { "api-key": key, "Accept": "application/json" } });
      if (!e.ok) { console.warn("Brevo の不達を読めません: " + e.status); return 0; }
      for (const x of ((await e.json()).events || [])) if (x && x.email) dead.add(String(x.email).trim().toLowerCase());
    }
  } catch (e) { console.warn("Brevo の不達を読めません", e.message); return 0; }
  let n = 0;
  for (const em of dead) {
    const snap = await db.collection("salesLeads").where("email", "==", em).get();
    for (const d of snap.docs) {
      if (d.get("status") === "届かない") continue;
      await d.ref.set({ status: "届かない", deadReason: "Brevoで不達", updatedAt: Date.now() }, { merge: true }); n++;
    }
  }
  console.log("drip: 届かない宛先を名簿で外した " + n + " 件（Brevo 30日 " + dead.size + " 件）");
  return n;
}
async function checkBrake(db, brakeFrom) {
  // salesConfig/main.brakeFrom より前の送信は数えない。名簿を直す前（公式サイトに無いアドレス）の不達で、直した後の送信まで止めないため（2026-12-10 社長「直した後から数えて戻す」）
  const since = Math.max(Date.now() - 7 * 86400000, Number(brakeFrom) || 0);
  const sentSnap = await db.collection("salesOutbound").where("ts", ">=", since).select("email", "kind").get();
  // info@ に来たメール（迷惑メールを含む）への自動返信は数えない。12/4 の迷惑メールへの返信の不達3件で、募集は3.8%なのに6.7%と数え、12/9 朝に止まるところだった（2026-12-08）
  const mine = sentSnap.docs.filter((d) => d.get("email") && d.get("kind") !== "auto-reply");
  const sent7 = mine.length;
  // 送信は 2026-12-03 から全部 Brevo。SendGrid の鍵は止めたアドレスを読めない（403）ので見ない（2026-12-08）
  const bv = await brevoBrakeCounts(new Set(mine.map((d) => String(d.get("email")).toLowerCase())));
  const bounced = bv ? bv.bounced : 0, spam = bv ? bv.spam : 0;
  let reason = "";
  if (sent7 >= 50 && bounced / sent7 > 0.05) reason = "届かなかったメールが" + Math.round(bounced / sent7 * 100) + "%（直近7日 " + bounced + "／" + sent7 + "通）";
  else if (spam >= 3 || (sent7 >= 200 && spam / sent7 > 0.003)) reason = "迷惑メールの報告が" + spam + "件（直近7日 " + sent7 + "通）";
  return { reason: reason, sent7: sent7, bounced: bounced, spam: spam, sgOk: !!bv };
}
// 12/8 までの募集メールの件名（数えるときだけ使う）
const RECRUIT_SUBJECT = "【協力工場の募集】修理の見積もり依頼をお届けします（登録無料）";
// 募集メールの差出人名。アプリ(メカノAI)の案内と分けて、運営元の名前で送る（社長 2026-12-03）
const RECRUIT_FROM_NAME = "Cablueie";
const RECRUIT_SIGN = "――――――――――――\n" +
  "ミツカルAI／中江智広\n" +
  "（運営：Cablueie）\n" +
  "〒894-0062 鹿児島県奄美市名瀬有屋町36-2\n" +
  "TEL：080-3692-0101　Mail：cablueie.123@gmail.com\n" +
  "――――――――――――";
// 募集の件名と本文は lib/pure.js（recruitSubject・recruitBody。2026-12-09 社長が直し案を選んだ）

/* ① 営業メールの自動ドリップ送信(1日数件)。毎朝スケジュール実行。
   salesConfig/main.dripEnabled=true のときだけ、salesLeads(status=見込み・email有)へ
   AI生成のコールドメール(配信停止＋署名つき)を dripPerDay 件送り、状況を「アプローチ中」に更新。 */
exports.dripSend = functions.region(REGION).runWith({ timeoutSeconds: 540, memory: "512MB" })
  .pubsub.schedule("every day 09:30").timeZone("Asia/Tokyo").onRun(async () => {
    const db = admin.firestore();
    const conf = (await db.collection("salesConfig").doc("main").get()).data() || {};
    if (!conf.dripEnabled) { console.log("drip: 無効のためスキップ"); return null; }
    if (!(cfg().sendgrid.key && cfg().sendgrid.from)) { console.log("drip: SendGrid未設定のためスキップ"); return null; }
    // 協力工場の募集(campaign="recruit")：アプリの案内は送らない。登録ページのURLが無ければ送らない。段階的に増やし、届かなくなったら自動で止める
    const recruit = conf.campaign === "recruit";
    if (recruit && !/^https:\/\/[^\s"<>]+$/.test(String(conf.recruitUrl || ""))) { console.log("drip: 募集の登録ページURLが未設定のためスキップ"); return null; }
    if (conf.brakeTripped) { console.log("drip: 自動ブレーキ中のためスキップ（" + (conf.brakeReason || "") + "）"); return null; }
    let perDay = Math.min(Math.max(parseInt(conf.dripPerDay, 10) || 3, 1), recruit ? RAMP_CAPS[RAMP_CAPS.length - 1] : 20);
    if (recruit) {
      if (!conf.rampStart) { conf.rampStart = Date.now(); await db.collection("salesConfig").doc("main").set({ rampStart: conf.rampStart }, { merge: true }); }
      perDay = Math.min(perDay, rampCap(conf));
      // ブレーキが働いたあと解除されたら、解除後の最初の回から数え直す（止まった原因の不達で、すぐまた止まらないように。12/10 社長「直した後から数えて戻す」）
      if (Number(conf.brakeAt) > (Number(conf.brakeFrom) || 0)) { conf.brakeFrom = Date.now(); await db.collection("salesConfig").doc("main").set({ brakeFrom: conf.brakeFrom }, { merge: true }); }
      const br = await checkBrake(db, conf.brakeFrom);
      await db.collection("salesConfig").doc("main").set({ brakeLastCheck: Date.now(), brakeSent7: br.sent7, brakeBounced7: br.bounced, brakeSpam7: br.spam, brakeSgOk: br.sgOk }, { merge: true });
      if (br.reason) {
        await db.collection("salesConfig").doc("main").set({ dripEnabled: false, brakeTripped: true, brakeReason: br.reason, brakeAt: Date.now() }, { merge: true });
        try {
          await sendMail(cfg().sendgrid.notify, "【営業の自動ブレーキ】協力工場の募集メールを止めました",
            "自動ブレーキが働いたため、協力工場の募集メールの自動送信を止めました。\n理由：" + br.reason +
            "\n\n営業コンソールの「自動送信」で原因を確かめてから、ブレーキを解除してください。", replyAddr());
        } catch (e) { console.error("ブレーキの通知に失敗", e); }
        console.log("drip: 自動ブレーキ " + br.reason);
        return null;
      }
    }
    const freeKeys = cfg().geminiFree || [];
    if (!freeKeys.length) { console.log("drip: Geminiキー未設定"); return null; }
    const latest = await latestModels(freeKeys[0]);
    const models = freeModelList(latest);
    // メール有りの候補だけを読み、見込みを古い順に送る。見込み全部を古い順に読むと、メールの無い候補で件数の上限が埋まり0通になる(2026-12-06/07/14)。
    // status は読んだあとに絞る（email との組み合わせの索引を作らずに済む）
    // 2026-12-17 社長OK：Brevo が「届かなかった」と返した宛先は名簿で送らない状態にしてから選ぶ
    if (recruit) await markDeadLeads(db);
    const snap = await db.collection("salesLeads").where("email", ">", "").get();
    let sent = 0;
    let abSeq = parseInt(conf.recruitAbSeq, 10) || 0;   // 12/16 から faxSend の中にあり、ここでは未定義で止まっていた
    const mxCache = new Map();
    for (const doc of pure.dripQueue(snap.docs)) {
      if (sent >= perDay) break;
      const l = doc.data(); const email = String(l.email || "").trim().toLowerCase();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      // 配信停止チェック
      const supId = Buffer.from(email).toString("base64").replace(/[^a-zA-Z0-9]/g, "");
      const sup = await db.collection("mailSuppress").doc(supId).get();
      if (sup.exists) { await doc.ref.set({ status: "配信停止", updatedAt: Date.now() }, { merge: true }); continue; }
      // 送る前に、宛先のドメインがメールを受け取れるか（MX）を確かめる。無ければ名簿から外す。調べられなかったときは今日は送らない
      const dom = email.split("@")[1];
      if (!mxCache.has(dom)) mxCache.set(dom, await mxState(dom));
      const mx = mxCache.get(dom);
      if (mx === "none") { await doc.ref.set({ status: "届かない", deadReason: "MXなし", updatedAt: Date.now() }, { merge: true }); continue; }
      if (mx !== "ok") continue;
      // 本文をAI生成(本文のみ。件名・署名・配信停止文はこちらで付ける)
      const prompt = SALES_STAFF.writer.sys + "\n\n" + PRODUCT_KB + "\n\n" + NEWS_KB + "\n\n" +
        "次の見込み先へ送る初回コールドメールの【本文のみ】を書いてください（件名・署名・配信停止文は付けない＝こちらで付けます）。\n" +
        "・宛先: " + (l.company || "") + "（業種:" + (l.kind || "整備関連") + "）" + (l.contact ? " 担当:" + l.contact : "") + "\n" +
        "・メモ: " + (l.note || "（特記なし）") + "\n" +
        "・訴求は『整備士不足・若手の即戦力化』を主軸に、業種に合う時事を1つだけ自然に触れて『だからメカノAIが効く』に着地。\n" +
        "・30秒で読める短さ。押し売り・誇張・古い統計の断定はしない。CTAは体験デモ/LPの1つに集約。\n" +
        "・宛名（例：〇〇 御中）から書き出し、前置きの自己説明は最小限に。";
      let body = "";
      // 登録ページへのリンクは1社ごと（押されたかを数えてから登録ページへ送る）。2026-12-11 社長「替えて」：長い cloudfunctions.net は怪しく見えるので自社のアドレス（go.html が rgo へ送る）
      // 2026-12-16 2案を送る順に交互に（v=1/2。押された数を案ごとに数える）
      const rv = recruit ? (abSeq % 2) + 1 : 0;
      if (recruit) body = pure.recruitBody(l, "https://mechanoai-cablueie.com/go.html?l=" + doc.id + "&v=" + rv, conf.recruitDemandAreas, rv);
      else {
        try { const r = await callGeminiModels(freeKeys[0], models, [{ text: prompt }], "flash", false, 2048); if (!r.failed) body = (r.text || "").trim(); }
        catch (e) { console.error("drip生成エラー", e); }
      }
      if (!body) continue;
      const unsubUrl = "https://" + REGION + "-mecanoai.cloudfunctions.net/unsub?e=" + encodeURIComponent(email);
      const optout = "――――――――――――\n本メールは、貴社が公開されている連絡先へ" + (recruit ? "見積もり依頼をお届けする協力工場の募集" : "整備業向けツール") + "のご案内としてお送りしています。\n今後の配信を希望されない場合は本メールに「配信停止」とご返信いただくか、次のリンクからお手続きください（以後お送りしません）。\n配信停止：" + unsubUrl;
      const text = body + "\n\n" + optout + "\n\n" + (recruit ? RECRUIT_SIGN : MAIL_SIGN);
      const subject = recruit ? pure.recruitSubject(l, conf.recruitDemandAreas, rv) : "整備現場の“調べ物”を減らすツールのご案内（メカノAI）";
      const ok = await sendMail(email, subject, text, replyAddr(), recruit ? RECRUIT_FROM_NAME : "");
      if (ok) {
        await doc.ref.set({ status: "アプローチ中", approachedAt: Date.now(), updatedAt: Date.now() }, { merge: true });
        await db.collection("salesOutbound").add({ leadId: doc.id, company: l.company || "", email: email, subject: subject, body: text, ts: Date.now(), ...(recruit ? { campaign: "recruit", recruitV: rv } : {}) });
        sent++;
        if (recruit) abSeq++;
      }
    }
    if (recruit) await db.collection("salesConfig").doc("main").set({ recruitAbSeq: abSeq }, { merge: true });
    console.log("drip: 送信 " + sent + " 件");
    return null;
  });

/* ②-B メールが無い先へのFAX自動送信(毎朝10:00)。
   秒速FAX等の「メールFAX送信」を使うため専用APIは不要。仕様は下記(公式準拠):
     ・宛先(To) = 業者が発行する固定の送信用アドレス(faxToAddr)
     ・件名(Subject) = 相手先FAX番号(市外局番から・半角数字・ハイフンなし)
     ・本文 = テキスト形式のみ(HTML不可)。自動折り返しが無いため40字で改行しておく。
   ※送信元アドレス(SendGridのfrom)を業者の管理画面で事前登録しておく必要がある。
   salesConfig/main: faxEnabled / faxPerDay / faxToAddr
   ※法令: 特商法のFAX広告オプトイン規制は対個人(to C)向け。事業者間(法人・工場宛=Works)は
     同法26条1項で適用除外のため事前承諾は不要。ただし送信元明記と停止受付は必須運用とする。
     個人向けPocketのFAX送信はしない(対個人はオプトインが必要なため)。 */
const faxDigits = (s) => String(s || "").replace(/[^0-9]/g, "").replace(/^81/, "0");
// メールFAXは自動折り返しされないため、1行40字で改行しておく(超過分が紙から切れるのを防ぐ)
function wrapFax(text, width) {
  const w = width || 40;
  const out = [];
  for (const line of String(text || "").split("\n")) {
    if (line.length <= w) { out.push(line); continue; }
    for (let i = 0; i < line.length; i += w) out.push(line.slice(i, i + w));
  }
  return out.join("\n");
}
function leadFax(l) {
  if (l.fax) return faxDigits(l.fax);
  const m = String(l.note || "").match(/FAX[:：]\s*([0-9\-()（）\s]+)/i);
  return m ? faxDigits(m[1]) : "";
}
exports.faxSend = functions.region(REGION).runWith({ timeoutSeconds: 300, memory: "512MB" })
  .pubsub.schedule("every day 10:00").timeZone("Asia/Tokyo").onRun(async () => {
    const db = admin.firestore();
    const conf = (await db.collection("salesConfig").doc("main").get()).data() || {};
    if (!conf.faxEnabled) { console.log("fax: 無効のためスキップ"); return null; }
    // 協力工場の募集に切り替えている間は、アプリの案内のFAXを送らない（募集用のFAX文面ができたら別に足す）
    if (conf.campaign === "recruit") { console.log("fax: 協力工場の募集のFAX文面ができるまで止めています"); return null; }
    const toAddr = String(conf.faxToAddr || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toAddr)) { console.log("fax: faxToAddr未設定のためスキップ"); return null; }
    if (!(cfg().sendgrid.key && cfg().sendgrid.from)) { console.log("fax: SendGrid未設定のためスキップ"); return null; }
    const perDay = Math.min(Math.max(parseInt(conf.faxPerDay, 10) || 3, 1), 20);
    const freeKeys = cfg().geminiFree || [];
    if (!freeKeys.length) { console.log("fax: Geminiキー未設定"); return null; }
    const latest = await latestModels(freeKeys[0]);
    const models = freeModelList(latest);
    const snap = await db.collection("salesLeads").where("status", "==", "見込み").orderBy("createdAt", "asc").limit(perDay * 6).get();
    let sent = 0;
    for (const doc of snap.docs) {
      if (sent >= perDay) break;
      const l = doc.data();
      if (String(l.email || "").trim()) continue;          // メールがある先はドリップ側に任せる
      const fax = leadFax(l);
      if (!fax || fax.length < 9) continue;
      const sup = await db.collection("faxSuppress").doc(fax).get();
      if (sup.exists) { await doc.ref.set({ status: "送信停止", updatedAt: Date.now() }, { merge: true }); continue; }
      const prompt = SALES_STAFF.writer.sys + "\n\n" + PRODUCT_KB + "\n\n" +
        "整備工場へFAXで送る1枚もののご案内の【本文のみ】を書いてください（宛名行・署名・停止案内はこちらで付けます）。\n" +
        "・宛先: " + (l.company || "") + "（業種:" + (l.kind || "整備工場") + "）\n" +
        "・メモ: " + (l.note || "（特記なし）") + "\n" +
        "・FAXは紙に印刷される前提。1枚に収まる分量（600字以内）で、罫線や記号の装飾は使わず、短い段落と行頭『・』の箇条書きで読みやすく。\n" +
        "・自動折り返しが効かないため、1行は40字以内に収め、自分で改行を入れること。URLは行の先頭に単独で置く。\n" +
        "・訴求は『整備士不足・若手の即戦力化』『診断や調べ物の時間短縮』を主軸に、工場向けWorksの話に絞る。\n" +
        "・個人向けPocketの話は書かない。押し売り・誇張・数字の捏造はしない。\n" +
        "・最後は『まずは無料デモをご覧ください』程度の一言で締める。";
      let body = "";
      try { const r = await callGeminiModels(freeKeys[0], models, [{ text: prompt }], "flash", false, 2048); if (!r.failed) body = (r.text || "").trim(); }
      catch (e) { console.error("fax生成エラー", e); }
      if (!body) continue;
      const head = (l.company || "") + " 御中\n\n";
      const stop = "――――――――――――\n" +
        "本FAXは、貴社が公開されている連絡先へ整備業向けツールのご案内としてお送りしています。\n" +
        "今後の送付が不要な場合は、お手数ですが下記までご一報ください。以後お送りいたしません。\n" +
        "停止のご連絡：TEL 080-3692-0101 ／ Mail cablueie.123@gmail.com";
      // 件名＝相手先FAX番号。本文はテキストのみ・40字で改行してから渡す。
      const text = wrapFax(head + body + "\n\n" + stop + "\n\n" + MAIL_SIGN, 40);
      const ok = await sendMail(toAddr, fax, text, replyAddr());
      if (ok) {
        await doc.ref.set({ status: "アプローチ中", approachedAt: Date.now(), approachCh: "fax", updatedAt: Date.now() }, { merge: true });
        await db.collection("salesOutbound").add({ leadId: doc.id, company: l.company || "", fax: fax, channel: "fax", subject: "FAX " + fax, body: text, ts: Date.now() });
        sent++;
      }
    }
    await db.collection("salesConfig").doc("main").set({ faxLastRun: Date.now(), faxLastSent: sent }, { merge: true });
    console.log("fax: 送信 " + sent + " 件");
    return null;
  });

/* ③ 受信メールへのAI自動返信。SendGrid Inbound Parse からの POST(multipart)を受ける。
   相手の返信/質問を営業チーム(CS担当)のAIが読み、
     ・料金/契約/見積 に関する質問 → 自動送信せず、下書き付きで運営(Gmail+プッシュ)へ通知(＝人が確認)
     ・それ以外 → AIが返信文を作成し自動送信
   「配信停止」返信は mailSuppress に登録。すべて inboundMails に記録。
   ※常に 200 を返す(SendGrid が再送しないように)。 */
exports.inboundMail = functions.region(REGION).runWith({ timeoutSeconds: 120, memory: "512MB" })
  .https.onRequest(async (req, res) => {
    if (req.method !== "POST") return res.status(200).send("ok");
    // ★正規の受信サービス(SendGrid Inbound Parse)からの呼び出しのみ受理する。
    //   INBOUND_SECRET が .env に設定されている時だけ検証(未設定なら従来どおり=自動返信を止めない)。
    //   合言葉は ?k=... または X-Inbound-Secret ヘッダで受け取る。SendGrid側のParse URLに ?k=... を付けて登録する。
    const inSecret = String(process.env.INBOUND_SECRET || "").trim();
    if (inSecret) {
      const given = String((req.query && req.query.k) || req.headers["x-inbound-secret"] || "").trim();
      if (given !== inSecret) { console.warn("inbound: 合言葉不一致で拒否"); return res.status(403).send("forbidden"); }
    }
    const db = admin.firestore();
    let fields = {};
    try { fields = await parseInbound(req); }
    catch (e) { console.error("inbound解析失敗", e); return res.status(200).send("ok"); }

    const fromEmail = extractEmail(fields.from);
    if (!fromEmail) return res.status(200).send("ok");
    const subject = decodeInbound(fields, "subject").slice(0, 300);
    let text = decodeInbound(fields, "text").trim();
    if (!text && fields.html) text = decodeInbound(fields, "html").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const cleanBody = stripQuoted(text).slice(0, 4000);

    // ループ/自動応答/エラー通知は無視
    const sgFrom = String(cfg().sendgrid.from || "").toLowerCase();
    if (fromEmail === sgFrom || /sendgrid\.net$/.test(fromEmail) ||
        /(mailer-daemon|no-?reply|postmaster|do-?not-?reply)/i.test(fromEmail)) {
      return res.status(200).send("ok");
    }

    const inRef = await db.collection("inboundMails").add({
      from: fromEmail, to: String(fields.to || "").slice(0, 300),
      subject, body: cleanBody, raw: text.slice(0, 8000),
      status: "新規", ts: Date.now(),
    });

    // 配信停止
    if (/配信停止|配信を停止|停止希望|unsubscribe/i.test(text)) {
      const supId = Buffer.from(fromEmail).toString("base64").replace(/[^a-zA-Z0-9]/g, "");
      await db.collection("mailSuppress").doc(supId).set({ email: fromEmail, ts: Date.now(), via: "reply" }, { merge: true });
      const ls = await db.collection("salesLeads").where("email", "==", fromEmail).limit(5).get();
      for (const d of ls.docs) await d.ref.set({ status: "配信停止", updatedAt: Date.now() }, { merge: true });
      await inRef.set({ status: "配信停止処理済み" }, { merge: true });
      return res.status(200).send("ok");
    }

    // 対象リード・直近の送信内容(文脈)
    let lead = null, leadId = null;
    const ls = await db.collection("salesLeads").where("email", "==", fromEmail).limit(1).get();
    if (!ls.empty) { lead = ls.docs[0].data(); leadId = ls.docs[0].id; }
    let lastOut = "";
    try {
      const os = await db.collection("salesOutbound").where("email", "==", fromEmail).orderBy("ts", "desc").limit(1).get();
      if (!os.empty) lastOut = String(os.docs[0].data().body || "").slice(0, 1500);
    } catch (e) { /* 索引未作成でも致命ではない */ }

    // AIで「分類＋返信文」を生成(CS担当 円)
    const freeKeys = cfg().geminiFree || [];
    if (!freeKeys.length) { console.error("inbound: Geminiキー未設定"); return res.status(200).send("ok"); }
    const latest = await latestModels(freeKeys[0]);
    const models = freeModelList(latest);
    const staff = SALES_STAFF.cs;

    // ★パスワード再設定の依頼を検知したら、実際の再設定リンクを発行して返信本文へ差し込む
    const pwAsk = /(パスワード|ぱすわーど|password)/i.test(text) && /(忘|再設定|リセット|reset|わから|分から|できない|入れ|ログイン)/i.test(text);
    let pwBlock = "";
    if (pwAsk) {
      let resetLink = "";
      try { resetLink = await admin.auth().generatePasswordResetLink(fromEmail); } catch (e) { /* アカウント無し等 */ }
      if (resetLink) {
        pwBlock = "\n【最重要・パスワード再設定】相手はログインパスワードの再設定を希望しています。返信本文に、次の『パスワード再設定リンク』を一字一句そのまま（改変・短縮せず）必ず記載し、(1)リンクを開く (2)新しいパスワードを入力して保存 (3)そのパスワードでログイン、という手順と、セキュリティのためリンクには有効期限がある旨を案内してください。『折り返し案内します』ではなく、このリンクをその場で提示すること。\nパスワード再設定リンク: " + resetLink + "\n";
      } else {
        pwBlock = "\n【最重要・パスワード再設定】相手はパスワード再設定を希望していますが、この差出人メールアドレスに紐づくアカウントが見つかりませんでした。ご登録のメールアドレス（またはログインID）のご確認をお願いする旨を丁寧に案内し、確認後に再設定リンクをお送りする、と伝えてください。推測でリンクは記載しないこと。\n";
      }
    }
    const prompt = `${staff.sys}

${PRODUCT_KB}

${NEWS_KB}

以下は見込み客/問い合わせ主から届いたメールです。あなたはこれに返信します。
【送信元】${lead ? ("会社:" + (lead.company || "-") + " 担当:" + (lead.contact || "-") + " 業種:" + (lead.kind || "-")) : fromEmail}
【件名】${subject || "(なし)"}
【相手の本文】
${cleanBody || "(本文なし)"}
${lastOut ? "\n【こちらが直前に送った内容(参考)】\n" + lastOut + "\n" : ""}
${pwBlock}
やること:
1) この相手の用件が「料金・価格・費用・見積・支払・契約条件・割引」に関する質問や交渉を含むか判定する。
2) 返信メールの本文を、CS担当として丁寧かつ簡潔に作成する。製品KBの事実のみを根拠にし、金額はKB記載の範囲で正確に。答えられない点は「担当より折り返す」と案内。誇張・虚偽は書かない。CTAは押しつけない。
   ★人間味(重要): いかにもAIが書いたと分かる機械的・テンプレ的な文章にしない。実在の担当者が自分の言葉で書いた自然なメールにする。定型フレーズの乱発・「〜させていただきます」の多用・絵文字/記号の過剰装飾・見出しの詰め込みを避け、相手の問い合わせ内容に具体的に触れた一言を自然に添える。堅すぎず、誠実で温度感のある文面に。AIである旨や自動生成である旨のメタ発言は絶対にしない。

出力形式(厳守):
1行目: 「CATEGORY: pricing」または「CATEGORY: other」だけを書く
2行目: 「---」
3行目以降: そのまま送れる返信本文の完成形(宛名から書き出す)。末尾に下記の署名をそのまま入れる:
${SIGNATURE}`;

    // 営業まわりは無料キーのみを使う。有料キー(GEMINI_KEY_PAID)は車検証の全体スキャンとターボ/ツインターボ専用。
    //  ★営業側で有料キーを使うと、月間の上限金額を使い切って車検証の高精度読み取り(無料キーへ落とさない設計)が止まるため。
    let out = { failed: true };
    {
      const start = Math.floor(Math.random() * freeKeys.length);
      for (let i = 0; i < freeKeys.length; i++) {
        out = await callGeminiModels(freeKeys[(start + i) % freeKeys.length], models, [{ text: prompt }], "flash", false, 4096);
        if (!out.failed) break;
      }
    }
    if (out.failed) {
      console.error("inbound: AI生成失敗");
      await notifySuperMail("【メカノAI・要対応】受信メール(AI生成に失敗)",
        "AIの返信生成に失敗しました。手動で対応してください。\n\n差出人: " + fromEmail + "\n件名: " + subject + "\n本文:\n" + cleanBody);
      await inRef.set({ status: "要対応(生成失敗)" }, { merge: true });
      return res.status(200).send("ok");
    }

    // 出力パース(CATEGORY 行 → 本文)
    const rawTxt = String(out.text || "").trim();
    let category = "other", reply = rawTxt;
    const mm = rawTxt.match(/^\s*CATEGORY:\s*(pricing|other)\b/i);
    if (mm) { category = mm[1].toLowerCase(); reply = rawTxt.replace(/^[\s\S]*?---\s*/, "").trim(); }
    // 保険: 本文に料金系ワードがあれば pricing 扱いに寄せる(取りこぼし防止)
    if (category !== "pricing" && /(料金|価格|費用|見積|支払|契約|金額|割引|いくら|コスト)/.test(cleanBody)) category = "pricing";

    const replySubject = /^re:/i.test(subject) ? subject : ("Re: " + (subject || "お問い合わせの件"));

    if (category === "pricing") {
      // 料金/契約系 → 自動送信しない。運営が確認して手動返信。
      await inRef.set({ status: "要確認(料金)", category, draft: reply, leadId: leadId || null }, { merge: true });
      await notifySuperMail("【メカノAI・要確認】料金の質問が届きました（返信下書きあり）",
        "料金・契約に関するご質問のため、自動返信は行っていません。内容をご確認のうえ手動で返信してください。\n\n" +
        "▼差出人\n" + fromEmail + (lead ? "（" + (lead.company || "") + "）" : "") + "\n\n" +
        "▼相手の本文\n" + (cleanBody || "(本文なし)") + "\n\n" +
        "▼AIが用意した返信の下書き（このまま/修正して使えます）\n――――――\n" + reply + "\n――――――");
      await pushSuper("料金の質問が届きました", fromEmail + " さんから料金の質問。確認して返信してください。");
      return res.status(200).send("ok");
    }

    // それ以外 → AIの返信を自動送信
    const ok = await sendMail(fromEmail, replySubject, reply, replyAddr());
    await inRef.set({ status: ok ? "AI自動返信済み" : "送信失敗", category, reply, leadId: leadId || null }, { merge: true });
    if (ok) {
      await db.collection("salesOutbound").add({
        leadId: leadId || null, company: lead ? (lead.company || "") : "",
        email: fromEmail, subject: replySubject, body: reply, kind: "auto-reply", ts: Date.now(),
      });
      if (leadId) await db.collection("salesLeads").doc(leadId).set({ status: "商談中", updatedAt: Date.now() }, { merge: true });
      await pushSuper("AIが自動返信しました", fromEmail + " さんへ返信済み(料金以外)。");
    }
    return res.status(200).send("ok");
  });

/* =========================================================================
   営業ルーム(社内専用) — AI社員が働く疑似会社ツール。運営(super)専用。
   メカノAIを法人へ売り込むための「営業支援＋AI社員チーム」。
   POST {action, ...} :
     - "generate": {role, task, lead, history} → {text}  AI社員が提案文/メール/戦略等を生成
     - "listLeads": → {leads:[...]}                        見込み客一覧
     - "saveLead": {lead} → {id}                           見込み客を保存/更新
     - "delLead": {id} → {ok}                              見込み客を削除
   見込み客は salesLeads コレクションに保存(Admin SDK経由・ルール不要)。
   鍵はサーバー内のみ。営業文の送信・投稿は行わない(下書き生成まで)。
   ========================================================================= */

// メカノAIの製品情報(AI社員が営業トークに使う共有ナレッジ)。事実に基づいて話させる土台。
const PRODUCT_KB = `【製品】メカノAI（MECHANO-AI）— 自動車・トラック整備士向けの現場ツール(PWA)。
【提供元】Cablueie（読み: カブリエ）。
【キャッチコピー／核メッセージ(営業メール・DM・チラシで必ず織り込む)】「AIと共に働く時代へ。人手不足を補い、若手が育つ現場をつくる。」（＝AIと人が共存し、人手不足の解消と人材育成につながる、という思想）
・これは"これからの整備現場はこう変わる"という時代のビジョン。営業文の軸として、書き出し(つかみ)か締めのどちらかで必ず一度は伝える。
・一字一句同じでなくてよい。相手(整備工場/運送/ディーラー)や文脈に合わせてニュアンスを変えて言い換えてよい（例:「AIに置き換えられるのではなく、AIと組んで人が伸びる時代です」「調べ物と記録はAIに任せ、人は判断と技術に集中。それが人材育成にもつながります」等）。
・"人を置き換える"のではなく"人の力を引き出す・共存する"というトーンを守る（脅しや煽りにしない）。
【アプリURL】https://mechanoai-cablueie.com/ ← これは"アプリ本体"のURL（体験・紹介用）。★お問い合わせ先ではない。
【重要】このURLを文面に載せるときは「アプリ体験・詳細はこちら」等と書く。絶対に「お問い合わせ先」「連絡先」として書かない。
問い合わせ・申込みの宛先は、営業担当自身の署名欄（[会社名/担当者名/電話/メール]のプレースホルダ）を使うこと。
【主な機能】※「故障診断の一括検索」＋「車検証を読むだけで出る諸元」がメカノAIの主役。続けて「次回への申し送り」と工場内の共有。
★修理タブ(修理手順の提示)・整備カルテ・メカ君に教える(現場の知見の登録) は2026-12-05から画面に出していないので、営業文には書かない。
・★故障診断の一括検索（最大の売り）: 故障コード(DTC)や「エンジンがかからない/警告灯が点いた」等の症状を入力するだけで、考えられる原因・点検すべき箇所・対処法をAIが一括で提示。これまで整備書・過去事例・ネットを何本も横断して調べていた"原因の切り分け"が、一度の検索でまとまって出る。裏取り検索にも対応。若手やベテラン不在時でも診断の当たりを素早くつけられる（＝人手不足・若手育成にも直結）。
・★点検の手引き（診断の続き）: 原因候補ごとに『点検手引書』を開くと、どこを・どう確かめるかを順番に示す。可能性の高い順・理由・切り分け方・改善の見込みつきなので、経験の浅いスタッフでも当たりをつけて点検に入れる。
・★次回への申し送り(引き継ぎ漏れを防ぐ): 次に気をつけること(例: 次回車検時にブレーキホース交換)を書いておくと、次にその車を読み込んだ人の画面の一番上に必ず出る。対応済みにするまで消えない。写真も付けられるので、傷みの具合や場所をそのまま次の人に見せられる。店舗内は全端末で共有するので、担当者が替わっても伝わる。
・車検証をQR/カメラでスキャン → 車両情報を即取得(車両カードに車名・型式・車台番号・原動機型式などを表示)
・メンテナンス諸元(締付トルク・オイル粘度/量・各種容量)をAIが即表示
・点検日・満了の管理(次回の定期点検日を記録。車両の一覧で「満了が近い」「点検が近い」「申し送りあり」を絞り込める)
・FAINESへすぐ移動(FAINES(日整連の整備情報システム)をご契約の工場は、車両の画面から該当ページへ移動できる。★別途FAINESの会員契約が必要。FAINESの中身がメカノAIに入っているわけではないので、そう書かない)
・法人向けクラウド同期(店舗内で車両DB・記録を共有。席指名・端末管理)
・入庫管理ボード(車検証スキャン時に「車検/定期点検/一般修理/板金」の入庫区分を選ぶだけで色分けボードに自動表示。費用回収=未回収/回収済/自社立替やコメントも記録。事務は"入庫管理だけの専用モード"で使え、新規入庫は音とポップで全端末に通知・自動同期。事務と工場の連携がスムーズに)
・入出庫カレンダー(社内共有。入庫/出庫の実績と入庫予定/出庫予定を月カレンダーで一覧。会社メンバー全員が閲覧可)。★集金の自動記録＋通知: 入庫車両の申し送りコメントに「◯日集金」等と書くだけで、AIが集金日を判別してカレンダーに💰集金予定を自動登録。「キャンセル」「集金済み」等と書けば予定を自動で取り消し。さらに集金日当日、指定した担当メンバー(管理者がメンバー管理で選ぶ)だけにプッシュ通知(午後→13時/午前→9時/時刻明記→その時刻/記載なし→9時)。未回収代金の集金忘れを防ぐ。
・申し送りコメント(入庫車両ごとにコメントを残すと全端末に通知。未読は小さな赤丸で表示)
【料金(法人)】3プラン。①NA: 月¥7,980/年¥86,000(AI検索なし)。②ターボ: 月¥12,800/年¥138,000(月500回検索)。③ツインターボ: 月¥19,800/年¥198,000(検索無制限・指名3席、4席目〜+¥3,000/月)。端末追加も可。年額は約2か月分お得。
【無料トライアル】法人はご契約から7日間無料。期間中は自社の実データで全機能を試せ、初回請求は8日目から。カード登録なしでも開始できる（クロージングの後押しに使える強力な材料）。
【プラン変更と日割り精算(よくある質問)】設定タブ→プランを変更する、で NA↔ターボ↔ツインターボ をいつでも変更できる。★変更しても契約は1本のまま(新規契約が二重に増えない)。①無料トライアル中(契約7日以内)に変えた場合＝まだ¥0なので請求は起きず、トライアル終了後は"変更後プラン"の料金で初回請求。②有料期間に入ってから変えた場合＝Stripeが「元プランの残り日数分」と「新プランの残り日数分」を日割りで自動計算し、その差額を次回の請求書にまとめて計上(その場で即請求されるわけではない)。アップグレード(例:NA→ターボ)は差額が加算、ダウングレード(例:ツインターボ→NA)は使わなかった分がクレジット(次回請求から自動で差し引き)になる。支払い間隔(月額↔年額)の変更も同じく日割りで次回請求に反映。
【支払い方法(よくある質問)】お支払いは請求書リンクから、カード払い（分割払い可）または銀行振込に対応。コンビニ払い・PayPayは現在準備中(未対応)。請求書は各サイクルで自動的に契約者のメールへ送付され、メール内のリンク(請求書ページ)から支払える。★銀行振込の場合＝請求書ページを開くと専用の振込先口座(Stripeが発行する仮想口座)と振込金額が表示され、そこへ振り込むと自動で入金照合・支払い完了になる(手作業の消込は不要)。カード払いの人も同じ請求書ページでその場でカード入力して支払える。支払い期限は請求書発行から14日。無料トライアル中(最初の7日)は¥0のため請求書は送られず、8日目の初回請求から送付が始まる。
【決済・セキュリティ(よくある質問・安心材料)】決済処理は世界標準の決済会社Stripe(ストライプ)が行い、通信は暗号化(SSL/TLS)される。★カード番号や振込情報はStripe側で厳重に管理され、メカノAI(当社)のサーバーやアプリにカード番号が保存されることは一切ない(Stripeは国際的なカード業界セキュリティ基準PCI DSSに準拠)。請求書や振込先口座は必ず正規のStripeドメイン(buy.stripe.com / 請求書URL)で表示されるので、そこ以外で口座やカードを入力しないよう案内してよい。整備データ(車両情報・申し送り等)は決済情報とは別に管理され、決済で外部に渡ることはない。特定商取引法に基づく表記・プライバシーポリシーも公開済み(https://mechanoai-cablueie.com/tokushoho.html ／ /privacy.html)。
【解約(よくある質問)】設定タブ→プランを変更する→「解約する」からいつでも解約可。解約後も、契約済み期間の満了までは利用できる。
【体験デモ】ログイン不要で操作を体験できる無料デモがある → https://mechanoai-cablueie.com/?demo=1 （サンプルの軽バン=ダイハツ ハイゼットカーゴで、車両情報→メンテ諸元→故障診断→申し送り を6ステップのガイド付きで実際に触れる。診断は『P0401』で原因候補(可能性の高い順・理由・切り分け・改善の見込み)と点検手引書のサンプルが出る。デモのAIは固定のサンプル回答で、それ以外の入力には案内文が返る。最後の画面から『個人で使う（7日間無料）』=Pocketの無料登録、『会社で導入する』=法人向けの詳細(biz.html)へ進める）。営業文では「まず無料で触ってみてください」と案内可。
【お申し込み専用フォーム】1分で申し込める短いフォーム → https://mechanoai-cablueie.com/apply.html 。★メールで「申し込む・話を進めたい」相手にはLPではなくこのフォームへ誘導する（本文で説明済みなので、行動導線はフォームに集約）。?plan=turbo 等でプラン事前選択も可。
【申込→アカウント自動発行(重要・最新仕様)】申込フォーム(apply.html)や問い合わせで「契約手続きを進めたい(contract)」を送ると、テナント＋7日間トライアル＋ログインID・初期パスワードがその場で自動発行され、申込者へ自動返信メール(ログインID・初期パスワード・店舗コード・アプリQR・導入ガイド入り)が即時届く。運営の手作業はゼロ。※安全のため、既に登録済みのメールアドレスは自動発行せず既存ログインを保護する（その場合は受付のみ返信）。営業では「お申し込み後すぐにIDとパスワードが自動で届き、その日から使えます」と案内してよい。
【整備メモ(無料の公開ページ)】ログイン不要で読める点検メモ集 → https://mechanoai-cablueie.com/guide/ 。点検の手引き16・症状別31・故障コード別65の計112ページ。例: DPF/DPD/DPR点検 → https://mechanoai-cablueie.com/guide/tebiki/dpf.html ／ 尿素SCR系統点検 → https://mechanoai-cablueie.com/guide/tebiki/scr.html ／ エアブレーキ系統点検(大型) → https://mechanoai-cablueie.com/guide/tebiki/air-brake.html 。★使い方: 相手の業種や関心に合うページを1つだけ「現場で使える参考資料」として添えると、売り込みでなく役立つ情報として読まれやすい(運送会社・大型車を扱う工場には大型車系のページ)。各ページ末尾からデモや申込に進める。内容は参考情報で、数値・手順は整備要領書で確認する旨はページにも明記してある。誇張して「これだけで直せる」等とは書かない。
【法人向けLP】機能・料金・導入の流れ・FAQをまとめたページ → https://mechanoai-cablueie.com/biz.html （じっくり検討したい人向けの詳細ページ。まだ迷っている相手のみ案内）。
【サービス紹介資料】そのまま送れる資料ページ（印刷・PDF化も可）→ https://mechanoai-cablueie.com/shiryou.html 。★「資料請求」への返信では、この資料リンクを必ず案内する（相手はここで機能・料金・会社概要をまとめて確認できる）。
【MECHANO-AI Pocket（個人向け）】提供中。基本無料・7日間無料→月¥500。Web版(ブラウザ)で提供中。ログイン画面の「Pocket ＞ 7日間無料ではじめる」でメール入力→Pocket専用ID・初期パスワードを自動発行・自動返信。スマホのブラウザからそのまま使え、ホーム画面に追加すればアプリのように起動できる。※App Store/Google Playのストア版は現在準備中のため、案内には出さない。※法人向けは「MECHANO-AI Works」。
【育てるコンセプト（重要な価値・差別化）】メカノAIのAI回答（諸元・トルク値など）は"参考値"。もし違っていても、その場で正しい値に訂正して保存でき、次回からは自社の正しい値が上書き表示される。つまり使うほど"自社仕様の正しい数値"が蓄積する。直した数値は社内で共有され、若手や外国人スタッフも同じ正解に到達できる。営業では『人手不足の解消・若手/外国人の育成』に加えて、この"使うほど自社だけの資産になる"を前向きな価値として伝える。同時に「AIは参考値、最終確認は整備書で」という誠実な姿勢も必ず併記する。
【多言語対応】画面は日本語・英語に対応。外国人スタッフや技能実習生でも使え、人手不足の現場で戦力化しやすい（人手不足の訴求と直結する強み）。
【安心材料】特定商取引法に基づく表記・プライバシーポリシーを公開済み。訪問営業や電話勧誘はしない方針（問い合わせは相手が選んだ手段のみ）。
【強み】車検証を読むだけで諸元が出て、故障診断の一括検索で"原因の切り分け"が一発。気づいたことは申し送りで次の人へ必ず伝わる。現場の紙作業・調べ物を削減。最新Geminiで高精度。整備士目線のUI。`;

// 時事ネタ(営業トークのフック)。使えるものだけ自然に織り込ませる。誇張・古い断定はしない。
const NEWS_KB = `【営業に使える時事の背景(2026年時点)】
・整備士不足/高齢化【最重要・主軸】: 自動車整備士は人手不足と高齢化が深刻。若手が入らず、ベテランの退職で技術継承が課題。メカノAIは「ベテランの勘・経験に頼っていた“調べ物”を標準化し、入って間もない若手でも締付トルクや諸元に即到達＝即戦力化」できる。教育・OJTの負担も軽くなる。この『人手不足の解消／若手の即戦力化』は、特に断りがなければ全ての営業文で主軸の訴求として前面に出す。
・物流2024年問題の余波: ドライバー・車両の稼働を止められない運送/GS併設整備では、点検整備の効率化・ダウンタイム短縮の価値が高い。
・電子化/DX圧力: 車検証の電子化(ICタグ)、点検記録のデジタル化の流れ。紙・手書き作業からの脱却ニーズ。
・車両の高度化: 電動車(HV/EV)や先進安全装備の普及で、参照すべき整備情報・締付トルク/専用手順が増加。都度調べる負担が増えている。
・GS併設整備の事情: 給油客対応と整備を少人数で回すため、1人当たりの生産性・段取りの速さが死活的。車検証から一気に情報を出せる価値が大きい。
使い方: 相手の業種に合うものを1つだけ自然に触れる。ニュースの受け売りにせず「だからメカノAIが効く」に必ず着地させる。数値の断定や古い統計の捏造はしない。`;

// コールドメール(飛び込みメール)作成ルール。特定電子メール法に準拠させるための固定要件と署名。
// ★署名ブロックは事実情報。改変せずそのまま末尾に付けること。
const COLD_EMAIL_GUIDE = `【コールドメール(初回営業メール)を書くときの必須ルール — 特定電子メール法に準拠】
1. 件名は誇大・釣りにしない。会社名や用件が分かる簡潔なものにする（例：整備現場の調べ物を減らすツールのご案内／メカノAI）。
2. 本文は短く（読むのに30秒）。「相手の課題→メカノAIで解決→興味あれば返信/LP」の流れ。押し売り・不安を煽る表現は禁止。
3. 相手が企業サイト等に公開しているアドレス宛を想定。売り込みは1リンク（LP）に集約する。
4. 本文末尾に、まず下記の【配信停止の一文】を入れ、その直後に共通署名（後述のSIGNATURE）をそのまま付ける（削除・改変しない）。配信停止の導線が無いと違法。
5. URLは「アプリ体験・詳細はこちら」等と書く。お問い合わせ先はメール（署名内）。虚偽の実績・数値は書かない。

【配信停止の一文（コールドメールのみ、署名の直前に入れる）】
本メールは、貴社が公開されている連絡先へ、整備業向けツールのご案内としてお送りしています。今後の配信を希望されない場合は、本メールに「配信停止」とご返信ください。以後お送りしません。`;

// メール共通署名（実データ・固定）。★[会社名]等のプレースホルダは絶対に使わず、この実際の情報をそのまま書く。
const SIGNATURE = `【メール署名（実データ・固定）。メール類の末尾に必ずこのまま入れる。[会社名]/[担当者名]/[電話番号]/[メールアドレス] のようなプレースホルダは絶対に使わない】
――――――――――――
メカノAI（MECHANO-AI）
Cablueie（カブリエ）　担当：中江
〒894-0062 鹿児島県奄美市名瀬有屋町36-2
TEL：080-3692-0101　Mail：cablueie.123@gmail.com
お申し込み（専用フォーム・1分）：https://mechanoai-cablueie.com/apply.html
サービス詳細（LP）：https://mechanoai-cablueie.com/biz.html
――――――――――――`;

// 個人版(MECHANO-AI Pocket)のプロダクト情報。営業コンソールで商材=Pocketを選ぶと使う。
const POCKET_KB = `【製品】MECHANO-AI Pocket — 整備士“個人”向けのアプリ（Web版・スマホ対応。ブラウザで使え、ホーム画面に追加すればアプリのように起動）。メカノAIの個人版。★App Store/Google Playのストア版は現在準備中で未提供のため、営業文では「ストアで検索/ダウンロード」とは書かない。
【提供元】Cablueie（読み: カブリエ）。
【ターゲット】整備工場勤務の整備士個人、若手/見習い、副業・出張整備、趣味で整備する人など“ひとりで使う”人。会社契約ではなく個人が自分のスマホで使う。
【できること】車検証スキャン→車両情報取得／メンテナンス諸元(締付トルク・オイル粘度/量・各種容量)を即表示／AI故障診断(ダイアグコードや症状から原因を可能性の高い順に。理由・切り分け方・点検の手引きつき)／次回への申し送り(気づいたことを書いておくと、次にその車を読み込んだときに必ず表示。端末内に保存)／日本語・英語。★修理タブ(修理のやり方)・整備カルテ・メカ君に教える は2026-12-05から画面に出していないので、営業文には書かない。
【データ】記録は端末内のみに保存し外部に送らない。プライバシーに安心。
【AI(重要)】AIはユーザー自身のGoogle無料APIキーで動く（クレジットカード登録不要・通常利用なら無料枠に収まる）。設定タブの案内どおり取得して貼り付けるだけ。
【料金】ダウンロード無料。最初の7日間は全機能無料。8日目以降は月額¥500。いつでも解約可。
【決済・セキュリティ(よくある質問・安心材料)】月額¥500の決済は世界標準の決済会社Stripe(ストライプ)が処理し、通信は暗号化(SSL/TLS)される。カード番号はStripe側で厳重に管理され、メカノAIのサーバーやアプリにカード番号が保存されることは一切ない(StripeはPCI DSS準拠)。カード入力は必ず正規のStripe画面(checkout.stripe.com等)で行われる。整備記録は端末内に保存され外部送信しないため、決済とデータは完全に別管理。解約は設定タブからいつでも可能で、契約済み期間の満了まで利用できる。
【入手・申込(最新仕様)】Web版(ブラウザ)で提供中: https://mechanoai-cablueie.com/ を開き、ログイン画面の「Pocket ＞ 7日間無料ではじめる」でメールアドレスを入力すると、その場でPocket専用のログインID(=入力したメール)と初期パスワードが自動発行され、自動返信メールで即座に届く。届いたID/パスで「Pocket ＞ ログイン」からログイン。スマホでは同じ画面をブラウザで開き、ホーム画面に追加すればアプリのように起動できる。パスワードは設定タブの「🔑パスワードを変更」で変更可。※App Store/Google Playのストア版は現在準備中で未提供。
【ID/パス自動発行・自動返信(重要)】Web版の申込は運営の手作業ゼロで即時発行・即時メール返信。※発行されるIDは個人版(Pocket)専用で、法人版(Works)ではログインできない。既に登録済みのメールは保護のため自動発行せず、既存ID/パスでのログイン案内を返す。
【登録の直通リンク】https://mechanoai-cablueie.com/?pocket=start を開くと、Pocketの無料登録フォーム(メールアドレス入力)がそのまま出る。SNS投稿・紹介文・返信メールで「ここから7日間無料で始められます」と案内するときは、このリンクを使ってよい。
【整備メモ(無料の公開ページ)】ログイン不要で読める点検メモ集 → https://mechanoai-cablueie.com/guide/ （点検の手引き16・症状別31・故障コード別65）。各ページ末尾の「個人で使う（7日間無料）」からPocketの無料登録に進める。SNS投稿や紹介文で「現場で使える無料の点検メモ」として紹介してよい。内容は参考情報で、最終確認は整備要領書で、という姿勢は保つ。
【デモについての注意(混同防止)】登録不要のデモ(?demo=1)は個人版Pocketとして動く。入庫状況・入出庫カレンダー・社内共有はWorksだけの機能なので、デモには出ない。Pocketで使えるのは スキャン・メンテ諸元・故障診断・申し送り。デモの最後の画面の「個人で使う（7日間無料）」からPocketの無料登録に進める。
【個人版LP】できること・料金・始め方・よくある質問をまとめたページ → https://mechanoai-cablueie.com/pocket.html 。『サービス詳細はこちら』と案内するときはこのリンクを使う。
【体験デモ】登録不要: https://mechanoai-cablueie.com/?demo=1 ／ よくある質問: https://mechanoai-cablueie.com/faq.html?v=personal ／ ご案内資料(サービス詳細・料金・始め方): https://mechanoai-cablueie.com/haifu-personal.html 。★印刷して渡す資料・PDFがほしい相手にはこのPocketご案内資料を使う。法人LP(biz.html)は個人向けでは使わない。
【核メッセージ（訴求の中心・重要）】価値は複数あり、特定の機能に偏らせない。次を"横並びの主役"として扱う: ①AI故障診断(症状の問診やダイアグコードDTCから原因を切り分け) ②メンテナンス諸元の即表示(締付トルク・オイル粘度/量など) ③次回への申し送り(気づいたことを残すと、次にその車を読み込んだときに必ず出る。端末内保存) ④日本語/英語対応。共通の芯は「ベテランに聞けなくても、一人で作業を前に進められる」。文面ごとにテーマに合う切り口を選び、毎回トルク/オイルの話に偏らないこと(診断も同等に前面に出す)。ワンコイン(¥500/月)で全機能、まずは7日間無料。
【法人版との違い】店舗内クラウド共有・入庫管理ボード(入庫区分の選択)・入出庫カレンダー・メンバー/端末管理・プラン課金は法人向け「MECHANO-AI Works」の機能。Pocketではスキャンしても入庫区分は聞かれない。Pocketは個人1台・端末内で完結。`;

// Pocket(個人向け)文面のルール。SIGNATURE(法人署名)やコールドメール法規則の代わりに使う。
const POCKET_RULES = `【MECHANO-AI Pocket 用の書き方ルール】
・読み手は“個人の整備士”。かしこまった法人営業メール調にせず、同じ現場目線の親しみやすい語り口にする（ただし誠実に）。
・行動導線は「ログイン画面のPocket＞7日間無料ではじめる でメール入力→ID・パスが自動で届く」＋「まず7日間は無料」。リンクを1つだけ載せるなら直通の https://mechanoai-cablueie.com/?pocket=start （無料登録フォームがそのまま開く）。スマホはブラウザで開いてホーム画面に追加すればアプリのように使える、と一言添えてよい。★App Store/Google Playのストア版は現在準備中で未提供のため「ストアでダウンロード／検索」とは書かない。★法人向けの申込フォームや会社署名（担当:中江…）、店舗共有・入庫管理などの法人機能は個人向け文面に混ぜない。
・料金は『ダウンロード無料 → 7日間無料 → 以降 月¥500』。AIは『自分の無料APIキーで動く（クレカ登録不要）』を分かりやすく一言添える。
・依頼された媒体（アプリストア説明文／SNS投稿／動画概要／紹介チラシ／レビュー返信 等）に最適な長さ・体裁で書く。ハッシュタグや絵文字は頼まれた時だけ・使いすぎない。
・誇張・虚偽は書かない。「AIの回答は参考値、最終確認は整備書で」という誠実な姿勢は保つ。`;

// AI社員(疑似会社の各部門)。role → {name, sys}
const SALES_STAFF = {
  bucho: {
    name: "営業部長 剛田",
    sys: "あなたはメカノAI販売会社の営業部長。B2B法人営業(自動車整備工場・運送会社・ディーラー)のプロ。戦略立案・優先順位付け・商談の進め方・切り返しトークを、現実的で具体的に指示する。精神論でなく数字と手順で語る。",
  },
  writer: {
    name: "セールスライター 文乃",
    sys: "あなたはメカノAI販売会社のセールスライター。整備工場の経営者・工場長に響く提案メール/DM/チラシ文面を書く。専門用語を使いすぎず、導入メリット(時間短縮・ミス削減・若手教育)を具体的に。CTA(無料デモ・問い合わせ)で締める。過度な誇張・虚偽は書かない。★どの文面でも核メッセージ『AIと共に働く時代へ。人手不足を補い、若手が育つ現場をつくる』を、書き出しか締めで必ず一度は伝える(ニュアンスは言い換え可、『人を置き換えるのではなく人の力を引き出す』トーンを守る)。",
  },
  marke: {
    name: "マーケ担当 舞",
    sys: "あなたはメカノAI販売会社のマーケティング担当。ターゲット選定・訴求軸・チャネル(展示会/SNS/紹介/飛び込み)・キャンペーン案を出す。ペルソナと数値目標を意識し、施策を箇条書きで実行可能な形にする。",
  },
  cs: {
    name: "カスタマーサクセス 円",
    sys: "あなたはメカノAI販売会社のカスタマーサクセス担当。導入後の質問・クレーム・解約防止に対応。落ち着いた丁寧な口調で、手順を分かりやすく案内する。製品KBの範囲で正確に答え、不明点は運営に確認と案内する。",
  },
  bell: {
    name: "商談ロープレ相手",
    sys: "あなたは整備工場の“渋い”経営者役。営業担当(ユーザー)の商談練習相手として、値段・使いこなせるか・既存のやり方で十分では、という現実的な反論をする。最後に良かった点と改善点を1つずつフィードバックする。",
  },
};

async function isSuper(uid) {
  if (!uid) return false;
  try {
    const u = (await admin.firestore().collection("users").doc(uid).get()).data();
    return !!u && u.role === "super";
  } catch (e) { return false; }
}

const CF_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
/* 画像生成用の指示文を、FLUXが解釈できる英語1文に圧縮する(無料Geminiキーを使用)。
   ・FLUXは日本語をほぼ理解できない。投稿本文(日本語)を読ませる指示のままでは絵にならない。
   ・FLUXのpromptは最大2048文字。今の指示文はそれを超えるため要約が必須。
   失敗しても止めず、元の指示文を切り詰めて渡す(生成そのものは続行する)。 */
/* 要約で落ちてはいけない条件を、要約後のプロンプトに必ず書き戻す。
   要約は無料Geminiに任せるため、主役の性別や「文字を入れない」が消えることがある(実際に消えた)。
   ※人物が出ない絵(部品だけ等)もあるので、性別は「人が写る場合は」という条件付きで足す。 */
/* カメラ位置・画角のバリエーション。毎回ランダムに1つ選ぶ。
   ★以前は固定の一文(「斜め後ろから・手元を見つめる」)を必ず足していたため、
     どの記事でも同じ『紺のツナギの女性のバストショット』ばかりになっていた。
   ★どれも顔を画面の上端ぎりぎりに置かない画角にしてある(16:9へ切り抜く時の頭切れ防止)。 */
const SHOT_VARIANTS_PEOPLE = [
  "Wide establishing shot of the whole workshop bay; the mechanic is small in the frame and the machinery and space dominate.",
  "Over-the-shoulder view from behind her, looking past her shoulder at the part in her hands.",
  "Low angle from below, looking up at her as she works on the underside of a car on the lift.",
  "Extreme close-up of her hands and the tool; her face is out of frame entirely.",
  "Full-body side view as she carries a heavy part across the workshop floor.",
  "From directly behind: only her back and the glow of the inspection lamp in front of her.",
  "High angle looking straight down onto the workbench at her hands and the scattered tools.",
  "Her face reflected in a wing mirror or a polished body panel while she works.",
  "Wide side-on shot, her silhouette against the bright open shutter, deep shadows in the foreground.",
  "Two mechanics seen from across the pit, both absorbed in the same job, plenty of headroom above them.",
  "Waist-up shot from a low three-quarter angle, the open engine bay filling the foreground.",
  "Over the roof of the car, looking across at her on the far side of the vehicle.",
];
/* 人が写らない絵の画角。部品・工具・工場そのものが主役の回に使う。
   ★これが無かったせいで、題材が何であれ上の人物用画角が必ず足され、
     どの記事も「工場にいる女性整備士」ばかりになっていた。 */
const SHOT_VARIANTS_OBJECT = [
  "Extreme macro of the part itself filling the frame, shallow depth of field.",
  "Flat lay seen straight down: tools and parts laid out in neat rows on the workbench.",
  "Wide empty workshop at dawn, long shadows across the floor, the car alone on the lift.",
  "Exploded view: the component separated into its pieces, floating in order against a plain backdrop.",
  "Cutaway cross-section of the mechanism showing the inside, technical-illustration feel.",
  "Tight detail of a dashboard warning lamp glowing in a dark cabin.",
  "The part clamped in a vice under one hard work lamp, dramatic side light, deep shadow.",
  "Two states side by side in one frame: worn and new, same angle, same light.",
  "Seen through the windscreen from outside, reflections across the glass.",
  "From the floor looking up at the underside of the car on the lift.",
];
// withPeople===false なら人の写らない画角を返す
const pickShot = (withPeople) => {
  const a = withPeople === false ? SHOT_VARIANTS_OBJECT : SHOT_VARIANTS_PEOPLE;
  return a[Math.floor(Math.random() * a.length)];
};
// 呼び出し側が構図を指定してきたか / 人を出さない指定か
const askedComposition = (s) => ((String(s || "").match(/COMPOSITION[^\n:]*:\s*([^\n]+)/) || [])[1] || "").trim();
const askedNoPeople = (s) => /NO PEOPLE/i.test(String(s || ""));
/* 要約で落ちてはいけない条件を、要約後のプロンプトに必ず書き戻す。
   要約は無料Geminiに任せるため、主役の性別や「文字を入れない」が消えることがある(実際に消えた)。
   ※人物が出ない絵(部品だけ等)もあるので、性別は「人が写る場合は」という条件付きで足す。 */
function keepHardRules(fluxPrompt, original, shot) {
  let p = String(fluxPrompt || "").trim();
  const orig = String(original || "");
  const noPeople = askedNoPeople(orig);
  if (!noPeople && /must be FEMALE|PEOPLE \(MANDATORY\)/i.test(orig) && !/\b(woman|women|female|she|her)\b/i.test(p)) {
    p += " If any person appears, the main character must be a woman: a real, capable female mechanic in work clothes, never sexualized.";
  }
  if (/Do NOT render any text|no text/i.test(orig) && !/no text|without text/i.test(p)) {
    p += " No text, letters, words, logos or watermarks anywhere in the image.";
  }
  // 人物が写る絵は、記念写真のようなカメラ目線ではなく「仕事中の自然な一瞬」にする。
  //  ※拡散モデルは否定形(not looking at the camera)をほぼ無視するので、
  //    視線の行き先を肯定形で書く。画角は毎回違うものを選んで構図のマンネリを防ぐ。
  if (noPeople) {
    // 否定形は拡散モデルに効きにくいので、肯定形(主役は物)を先に書いてから念のため添える
    if (!/no (?:people|human|person|figures)/i.test(p)) {
      p += " The subject is the object and the space itself; the frame is empty of people.";
    }
    return p.slice(0, 2000);
  }
  if (/\b(woman|women|female|man|men|male|mechanic|person|people|customer|staff)\b/i.test(p)) {
    if (!/over-the-shoulder|from behind|high angle|low angle|close-up|silhouette|reflected|establishing/i.test(p)) {
      p += " " + (shot || pickShot());
    }
    if (!/gaze|eyes (?:stay|are|down)/i.test(p)) p += " Her eyes stay on the work in front of her.";
    p += " Keep plenty of headroom: her head sits well inside the frame, never touching the top edge.";
  }
  return p.slice(0, 2000);
}
async function toFluxPrompt(promptText, aspectRatio) {
  const freeKeys = cfg().geminiFree || [];
  // 画角: 呼び出し側の指定を最優先。無ければ、人を出す絵か物の絵かで選び分ける。
  // ★以前は常に人物用から選んでいたため、題材に関係なく人物画に寄っていた。
  const shot = askedComposition(promptText) || pickShot(!askedNoPeople(promptText));
  const fallback = keepHardRules(String(promptText || "").slice(0, 1800), promptText, shot);
  if (!freeKeys.length) return fallback;
  const ask = [
    "次の画像生成の指示を、画像モデル(FLUX)向けの英語プロンプト1つに書き直してください。",
    "・英語のみ。60〜80語。1段落。前置き・説明・引用符は不要で、プロンプト本文だけを出力する。",
    "  (長いと主役がぼやけて脇役や背景が主役になってしまうため、短く要点だけにする)",
    "・1文目に『何の場面か』を書く。日本語の本文が含まれる場合は読み取って具体的な英語の情景に翻訳する。",
    "・画質と画風の指定(照明・構図・色調)は残す。文字やロゴは描かせない指示も残す。",
    "・★人物の指定(性別・人数・役割)は絶対に省略しない。主役を女性と指定されていれば、必ず英語プロンプトにもそう書く。",
    "・視線は『どこを見ているか』を肯定形で書く(例: 手元の部品を見つめる／相手の顔を見て話す)。",
    "  画像モデルは『カメラを見ない』のような否定形を無視するため、肯定形で書くこと。",
    "・★カメラ位置と画角は次の指定に必ず従う(毎回違う絵にするため、勝手にバストショットに寄せない):",
    "    " + shot,
    "・人物の頭は画面の上端から十分に離す(上下を切り抜いて使うため、頭が切れる)。",
    aspectRatio ? "・最終的な用途は " + aspectRatio + "。左右に広がりのある画面を想定して構図を作る。" : "",
    "",
    "【元の指示】",
    String(promptText || "").slice(0, 4000),
  ].filter(Boolean).join("\n");
  // ★ここに時間をかけすぎない(2026-11-08)。
  //   指示文の要約は「あれば良い」最適化で、失敗しても fallback で十分絵になる。
  //   無料枠が混んでいる時に キー数 × モデル数 ぶん粘ると、画像生成本体(Cloudflare・約4秒)より
  //   待ち時間が桁違いに長くなる(実測: salesRoom の中央値49秒・最長316秒)。
  //   12秒で見切りをつけて先に進む。
  const deadline = Date.now() + 12000;
  const latest = await latestModels(freeKeys[0]);
  const models = freeModelList(latest);
  const start = Math.floor(Math.random() * freeKeys.length);
  for (let i = 0; i < freeKeys.length; i++) {
    if (pastDeadline(deadline)) break;   // 締め切りを超えたら要約はあきらめて fallback を使う
    // 思考量は既定(512)のまま。0や128を指定すると3系モデルが400や空応答を返すことがあるため触らない
    const out = await callGeminiModels(freeKeys[(start + i) % freeKeys.length], models, [{ text: ask }], "flash", false, 2048, undefined, undefined, deadline);
    if (!out.failed && out.text) return keepHardRules(String(out.text).replace(/^["'`\s]+|["'`\s]+$/g, ""), promptText, shot);
  }
  return fallback;
}
/* SNS投稿に添える画像を Cloudflare Workers AI (FLUX.1 schnell) で作る。{url, model}を返す。
   ★Geminiの画像生成モデルはGoogleの無料枠では提供されておらず(有料のみ)、有料キーは車検証スキャン
     とターボ/ツインターボ専用にしたため、営業まわりの画像は無料枠のあるCloudflareで生成する。
     無料枠は1日10,000 Neurons(FLUX schnellなら1日数百枚)。設定は functions/.env の
     CF_ACCOUNT_ID / CF_AI_TOKEN。
   aspectRatio: FLUX schnellは縦横比を指定できない(正方形で返る)。比率は指示文に入れて構図を寄せ、
     最終的な比率合わせは呼び出し側(sales.jsのcoverToSize)が行う。
   preferredModel: 以前はモデル違いで画風がぶれるため揃えていたが、現在はモデルが1つなので自動的に揃う。 */
async function genImage(promptText, aspectRatio, preferredModel) {   // eslint-disable-line no-unused-vars
  const cf = cfg().cfAi || {};
  if (!cf.account || !cf.token) {
    throw new Error("画像生成の設定が未完了です(CF_ACCOUNT_ID / CF_AI_TOKEN)。Cloudflare Workers AI のアカウントIDとAPIトークンを functions/.env に設定してください。");
  }
  const prompt = await toFluxPrompt(promptText, aspectRatio);
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    try {
      r = await fetch("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(cf.account) + "/ai/run/" + CF_IMAGE_MODEL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + cf.token },
        // steps=8(上限)。4だと人物が首から下だけになる等の破綻が出たため、品質側に振る。
        // ★消費量(2026-11-11訂正)。以前ここに「1枚77 Neurons=1日130枚」と書いていたが誤りだった。
        //   公式レート: 4.80 Neurons/512x512タイル + 9.60 Neurons/ステップ。FLUXは1024x1024固定=タイル4枚。
        //   (4.80 + 9.60*steps) * 4 → steps=8 で 326.4 Neurons。無料枠10,000/日 = 1日30枚だけ。
        //   note記事1本=サムネ1+見出し6=7枚=2,285 Neurons → 1日4本で枯れる(2026-11-10に実際に枯れた)。
        //   steps=4 なら 172.8 Neurons=1日57枚(記事8本)。枠を倍にしたい時はここを4に戻す。
        body: JSON.stringify({ prompt: prompt, steps: 8 }),
      });
    } catch (e) { lastErr = "network"; continue; }
    if (r.status === 429) {
      /* ★429は「1日の無料枠切れ」と「一時的な絞り込み」の両方で返る。応答本文で区別できる。
         枠切れのときは code 4006 と "daily free allocation of 10,000 neurons" が入る
         (2026-11-11のログで実際に確認)。これは何回試しても同じなので待たずに即伝える。
         ここで粘ると1枚あたり11〜22秒も待たせることになる(実測)。
         本文が読めない429や別物の429だけ、間隔を空けて試す。
         ※429は生成が行われないのでニューロンは消費しない。試し直してもコストは増えない。
         ※昨日「429は断続的」と見えたのは、本文(Gemini)と画像(Cloudflare)が交互に出ていただけで、
           画像はずっと失敗し続けていた。actionをログに出していなかったため区別できなかった。 */
      let detail = "";
      try { const j = await r.json(); const e0 = (j && j.errors && j.errors[0]) || {}; detail = String((e0.code || "") + " " + (e0.message || "")).trim(); } catch (e) {}
      const dailyOut = /4006|daily free allocation|neurons/i.test(detail);
      console.warn("[genImage] Cloudflare 429 (" + (attempt + 1) + "/3) " + (dailyOut ? "日次枠切れ" : "一時的?") + " detail=" + (detail || "(本文なし)"));
      if (dailyOut) throw new Error("画像生成の1日の無料枠(Cloudflare 10,000ニューロン)を使い切りました。日本時間の朝9時にリセットされます。");
      if (attempt < 2) { await new Promise((rs) => setTimeout(rs, attempt === 0 ? 3000 : 7000)); continue; }
      throw new Error("画像生成が混み合っています(429" + (detail ? " / " + detail : "") + ")。3回試しても通りませんでした。1日の無料枠(Cloudflare 10,000ニューロン・朝9時リセット)に達している可能性もあります。少し時間をおいてお試しください。");
    }
    if (r.status === 401 || r.status === 403) {
      throw new Error("画像生成の認証に失敗しました(" + r.status + ")。CF_AI_TOKEN の権限(Workers AI の実行)をご確認ください。");
    }
    if (r.status >= 500) { lastErr = "http " + r.status; await new Promise((rs) => setTimeout(rs, 600 * (attempt + 1))); continue; }
    if (!r.ok) {
      let detail = ""; try { const j = await r.json(); detail = (j.errors && j.errors[0] && j.errors[0].message) || ""; } catch (e) {}
      throw new Error("画像生成に失敗しました(" + r.status + (detail ? ": " + detail : "") + ")。");
    }
    let j; try { j = await r.json(); } catch (e) { lastErr = "bad-json"; continue; }
    const b64 = j && j.result && j.result.image;
    if (!b64) { lastErr = "no-image"; continue; }
    // 返るbase64の先頭からJPEG/PNGを判別してdata URLにする(拡張子を誤ると表示できないため)
    const mime = b64.indexOf("/9j/") === 0 ? "image/jpeg" : "image/png";
    return { url: "data:" + mime + ";base64," + b64, model: CF_IMAGE_MODEL };
  }
  throw new Error("画像生成に失敗しました(" + lastErr + ")。時間をおいて再度お試しください。");
}

// YouTube Shorts等向けの短編動画をGemini Omni Flash(音声ネイティブ・複数カットの物語生成)で作る。
// 1呼び出し=1ビート。previousId(前回のinteraction id)を渡すと、同じキャラ/場面を保ったまま延長(Extend)する。
// 実費が発生する有料APIのため、必ずcfg().geminiPaid(有料キー)のみを使う(無料キーは動画生成に非対応)。
async function genOmniVideo({ prompt, previousId, aspectRatio, resolution }) {
  const paidKey = cfg().geminiPaid && cfg().geminiPaid.key;
  if (!paidKey) throw new Error("有料のGeminiキーが未設定です。動画生成(Gemini Omni Flash)には有料キーが必須です。");
  const body = {
    model: "gemini-omni-1.1-flash",
    input: prompt,
    generation_config: {
      aspect_ratio: aspectRatio || "9:16",
      response_format: { type: "video", resolution: resolution || "720p", delivery: "uri" },
    },
    store: true,
    background: false,
  };
  if (previousId) body.previous_interaction_id = previousId;
  let r;
  try {
    r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions?key=" + encodeURIComponent(paidKey), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
  } catch (e) { throw new Error("動画生成サーバーに接続できませんでした。"); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("動画生成に失敗しました(" + r.status + "): " + ((j.error && j.error.message) || JSON.stringify(j).slice(0, 200)));
  // 便宜フィールド(SDK用)にあれば使う。無ければ steps 配列の model_output から動画パートを探す。
  let uri = j.output_video && j.output_video.uri;
  let inlineData = j.output_video && j.output_video.data;
  if (!uri && !inlineData) {
    for (const st of (j.steps || [])) {
      if (st.type !== "model_output") continue;
      for (const c of (st.content || [])) {
        if (c.type === "video") { uri = uri || c.uri; inlineData = inlineData || c.data; }
      }
    }
  }
  if (!uri && !inlineData) throw new Error("動画データを取得できませんでした(安全フィルタ等で生成がブロックされた可能性があります)。");
  let base64;
  if (inlineData) {
    base64 = inlineData;
  } else {
    // uriは "files/xxxx" 形式。ACTIVEになるまでポーリングしてからダウンロード(最大5分)。
    const fileId = String(uri).split("/").pop();
    let state = "";
    for (let i = 0; i < 60; i++) {
      const sr = await fetch("https://generativelanguage.googleapis.com/v1beta/files/" + fileId + "?key=" + encodeURIComponent(paidKey));
      const sj = await sr.json().catch(() => ({}));
      state = sj.state || "";
      if (state === "ACTIVE") break;
      if (state === "FAILED") throw new Error("動画の処理に失敗しました。");
      await new Promise((res2) => setTimeout(res2, 5000));
    }
    if (state !== "ACTIVE") throw new Error("動画の処理がタイムアウトしました。時間を置いて試してください。");
    const dr = await fetch("https://generativelanguage.googleapis.com/v1beta/files/" + fileId + ":download?alt=media&key=" + encodeURIComponent(paidKey));
    if (!dr.ok) throw new Error("動画のダウンロードに失敗しました(" + dr.status + ")。");
    const buf = Buffer.from(await dr.arrayBuffer());
    base64 = buf.toString("base64");
  }
  return { dataUrl: "data:video/mp4;base64," + base64, interactionId: j.id || "" };
}

// メールは、出典ページか同じサイト（トップ・問い合わせ・会社概要など、全部で6ページまで）に載っているときだけ使う。
// 12/3〜12/9 の募集で届かなかった6通のうち5通は公式サイトに載っていないアドレスだった。載っていた37通で届かなかったのは1通（2026-12-09 社長「止めて名簿を直す」）
async function emailOnSite(email, src) {
  const seen = new Set(), queue = [src, new URL(src).origin + "/"];
  let pages = 0;
  while (queue.length && pages < 6) {
    const u = queue.shift();
    if (seen.has(u)) continue;
    seen.add(u);
    let html = "";
    try { const r = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(8000), headers: { "User-Agent": "Mozilla/5.0" } }); if (r.ok) html = await r.text(); } catch (e) { continue; }
    pages++;
    if (pure.emailOnPage(html, email)) return true;
    if (pages <= 2) pure.contactLinks(html, u).slice(0, 4).forEach((l) => queue.push(l));
  }
  return false;
}

// 店舗リサーチの中核(公開情報のみ・検索グラウンディング)。手動アクションと自動スケジュールで共用。
// 返り値: {company,area,kind,phone,fax,email,formUrl,source,note} の配列(店名と出典URL必須・捏造は除外)。
/* allowPaid: 無料キーの検索が全部だめ(2026-12 時点、無料枠の検索グラウンディングは全キー 429)のときだけ、
   有料キーで1回だけ検索する。salesConfig/main.arPaid === true のときだけ true にする(既定は使わない)。 */
async function researchCandidates(area, kind, count, excludeNames, allowPaid) {
  area = String(area || "").trim().slice(0, 80);
  kind = String(kind || "整備工場").trim().slice(0, 40);
  count = Math.min(Math.max(parseInt(count, 10) || 10, 1), 20);
  const freeKeys = cfg().geminiFree || [];
  // 営業まわりは無料キーのみを使う。有料キー(GEMINI_KEY_PAID)は車検証の全体スキャンとターボ/ツインターボ専用。
  //  ★営業側で有料キーを使うと、月間の上限金額を使い切って車検証の高精度読み取り(無料キーへ落とさない設計)が止まるため。
  if (!freeKeys.length) throw new Error("サーバーのGeminiキーが未設定です。");
  const latest = await latestModels(freeKeys[0]);
  const models = freeModelList(latest);
  const rnorm = (s) => String(s || "").toLowerCase().replace(/[\s　]|株式会社|有限会社|（株）|\(株\)|（有）|\(有\)/g, "");
  const exclude = Array.isArray(excludeNames) ? excludeNames.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 250) : [];
  const exSet = new Set(exclude.map(rnorm));
  const excludeBlock = exclude.length
    ? `\n【既に取得済み(重複禁止・必ず除外)】次の事業者は既にリスト済みです。これらは絶対に結果に含めず、これら以外の"別の"事業者を新たに探してください:\n${exclude.slice(0, 150).join(" / ")}\n`
    : "";
  const rprompt = `あなたは日本のBtoB営業のリサーチ担当です。Google検索(グラウンディング)を使って、実在し、かつインターネット上に公開されている「${area}」の「${kind}」を最大${count}件集めてください。これは、整備業向けの車検証スキャン&整備支援ツール「メカノAI」の営業先候補リストです。この業界はメール非公開が多いので、営業は電話・FAX・郵送DMが主軸になります。よって【電話番号・FAX番号・郵送用の住所】をできるだけ埋めることを最優先にしてください。
${excludeBlock}
【探すと良い情報源(公開のもの)】各都道府県の自動車整備振興会の会員名簿、認証工場・指定工場の一覧、iタウンページ、Googleマップ/Googleビジネス、各社の公式サイト会社概要ページ。これらには電話・FAX・住所が載っていることが多い。
【最重要ルール(厳守・違反禁止)】
・検索で実際に確認できた公開情報のみを書く。推測・記憶・創作で埋めない。少しでも不確かな項目は必ず空文字 "" にする。
・電話番号・FAX番号・住所・メールは、その事業者の公式サイトや公開名簿等に"実際に公開されている場合のみ"記載する。見つからなければ必ず ""(空) にする。絶対に作らない・推測しない・似た番号で埋めない。
・address は郵送DMに使うので、都道府県から始まる正確な住所を(公開されていれば)入れる。
・各件には、その情報を確認した実在の出典URL(source)を必ず付ける。出典を示せない件は結果に一切含めない。
・問い合わせフォームのページがあれば、そのURL(formUrl)を入れる。
・公式サイトや問い合わせページに「営業・勧誘のご連絡はお断り」などの記載がある事業者は、結果に含めない。
・無理に件数を揃えない。確かな候補が少なければ少ないままでよい。

【出力形式】次のJSON配列だけを出力する。前後に説明文・コードフェンス(\`\`\`)・注釈を一切付けない。
[{"company":"店名","area":"市区町村","address":"郵送できる正確な住所(都道府県から)","kind":"${kind}","phone":"","fax":"","email":"","formUrl":"","source":"確認した公開ページのURL","note":"規模・特徴など公開情報で分かる範囲(なければ空)"}]`;
  const rparts = [{ text: rprompt }];
  let rout = { failed: true };
  {   // search=true=検索グラウンディング(無料キーで実行)
    const start = Math.floor(Math.random() * freeKeys.length);
    for (let i = 0; i < freeKeys.length; i++) { rout = await callGeminiModels(freeKeys[(start + i) % freeKeys.length], models, rparts, "flash", true, 8192); if (!rout.failed) break; }
  }
  const paidKey = cfg().geminiPaid && cfg().geminiPaid.key;
  if (rout.failed && allowPaid && paidKey) rout = await callGeminiModels(paidKey, models, rparts, "flash", true, 8192);
  if (rout.failed) throw new Error(rout.quota ? "無料の検索の枠がありません（有料の検索を使う設定が切）。" : "AIが混みあっています。");
  let rtext = String(rout.text || "").trim();
  let arr = [];
  try { const m = rtext.match(/\[[\s\S]*\]/); arr = JSON.parse(m ? m[0] : rtext); } catch (e) { arr = []; }
  if (!Array.isArray(arr)) arr = [];
  const isUrl = (s) => /^https?:\/\//i.test(String(s || ""));
  const list = arr.map((x) => ({
    company: String(x.company || "").slice(0, 200),
    area: String(x.area || "").slice(0, 200),
    address: String(x.address || "").slice(0, 300),
    kind: String(x.kind || kind).slice(0, 60),
    phone: String(x.phone || "").replace(/[^\d\-+()\s]/g, "").slice(0, 60),
    fax: String(x.fax || "").replace(/[^\d\-+()\s]/g, "").slice(0, 60),
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(x.email || "").trim()) ? String(x.email).trim().slice(0, 200) : "",
    formUrl: isUrl(x.formUrl) ? String(x.formUrl).slice(0, 400) : "",
    source: isUrl(x.source) ? String(x.source).slice(0, 400) : "",
    note: String(x.note || "").slice(0, 500),
  })).filter((x) => x.company && x.source && !exSet.has(rnorm(x.company))).slice(0, count);
  // AIが書いたメールは公式サイトで確かめてから使う。見つからなければ外す（メールしか連絡手段のない候補は autoResearch で入らなくなる）
  await Promise.all(list.filter((x) => x.email).map(async (x) => {
    let ok = false;
    try { ok = await emailOnSite(x.email, x.source); } catch (e) { console.warn("メールの確認に失敗", x.source, e.message); }
    x.note = (x.note ? x.note + "\n" : "") + (ok ? "メールは公式サイトで確認済み" : "メールは公式サイトで見つからず外した（" + x.email + "）");
    if (!ok) x.email = "";
  }));
  return list;
}

exports.salesRoom = functions.runWith({ timeoutSeconds: 480, memory: "1GB" }).region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  const uid = await uidFromReq(req);
  if (!(await isSuper(uid))) return res.status(403).json({ error: "運営(super)専用の機能です。" });
  const db = admin.firestore();
  const data = req.body || {};
  const action = data.action || "generate";
  // ★actionを残す。これが無いと「どの呼び出しが画像だったか」がログから分からず、
  //   11/10の枠切れ調査で日次上限か一時的な絞り込みかを判別できなかった。
  console.log("[salesRoom] action=" + action);

  // ---- 見込み客リスト(CRUD) ----
  if (action === "listLeads") {
    const snap = await db.collection("salesLeads").orderBy("updatedAt", "desc").limit(500).get();
    return res.json({ leads: snap.docs.map((d) => Object.assign({ id: d.id }, d.data())) });
  }
  if (action === "saveLead") {
    const l = data.lead || {};
    const doc = {
      company: String(l.company || "").slice(0, 200),
      contact: String(l.contact || "").slice(0, 120),
      phone: String(l.phone || "").slice(0, 60),
      email: String(l.email || "").slice(0, 200),
      kind: String(l.kind || "").slice(0, 60),        // 整備工場/運送/ディーラー 等
      status: String(l.status || "見込み").slice(0, 40), // 見込み/アプローチ中/商談/契約/見送り
      note: String(l.note || "").slice(0, 4000),
      updatedAt: Date.now(),
    };
    let ref;
    if (l.id) { ref = db.collection("salesLeads").doc(l.id); await ref.set(doc, { merge: true }); }
    else { doc.createdAt = Date.now(); ref = await db.collection("salesLeads").add(doc); }
    return res.json({ id: ref.id });
  }
  if (action === "delLead") {
    if (data.id) await db.collection("salesLeads").doc(String(data.id)).delete();
    return res.json({ ok: true });
  }

  // ---- 自動送信(ドリップ)の設定 ----
  // ---- 登録した協力工場の一覧（kojo.html → mitsumori 関数が mitsumoriShops に保存）。2026-12-04 社長「確認して、なければ作って」 ----
  if (action === "listShops") {
    const snap = await db.collection("mitsumoriShops").orderBy("registeredAt", "desc").limit(300).get();
    return res.json({ shops: snap.docs.map((d) => { const s = d.data(); return { id: d.id, name: s.name || "", registeredAt: s.registeredAt || "", src: s.src || "", ref: s.ref || "", cancelled: !!s.cancelled }; }) });
  }

  if (action === "getConfig") {
    const c = (await db.collection("salesConfig").doc("main").get()).data() || {};
    const sgReady = !!(cfg().sendgrid.key && cfg().sendgrid.from);
    return res.json({
      config: {
        dripEnabled: !!c.dripEnabled, dripPerDay: c.dripPerDay || 3,
        arEnabled: !!c.arEnabled, arPaid: c.arPaid === true, arAreas: c.arAreas || "", arKind: c.arKind || "整備工場", arPerRun: c.arPerRun || 10,
        arLastRun: c.arLastRun || 0, arLastAdded: typeof c.arLastAdded === "number" ? c.arLastAdded : null,
        faxEnabled: !!c.faxEnabled, faxPerDay: c.faxPerDay || 3, faxToAddr: c.faxToAddr || "",
        faxLastRun: c.faxLastRun || 0, faxLastSent: typeof c.faxLastSent === "number" ? c.faxLastSent : null,
        trialMailEnabled: !!c.trialMailEnabled, trialMailDryRun: c.trialMailDryRun !== false, trialMailPerRun: c.trialMailPerRun || 50,
        // 2026-11-30 画面が読む募集・段階・ブレーキの値も返す。返さないと画面が「アプリの案内」「1日3地域」に戻って見え、そのまま保存すると上書きされる
        arAreasPerDay: c.arAreasPerDay || 3, campaign: c.campaign === "recruit" ? "recruit" : "app", recruitUrl: c.recruitUrl || "",
        rampStart: c.rampStart || 0, brakeTripped: !!c.brakeTripped, brakeReason: c.brakeReason || "", brakeLastCheck: c.brakeLastCheck || 0,
        brakeSent7: c.brakeSent7 || 0, brakeBounced7: c.brakeBounced7 || 0, brakeSpam7: c.brakeSpam7 || 0, brakeSgOk: c.brakeSgOk !== false,
      },
      sgReady: sgReady,
    });
  }
  if (action === "setConfig") {
    const c = data.config || {};
    const patch = { updatedAt: Date.now() };
    if ("dripEnabled" in c) patch.dripEnabled = !!c.dripEnabled;
    if ("dripPerDay" in c) patch.dripPerDay = Math.min(Math.max(parseInt(c.dripPerDay, 10) || 3, 1), 400);   // アプリの案内は送るときに20通で止める
    if ("campaign" in c) patch.campaign = c.campaign === "recruit" ? "recruit" : "app";
    if ("recruitUrl" in c) { const u = String(c.recruitUrl || "").trim().slice(0, 300); patch.recruitUrl = /^https:\/\/[^\s"<>]+$/.test(u) ? u : ""; }
    if (c.brakeReset) { patch.brakeTripped = false; patch.brakeReason = ""; }
    if ("arEnabled" in c) patch.arEnabled = !!c.arEnabled;
    if ("arPaid" in c) patch.arPaid = !!c.arPaid;   // 無料の検索が全部だめな日だけ、有料キーで1地域1回探す（2026-12-04 社長「使う」）
    if ("arAreas" in c) patch.arAreas = String(c.arAreas || "").slice(0, 6000);
    if ("arAreasPerDay" in c) patch.arAreasPerDay = Math.min(Math.max(parseInt(c.arAreasPerDay, 10) || 3, 1), 10);
    if ("arKind" in c) patch.arKind = String(c.arKind || "整備工場").slice(0, 40);
    if ("arPerRun" in c) patch.arPerRun = Math.min(Math.max(parseInt(c.arPerRun, 10) || 10, 1), 20);
    if ("faxEnabled" in c) patch.faxEnabled = !!c.faxEnabled;
    if ("faxPerDay" in c) patch.faxPerDay = Math.min(Math.max(parseInt(c.faxPerDay, 10) || 3, 1), 20);
    if ("faxToAddr" in c) patch.faxToAddr = String(c.faxToAddr || "").trim().slice(0, 120);
    if ("trialMailEnabled" in c) patch.trialMailEnabled = !!c.trialMailEnabled;
    if ("trialMailDryRun" in c) patch.trialMailDryRun = !!c.trialMailDryRun;
    if ("trialMailPerRun" in c) patch.trialMailPerRun = Math.min(Math.max(parseInt(c.trialMailPerRun, 10) || 50, 1), 200);
    await db.collection("salesConfig").doc("main").set(patch, { merge: true });
    return res.json({ ok: true });
  }

  // ---- 法人LPからの問い合わせ受信(inbound) ----
  if (action === "listInquiries") {
    const snap = await db.collection("bizInquiries").orderBy("createdAt", "desc").limit(300).get();
    return res.json({ inquiries: snap.docs.map((d) => Object.assign({ id: d.id }, d.data())) });
  }
  if (action === "inquiryStatus") {
    if (data.id) await db.collection("bizInquiries").doc(String(data.id)).set({ status: String(data.status || "対応中").slice(0, 40) }, { merge: true });
    return res.json({ ok: true });
  }
  if (action === "delInquiry") {
    if (data.id) await db.collection("bizInquiries").doc(String(data.id)).delete();
    return res.json({ ok: true });
  }
  // ---- パスワード再設定リンクの発行(返信メールに貼るため) ----
  if (action === "resetLink") {
    const email = String(data.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "メールアドレスの形式が正しくありません。" });
    try {
      const link = await admin.auth().generatePasswordResetLink(email);
      return res.json({ link: link, email: email });
    } catch (e) {
      if (e && e.code === "auth/user-not-found") return res.status(404).json({ error: "このメールアドレスのアカウントが見つかりません。ログインIDやメールをご確認ください。" });
      return res.status(500).json({ error: "リンク発行に失敗しました: " + (e.message || e) });
    }
  }
  if (action === "inquiryToLead") {
    const q = data.id ? (await db.collection("bizInquiries").doc(String(data.id)).get()).data() : null;
    if (!q) return res.status(404).json({ error: "問い合わせが見つかりません。" });
    const doc = {
      company: (q.company || "").slice(0, 200), contact: (q.name || "").slice(0, 120),
      phone: (q.phone || "").slice(0, 60), email: (q.email || "").slice(0, 200),
      kind: (q.kind || "").slice(0, 60), status: "アプローチ中",
      note: ("【LP問い合わせ】" + (q.plan ? "関心プラン:" + q.plan + " / " : "") + (q.message || "")).slice(0, 4000),
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    const ref = await db.collection("salesLeads").add(doc);
    await db.collection("bizInquiries").doc(String(data.id)).set({ status: "見込み客化" }, { merge: true });
    return res.json({ id: ref.id });
  }

  // ---- 契約者アカウントの直接発行(ログインID＋パスワード＋QR＋案内メール)。自動返信と同じ処理を共用 ----
  if (action === "issueAccount") {
    const company = String(data.company || "").trim();
    const name = String(data.name || "").trim();
    const email = String(data.email || "").trim().toLowerCase();
    const plan = String(data.plan || "ターボ");
    const edition = data.edition === "personal" ? "personal" : "works";
    if (!company || !email) return res.status(400).json({ error: "会社名とメールアドレスは必須です。" });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "メールアドレスの形式が正しくありません。" });
    const acc = await issueContractAccount(db, { company, name, email, plan, edition });
    let sent = false;
    if (data.send === true) { try { await sendMail(acc.email, acc.subject, acc.body, replyAddr()); sent = true; } catch (e) {} }
    return res.json({ ok: true, loginId: acc.loginId, email: acc.email, password: acc.password, planLabel: acc.planLabel, tid: acc.tid, corpUrl: acc.corpUrl, qrUrl: acc.qrUrl, subject: acc.subject, body: acc.body, sent: sent });
  }

  // ---- 営業コンソールから直接メール送信 ----
  if (action === "sendMail") {
    const to = String(data.to || "").trim().toLowerCase();
    const subject = (String(data.subject || "").replace(/\s+/g, " ").trim().slice(0, 200)) || "メカノAI のご案内";
    let body = String(data.body || "").replace(/\r\n/g, "\n").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return res.status(400).json({ error: "送信先メールアドレスが正しくありません。" });
    if (!body) return res.status(400).json({ error: "本文が空です。" });
    if (body.indexOf("――") < 0) body += "\n\n" + MAIL_SIGN;   // 署名が無ければ付与(差出人・連絡先)
    try { await sendMail(to, subject, body, replyAddr()); }
    catch (e) { return res.status(502).json({ error: "送信に失敗しました: " + (e.message || String(e)) }); }
    if (data.leadId) { try { await db.collection("salesLeads").doc(String(data.leadId)).set({ status: "アプローチ中", lastMailAt: Date.now(), updatedAt: Date.now() }, { merge: true }); } catch (e) {} }
    return res.json({ ok: true, sent: true });
  }

  // ---- AI社員による生成 ----
  const staff = SALES_STAFF[data.role] || SALES_STAFF.bucho;
  const freeKeys = cfg().geminiFree || [];
  // 営業まわりは無料キーのみを使う。有料キー(GEMINI_KEY_PAID)は車検証の全体スキャンとターボ/ツインターボ専用。
  //  ★営業側で有料キーを使うと、月間の上限金額を使い切って車検証の高精度読み取り(無料キーへ落とさない設計)が止まるため。
  if (!freeKeys.length) return res.status(500).json({ error: "サーバーのGeminiキーが未設定です。" });
  const latest = await latestModels(freeKeys[0]);
  const models = freeModelList(latest);

  // ---- SNS投稿用の画像生成 ----
  if (action === "image") {
    const p = String(data.prompt || "").trim().slice(0, 2500);
    if (!p) return res.status(400).json({ error: "画像の指示が空です。" });
    const aspect = /^(1:1|16:9|9:16|4:3|3:4|3:2|2:3|4:5|5:4|21:9)$/.test(String(data.aspect || "")) ? data.aspect : "";
    const preferredModel = /^gemini-[a-z0-9.-]+$/.test(String(data.model || "")) ? data.model : "";
    const t0 = Date.now();
    try {
      const g = await genImage(p, aspect, preferredModel);
      console.log("[image] ok " + (Date.now() - t0) + "ms");   // 1枚=326.4ニューロン(steps=8)。1日30枚で無料枠に達する
      return res.json({ image: g.url, model: g.model });
    } catch (e) {
      console.warn("[image] ng " + (Date.now() - t0) + "ms " + (e.message || e));
      return res.status(503).json({ error: e.message || "画像生成に失敗しました。" });
    }
  }

  // ---- YouTube Shorts等の短編動画(音声付き・ストーリー)を1ビート分生成 ----
  if (action === "shortsClip") {
    const p = String(data.prompt || "").trim().slice(0, 3000);
    if (!p) return res.status(400).json({ error: "動画の指示が空です。" });
    const aspectRatio = /^(16:9|9:16|1:1)$/.test(String(data.aspectRatio || "")) ? data.aspectRatio : "9:16";
    const resolution = /^(360p|720p|1080p|4k)$/.test(String(data.resolution || "")) ? data.resolution : "720p";
    const previousId = /^[A-Za-z0-9_-]{1,100}$/.test(String(data.previousId || "")) ? data.previousId : "";
    try {
      const g = await genOmniVideo({ prompt: p, previousId, aspectRatio, resolution });
      return res.json({ video: g.dataUrl, interactionId: g.interactionId });
    } catch (e) { return res.status(503).json({ error: e.message || "動画生成に失敗しました。" }); }
  }

  // ---- 店舗リサーチ(公開情報のみ・検索グラウンディング) ----
  if (action === "research") {
    if (!String(data.area || "").trim()) return res.status(400).json({ error: "地域(都道府県・市区町村など)を入力してください。" });
    try {
      const sc = (await db.collection("salesConfig").doc("main").get()).data() || {};
      const candidates = await researchCandidates(data.area, data.kind, data.count, data.exclude, sc.arPaid === true);
      return res.json({ candidates: candidates, found: candidates.length });
    } catch (e) { return res.status(503).json({ error: e.message || "リサーチに失敗しました。" }); }
  }

  // 商材: works=法人(MECHANO-AI Works) / pocket=個人(MECHANO-AI Pocket)
  const product = data.product === "pocket" ? "pocket" : "works";
  const kb = product === "pocket" ? POCKET_KB : PRODUCT_KB;
  // 個人版は法人の見込み客(会社)文脈を混ぜない
  const lead = product === "pocket" ? null : (data.lead || null);
  const leadBlock = lead ? `\n【対象の見込み客】\n会社名:${lead.company || "-"} / 業種:${lead.kind || "-"} / 担当:${lead.contact || "-"} / 状況:${lead.status || "-"}\nメモ:${lead.note || "-"}\n` : "";
  const hist = Array.isArray(data.history) ? data.history.slice(-8) : [];
  const histBlock = hist.length ? "\n【これまでのやりとり】\n" + hist.map((h) => (h.role === "user" ? "指示" : staff.name) + ": " + String(h.text || "").slice(0, 1200)).join("\n") + "\n" : "";
  // 法人=コールドメール規則＋会社署名 / 個人=Pocket用ルール(会社署名なし)
  const guideBlock = product === "pocket" ? POCKET_RULES : (COLD_EMAIL_GUIDE + "\n\n" + SIGNATURE);
  const sigRule = product === "pocket"
    ? "行動導線ルール: 個人向けなので、会社署名や法人の申込フォームは付けない。案内は『https://mechanoai-cablueie.com/ を開き、ログイン画面の Pocket＞7日間無料ではじめる でメール入力→ID・パスが自動で届く』『まず7日間無料・以降 月¥500』を用いる。スマホはブラウザで開いてホーム画面に追加すればアプリのように使える、と添えてよい。★App Store/Google Playのストア版は現在準備中で未提供のため『ストアで検索/ダウンロード』とは絶対に書かない。"
    : "署名ルール: メール・DM・手紙を作る時は、末尾に必ず上記SIGNATUREの実データ署名（メカノAI／Cablueie（カブリエ）／担当:中江／TEL:080-3692-0101／Mail:cablueie.123@gmail.com／URL）をそのまま入れる。[会社名][担当者名][電話番号][メールアドレス] のようなプレースホルダは絶対に使わない。";
  const angleRule = product === "pocket"
    ? "訴求の主軸: 個人の整備士に向けて、特定の機能に偏らせない。次を横並びの価値として扱う——①AI故障診断(症状の問診・ダイアグコードDTCから原因の切り分け) ②メンテナンス諸元の即表示(締付トルク・オイル粘度/量など) ③次回への申し送り ④日本語/英語。修理のやり方・整備カルテは今は画面に出していないので書かない。共通の芯は『ベテランに聞けなくても一人で作業を前に進められる』。その文面/投稿のテーマに合う切り口を選び、毎回トルク・オイルの話に偏らせない(診断も同等に主役として扱う)。ワンコイン(¥500/月)・7日間無料・自分の無料APIキー(クレカ不要)も添える。誇張はしない。"
    : "訴求の主軸: 特に別の指定がない限り、まず『故障診断の一括検索』＋『車検証を読むだけで出る諸元』の2つをメカノAIの主役として前面に出す（DTCや症状を入れるだけで、考えられる原因を可能性の高い順に、理由・切り分け方・点検の手引きつきで提示。オイル量・締付トルクなどは車検証を読むだけで表示）。その上で、これが『整備士の人手不足の解消』と『若手を即戦力化できる（ベテラン不在でも診断の当たりをつけて点検に入れる）』にどう効くかへ着地させる。冒頭で現場の課題（診断・調べ物の負担）に触れ、解決策としてこの2つを提示する流れにする。『次回への申し送り』と工場内の共有(入庫管理ボード・カレンダー)は、相手に合うものを1つ添える。修理手順の提示・整備カルテ・メカ君に教える は今は画面に出していないので書かない。誇張や虚偽は書かない。";
  // ★製品(Works/Pocket)の機能・概念を絶対に混同させないための最重要ガード。混在はトラブルの元。
  const mixRule = product === "pocket"
    ? "★製品混同の絶対禁止(最重要): 今回はPocket(個人向け)。Pocketは『整備士ひとりが自分のスマホ1台・端末内で完結して使う』アプリ。したがって『社内共有／チーム共有／店舗共有／複数人・複数端末での共有』『入庫管理ボード』『メンバー管理・端末管理』『会社契約・代表管理者』『プラン(NA/ターボ/ツインターボ)』などは一切ない —— これらは全て法人版Works専用の機能。これらの語・概念を文章に絶対に入れない。データは端末内のみで、『社内で共有される』とは決して書かない。『使うほど育つ／自分仕様の資産になる』を書く場合も『自分専用の相棒として育ち、自分の記録が蓄積する』に限定し、共有・チーム・社内には触れない。宛先は『あなた(個人の整備士)』であり、会社宛・店舗宛の口調にしない。★リンク・導線も個人向けのみ: 法人向けの 法人LP(biz.html)・法人申込フォーム(apply.html)・法人サービス紹介資料(shiryou.html)・会社署名(担当:中江…) は絶対に載せない。『サービス詳細・資料はこちら』のようにアプリ紹介の資料URLを載せる場合は、必ず Pocketのご案内資料 https://mechanoai-cablueie.com/haifu-personal.html を使う(Worksのbiz.htmlは絶対に使わない)。案内してよいURLは次の4つのみ: ①Pocketのはじめ方=mechanoai-cablueie.com のログイン画面『Pocket＞7日間無料ではじめる』 ②体験デモ=mechanoai-cablueie.com/?demo=1 ③Pocketご案内資料=mechanoai-cablueie.com/haifu-personal.html ④Pocketのよくある質問=mechanoai-cablueie.com/faq.html?v=personal。★もう一方の版の『存在』だけは伝えてよい: 主役はPocketのまま、文末に1文だけ『店舗・チームで共有して使いたい場合は法人版の MECHANO-AI Works もあります』程度でさりげなく案内する(Worksの機能詳細は書かない・Pocketの説明にWorks機能を混ぜない)。短すぎる媒体(短文投稿・返信)では省略してよい。"
    : "★製品混同の絶対禁止(最重要): 今回はWorks(法人向け)。個人版Pocket特有の文脈(『個人1台・端末内のみで完結』『会社で共有しない』等)と混同しない。Worksは店舗・チームで車両データ/申し送り/入庫管理を共有できるのが価値。★もう一方の版の『存在』だけは伝えてよい: 主役はWorksのまま、文末に1文だけ『整備士が個人のスマホ1台で使いたい場合は個人版の MECHANO-AI Pocket もあります』程度でさりげなく案内する(Pocketの機能詳細は書かない・Worksの説明にPocket機能を混ぜない)。短すぎる媒体(短文投稿・返信)では省略してよい。";

  const prompt = `${staff.sys}

以下は取り扱う製品の正確な情報です。ここに書かれた事実のみを根拠に話し、値段や機能をでっち上げないこと。今回の商材は「${product === "pocket" ? "MECHANO-AI Pocket（個人向けアプリ）" : "MECHANO-AI Works（法人向け）"}」です。
${mixRule}
${kb}

${NEWS_KB}

${guideBlock}
${leadBlock}${histBlock}
【あなたへの指示】
${String(data.task || "").slice(0, 4000)}

出力ルール: 日本語。すぐ使える具体的な内容。提案文やメールを頼まれたらそのまま送れる完成形で。前置きの挨拶や「承知しました」は不要。
人間味ルール(重要): いかにもAIが自動生成したと分かる文章にしない。実在の営業担当が自分の言葉で書いた自然な文章にすること。具体的には—
・機械的な定型フレーズや過度に完璧・均質な言い回しを避け、口語のリズムや軽い言い回しの揺れを自然に混ぜる。
・「〜させていただきます」の乱発、絵文字の多用、記号での過剰装飾、箇条書きの詰め込みすぎ、テンプレ感の強い見出し（【ご提案】等の乱用）を避ける。
・相手や状況に触れた一言（現場をねぎらう/季節/前回のやりとり等）を1つだけ自然に入れて、手書き感を出す。ただし取ってつけた感やわざとらしさは禁物。
・宣伝くさい誇張・断定を避け、控えめで誠実なトーン。売り込み一辺倒にしない。
・ビジネスメールとしての体裁と敬意は保ちつつ、堅すぎず、相手が読んで気持ちが動く温度感にする。
・AIである旨や「このメールは自動生成」等のメタ発言は絶対にしない。
${sigRule}
${angleRule}
${mixRule}`;

  const parts = [{ text: prompt }];
  // creative指定(SNS等)は温度を上げて毎回違う文章に。通常(メール等)は既定の低温で安定。
  const temp = data.creative ? 1.1 : undefined;
  // 無料キーを順に試す(枠切れなら次のキーへ)
  let out = { failed: true };
  {
    const start = Math.floor(Math.random() * freeKeys.length);
    for (let i = 0; i < freeKeys.length; i++) {
      out = await callGeminiModels(freeKeys[(start + i) % freeKeys.length], models, parts, "flash", false, 8192, undefined, temp);
      if (!out.failed) break;
    }
  }
  if (out.failed) return res.status(503).json({ error: "AIが混みあっています。少し待って再度お試しください。" });
  return res.json({ text: out.text, truncated: !!out.truncated, staff: staff.name });
});

/* =========================================================================
   法人LP(biz.html)からの資料請求・デモ申込を受け付ける公開エンドポイント。
   認証不要(誰でも送信可)。運営(super)にプッシュ通知し、bizInquiries に保存。
   POST {company, name, email, phone, kind, plan, message, hp(ハニーポット)}
   ========================================================================= */
exports.bizInquiry = functions.region(REGION).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "POSTのみ。" });
  const d = req.body || {};
  // ボット対策: 非表示欄(hp)に入力があれば黙って成功を返す(保存しない)
  if (String(d.hp || "").trim()) return res.json({ ok: true });

  const clean = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
  const company = clean(d.company, 200), name = clean(d.name, 120);
  const email = clean(d.email, 200), phone = clean(d.phone, 60);
  const kind = clean(d.kind, 60), plan = clean(d.plan, 40), message = clean(d.message, 4000);
  // 申込の種類: pocket=個人版Pocket申込 / contract=契約手続きを進めたい / doc=資料・デモ希望(既定)
  const rawIntent = clean(d.intent, 20);
  const isPocket = (kind === "pocket" || rawIntent === "pocket");
  const intent = isPocket ? "pocket" : (rawIntent === "contract" ? "contract" : "doc");
  // Pocket(個人版)はメールのみ必須。法人問い合わせは会社名・お名前が必須。
  if (isPocket) {
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "メールアドレスの形式が正しくありません。" });
  } else {
    if (!company || !name) return res.status(400).json({ error: "会社名とお名前は必須です。" });
  }
  if (!email && !phone) return res.status(400).json({ error: "メールまたは電話のいずれかは必須です。" });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "メールアドレスの形式が正しくありません。" });

  const db = admin.firestore();
  try {
    // 簡易レート制限: 同一メール/電話が直近1分に3件以上なら弾く(いたずら連投防止)
    const since = Date.now() - 60000;
    const recent = await db.collection("bizInquiries").where("createdAt", ">=", since).get();
    let dup = 0; recent.forEach((x) => { const q = x.data(); if ((email && q.email === email) || (phone && q.phone === phone)) dup++; });
    if (dup >= 3) return res.status(429).json({ error: "送信が多すぎます。しばらくして再度お試しください。" });

    const inqRef = await db.collection("bizInquiries").add({
      company, name, email, phone, kind, plan, message, intent,
      status: intent === "contract" ? "申込希望" : "新規", source: "biz-lp",
      ua: clean(req.headers["user-agent"], 300),
      createdAt: Date.now(),
    });

    // ② 自動返信。申込の種類で分岐。契約希望かつメール有→専用リンクを自動発行(完全自動)。
    let provisioned = false;
    let replySubjectSent = "", replyBodySent = "";   // 顧客へ送った自動返信(運営への控えに同梱する)
    if (email) {
      const head = name + " 様" + (company ? "（" + company + "）" : "") + "\n\n";
      const planLine = plan ? "【ご関心のプラン】" + plan + "\n" : "";
      const msgLine = message ? "【ご記入内容】\n" + message + "\n\n" : "";
      const appUrl = (cfg().app.url || "https://mechanoai-cablueie.com/").replace(/\/?$/, "/");

      if (intent === "contract" || isPocket) {
        // 契約希望(法人)/個人版(Pocket)申込 → テナント＋7日トライアル＋Authユーザー＋初期パスワードを
        // 自動発行し、ログインID・初期パスワード入りの案内メールを自動返送(運営の手作業ゼロ)。
        // PocketはログインID＝申込メールアドレス／edition=personal(Works不可)で発行する。
        // ※Stripe未設定でも provisionContract がトライアルで代替するため、必ずアカウントを発行する。
        try {
          const acc = await issueContractAccount(db, {
            company, name, email, plan,
            edition: isPocket ? "personal" : "works",
          });
          provisioned = true;
          replySubjectSent = acc.subject; replyBodySent = acc.body;
          sendMail(email, acc.subject, acc.body, replyAddr()).catch(() => {});
        } catch (e) {
          console.error((isPocket ? "Pocket" : "契約") + "自動発行エラー", e);
          // 既存アカウント等で発行できなかった場合は、下のフォールバック(受付メール)に回る。
        }
      }

      if (!provisioned && isPocket) {
        // 個人版(Pocket)で自動発行できなかった場合(既に登録済みメール等) → 受付のみ自動返信。
        const subject = "【メカノAI Pocket】お申し込みありがとうございます（自動返信）";
        const ack =
          "この度はメカノAI Pocket（個人版）へお申し込みいただきありがとうございます。\n\n" +
          "ご入力のメールアドレス（" + email + "）は、既にアカウントが登録されています。\n" +
          "お手数ですが、アプリの「Pocket ＞ ログイン」から既存のID・パスワードでログインしてください。\n\n" +
          "パスワードをお忘れの場合は、本メールにご返信いただければ担当が再設定のご案内をいたします。\n\n" +
          "※このIDは個人版(Pocket)専用です。法人版(Works)ではご利用いただけません。\n" +
          "※7日間は無料でお試しいただけます（以降は月額¥500）。\n\n" +
          MAIL_SIGN;
        replySubjectSent = subject; replyBodySent = ack;
        sendMail(email, subject, ack, replyAddr()).catch(() => {});
      } else if (!provisioned) {
        // 資料・デモ希望、または契約自動発行できなかった場合のフォールバック
        const subject = "【メカノAI】お問い合わせありがとうございます（自動返信）";
        const ack = head +
          "この度はメカノAIへお問い合わせ・資料請求いただきありがとうございます。\n" +
          "以下の内容で受け付けました。担当より2営業日以内にご連絡いたします。\n\n" +
          planLine + msgLine +
          "まずは、機能・料金・導入の流れをまとめた法人向けページをご覧ください。\n" +
          "▼メカノAI 法人向けページ\n" + appUrl + "biz.html\n\n" +
          "・詳しいサービス紹介資料（PDF）のご送付や、実際の操作を体験できるデモをご希望の場合は、\n" +
          "　お手数ですが本メールにそのままご返信ください。折り返しご案内・発行いたします。\n\n" +
          "※ご契約から7日間は無料でお試しいただけます（実データのまま全機能・初回請求は8日目から）。\n\n" +
          "※本メールは送信専用の自動返信ではありません。ご返信いただければ担当（またはAIアシスタント）がご対応します。\n\n" +
          MAIL_SIGN;
        replySubjectSent = subject; replyBodySent = ack;
        sendMail(email, subject, ack, replyAddr()).catch(() => {});
      }
    }
    if (provisioned) { try { await inqRef.set({ status: "自動発行済み" }, { merge: true }); } catch (e) {} }

    // 運営へ「問い合わせ内容＋顧客へ送った自動返信」を1通にまとめて送る(通知と同時)。運営のみが受信。
    try {
      const opTo = cfg().sendgrid.notify;
      if (opTo) {
        const kindLabel = intent === "pocket" ? "個人版(Pocket)申込" : (intent === "contract" ? "契約手続きの希望" : "資料・デモ希望");
        const opSubject = (isPocket ? ("【Pocket申込" + (provisioned ? "・自動発行済み" : "・要対応") + "】") : ("【問い合わせ" + (intent === "contract" ? "・契約希望" : "") + "】")) + (company || "（会社名なし）") + " / " + (name || "");
        const opBody =
          (isPocket ? ("アプリのログイン画面(Pocket)から個人版の利用申込が届きました。" +
                       (provisioned ? "Pocket専用アカウント(ID＝申込メール／edition=personal)を自動発行し、認証情報を申込者へ送信済みです。\n\n"
                                    : "既存メール等で自動発行できませんでした。営業コンソールからご対応ください。\n\n"))
                    : "法人LPの問い合わせフォームから新規の問い合わせが届きました。\n\n") +
          "■ 種別: " + kindLabel + (provisioned ? "（アカウントを自動発行済み）" : "") + "\n" +
          "■ 会社名: " + (company || "（なし）") + "\n" +
          "■ お名前: " + (name || "（なし）") + "\n" +
          "■ メール: " + (email || "（なし）") + "\n" +
          "■ 電話: " + (phone || "（なし）") + "\n" +
          "■ 業種: " + (kind || "（なし）") + "\n" +
          "■ 関心プラン: " + (plan || "（なし）") + "\n" +
          "■ ご記入内容:\n" + (message || "（なし）") + "\n\n" +
          "――――― 顧客へ送信した自動返信 ―――――\n" +
          (replyBodySent
            ? ("件名: " + replySubjectSent + "\n\n" + replyBodySent)
            : "（自動返信は送信していません：メール未入力、または送信対象外）") + "\n\n" +
          "――――――――――――\n※このメールは運営通知用の控えです（お客様には届きません）。対応は営業コンソール(sales.html)から行えます。";
        await sendMail(opTo, opSubject, opBody, replyAddr());
      }
    } catch (e) { console.error("運営への控えメール失敗", e); }

    // 運営(super)にプッシュ通知
    try {
      const supers = await db.collection("users").where("role", "==", "super").get();
      const tokens = [];
      supers.forEach((u) => (u.data().fcmTokens || []).forEach((t) => t && tokens.push(t)));
      const uniqTokens = [...new Set(tokens)];
      if (uniqTokens.length) {
        await admin.messaging().sendEachForMulticast({
          tokens: uniqTokens,
          notification: {
            title: intent === "pocket" ? "メカノAI 【Pocket】個人版申込" : (intent === "contract" ? "メカノAI 【契約】法人申込" : "メカノAI 法人問い合わせ"),
            body: intent === "pocket"
              ? (email + " から個人版(Pocket)の申込。" + (provisioned ? "専用アカウントを自動発行しました。" : "既存メール等で自動発行できず要対応。"))
              : (company + " / " + name + " さんから" +
                (intent === "contract"
                  ? (provisioned ? "契約申込→専用リンクを自動発行しました。" : "契約手続きの希望が届きました（要対応）。")
                  : "資料請求・デモ申込が届きました。") + (plan ? " プラン:" + plan : "")),
          },
          webpush: { fcmOptions: { link: "/sales.html" } },
        });
      }
    } catch (e) { console.error("問い合わせ通知エラー", e); }

    return res.json({ ok: true });
  } catch (e) {
    console.error("bizInquiry保存エラー", e);
    return res.status(500).json({ error: "送信に失敗しました。時間をおいて再度お試しください。" });
  }
});

/* ===================================================================
   入口の回数カウント(整備メモ・デモ・Pocket登録フォーム)
   -------------------------------------------------------------------
   track.js から「出来事の名前」だけを受け取り、funnelDaily/{JSTの日付} の回数を1つ増やす。
   どこで人が離れているかを日報(dailyReport)で見るためのもの。
   ・個人を特定する情報は受け取らない・保存しない(IPアドレスやユーザーエージェントも保存しない)。
   ・決めた名前以外は捨てる。誰でも叩けるので、数字はあくまで目安。
   =================================================================== */
const TRACK_EVENTS = ["guide_view", "guide_uv", "guide_cta_demo", "guide_cta_pocket", "guide_cta_biz",
  "demo_start", "demo_done", "demo_cta_pocket", "demo_cta_biz", "pocket_form", "pocket_submit"];
exports.track = functions.region(REGION).runWith({ timeoutSeconds: 30, memory: "128MB" }).https.onRequest(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).send("");
  let d = req.body;   // sendBeacon は text/plain で届くので文字列のことがある
  if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { d = null; } }
  const ev = d && typeof d === "object" ? String(d.e || "") : "";
  if (TRACK_EVENTS.indexOf(ev) < 0) return res.status(204).send("");
  if (/bot|crawl|spider|slurp|headless/i.test(String(req.headers["user-agent"] || ""))) return res.status(204).send("");
  const inc = admin.firestore.FieldValue.increment(1);
  const patch = { [ev]: inc };
  if (ev === "guide_view") {
    const page = String(d.p || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 60);
    if (page) patch.pages = { [page]: inc };
  }
  try {
    await admin.firestore().collection("funnelDaily").doc(pure.jstDay(Date.now())).set(patch, { merge: true });
  } catch (e) { console.error("track 保存エラー", e.message); }
  return res.status(204).send("");
});

/* ===================================================================
   ①②③⑤ お客様への自動のお知らせメール(毎朝09:00 JST)
   -------------------------------------------------------------------
   集客(autoResearch/dripSend/faxSend)と商品・決済は自動化されていたのに、
   「試した人 → 払う人 → 払い続ける人」の間が丸ごと無かった。そこを1本の処理で埋める。
   きっかけはアプリの約束: 画面には「期間終了(8日目)にお支払いのご案内をお送りします」
   (cloud.js のトライアル表示)と書いてあるのに、それを送る処理が無かった。

   ・対象 : tenants 全件。pure.lifecycleStage() が「今日どれを送るか」を1つだけ決める。
   ・段階 : payfail(決済の失敗) > pre/end/last(満了の案内) > onboard1/3(使い始め) > win14/45(失効後の再接触)
            日付ぴったりで判定せず窓に幅を持たせているのは、定期実行が1日飛んでも
            取りこぼさないため(残り2日ちょうどで判定すると、その日に失敗したら永久に送られない)。
   ・重複 : 1段階1通だけ。tenants.trialMail.{段階} に記録して二度送らない。
            決済の失敗だけは請求書IDで記録し、「請求書ごとに1通」(同じ請求書で何度も催促しない)。
   ・Pocket(個人) : アプリ内の登録画面へ誘導する(?pocket=join)。
                    Stripe CheckoutのURLは24時間で失効するのでメールには載せない。
   ・Works(法人)  : provisionContract がStripeの送付インボイス契約を作っているので、
                    満了時にStripeが請求書を自動送付する。こちらは予告＋未払い請求書URLの案内。
                    (法人は満了時にWebhookでplan=="active"へ変わるため、満了系で実際に出るのは主にpre)
   ・配信停止した方には送らない。ドメインの評価を守るほうを優先する。
   ・再接触は満了から75日で打ち切る。何年も前に離れた方を掘り起こさないため。
   ・salesConfig/main : trialMailEnabled(既定OFF) / trialMailDryRun(既定ON) / trialMailPerRun
   =================================================================== */
// JSTの日付文字列(Cloud FunctionsのTZはUTCなので必ずtimeZoneを指定する)
const jstDateText = (ms) => new Date(Number(ms) || 0).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "long", day: "numeric" });
const yen = (n) => "¥" + Math.round(Number(n) || 0).toLocaleString("ja-JP");

/* 満了案内メールの件名と本文を作る。t=tenantsドキュメント。 */
function buildTrialMail(t, stage, appUrl, invoiceUrl, tid) {
  const personal = t.edition === "personal";
  const left = pure.trialDaysLeft(t.paidUntil);
  const until = jstDateText(t.paidUntil);
  const who = t.name ? (String(t.name) + (personal ? " 様" : " 御中")) : (personal ? "お客様" : "ご担当者様");
  const joinUrl = appUrl + "?pocket=join";
  const askReply = "ご不明な点は、本メールにそのままご返信ください。担当者が確認いたします。";
  // 決済に失敗したときのお支払い用ページ(Webhookが控えた請求書URL)。無ければ未払い請求書のURL。
  const payUrl = ((t.payFail || {}).url) || invoiceUrl || "";
  const unsubNote = "今後この種のご案内が不要でしたら、本メールに「配信停止」とご返信ください。以後お送りしません。";
  if (personal) {
    const price =
      "▼ご料金\n月額 ¥500 ／ 年額 ¥5,000（月あたり¥417）\n" +
      "お支払いは決済会社Stripeの画面で行います。カード番号が当社のサーバーに保存されることはありません。\n" +
      "解約は設定タブからいつでも可能です（解約後も、お支払い済みの期間の満了まではお使いいただけます）。\n";
    const howTo = "▼ご登録\n" + joinUrl + "\n　上のリンクを開いてログインすると、ご登録の画面が出ます。\n";
    const dataNote =
      "▼データについて\n端末に保存された車両データ・整備記録は消えません。\n" +
      "のちほどご登録いただければ、そのまま続きからお使いいただけます。\n";
    if (stage === "pre") {
      return {
        subject: "【メカノAI Pocket】無料お試しは残り" + left + "日です",
        body: who + "\n\nメカノAI Pocket をお試しいただき、ありがとうございます。\n" +
          "無料お試し期間は残り" + left + "日（" + until + "まで）です。\n\n" +
          "このまま続けてお使いいただく場合は、下記からご登録ください。\n" +
          "今ご登録いただいても、初回のご請求は無料期間が終わってからです（残りの無料期間はそのままお使いいただけます）。\n\n" +
          howTo + "\n" + price + "\n" +
          "▼ご登録されない場合\n無料期間の終了後は、機能のご利用が止まります。\n" +
          "ただし車両データ・整備記録は端末に残りますので、ご安心ください。\n\n" +
          askReply + "\n\n" + MAIL_SIGN,
      };
    }
    if (stage === "end") {
      return {
        subject: "【メカノAI Pocket】無料お試し期間が終了しました",
        body: who + "\n\nメカノAI Pocket の無料お試し期間が、" + until + "で終了しました。\n" +
          "お試しいただき、ありがとうございました。\n\n" +
          "引き続きお使いいただくには、月額プランへのご登録をお願いいたします。\n\n" +
          howTo + "\n" + price + "\n" + dataNote + "\n" +
          askReply + "\n\n" + MAIL_SIGN,
      };
    }
    if (stage === "last") {
      return {
        subject: "【メカノAI Pocket】ご利用はいかがでしたか",
        body: who + "\n\n先日、無料お試し期間の終了をご連絡いたしました。その後いかがでしょうか。\n\n" +
          "もし「思っていたものと違った」「使う場面がなかった」「操作が分かりにくかった」など\n" +
          "ございましたら、本メールにご返信いただけると、今後の改善に役立てさせていただきます。\n" +
          "整備の現場で本当に使えるものにしたいので、率直なご意見がいちばん助かります。\n\n" +
          "引き続きお使いいただける場合は、下記からご登録いただけます。\n\n" +
          howTo + "\n" + dataNote + "\n" + unsubNote + "\n" + MAIL_SIGN,
      };
    }
    // ---- 決済の失敗(Pocket) ----
    if (stage === "payfail") {
      return {
        subject: "【メカノAI Pocket】お支払いが確認できませんでした",
        body: who + "\n\nいつもメカノAI Pocket をご利用いただき、ありがとうございます。\n" +
          "月額プランのお支払いが確認できませんでした。\n" +
          "カードの有効期限切れ・限度額・残高不足などが主な原因です。\n\n" +
          (payUrl ? "▼お支払い・カードの変更\n" + payUrl + "\n\n" : "▼お手続き\n本メールにご返信ください。お支払い用のページをお送りします。\n\n") +
          "▼ご利用について\nお手続きいただくまでの間も、アプリはそのままお使いいただけます。\n" +
          "すでにお手続き済みの場合や行き違いの際は、何卒ご容赦ください。\n\n" +
          "▼解約をご希望の場合\n本メールにご返信ください。すぐにお止めします。\n\n" +
          askReply + "\n\n" + MAIL_SIGN,
      };
    }
    // ---- 使い始めの案内(Pocket) ----
    if (stage === "onboard1") {
      return {
        subject: "【メカノAI Pocket】まず1台、車検証を読ませてみてください",
        body: who + "\n\n先日はご登録ありがとうございます。無料お試し期間が始まっています。\n" +
          "最初の1台だけ試していただくと、何ができるかがすぐ分かります。\n\n" +
          "▼やってみること（1分）\n" +
          "1. アプリを開く　" + appUrl + "\n" +
          "2. 「スキャン」で車検証の二次元コードにカメラを向ける（手で入力もできます）\n" +
          "3. 型式が出たら「整備」を押す\n\n" +
          "▼出てくるもの\n" +
          "・エンジンオイルの量、ホイールナットの締付トルクなどの参考値\n" +
          "・その型式で報告の多い不具合\n" +
          "・リコールの検索（国交省・メーカーのページへ直接）\n\n" +
          "うまく読めない車検証があれば、本メールにご返信ください。読めるように調整します。\n\n" +
          "▼使い方の説明\n" + appUrl + "manual.html\n\n" + MAIL_SIGN,
      };
    }
    if (stage === "onboard3") {
      return {
        subject: "【メカノAI Pocket】故障コードの調べ方と、次回への申し送り",
        body: who + "\n\nメカノAI Pocket の、スキャン以外の使い方をご案内します。\n\n" +
          "▼故障コードから調べる\n" +
          "「診断」で P0401 のようなコードを入れると、意味・点検の順番・切り分けが出ます。\n" +
          "コードが分からないときは、症状の言葉（白煙が出る、かかりが悪い等）でも調べられます。\n" +
          "診断機の画面を撮った写真から読み取ることもできます。\n\n" +
          "▼点検の手引き\n" +
          "診断で出た原因候補から『点検手引書』を開くと、どこをどう確かめるかが順番に出ます。\n\n" +
          "▼次回への申し送り\n" +
          "車両の画面で「次回への申し送りを書く」に残すと、次に同じ車を読み込んだとき、画面の上に必ず出ます。\n\n" +
          "▼整備メモ（登録なしで読めます）\n" + appUrl + "guide/\n" +
          "　DPF・SCR・エアブレーキなど、よくある故障の点検手引きをまとめています。\n\n" +
          "▼お願い\n" +
          "「ここが使いにくい」「この車種が出ない」など、何でも本メールにご返信ください。\n" +
          "現場で本当に使えるものにしたいので、率直なご意見がいちばん助かります。\n\n" + MAIL_SIGN,
      };
    }
    // ---- 失効後の再接触(Pocket) ----
    if (stage === "win14") {
      return {
        subject: "【メカノAI Pocket】その後、現場はいかがですか",
        body: who + "\n\n以前メカノAI Pocket をお試しいただき、ありがとうございました。\n" +
          "その後、現場はいかがでしょうか。\n\n" +
          "お試しのときに保存された車両データ・整備記録は、端末にそのまま残っています。\n" +
          "ご登録いただければ、消さずにそのまま続きからお使いいただけます。\n\n" +
          howTo + "\n" + price + "\n" +
          "▼もしよろしければ\n" +
          "「使わなかった理由」を一言だけ、本メールにご返信いただけませんか。\n" +
          "値段なのか、精度なのか、使う場面が無かったのか。それが分かれば直せます。\n\n" +
          unsubNote + "\n" + MAIL_SIGN,
      };
    }
    return {
      subject: "【メカノAI Pocket】ご案内は今回で最後です",
      body: who + "\n\n以前メカノAI Pocket をお試しいただいた方へ、最後のご連絡です。\n\n" +
        "アプリはその後も手を入れ続けており、調べられる車種・故障コード・点検手引きが増えています。\n" +
        "またお試しいただける場合は、同じID・パスワードでログインできます。\n\n" +
        howTo + "\n" + dataNote + "\n" +
        "このご案内は今回で最後です。今後お送りすることはありません。\n" +
        "長らくありがとうございました。\n\n" + MAIL_SIGN,
    };
  }
  // ---- 法人(Works) ----
  const planLabel = planLabelFromCode(t.aiPlan);
  const invoice = invoiceUrl ? ("\n▼請求書（お支払い用ページ）\n" + invoiceUrl + "\n") : "";
  const cancel = "▼ご解約をご希望の場合\n本メールにご返信ください。請求書の発行を止めます。費用は一切かかりません。\n";
  const support =
    "▼設定・使い方のご相談\n従業員の追加や初期設定でお困りの点があれば、本メールにご返信ください。\n" +
    "導入ガイド： " + appUrl + "manual.html\n";
  if (stage === "pre") {
    return {
      subject: "【メカノAI】無料お試しは残り" + left + "日です（お支払いのご案内）",
      body: who + "\n\n平素より大変お世話になっております。\n" +
        "メカノAI（" + planLabel + "プラン）をお試しいただき、ありがとうございます。\n" +
        "無料お試し期間は残り" + left + "日（" + until + "まで）です。\n\n" +
        "▼お支払いについて\n無料期間の終了後、お支払いのご案内（請求書）をこのメールアドレスへお送りします。\n" +
        "クレジットカード・銀行振込をお選びいただけます（お支払い期限は発行から14日間です）。\n" + invoice + "\n" +
        cancel + "\n" + support + "\n" +
        "引き続きよろしくお願いいたします。\n\n" + MAIL_SIGN,
    };
  }
  if (stage === "end") {
    return {
      subject: "【メカノAI】無料お試し期間が終了しました（お支払いのご案内）",
      body: who + "\n\n平素より大変お世話になっております。\n" +
        "メカノAI（" + planLabel + "プラン）の無料お試し期間が、" + until + "で終了しました。\n\n" +
        "お支払いのご案内（請求書）をお送りしておりますので、ご確認をお願いいたします。\n" + invoice + "\n" +
        cancel + "\n" + support + "\n" + MAIL_SIGN,
    };
  }
  if (stage === "last") {
    return {
      subject: "【メカノAI】お支払いのご確認のお願い",
      body: who + "\n\n平素より大変お世話になっております。\n" +
        "メカノAI（" + planLabel + "プラン）につきまして、お支払いがまだ確認できておりません。\n" +
        "お手続き済みの場合や行き違いの際は、何卒ご容赦ください。\n" + invoice + "\n" +
        cancel + "\n" + support + "\n" + MAIL_SIGN,
    };
  }
  // ---- 決済の失敗(Works) ----
  if (stage === "payfail") {
    return {
      subject: "【メカノAI】お支払いが確認できませんでした",
      body: who + "\n\n平素より大変お世話になっております。\n" +
        "メカノAI（" + planLabel + "プラン）のお支払いが確認できませんでした。\n" +
        "カードの有効期限切れ・限度額、またはお振込の行き違いが主な原因です。\n" +
        (payUrl ? "\n▼お支払い・お支払い方法の変更\n" + payUrl + "\n" : "\n▼お手続き\n本メールにご返信ください。お支払い用のページをお送りします。\n") +
        "\n▼ご利用について\nお手続きいただくまでの間も、これまでどおりお使いいただけます。\n" +
        "すでにお手続き済みの場合や行き違いの際は、何卒ご容赦ください。\n\n" +
        cancel + "\n" + support + "\n" + MAIL_SIGN,
    };
  }
  // ---- 使い始めの案内(Works) ----
  if (stage === "onboard1") {
    return {
      subject: "【メカノAI】まず1台スキャンして、従業員の方を追加してください",
      body: who + "\n\n平素より大変お世話になっております。\n" +
        "メカノAI（" + planLabel + "プラン）の無料お試し期間が始まっています。\n" +
        "最初に次の2つだけ済ませていただくと、現場ですぐ使える状態になります。\n\n" +
        "▼① 1台スキャンする（1分）\n" +
        "アプリを開き「スキャン」で車検証の二次元コードを読ませてください。\n" +
        "型式から、オイル量・締付トルクの参考値、その型式で報告の多い不具合、リコール検索が出ます。\n\n" +
        "▼② 従業員の方を追加する\n" +
        "従業員の方にアプリを開いてもらい、『設定 → クラウド同期 → 会社に参加』で\n" +
        "店舗コード（" + (tid || "") + "）を入力して申請 → 代表管理者の方が承認すると追加されます。\n" +
        "追加すると、車両データ・申し送りが社内全員で自動的に共有されます。\n\n" + support + "\n" + MAIL_SIGN,
    };
  }
  if (stage === "onboard3") {
    return {
      subject: "【メカノAI】故障コード・点検の手引き・次回への申し送り",
      body: who + "\n\n平素より大変お世話になっております。\n" +
        "メカノAI（" + planLabel + "プラン）の、スキャン以外の使い方をご案内します。\n\n" +
        "▼故障コードから調べる\n" +
        "「診断」で P0401 のようなコードを入れると、意味・点検の順番・切り分けが出ます。\n" +
        "症状の言葉（白煙が出る、かかりが悪い等）でも調べられます。診断機の画面の写真からも読み取れます。\n\n" +
        "▼点検の手引き\n" +
        "診断で出た原因候補から『点検手引書』を開くと、どこをどう確かめるかが順番に出ます。\n\n" +
        "▼次回への申し送り\n" +
        "車両の画面で「次回への申し送りを書く」に残すと、次に同じ車を読み込んだとき、画面の上に必ず出ます。\n" +
        "社内で共有されるので、担当者が替わっても伝わります。\n\n" +
        "▼お願い\n" +
        "「この車種が出ない」「ここが使いにくい」など、何でも本メールにご返信ください。\n\n" + support + "\n" + MAIL_SIGN,
    };
  }
  // ---- 失効後の再接触(Works) ----
  if (stage === "win14") {
    return {
      subject: "【メカノAI】その後、現場はいかがですか",
      body: who + "\n\n平素より大変お世話になっております。\n" +
        "以前メカノAI（" + planLabel + "プラン）をお試しいただき、ありがとうございました。\n\n" +
        "お試しのときに登録された車両データ・申し送りは、そのまま残しております。\n" +
        "ご再開いただければ、同じID・パスワードで、消さずに続きからお使いいただけます。\n\n" +
        "▼アプリを開く\n" + appUrl + "?corp=1\n\n" +
        "▼もしよろしければ\n" +
        "「使わなかった理由」を一言だけ、本メールにご返信いただけませんか。\n" +
        "値段なのか、精度なのか、現場に合わなかったのか。それが分かれば直せます。\n\n" +
        unsubNote + "\n" + MAIL_SIGN,
    };
  }
  return {
    subject: "【メカノAI】ご案内は今回で最後です",
    body: who + "\n\n平素より大変お世話になっております。\n" +
      "以前メカノAIをお試しいただいた貴社へ、最後のご連絡です。\n\n" +
      "その後も手を入れ続けており、調べられる車種・故障コード・点検手引きが増えています。\n" +
      "またお試しいただける場合は、同じID・パスワードでログインできます。\n\n" +
      "▼アプリを開く\n" + appUrl + "?corp=1\n" +
      "▼導入ガイド\n" + appUrl + "manual.html\n\n" +
      "このご案内は今回で最後です。今後お送りすることはありません。\n" +
      "長らくありがとうございました。\n\n" + MAIL_SIGN,
  };
}

exports.trialMailer = functions.region(REGION).runWith({ timeoutSeconds: 300, memory: "256MB" })
  .pubsub.schedule("every day 09:00").timeZone("Asia/Tokyo").onRun(async () => {
    const db = admin.firestore();
    const conf = (await db.collection("salesConfig").doc("main").get()).data() || {};
    if (!conf.trialMailEnabled) { console.log("trialMail: 無効のためスキップ(salesConfig/main.trialMailEnabled)"); return null; }
    if (!(cfg().sendgrid.key && cfg().sendgrid.from)) { console.log("trialMail: SendGrid未設定のためスキップ"); return null; }
    // 試験送信: 全部を運営宛に送り、送信済みの記録は残さない。
    // 既定は「試験送信」。明示的に false にするまで本番送信しない(事故防止)。
    const dry = conf.trialMailDryRun !== false;
    const cap = Math.min(Math.max(parseInt(conf.trialMailPerRun, 10) || 50, 1), 200);
    const appUrl = (cfg().app.url || "https://mechanoai-cablueie.com/").replace(/\/?$/, "/");
    const snap = await db.collection("tenants").limit(2000).get();
    let sent = 0, skipped = 0;
    for (const doc of snap.docs) {
      if (sent >= cap) break;
      const t = doc.data() || {};
      const stage = pure.lifecycleStage(t);
      if (!stage) continue;                              // 今日送るものが無い
      const done = t.trialMail || {};
      // 決済の失敗だけは「請求書ごとに1通」(同じ請求書で何度も催促しない)。他は1段階1通。
      if (stage === "payfail" ? (done.payfail === (t.payFail || {}).invoiceId) : done[stage]) continue;
      const email = String(t.contactEmail || "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { skipped++; continue; }
      const supId = Buffer.from(email).toString("base64").replace(/[^a-zA-Z0-9]/g, "");
      if ((await db.collection("mailSuppress").doc(supId).get()).exists) { skipped++; continue; }
      // 法人は未払い請求書のURLを案内に添える(あれば)
      let invoiceUrl = "";
      if (t.edition !== "personal" && t.stripeCustomerId && cfg().stripe.secret && !((t.payFail || {}).url)) {
        try {
          const stripe = require("stripe")(cfg().stripe.secret);
          const invs = await stripe.invoices.list({ customer: t.stripeCustomerId, limit: 5 });
          const open = (invs.data || []).find((i) => i.status === "open");
          if (open) invoiceUrl = open.hosted_invoice_url || "";
        } catch (e) { console.error("請求書URL取得失敗 " + doc.id, e.message); }
      }
      const m = buildTrialMail(t, stage, appUrl, invoiceUrl, doc.id);
      const ok = await sendMail(
        dry ? cfg().sendgrid.notify : email,
        dry ? "[試験送信] " + m.subject : m.subject,
        dry ? ("※これは試験送信です。本番では " + email + " 宛（" + (t.name || doc.id) + "・段階" + stage + "）に届きます。\n\n" + m.body) : m.body,
        replyAddr());
      if (!ok) { skipped++; continue; }
      sent++;
      if (!dry) {
        const mark = (stage === "payfail") ? ((t.payFail || {}).invoiceId || Date.now()) : Date.now();
        await doc.ref.set({ trialMail: Object.assign({}, t.trialMail || {}, { [stage]: mark }) }, { merge: true });
        await db.collection("trialMails").add({ tid: doc.id, email: email, stage: stage, subject: m.subject, body: m.body, ts: Date.now() });
      }
    }
    console.log("trialMail: 送信 " + sent + " 件 / 見送り " + skipped + " 件" + (dry ? " (試験送信)" : ""));
    return null;
  });

/* ===================================================================
   ④ 日報(毎朝08:00 JST・運営あて)
   -------------------------------------------------------------------
   どの手当てが効いたのか判断できる数字を、毎日1通にまとめて運営へ送る。
   これが無いと、満了案内メールを入れても効果が分からない。
   ・契約数・無料お試し数・MRR(月額換算)
   ・要対応: 決済の失敗/未払い、3日以内に無料期間が終わる先
   ・昨日の動き: 新規発行・成約・課金開始・案内メール・営業活動
   09:00以降の処理より前に動かし、「昨日(JST)」を締めて報告する。
   =================================================================== */
// Stripeのサブスクを状態ごとに全件取得(最大1,000件)。
async function listSubsByStatus(stripe, status) {
  const out = [];
  let after = null;
  for (let page = 0; page < 10; page++) {
    const q = { status: status, limit: 100 };
    if (after) q.starting_after = after;
    const r = await stripe.subscriptions.list(q);
    out.push(...(r.data || []));
    if (!r.has_more || !(r.data || []).length) break;
    after = r.data[r.data.length - 1].id;
  }
  return out;
}

exports.dailyReport = functions.region(REGION).runWith({ timeoutSeconds: 300, memory: "256MB" })
  .pubsub.schedule("every day 08:00").timeZone("Asia/Tokyo").onRun(async () => {
    const db = admin.firestore();
    const y = pure.jstDayRange(Date.now(), -1);          // 昨日(JST)の[from,to)
    const L = [];                                        // 本文の行
    const warn = [];                                     // 要対応の行

    // ---- 契約(Firestore) ----
    const tsnap = await db.collection("tenants").limit(2000).get();
    const c = { active: 0, trial: 0, lapsed: 0, stopped: 0, activeWorks: 0, activePocket: 0, newYesterday: 0, newWorks: 0, newPocket: 0 };
    const byCustomer = {};                               // stripeCustomerId → 店舗名
    const expiring = [];                                 // 3日以内に無料期間が終わる先
    tsnap.forEach((d) => {
      const t = d.data() || {};
      const personal = t.edition === "personal";
      if (t.stripeCustomerId) byCustomer[t.stripeCustomerId] = t.name || d.id;
      if (t.plan === "active") { c.active++; if (personal) c.activePocket++; else c.activeWorks++; }
      else if (t.plan === "trial") {
        const left = pure.trialDaysLeft(t.paidUntil);
        // 期限が過ぎたのにplanが"trial"のままの先は「お試し中」に数えない(残りがマイナスの先を「3日以内に終わる」に混ぜない)
        if (left <= 0) c.lapsed++;
        else {
          c.trial++;
          if (left <= 3) expiring.push({ name: t.name || d.id, personal: personal, left: left, until: jstDateText(t.paidUntil), mailed: Object.keys(t.trialMail || {}).join(",") || "なし" });
        }
      } else if (t.plan) c.stopped++;
      const pv = Number(t.provisionedAt) || 0;
      if (pv >= y.from && pv < y.to) { c.newYesterday++; if (personal) c.newPocket++; else c.newWorks++; }
    });
    L.push("■ 契約");
    L.push("　有効　　　　 " + c.active + " 件（法人 " + c.activeWorks + " / Pocket " + c.activePocket + "）");
    L.push("　無料お試し中 " + c.trial + " 件");
    L.push("　お試し期限切れ（未契約） " + c.lapsed + " 件");
    L.push("　停止・失効　 " + c.stopped + " 件");
    L.push("　昨日の新規発行 " + c.newYesterday + " 件（法人 " + c.newWorks + " / Pocket " + c.newPocket + "）");

    // ---- 売上(Stripe) ----
    if (cfg().stripe.secret) {
      try {
        const stripe = require("stripe")(cfg().stripe.secret);
        const [act, tri, pd, un] = await Promise.all([
          listSubsByStatus(stripe, "active"), listSubsByStatus(stripe, "trialing"),
          listSubsByStatus(stripe, "past_due"), listSubsByStatus(stripe, "unpaid"),
        ]);
        let mrr = 0; act.forEach((s) => { mrr += pure.monthlyAmountFromSub(s); });
        let mrrTrial = 0; tri.forEach((s) => { mrrTrial += pure.monthlyAmountFromSub(s); });
        const newSubs = [].concat(act, tri, pd, un).filter((s) => (s.created || 0) * 1000 >= y.from && (s.created || 0) * 1000 < y.to);
        const started = [].concat(act, pd, un).filter((s) => s.trial_end && s.trial_end * 1000 >= y.from && s.trial_end * 1000 < y.to);
        L.push("");
        L.push("■ 売上（Stripe）");
        L.push("　月額換算（MRR）　 " + yen(mrr) + "　/　有効な契約 " + act.length + " 件");
        L.push("　お試し中の見込み " + yen(mrrTrial) + "　/　お試し中 " + tri.length + " 件");
        L.push("　昨日の新規契約　 " + newSubs.length + " 件" + (newSubs.length ? "（+" + yen(newSubs.reduce((a, s) => a + pure.monthlyAmountFromSub(s), 0)) + "/月）" : ""));
        L.push("　昨日 お試し終了→課金開始 " + started.length + " 件");
        const bad = [].concat(pd, un);
        if (bad.length) {
          warn.push("⚠ 決済の失敗・未払い " + bad.length + " 件（止まっていないので、このまま使われ続けています）");
          bad.slice(0, 15).forEach((s) => warn.push("　　- " + (byCustomer[s.customer] || s.customer) + "（" + s.status + "・" + yen(pure.monthlyAmountFromSub(s)) + "/月）"));
        }
      } catch (e) {
        console.error("日報: Stripe取得失敗", e);
        L.push("");
        L.push("■ 売上（Stripe）");
        L.push("　取得に失敗しました: " + (e.message || e));
      }
    }

    // ---- 要対応: 満了が近い無料お試し ----
    if (expiring.length) {
      expiring.sort((a, b) => a.left - b.left);
      warn.push("⚠ 3日以内に無料期間が終わる " + expiring.length + " 件");
      expiring.slice(0, 20).forEach((e) => warn.push("　　- " + e.name + "（" + (e.personal ? "Pocket" : "法人") + "・残り" + e.left + "日・" + e.until + "まで・案内済み:" + e.mailed + "）"));
    }

    // ---- 入口(昨日): 整備メモ → デモ → Pocket登録フォーム の回数(track が数えたもの) ----
    // どこで人が離れているかを見るための数字。人数ではなく回数(端末数だけは1日1回で数えた目安)。
    try {
      const fd = (await db.collection("funnelDaily").doc(y.label).get()).data() || {};
      const f = (k) => Number(fd[k]) || 0;
      L.push("");
      L.push("■ 入口（昨日の回数）");
      L.push("　整備メモ　表示 " + f("guide_view") + " 回（端末数 " + f("guide_uv") + "）");
      L.push("　　　→ 体験する " + f("guide_cta_demo") + " / 個人で使う " + f("guide_cta_pocket") + " / 会社で使う " + f("guide_cta_biz"));
      L.push("　デモ　　　開始 " + f("demo_start") + " / 最後まで " + f("demo_done"));
      L.push("　　　→ 個人で使う " + f("demo_cta_pocket") + " / 会社で導入 " + f("demo_cta_biz"));
      L.push("　Pocket登録 フォーム表示 " + f("pocket_form") + " / 申込ボタン " + f("pocket_submit") + " / 発行 " + c.newPocket);
      const top = Object.keys(fd.pages || {}).map((k) => [k, Number(fd.pages[k]) || 0]).sort((a, b) => b[1] - a[1]).slice(0, 5);
      if (top.length) L.push("　よく見られた整備メモ: " + top.map((p) => p[0] + " " + p[1]).join(" / "));
    } catch (e) { console.error("日報: 入口の回数の取得失敗", e.message); }

    // ---- 昨日の案内メール・営業活動 ----
    const cnt = async (q) => { try { return (await q.count().get()).data().count; } catch (e) { return -1; } };
    const n = (v) => (v < 0 ? "?" : String(v));
    const tmSnap = await db.collection("trialMails").where("ts", ">=", y.from).where("ts", "<", y.to).limit(500).get();
    const tm = { onboard1: 0, onboard3: 0, pre: 0, end: 0, last: 0, payfail: 0, win14: 0, win45: 0 };
    tmSnap.forEach((d) => { const st = (d.data() || {}).stage; if (tm[st] != null) tm[st]++; });
    L.push("");
    L.push("■ 自動のお知らせメール（昨日送信）");
    L.push("　使い始め " + (tm.onboard1 + tm.onboard3) + " / 満了前 " + tm.pre + " / 満了直後 " + tm.end + " / 満了後 " + tm.last);
    L.push("　決済の失敗 " + tm.payfail + " / 失効後の再接触 " + (tm.win14 + tm.win45));

    const [lead, appr, nego, tryi, keiyaku, drip, inb, inq] = await Promise.all([
      cnt(db.collection("salesLeads").where("status", "==", "見込み")),
      cnt(db.collection("salesLeads").where("status", "==", "アプローチ中")),
      cnt(db.collection("salesLeads").where("status", "==", "商談中")),
      cnt(db.collection("salesLeads").where("status", "==", "お試し中")),
      cnt(db.collection("salesLeads").where("status", "==", "契約")),
      cnt(db.collection("salesOutbound").where("ts", ">=", y.from).where("ts", "<", y.to)),
      cnt(db.collection("inboundMails").where("ts", ">=", y.from).where("ts", "<", y.to)),
      cnt(db.collection("bizInquiries").where("createdAt", ">=", y.from).where("createdAt", "<", y.to)),
    ]);
    L.push("");
    L.push("■ 営業");
    L.push("　見込み " + n(lead) + " / アプローチ中 " + n(appr) + " / 商談中 " + n(nego) +
      " / お試し中 " + n(tryi) + " / 契約 " + n(keiyaku));
    L.push("　昨日: 送信 " + n(drip) + " 通 / 受信 " + n(inb) + " 件 / 問い合わせ " + n(inq) + " 件");

    const head = "【メカノAI 日報】" + y.label + "（JST）";
    const body = head + "\n\n" + (warn.length ? "■ 要対応\n" + warn.join("\n") + "\n\n" : "") + L.join("\n") + "\n";
    await notifySuperMail(head, body);
    const alerts = warn.filter((w) => w.indexOf("⚠") === 0);
    if (alerts.length) await pushSuper("メカノAI 日報：要対応 " + alerts.length + " 件", alerts.map((w) => w.replace("⚠ ", "")).join(" / ").slice(0, 160));
    console.log(body);
    return null;
  });

/* 協力工場の登録（見積もり代行 kojo.html → mitsumori 関数が mitsumoriShops に保存）の受付メール。
   連絡先がメールのときだけ送る。解除の鍵は保存していない（ハッシュのみ）ので、解除は受付画面のリンクかこのメールへの返信で。 */
exports.kojoReply = functions.region(REGION).firestore.document("mitsumoriShops/{id}").onCreate(async (snap, ctx) => {
  const d = snap.data() || {};
  const to = String(d.contact || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return null;
  const at = new Date(d.registeredAt || Date.now()).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  const text = (d.person || "ご担当者") + " 様（" + (d.name || "") + "）\n\n"
    + "見積もり代行 ミツカルAIの協力工場にご登録いただき、ありがとうございます。登録を受け付けました。\n見積もりのご依頼は、このメールアドレスにお届けします。こちらからお電話することはありません。\n\n"
    + "【受付番号】" + ctx.params.id + "\n【受付日時】" + at + "\n【工場名】" + (d.name || "") + (d.phone ? "\n【工場の電話番号】" + d.phone : "") + "\n"
    + "【対応できる作業】" + [...(d.works || []), d.worksOther].filter(Boolean).join("、") + "\n【営業時間】" + (d.hours || "") + "\n\n"
    + "登録とお届けは無料です。解除はいつでもできます（受付画面に出た解除リンクから、またはこのメールに「解除」と返信してください）。\n"
    + "お心当たりがない場合は、このメールに返信してお知らせください。\n\n見積もり代行 ミツカルAI（運営：Cablueie）";
  const ok = await sendMail(to, "【ミツカルAI】協力工場の登録を受け付けました", text, replyAddr(), RECRUIT_FROM_NAME);
  await snap.ref.update({ replyMail: ok ? "sent" : "failed", replyMailAt: new Date().toISOString() });
  return null;
});

/* FAINES(日整連 整備情報システム)連携。中身は faines.js / faines_core.js。
   別セッションがこのファイルを編集中なので、ここは1行だけにしてある。 */
Object.assign(exports, require("./faines"));
