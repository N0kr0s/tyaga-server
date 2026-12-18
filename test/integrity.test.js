const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const {Pool}=require('pg');
const fs=require('node:fs');
const path=require('node:path');
const enabled=process.env.TYAGA_DB_TESTS==='1';
test('P0/P1 PostgreSQL acceptance: two clean databases',{skip:!enabled},async t=>{
 const config={host:process.env.DB_HOST||'127.0.0.1',port:Number(process.env.DB_PORT||55437),user:process.env.DB_USER||'tyaga_test',password:process.env.DB_PASSWORD||'tyaga_test_only'};
 const admin=new Pool({...config,database:'postgres'});
 for(let pass=1;pass<=2;pass++)await t.test('fresh database '+pass,async t=>{
  const name='tyaga_accept_'+Date.now()+'_'+pass;
  await admin.query('CREATE DATABASE '+name);
  Object.assign(process.env,{DB_HOST:config.host,DB_PORT:String(config.port),DB_USER:config.user,DB_PASSWORD:config.password,DB_NAME:name});
  delete require.cache[require.resolve('../src/db')];
  const pool=require('../src/db');
  let app;
  try {
   const root=path.join(__dirname,'..');
   await pool.query(fs.readFileSync(path.join(root,'schema.sql'),'utf8'));
   const migrations=fs.readdirSync(path.join(root,'migrations')).filter(n=>n.endsWith('.sql')).sort();
   for(const name of migrations) {
    if(name.startsWith('013')) {
     await pool.query("INSERT INTO players(points) VALUES(123); INSERT INTO shop_progress(player_id,money) SELECT id,-456 FROM players");
    }
    if(name.startsWith('014')) {
     await pool.query("INSERT INTO shop_shifts(id,player_id,status,state) SELECT '00000000-0000-4000-a000-000000000001',id,'active','{}' FROM players");
     await pool.query(`INSERT INTO shop_shifts(id,player_id,status,state,result) SELECT '00000000-0000-4000-a000-000000000002',id,'completed','{}','{"shift_id":"00000000-0000-4000-a000-000000000002","net":100,"points":1,"success":true}' FROM players`);
    }
    await pool.query(fs.readFileSync(path.join(root,'migrations',name),'utf8'));
   }
   assert.deepEqual((await pool.query('SELECT money,points FROM economic_opening_balances')).rows,[{money:'-456',points:'123'}]);
   assert.equal((await pool.query("SELECT status FROM shop_shifts WHERE id='00000000-0000-4000-a000-000000000001'")).rows[0].status,'abandoned');
   assert.equal((await pool.query('SELECT count(*) FROM economic_operations')).rows[0].count,'0');
   t.diagnostic('PostgreSQL '+(await pool.query('SHOW server_version')).rows[0].server_version+'; last migration '+migrations.at(-1));
   // Clear cached modules so both builds use this independent database pool.
   for(const key of Object.keys(require.cache))if(key.includes('/src/') && !key.endsWith('/db.js'))delete require.cache[key];
   app=require('../src/server').buildApp({logger:false});await app.ready();
   let next=0;
   async function player(money=0) {
    const id=(await pool.query('INSERT INTO players DEFAULT VALUES RETURNING id')).rows[0].id;
    await pool.query('INSERT INTO shop_progress(player_id,money) VALUES($1,$2)',[id,money]);
    const token=createHash('sha256').update('acceptance-'+pass+'-'+(++next)).digest('hex');
    await pool.query("INSERT INTO auth_sessions(player_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[id,createHash('sha256').update(token).digest('hex')]);
    const p={id,token,device:randomBytes(32).toString('hex'),launch:randomUUID()};
    const boot=await app.inject({method:'POST',url:'/me/game-launch',headers:{authorization:'Bearer '+token,'x-tyaga-device':p.device,'x-tyaga-launch':p.launch},payload:{generation:'1'}});
    assert.equal(boot.statusCode,200,boot.body);
    return p;
   }
   async function send(p,method,url,payload) {
    if(method==='POST' && url==='/me/shifts' && !payload)payload={request_id:randomUUID()};
    const r=await app.inject({method,url,payload,headers:{authorization:'Bearer '+p.token,'x-tyaga-device':p.device,'x-tyaga-launch':p.launch}});
    return {code:r.statusCode,data:r.json()};
   }
   const post=(p,url,b)=>send(p,'POST',url,b),get=(p,url)=>send(p,'GET',url);
   const rows=async(sql,args)=>(await pool.query(sql,args)).rows;
   async function race(p,commands) {
    const gate=await pool.connect();
    try {
     await gate.query('BEGIN');
     if(p)await gate.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[p.id]);
     else await gate.query('SELECT code FROM global_quests FOR UPDATE');
     const requests=commands.map(fn=>fn());
     let waiting=0;
     for(let i=0;i<100;i++) {
      waiting=Number((await pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].count);
      if(waiting>=commands.length)break;
      await new Promise(resolve=>setTimeout(resolve,10));
     }
     await gate.query('COMMIT');
     const responses=await Promise.all(requests);
     assert(waiting>=commands.length,'Competing requests must block on separate connections before release');
     return responses;
    }finally{await gate.query('ROLLBACK');gate.release();}
   }
   async function ready(p,net=100) {
    const r=await post(p,'/me/shifts');assert.equal(r.code,200,JSON.stringify(r));
    const s=r.data.state;s.elapsed=180;s.phase='gap';s.gross=Math.max(net,0);s.fines=Math.max(-net,0);s.last=Date.now();s.paused=true;
    // Fixture is intentionally privileged; production has no route to set state.
    const current=(await rows('SELECT state FROM shop_shifts WHERE id=$1',[r.data.id]))[0].state;
    await pool.query('UPDATE shop_shifts SET state=$2 WHERE id=$1',[r.data.id,{...current,...s}]);return r.data.id;
   }
   async function coffee(p) {
    await pool.query("INSERT INTO office_state(player_id,accepted) VALUES($1,'[\"coconut_raf\"]') ON CONFLICT(player_id) DO UPDATE SET accepted=excluded.accepted",[p.id]);
   }
   const skin=(await rows("SELECT * FROM skins WHERE name='Nokros'"))[0];
   const purchase=(p,id=randomUUID(),offer=skin.offer_version)=>post(p,'/me/profile/skins/purchase',{request_id:id,skin_id:skin.id,offer_version:offer});
   await t.test('01 ownership; 02 concurrent complete and lost response',async()=>{
    const a=await player(),b=await player(),id=await ready(a);
    assert.equal((await get(b,'/me/shifts/'+id)).code,404);
    assert.equal((await post(b,`/me/shifts/${id}/complete`)).code,409);
    const result=await race(a,[()=>post(a,`/me/shifts/${id}/complete`),()=>post(a,`/me/shifts/${id}/complete`)]);
    assert.equal(result[0].code,200);assert.deepEqual(result[0],result[1]);
    assert.deepEqual(await post(a,`/me/shifts/${id}/complete`),result[0]);
    assert.equal((await rows('SELECT completed_shifts FROM shop_progress WHERE player_id=$1',[a.id]))[0].completed_shifts,'1');
    assert.equal((await rows('SELECT count(*) FROM economic_operations WHERE player_id=$1',[a.id]))[0].count,'1');
   });
   await t.test('03 abandon versus complete',async()=>{
    const a=await player(),id=await ready(a);
    const result=await race(a,[()=>post(a,`/me/shifts/${id}/abandon`),()=>post(a,`/me/shifts/${id}/complete`)]);
    const row=(await rows('SELECT status FROM shop_shifts WHERE id=$1',[id]))[0];
    assert(['completed','abandoned'].includes(row.status));
    assert.equal((await rows('SELECT count(*) FROM economic_operations WHERE player_id=$1',[a.id]))[0].count,row.status==='completed'?'1':'0');
    assert(result.some(r=>r.code===200));
   });
   await t.test('04 coffee charged once; receipt before active shift guard',async()=>{
    const a=await player(350);await coffee(a);const request_id=randomUUID();
    const request={request_id,npc_id:'coffee_clerk'};
    const r=await race(a,[()=>post(a,'/me/office/interact',request),()=>post(a,'/me/office/interact',{...request,request_id:randomUUID()})]);
    assert(r.every(r=>r.code===200),JSON.stringify(r));
    const state=(await get(a,'/me/progression')).data;
    assert.equal(state.money,'0');assert.equal(state.points,'100');assert(state.quests[0].completed_at);
    const badge=await rows("SELECT pa.* FROM player_achievements pa JOIN achievements a ON a.id=pa.achievement_id WHERE pa.player_id=$1 AND a.code='coffee_for_clerk'",[a.id]);
    const contributions=await rows('SELECT * FROM global_contributions WHERE player_id=$1',[a.id]);
    assert.equal(badge.length,1);assert.equal(contributions.length,1);assert.equal(contributions[0].amount,'100');
    assert.equal((await rows("SELECT count(*) FROM office_state WHERE player_id=$1 AND events ? 'coffee_buy'",[a.id]))[0].count,'1');
    t.diagnostic('coffee evidence '+JSON.stringify({initial:{money:350,points:0},request,responses:r,final:{money:state.money,points:state.points,badge,contributions}}));
    assert.equal((await rows('SELECT count(*) FROM economic_operations WHERE player_id=$1',[a.id]))[0].count,'1');
    await post(a,'/me/shifts');
    assert.deepEqual(await post(a,'/me/office/interact',request),r[0]);
   });
   await t.test('05 disabled quest and injected failure fully roll back',async()=>{
    const a=await player(350);await coffee(a);
    await pool.query("UPDATE quests SET available=false WHERE code='coconut_raf'");
    assert.equal((await post(a,'/me/office/interact',{request_id:randomUUID(),npc_id:'coffee_clerk'})).data.error,'quest_unavailable');
    await pool.query("UPDATE quests SET available=true WHERE code='coconut_raf'");
    await pool.query(`CREATE FUNCTION test_fail_achievement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected_after_debit'; END $$;
     CREATE TRIGGER test_failure BEFORE INSERT ON player_achievements FOR EACH ROW EXECUTE FUNCTION test_fail_achievement()`);
    assert.equal((await post(a,'/me/office/interact',{request_id:randomUUID(),npc_id:'coffee_clerk'})).code,500);
    await pool.query('DROP TRIGGER test_failure ON player_achievements; DROP FUNCTION test_fail_achievement()');
    assert.equal((await rows('SELECT money FROM shop_progress WHERE player_id=$1',[a.id]))[0].money,'350');
    for(const table of ['economic_operations','player_quests','player_achievements','office_requests'])assert.equal((await rows(`SELECT count(*) FROM ${table} WHERE player_id=$1`,[a.id]))[0].count,'0');
   });
   await t.test('06 concurrent coffee and skin: 10 synchronized races',async()=>{
    const outcomes={coffee:0,skin:0};const trials=[];
    for(let trial=1;trial<=10;trial++) {
     const a=await player(1500);await coffee(a);
     const request={request_id:randomUUID(),npc_id:'coffee_clerk'};
     const responses=await race(a,[()=>post(a,'/me/office/interact',request),()=>purchase(a)]);
     const balance=(await rows('SELECT money FROM shop_progress WHERE player_id=$1',[a.id]))[0].money;
     assert(['0','1150'].includes(balance));outcomes[balance==='0'?'skin':'coffee']++;
     const operations=await rows('SELECT * FROM economic_operations WHERE player_id=$1',[a.id]);
     assert.equal(operations.length,1);
     const contributions=await rows('SELECT * FROM global_contributions WHERE player_id=$1',[a.id]);assert.equal(contributions.length,1);
     assert.equal(contributions[0].amount,balance==='0'?'500':'100');
     trials.push({trial,player_id:a.id,initial_money:1500,coffee_request:request,responses,balance,operations,contributions});
    }
    t.diagnostic('race evidence '+JSON.stringify({repetitions:10,outcomes,trials}));
   });
   await t.test('07 debt and free choice',async()=>{
    const a=await player(100),id=await ready(a,-500);
    assert.equal((await post(a,`/me/shifts/${id}/complete`)).code,200);
    assert.equal((await purchase(a)).code,409);
    const state=(await get(a,'/me/progression')).data;assert.equal(state.money,'-400');assert.equal(state.money_earned,'0');
    const base=(await rows("SELECT id FROM skins WHERE name='Yanibox'"))[0];
    assert.equal((await post(a,'/me/profile/skins/select',{request_id:randomUUID(),skin_id:base.id,selection_version:'0'})).code,200);
   });
   await t.test('08 request conflict; 09 saved completion after reconnect',async()=>{
    const a=await player(),id=(await post(a,'/me/shifts')).data.id;
    const body={request_id:randomUUID(),seq:1,action:'pause'};
    assert.equal((await post(a,`/me/shifts/${id}/actions`,body)).code,200);
    assert.equal((await post(a,`/me/shifts/${id}/actions`,{...body,action:'resume'})).data.error,'request_conflict');
    const snapshot=await get(a,'/me/shifts/'+id);assert.equal(snapshot.data.id,id);assert(!('catalog' in snapshot.data.state));
   });
   await t.test('10 stale purchase receipt does not change selection; 11 changed offer',async()=>{
    const a=await player(4000),req=randomUUID();const first=await purchase(a,req);assert.equal(first.code,200,JSON.stringify(first));
    const base=(await rows("SELECT id FROM skins WHERE name='Yanibox'"))[0];
    assert.equal((await post(a,'/me/profile/skins/select',{request_id:randomUUID(),skin_id:base.id,selection_version:'0'})).code,200);
    assert.deepEqual(await purchase(a,req),first);
    assert.equal((await post(a,'/me/profile/skins/purchase',{request_id:req,skin_id:'99999',offer_version:skin.offer_version})).data.error,'request_conflict');
    assert.equal((await purchase(a)).code,200);
    assert.equal((await get(a,'/me/profile')).data.selected_skin_id,base.id);
    assert.equal((await get(a,'/me/progression')).data.points,'500');
    await pool.query('UPDATE skins SET price=price+1 WHERE id=$1',[skin.id]);
    const b=await player(5000);assert.equal((await purchase(b)).data.error,'offer_changed');
    assert.equal((await get(b,'/me/progression')).data.money,'5000');
    await pool.query('UPDATE skins SET price=1500 WHERE id=$1',[skin.id]);
   });
   await t.test('12 unique economic grounds; exact bigint; reconstruction',async()=>{
    const a=await player();const {applyOperation}=require('../src/services/economy');
    const c=await pool.connect();try {
     await c.query('BEGIN');await c.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[a.id]);
     for(const basis of ['a','a','b'])await applyOperation(c,a.id,'test',basis,0,100);
     await c.query('COMMIT');
    }finally{c.release();}
    const exact=await player();const large='9007199254740993';
    const ec=await pool.connect();try{await ec.query('BEGIN');await ec.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[exact.id]);await applyOperation(ec,exact.id,'test','exact',large,0);await ec.query('COMMIT');}finally{ec.release();}
    assert.equal((await rows('SELECT money FROM shop_progress WHERE player_id=$1',[exact.id]))[0].money,large);
    assert.equal((await get(a,'/me/progression')).data.points,'200');
    assert.equal((await rows('SELECT sum(amount) total FROM global_contributions WHERE player_id=$1',[a.id]))[0].total,'200');
    assert.equal((await rows(`SELECT p.points=o.points+sum(e.points_delta) AS valid FROM players p JOIN economic_opening_balances o ON o.player_id=p.id JOIN economic_operations e ON e.player_id=p.id WHERE p.id=$1 GROUP BY p.points,o.points`,[a.id]))[0].valid,true);
   });
   await t.test('13 overshoot and closed period',async()=>{
    await pool.query("UPDATE global_quests SET progress=9998,target=10000,ends_at=now()+interval '1 hour'");
    const {applyOperation}=require('../src/services/economy');const a=await player(),b=await player();
    async function award(p,basis){const c=await pool.connect();try{await c.query('BEGIN');await c.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[p.id]);await applyOperation(c,p.id,'test',basis,0,4);await c.query('COMMIT');}finally{c.release();}}
    await race(null,[()=>award(a,'one'),()=>award(b,'one')]);
    assert.equal((await rows('SELECT progress FROM global_quests'))[0].progress,'10006');
    const contributions=await rows('SELECT * FROM global_contributions WHERE player_id=ANY($1::bigint[]) ORDER BY player_id',[[a.id,b.id]]);
    assert.equal(contributions.length,2);assert.deepEqual(contributions.map(c=>c.player_id).sort(),[a.id,b.id].sort());assert(contributions.every(c=>c.amount==='4'));
    t.diagnostic('overshoot evidence '+JSON.stringify({initial:9998,target:10000,final:10006,contributions}));
    await pool.query("UPDATE global_quests SET ends_at=now()-interval '1 second'");await award(a,'two');
    assert.equal((await rows('SELECT progress FROM global_quests'))[0].progress,'10006');
   });
   async function boot(p,generation,recover=null) {
    const payload={generation:String(generation)};if(recover)payload.recover_shift_id=recover;
    return post(p,'/me/game-launch',payload);
   }
   await t.test('migration preserves and recovers already committed legacy result without new payout',async()=>{
    const id=(await rows('SELECT player_id FROM economic_opening_balances ORDER BY player_id LIMIT 1'))[0].player_id;
    const p={id,token:randomBytes(32).toString('hex'),device:randomBytes(32).toString('hex'),launch:randomUUID()};
    await pool.query("INSERT INTO auth_sessions(player_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[id,createHash('sha256').update(p.token).digest('hex')]);
    const recovered=await boot(p,1,'00000000-0000-4000-a000-000000000002');
    assert.equal(recovered.code,200);assert.equal(recovered.data.recovery.status,'completed');assert.equal(recovered.data.recovery.result.net,100);
    const state=(await get(p,'/me/progression')).data;assert.equal(state.money,'-456');assert.equal(state.points,'123');
    assert.equal((await rows('SELECT count(*) FROM economic_operations WHERE player_id=$1',[id]))[0].count,'0');
   });
   await t.test('restart cancels own unfinished shift once, frees office and preserves economic receipts',async()=>{
    const old=await player(2000),a=await ready(old,100);
    const current={...old,launch:randomUUID()};
    const restarted=await boot(current,2,a);assert.equal(restarted.code,200,JSON.stringify(restarted));
    assert.deepEqual(restarted.data.cancelled_shift_ids,[a]);assert.equal(restarted.data.recovery.status,'abandoned');
    assert.equal((await get(current,'/me/office')).data.active_shift,false);
    assert.equal((await get(current,'/me/progression')).data.money,'2000');
    assert.equal((await rows('SELECT count(*) FROM economic_operations WHERE player_id=$1',[old.id]))[0].count,'0');
    const offer=(await rows('SELECT offer_version FROM skins WHERE id=$1',[skin.id]))[0].offer_version;
    const skinRequest=randomUUID();const bought=await purchase(current,skinRequest,offer);assert.equal(bought.code,200);
    await coffee(current);const coffeeBody={request_id:randomUUID(),npc_id:'coffee_clerk'};
    const coffeeResult=await post(current,'/me/office/interact',coffeeBody);assert.equal(coffeeResult.code,200);
    const after=(await get(current,'/me/progression')).data;assert.equal(after.money,'150');assert.equal(after.points,'600');
    const b=(await post(current,'/me/shifts')).data.id;assert(b && b!==a);
    assert.deepEqual(await boot(current,2,a),restarted);
    assert.equal((await get(current,'/me/shifts/'+b)).data.status,'active');
    assert.equal((await boot(old,1)).data.error,'game_launch_expired');
    assert.equal((await post(old,'/me/shifts/'+a+'/complete')).code,409);
    const newer={...current,launch:randomUUID()};await boot(newer,3,b);
    assert.deepEqual(await purchase(newer,skinRequest,offer),bought);
    assert.deepEqual(await post(newer,'/me/office/interact',coffeeBody),coffeeResult);
    const final=(await get(newer,'/me/progression')).data;assert.equal(final.money,'150');assert.equal(final.points,'600');
   });
   await t.test('other device cannot cancel or continue active shift, but can use office and shop',async()=>{
    const owner=await player(2000),a=await ready(owner,100);
    const other={...owner,device:randomBytes(32).toString('hex'),launch:randomUUID()};
    const booted=await boot(other,1);assert.equal(booted.code,200);assert.deepEqual(booted.data.cancelled_shift_ids,[]);
    assert.equal((await get(other,'/me/office')).data.active_shift,false);
    assert.equal((await purchase(other,randomUUID(),(await rows('SELECT offer_version FROM skins WHERE id=$1',[skin.id]))[0].offer_version)).code,200);
    await coffee(other);assert.equal((await post(other,'/me/office/interact',{request_id:randomUUID(),npc_id:'coffee_clerk'})).code,200);
    assert.equal((await post(other,'/me/shifts')).data.error,'shift_active_elsewhere');
    assert.equal((await post(other,'/me/shifts/'+a+'/abandon')).data.error,'shift_device_mismatch');
    assert.equal((await post(other,'/me/shifts/'+a+'/complete')).data.error,'shift_device_mismatch');
    assert.equal((await post(other,'/me/shifts/'+a+'/actions',{request_id:randomUUID(),seq:1,action:'pause'})).data.error,'shift_device_mismatch');
    assert.equal((await get(other,'/me/shifts/'+a)).code,404);
    await boot({...other,launch:randomUUID()},2);
    assert.equal((await get(owner,'/me/shifts/'+a)).data.status,'active');
    assert.equal((await post(owner,'/me/shifts/'+a+'/complete')).code,200);
    assert.equal((await rows('SELECT completed_shifts FROM shop_progress WHERE player_id=$1',[owner.id]))[0].completed_shifts,'1');
   });
   await t.test('start intent is idempotent; new intent always replaces own active shift',async()=>{
    const p=await player(),intent={request_id:randomUUID()};
    const two=await race(p,[()=>post(p,'/me/shifts',intent),()=>post(p,'/me/shifts',intent)]);
    assert.deepEqual(two[0],two[1]);const a=two[0].data.id;
    const next=await post(p,'/me/shifts',{request_id:randomUUID()});assert.equal(next.code,200);assert.notEqual(next.data.id,a);
    assert.equal((await get(p,'/me/shifts/'+a)).data.status,'abandoned');
    assert.equal((await post(p,'/me/shifts',intent)).data.error,'shift_closed');
    assert.equal((await get(p,'/me/shifts/'+next.data.id)).data.status,'active');
   });
   await t.test('restart races complete without duplicate reward and restores committed completion',async()=>{
    for(let trial=0;trial<4;trial++) {
     const old=await player(),a=await ready(old,100),current={...old,launch:randomUUID()};
     const results=await race(old,[()=>post(old,'/me/shifts/'+a+'/complete'),()=>boot(current,2,a)]);
     const status=(await rows('SELECT status FROM shop_shifts WHERE id=$1',[a]))[0].status;
     const operations=await rows('SELECT * FROM economic_operations WHERE player_id=$1',[old.id]);
     assert.equal(operations.length,status==='completed'?1:0);
     const replay=await post(old,'/me/shifts/'+a+'/complete');
     if(status==='completed') {
      assert.equal(replay.code,200);assert.deepEqual(replay.data,results[1].data.recovery.result);
      assert.deepEqual(replay,results[0]);
     }else assert.equal(replay.code,409);
     assert.deepEqual(await boot(current,2,a),results[1]);
    }
    const old=await player(),a=await ready(old,100);const receipt=await post(old,'/me/shifts/'+a+'/complete');
    const current={...old,launch:randomUUID()};const booted=await boot(current,2,a);
    assert.deepEqual(booted.data.recovery.result,receipt.data);
    assert.equal((await rows('SELECT count(*) FROM economic_operations WHERE player_id=$1',[old.id]))[0].count,'1');
   });
   await t.test('14 reset absent; legacy purchase off; 15 merge blocked',async()=>{
    const a=await player();assert.equal((await post(a,'/me/office/reset-achievements',{request_id:randomUUID()})).code,404);
    assert.equal((await post(a,'/me/profile/skin',{skin_id:skin.id})).code,410);
    assert.equal((await post(a,'/auth/accounts/merge/start')).code,409);
   });
  }finally{if(app)await app.close();await pool.end();await admin.query('DROP DATABASE '+name);}
 });
 await admin.end();
});
