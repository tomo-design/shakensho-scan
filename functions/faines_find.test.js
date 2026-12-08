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

/* 一覧から候補を選ぶ。メカノAIの車種名は「メーカー 車種」の形で来る。
   いすゞの標題は FAINES の一覧そのまま(2026-12-01 に取ったもの)。ダイハツ等は同じ書式で作った。 */
console.log("■ 一覧から候補を選ぶ");
const L = (ts) => ts.map((t, i) => ({ t: t, u: "/x/" + i }));
const top = (list, q) => f.rank(L(list), q).map((x) => x.title);
const ISUZU_DATA = [
  "いすゞ エルフ CNG車［平成21年(2009年)の新規発売車種］", "いすゞ エルフ100［平成30年(2018年)の新規発売車種］",
  "いすゞ エルフミオ［令和6年(2024年)の新規発売車種］", "いすゞ エルフ［令和3年(2021年)の新規発売車種］",
  "いすゞ エルフ［令和元年(2019年)の新規発売車種］", "いすゞ エルフ［平成30年(2018年)の新規発売車種］",
  "いすゞ ギガ［令和2年(2020年)の新規発売車種］", "いすゞ フォワード［令和3年(2021年)の新規発売車種］",
  "いすゞ ウィザード他［平成12年(2000年)の新規発売車種］",
];
const elf19 = { model: "いすゞ エルフ", kata: "2RG-NPR88AN", stamp: "NPR88", gas: "2RG", year: 2019 };
const d1 = top(ISUZU_DATA, elf19);
eq(d1[0], "いすゞ エルフ［令和元年(2019年)の新規発売車種］", "「いすゞ エルフ」でもエルフに当たる(メーカー名付きの車種名)");
eq(d1.some((t) => /エルフミオ|エルフ100|CNG|ギガ|フォワード/.test(t)), false, "エルフミオ・エルフ100・ギガは出さない");
const ISUZU_MANUAL = [
  "いすゞ エルフ（トラック）：2019年モデル（2RG/2PG/2SG）NJR/NKR/NLR/NMR/NPR 2019.5～",
  "いすゞ エルフ（トラック）：2018年モデル（2RG/2PG）NH*/NJ*/NK*/NL*/NM*/NN*/NP* 2018.3～",
  "いすゞ エルフ：2013年モデル（SKG/TKG/TFG/TQG）NH*/NJ*/NK*/NL*/NM*/NN*/NP* 2013.3～",
  "いすゞ ギガ（トラック）：2019年モデル（2PG/2RG）CY*/EX* 2019.3～",
];
eq(top(ISUZU_MANUAL, elf19)[0], ISUZU_MANUAL[0], "整備マニュアルも2019年モデルのエルフが一番上");
eq(top(ISUZU_DATA, { model: "いすゞ ウィザード", year: 2000 })[0], "いすゞ ウィザード他［平成12年(2000年)の新規発売車種］", "「ウィザード他」もウィザード");
const DAIHATSU = [
  "ダイハツ タント［令和元年(2019年)の新規発売車種］", "ダイハツ タント［平成25年(2013年)の新規発売車種］",
  "ダイハツ ムーヴ［平成26年(2014年)の新規発売車種］", "ダイハツ ムーヴキャンバス［平成28年(2016年)の新規発売車種］",
  "ダイハツ ミライース［平成29年(2017年)の新規発売車種］", "ダイハツ ムーヴ：LA150S/LA160S 2014.12～",
  "ダイハツ タント：LA650S/LA660S 2019.7～",
];
const tanto = { model: "ダイハツ タント", kata: "5BA-LA650S", stamp: "LA650S", gas: "5BA", year: 2020 };
const d2 = top(DAIHATSU, tanto);
eq(d2.length > 0 && d2.every((t) => /タント/.test(t)), true, "タントにムーヴ・ミライースを混ぜない(車台番号の頭のLAだけで当てない)");
eq(d2[0], "ダイハツ タント：LA650S/LA660S 2019.7～", "車台番号の記号まで合うものが一番上");
eq(top(DAIHATSU, { model: "", stamp: "LA650S", year: 2020 }).every((t) => /LA650S/.test(t)), true, "車種名が分からない時、LAだけの当たりは出さない");
eq(top(DAIHATSU, { model: "ダイハツ ムーヴ", stamp: "LA150S", year: 2015 }).some((t) => /キャンバス/.test(t)), false, "ムーヴにムーヴキャンバスを混ぜない");
eq(top(["トヨタ ヴォクシー［令和4年(2022年)の新規発売車種］", "トヨタ ヴェルファイア［令和5年(2023年)の新規発売車種］"],
  { model: "トヨタ ノア/ヴォクシー", year: 2022 }).length, 1, "「ノア/ヴォクシー」はヴォクシーに当たり、ほかは出さない");

/* サービス・データの「車両型式」一覧から、この車の型式のページを選ぶ(NV350キャラバンの画面の並び) */
const BASE = "/enduser/contents/123/detail";
const NV = ["CBA-KS2E26", "CBA-KS4E26", "CBF-CS4E26", "CBF-CS8E26", "CBF-DS4E26", "CBF-DS8E26", "CBF-VR2E26",
  "LDF-CW4E26", "LDF-CW8E26", "LDF-DW4E26", "LDF-VW2E26", "LDF-VW6E26"];
const menuHref = NV.map((k, i) => '<li><a href="data/' + i + '.html" target="main">' + k + ' <img src="arr.png"></a></li>').join("");
const kl = f.kataLinks(menuHref, BASE);
eq((f.pickKata(kl, "CBF-VR2E26") || {}).u, "https://faines.jaspa.or.jp/enduser/contents/123/data/6.html", "型式が同じリンクを選ぶ");
eq((f.pickKata(kl, "3BF-VR2E26") || {}).t, "CBF-VR2E26", "排ガス記号だけ違う型式は、1つだけならそれを選ぶ");
eq((f.pickKata(kl, "3BA-KS2E26") || {}).t, "CBA-KS2E26", "KS2E26 と KS4E26 を取り違えない");
eq(f.pickKata(kl, "5BA-LA650S"), null, "一覧に無い型式は選ばない(一覧のまま開く)");
eq(f.pickKata(f.kataLinks(menuHref + '<a href="data/x.html">CBA-VR2E26</a>', BASE), "3BF-VR2E26"), null, "記号違いが2つあれば推測しない");
const menuJs = NV.map((k, i) => '<a href="javascript:void(0)" onclick="showData(\'data/' + i + '.html\')">' + k + '</a>').join("");
eq((f.pickKata(f.kataLinks(menuJs, BASE), "CBF-VR2E26") || {}).u, "https://faines.jaspa.or.jp/enduser/contents/123/data/6.html", "onclickで開く作りでも行き先を拾う");
const menuJs2 = NV.map((k, i) => '<a href="javascript:showData(\'data/' + i + '.html\')">' + k + '</a>').join("");
eq((f.pickKata(f.kataLinks(menuJs2, BASE), "CBF-VR2E26") || {}).u, "https://faines.jaspa.or.jp/enduser/contents/123/data/6.html", "href=javascript: の作りでも行き先を拾う");
const frameset ='<frameset cols="40%,60%"><frame src="menu.html" name="menu"><frame src="blank.html" name="main"></frameset>' +
  '<script>if(x)location.href="/enduser/user/logout";</script>';
eq(f.subPages(frameset, BASE).join(" "), "/enduser/contents/123/menu.html /enduser/contents/123/blank.html", "中の窓をたどる(ログアウトには行かない)");

/* 本物の作り(いすゞ ギガ): detail → toc/frame.html(frameset) → 左の窓 menu.html。li の onclick と a href="data/kN.html" target="doc" */
const TOC = "/enduser/system/files/maintenance/service/isuzu/iss2303/toc/";
eq(f.subPages('<frameset cols="290,*"><frame name="toc" src="menu.html"><frame name="doc" src="top.html"></frameset>', TOC + "frame.html")[0],
  TOC + "menu.html", "frame.html から左の窓(menu.html)へ");
const GIGA = ["2PG-CYJ77DL", "2PG-CYJ77DZ", "2PG-CYJ77D", "2PG-CYJ77DA", "2PG-CYY77DU\n(MEB9P型変速機)", "2PG-CYY77DU", "2PG-EXD52CD", "2PG-EXD52CD"];
const gigaMenu = GIGA.map((k, i) => '<li class="li2_off" id="' + (i + 1) + '" onclick="JavaScript:changeStyle(\'' + (i + 1) + '\')"><a id="a' + (i + 1) +
  '" href="data/k' + (i + 1) + '.html" target="doc"> ' + k + '</a></li>').join("\n");
const gl = f.kataLinks(gigaMenu, TOC + "menu.html");
eq((f.pickKata(gl, "2PG-CYJ77D") || {}).u, "https://faines.jaspa.or.jp" + TOC + "data/k3.html", "ギガ: CYJ77D を CYJ77DL/DZ/DA と取り違えない");
eq((f.pickKata(gl, "2PG-CYJ77D") || {}).exact, true, "型式そのままは exact");
eq((f.pickKata(gl, "2PG-CYY77DU") || {}).u, "https://faines.jaspa.or.jp" + TOC + "data/k6.html", "注記(変速機)違いが並ぶときは注記なしを取る");
eq(f.pickKata(gl, "2PG-EXD52CD"), null, "同じ型式が2つ並ぶ(中身が違う)ときは推測しない");
eq(f.pickKata(gl, "2PG-CYJ77C"), null, "CYJ77C(前の年の型式)を CYJ77D の冊子で当てない");
eq(f.bestKata([null, { exact: false }, { exact: true }]), 2, "型式そのままが載っている冊子を、記号違いより先に");
eq(f.bestKata([null, { exact: false }]), 1, "記号違いしか無ければそれ");
eq(f.bestKata([null, null]), -1, "どの冊子にも無ければ一覧のまま");

console.log(ng ? "\n" + ng + "件 NG" : "\nぜんぶ ok");
process.exit(ng ? 1 : 0);
