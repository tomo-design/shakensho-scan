// node tools/check-import-code.js — 表に無いコード・輸入車のとき、診断AIへ「コードの意味（未確認）」を頼むかの自己チェック
const assert = require("assert"), fs = require("fs"), path = require("path"), vm = require("vm");
const src = fs.readFileSync(path.join(__dirname, "../app.js"), "utf8").replace(/\r\n/g, "\n");
const cut = head => { const i = src.indexOf("\n" + head); assert.ok(i >= 0, head); const end = head.startsWith("function") ? "\n}\n" : ";\n"; return src.slice(i, src.indexOf(end, i) + end.length); };
const ctx = vm.createContext({ DTC_DB: require("../db/dtc.json"), current: {}, model: null });
vm.runInContext("function currentVehicleFacts(){return {model:model}}\n" +
  ["const zen2han", "function extractDTCs", "function lookupDTC", "const IMPORT_MAKER_RE", "function isImportCar", "function codeMeaningBlock"].map(cut).join("\n"), ctx);
const ask = (text, current, model) => { Object.assign(ctx, { current: current || {}, model: model || null }); return vm.runInContext("codeMeaningBlock", ctx)(text); };
assert.strictEqual(ask("P0401 で黒煙"), "");                                        // 表にあるコード＋国産は今までどおり
assert.strictEqual(ask("異音", { vin: "ZVW30-1234567" }), "");
assert.ok(ask("P1345 で不調").includes("P1345"));                                    // 表に無いコード
assert.ok(/表に無い[^:]*: 2A82。/.test(ask("BMW 2A82 が出た 85000km 2018年")));                             // 独自の番号
assert.ok(ask("ＢＭＷ 警告灯").includes("輸入車では"));
const b = ask("エンジン警告灯", { vin: "WBA8E12345K678901" }, "BMW 320i");           // 車検証だけで輸入車と分かる
assert.ok(b.includes("車種 BMW 320i") && b.includes("WBA") && !b.includes("WBA8E"));   // 車台番号は頭3桁だけ渡す
console.log("ok");
if (process.argv[2]) console.log(ask(process.argv.slice(2).join(" ")));
