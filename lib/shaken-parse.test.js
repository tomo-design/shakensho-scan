/* node lib/shaken-parse.test.js
   分割の切れ目・読む順番・読めた個数をすべて変えて、「間違った値を一度も出さない」「全部読めば全項目そろう」を確かめる */
const Q = require("./shaken-parse");
let ng = 0;
const ok = (c, label) => { if (!c) ng++; console.log((c ? "  ok  " : "  NG  ") + label); };
const ymd = d => d ? `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}` : null;
const KEYS = ["plate", "vin", "engine", "kataShitei", "expiry", "firstReg", "type"];
const view = r => ({ ...r, expiry: ymd(r.expiry), firstReg: r.firstReg && r.firstReg.year + "/" + r.firstReg.month });
const perms = a => a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map(p => [x, ...p]));

const CARS = {
  "普通車": ["2/品川　　５００あ１２３４/1/ZVW30-6621602/2ZR/1",
    "2/081/743520282/270331/2008/3BA-ZVW30/-   /-   /-   /-   /12/096/2/0/-/0.02/0.005/991231/14",
    { plate: "品川 ５００あ１２３４", vin: "ZVW30-6621602", engine: "2ZR", kataShitei: "743520282", expiry: "2027-3-31", firstReg: "2020/8", type: "3BA-ZVW30" }],
  "トラック(指定番号なし・電子車検証)": ["2/尾張小牧１００か　　２３/2/FW74HZ-510123/6R20/1",
    "2/-  //999999/2304/2PG-FW74HZ*K/0558/0905/0658/0851/28/099/-/1/-/-   /-    /999999/02",
    { plate: "尾張小牧１００か ２３", vin: "FW74HZ-510123", engine: "6R20", kataShitei: null, expiry: null, firstReg: "2023/4", type: "2PG-FW74HZ*K" }],
};
for (const [name, [c2, c3, want]] of Object.entries(CARS)) {
  let wrong = 0, miss = 0, n = 0, ex = "";
  const a = [...c2], b = [...c3], A = Math.floor(b.length / 3), B = Math.floor(b.length * 2 / 3);
  for (let x = 4; x < a.length - 2; x++) for (const [p, q] of [[A, B], [A - 4, B + 3], [A + 5, B - 4], [A + 2 + x % 5, B + x % 7]]) {
    const frags = [a.slice(0, x), a.slice(x), b.slice(0, p), b.slice(p, q), b.slice(q)].map(f => f.join(""));
    for (const o of perms(frags)) for (let k = 1; k <= 5; k++) {
      const r = view(Q.parsePayloads(new Set(o.slice(0, k)))); n++;
      // 型式は、コード3が読めるまで車台番号の前半を仮に出してよい
      const bad = KEYS.filter(y => r[y] && r[y] !== want[y] && !(y === "type" && !r.sure.type && want.vin.startsWith(r.type)));
      if (bad.length) { wrong++; ex = ex || JSON.stringify([o.slice(0, k), bad.map(y => r[y])]); }
      if (k === 5 && (!r.code2 || !r.code3 || KEYS.some(y => r[y] !== want[y]))) { miss++; ex = ex || JSON.stringify([o, r]); }
    }
  }
  ok(!wrong && !miss, `${name}: ${n}通り  間違い${wrong}  読み残し${miss} ${ex}`);
}
const kei = ["K/22/品川　　５８０あ１２３４/1/MK53S-123456/R06A/1", "K/32/120/123450234/999999/2304/5AA-MK53S/0500/-/-/0400/12/096/-/-/-/-   /-    /14/999"];
let r = view(Q.parsePayloads(kei));
ok(r.code2 && r.code3 && r.vin === "MK53S-123456" && r.type === "5AA-MK53S" && r.engine === "R06A" && r.kataShitei === "123450234" && r.plate === "品川 ５８０あ１２３４" && r.firstReg === "2023/4", "軽自動車: 2個で全項目そろう");
r = Q.parsePayloads(["K/02//品川　　５８０あ１２３４/MK53S-123456        /123450234"]);
ok(r.vin === "MK53S-123456" && r.kataShitei === "123450234" && !r.code2, "軽自動車のコード1(紙の車検証)からも車台番号が取れる");
r = Q.parsePayloads(["2/品川　　５００あ１２３４/1/ZVW", "2/081/743520282/270331/2008/3BA"]);
ok(!r.vin && r.kataShitei === "743520282", "途中までしか読めていない時、指定番号や満了日を車台番号にしない");
r = Q.parsePayloads(["K/22/品川　　５８０あ１２３４/1/MK53S-123456/R06A/1", "K/22/沖縄　　５８０い５６７８/1/LA600S-0012345/KF/1"]);
ok(!r.vin, "2台分の車検証が混ざったら、どちらかに決めつけない");
ok(Q.qrStatus(new Set(kei)).kinds.join() === "2,3" && Q.qrStatus(new Set(kei)).n === 2, "進捗: コード2・3が読めた数");
console.log(ng ? "\n" + ng + "件 失敗" : "\nぜんぶ ok"); process.exit(ng ? 1 : 0);
