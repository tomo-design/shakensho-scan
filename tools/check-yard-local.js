// node tools/check-yard-local.js — v2 ③入庫・出庫の自己チェック
const assert = require("assert");
const Y = require("../lib/yard-local.js");
const car = { plate: "奄美 500 あ 12-34", type: "DBA-GB3", vin: "GB3-1234567" };
let l = Y.checkIn([], car, "車検", 1000);
assert.strictEqual(l.length, 1);
assert.strictEqual(Y.checkIn(l, car, "点検", 2000).length, 1);   // 入庫中は二重に入れない
const id = l[0].id;
l = Y.next(Y.next(Y.next(Y.next(l, id), id), id), id);
assert.strictEqual(l[0].status, "引渡待");                        // 最後で止まる
assert.strictEqual(Y.back(l, id)[0].status, "完了");
l = Y.checkOut(l, id, 5000);
assert.deepStrictEqual([Y.split(l).inside.length, Y.split(l).out.length], [0, 1]);
assert.strictEqual(Y.checkIn(l, car, "修理", 6000).length, 2);    // 出庫したら次の入庫はできる
assert.throws(() => Y.checkIn([], {}, "車検", 1));
assert.strictEqual(Y.days(0, 864e5 * 2.5), 2);
console.log("ok");
