"use strict";
const { recruitSubject, recruitBody } = require("./pure");
describe("ミツカルAIの募集メール", () => {
  const areas = ["奄美市"];
  test("件名：地域入り（12/11 社長「送って」）", () => {
    expect(recruitSubject({ company: "島田自動車", area: "鹿児島市" }, areas)).toBe("鹿児島市の車の修理の見積もり依頼を、貴社へメールでお届けします（登録無料）");
    expect(recruitSubject({ company: "島田自動車", area: "" }, areas)).toBe("車の修理の見積もり依頼を、貴社へメールでお届けします（登録無料）");
    expect(recruitSubject({ area: "鹿児島県奄美市" }, areas)).toBe("【鹿児島県奄美市】修理の見積もり依頼の受け先を探しています（登録無料）");
    expect(recruitSubject({ area: "奄美市" }, undefined)).not.toContain("【");
  });
  test("本文：名乗り→用件→リンクが先、無料は登録とお届けだけ、電話はしない", () => {
    const b = recruitBody({ company: "島田自動車", area: "鹿児島市" }, "https://x/go.html?l=1", areas);
    expect(b.startsWith("島田自動車 ご担当者様\n\nはじめまして。")).toBe(true);
    expect(b).toContain("島田自動車様へメールでお届け");
    expect(b).not.toMatch(/お電話し|電話は無料|録音/);
    expect(b.indexOf("▼ 登録はこちら\nhttps://x/go.html?l=1")).toBeLessThan(b.indexOf("ミツカルAIは、"));
    expect(b).not.toContain("紹介も無料");
    expect(recruitBody({ area: "奄美市" }, "L", areas)).toContain("奄美市で車の修理の見積もり依頼が来ており");
    expect(recruitBody({}, "L", areas)).toContain("お近くで車の修理先を探しているお客様の見積もり依頼を、貴社へ");
  });
  test("2案（12/16 社長「進めて」）：件名と書き出しだけ変わり、あとの文・依頼のある地域の件名は同じ", () => {
    const l = { company: "島田自動車", area: "鹿児島市" };
    expect(recruitSubject(l, areas, 1)).toBe("島田自動車様｜修理のお客様をご紹介します（登録無料）");
    expect(recruitSubject(l, areas, 2)).toBe("鹿児島市の修理のお客様、受けられますか？｜島田自動車様");
    expect(recruitSubject({ area: "奄美市" }, areas, 1)).toBe("【奄美市】修理の見積もり依頼の受け先を探しています（登録無料）");
    const b1 = recruitBody(l, "https://x/go.html?l=1&v=1", areas, 1), b2 = recruitBody(l, "https://x/go.html?l=1&v=2", areas, 2);
    expect(b1.startsWith("島田自動車 ご担当者様\n\n現役整備士の中江です。\n鹿児島市で修理先をさがしているお客様を、島田自動車様にご紹介します。")).toBe(true);
    expect(b2).toContain("受けていただけるなら、ここから登録できます（無料）。→ https://x/go.html?l=1&v=2");
    const rest = recruitBody(l, "L", areas).slice(recruitBody(l, "L", areas).indexOf("ミツカルAIは、"));
    for (const b of [b1, b2]) { expect(b.endsWith(rest)).toBe(true); expect(b).not.toMatch(/お電話し|電話は無料|録音|紹介も無料/); }
    expect(recruitBody({ area: "奄美市" }, "L", areas, 2)).toContain("現在、奄美市で車の修理の見積もり依頼が来ています。");
  });
});
const { planConfig, tierFromPriceId, pickHighestModel, pickModelsDesc, FLASH_RE, PRO_RE, jstMonth } = require("./pure");

describe("planConfig", () => {
  test("NA=検索なし", () => {
    expect(planConfig({ aiPlan: "na" })).toEqual({ plan: "na", searchCap: 0, seats: 0 });
  });
  test("ターボ=月500・席0", () => {
    expect(planConfig({ aiPlan: "turbo" })).toEqual({ plan: "turbo", searchCap: 500, seats: 0 });
  });
  test("ツインターボ=無制限・席は最低1・既定3", () => {
    expect(planConfig({ aiPlan: "twinturbo" })).toEqual({ plan: "twinturbo", searchCap: -1, seats: 3 });
    expect(planConfig({ aiPlan: "twinturbo", searchSeats: 5 }).seats).toBe(5);
    expect(planConfig({ aiPlan: "twinturbo", searchSeats: 0 }).seats).toBe(3); // 0はfalsyのため既定3
    expect(planConfig({ aiPlan: "twinturbo", searchSeats: -2 }).seats).toBe(1); // 負数はMath.maxで1に丸め
  });
  test("旧データ互換: aiPaidFallback=true は twinturbo 扱い", () => {
    expect(planConfig({ aiPaidFallback: true }).plan).toBe("twinturbo");
  });
  test("未設定/空/nullは na にフォールバック", () => {
    expect(planConfig({}).plan).toBe("na");
    expect(planConfig(null).plan).toBe("na");
    expect(planConfig(undefined).plan).toBe("na");
  });
});

describe("tierFromPriceId", () => {
  const prices = {
    na: { month: "price_na_m", year: "price_na_y" },
    turbo: { month: "price_tb_m", year: "price_tb_y" },
    twinturbo: { month: "price_tw_m", year: "price_tw_y" },
  };
  test("月額・年額どちらでも正しいティアを返す", () => {
    expect(tierFromPriceId("price_na_m", prices)).toBe("na");
    expect(tierFromPriceId("price_tb_y", prices)).toBe("turbo");
    expect(tierFromPriceId("price_tw_m", prices)).toBe("twinturbo");
  });
  test("未知/空/pricesなしは空文字", () => {
    expect(tierFromPriceId("price_unknown", prices)).toBe("");
    expect(tierFromPriceId("", prices)).toBe("");
    expect(tierFromPriceId("price_na_m", null)).toBe("");
  });
});

describe("pickModelsDesc", () => {
  const names = ["gemini-2.5-flash", "gemini-3-flash-preview", "gemini-3.6-flash", "gemini-3.8-flash", "gemini-3.7-flash", "gemini-flash-lite-latest"];
  test("新しい順に3つ(最新が混雑でも1つ前へ下りられる)", () => {
    expect(pickModelsDesc(names, FLASH_RE, 3)).toEqual(["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash"]);
  });
  test("候補が少なければある分だけ", () => {
    expect(pickModelsDesc(["gemini-2.5-flash"], FLASH_RE, 3)).toEqual(["gemini-2.5-flash"]);
  });
  test("無ければ空", () => {
    expect(pickModelsDesc(["gemini-flash-lite-latest"], FLASH_RE, 3)).toEqual([]);
  });
});

describe("pickHighestModel", () => {
  test("flash: 最新バージョン(previewも対象)を選ぶ", () => {
    const names = ["gemini-2.5-flash", "gemini-3-flash-preview", "gemini-flash-lite-latest", "gemini-2.0-flash"];
    expect(pickHighestModel(names, FLASH_RE)).toBe("gemini-3-flash-preview");
  });
  test("小数バージョン比較(3.6 > 3)", () => {
    expect(pickHighestModel(["gemini-3-flash", "gemini-3.6-flash"], FLASH_RE)).toBe("gemini-3.6-flash");
  });
  test("2.5-flash単体(旧404の再現防止の回帰): 他が無ければそれを返す", () => {
    expect(pickHighestModel(["gemini-2.5-flash"], FLASH_RE)).toBe("gemini-2.5-flash");
  });
  test("pro: liteやimageは拾わない", () => {
    const names = ["gemini-3-pro-preview", "gemini-2.5-pro", "gemini-3-pro-image"];
    expect(pickHighestModel(names, PRO_RE)).toBe("gemini-3-pro-preview");
  });
  test("該当なし/空は空文字", () => {
    expect(pickHighestModel(["text-embedding-004"], FLASH_RE)).toBe("");
    expect(pickHighestModel([], FLASH_RE)).toBe("");
    expect(pickHighestModel(null, FLASH_RE)).toBe("");
  });
});

describe("jstMonth", () => {
  test("JST(+9h)でYYYY-MMを返す", () => {
    // 2026-01-31 20:00 UTC = 2026-02-01 05:00 JST → 月境界がJSTで切り替わる
    const t = Date.UTC(2026, 0, 31, 20, 0, 0);
    expect(jstMonth(t)).toBe("2026-02");
  });
  test("UTCとJSTで同月のケース", () => {
    expect(jstMonth(Date.UTC(2026, 5, 15, 3, 0, 0))).toBe("2026-06");
  });
});

test("brevoMailBody: Brevo の送信本文", () => {
  const { brevoMailBody } = require("./pure");
  expect(brevoMailBody("a@x.jp", "メカノAI", "b@y.jp", "件名", "本文", "r@z.jp")).toEqual({
    sender: { email: "a@x.jp", name: "メカノAI" }, to: [{ email: "b@y.jp" }], subject: "件名", textContent: "本文", replyTo: { email: "r@z.jp" } });
  expect(brevoMailBody("a@x.jp", "n", "b@y.jp", "s", "t").replyTo).toBeUndefined();
});

test("dripQueue: 見込みだけを古い順に", () => {
  const { dripQueue } = require("./pure");
  const doc = (id, status, createdAt) => ({ id, get: (k) => ({ status, createdAt })[k] });
  const q = dripQueue([doc("new", "見込み", 3), doc("sent", "アプローチ中", 1), doc("old", "見込み", 2), doc("stop", "配信停止", 0)]);
  expect(q.map((d) => d.id)).toEqual(["old", "new"]);
});

test("brakeBounces: 送った宛先の不達だけ数える", () => {
  const { brakeBounces } = require("./pure");
  const sentTo = new Set(["a@x.jp", "b@y.jp"]);
  expect(brakeBounces([{ email: "A@x.jp" }, { email: "spam@email.cz" }, { email: "b@y.jp" }, {}], sentTo)).toBe(2);
  expect(brakeBounces(undefined, sentTo)).toBe(0);
});

test("emailOnPage: 書き方がちがっても、載っているアドレスだけ見つける", () => {
  const { emailOnPage } = require("./pure");
  expect(emailOnPage('<a href="mailto:Info@Kojo.jp">メール</a>', "info@kojo.jp")).toBe(true);
  expect(emailOnPage("info＠kojo.jp", "info@kojo.jp")).toBe(true);
  expect(emailOnPage("info&#64;kojo.jp", "info@kojo.jp")).toBe(true);
  expect(emailOnPage("info (at) kojo.jp", "info@kojo.jp")).toBe(true);
  expect(emailOnPage("info［アット］kojo.jp", "info@kojo.jp")).toBe(true);
  expect(emailOnPage("sales@kojo.jp", "info@kojo.jp")).toBe(false);
  expect(emailOnPage("info@kojo.jp", "")).toBe(false);
});

test("contactLinks: 同じサイトの問い合わせ・会社概要のリンクだけ拾う", () => {
  const { contactLinks } = require("./pure");
  const html = '<a href="/contact/">x</a><a href="company.html">会社概要</a><a href="/news/">お知らせ</a>' +
    '<a href="https://other.jp/contact">他社</a><a href="mailto:a@b.jp">お問い合わせ</a><a href="/contact/">重複</a><a href="/p?id=3">アクセス</a>';
  expect(contactLinks(html, "https://kojo.jp/top/")).toEqual(["https://kojo.jp/contact/", "https://kojo.jp/top/company.html", "https://kojo.jp/p?id=3"]);
});
