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
const schema = "office_test_" + Date.now();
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
    await f.register(require('../src/routes/office'));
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

    const {randomUUID}=require('node:crypto');
    const interact=(npc,request_id=randomUUID(),id=1)=>send('POST','/me/office/interact',{npc_id:npc,request_id},id);
    const finish=(dialogue_id,request_id=randomUUID(),id=1)=>send('POST','/me/office/finish',{dialogue_id,request_id},id);
    let r=await send('GET','/me/office');assert.equal(r.code,200);
    assert.equal(r.data.interactions.find(n=>n.npc_id==='coffee_clerk').marker,'!');
    r=await interact('coffee_clerk');assert.equal(r.code,200);let dialogue=r.data.dialogue_id;
    assert(!r.data.state.accepted.includes('coconut_raf'));
    assert.equal((await finish(dialogue,randomUUID(),2)).code,409,'Foreign dialogue rejected');
    const request=randomUUID();r=await finish(dialogue,request);assert.equal(r.code,200);
    assert(r.data.state.accepted.includes('coconut_raf'));
    assert.deepEqual((await finish(dialogue,request)).data,r.data);
    for(const money of [-1,349]) {
      await pool.query('UPDATE shop_progress SET money=$1 WHERE player_id=1',[money]);
      r=await interact('coffee_clerk');assert.equal(r.code,200);
      assert(r.data.dialogue[0].text.includes('не хватает'));
      assert.equal(Number(r.data.state.money),money);
    }
    await pool.query('UPDATE shop_progress SET money=350 WHERE player_id=1');
    const purchase=randomUUID();
    const results=await Promise.all([interact('coffee_clerk',purchase),interact('coffee_clerk',purchase)]);
    assert.equal(results[0].code,200);assert.deepEqual(results[0].data,results[1].data);
    assert.equal(Number(results[0].data.state.money),0);
    assert(results[0].data.state.completed.includes('coconut_raf'));
    assert.equal((await pool.query('SELECT points FROM players WHERE id=1')).rows[0].points,'100');
    assert.equal(Number((await pool.query("SELECT progress FROM global_quests WHERE code='new_year_2027'")).rows[0].progress),100);
    assert.equal((await interact('guard',purchase)).code,409,'Changed UUID body rejected');
    r=await interact('coffee_clerk');assert.equal(r.data.dialogue.length,0);
    assert.equal(Number(r.data.state.money),0);
    assert.equal((await send('POST','/me/office/interact',{npc_id:'guard',request_id:randomUUID(),money:9999})).code,400);

    assert((await send('GET','/me/office')).data.state.achievements.includes('coffee_for_clerk'));
    await pool.query("INSERT INTO player_achievements(player_id,achievement_id) SELECT 2,id FROM achievements WHERE code='coffee_for_clerk'");
    const reset=randomUUID();
    r=await send('POST','/me/office/reset-achievements',{request_id:reset});assert.equal(r.code,200);
    assert.equal(r.data.state.achievements.length,0);
    assert(r.data.state.events.includes('coffee_buy'),'Reset preserves event completion');
    assert(r.data.state.completed.includes('coconut_raf'),'Reset preserves quest completion');
    assert.equal(r.data.interactions.find(n=>n.npc_id==='coffee_clerk').marker,'!');
    assert.deepEqual((await send('POST','/me/office/reset-achievements',{request_id:reset})).data,r.data);
    r=await interact('coffee_clerk');assert.equal(r.code,200);assert(r.data.dialogue_id);
    const restoreId=r.data.dialogue_id;
    const restored=await Promise.all([finish(restoreId),finish(restoreId)]);
    assert(restored.every(r=>r.code===200));
    assert(restored[0].data.state.achievements.includes('coffee_for_clerk'));
    assert.equal(Number(restored[0].data.state.money),0,'Recovery must not charge again');
    assert.equal((await pool.query('SELECT points FROM players WHERE id=1')).rows[0].points,'100','Recovery must not reward points again');
    assert.equal(Number((await pool.query("SELECT progress FROM global_quests WHERE code='new_year_2027'")).rows[0].progress),100);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM player_achievements WHERE player_id=2')).rows[0].n,1,'Other players unchanged');
    await send('POST','/me/shifts',{});
    assert.equal((await interact('guard')).code,409,'Office blocked during shift');
    await f.close();
    console.log('OFFICE DATABASE INTEGRATION PASS');
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
