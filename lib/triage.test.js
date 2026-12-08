/* 振り分けの自己確認。 node lib/triage.test.js で動く。
   見ているのは「安全側に倒れているか」。迷う作業を自分でできる側に入れないこと。 */
var T = require("../db/tokutei.json");
var t = require("./triage");

var ng = 0;
function eq(got, want, label) {
  var ok = got === want;
  if (!ok) ng++;
  console.log((ok ? "  ok  " : "  NG  ") + label + "  → " + got + (ok ? "" : "  (期待 " + want + ")"));
}
function k(work, opt) { return t.classify(work, T, opt).kind; }
function go(work, opt) { return t.classify(work, T, opt).go || "-"; }

console.log("■ 表記の揺れ");
eq(t.norm("マスタ・シリンダ"), t.norm("マスターシリンダ"), "中黒と長音を無視して同じ");
eq(t.norm("ＡＴＦ"), "ATF", "全角は半角に");

console.log("■ 法令で外注（分解整備）");
eq(k("ブレーキホース交換"), "gaichu", "ブレーキホースは第5号");
eq(go("ブレーキホース交換"), "第5号", "号も出る");
eq(k("キャリパのオーバーホール"), "gaichu", "キャリパは第5号");
eq(k("ミッション脱着"), "gaichu", "トランスミッションは第2号");
eq(go("リーフスプリング交換"), "第6号", "重ね板ばねは第6号");
eq(go("タイロッドエンド交換"), "第4号", "リンク装置の連結部は第4号");

console.log("■ 条文の除外が効いているか");
eq(go("ストラット交換"), "-", "ストラットは第3号から除外されている");
eq(go("コイルスプリング交換"), "-", "コイルばねは第6号から除外されている");

console.log("■ 油類が分解整備に誤爆しないか");
eq(k("エンジンオイル交換"), "jibun", "エンジンオイルは第1号ではない（原動機を取り外さない）");
eq(k("ラジエーターホース交換"), "jibun", "冷却のホースは第5号（制動装置）ではない");
eq(k("デフオイル交換"), "gaichu", "デフオイルはデファレンシャルの取り外しではないが被害が大きいので外注");
eq(go("デフオイル交換"), "-", "法令の号は付かない（risk扱い）");
eq(t.classify("デフオイル交換", T).basis, "risk", "根拠はriskと明示される");

console.log("■ 判断が割れるものを自分でできる側に入れない");
eq(k("ブレーキパッド交換"), "gaichu", "パッドは条文の列挙に無いが外注に倒す");
eq(k("ブレーキフルード交換"), "gaichu", "フルードも外注");
eq(k("タイミングベルト交換"), "gaichu", "原動機内部なので外注");
eq(k("駆動用バッテリーの点検"), "gaichu", "高電圧は外注");

console.log("■ 自分でできる");
eq(k("タイヤ交換とローテーション"), "jibun", "ホイール・タイヤは第3条の列挙に無い");
eq(k("ホイールナットの締め付け"), "jibun", "ホイールナット");
eq(k("Ｏ２センサー交換"), "jibun", "排気装置は列挙に無い");
eq(k("スパークプラグ交換"), "jibun", "点火装置は列挙に無い");
eq(k("オルタネーター交換"), "jibun", "電気装置は列挙に無い（原動機を取り外さない）");
eq(k("エアクリーナー交換"), "jibun", "吸気装置は列挙に無い");

console.log("■ 電子制御装置整備（板金に効くところ）");
eq(k("フロントバンパー交換", { adas: true }), "ninsho", "センサー付きの車体前部は第8号");
eq(go("フロントバンパー交換", { adas: true }), "第8号", "号も出る");
eq(k("フロントバンパー交換"), "kakunin", "付いているか不明なら要確認（勝手に大丈夫にしない）");
eq(k("フロントバンパー交換", { adas: false }), "jibun", "前方センサーが無ければ第8号に当たらない");
eq(k("リアバンパー交換", { adas: true }), "gaichu", "後ろは車体前部ではないので第8号ではない");
eq(go("リアバンパー交換", { adas: true }), "-", "第8号は付かない");
eq(k("フロントガラス交換", { adas: true }), "ninsho", "センサー付きの窓ガラスも第8号");
eq(k("自動運行装置の点検"), "ninsho", "第9号は車の状態に関係なく認証が必要");

console.log("■ 表に無いものは外注に倒れるか");
eq(k("車高調の調整"), "gaichu", "知らない作業は外注");
eq(t.classify("車高調の調整", T).basis, "unknown", "根拠がunknownと分かる");
eq(k(""), "gaichu", "空でも外注側");

console.log("■ 外注先に伝える一文");
var s = t.tsutaeru({ car: "いすゞ エルフ", kata: "2RG-NPR88AN", km: "128,400",
  dtc: "P0171", symptom: "アイドリングが不安定", done: ["エアクリーナー清掃", "プラグ確認"], suspect: "燃料系" });
eq(s.indexOf("2RG-NPR88AN") >= 0, true, "型式が入る");
eq(s.indexOf("P0171") >= 0, true, "コードが入る");
eq(s.indexOf("確認済み") >= 0, true, "こちらでやったことが入る");
eq(t.tsutaeru({ dtc: "P0420" }).charAt(0) !== "。", true, "車両が空でも先頭に句点が出ない");

console.log(ng ? "\n" + ng + "件 NG" : "\nぜんぶ ok");
process.exit(ng ? 1 : 0);
