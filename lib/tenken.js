/* ナンバー(分類番号の頭の数字とひらがな)から、定期点検の間隔を出す。
   根拠: 道路運送車両法 第48条第1項(3月／6月／1年)、自動車点検基準 第3条(どの自家用車が3月・6月か)、
         同 別表第3(3月・12月ごと)・別表第5(6月・12月ごと)・別表第6(1年・2年ごと)。
   ナンバーだけでは分からないこと(軽か小型か・車両総重量8t以上か)は alts に分けて返す。
   軽かどうかは車両情報の原動機型式で見分ける(months)。8t以上かは分からないので両方を返す。
   shortcut: 幼児専用車・三輪・二輪・小型特殊・自家用有償旅客は見ていない。出てきたら表に足す。 */
(function (root) {
  const JIGYO = "あいうえかきくけこを", KASHI = "われ";
  const KEI = "軽自動車なら", HEAVY = "車両総重量8t以上なら";
  // 軽自動車の原動機型式(660cc・軽EVのモーター)。
  // shortcut: 手で並べた一覧。載っていない軽は「軽でない」扱いになる → 新しい軽の原動機が出たら足す。
  const KEI_ENGINE = /^(KF|EF|R06A|R06D|K6A|F6A|S07A|S07B|E07Z|P07A|3G83|3B20|3B21|BR06|EN07|EN08|MM48|Y4F1|Y51)(-|$)/;

  const han = (x) => String(x || "")
    .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/[\s\-・･.．－]/g, "").toUpperCase();
  function parse(plate) {
    const s = han(plate);
    const m = s.match(/([0-9][0-9A-Z]{0,2})([ぁ-ゖ])/);   // 分類番号の直後のひらがな(ご当地の「つくば」等は前に数字が無いので拾わない)
    return m ? { cls: m[1][0], kana: m[2] } : null;
  }

  function cycle(plate) {
    const p = parse(plate);
    if (!p) return null;
    const c = p.cls;
    const jouyou = "357".includes(c), big = "190".includes(c);   // 1=普通貨物 9・0=大型特殊
    const kind = { 1: "普通貨物", 9: "大型特殊", 0: "大型特殊", 8: "特種用途", 4: "小型貨物", 6: "小型貨物" }[c] || "乗用";
    const r = (m, why, alts) => ({ m: m, why: why, alts: alts || [] });
    if (JIGYO.includes(p.kana)) return r(3, "事業用ナンバー");                 // 法48条1項1号(軽の黒ナンバーも)
    if (c === "2") return r(3, "乗車定員11人以上");                              // 基準3条1項1・2号
    if (KASHI.includes(p.kana)) {
      if (jouyou) return r(6, "わ・れ（レンタカー）の乗用");                     // 基準3条3項2号
      if (big) return r(3, "わ・れ（レンタカー）の" + kind);                     // 基準3条1項3号イ・ホ
      return r(3, "わ・れ（レンタカー）の" + kind, [{ m: 6, when: KEI }]);      // 4・6・8: 軽は3条1項3号に入らず6か月
    }
    if (jouyou) return r(12, "自家用の乗用");                                    // 法48条1項3号
    if (c === "4" || c === "6") return r(6, "自家用の" + kind, [{ m: 12, when: KEI }]);   // 基準3条3項3号は普通・小型のみ
    if (c === "8") return r(6, "自家用の" + kind, [{ m: 3, when: HEAVY }, { m: 12, when: KEI }]);
    return r(6, "自家用の" + kind, [{ m: 3, when: HEAVY }]);                      // 1・9・0
  }

  /* 原動機型式から軽か。空なら null(分からない) */
  function isKei(engine) {
    const e = String(engine || "").replace(/[０-９Ａ-Ｚａ-ｚ－]/g, (c) => c === "－" ? "-" : String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\s/g, "").toUpperCase();
    return e ? KEI_ENGINE.test(e) : null;
  }

  /* 目立たせるボタン(か月)。ナンバーで決め、軽かどうかは原動機型式で絞る。決めきれなければ候補を全部返す */
  function months(plate, engine) {
    const c = cycle(plate);
    if (!c) return [];
    const kei = isKei(engine), k = c.alts.find((a) => a.when === KEI);
    if (kei && k) return [k.m];
    return [c.m].concat(c.alts.filter((a) => a.when !== KEI || kei === null).map((a) => a.m));
  }

  const api = { parse: parse, cycle: cycle, isKei: isKei, months: months };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TENKEN = api;
})(typeof window !== "undefined" ? window : this);
