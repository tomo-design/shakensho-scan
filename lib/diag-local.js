/*! メカノAI © 2026 Cablueie. 新しい画面(v2) ② 故障診断の照合（app.js の extractDTCs / lookupDTC / matchSymptoms / matchVehicleFaults を写したもの） */
(function (root) {
  const zen2han = s => s.replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/　/g, " ");

  function extractDTCs(text) {
    const norm = zen2han(text).toUpperCase()
      .replace(/[PCBU]\s*([0-9A-FO]{4})/g, (m, d) => m[0] + d)
      .replace(/([PCBU])([O])/g, "$10");
    const found = norm.match(/\b[PCBU][0-9][0-9A-F]{3}\b/g) || [];
    const spn = [...norm.matchAll(/\bSPN\s*([0-9]{1,6})\b/g)].map(m => "SPN " + m[1]);
    return [...new Set(found.concat(spn))];
  }

  function lookupDTC(db, code) {
    const hit = db.codes.find(c => c.code.split(",").map(s => s.trim()).includes(code) || c.code === code);
    if (hit) return { ...hit, code, exact: true };
    const base = db.codes.find(c =>
      (code >= "P0301" && code <= "P0312" && c.code === "P0300") ||
      (code >= "P0202" && code <= "P0208" && c.code === "P0201") ||
      (/^C02(05|10|15)$/.test(code) && c.code === "C0200"));
    if (base) return { ...base, code, exact: true };
    const fb = (db.fallback || []).filter(f => code.startsWith(f.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
    return { code, exact: false, name: fb ? "系統: " + fb.sys : "不明なコード", causes: [], checks: ["車種別資料・FAINESで正式定義を確認"] };
  }

  function matchSymptoms(list, text) {
    return list.map(s => ({ ...s, hits: s.kw.filter(k => text.includes(k)) }))
      .filter(s => s.hits.length).sort((a, b) => b.hits.length - a.hits.length);
  }

  /* 型式 "DBA-L375S" → "L375S" で車種を引き、その車の持病と症状の言葉を突き合わせる */
  function matchVehicleFaults(vehicles, typeCode, text) {
    if (!typeCode) return null;
    const code = typeCode.includes("-") ? typeCode.split("-")[1] : typeCode;
    const v = vehicles.find(v => { try { return new RegExp(v.match, "i").test(code); } catch (e) { return false; } });
    if (!v) return null;
    const tokens = text.split(/[\s、。,．・\n]+/).filter(t => t.length >= 2);
    return { name: v.name, matched: (v.faults || []).filter(f => tokens.some(t => f.includes(t))), all: v.faults || [] };
  }

  function diagnose(text, typeCode, db) {
    return {
      dtcs: extractDTCs(text).map(c => lookupDTC(db.dtc, c)),
      symptoms: matchSymptoms(db.symptoms, text),
      vehicle: matchVehicleFaults(db.vehicles, typeCode, text),
    };
  }

  const api = { extractDTCs, lookupDTC, matchSymptoms, matchVehicleFaults, diagnose };
  if (typeof module !== "undefined") module.exports = api; else root.DiagLocal = api;
})(this);
