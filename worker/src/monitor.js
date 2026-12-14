// Read public availability only; never create or hold a reservation.
// Port of ../monitor.py for Cloudflare Workers.

export const BASE = "https://www.tablecheck.com/ja/shops/hatsunezushi";
export const RESERVE = BASE + "/reserve";
const ATTEMPTS = 3;
export const FAILURES_BEFORE_ALERT = 3;
const EMPTY_WEEKS_AT_WINDOW_END = 2;
const MEALS = new Set(["lunch", "dinner"]);
const DAY_MS = 86400000;

export class HttpError extends Error {
  constructor(status, stage, retryAfter = "") {
    super(`HTTPError ${status} ${stage}`);
    this.status = status;
    this.stage = stage;
    this.retryAfter = retryAfter;
  }
}

// Name the failing service and status without exposing URLs or topics.
export function describeError(err) {
  return err instanceof HttpError ? err.message : (err && err.name) || "Error";
}

// Seconds to wait before retrying, or null if the error is not transient.
export function retryWait(err, attempt) {
  if (err instanceof HttpError) {
    if (err.status !== 429 && err.status < 500) return null;
    if (/^\d+$/.test(err.retryAfter) && Number(err.retryAfter) <= 10) return Number(err.retryAfter);
  }
  return 2 * attempt;
}

export function jstToday(now = Date.now()) {
  return new Date(now + 9 * 3600000).toISOString().slice(0, 10);
}

export function addDays(day, n) {
  return new Date(Date.parse(day + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);
}

function isWeekend(day) {
  const w = new Date(day + "T00:00:00Z").getUTCDay();
  return w === 0 || w === 6;
}

// Returns Set of "day|seconds" for available future weekend lunch/dinner slots.
export function candidates(data, today) {
  const slots = data && data.data && data.data.slots;
  if (!slots || typeof slots !== "object" || Array.isArray(slots)) {
    throw new Error("Availability response changed");
  }
  const result = new Set();
  for (const [day, values] of Object.entries(slots)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw new Error("Invalid day");
    if (!values || typeof values !== "object") throw new Error("Invalid day slots");
    for (const value of Object.values(values)) {
      if (!value || typeof value.available !== "boolean") throw new Error("Invalid availability flag");
      if (value.available && day >= today && isWeekend(day) && MEALS.has(value.meal)) {
        const s = value.seconds;
        if (!Number.isInteger(s) || s < 0 || s >= 86400) throw new Error("Invalid slot time");
        result.add(`${day}|${s}`);
      }
    }
  }
  return result;
}

function attr(attrs, name) {
  const m = new RegExp(`(?:^|\\s)${name.replace(/[[\]]/g, "\\$&")}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? (m[2] ?? m[3]) : undefined;
}

function decode(text) {
  return text.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

// Finds the CSRF token and bookable courses (names containing "コース").
export function parsePage(html) {
  let depth = 0, itemDepth = null, nameDepth = null, token = null;
  let item = {}, nameParts = [];
  const courses = {};
  const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    const [, close, rawTag, attrs, text] = m;
    if (text !== undefined) {
      if (nameDepth !== null) nameParts.push(text);
      continue;
    }
    const tag = rawTag.toLowerCase();
    if (!close) {
      if (tag === "meta" && attr(attrs, "name") === "csrf-token") token = attr(attrs, "content");
      if (tag === "div") {
        depth += 1;
        const classes = (attr(attrs, "class") || "").split(/\s+/);
        if (classes.includes("menu-item")) { itemDepth = depth; item = {}; }
        if (itemDepth !== null && classes.includes("menu-item-name")) { nameDepth = depth; nameParts = []; }
      }
      if (itemDepth !== null && tag === "input" && (attr(attrs, "name") || "").endsWith("[menu_item_id]")) {
        item.id = attr(attrs, "value");
      }
    } else if (tag === "div") {
      if (depth === nameDepth) { item.name = decode(nameParts.join("")).trim(); nameDepth = null; }
      if (depth === itemDepth) {
        // Notices are listed like courses; only names containing "コース" are bookable courses.
        if (item.id && (item.name || "").includes("コース")) courses[item.id] = item.name;
        itemDepth = null;
      }
      depth -= 1;
    }
  }
  if (!token || Object.keys(courses).length === 0) throw new Error("Reservation page or courses changed");
  return { token, courses };
}

export function newSlots(current, previous) {
  const prev = new Set(previous);
  return [...new Set(current)].filter((k) => !prev.has(k)).sort();
}

export function eligibleCourses(data, courses, seconds) {
  if (!Array.isArray(data && data.menu_items)) throw new Error("Menu response changed");
  return data.menu_items
    .filter((item) => item.id in courses && item.online_time_steps.some((step) => step[1] === seconds))
    .map((item) => item.id);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TableCheck {
  constructor({ fetchImpl = fetch, budgetMs = 60000, pauseMs = 500, maxRequests = 45 } = {}) {
    // Workers throws "Illegal invocation" when fetch is called as a method of another object.
    this.fetch = (...args) => fetchImpl(...args);
    this.deadline = Date.now() + budgetMs;
    this.pauseMs = pauseMs;
    this.cookies = new Map();
    this.requests = 0;
    // Workers Free allows 50 subrequests per run; keep room for KV-free ntfy/healthcheck calls.
    this.maxRequests = maxRequests;
    this.weeksScanned = 0;
  }

  async init() {
    const html = await this.get(RESERVE, false);
    ({ token: this.csrf, courses: this.courses } = parsePage(html));
    return this;
  }

  async get(url, asJson = true) {
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const remaining = this.deadline - Date.now();
      if (remaining < 2000) throw new Error("Scan exceeded time limit; state retained");
      if (this.requests >= this.maxRequests) throw new Error("Scan exceeded request limit; state retained");
      this.requests += 1;
      try {
        const res = await this.fetch(url, {
          headers: {
            "User-Agent": "HatsunezushiAvailabilityMonitor/1.0",
            Referer: RESERVE,
            Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          },
          redirect: "follow",
          signal: AbortSignal.timeout(Math.min(10000, remaining)),
        });
        for (const c of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
          const [pair] = c.split(";");
          const i = pair.indexOf("=");
          if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
        }
        if (!res.ok) throw new HttpError(res.status, "tablecheck", res.headers.get("Retry-After") || "");
        const body = await res.text();
        return asJson ? JSON.parse(body) : body;
      } catch (err) {
        const wait = retryWait(err, attempt);
        if (wait === null || attempt === ATTEMPTS || Date.now() + wait * 1000 > this.deadline - 2000) throw err;
        await sleep(wait * 1000);
      }
    }
  }

  timetable(day, course) {
    const p = new URLSearchParams({
      authenticity_token: this.csrf,
      "reservation[num_people_adult]": "2",
      "reservation[start_date]": day,
    });
    if (course) {
      p.set("reservation[orders_attributes][0][menu_item_id]", course);
      p.set("reservation[orders_attributes][0][is_group_order]", "true");
    }
    return this.get(BASE + "/available/timetable?" + p);
  }

  async scan(weeks, today) {
    const possible = new Set();
    let emptyWeeks = 0;
    for (let week = 0; week < weeks; week++) {
      const data = await this.timetable(addDays(today, 7 * week));
      this.weeksScanned = week + 1;
      for (const k of candidates(data, today)) possible.add(k);
      // Weeks beyond the booking window return no slots; stop there to avoid rate limits.
      emptyWeeks = Object.keys(data.data.slots).length ? 0 : emptyWeeks + 1;
      if (emptyWeeks === EMPTY_WEEKS_AT_WINDOW_END) break;
      await sleep(this.pauseMs);
    }
    // Check the course's actual booking times and availability before notifying.
    const byDay = new Map();
    for (const k of [...possible].sort()) {
      const [day, s] = k.split("|");
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(Number(s));
    }
    const result = new Set();
    for (const [day, secondsList] of byDay) {
      const menus = await this.get(BASE + "/menu_items?" + new URLSearchParams({ num_people: 2, date: day }));
      const checked = new Map();
      for (const seconds of secondsList) {
        for (const course of eligibleCourses(menus, this.courses, seconds)) {
          if (!checked.has(course)) {
            checked.set(course, candidates(await this.timetable(day, course), today));
            await sleep(this.pauseMs);
          }
          if (checked.get(course).has(`${day}|${seconds}`)) result.add(`${day}|${seconds}|${course}`);
        }
      }
    }
    return [...result].sort();
  }
}

export function formatSlots(additions, courses) {
  const lines = additions.slice(0, 20).map((key) => {
    const [day, s, course] = key.split("|");
    const sec = Number(s);
    const hh = String(Math.floor(sec / 3600)).padStart(2, "0");
    const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, "0");
    return `${day} ${hh}:${mm} ${courses[course] ?? ""}`.trim();
  });
  if (additions.length > 20) lines.push(`ほか ${additions.length - 20} 枠`);
  return lines.join("\n") + "\n通知をタップして最新の空席を確認してください。";
}
