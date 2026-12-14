import { TableCheck, FAILURES_BEFORE_ALERT, RESERVE, describeError, formatSlots, jstToday, newSlots } from "./monitor.js";

const STATE_KEY = "state";
const WEEKS = 52;

function httpsUrl(value, name) {
  const u = new URL(value);
  if (u.protocol !== "https:" || u.username || u.password) throw new Error(`${name} must be an HTTPS URL`);
  return u;
}

export async function notify(env, title, message, fetchImpl = fetch) {
  const server = httpsUrl((env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, ""), "NTFY_SERVER");
  const topic = env.NTFY_TOPIC || "";
  if (!/^[A-Za-z0-9_-]+$/.test(topic)) throw new Error("Set a valid NTFY_TOPIC secret");
  const headers = { "Content-Type": "application/json" };
  if (env.NTFY_TOKEN) headers.Authorization = "Bearer " + env.NTFY_TOKEN;
  const res = await fetchImpl(server.toString(), {
    method: "POST",
    headers,
    body: JSON.stringify({ topic, title, message, priority: 4, click: RESERVE }),
  });
  if (!res.ok) throw new Error(`HTTPError ${res.status} ntfy`);
}

async function pingHealthcheck(env, fetchImpl) {
  if (!env.HEALTHCHECK_URL) return;
  const res = await fetchImpl(httpsUrl(env.HEALTHCHECK_URL, "HEALTHCHECK_URL").toString(),
    { headers: { "User-Agent": "hatsunezushi-monitor" } });
  if (!res.ok) throw new Error(`HTTPError ${res.status} healthcheck`);
}

async function loadState(env) {
  const state = (await env.STATE.get(STATE_KEY, "json")) || { available: [], error: null, failures: 0 };
  if (!Array.isArray(state.available)) throw new Error("Invalid saved state");
  return state;
}

export async function run(env, { dryRun = false, testNotification = false, fetchImpl = fetch, now = Date.now() } = {}) {
  if (testNotification) {
    await notify(env, "初音鮨：通知テスト", "通知の接続を確認しました。これは空席のお知らせではありません。", fetchImpl);
    return { test: true };
  }
  const previous = dryRun ? { available: [], error: null, failures: 0 } : await loadState(env);
  try {
    const client = await new TableCheck({ fetchImpl }).init();
    const current = await client.scan(WEEKS, jstToday(now));
    const additions = newSlots(current, previous.available);
    if (additions.length && !dryRun) {
      await notify(env, "初音鮨：2名の席に空きが出ました", formatSlots(additions, client.courses), fetchImpl);
    }
    const state = { available: current, error: null, failures: 0 };
    // KV Free allows 1,000 writes/day: write only when something changed.
    if (!dryRun && JSON.stringify(state) !== JSON.stringify(previous)) {
      await env.STATE.put(STATE_KEY, JSON.stringify(state));
    }
    if (!dryRun) {
      try {
        await pingHealthcheck(env, fetchImpl);
      } catch (err) {
        // A missed ping is reported by the healthcheck service itself; keep the scan successful.
        console.error("Healthcheck ping failed: " + describeError(err));
      }
    }
    const summary = { weeks_scanned: client.weeksScanned, requests: client.requests,
      available_slots: current.length, new_slots: additions.length, dry_run: dryRun };
    console.log(JSON.stringify(summary));
    return summary;
  } catch (err) {
    // Never erase availability state on failed or partial scans.
    // Alert once per failure streak; stop counting after the alert to avoid extra writes.
    const failures = previous.failures || 0;
    if (!dryRun && failures < FAILURES_BEFORE_ALERT) {
      const next = failures + 1;
      if (next === FAILURES_BEFORE_ALERT) {
        await notify(env, "初音鮨：空席確認でエラー",
          `${next}回続けて空席を確認できませんでした。次の定期実行でも再試行します。Cloudflareのログを確認してください。`, fetchImpl);
      }
      await env.STATE.put(STATE_KEY, JSON.stringify({ ...previous, error: describeError(err), failures: next }));
    }
    throw err;
  }
}

export default {
  async scheduled(controller, env, ctx) {
    // Local checks: `wrangler dev --test-scheduled`, then open
    //   /__scheduled?cron=dry   (no notification, no state change)
    //   /__scheduled?cron=test  (sends a test notification only)
    const cron = controller.cron;
    try {
      await run(env, { dryRun: cron === "dry", testNotification: cron === "test" });
    } catch (err) {
      // Do not log request URLs, headers, or notification topic names.
      console.error("Monitor failed: " + describeError(err));
    }
  },
};
