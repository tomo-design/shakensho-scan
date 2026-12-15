/*! メカノAI © 2026 Cablueie. 車検証QRの読み取り。アプリ(index.html)・新しい画面(v2.html)・問診ページ(monshin.html)で共用する */
/* =========================================================
   区切りは "/"。仕様書:
     普通車 … 国交省「二次元コード項目定義」(2023.1版)。コード2は2個、コード3は3個に分割して印字(どこで切れるかは決まっていない)
     軽自動車 … 軽自動車検査協会「各帳票に表示する二次元コードの仕様書」(2024.3.8改訂)。分割なし。先頭に "K/" が付き、バージョンが2桁
   [コード2] バージョン / 登録番号(全角) / 標板コード / 車台番号 / 原動機型式 / 帳票種別
   [コード3] バージョン / 打刻位置 / 型式指定番号類別区分番号 / 満了日(YYMMDD) / 初度登録(YYMM) / 型式 / 軸重×4 /
             騒音規制 / 近接排気騒音 / 駆動方式 / オパシ / NOxPMモード / NOx / PM / 保安基準適用日 / 燃料コード
             (軽は保安基準適用日が無く、最後に予備が付く)
   [軽コード1] バージョン / 輸出整理番号 / 車両番号 / 車台番号 / 型式指定番号類別区分番号 (紙の車検証・記録事項だけ)
   満了日は、電子車検証の券面では必ず 999999(未設定)。実際の日付が入るのは閲覧アプリと記録事項だけ。

   ★値は「仕様の形にぴったり合った並び」からだけ取る。以前は、それらしい並びを点数で選んでいたため、
     5個のうち途中までしか読めていない時に別のQRのかけらをつなぎ、型式指定番号や満了日が車台番号に入っていた。
     合わないうちは「まだ読めていない」とし、次のQRを待つ。
   ========================================================= */
// 各項目の形(前後の空白を除いた後)。[正規表現, 最大の長さ]。最後の項目は途中で切れていることがあるので、長さだけを見る
// ナンバーは全角だけ(空白は一時抹消など)。半角の英数字が混ざるのは、文字化けした時か、途中で切れた所に別のQRがつながった時。後者は認めない
const QR_PLATE = [/^(?:[^\x21-\x7e]*|.*[\u0080-\u00ff\uFFFD\uFF61-\uFF9F].*)$/, 24];
const QR_VIN = [/^[A-Z0-9\[\]\-]{3,23}$/i, 23], QR_KATA = [/^\d{0,10}$/, 10], QR_AX = [/^(?:-|\d{4})?$/, 4], QR_FLAG = [/^[A-Z0-9\-]?$/, 1], QR_FUEL = [/^(?:\d\d|--?)$/, 2];
const QR_CODES = {
  2: [[/^2?\d$/, 2], QR_PLATE, QR_FLAG, QR_VIN, [/^[A-Z0-9\[\]\-*. ]{0,24}$/i, 24], [/^\d$/, 1]],
  3: [[/^3?\d$/, 2], [/^[A-Z0-9\-]{0,3}$/, 3], QR_KATA, [/^\d{6}$/, 6], [/^\d{4}$/, 4], [/^[A-Z0-9\-*. ]{0,20}$/i, 20], QR_AX, QR_AX, QR_AX, QR_AX,
      [/^(?:-|\d\d)?$/, 2], [/^(?:-|\d{3})?$/, 3], QR_FLAG, QR_FLAG, QR_FLAG, [/^(?:-|[\d.]{4})?$/, 4], [/^(?:-|[\d.]{5})?$/, 5], [/^\d{6}$/, 6], QR_FUEL],
  1: [[/^0\d$/, 2], [/^[A-Z0-9\-]{0,16}$/i, 16], QR_PLATE, QR_VIN, QR_KATA],
};
QR_CODES.K3 = QR_CODES[3].slice(0, 17).concat([QR_FUEL, [/^\d{0,3}$/, 3]]);
/* つないだ文字列が、コードkindの先頭からの並びとして正しければ項目の配列、違えば null */
function qrFields(kind, str) {
  const kei = /^K\//.test(str), G = kei && QR_CODES["K" + kind] || QR_CODES[kind], f = str.replace(/^K\//, "").split("/").map(s => s.trim());
  if (f.length < 2 || f.length > G.length || kei !== /^\d\d$/.test(f[0])) return null;
  const n = f.length - 1;
  for (let i = 0; i < n; i++) if (!G[i][0].test(f[i])) return null;
  return [...f[n]].reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 2 : 1), 0) <= G[n][1] ? f : null;
}
/* 読めたQRを、順番に関係なくつないで読む。戻り値は { 2:[項目の配列…], 3:[…], 1:[…] }(項目は "/" で閉じていて確かなものだけ) */
function readCodes(list) {
  const F = [...new Set(list)], out = { 1: [], 2: [], 3: [] };
  for (const kind of [1, 2, 3]) {
    const walk = (str, used) => {
      const f = qrFields(kind, str);
      if (!f) return;
      // つないだものは、つなぎ目の先まで形が合って初めて信用する(コード2=帳票種別まで、コード3=軸重まで)
      const full = kind === 1 ? f.length === 5 : f.length >= (kind === 2 ? 6 : 8);
      if (full || (used.length === 1 && kind !== 1)) out[kind].push({ full, f: kind === 1 ? f : f.slice(0, -1) });
      if (used.length < 4) F.forEach((t, i) => { if (!used.includes(i)) walk(str + t, used.concat(i)); });
    };
    F.forEach((t, i) => walk(t, [i]));
  }
  return out;
}
/* 読めたQRの状況(進捗表示用): 何個読めて、どのコードが読めたか */
function qrStatus(payloadSet) {
  const c = readCodes(payloadSet);
  return { n: new Set(payloadSet).size, kinds: [2, 3].filter(k => c[k].some(x => x.full)) };
}

const zen2han = s => s.replace(/[Ａ-Ｚａ-ｚ０-９]/g,
  c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/　/g, " ");

/* フィラー(埋め草)判定: 車検証二次元コードは非該当フィールドを 9999… / 0000… / **** 等で埋める。
   同一文字の連続(長さ4以上)は「未設定」とみなし、正しい値の位置に誤って固定されるのを防ぐ */
function isFiller(v) {
  if (!v) return true;
  const t = String(v).replace(/[\s\-\[\]]/g, "");
  if (t.length < 4) return false;
  return /^(.)\1+$/.test(t) || /^\*+$/.test(t);   // 9999999 / 0000000 / AAAAA / ***** など
}
/* 登録番号(ナンバー)の妥当性: 地名(漢字/かな)＋分類番号＋かな＋一連番号。数字のみ/記号のみは不可 */
function isValidPlate(v) {
  if (!v) return false;
  const t = String(v).trim();
  if (!t) return false;
  if (/^[\d\s\-ー－]+$/.test(t)) return false;          // 数字(と区切り)だけはナンバーではない
  return /[぀-ヿ゠-ヿ㐀-鿿一-龠]/.test(t);              // 地名(漢字)またはかなを含むこと
}

function parseYYMMDD(s) {
  if (!s || !/^\d{6}$/.test(s) || s === "999999") return null;
  const yy = +s.slice(0, 2), mm = +s.slice(2, 4), dd = +s.slice(4, 6);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  const year = 2000 + yy; // 電子車検証制度上、有効期限が19xxはあり得ない
  return new Date(year, mm - 1, dd);
}
function parseYYMM(s) {
  if (!s || !/^\d{4}$/.test(s) || s === "9999") return null;
  const yy = +s.slice(0, 2), mm = +s.slice(2, 4);
  if (mm < 1 || mm > 12) return null;
  const now = new Date();
  // 下2桁の世紀補完: 今年+1より先なら19xx (旧車対応)
  const year = (2000 + yy <= now.getFullYear() + 1) ? 2000 + yy : 1900 + yy;
  return { year, month: mm };
}
const fmtDate = d => d ? `${d.getFullYear()}/${String(d.getMonth()+1).padStart(2,"0")}/${String(d.getDate()).padStart(2,"0")}` : null;
/* 指定・類別の表示整形: 現行=9桁(5-4)/旧=7桁(5-2)/大型・特装・輸入=記載なし(空) */
function formatKata(k) {
  if (!k) return null;
  const s = String(k).replace(/[^0-9]/g, "");
  if (!s) return null;
  if (s.length >= 8) return s.slice(0, s.length - 4) + "-" + s.slice(s.length - 4); // 型式指定番号-類別区分番号(4桁)
  if (s.length >= 6) return s.slice(0, s.length - 2) + "-" + s.slice(s.length - 2); // 旧車: 類別2桁
  return s;
}

/* 形の分からないQR(仕様にない版など)からの推測。"/" で両側が閉じた項目だけを見る(端の項目は途中で切れている) */
function guessFields(list) {
  const g = {};
  for (const p of list) {
    const f = p.split("/").slice(1, -1).map(s => zen2han(s).toUpperCase().trim());
    f.forEach((u, i) => {
      if (!g.vin && /^(?=\d*[A-Z])[A-Z0-9]{2,8}-\d{5,8}$/.test(u)) {
        g.vin = u;
        if (/^(?=\d*[A-Z])[A-Z0-9\-]{2,24}$/.test(f[i + 1] || "")) g.engine = f[i + 1];   // 原動機型式は車台番号のすぐ次
      } else if (!g.type && /^[0-9A-Z]{2,4}-[A-Z][A-Z0-9]{2,8}$/.test(u)) g.type = u;        // 排ガス記号-車種記号
    });
  }
  return g;
}

function parsePayloads(payloadSet) {
  const list = [...payloadSet], c = readCodes(list), code = s => zen2han(s).toUpperCase();
  // いちばん先まで形が合った並びの値を採る。そこで値が割れたら(2台分の車検証が混ざった等)、決めずに空のままにする
  const pick = (srcs, ok) => {
    const byLen = {};
    srcs.forEach(([k, i]) => c[k].forEach(x => { const v = x.f.length > i && ok(x.f[i]); if (v) (byLen[x.f.length] = byLen[x.f.length] || new Set()).add(v); }));
    const top = byLen[Math.max(...Object.keys(byLen))];
    return top && top.size === 1 ? [...top][0] : null;
  };
  const plateOf = s => { const t = s.replace(/[　 ]+/g, " ").trim(); return isValidPlate(t) && !/[\uFFFD\uFF61-\uFF9F]/.test(t) ? t : null; };   // 半角カナ・欠け文字=文字化け
  const s = {
    vin: pick([[2, 3], [1, 3]], v => isFiller(v) ? null : code(v)),
    engine: pick([[2, 4]], v => /^[A-Z0-9\[\]][A-Z0-9\[\]\-*. ]+$/.test(code(v)) && !isFiller(v) ? code(v) : null),
    plate: pick([[2, 1], [1, 2]], plateOf),
    kataShitei: pick([[3, 2], [1, 4]], v => /^\d{5,10}$/.test(v) && !isFiller(v) ? v : null),
    expiry: parseYYMMDD(pick([[3, 3]], v => parseYYMMDD(v) && v)),
    firstReg: parseYYMM(pick([[3, 4]], v => parseYYMM(v) && v)),
    type: pick([[3, 5]], v => /^[A-Z0-9]/.test(code(v)) ? code(v) : null),
  };
  const code2 = c[2].some(x => x.full), code3 = c[3].some(x => x.full);   // コードを実際に読み切った印(OCR・AIの推測値と区別する)
  const g = guessFields(list), vin = s.vin || (!code2 && g.vin) || null;
  // 型式が読めていない間は、車台番号の前半(例 MK21S-149973 → MK21S)を仮に出す
  const vinPref = vin ? (vin.match(/^([A-Z0-9]{2,8})-\d{3,8}$/) || [])[1] : null;
  return {
    ...s, vin, type: s.type || (!code3 && g.type) || vinPref || null, engine: s.engine || (!code2 && g.engine) || null, code2, code3,
    // 二次元コードの項目位置から直接取れた値＝確かな値。推測より優先する
    sure: Object.fromEntries(Object.entries(s).map(([k, v]) => [k, !!v])),
    raw: [...new Set(list.flatMap(p => p.split("/").map(f => f.trim()).filter(Boolean)))],
  };
}

if (typeof module !== "undefined") module.exports = { parsePayloads, qrStatus, readCodes };
