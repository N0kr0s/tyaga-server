if (!process.env.TYAGA_DB_TESTS) {
  console.log("Database tests skipped: set TYAGA_DB_TESTS=1");
  process.exit(0);
}
require("dotenv").config({
  path: process.env.TYAGA_TEST_ENV || ".env",
  quiet: true,
});
const assert = require("node:assert/strict");
const { Pool } = require("pg");
const schema = "shop_test_" + Date.now();
const admin = new Pool({
  host: process.env.DB_HOST,
  port: process.env.DB_PORT,
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});
(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  process.env.DB_OPTIONS = `-c search_path=${schema}`;
  const pool = require("../src/db");
  try {
    await pool.query(
      `CREATE TABLE players(id bigint PRIMARY KEY,points bigint NOT NULL DEFAULT 0);CREATE TABLE achievements(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,name text UNIQUE,description text,is_active boolean DEFAULT true,created_at timestamptz DEFAULT now());CREATE TABLE player_achievements(player_id bigint REFERENCES players(id),achievement_id bigint REFERENCES achievements(id),obtained_at timestamptz DEFAULT now(),PRIMARY KEY(player_id,achievement_id));CREATE TABLE points_transactions(player_id bigint,amount bigint,type text);CREATE TABLE achievement_conditions(id serial,achievement_id bigint,type text,value bigint);CREATE TABLE game_sessions(player_id bigint,started_at timestamptz,ended_at timestamptz);CREATE TABLE player_skins(player_id bigint);INSERT INTO players VALUES(1,0),(2,0);`,
    );
    await pool.query(
      require("fs").readFileSync(
        __dirname + "/../migrations/008_shift_progression.sql",
        "utf8",
      ),
    );
    await pool.query(require("fs").readFileSync(__dirname+"/../migrations/009_office_events.sql","utf8"));
    await pool.query(require("fs").readFileSync(__dirname+"/../migrations/010_coffee_achievement.sql","utf8"));
    const f = require("fastify")({
      ajv: { customOptions: { removeAdditional: false } },
    });
    f.decorate("authenticate", async (r) => {
      r.playerId = Number(r.headers["x-test-player"] || 1);
    });
    await f.register(require("../src/routes/shop"));
    await f.register(require('../src/routes/achievements'));
  await f.ready();
    const send = async (method, url, payload, id = 1) => {
      const r = await f.inject({
        method,
        url,
        payload,
        headers: { "x-test-player": String(id) },
      });
      return { code: r.statusCode, data: r.json() };
    };
    assert.equal((await send('POST','/players/1/achievements/1')).code,403);
  assert.equal((await send('POST','/skins/1/requirements/1')).code,403);
  let r = await send("GET", "/me/progression");
    assert.equal(r.data.money, "0");
    assert.equal(Number(r.data.shop_rate), 0.8);
    assert.equal(r.data.quests[0].available, true);
    r = await send("POST", "/me/shifts");
    const run = r.data.id;
    assert(run);
    let twice = await send("POST", "/me/shifts");
    assert.equal(twice.data.id, run);
    assert.equal((await send("POST", `/me/shifts/${run}/complete`)).code, 409);
    assert.equal(
      (await send("POST", `/me/shifts/${run}/complete`, {}, 2)).code,
      409,
    );
    const payload = {
      request_id: require("crypto").randomUUID(),
      seq: 1,
      action: "pause",
    };
    const a = await send("POST", `/me/shifts/${run}/actions`, payload),
      b = await send("POST", `/me/shifts/${run}/actions`, payload);
    assert.deepEqual(a.data, b.data);
    assert.equal(
      (
        await send("POST", `/me/shifts/${run}/actions`, {
          ...payload,
          action: "resume",
        })
      ).code,
      409,
    );
    assert.equal(
      (
        await send("POST", `/me/shifts/${run}/actions`, {
          request_id: require("crypto").randomUUID(),
          seq: 20,
          action: "sell",
        })
      ).code,
      409,
    );
    assert.equal(
      (
        await send("POST", `/me/shifts/${run}/actions`, {
          ...payload,
          money: 999999,
        })
      ).code,
      400,
    );
    await pool.query(
      "UPDATE shop_shifts SET state=state||$2::jsonb WHERE id=$1",
      [
        run,
        JSON.stringify({
          elapsed: 181,
          paused: true,
          phase: "gap",
          gross: 1000,
          fines: 3000,
          rate: 0.806,
        }),
      ],
    );
    const results = await Promise.all([
      send("POST", `/me/shifts/${run}/complete`),
      send("POST", `/me/shifts/${run}/complete`),
    ]);
    assert.equal(results[0].code, 200);
    assert.deepEqual(results[0].data, results[1].data);
    r = await send("GET", "/me/progression");
    assert.equal(r.data.money, "-2000");
    assert.equal(r.data.completed_shifts, "1");
    assert.equal(r.data.points, "6");
    assert.equal(r.data.achievements.filter((x) => x.obtained_at).length, 1);
    assert.equal(r.data.global_quests[0].progress, "6");
    assert.equal((await send("POST", `/me/shifts/${run}/abandon`)).code, 409);
    const next = (await send("POST", "/me/shifts")).data;
    await send("POST", `/me/shifts/${next.id}/abandon`);
    r = await send("GET", "/me/progression");
    assert.equal(r.data.money, "-2000");
    assert.equal(r.data.completed_shifts, "1");
    const { completeQuest } = require("../src/services/shop-rewards");
    const qc = await pool.connect();
    await qc.query("BEGIN");
    await qc.query("SELECT id FROM players WHERE id=1 FOR UPDATE");
    await qc.query("UPDATE quests SET available=false WHERE code='coconut_raf'");
    assert.equal(await completeQuest(qc, 1, "coconut_raf"), false);
    await qc.query("UPDATE quests SET available=true WHERE code='coconut_raf'");
    assert.equal(await completeQuest(qc, 1, "coconut_raf"), true);
    assert.equal(await completeQuest(qc, 1, "coconut_raf"), false);
    await qc.query("COMMIT");
    qc.release();
    r = await send("GET", "/me/progression");
    assert.equal(r.data.points, "106");
    assert.equal(r.data.global_quests[0].progress, "106");
    await f.close();
    console.log("SHOP DATABASE/API INTEGRATION PASS");
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
