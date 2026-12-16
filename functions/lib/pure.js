"use strict";
/* 依存のない純粋ロジック。index.js から利用し、Jestで単体テストする。
   ここには Firebase/Stripe/network に触れない関数だけを置く(テスト容易性のため)。 */

/* 契約プラン → 検索上限・席数の決定。旧データ(aiPaidFallback)互換も含む。 */
function planConfig(t) {
  t = t || {};
  let plan = t.aiPlan;
  if (!plan) plan = (t.aiPaidFallback === true) ? "twinturbo" : "na";   // 旧データ互換(有料ON=無制限扱い)
  if (plan === "turbo") return { plan: "turbo", searchCap: 500, seats: 0 };
  if (plan === "twinturbo") return { plan: "twinturbo", searchCap: -1, seats: Math.max(1, +(t.searchSeats || 3)) };
  return { plan: "na", searchCap: 0, seats: 0 };
}

/* Stripeの priceId から契約ティア(na/turbo/twinturbo)を逆引き。prices は cfg().stripe.prices 形。 */
function tierFromPriceId(pid, prices) {
  if (!pid || !prices) return "";
  for (const code of ["na", "turbo", "twinturbo"]) {
    const p = prices[code];
    if (p && (p.month === pid || p.year === pid)) return code;
  }
  return "";
}

/* Geminiモデル名リストから、正規表現に一致する中で最も新しいバージョンを選ぶ。
   例: ["gemini-2.5-flash","gemini-3-flash-preview"] → "gemini-3-flash-preview"。 */
/* 一致するモデルを新しい順に最大n個返す。最新が混雑している時に1つ前へ下りるために使う。 */
function pickModelsDesc(names, re, n) {
  const hit = [];
  for (const name of (names || [])) {
    const m = String(name).match(re);
    if (m) hit.push({ name: name, v: parseFloat(m[1]) });
  }
  hit.sort((a, b) => b.v - a.v);
  return hit.slice(0, n || 3).map((x) => x.name);
}
function pickHighestModel(names, re) {
  let best = "", bestV = -1;
  for (const n of (names || [])) {
    const m = String(n).match(re);
    if (m) { const v = parseFloat(m[1]); if (v > bestV) { bestV = v; best = n; } }
  }
  return best;
}

// index.jsが使う正規表現(flash/pro。previewも対象)。テストと本番で同じ定義を共有する。
const FLASH_RE = /^gemini-(\d+(?:\.\d+)?)-flash(?:-preview)?$/;
const PRO_RE = /^gemini-(\d+(?:\.\d+)?)-pro(?:-preview)?$/;

/* JSTの年月(YYYY-MM)。使用回数の月次集計キー。now を渡せるようにしテスト可能に。 */
function jstMonth(now) {
  return new Date((now == null ? Date.now() : now) + 9 * 3600 * 1000).toISOString().slice(0, 7);
}

/* JSTの暦日(1日)の範囲[from,to)をUTCミリ秒で返す。offsetDays=-1で「昨日」。
   日報の集計境界をJSTで揃えるために使う。label は "YYYY-MM-DD"(JST)。 */
function jstDayRange(now, offsetDays) {
  const JST = 9 * 3600 * 1000;
  const day = Math.floor(((now == null ? Date.now() : now) + JST) / 86400000) + (offsetDays || 0);
  const from = day * 86400000 - JST;
  return { from: from, to: from + 86400000, label: new Date(day * 86400000).toISOString().slice(0, 10) };
}

/* JSTの日付(YYYY-MM-DD)。 */
function jstDay(now) { return jstDayRange(now, 0).label; }

/* 無料お試しの残日数。アプリ画面の表示(ceil)と必ず一致させる。 */
function trialDaysLeft(paidUntil, now) {
  return Math.ceil(((Number(paidUntil) || 0) - (now == null ? Date.now() : now)) / 86400000);
}

/* 無料お試しの満了案内を「どの段階として送るか」。送らない場合は ""。
   pre  = 満了前(残り1〜3日)
   end  = 満了直後(当日〜翌日)
   last = 最後のご案内(満了から2〜7日)
   幅を持たせているのは、定期実行が1日飛んでも取りこぼさないようにするため
   (残り2日ちょうどで判定すると、その日に失敗したら永久に送られない)。 */
function trialStage(paidUntil, now) {
  if (!(Number(paidUntil) || 0)) return "";
  const d = trialDaysLeft(paidUntil, now);
  if (d >= 1 && d <= 3) return "pre";
  if (d <= 0 && d >= -1) return "end";
  if (d <= -2 && d >= -7) return "last";
  return "";
}

/* 顧客の状態から「今日どの案内を送るか」を1つだけ決める。送らない場合は ""。
   t は tenants ドキュメント(plan / paidUntil / provisionedAt / payFail)。
   優先順は「お金の話 → 使い方の話」。同じ日に2通送らないため、必ず1つに絞る。
     payfail  = 決済に失敗した(Webhookが記録。サービスは止めないので、知らせないと回収できない)
     pre/end/last = 無料お試しの満了前・満了直後・最後の案内(trialStage)
     onboard1/3   = 使い始めの案内(申込から1〜2日目 / 3〜4日目)
     win14/win45  = 失効してから14日後・45日後の再接触
   窓に幅を持たせているのは、定期実行が1日飛んでも取りこぼさないため。 */
function lifecycleStage(t, now) {
  t = t || {};
  const D = 86400000;
  const ms = (now == null ? Date.now() : now);
  if (t.payFail && t.payFail.invoiceId) return "payfail";
  const plan = t.plan || "";
  const until = Number(t.paidUntil) || 0;
  if (plan === "active") return "";                     // 支払い済みで正常。何も送らない
  if (plan === "trial") {
    const ts = trialStage(until, ms);
    if (ts) return ts;                                  // 満了の話があるときは、そちらを優先
    const from = Number(t.provisionedAt) || 0;
    if (from) {
      const age = ms - from;
      if (age >= 1 * D && age < 3 * D) return "onboard1";
      if (age >= 3 * D && age < 5 * D) return "onboard3";
    }
  }
  // 失効後の再接触。無料のまま終わったPocket(planはtrialのまま)と、停止した契約の両方が対象。
  if (until && (plan === "trial" || plan === "suspended")) {
    const lapsed = ms - until;
    if (lapsed >= 14 * D && lapsed < 28 * D) return "win14";
    if (lapsed >= 45 * D && lapsed < 75 * D) return "win45";
  }
  return "";
}

/* Stripeのサブスク1件を月額(円)に正規化する。年額は1/12にする。
   JPYはStripeのゼロ十進通貨なので unit_amount がそのまま円。 */
function monthlyAmountFromSub(sub) {
  let yen = 0;
  for (const it of (((sub || {}).items || {}).data || [])) {
    const pr = it.price || {}, rec = pr.recurring || {};
    const months = rec.interval === "year" ? 12 * (Number(rec.interval_count) || 1)
      : rec.interval === "month" ? (Number(rec.interval_count) || 1)
      : rec.interval === "week" ? (Number(rec.interval_count) || 1) / 4.345
      : rec.interval === "day" ? (Number(rec.interval_count) || 1) / 30.4 : 0;
    if (months <= 0) continue;
    yen += (Number(pr.unit_amount) || 0) * (Number(it.quantity) || 1) / months;
  }
  return Math.round(yen);
}

// Brevo（無料で1日300通）の送信本文。SendGrid の枠切れ（2026-12-03）で切り替え用
function brevoMailBody(from, fromName, to, subject, text, replyTo) {
  const b = { sender: { email: from, name: fromName }, to: [{ email: to }], subject, textContent: text };
  if (replyTo) b.replyTo = { email: replyTo };
  return b;
}

// 自動ブレーキ：Brevo の不達イベントのうち、送った宛先(sentTo: 小文字の Set)の分の数
function brakeBounces(events, sentTo) {
  return (events || []).filter((x) => sentTo.has(String((x && x.email) || "").toLowerCase())).length;
}

// MX を引いたときのエラーで「そのドメインはメールを受け取れない」とみてよいもの（ほかは一時的な失敗として今日は送らないだけ）
function mxDead(code) {
  return code === "ENOTFOUND" || code === "ENODATA";
}

// 募集・営業メールを送る順：見込みだけを、集めたのが古い順に
function dripQueue(docs) {
  return docs.filter((d) => d.get("status") === "見込み").sort((a, b) => (a.get("createdAt") || 0) - (b.get("createdAt") || 0));
}

// ミツカルAIの協力工場の募集メール（2026-12-09 社長が直し案を選んだ：件名A、依頼のある地域は件名C。決まった文面でAIでは作らない）
// 「依頼が来ています」は、その地域に本当に依頼が来ているとき（salesConfig/main.recruitDemandAreas に地域名がある）だけ
function recruitLead(l, demandAreas) {
  const name = String((l && l.company) || "").trim().slice(0, 60);
  const area = String((l && l.area) || "").trim().slice(0, 30);
  const demand = !!area && Array.isArray(demandAreas) && demandAreas.some((a) => a && area.includes(String(a)));
  return { name, area, demand };
}
// 2026-12-11 社長「クリックされないと意味ない」（117通でクリック0回）→ この直し案に「送って」。件名に相手の地域、本文の頭に用件と登録リンク
// 2026-12-16 社長OK「進めて」：件名と書き出しを短くした2案（v=1 得を先に／v=2 問いかけ）を送る順に交互に。依頼のある地域の件名と、書き出しのあとの文はそのまま
function recruitSubject(l, demandAreas, v) {
  const { name, area, demand } = recruitLead(l, demandAreas);
  if (demand) return "【" + area + "】修理の見積もり依頼の受け先を探しています（登録無料）";
  if (v === 1) return (name ? name + "様｜" : "") + "修理のお客様をご紹介します（登録無料）";
  if (v === 2) return (area || "お近く") + "の修理のお客様、受けられますか？" + (name ? "｜" + name + "様" : "");
  return (area ? area + "の" : "") + "車の修理の見積もり依頼を、貴社へメールでお届けします（登録無料）";
}
function recruitBody(l, link, demandAreas, v) {
  const { name, area, demand } = recruitLead(l, demandAreas);
  if (v === 1 || v === 2) {
    const where = area || "お近く";
    return (name ? name + " ご担当者様" : "ご担当者様") + "\n\n" +
      (v === 2 ? "整備士の中江です。\n" + where + "で修理の見積もりを頼める工場をさがしています。\n受けていただけるなら、ここから登録できます（無料）。→ " + link
        : "現役整備士の中江です。\n" + where + "で修理先をさがしているお客様を、" + (name ? name + "様" : "貴社") + "にご紹介します。\n登録は無料で、いつでも解除できます。→ " + link) + "\n\n" +
      (demand ? "現在、" + area + "で車の修理の見積もり依頼が来ています。\n" : "") +
      "登録とメールでのお届けは無料です。入力は工場名・住所・営業時間など数分で終わります。\n\n" +
      RECRUIT_REST;
  }
  return (name ? name + " ご担当者様" : "ご担当者様") + "\n\n" +
    "はじめまして。現役の整備士が運営する見積もり代行「ミツカルAI」の中江智広です。\n" +
    (demand ? "現在、" + area + "で車の修理の見積もり依頼が来ており、受けていただける工場を探しています。\n" :
      (area || "お近く") + "で車の修理先を探しているお客様の見積もり依頼を、" + (name ? name + "様" : "貴社") + "へメールでお届けしたく、ご連絡しました。新しいお客様につながる依頼です。\n") +
    // 2026-11-30 社長：無料は「登録」とお届けだけ（12/14 電話をやめてメールのみに）。紹介も無料・後から有料にしない、とは書かない
    "登録とメールでのお届けは無料です。入力は工場名・住所・営業時間など数分で終わります。\n\n" +
    "▼ 登録はこちら\n" + link + "\n\n" +
    RECRUIT_REST;
}
// 書き出しのあとの説明（今の文と2案で同じ）
const RECRUIT_REST =
    "ミツカルAIは、お客様の車・症状・原因の候補まで整理したうえで、登録工場へメールでお送りし、見積もりをお聞きします。\n\n" +
    "・メールはAIがお送りします。お客様の依頼があったときだけです\n" +
    "・返信はお手すきの時で構いません。お電話はしません\n" +
    "・解除はいつでもできます\n\n" +
    "ご質問はこのメールにそのままご返信ください。ご不要の場合もご返信いただければ、以後お送りしません。";

// 自動の候補集め：メールアドレスがそのページに本当に載っているか（＠・&#64;・(at) の書き方もそろえて見る）
function emailOnPage(html, email) {
  const e = String(email || "").trim().toLowerCase();
  if (!e) return false;
  return String(html || "").replace(/&#0*64;|&#x0*40;|＠/gi, "@").replace(/\s*[(\[（［]\s*(?:at|アット)\s*[)\]）］]\s*/gi, "@").toLowerCase().includes(e);
}
// 同じサイトの「問い合わせ・会社概要・アクセス」らしいページへのリンク（メールが載っていそうなページ）
const CONTACT_HINT = /contact|inquiry|toiawase|company|about|gaiyo|profile|access|info|問い合わせ|問合せ|会社概要|会社案内|アクセス|店舗/i;
function contactLinks(html, pageUrl) {
  const host = new URL(pageUrl).host, out = [];
  const re = /<a\s[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || "")))) {
    let u;
    try { u = new URL(m[1], pageUrl); } catch (e) { continue; }
    if (u.host === host && /^https?:$/.test(u.protocol) && CONTACT_HINT.test(m[1] + " " + m[2].replace(/<[^>]+>/g, "")) && out.indexOf(u.href) < 0) out.push(u.href);
  }
  return out;
}

module.exports = { emailOnPage, contactLinks, recruitSubject, recruitBody, brakeBounces, mxDead, dripQueue, brevoMailBody, planConfig, tierFromPriceId, pickHighestModel, pickModelsDesc, FLASH_RE, PRO_RE, jstMonth, lifecycleStage,
  jstDayRange, jstDay, trialDaysLeft, trialStage, monthlyAmountFromSub };
