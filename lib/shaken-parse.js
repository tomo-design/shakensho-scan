/*! メカノAI © 2026 Cablueie. 車検証QRの読み取り(新しい画面 v2 用)。
   shortcut: app.js 473-731行の写し。今のアプリを変えないため二重に持つ。v2 に切り替えたら app.js 側をこれに寄せる */
/* =========================================================
   QRパーサ — 国交省「二次元コード項目定義」(2023.1版)準拠
   区切り: "/"。二次元コード2(=2分割), 3(=3分割)。
   [二次元コード2] 1:バージョン 2:登録番号(全角) 3:標板コード
                   4:車台番号 5:原動機型式 6:帳票種別
   [二次元コード3] 1:バージョン 2:打刻位置 3:型式指定番号類別区分番号
                   4:有効期間満了日(YYMMDD/999999) 5:初度登録年月(YYMM/9999)
                   6:型式 7-10:軸重 11:騒音規制 12:近接排気騒音
                   13:駆動方式 14:オパシ 15:NOxPMモード 16:NOx 17:PM
                   18:保安基準適用年月日 19:燃料コード
   物理QRは分割印字のため、読取順に連結して再構成する。
   ========================================================= */

function reconstructCodes(payloadList) {
  // 各payloadが "数字/" で始まれば新コードの先頭、そうでなければ直前の続き
  const codes = [];
  for (const p of payloadList) {
    if (/^\d\//.test(p) || codes.length === 0) codes.push(p);
    else codes[codes.length - 1] += p;
  }
  // 連結順が逆だった場合の救済: フィールド数が合わなければ結合順を変えた候補も返す
  return codes;
}

/* ===== 分割QRの組み立て(読み取った順序に頼らない) =====
   車検証の二次元コード2は2個、コード3は3個に分割して印字されている(横に4〜5個並ぶ)。
   従来は「読み取った順に連結」していたため、読む順番が前後したり、別のコードの断片が間に入ると
   組み立てが壊れたまま直らず、必要な項目が揃わずにいつまでも読み取りが終わらなかった。
   → 読めた断片の「すべての並べ方・組み合わせ」を試し、コードとして正しい構造になるものを選んで組み立てる。
   構造が確認できる分だけ採用し、確認できない断片は従来どおり読み取り順で連結する(従来より悪くならない)。 */
function scoreCode(str) {
  const f = String(str).split("/").map(s => s.trim());
  if (f.length < 5 || !/^\d$/.test(f[0])) return null;
  if (f.length > 20) return null;                                // 項目が多すぎる=別のコードの断片が余計に付いている
  if (f.length >= 17) {                                          // 二次元コード3(19項目。最後の断片が欠けて17〜18項目でも可): 満了日・初度登録が決まった形か
    if (!/^\d{6}$/.test(f[3]) || !/^\d{4}$/.test(f[4])) return null;
    let sc = 6;
    if (f[3] === "999999" || parseYYMMDD(f[3])) sc += 2;
    if (f[4] === "9999" || parseYYMM(f[4])) sc += 2;
    if (!f[2] || /^\d{5,10}$/.test(f[2]) || isFiller(f[2])) sc += 1;
    if (/^(?:[0-9A-Z]{2,4}-)?[A-Z][A-Z0-9]{2,11}$/.test(zen2han(f[5] || "").toUpperCase())) sc += 3;   // 型式の形(例 2RG-NKR85AN)
    if (/^\d{2}$/.test(f[f.length - 1])) sc += 2;                                                       // 最後の項目=燃料コード(2桁)
    if (f.length === 19) sc += 1;
    return { kind: 3, score: sc };
  }
  if (f.length <= 7) {                                           // 二次元コード2(6項目): 車台番号が決まった形か
    const vin = zen2han(f[3] || "").toUpperCase();
    if (!/^[A-Z0-9\[\]\-]{4,23}$/.test(vin) || isFiller(vin)) return null;
    let sc = 6;
    if (isValidPlate((f[1] || "").replace(/[　 ]+/g, " ").trim())) sc += 1;
    const eng = zen2han(f[4] || "").toUpperCase().trim();
    if (eng && !eng.startsWith("*") && /^[A-Z0-9\-]{2,10}$/.test(eng) && !/^\d+$/.test(eng)) sc += 1;
    if (f.length === 6) sc += 1;
    if (/^\d{1,3}$/.test(f[f.length - 1])) sc += 1;                                                     // 最後の項目=帳票種別(短い数字)
    return { kind: 2, score: sc };
  }
  return null;
}
const solveCache = new Map();
const qrSeq = new Map();   // QR本文 → 連結QRの情報 {id, idx, size}(ZXing-C++が読めた時だけ入る)。あれば並び順は確定できる
function solveCodes(list) {
  const F = [...new Set(list)];
  const n = F.length;
  if (n === 0 || n > 8) return null;                             // 断片が多すぎる(別の車両が混ざった等)ときは従来の連結に任せる
  const key = F.join("\u0001") + "\u0002" + qrSeq.size;
  if (solveCache.has(key)) return solveCache.get(key);
  const groups = [];
  const rec = (used, seq) => {
    if (seq.length) {
      const sc = scoreCode(seq.map(i => F[i]).join(""));
      let inv = 0; for (let a = 0; a < seq.length; a++) for (let b = a + 1; b < seq.length; b++) if (seq[a] > seq[b]) inv++;   // 読み取り順と逆の並びほど不利(同点の時だけ効く)
      if (sc) groups.push({ mask: used, seq, kind: sc.kind, score: sc.score - inv * 0.01 });
    }
    if (seq.length >= 4) return;
    for (let i = 0; i < n; i++) if (!(used & (1 << i))) rec(used | (1 << i), seq.concat(i));
  };
  rec(0, []);
  // 連結QR(structured append)の情報が揃っているものは、その順序で確定(最優先)
  const byId = {};
  F.forEach((t, i) => { const m = qrSeq.get(t); if (m && m.size > 1) ((byId[m.id + "|" + m.size] = byId[m.id + "|" + m.size] || {})[m.idx] = i); });
  Object.keys(byId).forEach(k => {
    const size = +k.split("|").pop(), g = byId[k], seq = [];
    for (let j = 0; j < size; j++) { if (g[j] == null) return; seq.push(g[j]); }
    let mask = 0; seq.forEach(i => mask |= 1 << i);
    const sc = scoreCode(seq.map(i => F[i]).join(""));
    groups.push({ mask, seq, kind: sc ? sc.kind : 0, score: 100 });
  });
  const pop = m => { let c = 0; while (m) { c += m & 1; m >>= 1; } return c; };
  const memo = new Map();
  const best = mask => {                                         // mask=まだ使っていない断片。最も多く正しいコードに組み込めるものを選ぶ
    if (!mask) return { cov: 0, score: 0, picks: [] };
    if (memo.has(mask)) return memo.get(mask);
    const low = mask & -mask;
    let top = best(mask & ~low);
    for (const g of groups) {
      if ((g.mask & low) && (g.mask & mask) === g.mask) {
        const r = best(mask & ~g.mask), cov = r.cov + pop(g.mask), score = r.score + g.score;
        if (cov > top.cov || (cov === top.cov && score > top.score)) top = { cov, score, picks: r.picks.concat(g) };
      }
    }
    memo.set(mask, top); return top;
  };
  const r = best((1 << n) - 1);
  let usedMask = 0; r.picks.forEach(g => usedMask |= g.mask);
  const out = { codes: r.picks.map(g => g.seq.map(i => F[i]).join("")), kinds: r.picks.map(g => g.kind), covered: r.cov, rest: F.filter((_, i) => !(usedMask & (1 << i))), n };
  out.restMask = usedMask;
  if (solveCache.size > 50) solveCache.clear();
  solveCache.set(key, out);
  return out;
}
/* 読めたQRの状況(進捗表示用): 何個読めて、そのうち何個がコードとして組み上がったか */
function qrStatus(payloadSet) {
  const list = [...payloadSet], sol = solveCodes(list);
  return { n: list.length, solved: sol ? sol.covered : 0, kinds: sol ? sol.kinds : [] };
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

function parseStructured(codes) {
  const out = {};
  for (const code of codes) {
    const f = code.split("/").map(s => s.trim());
    if (f.length < 2 || !/^\d$/.test(f[0])) continue;

    // 二次元コード3 (19フィールド): 型式・満了日・初度登録
    if (f.length >= 17) {
      const kata = f[2] && /^\d{5,10}$/.test(f[2]) && !isFiller(f[2]) ? f[2] : null;
      if (kata) out.kataShitei = kata;
      const exp = parseYYMMDD(f[3]);
      if (exp) out.expiry = exp;
      const first = parseYYMM(f[4]);
      if (first) out.firstReg = first;
      const type = zen2han(f[5] || "").toUpperCase();
      if (type && !type.startsWith("*")) out.type = type;
      const fuel = f[18] || f[f.length - 1];
      if (/^\d{2}$/.test(fuel)) out.fuelCode = fuel;
      out.structured = true;
      out.code3 = true;   // コード3を実際に組み立てた印(OCR・AIの推測値と区別する)
    }
    // 二次元コード2 (6フィールド): 登録番号・車台番号・原動機型式
    else if (f.length >= 5 && f.length <= 7) {
      const plateRaw = (f[1] || "").replace(/[　 ]+/g, " ").trim();
      if (isValidPlate(plateRaw)) out.plate = plateRaw;   // 地名(漢字/かな)を含むもののみ。数字のみは不可
      const vin = zen2han(f[3] || "").toUpperCase();
      if (/^[A-Z0-9\[\]\-]{4,23}$/.test(vin) && !isFiller(vin)) out.vin = vin;
      // f[4] = 原動機型式 (位置で確定。空欄/伏字/純数字の帳票種別・フィラーは除外)
      const eng = zen2han(f[4] || "").toUpperCase().trim();
      if (eng && !eng.startsWith("*") && /^[A-Z0-9\-]{2,10}$/.test(eng) && !/^\d+$/.test(eng) && !isFiller(eng)) out.engine = eng;
      out.structured = true;
    }
  }
  return out;
}

/* ---- 従来ヒューリスティック(維持・フォールバック) ----
   exclude: 原動機型式など「型式候補にしてはいけない」値の集合 */
function parseHeuristic(fields, exclude = new Set()) {
  let type = null, vin = null, plate = null, engine = null;
  for (const f of fields) {
    const u = zen2han(f).toUpperCase();
    if (!vin && /^[A-Z0-9]{2,8}-[0-9]{5,8}$/.test(u)) { vin = u; continue; }
    // ハイフン付き型式(排ガス記号-車種記号)は型式として確実(エンジン型式と紛れない)
    if (!type && /^[0-9A-Z]{2,4}-[A-Z][A-Z0-9]{2,8}$/.test(u) && !/^[0-9]+$/.test(u.split("-")[1])) { type = u; continue; }
    if (!plate && /[぀-ヿ㐀-鿿]/.test(f) && f.length <= 12) { plate = f; continue; }
    // 単独の短い英数字コード(K6A / EF / 3SZ 等)は原動機型式とみなす。
    // ※ 型式(車種)には入れない → 型式は車台番号の接頭辞 or コード3で確定させる(原動機型式の誤混入を防止)
    if (!engine && !exclude.has(u) && /^[A-Z0-9]{2,7}$/.test(u) && /[A-Z]/.test(u) && !/^\d+$/.test(u)) { engine = u; continue; }
  }
  return { type, vin, plate, engine };
}

function parsePayloads(payloadSet) {
  const list = [...payloadSet];
  // 構造が確認できた分は順序に関係なく組み立て、残りは従来どおり読み取り順に連結する
  const sol = solveCodes(list);
  const codes = sol && sol.covered ? sol.codes.concat(reconstructCodes(sol.rest)) : reconstructCodes(list);
  const s = parseStructured(codes);

  const rawFields = [], guessFields = [];
  list.forEach(p => p.split("/").forEach(f => { f = f.trim(); if (f) rawFields.push(f); }));
  // 推測の対象は「組み上がっていない断片」だけ。組み上がったコードの項目は構造から確定しており、
  // 含めると別の項目(例: コード3の打刻位置 ABC12)を原動機型式と取り違える
  (sol && sol.covered ? sol.rest : list).forEach(p => p.split("/").forEach(f => { f = f.trim(); if (f) guessFields.push(f); }));
  const uniq = [...new Set(rawFields)], guessUniq = [...new Set(guessFields)];
  // 型式・車台番号・原動機型式(確定済み)はヒューリスティックの再判定から除外
  const exclude = new Set([s.engine, s.vin, s.type].filter(Boolean).map(x => zen2han(x).toUpperCase()));
  const h = parseHeuristic(guessUniq, exclude);

  // 型式は コード3(f[5]) 優先 → 無ければ車台番号の接頭辞(例 MK21S-149973 → MK21S) → ハイフン付き型式
  const vinVal = s.vin || h.vin || null;
  const vinPref = vinVal ? (vinVal.match(/^([A-Z0-9]{2,8})-\d{3,8}$/) || [])[1] : null;
  let type   = s.type || vinPref || h.type || null;
  let engine = s.engine || h.engine || null;
  // 誤混入是正: 原動機型式が型式欄に入っていたら車台番号接頭辞へ差し替え(無ければ空)
  if (type && engine && type === engine) type = vinPref || null;

  return {
    type:     type,
    vin:      vinVal,
    plate:    s.plate  || h.plate  || null,
    engine:   engine,
    expiry:   s.expiry || null,
    firstReg: s.firstReg || null,
    kataShitei: s.kataShitei || null,
    structured: !!s.structured,
    code3: !!s.code3,
    // 二次元コードの項目位置から直接取れた値＝確かな値。推測(ヒューリスティック)より優先する。
    // 満了日・初度登録もコード3の決まった位置から取るので確定値に含める(OCRの推測に負けないように)。
    sure: { type: !!s.type, vin: !!s.vin, engine: !!s.engine, plate: !!s.plate, kataShitei: !!s.kataShitei,
            expiry: !!s.expiry, firstReg: !!s.firstReg },
    raw: uniq,
  };
}

