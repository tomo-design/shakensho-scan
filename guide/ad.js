"use strict";
/*! メカノAI 整備メモの広告枠 © 2026 Cablueie.
    ADS に足す・消すだけで全ページに効く(ページの作り直しは要らない)。
    match に合うページにだけ出し、出す物が無いページでは枠ごと出さない。
    note は任意(小さい字の注意書き)。 */
(function () {
  // 楽天アフィリエイトの直リンク。もしもは 2026-08-23 にこのサイトの登録を消されていて、リンクが全部無効になる
  function rakuten(q) {
    return "https://hb.afl.rakuten.co.jp/hgc/59a6d478.2a5645a7.59a6d479.803852e8/?pc=" +
      encodeURIComponent("https://search.rakuten.co.jp/search/mall/" + encodeURIComponent(q) + "/");
  }

  // A8.net。リンクの文は広告主が決めた物なので、1字も変えない(3つ目は数えるための1x1の画像)
  function a8(mat) { return "https://px.a8.net/svt/ejp?a8mat=" + mat; }

  var ADS = [
    {
      // SPN(大型車のJ1939)のページには出さない。市販のOBD2診断機は基本的に乗用車用のため
      match: /\/guide\/dtc\/[pbcu]\d[\w-]*\.html$/,
      title: "故障コードを自分で読み取る道具",
      text: "OBD2診断機は、車につなぐと故障コードが見られる道具です。使える車種は商品ごとに違うので、買う前に確認してください。",
      links: [["楽天市場で値段を見る", rakuten("OBD2 診断機 日本語")]]
    },
    {
      match: /\/guide\/symptom\/(battery|no-crank|hard-start|brake-lamp-stopper)\.html$/,
      title: "出先でバッテリーが上がった時",
      text: "来てくれる業者に頼む方法もあります。料金と来られる場所は、申し込む前に確認してください。",
      links: [["２４時間緊急かけつけ！【カーバッテリー１１０番】", a8("4BIW00+BPIZE2+39GM+4SNX5E"), "https://www11.a8.net/0.gif?a8mat=4BIW00+BPIZE2+39GM+4SNX5E"]]
    },
    {
      // 直すお金が大きくなりやすい症状のページだけ
      match: /\/guide\/symptom\/(blue-smoke|white-smoke|oil-leak|coolant-leak|overheat|knock-noise|transmission|stall|low-power)\.html$/,
      title: "直すか、手放すか迷った時",
      text: "修理の見積もりが高い時は、今の車がいくらになるかを知ってから決める方法もあります。",
      links: [["電話一本で無料査定・高価買取【カーネクスト】", a8("4BIZX5+G4HPWQ+32YG+HV7V6"), "https://www10.a8.net/0.gif?a8mat=4BIZX5+G4HPWQ+32YG+HV7V6"]],
      note: "受け付けていない地域があります（離島など）。"
    }
  ];

  var box = document.getElementById("ad");
  if (!box) return;
  function add(tag, cls, text, to) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return to.appendChild(el);
  }
  ADS.forEach(function (ad) {
    if (!ad.match.test(location.pathname)) return;
    var one = add("div", "adOne", "", box);
    add("div", "adH", ad.title, one);
    add("p", "", ad.text, one);
    var row = add("div", "adBtns", "", one);
    ad.links.forEach(function (l) {
      var a = add("a", "", l[0], row);
      a.href = l[1]; a.target = "_blank"; a.rel = "sponsored nofollow noopener";
      if (l[2]) {
        a.style.whiteSpace = "normal";
        var px = add("img", "", "", one);
        px.src = l[2]; px.width = px.height = 1; px.alt = ""; px.style.display = "block";
      }
    });
    if (ad.note) add("p", "adNote", ad.note, one);
    box.hidden = false;
  });
})();
