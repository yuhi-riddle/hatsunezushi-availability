import { test } from "node:test";
import assert from "node:assert/strict";
import { candidates, parsePage, newSlots, eligibleCourses, retryWait, HttpError, TableCheck, jstToday, formatSlots } from "../src/monitor.js";
import { run } from "../src/index.js";

const response = (slots) => ({ data: { slots } });
const slot = (available = true, meal = "lunch", seconds = 43200) => ({ available, meal, seconds });

const PAGE = `<meta name="csrf-token" content="sample-token">
<div class="menu-item show-more-expander">
  <input name="reservation[orders_attributes][1][menu_item_id]" value="lunch-id">
  <div><div class="menu-item-name">ランチコース</div></div>
</div>
<div class="menu-item"><input name="reservation[orders_attributes][2][menu_item_id]" value="dinner-id">
  <div class="menu-item-name">ディナーコース</div></div>
<div class="menu-item"><input name="reservation[orders_attributes][3][menu_item_id]" value="new-lunch">
  <div class="menu-item-name">ランチ、ディナーコース</div></div>
<div class="menu-item"><input name="reservation[orders_attributes][4][menu_item_id]" value="notice-id">
  <div class="menu-item-name">お店からのお知らせとお約束</div></div>`;

test("only future weekend lunch and dinner with explicit availability", () => {
  const data = response({
    "2026-10-10": { a: slot(), b: slot(false), c: slot(true, "dinner", 64800), g: slot(true, "other", 36000) },
    "2026-10-11": { d: slot(true, "lunch", 46800) },
    "2026-10-12": { e: slot() },
    "2026-10-03": { f: slot() },
  });
  assert.deepEqual(candidates(data, "2026-10-07"),
    new Set(["2026-10-10|43200", "2026-10-10|64800", "2026-10-11|46800"]));
});

test("malformed response and non-boolean flag raise", () => {
  assert.throws(() => candidates({ data: {} }, "2026-10-07"));
  assert.throws(() => candidates(response({ "2026-10-10": { a: { available: "yes", meal: "lunch", seconds: 1 } } }), "2026-10-07"));
});

test("course parser tracks course ids and csrf", () => {
  const { token, courses } = parsePage(PAGE);
  assert.equal(token, "sample-token");
  assert.deepEqual(courses, { "lunch-id": "ランチコース", "dinner-id": "ディナーコース", "new-lunch": "ランチ、ディナーコース" });
  assert.throws(() => parsePage('<meta name="csrf-token" content="x">'));
});

test("duplicates suppressed, reopening not", () => {
  assert.deepEqual(newSlots(["A", "B"], ["A"]), ["B"]);
  assert.deepEqual(newSlots(["A"], []), ["A"]);
});

test("times must match menu order times", () => {
  const menus = { menu_items: [{ id: "lunch-id", online_time_steps: [[1, 43200]] }, { id: "dinner-id", online_time_steps: [[2, 46800]] }] };
  assert.deepEqual(eligibleCourses(menus, { "lunch-id": "x" }, 43200), ["lunch-id"]);
  assert.deepEqual(eligibleCourses(menus, { "lunch-id": "x" }, 45000), []);
});

test("retry policy", () => {
  assert.equal(retryWait(new HttpError(403, "tablecheck"), 1), null);
  assert.equal(retryWait(new HttpError(429, "tablecheck", "3"), 1), 3);
  assert.equal(retryWait(new HttpError(503, "tablecheck"), 2), 4);
  assert.equal(retryWait(new TypeError("network"), 1), 2);
});

test("jst date rolls over at 15:00 UTC", () => {
  assert.equal(jstToday(Date.parse("2026-12-13T14:59:00Z")), "2026-12-13");
  assert.equal(jstToday(Date.parse("2026-12-13T15:00:00Z")), "2026-12-14");
});

// Fake TableCheck + ntfy. Week starting today has a Saturday lunch open for lunch-id only.
function fakeFetch({ open = true, failWith } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push(url);
    const json = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
    if (url.startsWith("https://ntfy.sh")) return json({ id: "1", body: JSON.parse(init.body) });
    if (failWith) return new Response("", { status: failWith });
    const u = new URL(url);
    if (u.pathname.endsWith("/reserve")) return new Response(PAGE, { headers: { "set-cookie": "s=abc; Path=/" } });
    assert.equal(init.headers.Cookie, "s=abc");
    if (u.pathname.endsWith("/menu_items")) {
      return json({ menu_items: [{ id: "lunch-id", online_time_steps: [[1, 43200]] }, { id: "dinner-id", online_time_steps: [[1, 64800]] }] });
    }
    const start = u.searchParams.get("reservation[start_date]");
    if (start > "2026-12-20") return json({ data: { slots: {} } });
    const course = u.searchParams.get("reservation[orders_attributes][0][menu_item_id]");
    return json({ data: { slots: { "2026-12-19": { a: slot(open && course !== "dinner-id") } } } });
  };
  impl.calls = calls;
  return impl;
}

function memoryKV(initial) {
  const store = new Map(initial ? [["state", JSON.stringify(initial)]] : []);
  return { store, writes: 0,
    async get(k, type) { const v = store.get(k); return v == null ? null : type === "json" ? JSON.parse(v) : v; },
    async put(k, v) { this.writes += 1; store.set(k, v); } };
}

const NOW = Date.parse("2026-12-14T03:00:00Z"); // Monday 12:00 JST

test("new slot is notified once, then suppressed without KV writes", async () => {
  const env = { NTFY_TOPIC: "topic_1", STATE: memoryKV() };
  const f = fakeFetch();
  const first = await run(env, { fetchImpl: f, now: NOW });
  assert.equal(first.new_slots, 1);
  const posts = f.calls.filter((c) => c.startsWith("https://ntfy.sh"));
  assert.equal(posts.length, 1);
  assert.equal(env.STATE.writes, 1);
  // scanned 12-14 (slots), 12-21 (empty), 12-28 (empty) → stop
  assert.equal(first.weeks_scanned, 3);
  assert.ok(first.requests < 45);

  const f2 = fakeFetch();
  const second = await run(env, { fetchImpl: f2, now: NOW });
  assert.equal(second.new_slots, 0);
  assert.equal(f2.calls.filter((c) => c.startsWith("https://ntfy.sh")).length, 0);
  assert.equal(env.STATE.writes, 1);
});

test("dry run does not notify or write", async () => {
  const env = { NTFY_TOPIC: "topic_1", STATE: memoryKV() };
  const f = fakeFetch();
  await run(env, { fetchImpl: f, now: NOW, dryRun: true });
  assert.equal(f.calls.filter((c) => c.startsWith("https://ntfy.sh")).length, 0);
  assert.equal(env.STATE.writes, 0);
});

test("failure keeps availability and alerts only on third consecutive failure", async () => {
  const env = { NTFY_TOPIC: "topic_1", STATE: memoryKV({ available: ["K"], error: null, failures: 1 }) };
  const f = fakeFetch({ failWith: 403 });
  await assert.rejects(run(env, { fetchImpl: f, now: NOW }));
  let s = JSON.parse(env.STATE.store.get("state"));
  assert.deepEqual(s.available, ["K"]);
  assert.equal(s.failures, 2);
  assert.equal(f.calls.filter((c) => c.startsWith("https://ntfy.sh")).length, 0);
  await assert.rejects(run(env, { fetchImpl: f, now: NOW }));
  assert.equal(f.calls.filter((c) => c.startsWith("https://ntfy.sh")).length, 1);
  await assert.rejects(run(env, { fetchImpl: f, now: NOW }));
  assert.equal(f.calls.filter((c) => c.startsWith("https://ntfy.sh")).length, 1);
  s = JSON.parse(env.STATE.store.get("state"));
  assert.equal(s.failures, 3);
});

test("ntfy topic cannot change request path", async () => {
  const env = { NTFY_TOPIC: "../evil", STATE: memoryKV() };
  await assert.rejects(run(env, { fetchImpl: fakeFetch(), testNotification: true }), /NTFY_TOPIC/);
});

test("request cap stops runaway scans", async () => {
  const tc = new TableCheck({ fetchImpl: fakeFetch(), maxRequests: 2, pauseMs: 0 });
  await tc.init();
  await assert.rejects(tc.scan(52, "2026-12-14"), /request limit/);
});

test("formatSlots names course and time", () => {
  assert.equal(formatSlots(["2026-12-19|43200|lunch-id"], { "lunch-id": "ランチコース" }).split("\n")[0],
    "2026-12-19 12:00 ランチコース");
});

test("fetch is not called as a method (Workers throws Illegal invocation)", async () => {
  const inner = fakeFetch();
  const strict = function (...args) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return inner(...args);
  };
  const tc = new TableCheck({ fetchImpl: strict, pauseMs: 0 });
  await tc.init();
  assert.ok(tc.courses["lunch-id"]);
});
