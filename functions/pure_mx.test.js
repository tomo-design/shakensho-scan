const pure = require("./lib/pure");
test("mxDead: 無いドメインだけ外す", () => {
  expect(pure.mxDead("ENOTFOUND")).toBe(true);
  expect(pure.mxDead("ENODATA")).toBe(true);
  expect(pure.mxDead("ETIMEOUT")).toBe(false);
  expect(pure.mxDead(undefined)).toBe(false);
});
test("dripQueue: 届かない は送らない", () => {
  const d = (status, createdAt) => ({ get: (k) => ({ status, createdAt })[k] });
  expect(pure.dripQueue([d("届かない", 1), d("見込み", 2)]).length).toBe(1);
});
