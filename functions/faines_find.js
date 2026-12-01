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

/* ---------- 標題がこの車にどれだけ合うか ---------- */
function scoreOf(title, v) {
  const t = han(title);
  const tU = t.toUpperCase().replace(/\s/g, "");
  let s = 0, why = [];

  // 標題は「メーカー　車種：…」または「メーカー　車種［…］」
  const m = t.match(/^\s*\S+[\s]+([^：:［\[]+)/);
  const carPart = m ? m[1] : "";
  const carB = bare(carPart);
  const modelB = bare(v.model);
  if (modelB && carB) {
    if (carB === modelB) { s += 50; why.push("車種一致"); }
    else if (carB.indexOf(modelB) === 0 || modelB.indexOf(carB) === 0) { s += 28; why.push("車種がほぼ一致"); }
    else if (carB.indexOf(modelB) >= 0) { s += 14; }
  }

  // 打刻の記号(例 NKR85)と型式(例 TKG-NKR85AN)
  const stamp = String(v.stamp || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  const alpha = (stamp.match(/^[A-Z]+/) || [""])[0];
  const kata = String(v.kata || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (stamp && tU.indexOf(stamp) >= 0) { s += 45; why.push("型式記号一致"); }
  else if (alpha && alpha.length >= 2 && new RegExp("(^|[^A-Z])" + alpha + "([^A-Z]|$|\\*)").test(tU)) { s += 22; why.push("型式系統一致"); }
  if (kata && kata.length >= 4 && tU.indexOf(kata) >= 0) s += 10;
  if (v.gas && tU.indexOf(String(v.gas).toUpperCase()) >= 0) { s += 10; why.push("排ガス記号一致"); }

  // 年式。標題に入っている年の中で「車より新しくない一番近いもの」を上に。
  const ys = (t.match(/(?:19|20)\d{2}/g) || []).map(Number);
  if (v.year && ys.length) {
    const from = Math.min.apply(null, ys), to = Math.max.apply(null, ys);
    if (v.year >= from && v.year <= to) { s += 30; why.push("年式が範囲内"); }
    else if (from <= v.year) { s += Math.max(0, 24 - (v.year - from) * 2); }
    else { s -= Math.min(40, (from - v.year) * 6); why.push("車より新しい年式"); }
  }
  return { s: s, why: why };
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
      if (jaWant) {
        const target = bare(jaWant);
        hit = mk.find((x) => bare(x.name) === target)
          || mk.find((x) => bare(x.name).indexOf(target) === 0)
          || mk.find((x) => target.indexOf(bare(x.name)) === 0);
      }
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
      const ranked = list.map((it) => {
        const r = scoreOf(it.t, q);
        return { title: it.t, url: "https://faines.jaspa.or.jp" + it.u, score: r.s, why: r.why };
      }).filter((x) => x.score >= 30).sort((a, b) => b.score - a.score).slice(0, 5);
      row.hits = ranked;
    } catch (e) {
      row.error = (e && e.message) || String(e);
    }
    out.push(row);
  }
  return { ok: true, results: out };
}

module.exports = { KINDS: KINDS, MAKER_JA: MAKER_JA, find: find, makers: makers, items: items, scoreOf: scoreOf };
