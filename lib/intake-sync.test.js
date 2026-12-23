/* 入庫管理の同期テスト: app.js / cloud.js の本物の関数を切り出し、端末を何台か並べて動かす。
   実行: node lib/intake-sync.test.js */
const fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const read = f => fs.readFileSync(path.join(__dirname, "..", f), "utf8").replace(/\r\n/g, "\n");
const APP = read("app.js"), CLOUD = read("cloud.js");
const fn = name => { const i = APP.indexOf("\nfunction " + name + "("); assert(i >= 0, name + " が app.js に無い"); const nl = APP.indexOf("\n", i + 1); const line = APP.slice(i, nl); return line.endsWith("}") ? line : APP.slice(i, APP.indexOf("\n}", i) + 2); };
const cut = (a, b) => { const i = CLOUD.indexOf(a), j = CLOUD.indexOf(b, i); assert(i >= 0 && j > i, a); return CLOUD.slice(i, j); };
const SRC = ["getHistory", "carKey", "intakeStaleVsCloud", "trimHistory", "dedupeHistory", "normPlate", "newRid", "findHistEntry", "addHistory", "rawComments", "cmtKey", "mergeComments", "mergeConfirms", "mergeKarte", "setIntake", "clearIntake", "cycleFee", "feeStateOf", "freshAcc", "mergeAcc", "accComplete", "accResult", "showAcc"].map(fn).join("\n")
  + APP.match(/\nconst INTAKE_SESSION_KEYS = .*/)[0]
  + "\nlet acc = freshAcc(), accSure = {}, accCode2Read = false, accCode3Read = false; const payloads = new Set(), isFiller = () => false, isValidPlate = () => true; function showResult(d) { addHistory(d); }"
  + "\n" + cut("  function vinKey(r)", "  function stopSync()") + "\n" + cut("    pushRecord(r) {", "    deleteRecord(r) {").replace(/^    (pushRecord|updateRecordFields)\(/gm, "Cloud.$1 = function (").replace(/^    },$/gm, "};");

let now = 1e12;   // 全端末共通の実時刻。端末ごとに skew でずらす
const copy = o => JSON.parse(JSON.stringify(o));
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)); };
function server() { return { docs: {}, subs: [], writes: 0, tries: 0 }; }   // writes=中身が変わった書き込み / tries=同じ内容の書き込みも含む
function device(sv, skew) {
  const ls = {}; const dv = { online: true };
  const col = (name) => ({
    doc: id => ({ id, get _n() { return name; }, set: async (v, o) => put(name, id, v), collection: col }),
    get: async () => snap(name),
    onSnapshot: cb => { const s = { name, cb, dv }; sv.subs.push(s); setImmediate(() => cb(snap(name))); return () => { sv.subs = sv.subs.filter(x => x !== s); }; },
  });
  const ds = name => Object.keys(sv.docs).filter(k => k.startsWith(name + "/")).sort();
  const snap = name => { const a = ds(name).map(k => { const id = k.slice(name.length + 1), v = copy(sv.docs[k]); return { id, ref: col(name).doc(id), data: () => copy(v) }; });   // 本物と同じく、配られた時点の内容のまま変わらない
    return { size: a.length, docs: a, forEach: f => a.forEach(f) }; };
  const put = (name, id, v) => {
    if (!dv.online) return new Promise(() => {});
    sv.tries++;
    Object.keys(v).forEach(k => assert(v[k] !== undefined, "Firestoreはundefinedを受け付けない: " + k));
    const k = name + "/" + id, before = JSON.stringify(sv.docs[k]); sv.docs[k] = Object.assign({}, sv.docs[k], copy(v));
    if (JSON.stringify(sv.docs[k]) !== before && ++sv.writes < 500) fire(name);   // 書き合いが止まらない時に、試験ごと固まらないための上限
  };
  const fire = name => sv.subs.filter(s => s.name === name && s.dv.online).forEach(s => { const q = snap(name); setImmediate(() => s.cb(q)); });   // 書き込み1回ごとに、その時点の内容が順番に届く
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
const V = "ABC1-0001", P = "沖縄 500 あ 1";
const tick = async (ms) => { now += ms || 60000; await settle(); };
async function pair(skewB) {
  const sv = server(), a = device(sv), b = device(sv, skewB);
  await a.start(); await b.start();
  a.x.addHistory({ vin: V, plate: "沖縄 500 あ 1", type: "T" }); await tick();
  a.x.setIntake(a.car(V).rid, "車検"); await tick();
  assert(b.inYard(V), "前提: B でも入庫中");
  return { sv, a, b };
}
const yard = d => d.x.getHistory().filter(h => h.intakeKind && !h.intakeOut);
const manyCars = (sv, n, at) => { for (let i = 0; i < n; i++) sv.docs["records/Z" + (1000 + i)] = { vin: "Z" + (1000 + i), rid: "z" + i, updatedAt: at }; };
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
  "2台で別々に手入力した車(画面では1行)を出庫したら、もう片方の記録も出庫になり、後日も出てこない": async () => {
    const sv = server(), a = device(sv), b = device(sv); await a.start(); await b.start(); b.online = false;
    for (const d of [a, b]) { d.x.addHistory({ plate: P, type: "T" }); d.x.setIntake(d.x.getHistory()[0].rid, "車検"); await tick(); }
    b.online = true; await b.start(); await tick();
    assert(Object.keys(sv.docs).length === 2 && yard(a).length === 1, "前提: 記録は2つ、画面では1行");
    const rid = yard(a)[0].rid; a.x.clearIntake(rid); await tick();
    assert(Object.values(sv.docs).every(r => r.intakeOut), "出庫が片方の記録にしか付かない");
    b.x.setIntake(b.x.getHistory()[0].rid, "修理"); await tick(); assert(yard(a).length === 1 && yard(b).length === 1, "次の入庫が一覧に出ない");
    a.x.clearIntake(yard(a)[0].rid); await tick();
    a.x.addHistory({ rid, vin: V, plate: P, type: "T" }); await tick();
    assert(!yard(a).length && !yard(b).length, "再表示された");
  },
  "車台番号をあとから入れた車を2台で開いていても、書き込みが止まる": async () => {
    const sv = server(), a = device(sv), b = device(sv); await a.start(); await b.start();
    a.x.addHistory({ plate: P, type: "T" }); const rid = a.x.getHistory()[0].rid; await tick(); a.x.setIntake(rid, "車検"); await tick();
    a.x.addHistory({ rid, vin: V, plate: P, type: "T" }); await tick();
    assert(sv.writes < 10, "書き込みが止まらない: " + sv.writes + "回");
    await tick(); const t = sv.tries; await a.start(); await b.start(); assert.strictEqual(sv.tries, t, "何も変わっていないのに書き込む");
    assert(yard(a).length === 1 && yard(b).length === 1); b.x.clearIntake(b.car(V).rid); await tick(); assert(!yard(a).length && !yard(b).length, "出庫が効かない");
  },
  "前にも来た車を型式だけで入庫し、あとから車台番号が入っても、どの端末でも1行のまま": async () => {
    const { sv, a, b } = await pair(), c = device(sv); await c.start(); a.x.clearIntake(a.car(V).rid); await tick(); b.x.stopSync();
    a.x.addHistory({ type: "T" }); const rid = a.x.getHistory()[0].rid; a.x.setIntake(rid, "修理"); await tick();
    c.x.addHistory({ vin: V, plate: P, type: "T" }); await tick();   // C は前回の記録を開いている
    a.x.addHistory({ rid, vin: V, plate: P, type: "T" }); await tick(); await b.start();   // B はあとから開く
    [a, b, c].forEach((d, i) => assert(yard(d).length === 1 && d.inYard(V), "ABC"[i] + "の一覧: " + yard(d).map(h => h.vin || "車台番号なし").join("・")));
    b.x.clearIntake(b.car(V).rid); await tick(); assert(![a, b, c].some(d => yard(d).length), "出庫しても残った");
  },
  "200台を超える店で、電波の無い所で出庫してから別の車を開いても、出庫は失われない": async () => {
    const sv = server(), a = device(sv); manyCars(sv, 260, 1);
    sv.docs["records/ABC1_0001"] = { vin: V, rid: "rv", plate: P, type: "T", intakeKind: "車検", intakeAt: now - 1e6, updatedAt: now - 1e6 };
    await a.start(); a.online = false; a.x.clearIntake("rv"); a.x.addHistory({ vin: "Z1000", type: "T" }); await tick();
    a.online = true; await a.start(); await tick();
    assert(!a.inYard(V), "再表示された"); assert(sv.docs["records/ABC1_0001"].intakeOut, "出庫がクラウドに届かない");
  },
  "500台を超える店でも、入庫中の車は一覧から落ちない": async () => {
    const sv = server(), a = device(sv), b = device(sv); manyCars(sv, 620, now - 1e6);
    sv.docs["records/ABC1_0001"] = { vin: V, rid: "rv", plate: P, type: "T", intakeKind: "車検", intakeAt: 1, updatedAt: 1 };   // いちばん前から入庫中
    await a.start(); await b.start();
    for (let i = 0; i < 8; i++) { b.x.addHistory({ vin: "Z" + (1100 + i), type: "T" }); await tick(); assert(a.inYard(V), (i + 1) + "回目の同期で消えた"); }
  },
  "1回のスキャンの途中で、車台番号があとから入っても(AI補完など)、記録は1つのまま": async () => {
    const { x } = device(server()); x.mergeAcc({ type: "T" }); x.showAcc(); x.mergeAcc({ vin: V, plate: P }); x.showAcc();
    assert.strictEqual(x.getHistory().map(h => h.vin).join(), V, "2件できた");
  },
  "直っていない古い記録がたくさんある店で初めて開いても、書き込みは1件につき1回だけ": async () => {
    const sv = server(), a = device(sv), n = 60;
    for (let i = 0; i < n; i++) {
      const r = { type: "T", intakeKind: "車検", intakeAt: 10, updatedAt: 10 }, out = { intakeOut: 20, updatedAt: 20 };
      sv.docs["records/V" + i] = Object.assign({ vin: "V" + i, rid: "ra" + i }, r, out); sv.docs["records/ra" + i] = Object.assign({ rid: "ra" + i }, r, out);          // 車台番号をあとから入れた車
      sv.docs["records/rb" + i] = Object.assign({ rid: "rb" + i, plate: "沖縄 300 い " + i }, r); sv.docs["records/rc" + i] = Object.assign({ rid: "rc" + i, plate: "沖縄 300 い " + i }, r, out);   // 2台で別々に手入力した車
    }
    await a.start(); await tick(); await tick();
    assert(Object.values(sv.docs).every(r => r.intakeOut) && [...Array(n).keys()].every(i => sv.docs["records/ra" + i].vin === "V" + i), "直しきれていない");
    assert(sv.tries <= n * 2, "書き込みが多すぎる: " + sv.tries + "回");
  },
  "下4桁だけ同じ別の車・別の店舗の同じナンバーは、巻き込まない": async () => {
    const { sv, a } = await pair();
    for (const v of ["X-1", "X-2"]) { a.x.addHistory({ vin: v, plate: "12-34", type: "T" }); await tick(); a.x.setIntake(a.car(v).rid, "修理"); await tick(); }
    a.x.clearIntake(a.car("X-1").rid); await tick(); assert(!a.inYard("X-1") && a.inYard("X-2"), "別の車まで出庫した");
    const x2 = copy(sv.docs["records/X_2"]); x2.vin = null; sv.docs["records/" + x2.rid] = x2;   // X-2 は車台番号をあとから入れた車で、古い記録が残っている
    sv.docs["records/r0"] = { rid: "r0", vin: null, plate: "12-34", type: "T", intakeKind: "修理", intakeAt: 1, intakeOut: now, updatedAt: now };   // 出庫済みの別の車
    await a.start(); await tick(); assert(a.inYard("X-2"), "下4桁が同じ別の車の出庫につられた");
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
