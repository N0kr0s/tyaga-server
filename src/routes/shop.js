const { randomUUID } = require("node:crypto");
const pool = require("../db");
const engine = require("../services/shop-engine");
const {calculate}=require("../services/shift-points");
const catalog = require("../shop-customers.json");
const { applyOperation } = require("../services/economy");
const { checkAndGrantAchievements } = require("../services/achievements");
const {parseContext,assertCurrent,assertDevice,assertShiftCurrent}=require("../services/game-launch");
const {isDeepStrictEqual}=require("node:util");
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
module.exports = async function (f) {
  const auth = { preHandler: [f.authenticate, parseContext, limit] };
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
    assertDevice(row,r);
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
          await c.query(`SELECT g.*, CASE WHEN clock_timestamp()<starts_at THEN 'scheduled' WHEN clock_timestamp()>=ends_at THEN 'ended' ELSE 'active' END AS status,
          COALESCE((SELECT sum(c.amount) FROM global_contributions c WHERE c.event_code=g.code AND c.player_id=$1),0)::text AS player_contribution,
          latest.id AS last_shift_id,
          COALESCE((SELECT sum(c.amount) FROM global_contributions c LEFT JOIN economic_operations e ON e.operation_id=c.operation_id
           WHERE c.event_code=g.code AND c.player_id=$1 AND ((e.type='shift' AND e.player_id=$1 AND e.basis=latest.id::text)
            OR (c.operation_id IS NULL AND c.source='shift:'||latest.id::text))),0)::text AS last_shift_contribution
          FROM global_quests g LEFT JOIN LATERAL (SELECT id FROM shop_shifts WHERE player_id=$1 AND status='completed' ORDER BY updated_at DESC,id DESC LIMIT 1) latest ON true
          ORDER BY g.ends_at,g.code`,[r.playerId])
        ).rows,
      };
    }),
  );
  f.post('/me/game-launch',{preHandler:[f.authenticate,parseContext],schema:{body:{type:'object',additionalProperties:false,required:['generation'],properties:{generation:{type:'string',pattern:'^[1-9][0-9]{0,17}$'},recover_shift_id:{type:['string','null'],format:'uuid'}}}}},async r=>transaction(async c=>{
    await progress(c,r.playerId);
    const {deviceHash,launchId}=r.gameContext;
    const prior=(await c.query('SELECT * FROM game_launches WHERE player_id=$1 AND device_hash=$2 AND launch_id=$3',[r.playerId,deviceHash,launchId])).rows[0];
    const current=(await c.query('SELECT * FROM game_devices WHERE player_id=$1 AND device_hash=$2',[r.playerId,deviceHash])).rows[0];
    if(prior) {
      if(!isDeepStrictEqual(prior.payload,r.body))engine.fail('request_conflict');
      if(current.launch_id!==launchId)engine.fail('game_launch_expired');
      return prior.response;
    }
    if(current && BigInt(r.body.generation)<=BigInt(current.generation))engine.fail('game_launch_expired');
    await c.query(`INSERT INTO game_devices(player_id,device_hash,generation,launch_id) VALUES($1,$2,$3,$4)
      ON CONFLICT(player_id,device_hash) DO UPDATE SET generation=excluded.generation,launch_id=excluded.launch_id`,[r.playerId,deviceHash,r.body.generation,launchId]);
    const cancelled=await c.query("UPDATE shop_shifts SET status='abandoned',updated_at=clock_timestamp() WHERE player_id=$1 AND status='active' AND owner_device_hash=$2 AND owner_launch_id<>$3 RETURNING id",[r.playerId,deviceHash,launchId]);
    let recovery=null;
    if(r.body.recover_shift_id) {
      const old=(await c.query(`SELECT id,status,result FROM shop_shifts WHERE id=$1 AND player_id=$2 AND (owner_device_hash=$3 OR (owner_device_hash IS NULL AND status='completed'))`,[r.body.recover_shift_id,r.playerId,deviceHash])).rows[0];
      if(old)recovery=old;
    }
    const response={launch_id:launchId,cancelled_shift_ids:cancelled.rows.map(r=>r.id),recovery};
    await c.query('INSERT INTO game_launches VALUES($1,$2,$3,$4,$5,$6)',[r.playerId,deviceHash,launchId,r.body.generation,r.body,response]);
    return response;
  }));
  f.post('/me/shifts',{...auth,schema:{body:{type:'object',additionalProperties:false,required:['request_id'],properties:{request_id:{type:'string',format:'uuid'}}}}},async r=>transaction(async c=>{
    const p=await progress(c,r.playerId);await assertCurrent(c,r);
    const {deviceHash,launchId}=r.gameContext;
    const prior=(await c.query('SELECT shift_id FROM shift_start_requests WHERE player_id=$1 AND device_hash=$2 AND launch_id=$3 AND request_id=$4',[r.playerId,deviceHash,launchId,r.body.request_id])).rows[0];
    if(prior) {
      const row=(await c.query('SELECT * FROM shop_shifts WHERE id=$1',[prior.shift_id])).rows[0];
      if(row.status!=='active')engine.fail('shift_closed');
      return {id:row.id,state:engine.publicState(row.state)};
    }
    const active=(await c.query("SELECT * FROM shop_shifts WHERE player_id=$1 AND status='active' FOR UPDATE",[r.playerId])).rows[0];
    if(active) {
      if(active.owner_device_hash!==deviceHash)engine.fail('shift_active_elsewhere');
      await c.query("UPDATE shop_shifts SET status='abandoned',updated_at=clock_timestamp() WHERE id=$1",[active.id]);
    }
    const state=engine.start(p.shop_rate,Date.now(),Number(p.completed_shifts),catalog);
    const row=(await c.query("INSERT INTO shop_shifts(id,player_id,status,state,owner_device_hash,owner_launch_id) VALUES($1,$2,'active',$3,$4,$5) RETURNING *",[randomUUID(),r.playerId,state,deviceHash,launchId])).rows[0];
    await c.query('INSERT INTO shift_start_requests VALUES($1,$2,$3,$4,$5)',[r.playerId,deviceHash,launchId,r.body.request_id,row.id]);
    return {id:row.id,state:engine.publicState(row.state)};
  }));
  f.get('/me/shifts/active',auth,async r=>{
    await assertCurrent(pool,r);
    const row=(await pool.query("SELECT * FROM shop_shifts WHERE player_id=$1 AND status='active' AND owner_device_hash=$2 AND owner_launch_id=$3",[r.playerId,r.gameContext.deviceHash,r.gameContext.launchId])).rows[0];
    return row?{id:row.id,state:engine.publicState(row.state)}:{id:null};
  });
  f.get('/me/shifts/:id',{...auth,schema:{params:{type:'object',properties:{id:{type:'string',format:'uuid'}},required:['id']}}},async(r,reply)=>{
    const row=(await pool.query(`SELECT * FROM shop_shifts WHERE id=$1 AND player_id=$2 AND (owner_device_hash=$3 OR (owner_device_hash IS NULL AND status='completed'))`,[r.params.id,r.playerId,r.gameContext.deviceHash])).rows[0];
    if(!row)return reply.code(404).send({error:'shift_not_found'});
    if(row.status==='active')await assertShiftCurrent(pool,row,r);
    return {id:row.id,status:row.status,...(row.status==='active'?{state:engine.publicState(row.state)}:{result:row.result})};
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
      await assertShiftCurrent(c,row,r);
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
      if (row.status === 'abandoned')return {success:true};
      await assertShiftCurrent(c,row,r);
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
      await assertShiftCurrent(c,row,r);
      const s = row.state;
      engine.advance(s, Date.now());
      if (s.elapsed < 180 || s.phase !== "gap")
        engine.fail("shift_not_finished");
      const reward=calculate(s);
      const {net,points}=reward;
      const {operation}=await applyOperation(c,r.playerId,'shift',row.id,net,points,'session_reward');
      const contributions=(await c.query('SELECT event_code,amount FROM global_contributions WHERE operation_id=$1 ORDER BY event_code',[operation.operation_id])).rows;
      await c.query('UPDATE shop_progress SET shop_rate=$2,completed_shifts=completed_shifts+1,revision=revision+1 WHERE player_id=$1',[r.playerId,s.rate]);
      const a = await c.query(
        "INSERT INTO player_achievements(player_id,achievement_id) SELECT $1,id FROM achievements WHERE code='first_shift' ON CONFLICT DO NOTHING RETURNING achievement_id",
        [r.playerId],
      );
      await checkAndGrantAchievements(c, r.playerId);
      const result = {
        success: true,
        shift_id: row.id,
        ...reward,
        contributions,
        gross: String(s.gross), fines: String(s.fines), served:s.served,sales:s.sales,lost:s.lost,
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
