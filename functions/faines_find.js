/* ===== FAINESの「この車のこのページ」を言い当てる =====================================
   方針: FAINESの中身はメーカーの著作物なので、アプリに取り込まない。
          代わりに「正しいページのURL」だけを組み立てて、FAINESの画面へ連れて行く。
          返すのは FAINESが付けている標題(目次の文字)とURLだけ。本文は一切運ばない。

   使うのは検索フォームではなく「登録情報内容一覧」。
     整備マニュアル   /enduser/registration_contents_list/manual
                      /enduser/registration_manual_list/{メーカーID}        → manual_confirm_box/{rid}
     それ以外         /enduser/registration_maintenance_info_list/{種別}
                      /enduser/registration_maintenance_info_list/{種別}/{メーカーID}
                                                                            → contents/{id}/detail
   ※標準作業点数表(score)は意図的に扱わない(点数は別ツールの領分)。

   一覧は月単位でしか変わらないので、店舗ごとではなく全体で1週間ためておく。
   ためるのは「標題とURL」だけ。 */
"use strict";
const admin = require("firebase-admin");
const core = require("./faines_core");

const COL = "fainesIndex";
const TTL = 7 * 24 * 60 * 60 * 1000;

const MI = (k) => "/enduser/registration_maintenance_info_list/" + k;
const KINDS = {
  manual: {
    label: "整備マニュアル", note: "分解・組付の手順と締付トルク",
    top: "/enduser/registration_contents_list/manual",
    list: (tid) => "/enduser/registration_manual_list/" + tid,
    item: /^\/enduser\/manual_confirm_box\/(\d+)/,
  },
  data: {
    label: "サービス・データ", note: "諸元・調整値・規定量",
    top: MI("e"), list: (tid) => MI("e") + "/" + tid,
    item: /^\/enduser\/contents\/(\d+)\/detail/,
  },
  tech: {
    label: "技術情報（Service Information）", note: "メーカーの技術連絡・不具合対策",
    top: MI("f"), list: (tid) => MI("f") + "/" + tid,
    item: /^\/enduser\/contents\/(\d+)\/detail/,
  },
  stamp: {
    label: "車台番号・原動機型式の打刻位置", note: "打刻の場所の図解",
    top: MI("i"), list: (tid) => MI("i") + "/" + tid,
    item: /^\/enduser\/contents\/(\d+)\/detail/,
  },
  belt: {
    label: "タイミング・ベルト交換要領", note: "交換手順と合わせマーク",
    top: MI("j"), list: (tid) => MI("j") + "/" + tid,
    item: /^\/enduser\/contents\/(\d+)\/detail/,
  },
  fuel: {
    label: "燃料噴射装置 故障探究マニュアル", note: "噴射系の点検手順",
    top: MI("k"), list: (tid) => MI("k") + "/" + tid,
    item: /^\/enduser\/contents\/(\d+)\/detail/,
  },
};

/* メカノAIの持つメーカー記号 → FAINESのメーカー名。
   FAINES側の表記が変わっても拾えるよう、名前は「似ているものを選ぶ」形で突き合わせる。 */
const MAKER_JA = {
  isuzu: "いすゞ", hino: "日野", fuso: "ふそう", ud: "ＵＤトラックス",
  nissan: "ニッサン", toyota: "トヨタ", honda: "ホンダ（四輪）", mazda: "マツダ",
  suzuki: "スズキ（四輪）", daihatsu: "ダイハツ", subaru: "スバル", mitsubishi: "三菱",
};

/* 全角→半角、記号や括弧の中を落として比べやすくする */
function han(s) {
  return String(s || "").replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[　\s]+/g, " ").trim();
}
/* 括弧も含めてそのまま比べる(「ホンダ（四輪）」と「ホンダ（二輪）」を混ぜないため) */
function full(s) {
  return han(s).split(" ").join("").toUpperCase();
}
function bare(s) {
  return han(s).replace(/[（(][^）)]*[）)]/g, "").replace(/[［\[][^］\]]*[］\]]/g, "")
    .replace(/[^0-9A-Za-z぀-ヿ一-鿿]/g, "").toUpperCase();
}

/* ---------- ためておく ---------- */
async function cached(key, make) {
  const ref = admin.firestore().collection(COL).doc(key);
  try {
    const d = (await ref.get()).data();
    if (d && d.at && Date.now() - d.at < TTL && Array.isArray(d.rows)) return d.rows;
  } catch (e) { /* 取れなければ作り直す */ }
  const rows = await make();
  try { await ref.set({ at: Date.now(), rows: rows }, { merge: false }); } catch (e) { /* ためられなくても動く */ }
  return rows;
}

/* ---------- メーカーの一覧(名前とFAINESの中のID) ---------- */
async function makers(tenant, kind) {
  const K = KINDS[kind];
  return cached(kind + "__makers", async () => {
    const page = await core.lookAt(tenant, K.top, null, 10);
    const pre = K.list("").replace(/\/$/, "") + "/";
    const out = [], seen = {};
    (page.links || []).forEach((l) => {
      const h = String(l.href || "").split("?")[0];
      if (h.indexOf(pre) !== 0) return;
      const id = h.slice(pre.length);
      if (!/^\d+$/.test(id) || seen[id]) return;
      const name = String(l.text || "").trim();
      if (!name) return;
      seen[id] = 1; out.push({ id: id, name: name });
    });
    return out;
  });
}

/* ---------- その種類・そのメーカーの標題とURLの一覧 ---------- */
async function items(tenant, kind, makerId) {
  const K = KINDS[kind];
  return cached(kind + "__" + makerId, async () => {
    const out = [], seen = {};
    let path = K.list(makerId), guard = 0;
    while (path && guard++ < 14) {
      const page = await core.lookAt(tenant, path, null, 10);
      let next = "";
      (page.links || []).forEach((l) => {
        const href = String(l.href || "");
        const m = href.split("?")[0].match(K.item);
        if (m) {
          const title = String(l.text || "").trim();
          if (title && !seen[m[1]]) { seen[m[1]] = 1; out.push({ t: title, u: href.split("?")[0] }); }
          return;
        }
        // 「次 ›」のページ送り
        if (/[?&]page=\d+/.test(href) && /次|最終|›|»/.test(String(l.text || ""))) {
          const n = (href.match(/[?&]page=(\d+)/) || [, ""])[1];
          const cur = (path.match(/[?&]page=(\d+)/) || [, "0"])[1];
          if (n && Number(n) > Number(cur) && (!next || Number(n) < Number((next.match(/page=(\d+)/) || [, 9e9])[1]))) next = href;
        }
      });
      path = next ? next.replace(/&amp;/g, "&") : "";
    }
    return out;
  });
}

/* ---------- ページを文字で取る(行き先を調べるため) ---------- */
async function htmlOf(tenant, path) {
  const r = await core.fetchPath(tenant, path, null);
  const ct = r.res.headers.get("content-type") || "";
  if (!/text\/html|text\/plain/i.test(ct)) return { path: r.path, ct: ct, html: "", status: r.res.status };
  const t = await core.readText(r.res);
  return { path: r.path, ct: ct, html: t.text, status: r.res.status };
}
/* 相対リンクを絶対に直す */
function absUrl(href, basePath) {
  try { return new URL(href, "https://faines.jaspa.or.jp" + basePath).toString(); }
  catch (e) { return ""; }
}

/* ---------- 整備マニュアル: 確認画面の先にある「その型式の書目ページ」 ----------
   FAINESの整備マニュアルは manual_confirm_box(閲覧前の確認画面)を挟む作りで、
   その画面のボタンの行き先が、その型式の書目(目次)ページ。
   確認画面で止まると現場で使えないので、行き先まで調べて直接そこへ連れて行く。
   ※確認画面に書かれている約束(転載・改変・商業的利用は不可)は、アプリ側に文言として出す。 */
async function manualTarget(tenant, itemPath) {
  const rid = (String(itemPath).match(/manual_confirm_box\/(\d+)/) || [, ""])[1];
  if (!rid) return "";
  const rows = await cached("manualTo__" + rid, async () => {
    const g = await htmlOf(tenant, itemPath);
    const m = g.html.match(/window\.open\(\s*['"]([^'"]+)['"]/i);
    return m ? [m[1]] : [];
  });
  return (rows && rows[0]) || "";
}

/* ---------- ページの中のリンクを全部拾う(href と onclick の window.open の両方) ----------
   FAINESのマニュアルは href="" にして onclick で開く作りの所がある。 */
function linksIn(html, basePath) {
  const out = [], seen = {};
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < 4000) {
    const at = m[1];
    let href = (at.match(/(?:^|\s)href=["']([^"']*)["']/i) || [, ""])[1];
    const oc = at.match(/window\.open\(\s*['"]([^'"]+)['"]/i);
    if (oc) href = oc[1];
    if (!href || /^(javascript:|#|mailto:)/i.test(href)) continue;
    const u = absUrl(href, basePath);
    if (!u || u.indexOf("https://faines.jaspa.or.jp/enduser/") !== 0) continue;
    const t = m[2].replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
    if (!t || seen[u]) continue;
    seen[u] = 1; out.push({ t: t.slice(0, 70), u: u });
  }
  return out;
}

/* ---------- サービス・データ等: 「車両型式」の一覧から、この車の型式のページへ ----------
   開いた先は 左=型式の一覧 / 右=中身 の作りで、型式は利用者が覚えていない。
   ページと、その中の窓(frame/iframe)の行き先を2段までたどり、型式が同じリンクを探す。
   見つからなければ今まで通り一覧のページを開く(推測しない)。作りは大きく2通り(2026-12 本物で確認):
   ・新しい冊子(2015年版〜。いすゞ ギガ 2021 など): toc/frame.html → menu.html に data/kN.html(型式別主要諸元)。
     定期点検整備基準は同じ番号の data/tN.html(左の窓の切替で開く作り)。
   ・古い冊子(〜2014年版。日産 AD 2006〜2013 など): toc/frame2.htm → tochtml2.htm に「型式別主要諸元」の下に
     複数型式をまとめた1ページ([AD] CBE-VAY12 DBF-VY12 …)、「点検整備基準」の下に型式ごとのページ。
     1990年代の冊子は「点検整備基準」だけ。2015年版は新しい作りで href ="…" と書かれている。
   国産12社＋輸入車の166冊で確かめた(2026-12)。グレード・変速機・車名で分かれる型式や、排ガス記号だけ違う型式
   (同じ冊子に NA とターボで並んでいることが多い)は決められないので一覧のまま。 */
const HOST = "https://faines.jaspa.or.jp";
const kataKey = (s) => han(s).normalize("NFKC").toUpperCase().replace(/[^0-9A-Z]/g, "");
/* ページの中のリンクを書かれた順に(見出しの区切りを見るため)。href が javascript:/# の作りは onclick 等のページ名を拾う */
function kataLinks(html, basePath) {
  const out = [];
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) && out.length < 4000) {
    const at = m[1];
    // href ="…"(= の前に空白)や引用符なしの書き方もある(2015年版の冊子)
    const hm = at.match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i) || [];
    const href = (hm[1] || hm[2] || hm[3] || "").replace(/&amp;/g, "&");
    let p = href;
    if (!href || /^(javascript:|#)/i.test(href)) {
      const js = (at.match(/onclick\s*=\s*(["'])([\s\S]*?)\1/i) || [, , ""])[2] + " " + href;
      p = (js.match(/['"]([^'"\s]+\.(?:html?|php|jsp|pdf)(?:[?#][^'"]*)?)['"]/i) || js.match(/['"](\/enduser\/[^'"\s]+)['"]/) || [, ""])[1];
    }
    const u = p ? absUrl(p, basePath) : "";
    const t = m[2].replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
    // 長い文は語の切れ目で切る(型式の途中で切ると別の型式に見える: CYZ77S8J → CYZ77S8)
    if (u.indexOf(HOST + "/enduser/") === 0 && t) out.push({ t: t.length > 300 ? t.slice(0, 300).replace(/\s\S*$/, "") : t, u: u });
  }
  return out;
}
/* 次に見るページ(中の窓・window.open・location=)。ログイン/ログアウトには絶対に行かない */
function subPages(html, basePath) {
  const found = [];
  [/<i?frame\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]+)/gi, /window\.open\(\s*['"]([^'"]+)['"]/gi, /location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/gi]
    .forEach((re) => { let m; while ((m = re.exec(html))) found.push(m[1]); });
  const out = [];
  found.forEach((h) => {
    const u = absUrl(h, basePath);
    if (u.indexOf(HOST + "/enduser/") !== 0 || /\/user(\/|$|\?)|logout/i.test(u)) return;
    const p = u.slice(HOST.length);
    if (out.indexOf(p) < 0) out.push(p);
  });
  return out;
}
/* 見出し(型式別主要諸元／点検整備基準)の下にあるかを付ける。見出しの無い作りは s="" */
function tagKata(links) {
  const out = [];
  let sec = "";
  links.forEach((l) => {
    const head = !/[0-9A-Z]-[0-9A-Z]/i.test(l.t) && (/型式別主要諸元/.test(l.t) ? "spec" : /点検整備基準/.test(l.t) ? "ten" : "");
    if (head) { sec = head; if (head === "ten") out.push({ t: "点検整備基準", u: l.u, s: "tenHead" }); return; }
    out.push({ t: l.t, u: l.u, s: sec });
  });
  return out;
}
/* 型式が同じリンク。opt = { stamp: 車台番号の記号(VY12) }
   1) 型式がそのまま書かれている
   2) 無ければ、排ガス記号が同じで後ろ半分が車台番号の記号と同じもの(車検証 DBF-CVY12・車台番号 VY12 → DBF-VY12)。
      排ガス記号が違うもの(DBA-SH5 と CBA-SH5 は NA とターボ)・後ろ半分だけ同じものは別の車なので当てない。
   同じ型式のページが複数(変速機・グレード・教習車・AD と AD EXPERT など)なら、車検証からは決められないので
   { amb: true }(推測せず一覧を開く) */
function pickKata(links, kata, opt) {
  opt = opt || {};
  // 手で打った型式の全角・長音の「ー」・空白も区切りに
  const kn = han(kata).normalize("NFKC").toUpperCase().replace(/[\s\-‐‑‒–—―−ー－]+/g, "-");
  const want = kataKey(kn);
  if (want.length < 4) return null;
  const gas = kataKey(kn.split("-")[0]), ks = kataKey(kn.split("-").slice(1).join("")), sp = kataKey(opt.stamp);
  const rows = [];
  links.forEach((l) => {
    const s = han(l.t).normalize("NFKC").toUpperCase();
    const toks = s.match(/[0-9A-Z]{1,4}-[0-9A-Z]{3,}/g) || [s.trim().split(/[\s(]/)[0]];
    toks.forEach((tk) => rows.push({ u: l.u, lt: l.t, tk: tk, k: kataKey(tk), g: kataKey(tk.split("-")[0]), st: kataKey(tk.split("-").slice(1).join("")) }));
  });
  const one = (cands, exact) => {
    const us = cands.map((x) => x.u).filter((u, i, a) => a.indexOf(u) === i);
    if (us.length === 1) return { t: cands[0].tk, u: us[0], exact: exact };
    // 同じ型式のページが複数。FAINESの行の名前から型式を除いた残り(標準キャブ／ワイドキャブ)で利用者に選んでもらう。
    // 名前が空・重なる・多すぎるときは選べないので出さない(一覧のまま)
    const ch = us.map((u) => ({ u: u, w: choiceName(cands.find((x) => x.u === u).lt).split(" ").filter(Boolean) }));
    // どれにも付いている頭の語([フォワード] など)は落とす。落として空になる選択肢があれば残す(AD / AD EXPERT)
    while (ch.every((c) => c.w.length > 1 && c.w[0] === ch[0].w[0])) ch.forEach((c) => c.w.shift());
    ch.forEach((c) => { c.t = c.w.join(" ").slice(0, 24); delete c.w; });
    const ok = ch.length <= 4 && ch.every((c) => c.t) && new Set(ch.map((c) => c.t)).size === ch.length;
    return ok ? { amb: true, exact: exact, ch: ch } : { amb: true, exact: exact };
  };
  const ex = rows.filter((x) => x.k === want);
  if (ex.length) return one(ex, true);
  // 車台番号の記号が型式の頭だけ(トラック U-NRR32C の NRR32)なら、それと同じ短い型式(U-NRR32)は別の車
  if (sp.length < 3 || ks.indexOf(sp) === 0) return null;
  const near = rows.filter((x) => x.g === gas && x.st === sp);
  return near.length ? one(near, false) : null;
}
/* 「[フォワード] TKG-FRR90S1 ワイドキャブ」→「フォワード ワイドキャブ」(型式と括弧を除いた残り) */
function choiceName(t) {
  return han(t).normalize("NFKC").replace(/[0-9A-Z]{1,4}-[0-9A-Z]{3,}/gi, " ")
    .replace(/[()（）\[\]［］【】「」:：、,]/g, " ").replace(/\s+/g, " ").trim();
}
/* 型式別主要諸元のページと、定期点検整備基準のページ(決められなければ点検整備基準の一覧。
   同じ型式がキャブ等で分かれていれば tenCh に選択肢) */
function kataPick(links, q) {
  const tens = links.filter((l) => l.s === "ten");
  const main = pickKata(links.filter((l) => !l.s || l.s === "spec"), q.kata, q);
  // 点検整備基準しか無い冊子(1990年代)は、その型式の点検のページ
  if (!main && !links.some((l) => l.s === "spec")) {
    const t = pickKata(tens, q.kata, q);
    return t && !t.amb ? Object.assign(t, { ten: "" }) : t;
  }
  if (!main || main.amb) return main;
  let ten = "";
  if (/\/data\/k\d+\.html$/.test(main.u)) ten = main.u.replace(/\/data\/k(\d+)\.html$/, "/data/t$1.html");
  else {
    // 点検は主要諸元で当てた型式そのものの、1つに決まるページだけ(PDG→PKG・AD/AD EXPERT は点検整備基準の一覧)
    const head = links.find((l) => l.s === "tenHead");
    const t = pickKata(tens, main.t, q);
    ten = t && t.u && t.exact ? t.u : head ? head.u : "";
    if (t && t.exact && t.ch) return Object.assign(main, { ten: ten, tenCh: t.ch });
  }
  return Object.assign(main, { ten: ten });
}
/* 冊子の型式の一覧(標題とURLだけ)。ページと中の窓を2段までたどる */
async function kataMenuRaw(tenant, path) {
  let queue = [path], failed = false;
  const seen = {}, out = [];
  for (let depth = 0; depth < 2 && queue.length; depth++) {
    const pages = await Promise.all(queue.slice(0, 4).filter((p) => !seen[p] && (seen[p] = 1)).map((p) => htmlOf(tenant, p).catch((e) => { if (e && e.faines) throw e; return null; })));
    const next = [];
    for (const g of pages) {
      // 取れない・エラーの画面・ログイン画面は一時的な失敗
      if (!g || g.status >= 300 || /\/user\/login/.test(g.path)) { failed = true; continue; }
      if (!g.html) continue;
      tagKata(kataLinks(g.html, g.path)).forEach((l) => { if (out.length < 400) out.push(l); });
      subPages(g.html, g.path).forEach((p) => next.push(p));
    }
    queue = next;
  }
  // どこかが取れず型式も見つからないときは「無かった」を7日ためないよう投げる(左の一覧の窓だけ失敗した、など)
  if (failed && !out.length) throw new Error("ページを取れませんでした");
  return out;
}
/* 型式によらないので冊子ごとにためる。登録のログインが通っていない会社(noFetch)は、ためてある一覧だけ使い、
   FAINESには取りに行かない(fainesGo の自動ログインと同じ扱い。失敗を重ねるとFAINESのflood制御で入れなくなる) */
function kataMenu(tenant, path, noFetch) {
  return cached("katamenu3__" + String(path).replace(/[^0-9A-Za-z]/g, "_").slice(-120), () => noFetch
    ? Promise.reject(Object.assign(new Error("登録のFAINESのログインが通っていません"), { faines: true }))
    : kataMenuRaw(tenant, path));
}
async function kataTarget(tenant, path, q) {
  if (kataKey(q.kata).length < 4 || !path) return null;
  return kataPick(await kataMenu(tenant, path, !!q.loginBad), q);
}
/* 年ごとの冊子から、どの冊子をどう開くか。{ i: 冊子の番号(-1 は一覧のまま), list: その冊子の一覧を開く }
   型式そのものが載っている冊子のうち年式に近い順で最初のもの(無ければ車台番号の記号で当てた冊子)。
   ただし同じ型式がどれかの冊子でグレード・変速機などに分かれていれば、1ページしか無い冊子でもページには行かない。
   年ごとの冊子はその年に足されたグレードだけのことがある(本物の BRZ DBA-ZC6: 2013年版は RA だけの1ページ、
   2014・2015年版はグレード・変速機で6〜7ページ) */
function bestKata(ks) {
  let i = ks.findIndex((k) => k && k.exact);
  const tier = i >= 0 ? ks.filter((k) => k && k.exact) : ks.filter(Boolean);
  if (i < 0) i = ks.findIndex(Boolean);
  return { i: i, list: tier.some((k) => k.amb) };
}
/* 時間切れは読めなかったのと同じに投げる(null の「載っていない」と分ける) */
function within(p, ms) {
  let t;
  return Promise.race([p, new Promise((r, j) => { t = setTimeout(() => j(new Error("時間切れ")), ms); })]).finally(() => clearTimeout(t));
}
/* 上位5冊を見る。全体で ms まで。ks[i] が ranked[i] の結果。型式が1ページに決まった冊子があっても、
   ほかの年の冊子で分かれていないか全部見る(bestKata)。分かれている冊子があれば一覧に決まるので、そこで読むのをやめる。
   1) peek: ためてある一覧だけ見る(FAINESに行かない)
   2) ためてない冊子は1冊ずつ読み、1冊読めたら(=ログインが済んだら)残りはまとめて読む。
      ログイン前に並べて読むと同時に何回もログインしに行く(sessionFor はまとめない)。1冊ずつだと古い冊子のトラックで8秒を超えた
   時間切れ・読めない冊子・ログインできない(e.faines)ときは ks.cut を立てる(読めなかった冊子で分かれているかもしれないので、
   ページには行かず一覧)。ログインできないときは残りを読まない(失敗を重ねるとFAINESのflood制御で入れなくなる) */
async function scanBooks(ranked, look, ms, peek) {
  const top = ranked.slice(0, 5), end = Date.now() + ms, ks = top.map(() => null);
  const split = () => ks.some((k) => k && k.exact && k.amb);
  let todo = top.map((x, i) => i);
  if (peek) {
    const got = await Promise.all(top.map((x) => peek(x).then((k) => ({ k: k }), () => null)));
    todo = todo.filter((i) => { if (got[i]) ks[i] = got[i].k; return !got[i]; });
  }
  let alone = true;
  while (todo.length && !split()) {
    const left = end - Date.now();
    if (left <= 0) { ks.cut = true; break; }
    const now = todo.splice(0, alone ? 1 : todo.length);
    try {
      await within(Promise.all(now.map((i) => Promise.resolve(look(top[i])).then((k) => { ks[i] = k; }))), left);
      alone = false;
    } catch (e) { ks.cut = true; if (e && e.faines) break; }
  }
  return ks;
}

/* ---------- FAINESが並べているメーカー名から、この車のメーカーを選ぶ ----------
   bare()は括弧の中を落とすので「ホンダ（四輪）」と「ホンダ（二輪）」が同じになる。
   それでFAINESの並びで先に来た方が当たり、四輪の車にバイクの整備情報が出ていた。
   括弧ごとそのまま一致を最優先にし、二輪は二輪を選んだときだけ当てる。 */
const BIKE = /二輪|バイク|モーターサイクル|発動機/;
function pickMaker(mk, jaWant) {
  const target = bare(jaWant);
  if (!target) return null;
  const ok = (x) => BIKE.test(jaWant) || !BIKE.test(x.name);
  return mk.find((x) => full(x.name) === full(jaWant))
    || mk.find((x) => ok(x) && bare(x.name) === target)
    || mk.find((x) => ok(x) && bare(x.name).indexOf(target) === 0)
    || mk.find((x) => ok(x) && target.indexOf(bare(x.name)) === 0)
    || null;
}

/* ---------- 書目(編)の一覧、または「中を探せる目次」の在り処 ----------
   表紙に書目が並んでいればそれを返す。表紙が1本だけなら、その先が目次。 */
async function bookParts(tenant, targetPath) {
  const id = (String(targetPath).match(/contents\/(\d+)/) || [, ""])[1];
  const rid = (String(targetPath).match(/[?&]rid=(\d+)/) || [, "0"])[1];
  if (!id) return { parts: [], toc: "" };
  const rows = await cached("book2__" + id + "__" + rid, async () => {
    const g = await htmlOf(tenant, targetPath);
    if (!g.html) return [];
    let ls = linksIn(g.html, g.path);
    let toc = "";
    if (ls.length === 1) {
      // 表紙 → その先(目次)を見る
      const nextPath = ls[0].u.replace("https://faines.jaspa.or.jp", "");
      const g2 = await htmlOf(tenant, nextPath);
      const ls2 = linksIn(g2.html, g2.path);
      if (ls2.length > 60) { toc = g2.path; ls = []; }     // 全章の目次(いすゞ型)
      else ls = ls2;
    } else if (ls.length > 60) { toc = g.path; ls = []; }
    return [{ parts: ls.slice(0, 60), toc: toc }];
  });
  return (rows && rows[0]) || { parts: [], toc: "" };
}

/* ---------- 目次を「見出し＋節へのリンク」に開く ----------
   <h5>リヤアクスルシャフト</h5> の下に <h6><a onclick="window.open('./frame.html#si_452379')">取り外し</a></h6>
   という作りなので、見出しを積み上げて「リヤアクスルシャフト 取り外し」の形にする。 */
async function manualToc(tenant, tocPath) {
  const kkey = "toc__" + tocPath.replace(/[^0-9A-Za-z]/g, "_").slice(-180);
  return cached(kkey, async () => {
    const g = await htmlOf(tenant, tocPath);
    if (!g.html) return [];
    const out = [], stack = [];
    const re = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
    let m;
    while ((m = re.exec(g.html)) && out.length < 6000) {
      const lv = Number(m[1]), inner = m[2];
      const oc = inner.match(/window\.open\(\s*['"]([^'"]+)['"]/i);
      const label = inner.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
      if (!label) continue;
      if (oc) {
        const u = absUrl(oc[1], g.path);
        if (!u || u.indexOf("https://faines.jaspa.or.jp/enduser/") !== 0) continue;
        const head = stack.filter(Boolean).slice(-2).join(" ");
        out.push({ t: (head ? head + " " + label : label).slice(0, 70), u: u });
      } else {
        stack[lv] = label; for (let k = lv + 1; k < 7; k++) stack[k] = "";
      }
    }
    return out;
  });
}

/* 探すときの言葉の揺れをならす(リヤ/リア、全角半角、中黒・長音) */
function normQ(s) {
  return han(s).replace(/[\s・ー－\-]/g, "").replace(/リヤ/g, "リア").toUpperCase();
}
/* 目次の中を言葉で探す。返すのは見出しとURLだけ。 */
async function searchInManual(tenant, targetPath, q) {
  const bp = await bookParts(tenant, targetPath);
  if (!bp.toc) return { ok: true, searchable: false, hits: [] };
  const toc = await manualToc(tenant, bp.toc);
  const toks = String(q || "").split(/[\s　]+/).filter(Boolean).map(normQ).filter(Boolean);
  if (!toks.length) return { ok: true, searchable: true, total: toc.length, hits: [] };
  const all = toc.map((x) => ({ x: x, n: normQ(x.t) }));
  let hit = all.filter((o) => toks.every((t) => o.n.indexOf(t) >= 0));
  if (!hit.length) {
    const longest = toks.slice().sort((a, b) => b.length - a.length)[0];
    hit = all.filter((o) => o.n.indexOf(longest) >= 0);
  }
  return { ok: true, searchable: true, total: toc.length, hits: hit.slice(0, 25).map((o) => ({ title: o.x.t, url: o.x.u })) };
}

/* ---------- 標題がこの車にどれだけ合うか ---------- */
/* 車種名を1つずつに分ける。
   メカノAIの車種名は「ダイハツ タント」「トヨタ ノア/ヴォクシー」の形、FAINESの標題の車種欄は
   「タント」「ムーヴ／ムーヴカスタム」「ウィザード他」の形。頭のメーカー名を落とさないと一度も一致せず、
   車台番号の頭の2文字(ダイハツは全部LA)だけで当たり扱いになり、まったく違う車が出ていた。 */
const MAKER_WORD = /^(トヨタ|レクサス|日産|ニッサン|ホンダ|マツダ|スバル|スズキ|ダイハツ|三菱ふそう|三菱|いすゞ|イスズ|日野|ふそう|UDトラックス|光岡)\s*/;
function namesOf(s) {
  return han(s).replace(MAKER_WORD, "").split(/[\/／・、,]/)
    .map((x) => bare(x.replace(/他\s*$/, ""))).filter(Boolean);
}
function scoreOf(title, v) {
  const t = han(title);
  const tU = t.toUpperCase().replace(/\s/g, "");
  let s = 0, why = [], id = 0;   // id = 車種か型式で「この車だ」と言える当たりの数

  // 標題は「メーカー　車種：…」または「メーカー　車種［…］」
  const m = t.match(/^\s*\S+[\s]+([^：:［\[]+)/);
  const cars = namesOf(m ? m[1] : ""), mods = namesOf(v.model);
  let car = 0;   // 2=車種が同じ 1=片方がもう片方を含む(ハイゼット と ハイゼットカーゴ など)
  mods.forEach((a) => cars.forEach((b) => {
    if (a === b) car = 2;
    else if (car < 1 && (a.indexOf(b) >= 0 || b.indexOf(a) >= 0)) car = 1;
  }));
  if (car === 2) { s += 50; why.push("車種一致"); id++; }
  else if (car === 1) { s += 28; why.push("車種がほぼ一致"); id++; }

  // 打刻の記号(例 NKR85)と型式(例 TKG-NKR85AN)
  const stamp = String(v.stamp || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  const alpha = (stamp.match(/^[A-Z]+/) || [""])[0];
  const kata = String(v.kata || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (stamp && tU.indexOf(stamp) >= 0) { s += 45; why.push("型式記号一致"); id++; }
  else if (alpha && alpha.length >= 2 && new RegExp("(^|[^A-Z])" + alpha + "([^A-Z]|$|\\*)").test(tU)) { s += 22; why.push("型式系統一致"); if (alpha.length >= 3) id++; }   // 2文字(LA・MK・DA・JF…)はメーカー内のほぼ全車種に付くので、それだけで「この車」と言わない
  if (kata && kata.length >= 4 && tU.indexOf(kata) >= 0) { s += 10; id++; }
  if (v.gas && tU.indexOf(String(v.gas).toUpperCase()) >= 0) { s += 10; why.push("排ガス記号一致"); }

  // 年式。標題に入っている年の中で「車より新しくない一番近いもの」を上に。
  const ys = (t.match(/(?:19|20)\d{2}/g) || []).map(Number);
  if (v.year && ys.length) {
    const from = Math.min.apply(null, ys), to = Math.max.apply(null, ys);
    if (v.year >= from && v.year <= to) { s += 30; why.push("年式が範囲内"); }
    else if (from <= v.year) { s += Math.max(0, 24 - (v.year - from) * 2); }
    else { s -= Math.min(40, (from - v.year) * 6); why.push("車より新しい年式"); }
  }
  return { s: s, why: why, id: id, car: car };
}

/* 一覧の標題に点を付けて上位を返す(通信しないので試験できる) */
function rank(list, q) {
  let ranked = list.map((it) => {
    const r = scoreOf(it.t, q);
    return { title: it.t, path: it.u, url: "https://faines.jaspa.or.jp" + it.u, score: r.s, why: r.why, id: r.id, car: r.car };
  }).filter((x) => x.score >= 30 && x.id > 0);   // 年式が合うだけの標題は候補にしない(車種か型式で当たっていること)
  // 車種名がそのまま同じ標題があるなら、名前が似ているだけの別の車(ムーヴ と ムーヴキャンバス)は出さない
  if (ranked.some((x) => x.car === 2)) ranked = ranked.filter((x) => x.car === 2);
  return ranked.sort((a, b) => b.score - a.score).slice(0, 5);
}

/* ---------- 本体 ----------
   q = { makerKey, model, kata, stamp, gas, year, kinds:[...] }
   返すのは標題とURLだけ。 */
async function find(tenant, q) {
  const want = (Array.isArray(q.kinds) && q.kinds.length ? q.kinds : ["manual", "data"]).filter((k) => KINDS[k]);
  const key = String(q.makerKey || "").toLowerCase();
  // 利用者が選んだメーカー名(覚えてある)が最優先。次にメカノAIのメーカー記号。
  const jaWant = String(q.makerName || "").trim() || MAKER_JA[key] || "";
  const out = [];
  for (const kind of want.slice(0, 6)) {
    const K = KINDS[kind];
    const row = { kind: kind, label: K.label, note: K.note, hits: [] };
    try {
      const mk = await makers(tenant, kind);
      let hit = null;
      if (jaWant) hit = pickMaker(mk, jaWant);
      if (!hit) {
        // 推測せず、FAINESが並べているメーカー名をそのまま候補として返す
        row.needMaker = true;
        row.topUrl = "https://faines.jaspa.or.jp" + K.top;
        row.makers = mk.map((x) => x.name);
        out.push(row); continue;
      }
      row.makerName = hit.name;
      row.listUrl = "https://faines.jaspa.or.jp" + K.list(hit.id);
      const list = await items(tenant, kind, hit.id);
      row.total = list.length;
      const ranked = rank(list, q);
      if (kind === "manual" && ranked.length) {
        // 確認画面で止めず、その型式の書目ページまで行き先を調べる(上位3件ぶん)
        await Promise.all(ranked.slice(0, 3).map(async (x) => {
          try {
            const to = await manualTarget(tenant, x.path);
            if (to) { x.confirmUrl = x.url; x.url = absUrl(to, x.path) || x.url; }
          } catch (e) { /* 調べられなければ確認画面のまま */ }
        }));
        // いちばん近い候補は、中の「編」も並べる(シャシ→リアアクスル等へ1タップで入れる)
        try {
          if (ranked[0].confirmUrl) {
            const pp = ranked[0].url.replace("https://faines.jaspa.or.jp", "");
            const bp = await bookParts(tenant, pp);
            ranked[0].parts = bp.parts || [];
            // 全章の目次がある作り(いすゞ型)なら、中を言葉で探せる
            if (bp.toc) { ranked[0].canSearch = true; ranked[0].searchPath = pp; }
          }
        } catch (e) { /* 無くても困らない */ }
        row.notice = "FAINESの整備マニュアルは各メーカーの著作物です。転載・改変・商業的な利用はできません。";
      }
      // サービス・データは、いちばん近い候補を「この車の型式を選んだ先」で開く
      // 上位の冊子から、この車の型式が載っているものを先頭に出す(載っていない年の冊子を開くと一覧で止まるため)
      // 技術情報・燃料噴射・打刻位置・タイミングベルトには型式の一覧が無い(2026-12 本物で確認)ので読みに行かない
      if (kind === "data" && ranked.length && q.kata) {
        const ks = await scanBooks(ranked, (x) => kataTarget(tenant, x.path, q), 8000,
          (x) => kataTarget(tenant, x.path, Object.assign({}, q, { loginBad: true })));
        const b = bestKata(ks);
        if (b.i >= 0) {
          const x = ranked[b.i], k = ks[b.i];
          if (!b.list && !ks.cut) { x.kataList = x.url; x.url = k.u; x.kataName = k.t; if (k.ten) x.kataTen = k.ten; if (k.tenCh) x.kataTenCh = k.tenCh; }
          if (b.i > 0) { ranked.splice(b.i, 1); ranked.unshift(x); }
        }
      }
      row.hits = ranked;
    } catch (e) {
      row.error = (e && e.message) || String(e);
    }
    out.push(row);
  }
  return { ok: true, results: out };
}

module.exports = { KINDS: KINDS, MAKER_JA: MAKER_JA, find: find, makers: makers, items: items, scoreOf: scoreOf, rank: rank, searchInManual: searchInManual, pickMaker: pickMaker,
  kataLinks: kataLinks, subPages: subPages, pickKata: pickKata, bestKata: bestKata, tagKata: tagKata, kataPick: kataPick, kataMenuRaw: kataMenuRaw, scanBooks: scanBooks };
