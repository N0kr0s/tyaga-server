const { randomUUID } = require("node:crypto");
const pool = require("../db");
const engine = require("../services/shop-engine");
const catalog = require("../shop-customers.json");
const { grantPoints } = require("../services/shop-rewards");
const { checkAndGrantAchievements } = require("../services/achievements");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
module.exports = async function (f) {
  const auth = { preHandler: [f.authenticate, limit] };
  const budgets = new Map();
  let cleaned = Date.now();
  async function limit(r, reply) {
    if (!r.url.startsWith("/me/shifts")) return;
    const now = Date.now(),
      key = r.playerId || r.ip;
    const item = budgets.get(key) || { at: now, count: 0 };
    if (now - item.at > 1000) {
      item.at = now;
      item.count = 0;
    }
    item.count++;
    budgets.set(key, item);
    if (now - cleaned > 60000) {
      for (const [k, v] of budgets) if (now - v.at > 60000) budgets.delete(k);
      cleaned = now;
    }
    if (item.count > 15) return reply.code(429).send({ error: "rate_limit" });
  }
  async function transaction(fn) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const r = await fn(c);
      await c.query("COMMIT");
      return r;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally {
      c.release();
    }
  }
  async function progress(c, id) {
    await c.query("SELECT id FROM players WHERE id=$1 FOR UPDATE", [id]);
    await c.query(
      "INSERT INTO shop_progress(player_id) VALUES($1) ON CONFLICT DO NOTHING",
      [id],
    );
    return (
      await c.query(
        "SELECT * FROM shop_progress WHERE player_id=$1 FOR UPDATE",
        [id],
      )
    ).rows[0];
  }
  async function lock(c, r) {
    const p = await progress(c, r.playerId);
    const row = (
      await c.query(
        "SELECT * FROM shop_shifts WHERE id=$1 AND player_id=$2 FOR UPDATE",
        [r.params.id, r.playerId],
      )
    ).rows[0];
    if (!row) engine.fail("shift_not_found");
    return { p, row };
  }
  f.get("/me/progression", auth, async (r) =>
    transaction(async (c) => {
      const p = await progress(c, r.playerId);
      await checkAndGrantAchievements(c,r.playerId);
      const a = await c.query(
        "SELECT a.*,pa.obtained_at FROM achievements a LEFT JOIN player_achievements pa ON pa.achievement_id=a.id AND pa.player_id=$1 WHERE a.is_active ORDER BY a.id",
        [r.playerId],
      );
      const q = await c.query(
        "SELECT q.*,pq.completed_at,COALESCE(os.accepted ? q.code,false) AS accepted FROM quests q LEFT JOIN player_quests pq ON pq.quest_code=q.code AND pq.player_id=$1 LEFT JOIN office_state os ON os.player_id=$1",
        [r.playerId],
      );
      return {
        ...p,
        points: (
          await c.query("SELECT points FROM players WHERE id=$1", [r.playerId])
        ).rows[0].points,
        achievements: a.rows,
        quests: q.rows,
        global_quests: (
          await c.query("SELECT * FROM global_quests ORDER BY ends_at")
        ).rows,
      };
    }),
  );
  f.post("/me/shifts", auth, async (r) =>
    transaction(async (c) => {
      const p = await progress(c, r.playerId);
      await c.query(
        "UPDATE shop_shifts SET status='abandoned' WHERE player_id=$1 AND status='active' AND updated_at<now()-interval '24 hours'",
        [r.playerId],
      );
      let row = (
        await c.query(
          "SELECT * FROM shop_shifts WHERE player_id=$1 AND status='active' FOR UPDATE",
          [r.playerId],
        )
      ).rows[0];
      if (!row) {
        const s = engine.start(
          p.shop_rate,
          Date.now(),
          Number(p.completed_shifts),
          catalog,
        );
        row = (
          await c.query(
            "INSERT INTO shop_shifts(id,player_id,status,state) VALUES($1,$2,'active',$3) RETURNING *",
            [randomUUID(), r.playerId, s],
          )
        ).rows[0];
      }
      return { id: row.id, state: engine.publicState(row.state) };
    }),
  );
  f.get("/me/shifts/active", auth, async (r) => {
    const row = (
      await pool.query(
        "SELECT * FROM shop_shifts WHERE player_id=$1 AND status='active'",
        [r.playerId],
      )
    ).rows[0];
    return row
      ? { id: row.id, state: engine.publicState(row.state) }
      : { id: null };
  });
  const body = {
    type: "object",
    additionalProperties: false,
    required: ["request_id", "seq", "action"],
    properties: {
      request_id: { type: "string", pattern: uuid.source },
      seq: { type: "integer", minimum: 1 },
      action: {
        type: "string",
        enum: [
          "heartbeat",
          "pause",
          "resume",
          "next",
          "document",
          "open",
          "return",
          "sell",
          "refuse",
        ],
      },
    },
  };
  f.post("/me/shifts/:id/actions", { ...auth, schema: { body } }, async (r) =>
    transaction(async (c) => {
      const { row } = await lock(c, r);
      const b = r.body;
      const old = (
        await c.query(
          "SELECT * FROM shop_actions WHERE shift_id=$1 AND request_id=$2",
          [row.id, b.request_id],
        )
      ).rows[0];
      if (old) {
        if (old.payload.action !== b.action || old.payload.seq !== b.seq)
          engine.fail("request_conflict");
        return old.response;
      }
      if (row.status !== "active") engine.fail("shift_closed");
      if (b.seq !== row.state.seq + 1) engine.fail("revision_conflict");
      engine.act(row.state, b.action, catalog, Date.now());
      row.state.seq = b.seq;
      const response = { id: row.id, state: engine.publicState(row.state) };
      await c.query(
        "UPDATE shop_shifts SET state=$2,updated_at=now() WHERE id=$1",
        [row.id, row.state],
      );
      await c.query("INSERT INTO shop_actions VALUES($1,$2,$3,$4,$5)", [
        row.id,
        b.request_id,
        b.seq,
        b,
        response,
      ]);
      return response;
    }),
  );
  f.post("/me/shifts/:id/abandon", auth, async (r) =>
    transaction(async (c) => {
      const { row } = await lock(c, r);
      if (row.status === "completed") engine.fail("shift_completed");
      await c.query(
        "UPDATE shop_shifts SET status='abandoned',updated_at=now() WHERE id=$1",
        [row.id],
      );
      return { success: true };
    }),
  );
  f.post("/me/shifts/:id/complete", auth, async (r) =>
    transaction(async (c) => {
      const { p, row } = await lock(c, r);
      if (row.status === "completed") return row.result;
      if (row.status !== "active") engine.fail("shift_abandoned");
      const s = row.state;
      engine.advance(s, Date.now());
      if (s.elapsed < 180 || s.phase !== "gap")
        engine.fail("shift_not_finished");
      const net = s.gross - s.fines,
        points =
          Math.floor(Math.max(net, 0) / 100) +
          Math.floor(
            Math.max(Math.round((s.rate - s.initial_rate) * 1e6), 0) / 1000,
          );
      await c.query(
        "UPDATE shop_progress SET money=money+$2,money_earned=money_earned+GREATEST($2,0),shop_rate=$3,completed_shifts=completed_shifts+1,revision=revision+1 WHERE player_id=$1",
        [r.playerId, net, s.rate],
      );
      await grantPoints(
        c,
        r.playerId,
        "shift:" + row.id,
        points,
        "session_reward",
      );
      const a = await c.query(
        "INSERT INTO player_achievements(player_id,achievement_id) SELECT $1,id FROM achievements WHERE code='first_shift' ON CONFLICT DO NOTHING RETURNING achievement_id",
        [r.playerId],
      );
      await checkAndGrantAchievements(c, r.playerId);
      const result = {
        success: true,
        shift_id: row.id,
        net,
        points,
        shop_rate: s.rate,
        first_shift: a.rowCount > 0,
      };
      await c.query(
        "UPDATE shop_shifts SET status='completed',result=$2,state=$3,updated_at=now() WHERE id=$1",
        [row.id, result, s],
      );
      return result;
    }),
  );
};
