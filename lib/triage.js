/* 作業を「自分でできる／外注／認証が必要」に振り分ける。
   根拠は db/tokutei.json（道路運送車両法施行規則 第3条の原文）。
   表に無い作業は必ず外注に倒す。AIの文章から「自分でできる」と判断させないための層。 */
(function (root) {
  "use strict";

  /* 中黒・長音・空白の揺れを吸収して比べる（マスタ・シリンダ＝マスターシリンダ） */
  var DROP = "・ーｰ－-—–　 ";
  function norm(s) {
    s = String(s == null ? "" : s).replace(/[Ａ-Ｚａ-ｚ０-９]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 65248);
    });
    var out = "", i;
    for (i = 0; i < s.length; i++) if (DROP.indexOf(s.charAt(i)) < 0) out += s.charAt(i);
    return out.toUpperCase();
  }

  function any(n, words) {
    for (var i = 0; words && i < words.length; i++) if (n.indexOf(norm(words[i])) >= 0) return true;
    return false;
  }
  function match(n, e) { return any(n, e.words) && !any(n, e.nawords); }

  var NINSHO = "電子制御装置整備（認証が必要）";

  /* work=作業の文字列, T=tokutei.json, opt.adas= true(前方センサーあり)/false(なし)/未指定(不明) */
  function classify(work, T, opt) {
    var n = norm(work), o = opt || {}, i, e;

    /* ① 失敗の被害が大きいもの。法令より先に見る（「デフオイル」等が分解整備に誤爆するのも防ぐ） */
    for (i = 0; i < T.kiken.length; i++) {
      e = T.kiken[i];
      if (match(n, e)) return { kind: "gaichu", head: "外注", go: "", name: e.name, why: e.why, basis: "risk" };
    }
    /* ② 分解整備 第1号〜第7号。条文に列挙がある＝認証なしでやれば違法 */
    for (i = 0; i < T.bunkai.length; i++) {
      e = T.bunkai[i];
      if (match(n, e)) return { kind: "gaichu", head: "外注（分解整備）", go: e.go,
        why: "施行規則第3条" + e.go + "に列挙されている作業です", text: e.text, basis: "law" };
    }
    /* ③ 電子制御装置整備 第8号・第9号。第8号は前方センサーが付いている車だけ */
    for (i = 0; i < T.denshi.length; i++) {
      e = T.denshi[i];
      if (!match(n, e)) continue;
      if (e.cond !== "adas") return { kind: "ninsho", head: NINSHO, go: e.go,
        why: "施行規則第3条" + e.go + "に当たります", text: e.text, basis: "law" };
      if (o.adas === false) return { kind: "jibun", head: "法令上の制限なし", go: "",
        why: "前方を検知するセンサーが付いていないので" + e.go + "に当たりません", basis: "law" };
      if (o.adas === true) return { kind: "ninsho", head: NINSHO, go: e.go, why: e.note, text: e.text, basis: "law" };
      return { kind: "kakunin", head: "要確認：自動ブレーキが付いていれば認証が必要", go: e.go,
        why: e.note, text: e.text, basis: "law" };
    }
    /* ④ 条文の列挙に無いことを確認したもの */
    for (i = 0; i < T.jibun.length; i++) {
      e = T.jibun[i];
      if (match(n, e)) return { kind: "jibun", head: "自分でできる", go: "", name: e.name, why: e.why, basis: "law" };
    }
    /* ⑤ 表に無い＝わからない。必ず外注へ倒す */
    return { kind: "gaichu", head: "外注", go: "",
      why: "この作業は表に無いので外注にしています（わからないものを自分でできるとは言いません）", basis: "unknown" };
  }

  /* 外注先に電話で伝える一文。AIは使わない（固定の文を組むだけ） */
  function tsutaeru(c) {
    c = c || {};
    var p = [];
    if (c.car) p.push(c.car);
    if (c.kata) p.push("型式" + c.kata);
    if (c.km) p.push(c.km + "km");
    var s = p.join("・");
    if (c.dtc) s += "。" + c.dtc + "が出ています";
    if (c.symptom) s += "。症状は" + c.symptom;
    if (c.done && c.done.length) s += "。こちらで確認済みは" + c.done.join("、");
    if (c.suspect) s += "。" + c.suspect + "を見てほしいです";
    return (s.charAt(0) === "。" ? s.slice(1) : s) + "。";
  }

  /* 文章の中に出てくる作業を全部拾う。AIの回答のような長い文にも効く。
     同じ結論は1つにまとめる。画面に出すのは「自分でできる」以外だけにする想定。 */
  function scan(text, T, opt) {
    var n = norm(text), out = [], seen = {}, g, j, e, w, r, key;
    var lists = [T.kiken, T.bunkai, T.denshi, T.jibun];
    for (g = 0; g < lists.length; g++) {
      for (j = 0; j < (lists[g] || []).length; j++) {
        e = lists[g][j];
        if (!match(n, e)) continue;
        w = firstWord(n, e);
        r = classify(w, T, opt);
        key = r.kind + "/" + (r.go || r.name || w);
        if (seen[key]) continue;
        seen[key] = 1; r.word = w; out.push(r);
      }
    }
    return out;
  }
  /* 文章の中で実際に当たった語(画面に出すため) */
  function firstWord(n, e) {
    for (var i = 0; e.words && i < e.words.length; i++) if (n.indexOf(norm(e.words[i])) >= 0) return e.words[i];
    return "";
  }

  var api = { norm: norm, classify: classify, tsutaeru: tsutaeru, scan: scan };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TRIAGE = api;
})(typeof self !== "undefined" ? self : this);
