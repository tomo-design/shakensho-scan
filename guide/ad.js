"use strict";
/*! メカノAI 整備メモの広告枠 © 2026 Cablueie.
    ADS に足す・消すだけで全ページに効く(ページの作り直しは要らない)。
    match に合うページにだけ出し、出す物が無いページでは枠ごと出さない。
    note は任意(小さい字の注意書き)。 */
(function () {
  // 楽天アフィリエイトの直リンク。もしもは 2026-08-23 にこのサイトの登録を消されていて、リンクが全部無効になる
  function rakuten(q) {
    return "https://hb.afl.rakuten.co.jp/hgc/59a74140.436398bd.59a74141.c0c5250f/?pc=" +
      encodeURIComponent("https://search.rakuten.co.jp/search/mall/" + encodeURIComponent(q) + "/");
  }

  var ADS = [
    {
      // SPN(大型車のJ1939)のページには出さない。市販のOBD2診断機は基本的に乗用車用のため
      match: /\/guide\/dtc\/[pbcu]\d[\w-]*\.html$/,
      title: "故障コードを自分で読み取る道具",
      text: "OBD2診断機は、車につなぐと故障コードが見られる道具です。使える車種は商品ごとに違うので、買う前に確認してください。",
      links: [["楽天市場で値段を見る", rakuten("OBD2 診断機 日本語")]]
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
    });
    if (ad.note) add("p", "adNote", ad.note, one);
    box.hidden = false;
  });
})();
