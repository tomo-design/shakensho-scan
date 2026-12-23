/* 入庫管理の同期テスト: app.js / cloud.js の本物の関数を切り出し、端末を何台か並べて動かす。
   実行: node lib/intake-sync.test.js */
const fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const read = f => fs.readFileSync(path.join(__dirname, "..", f), "utf8").replace(/\r\n/g, "\n");
const APP = read("app.js"), CLOUD = read("cloud.js");
const fn = name => { const i = APP.indexOf("\nfunction " + name + "("); assert(i >= 0, name + " が app.js に無い"); const nl = APP.indexOf("\n", i + 1); const line = APP.slice(i, nl); return line.endsWith("}") ? line : APP.slice(i, APP.indexOf("\n}", i) + 2); };
const cut = (a, b) => { const i = CLOUD.indexOf(a), j = CLOUD.indexOf(b, i); assert(i >= 0 && j > i, a); return CLOUD.slice(i, j); };
const SRC = ["getHistory", "dedupeHistory", "normPlate", "newRid", "findHistEntry", "addHistory", "rawComments", "cmtKey", "mergeComments", "mergeConfirms", "mergeKarte", "setIntake", "clearIntake", "cycleFee", "feeStateOf"].map(fn).join("\n")
  + "\n" + cut("  function vinKey(r)", "  function stopSync()") + "\n" + cut("    pushRecord(r) {", "    deleteRecord(r) {").replace(/^    (pushRecord|updateRecordFields)\(/gm, "Cloud.$1 = function (").replace(/^    },$/gm, "};");

let now = 1e12;   // 全端末共通の実時刻。端末ごとに skew でずらす
const copy = o => JSON.parse(JSON.stringify(o));
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)); };
function server() { return { docs: {}, subs: [], writes: 0 }; }
function device(sv, skew) {
  const ls = {}; const dv = { online: true };
  const col = (name) => ({
    doc: id => ({ id, get _n() { return name; }, set: async (v, o) => put(name, id, v), collection: col }),
    get: async () => snap(name),
    onSnapshot: cb => { const s = { name, cb, dv }; sv.subs.push(s); setImmediate(() => cb(snap(name))); return () => { sv.subs = sv.subs.filter(x => x !== s); }; },
  });
  const ds = name => Object.keys(sv.docs).filter(k => k.startsWith(name + "/")).sort();
  const snap = name => { const a = ds(name).map(k => { const id = k.slice(name.length + 1); return { id, ref: col(name).doc(id), data: () => copy(sv.docs[k]) }; }); return { size: a.length, docs: a, forEach: f => a.forEach(f) }; };
  const put = (name, id, v) => {
    if (!dv.online) return new Promise(() => {});
    Object.keys(v).forEach(k => assert(v[k] !== undefined, "Firestoreはundefinedを受け付けない: " + k));
    const k = name + "/" + id, before = JSON.stringify(sv.docs[k]); sv.docs[k] = Object.assign({}, sv.docs[k], copy(v));
    if (JSON.stringify(sv.docs[k]) !== before) { sv.writes++; fire(name); }
  };
  const fire = name => sv.subs.filter(s => s.name === name && s.dv.online).forEach(s => setImmediate(() => s.cb(snapOf(s, name))));
  const snapOf = (s, name) => snap(name);
  const db = { collection: col, runTransaction: async f => { if (!dv.online) throw new Error("offline"); const w = []; await f({ get: async r => ({ exists: !!sv.docs[r._n + "/" + r.id], data: () => copy(sv.docs[r._n + "/" + r.id]) }), set: (r, v) => w.push([r, v]) }); w.forEach(([r, v]) => put(r._n, r.id, v)); } };
  const D = class extends Date { constructor(...a) { a.length ? super(...a) : super(now + (skew || 0)); } static now() { return now + (skew || 0); } };
  const Cloud = { active: true };
  const ctx = { console, Date: D, JSON, setImmediate, localStorage: { getItem: k => (k in ls ? ls[k] : null), setItem: (k, v) => { ls[k] = String(v); } },
    LS: { hist: "h" }, INTAKE_KINDS: { "車検": {}, "修理": {} }, FEE_STATES: { unpaid: 1, paid: 1, advance: 1 }, FEE_ORDER: ["unpaid", "paid", "advance"], current: null, db, Cloud, profile: { tenantId: "t" }, firebase: {}, $: () => null,
    curTid: () => "t", renderHistory() {}, renderIntakeBoard() {}, markIntakeSeen() {}, noEmail: s => s,
    unsubVeh: null, unsubRec: null, unsubPlan: null, unsubKnow: null, unsubTz: null, unsubJoin: null, unsubTenant: null, unsubMembers: null, stopSync() { sv.subs = sv.subs.filter(s => s.dv !== dv); } };
  ctx.window = ctx; vm.createContext(ctx); vm.runInContext(SRC, ctx);
  dv.x = ctx; dv.start = async () => { await ctx.startSync("t"); await settle(); };
  dv.car = v => ctx.getHistory().find(h => h.vin === v || h.rid === v);
  dv.inYard = v => ctx.getHistory().some(h => (h.vin === v || h.rid === v) && h.intakeKind && !h.intakeOut);
  return dv;
}
const V = "ABC1-0001";
const tick = async (ms) => { now += ms || 60000; await settle(); };
async function pair(skewB) {
  const sv = server(), a = device(sv), b = device(sv, skewB);
  await a.start(); await b.start();
  a.x.addHistory({ vin: V, plate: "沖縄 500 あ 1", type: "T" }); await tick();
  a.x.setIntake(a.car(V).rid, "車検"); await tick();
  assert(b.inYard(V), "前提: B でも入庫中");
  return { sv, a, b };
}
const cases = {
  "ふつうの出庫は両方から消える": async () => {
    const { a, b } = await pair(); a.x.clearIntake(a.car(V).rid); await tick();
    assert(!a.inYard(V) && !b.inYard(V));
  },
  "電波の無い所で出庫 → その間に別の端末が同じ車を更新 → 戻らない": async () => {
    const { sv, a, b } = await pair(); a.online = false; a.x.clearIntake(a.car(V).rid); await tick();
    b.x.cycleFee(b.car(V).rid); await tick();
    a.online = true; await a.start(); await tick();
    assert(!a.inYard(V), "出庫した端末で再表示された"); assert(!b.inYard(V), "別の端末に出庫が届かない");
    assert.strictEqual(a.car(V).feeStatus, "paid", "別の端末の更新は受け取る");
    const w = sv.writes; await tick(); assert.strictEqual(sv.writes, w, "書き込みが止まらない");
  },
  "時計が進んだ端末が入庫を付けた車も、出庫したら戻らない": async () => {
    const sv = server(), a = device(sv), b = device(sv, 10 * 60000); await a.start(); await b.start();
    b.x.addHistory({ vin: V, type: "T" }); await tick(); b.x.setIntake(b.car(V).rid, "修理"); await tick();
    b.online = false; a.x.clearIntake(a.car(V).rid); await tick();
    b.x.cycleFee(b.car(V).rid); b.online = true; await b.start(); await tick();
    assert(!a.inYard(V) && !b.inYard(V), "再表示された");
  },
  "同じ車の記録が2つ(車台番号を後から入れた)残っていても戻らない": async () => {
    const { sv, a, b } = await pair(); const rid = a.car(V).rid;
    const old = copy(sv.docs["records/ABC1_0001"]); old.vin = null; sv.docs["records/" + rid] = old;
    a.x.clearIntake(rid); await tick();
    sv.docs["records/" + rid].updatedAt = now; sv.docs["records/" + rid].staff = "x"; a.x.cycleFee(rid); await tick(); await tick();
    assert(!a.inYard(V) && !b.inYard(V), "再表示された");
    const w = sv.writes; await tick(); await tick(); assert.strictEqual(sv.writes, w, "書き込みが止まらない");
  },
  "車台番号の読み違えで2行になった車は、1回の出庫で両方とも全端末から消える": async () => {
    const { a, b } = await pair();
    a.x.addHistory({ vin: "ABC1-0007", plate: "沖縄500あ1", type: "T" }); await tick(); a.x.setIntake(a.car("ABC1-0007").rid, "車検"); await tick();
    assert(b.inYard(V) && b.inYard("ABC1-0007"), "前提: 2行ある");
    b.x.clearIntake(b.car("ABC1-0007").rid); await tick();
    [a, b].forEach(d => assert(!d.inYard(V) && !d.inYard("ABC1-0007"), "片方が残った"));
  },
  "下4桁だけ同じ別の車・別の店舗の同じナンバーは、巻き込まない": async () => {
    const { sv, a } = await pair();
    for (const v of ["X-1", "X-2"]) { a.x.addHistory({ vin: v, plate: "12-34", type: "T" }); await tick(); a.x.setIntake(a.car(v).rid, "修理"); await tick(); }
    a.x.clearIntake(a.car("X-1").rid); await tick(); assert(!a.inYard("X-1") && a.inYard("X-2"), "別の車まで出庫した");
    const h = a.x.getHistory(); h.push({ rid: "other", vin: "Y-1", plate: "沖縄 500 あ 1", intakeKind: "車検", intakeAt: 1, _tid: "べつの店" }); a.x.localStorage.setItem("h", JSON.stringify(h));
    a.x.clearIntake(a.car(V).rid); await tick(); assert(!a.inYard(V) && a.inYard("Y-1") && !sv.docs["records/Y_1"], "別の店舗の車に触った");
  },
  "出庫のあとの新しい入庫は、ちゃんと全端末に出る": async () => {
    const { a, b } = await pair(); a.x.clearIntake(a.car(V).rid); await tick();
    b.x.setIntake(b.car(V).rid, "修理"); await tick();
    assert(a.inYard(V) && b.inYard(V)); assert.strictEqual(a.car(V).intakeKind, "修理");
  },
  "出庫の直後に時計が遅れた端末で入れ直しても、入庫になる": async () => {
    const { a, b } = await pair(-10 * 60000); a.x.clearIntake(a.car(V).rid); await tick();
    b.x.setIntake(b.car(V).rid, "修理"); await tick();
    assert(a.inYard(V) && b.inYard(V), "入庫にならない");
  },
};
(async () => {
  let ng = 0;
  for (const k of Object.keys(cases)) { try { await cases[k](); console.log("ok", k); } catch (e) { ng++; console.log("NG", k, "—", e.message.split("\n")[0]); } }
  console.log(ng ? ng + "件 NG" : "ぜんぶ ok"); process.exit(ng ? 1 : 0);
})();
