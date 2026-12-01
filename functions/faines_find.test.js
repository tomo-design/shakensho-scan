/* メーカー選びと標題の点数の自己確認。 node functions/faines_find.test.js で動く。
   FAINESの一覧は「ホンダ（二輪）」と「ホンダ（四輪）」が別で並んでいるので、
   括弧を落として比べると四輪の車にバイクの整備情報が出てしまう。そこを見る。 */
const f = require("./faines_find");

let ng = 0;
function eq(got, want, label) {
  const ok = got === want;
  if (!ok) ng++;
  console.log((ok ? "  ok  " : "  NG  ") + label + "  → " + got + (ok ? "" : "  (期待 " + want + ")"));
}

/* FAINESの並び順どおり(二輪が先) */
const MK = [
  { name: "ホンダ（二輪）", id: "1" },
  { name: "ホンダ・オブ・ユーケー", id: "2" },
  { name: "ホンダ（四輪）", id: "3" },
  { name: "スズキ（二輪）", id: "4" },
  { name: "スズキ（四輪）", id: "5" },
  { name: "いすゞ", id: "6" },
  { name: "ＵＤトラックス", id: "7" },
  { name: "ヤマハ発動機", id: "8" },
];
const pick = (n) => { const h = f.pickMaker(MK, n); return h ? h.id : "(なし)"; };

console.log("■ メーカー選び");
eq(pick("ホンダ（四輪）"), "3", "ホンダ（四輪）は四輪");
eq(pick("ホンダ"), "3", "括弧なしのホンダも四輪(二輪を飛ばす)");
eq(pick("ホンダ（二輪）"), "1", "二輪を選んだときだけ二輪");
eq(pick("スズキ（四輪）"), "5", "スズキ（四輪）は四輪");
eq(pick("スズキ"), "5", "括弧なしのスズキも四輪");
eq(pick("いすゞ"), "6", "いすゞ");
eq(pick("ＵＤトラックス"), "7", "全角のUDトラックス");
eq(pick("UDトラックス"), "7", "半角で来ても同じ");
eq(pick("ヤマハ発動機"), "8", "二輪メーカーを名指しなら当たる");
eq(pick("トヨタ"), "(なし)", "一覧に無ければ選ばない(推測しない)");

/* 標題の点数。年式が合うだけの標題を「近い候補」にしないこと。 */
console.log("■ 標題の当たり");
const elf = { model: "エルフ", kata: "2RG-NPR88AN", stamp: "NPR88", gas: "2RG", year: 2019 };
const a = f.scoreOf("いすゞ　エルフ（トラック）：2019年モデル（2RG/2PG/2SG）NJR/NKR/NLR/NMR/NPR 2019.3～", elf);
eq(a.id > 0, true, "エルフの標題は車種か型式で当たる");
eq(a.s >= 30, true, "点数もしきい値以上 (" + a.s + "点)");
const b = f.scoreOf("いすゞ　ギガ（トラック）：2019年モデル（2PG/2RG）CY*/EX* 2019.3～", elf);
eq(b.id > 0, false, "同じ年式のギガは当たりなし＝候補に出さない (" + b.s + "点)");
const c = f.scoreOf("ホンダ　ＣＢ４００ＳＦ：2019年モデル", elf);
eq(c.id > 0, false, "年式だけのバイクの標題も候補に出さない (" + c.s + "点)");

console.log(ng ? "\n" + ng + "件 NG" : "\nぜんぶ ok");
process.exit(ng ? 1 : 0);
