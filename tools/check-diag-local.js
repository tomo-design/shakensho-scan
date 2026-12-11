// node tools/check-diag-local.js — v2 ②の照合の自己チェック
const assert = require("assert");
const D = require("../lib/diag-local.js");
const db = { dtc: require("../db/dtc.json"), symptoms: require("../db/symptoms.json").symptoms, vehicles: require("../db/vehicles.json").vehicles };
assert.deepStrictEqual(D.extractDTCs("ｐ０４０１ と P 0011、SPN3251 FMI3"), ["P0401", "P0011", "SPN 3251"]);
const r = D.diagnose("P0011 が出て白煙", "DBA-GB3", db);
assert.strictEqual(r.dtcs[0].exact, true);
assert.ok(r.dtcs[0].causes.length > 0);
assert.strictEqual(r.symptoms[0].name, "白煙");
assert.strictEqual(r.vehicle.name, "ホンダ フリード");
assert.strictEqual(D.diagnose("P0305", "", db).dtcs[0].exact, true);   // P0300 系列に寄せる
assert.strictEqual(D.diagnose("なにもなし", "", db).vehicle, null);
console.log("ok");
