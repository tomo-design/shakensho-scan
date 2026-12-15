/*! メカノAI © 2026 Cablueie. 新しい画面(v2) ③ 入庫・出庫（今のアプリと同じ区分・進み方。試作なのでこの端末だけに残す） */
(function (root) {
  const STEPS = ["入庫", "作業中", "完了", "引渡待"];
  const KINDS = ["車検", "点検", "修理", "板金"];
  const key = c => c.vin || c.plate || c.type || "";
  // 同じ車がもう入庫中なら二重に入れない
  function checkIn(list, car, kind, now) {
    if (!car || !key(car)) throw new Error("車がありません");
    if (list.some(x => !x.outAt && key(x) === key(car))) return list;
    return [{ id: "y" + now.toString(36), plate: car.plate || "", type: car.type || "", vin: car.vin || "",
      expiry: car.expiry || null, kind: KINDS.includes(kind) ? kind : "修理", status: "入庫", inAt: now, outAt: null }].concat(list);
  }
  const map = (list, id, f) => list.map(x => x.id === id ? f(Object.assign({}, x)) : x);
  function next(list, id) { return map(list, id, x => { const i = STEPS.indexOf(x.status); if (i >= 0 && i < STEPS.length - 1) x.status = STEPS[i + 1]; return x; }); }
  function back(list, id) { return map(list, id, x => { const i = STEPS.indexOf(x.status); if (i > 0) x.status = STEPS[i - 1]; return x; }); }
  function checkOut(list, id, now) { return map(list, id, x => { x.outAt = now; return x; }); }
  // 入庫中は古い順（長く置いている車が上）、出庫済みは新しい順で20台まで
  function split(list) {
    const inside = list.filter(x => !x.outAt).sort((a, b) => a.inAt - b.inAt);
    const out = list.filter(x => x.outAt).sort((a, b) => b.outAt - a.outAt).slice(0, 20);
    return { inside, out };
  }
  const days = (from, now) => Math.floor((now - from) / 864e5);
  const api = { STEPS, KINDS, checkIn, next, back, checkOut, split, days };
  if (typeof module !== "undefined") module.exports = api; else root.YardLocal = api;
})(this);
