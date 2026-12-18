const { randomInt } = require("node:crypto");
const fail = (code) => {
  const e = new Error(code);
  e.statusCode = 409;
  throw e;
};
const clamp = (n) => Math.max(0, Math.min(1, Math.round(n * 1e6) / 1e6));
function start(rate, now, day_offset = 0, catalog_snapshot = null) {
  return {
    version: 1,
    points_rules_version: require("./shift-points").VERSION,
    checked_minor_refusals: 0,
    illegal_sales: 0,
    day_offset,
    catalog: catalog_snapshot,
    rate: Number(rate),
    initial_rate: Number(rate),
    elapsed: 0,
    last: now,
    paused: false,
    seq: 0,
    phase: "gap",
    ready_at: 1.2,
    current: null,
    gross: 0,
    fines: 0,
    served: 0,
    sales: 0,
    lost: 0,
    visit: 0,
    last_trap: -5,
  };
}
function advance(s, now) {
  const dt = Math.max(0, (now - s.last) / 1000);
  s.last = now;
  if (!s.paused) {
    if (dt > 3) s.paused = true;
    else s.elapsed += dt;
  }
  if (
    s.current &&
    ["counter", "desk", "to_desk", "to_counter"].includes(s.phase) &&
    s.elapsed >= s.current.deadline
  ) {
    s.rate = clamp(s.rate - 0.02);
    s.lost++;
    s.phase = "reaction";
    s.ready_at = s.elapsed + 2.4;
    s.last_outcome = { lost: true, delta: -0.02 };
  }
  if (s.phase === "leaving" && s.elapsed >= s.ready_at) {
    s.phase = "gap";
    s.current = null;
    const t = s.rate / 0.8;
    const ease = (x) => x * x * (3 - 2 * x);
    const mult =
      s.rate <= 0.8 ? 3 - 2 * ease(t) : 1 - 0.4 * ease((s.rate - 0.8) / 0.2);
    s.ready_at = s.elapsed + (randomInt(300, 1201) / 1000) * mult;
  }
  if (s.phase === "arriving" && s.elapsed >= s.ready_at) {
    s.phase = "counter";
    s.current.deadline = s.elapsed + s.current.patience_seconds;
  }
  if (s.phase === "to_desk" && s.elapsed >= s.ready_at) s.phase = "desk";
  if (s.phase === "to_counter" && s.elapsed >= s.ready_at) s.phase = "counter";
  if (s.phase === "reaction" && s.elapsed >= s.ready_at) {
    s.phase = "leaving";
    s.ready_at = s.elapsed + 1.2;
  }
}
function customer(s, catalog) {
  const base = catalog[randomInt(catalog.length)],
    c = { ...base, opened: false, inspected: false, deadline: null };
  s.visit++;
  if (
    c.birth_year >= 1996 &&
    s.visit - s.last_trap > 4 &&
    randomInt(100) < 12
  ) {
    const d = new Date(
      Date.UTC(
        2026,
        9,
        28 + s.day_offset + Math.floor((16 * 3600 + s.elapsed * 120) / 86400),
      ),
    );
    d.setUTCDate(d.getUTCDate() + [-1, -1, 0, 1][randomInt(4)]);
    c.birth_year = d.getUTCFullYear() - 18;
    c.birth_month = d.getUTCMonth() + 1;
    c.birth_day = d.getUTCDate();
    s.last_trap = s.visit;
  }
  c.id = s.visit;
  return c;
}
function act(s, action, catalog, now) {
  advance(s, now);
  if (action === "pause") {
    s.paused = true;
    return;
  }
  if (action === "resume") {
    s.paused = false;
    s.last = now;
    return;
  }
  if (action === "heartbeat") return;
  if (s.paused) fail("shift_paused");
  if (action === "next") {
    if (s.phase !== "gap" || s.elapsed < s.ready_at || s.elapsed >= 180)
      fail("not_ready_for_customer");
    s.current = customer(s, s.catalog || catalog);
    s.phase = "arriving";
    s.ready_at = s.elapsed + 1.2;
    return;
  }
  if (action === "document") {
    if (s.phase !== "counter") fail("not_at_counter");
    s.phase = "to_desk";
    s.ready_at = s.elapsed + 0.35;
    s.current.opened = false;
    return;
  }
  if (action === "open") {
    if (s.phase !== "desk") fail("not_at_desk");
    if (s.current.opened) return;
    s.current.opened = true;
    s.current.inspected = true;
    s.current.open_ready = s.elapsed + 0.55;
    return;
  }
  if (action === "return") {
    if (
      s.phase !== "desk" ||
      (s.current.opened && s.elapsed < s.current.open_ready)
    )
      fail("document_busy");
    s.phase = "to_counter";
    s.ready_at = s.elapsed + 0.35;
    return;
  }
  if (!["sell", "refuse"].includes(action) || s.phase !== "counter")
    fail("invalid_action");
  const c = s.current,
    date = new Date(
      Date.UTC(
        2026,
        9,
        28 + s.day_offset + Math.floor((16 * 3600 + s.elapsed * 120) / 86400),
      ),
    );
  let age = date.getUTCFullYear() - c.birth_year;
  if (
    date.getUTCMonth() + 1 < c.birth_month ||
    (date.getUTCMonth() + 1 === c.birth_month &&
      date.getUTCDate() < c.birth_day)
  )
    age--;
  const before = s.rate,
    violation = action === "sell" && age < 18;
  let amount = 0,
    fine = 0;
  if (action === "sell") {
    amount = randomInt(100, Math.floor(200 + 300 * s.rate) + 1);
    s.gross += amount;
    s.sales++;
    if (violation) {
      s.illegal_sales = (s.illegal_sales || 0) + 1;
      s.rate = clamp(s.rate - 0.08);
      if (randomInt(100) < 45) {
        fine = 3000;
        s.fines += fine;
      }
    } else s.rate = clamp(s.rate + 0.003);
  } else if (!c.inspected || age >= 18)
    s.rate = clamp(s.rate - (c.refusal_shop_rate_cost ?? 0.03));
  if (action === "refuse" && c.inspected && age < 18)
    s.checked_minor_refusals = (s.checked_minor_refusals || 0) + 1;
  s.served++;
  s.phase = "reaction";
  s.ready_at = s.elapsed + (fine ? 3.8 : 1.15);
  s.last_outcome = {
    amount,
    fine,
    violation,
    delta: s.rate - before,
    sold: action === "sell",
    customer: c.id,
  };
}
function publicState(s) {
  const out = structuredClone(s);
  if (out.current && !out.current.opened) {
    delete out.current.birth_year;
    delete out.current.birth_month;
    delete out.current.birth_day;
  }
  delete out.last;
  delete out.last_trap;
  delete out.catalog;
  return out;
}
module.exports = { start, advance, act, publicState, fail };
