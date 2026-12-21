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
// 排ガス記号違いは別の型式(本物の166冊で、同じ冊子に DBA-SH5/CBA-SH5 のような NA・ターボ違いが42組並んでいた)
eq(f.pickKata(kl, "3BF-VR2E26", { stamp: "VR2E26" }), null, "排ガス記号だけ違う型式は選ばない");
eq(f.pickKata(kl, "LDF-CVR2E26", { stamp: "VR2E26" }), null, "車台番号の記号が同じでも排ガス記号が違えば選ばない");
eq((f.pickKata(kl, "CBA-CKS2E26", { stamp: "KS2E26" }) || {}).t, "CBA-KS2E26", "車台番号の記号で当てるときも KS2E26 と KS4E26 を取り違えない");
eq(f.pickKata(kl, "5BA-LA650S"), null, "一覧に無い型式は選ばない(一覧のまま開く)");
eq((f.pickKata(f.kataLinks(menuHref + '<a href="data/x.html">CBF-VR2E26</a>', BASE), "CBF-CVR2E26", { stamp: "VR2E26" }) || {}).amb, true, "車台番号の記号で当たるページが2つあれば推測しない");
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
eq((f.pickKata(gl, "2PG-CYY77DU") || {}).amb, true, "変速機の注記で分かれる型式は決めない(一覧を開く)");
eq((f.pickKata(gl, "2PG-EXD52CD") || {}).amb, true, "同じ型式が2つ並ぶ(中身が違う)ときは推測しない");
eq(f.pickKata(gl, "2PG-CYJ77C"), null, "CYJ77C(前の年の型式)を CYJ77D の冊子で当てない");
const bk = (ks) => { const b = f.bestKata(ks); return b.i + (b.list ? " 一覧" : ""); };
eq(bk([null, { exact: false, u: "a" }, { exact: true, u: "b" }]), "2", "型式そのままが載っている冊子を、車台番号の記号で当てた冊子より先に");
eq(bk([null, { exact: false, u: "a" }]), "1", "車台番号の記号で当てた冊子しか無ければそれ");
eq(bk([{ exact: false, u: "a" }, { amb: true, exact: true }]), "1 一覧", "型式は載っているが決められない冊子があれば、その冊子の一覧(よその冊子に行かない)");
// BRZ DBA-ZC6(本物): 2014年版はグレード・変速機で分かれ、2013年版は RA だけの1ページ
eq(bk([{ amb: true, exact: true }, { exact: true, u: "ra" }]), "0 一覧", "年式に近い冊子で決められなければ、よその年の冊子の1ページに行かない");
eq(bk([{ exact: true, u: "ra" }, null, { amb: true, exact: true }]), "0 一覧", "年式に近い冊子に1ページしか無くても、ほかの年の冊子で分かれていれば一覧(2013年の BRZ)");
eq(bk([{ exact: false, u: "a" }, { amb: true, exact: false }]), "0 一覧", "車台番号の記号で当てる型式も、ほかの冊子で分かれていれば一覧");
eq((f.pickKata(gl, "2PG-EXD52CD") || {}).exact, true, "決められないときも、型式そのものが載っていたことは返す");
eq(bk([null, null]), "-1", "どの冊子にも無ければ一覧のまま");
const gk = f.kataPick(f.tagKata(gl), { kata: "2PG-CYJ77D" });
eq(gk && gk.ten, "https://faines.jaspa.or.jp" + TOC + "data/t3.html", "新しい冊子: 定期点検整備基準は同じ番号の tN.html");

/* 古い冊子(日産 AD 2013): tochtml2.htm に 見出し「型式別主要諸元」→複数型式の1ページ、「点検整備基準」→型式ごとのページ */
const NIS = "/enduser/system/files/maintenance/service/nissan/nis1328/toc/";
const toc = (rows) => rows.map(([h, t]) => '<tr><td><img src="file.gif"></td><td nowrap><a target="doc" href="./data/' + h + '">\n' + t + '\n</a></td></tr>').join("");
const ad13 = f.tagKata(f.kataLinks(toc([["2.htm", "サービス・データ\n\n2013年\n国産自動車\n日産\nAD"], ["3.htm", "型式別主要諸元"],
  ["4.htm", "[AD]　CBE-VAY12　DBF-VY12　DBF-VZNY12　DBF-VY12　CBF-VJY12　DBF-VZNY12"], ["5.htm", "点検整備基準"],
  ["6.htm", "[AD] CBE-VAY12"], ["7.htm", "[AD] DBF-VY12"], ["8.htm", "[AD] DBF-VZNY12"],
  ["9.htm", "[AD EXPERT] DBF-VY12"], ["10.htm", "[AD EXPERT] CBF-VJY12"], ["11.htm", "[AD EXPERT] DBF-VZNY12"]]), NIS + "tochtml2.htm"));
const D = "https://faines.jaspa.or.jp" + NIS + "data/";
const ad = f.kataPick(ad13, { kata: "DBF-CVY12", stamp: "VY12", model: "日産 AD" });
eq(ad && [ad.u, ad.t, ad.exact, ad.ten].join(" "), D + "4.htm DBF-VY12 false " + D + "5.htm",
  "古い冊子: DBF-CVY12(車台番号VY12)→ 主要諸元はまとめページ、点検は AD / AD EXPERT で決められないので点検整備基準の一覧");
// 手で打った型式(全角ハイフン・長音・空白)も区切りとして読む
["DBF－CVY12", "DBFーCVY12", "DBF CVY12", "ＤＢＦ‐ＣＶＹ１２"].forEach((k) =>
  eq((f.kataPick(ad13, { kata: k, stamp: "VY12" }) || {}).t, "DBF-VY12", "型式の区切り: " + k));
const adx = f.kataPick(ad13, { kata: "DBF-VY12", stamp: "VY12", model: "" });
eq(adx && adx.ten, D + "5.htm", "点検が AD / AD EXPERT で決められなければ点検整備基準の一覧へ");
const ad2 = f.kataPick(ad13, { kata: "CBE-VAY12", model: "日産 AD" });
eq(ad2 && [ad2.u, ad2.exact, ad2.ten].join(" "), D + "4.htm true " + D + "6.htm", "型式そのままなら exact、点検は1つに決まる");
eq(f.kataPick(ad13, { kata: "5BA-LA650S", stamp: "LA650S" }), null, "載っていない車は当てない(見出しや表紙に当てない)");
eq(adx && adx.tenCh && adx.tenCh.map((c) => c.t).join("/"), "AD/AD EXPERT", "点検が AD / AD EXPERT で分かれていれば、車名で選んでもらう");
/* 古い冊子(いすゞ フォワード): 点検整備基準が同じ型式で標準キャブ・ワイドキャブに分かれる(2026-12-21 社長の写真) */
const ISZ = "/enduser/system/files/maintenance/service/isuzu/isz1401/toc/", DI = "https://faines.jaspa.or.jp" + ISZ + "data/";
const fwd = f.tagKata(f.kataLinks(toc([["3.htm", "型式別主要諸元"], ["4.htm", "[フォワード] TKG-FRR90S1 TKG-FRR90S2 QKG-FVZ34U2"], ["5.htm", "点検整備基準"],
  ["6.htm", "[フォワード] TKG-FRR90S1 標準キャブ"], ["7.htm", "[フォワード] TKG-FRR90S1 ワイドキャブ"], ["8.htm", "[フォワード] TKG-FRR90S2 標準キャブ"],
  ["9.htm", "TKG-FRR90S2"], ["10.htm", "TKG-FRR90S2"]]), ISZ + "tochtml2.htm"));
const fw = f.kataPick(fwd, { kata: "TKG-FRR90S1", stamp: "FRR90" });
eq(fw && [fw.u, fw.ten, fw.tenCh.map((c) => c.t + "=" + c.u.replace(DI, "")).join(",")].join(" "), DI + "4.htm " + DI + "5.htm 標準キャブ=6.htm,ワイドキャブ=7.htm",
  "同じ型式が標準キャブ・ワイドキャブに分かれていれば、一覧に加えて選択肢を返す");
const fw2 = f.kataPick(fwd, { kata: "TKG-FRR90S2" });
eq(fw2 && [fw2.ten, fw2.tenCh].join(" "), DI + "5.htm ", "名前で区別できない(型式だけの行が重なる)ときは選択肢を出さず一覧のまま");
const ad07 = f.tagKata(f.kataLinks(toc([["3.htm", "型式別主要諸元"], ["4.htm", "[AD] DBE-VAY12 DBF-VY12"], ["5.htm", "[ADエキスパート] DBF-VY12 CBF-VJY12"],
  ["6.htm", "点検整備基準"], ["7.htm", "[AD] DBE-VAY12"], ["8.htm", "[AD／ADエキスパート] DBF-VY12"], ["9.htm", "[ADエキスパート] CBF-VJY12"]]), NIS + "tochtml2.htm"));
const e1 = f.kataPick(ad07, { kata: "DBF-VY12", model: "日産 AD" }), e2 = f.kataPick(ad07, { kata: "DBF-VY12", model: "日産 ADエキスパート" });
// 車名(店で覚えた推定の名前)は当てにしない。同じ型式が AD と ADエキスパート の別ページなら型式の一覧
eq([e1 && e1.amb, e2 && e2.amb].join(" "), "true true", "同じ型式が AD と ADエキスパート の別ページなら、車名に頼らず一覧を開く");
// 本物の BRZ の作り(2013年版: 主要諸元 [BRZ] の1ページ・点検は RA 用の1ページ／2014年版: グレード・変速機で6ページ)
const BRZ = "/enduser/system/files/maintenance/service/fuji/";
const brz13 = f.tagKata(f.kataLinks(toc([["3.htm", "型式別主要諸元"], ["4.htm", "[BRZ] DBA-ZC6"], ["5.htm", "点検整備基準"],
  ["6.htm", "[BRZ（6MT FR）：RA、RA Racing] DBA-ZC6"]]), BRZ + "fus1404/toc/tochtml2.htm"));
const brz14 = f.kataLinks(["RA", "RA-Racing", "R 6MT", "R 6AT", "S 6MT", "S 6AT"].map((g, i) =>
  '<a href="data/k' + (i + 1) + '.html">DBA-ZC6(' + g + ')</a>').join(""), BRZ + "fus1408/toc/menu.html");
const qz = { kata: "DBA-ZC6", stamp: "ZC6" };
eq(bk([f.kataPick(brz13, qz), f.kataPick(brz14, qz)]), "0 一覧", "BRZ 2013年の車: 2013年版の RA のページに行かず一覧");

/* 166冊の調べ(2026-12)で見つかった作り */
// 2015年版(日産 ジューク 2014): href ="…" と = の前に空白。全角かっこでグレード
const JK = "/enduser/system/files/maintenance/service/nissan/nis1508/toc/";
const juke = f.tagKata(f.kataLinks(["DBA-YF15（15RSグレード）", "DBA-YF15（15RXグレード）", "CBA-F15", "CBA-NF15（16GT FOURグレード）"].map((k, i) =>
  '<li class="li2_off" id="' + (i + 1) + '" onclick="JavaScript:changeStyle(\'' + (i + 1) + '\')"><a href ="data/k' + (i + 1) + '.html" target="doc"> ' + k + '</a></li>').join("\n"), JK + "menu.html"));
eq(juke.length, 4, "href =\"…\"(空白あり)のリンクも拾う");
const jk = f.kataPick(juke, { kata: "CBA-F15", stamp: "F15", model: "日産 ジューク" });
eq(jk && [jk.u, jk.ten].join(" "), "https://faines.jaspa.or.jp" + JK + "data/k3.html https://faines.jaspa.or.jp" + JK + "data/t3.html", "2015年版: CBA-F15 → k3 / t3");
eq((f.kataPick(juke, { kata: "DBA-YF15", stamp: "YF15" }) || {}).amb, true, "グレードで分かれる型式は一覧のまま");
eq(f.kataLinks('<a href=data/k9.html target=doc>CBA-F15</a>', JK + "menu.html")[0].u, "https://faines.jaspa.or.jp" + JK + "data/k9.html", "引用符なしの href も拾う");
eq(f.subPages('<FRAMESET><FRAME name="toc" SRC = "tochtml2.htm"><frame src=top.html></FRAMESET>', JK + "frame2.htm").join(" "), JK + "tochtml2.htm " + JK + "top.html", "frame の src も空白・引用符なしを拾う");
const longT = "[ギガ] " + Array.from({ length: 40 }, (_, i) => "PDG-CYZ77S" + i + "J").join(" ");
const lk = f.kataLinks('<a href="data/4.htm">' + longT + '</a>', JK + "menu.html")[0].t;
eq(lk.length <= 300 && /J$/.test(lk), true, "長いリンク文は型式の途中で切らない");
// 日本語の注記(教習車)で分かれるのも、車検証からは決められない(トヨタ カローラアクシオ 2020)
const ax = f.kataLinks(["3BA-NZE161(教習車)", "5BA-NRE161", "3BA-NZE161"].map((k, i) => '<a href="data/k' + (i + 1) + '.html">' + k + '</a>').join(""), JK + "menu.html");
eq((f.pickKata(ax, "3BA-NZE161") || {}).amb, true, "教習車の注記で分かれる型式も決めない(一覧を開く)");
// 3文字の車台記号(ホンダ N-ONE 2025: 5BA-JG3)。排ガス記号違い・車台記号違いには当てない
const no = f.kataLinks(["5BA-JG3", "5BA-JG4", "ZAA-JG5"].map((k, i) => '<a href="data/k' + (i + 1) + '.html">' + k + '</a>').join(""), JK + "menu.html");
eq(f.pickKata(no, "6BA-JG3", { stamp: "JG3" }), null, "排ガス記号違い(6BA-JG3 と 5BA-JG3)には当てない");
eq(f.pickKata(no, "6BA-JG6", { stamp: "JG6" }), null, "JG6 は JG3/JG4/JG5 に当てない");
// トラックは車台番号の記号が型式の頭だけ(U-NRR32C の車台番号 NRR32-…)。U-NRR32 しか無い冊子で U-NRR32 に当てない
const nr = f.kataLinks('<a href="data/4.htm">[エルフ] U-NRR32 U-NKR66E</a>', JK + "menu.html");
eq(f.pickKata(nr, "U-NRR32C", { stamp: "NRR32" }), null, "車台番号の記号が型式の頭だけのときは、それで当てない");
// 手で打った・排ガス記号の無い型式でも同じ(全角ハイフン・長音・空白、AIが車種記号だけ答えたとき)
["U－NRR32C", "UーNRR32C", "U NRR32C", "NRR32C"].forEach((k) => eq(f.pickKata(nr, k, { stamp: "NRR32" }), null, "車台番号の記号が型式の頭だけ: " + k));
const cr = f.kataLinks('<a href="data/4.htm">[カローラ] UA-NZE120 UA-NZE121 UA-ZZE122</a>', JK + "menu.html");
["UA－NZE121G", "NZE121G"].forEach((k) => eq(f.pickKata(cr, k, { stamp: "NZE121" }), null, "カローラフィールダー " + k + " をセダン UA-NZE121 に当てない"));
eq(f.pickKata(nr, "KC-NRR32", { stamp: "NRR32" }), null, "排ガス記号違い(KC と U)にも当てない");
// 1990年代(スズキ エスクード 1995): 点検整備基準しか無い。その型式の点検ページを開く
const es = f.tagKata(f.kataLinks(toc([["2.htm", "サービス・データ 1995 国産自動車 スズキ エスクード"], ["3.htm", "点検整備基準"],
  ["4.htm", "[エスクード] E-TA11W,E-TD11W"], ["5.htm", "[エスクード] KD-TA31W,KD-TD31W"]]), NIS + "tochtml2.htm"));
const esk = f.kataPick(es, { kata: "E-TD11W", stamp: "TD11W", model: "スズキ エスクード" });
eq(esk && [esk.u, esk.ten].join(" "), D + "4.htm ", "点検整備基準だけの冊子は、その型式の点検ページ");
// 点検は主要諸元で当てた型式そのものだけ(いすゞ ギガ 2007: 点検には PKG- しか無い)
const g7 = f.tagKata(f.kataLinks(toc([["3.htm", "型式別主要諸元"], ["5.htm", "[ギガ 6×2 リーフサス] PDG-CYM77R8 PKG-CYM77R8"], ["10.htm", "点検整備基準"],
  ["18.htm", "[ギガ 6×2 リーフサス フルキャブ 8mボデー 12速スムーサー] PKG-CYM77R8"]]), NIS + "tochtml2.htm"));
const g7a = f.kataPick(g7, { kata: "PDG-CYM77R8", stamp: "CYM77R8", model: "いすゞ ギガ" });
const g7b = f.kataPick(g7, { kata: "PKG-CYM77R8", stamp: "CYM77R8", model: "いすゞ ギガ" });
eq([g7a && g7a.ten, g7b && g7b.ten].join(" "), D + "10.htm " + D + "18.htm", "PDG の点検は PKG のページにせず点検整備基準の一覧へ");

/* 型式の一覧の取り方(通信の代わりに core.fetchPath を差し替える)。取れなかったのに「無かった」を7日ためない */
(async () => {
  const core = require("./faines_core");
  const keep = [core.fetchPath, core.readText];
  const site = {};
  core.fetchPath = async (tid, p) => {
    const v = site[p];
    if (v === "throw") throw new Error("net");
    return { path: p, res: { status: v ? v.status : 404, headers: { get: () => "text/html" }, _t: v ? v.html : "" } };
  };
  core.readText = async (res) => ({ text: res._t });
  const DET = "/enduser/contents/1/detail", MENU = "/enduser/contents/1/toc/menu.html", TOP = "/enduser/contents/1/toc/top.html";
  const run = async () => { try { return (await f.kataMenuRaw("t", DET)).length; } catch (e) { return "投げた"; } };
  site[DET] = { status: 200, html: '<frameset><frame name="toc" src="toc/menu.html"><frame name="doc" src="toc/top.html"></frameset>' };
  site[MENU] = "throw"; site[TOP] = { status: 200, html: "<p>top</p>" };
  eq(await run(), "投げた", "左の一覧の窓だけ取れなかったら、ためずに投げる");
  site[MENU] = { status: 503, html: "<h1>Service Unavailable</h1>" };
  eq(await run(), "投げた", "エラーの画面(503)も取れなかった扱い");
  site[MENU] = { status: 200, html: '<a href ="data/k1.html" target="doc"> CBA-F15</a>' }; delete site[TOP];
  eq(await run(), 1, "一覧が取れれば、ほかの窓が404でも返す");
  site[DET] = { status: 200, html: "<p>型式の一覧が無い作り</p>" };
  eq(await run(), 0, "取れて型式が無いだけなら空(ためてよい)");
  site[DET] = "throw";
  eq(await run(), "投げた", "最初のページが取れなければ投げる");
  // ログインできないとき(e.faines)は、ためずにそのまま投げる(残りの冊子でログインし直さないため)
  site[DET] = { status: 200, html: "" };
  core.fetchPath = async () => { const e = new Error("login"); e.faines = true; throw e; };
  eq(await f.kataMenuRaw("t", DET).then(() => "返した", (e) => (e.faines ? "faines" : "別")), "faines", "ログインできないエラーは投げる");
  core.fetchPath = keep[0]; core.readText = keep[1];

  /* 上位5冊: ためてある一覧を先に見て、ためてない冊子は1冊目をひとりで読み(ログイン1回)、残りはまとめて読む。
     分かれている冊子があれば止める・ログインできなければ止める・時間切れで止める。
     読み切れなかったら cut(読めなかった冊子で分かれているかもしれないので、find はページに行かず一覧) */
  const seen = [];
  const look = (ans) => (x) => { seen.push(x.id); const a = ans[x.id]; return a instanceof Error ? Promise.reject(a) : a === "hang" ? new Promise(() => {}) : Promise.resolve(a); };
  const R = [1, 2, 3, 4, 5, 6].map((id) => ({ id: id }));
  const bad = Object.assign(new Error("login"), { faines: true });
  const cut = (ks) => (ks.cut ? " 読み切れず" : "");
  let ks = await f.scanBooks(R, look({ 1: null, 2: { exact: true, u: "b" }, 3: { exact: true, u: "c" } }), 1000);
  eq(seen.join(",") + " " + ks.length + " " + bk(ks) + cut(ks), "1,2,3,4,5 5 1", "型式が1ページに決まっても、ほかの年の冊子も見る(上位5冊まで)");
  // 同時に読むのは、1冊目が読めて(ログインが済んで)から
  let fly = 0, maxFirst = 0, maxAll = 0, first = false;
  const slow = (x) => { fly++; maxAll = Math.max(maxAll, fly); if (!first) maxFirst = Math.max(maxFirst, fly);
    return new Promise((r) => setTimeout(() => { fly--; first = true; r(x.id === 1 ? { exact: true, u: "a" } : null); }, 30)); };
  const t1 = Date.now(); ks = await f.scanBooks(R, slow, 1000);
  eq([maxFirst, maxAll, bk(ks) + cut(ks), Date.now() - t1 < 120].join(" "), "1 4 0 true", "1冊目はひとりで読み、残り4冊はまとめて読む(5冊を1冊ずつより早い)");
  // BRZ 2013年の車: 2013年版(1ページ)のほかに 2014年版(分かれている)が読めなければ、RA のページに行かない
  seen.length = 0; ks = await f.scanBooks(R, look({ 1: { exact: true, u: "ra" }, 2: bad }), 1000);
  eq(bk(ks) + cut(ks), "0 読み切れず", "ログインが通らない(ためてある一覧も無い)冊子があれば読み切れず");
  seen.length = 0; ks = await f.scanBooks(R, look({ 1: { exact: true, u: "ra" }, 2: "hang" }), 150);
  eq(bk(ks) + cut(ks), "0 読み切れず", "時間切れで読めなかった冊子があれば読み切れず");
  seen.length = 0; ks = await f.scanBooks(R, look({ 1: { exact: true, u: "ra" }, 2: new Error("net") }), 1000);
  eq(seen.join(",") + " " + bk(ks) + cut(ks), "1,2,3,4,5 0 読み切れず", "取れなかった冊子があれば読み切れず");
  seen.length = 0; ks = await f.scanBooks(R, look({ 1: { exact: true, u: "a" }, 3: { amb: true, exact: true }, 4: { exact: true, u: "d" } }), 1000);
  eq(bk(ks) + cut(ks), "0 一覧", "ほかの年の冊子で分かれていれば一覧");
  seen.length = 0; ks = await f.scanBooks(R, look({ 1: { amb: true, exact: true }, 2: { exact: true, u: "b" } }), 1000);
  eq(seen.join(",") + " " + bk(ks), "1 0 一覧", "1冊目で型式が分かれていれば、残りは読まずにその冊子の一覧");
  seen.length = 0; ks = await f.scanBooks(R, look({ 1: bad, 2: { exact: true, u: "b" } }), 1000);
  eq(seen.join(",") + cut(ks), "1 読み切れず", "ログインできなければ残りを読まない(まとめて読みに行かない)");
  seen.length = 0; ks = await f.scanBooks(R, look({ 1: new Error("net"), 2: { exact: false, u: "b" } }), 1000);
  eq(seen.join(",") + " " + bk(ks) + cut(ks), "1,2,3,4,5 1 読み切れず", "取れない冊子は飛ばして続ける(読めるまで1冊ずつ)");
  seen.length = 0; const t0 = Date.now(); ks = await f.scanBooks(R, look({ 1: "hang" }), 150);
  eq(seen.join(",") + cut(ks) + " " + (Date.now() - t0 < 1000), "1 読み切れず true", "応答が無ければ時間切れで止める");
  seen.length = 0; ks = await f.scanBooks(R.slice(0, 2), look({ 1: { exact: true, u: "a" }, 2: null }), 1000);
  eq(seen.join(",") + " " + bk(ks) + cut(ks), "1,2 0", "冊子を全部読めれば(載っていない冊子があっても)そのページ");
  // ためてある一覧(peek)は先に見る。ためてない冊子だけFAINESへ
  const peek = (have) => (x) => (x.id in have ? Promise.resolve(have[x.id]) : Promise.reject(bad));
  seen.length = 0; ks = await f.scanBooks(R, look({}), 1000, peek({ 1: { exact: true, u: "ra" }, 2: { amb: true, exact: true } }));
  eq(seen.join(",") + " " + bk(ks) + cut(ks), " 0 一覧", "ためてある一覧で分かれていれば、FAINESに行かずに一覧");
  seen.length = 0; ks = await f.scanBooks(R, look({ 2: null }), 1000, peek({ 1: { exact: true, u: "a" }, 3: null, 4: null, 5: null }));
  eq(seen.join(",") + " " + bk(ks) + cut(ks), "2 0", "ためてない冊子だけ読む");
  seen.length = 0; ks = await f.scanBooks(R, look({ 2: bad }), 1000, peek({ 1: { exact: true, u: "a" } }));
  eq(seen.join(",") + " " + bk(ks) + cut(ks), "2 0 読み切れず", "ログインが通らない会社: ためてない冊子があれば読み切れず(1回で止める)");
  console.log(ng ? "\n" + ng + "件 NG" : "\nぜんぶ ok");
  process.exit(ng ? 1 : 0);
})();
