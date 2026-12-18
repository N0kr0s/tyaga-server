const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const enabled=process.env.TYAGA_DB_TESTS==='1';
test('Alpha points v2, HR, event attribution and manual compensation',{skip:!enabled},async t=>{
 const config={host:process.env.DB_HOST||'127.0.0.1',port:Number(process.env.DB_PORT||55437),user:process.env.DB_USER||'tyaga_test',password:process.env.DB_PASSWORD||'tyaga_test_only'};
 const admin=new Pool({...config,database:'postgres'}),name='tyaga_alpha_'+Date.now();
 await admin.query('CREATE DATABASE '+name);
 Object.assign(process.env,{DB_HOST:config.host,DB_PORT:String(config.port),DB_USER:config.user,DB_PASSWORD:config.password,DB_NAME:name});
 const pool=require('../src/db');let app;
 const root=path.join(__dirname,'..');
 const rows=async(sql,args)=>(await pool.query(sql,args)).rows;
 const json=async(sql,args)=>(await rows(sql,args))[0];
 const diagnosticSql=fs.readFileSync(path.join(root,'ops/reconcile.sql'),'utf8').replace(/^BEGIN ISOLATION LEVEL.*;\n/m,'').replace(/^COMMIT;\n?/m,'');
 const diagnostics=async c=>(await c.query(diagnosticSql)).flatMap(r=>r.rows).filter(r=>r.issue.startsWith('error_'));
 try {
  await pool.query(fs.readFileSync(path.join(root,'schema.sql'),'utf8'));
  const migrations=fs.readdirSync(path.join(root,'migrations')).filter(n=>n.endsWith('.sql')).sort();
  for(const file of migrations.filter(n=>n.startsWith('0')&&n<='012_automatic_achievements.sql'))await pool.query(fs.readFileSync(path.join(root,'migrations',file),'utf8'));
  await pool.query("UPDATE global_quests SET starts_at=now()-interval '1 day',ends_at=now()+interval '1 day'");
  // Synthetic pre-013 history: 14,881 rubles; 148 shift points plus 500 non-shift points.
  const sample=(await json('INSERT INTO players(points) VALUES(648) RETURNING id')).id;
  const legacy=randomUUID();
  await pool.query('INSERT INTO shop_progress(player_id,money,completed_shifts) VALUES($1,14881,1)',[sample]);
  await pool.query(`INSERT INTO shop_shifts(id,player_id,status,state,result) VALUES($1,$2,'completed','{}',$3)`,[legacy,sample,{success:true,shift_id:legacy,net:14881,points:148}]);
  await pool.query("INSERT INTO points_transactions(player_id,amount,type) VALUES($1,148,'session_reward'),($1,500,'other')",[sample]);
  await pool.query("INSERT INTO global_contributions(event_code,source,player_id,amount) VALUES('new_year_2027',$2,$1,148),('new_year_2027',$3,$1,500)",[sample,'shift:'+legacy,'skin:sample']);
  await pool.query("UPDATE global_quests SET progress=648");
  const secondSample=(await json('INSERT INTO players DEFAULT VALUES RETURNING id')).id;
  await pool.query('INSERT INTO shop_progress(player_id,money) VALUES($1,30000)',[secondSample]);
  const zero=(await json('INSERT INTO players DEFAULT VALUES RETURNING id')).id;
  for(const file of migrations.filter(n=>n>'012_automatic_achievements.sql'))await pool.query(fs.readFileSync(path.join(root,'migrations',file),'utf8'));
  app=require('../src/server').buildApp({logger:false});await app.ready();
  t.diagnostic('PostgreSQL '+(await json('SHOW server_version')).server_version+'; last migration '+migrations.at(-1)+'; alpha_points_v2');
  async function auth(id) {
   const token=randomBytes(32).toString('hex'),p={id,token,device:randomBytes(32).toString('hex'),launch:randomUUID()};
   await pool.query("INSERT INTO auth_sessions(player_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[id,createHash('sha256').update(token).digest('hex')]);
   assert.equal((await send(p,'POST','/me/game-launch',{generation:'1'})).statusCode,200);return p;
  }
  async function player(){return auth((await json('INSERT INTO players DEFAULT VALUES RETURNING id')).id);}
  async function send(p,method,url,payload){return app.inject({method,url,payload,headers:{authorization:'Bearer '+p.token,'x-tyaga-device':p.device,'x-tyaga-launch':p.launch}});}
  async function post(p,url,payload){const r=await send(p,'POST',url,payload);assert.equal(r.statusCode,200,r.body);return r.json();}
  async function get(p,url){const r=await send(p,'GET',url);assert.equal(r.statusCode,200,r.body);return r.json();}
  async function complete(p,gross=0,extra={}) {
   const begin=await post(p,'/me/shifts',{request_id:randomUUID()});
   const {state}=await json('SELECT state FROM shop_shifts WHERE id=$1',[begin.id]);
   assert.equal(state.points_rules_version,'alpha_points_v2');
   Object.assign(state,{gross,elapsed:180,phase:'gap',paused:true,last:Date.now()},extra);
   if(extra.legacy)delete state.points_rules_version;
   await pool.query('UPDATE shop_shifts SET state=$2 WHERE id=$1',[begin.id,state]);
   return post(p,`/me/shifts/${begin.id}/complete`);
  }
  await t.test('approved compensation preview includes zero players, exact example and no writes',async()=>{
   const before=await json('SELECT count(*) n FROM economic_operations');
   const plan=await rows("SELECT * FROM alpha_points_plan('new_year_2027')");
   const entry=plan.find(p=>p.player_id===sample);
   assert.equal(entry.eligible,true,JSON.stringify(entry));assert.equal(entry.supplement,'1340');assert.equal(entry.expected_points,'1988');assert.equal(entry.other_points,'500');
   assert(plan.some(p=>p.player_id===zero && p.money==='0' && p.supplement==='0'));
   assert.deepEqual(await json('SELECT count(*) n FROM economic_operations'),before);
   const preview=await pool.query(fs.readFileSync(path.join(root,'ops/alpha-points-preview.sql'),'utf8'));assert(preview.length>5);
   t.diagnostic('dry-run sample '+JSON.stringify(entry));
  });
  await t.test('versioned settlements 0/debt/9/10/19/20, clean, fine, illegal no fine, rating independent',async()=>{
   for(const [gross,points] of [[0,'0'],[9,'0'],[10,'1'],[19,'1'],[20,'2']]) {
    const p=await player(),r=await complete(p,gross);assert.equal(r.points,points);assert.equal(r.points_breakdown.clean,'0');
   }
   const a=await player(),r=await complete(a,2000,{sales:1,checked_minor_refusals:1});
   assert.equal(r.points,'230');assert.deepEqual(r.points_breakdown,{earning:'200',passport:'5',clean:'25'});
   assert.deepEqual(r.contributions,[{event_code:'new_year_2027',amount:'230'}]);
   const old=await complete(await player(),366,{legacy:true,rate:.803,initial_rate:.8});assert.equal(old.points,'6');assert.equal(old.points_rules_version,'legacy_v1');
   for(const rate of [.3,1])assert.equal((await complete(await player(),2000,{rate,sales:1})).points,'225');
   assert.equal((await complete(await player(),2000,{sales:1,fines:1})).points,'199');
   assert.equal((await complete(await player(),2000,{sales:1,illegal_sales:1})).points,'200');
   assert.equal((await complete(await player(),100,{fines:600})).points,'0');
   const exact=await player(),huge=await complete(exact,'90071992547409930');assert.equal(huge.points,'9007199254740993');
   assert.equal((await get(exact,'/me/progression')).points,'9007199254740993');
   assert.equal(huge.contributions[0].amount,'9007199254740993');
   const exactPlan=await json("SELECT evidence FROM alpha_points_plan('new_year_2027') WHERE player_id=$1",[exact.id]);
   assert.equal(exactPlan.evidence.player.points,'9007199254740993');assert.equal(exactPlan.evidence.operations[0].points_delta,'9007199254740993');
   assert.equal((await json('SELECT target FROM global_quests')).target,'1000000');
   const repeat=await post(a,`/me/shifts/${r.shift_id}/complete`);assert.deepEqual(repeat,r);
   assert.equal((await json("SELECT count(*) n FROM economic_operations WHERE type='shift' AND basis=$1",[r.shift_id])).n,'1');
   t.diagnostic('settlement before '+JSON.stringify({money:'0',points:'0'})+' after '+JSON.stringify({player:a.id,receipt:r,progression:await get(a,'/me/progression')}));
  });
  await t.test('two players see shared progress and separate contribution; last zero shift, not last nonzero; legacy sources',async()=>{
   const a=await player(),b=await player();await complete(a,1000);await complete(b,2000);await complete(a,0);
   const pa=(await get(a,'/me/progression')).global_quests[0],pb=(await get(b,'/me/progression')).global_quests[0];
   assert.equal(pa.progress,pb.progress);assert.equal(pa.player_contribution,'100');assert.equal(pb.player_contribution,'200');
   assert.equal(pa.last_shift_contribution,'0');assert.equal(pb.last_shift_contribution,'200');assert(pa.last_shift_id);
   const old=(await get(await auth(sample),'/me/progression')).global_quests[0];assert.equal(old.player_contribution,'648');assert.equal(old.last_shift_contribution,'148');
   t.diagnostic('two players '+JSON.stringify({a:pa,b:pb,legacy:old}));
  });
  await t.test('closed campaign gives personal points only; complete retry preserves original contributions after deadline',async()=>{
   const a=await player(),r=await complete(a,2000,{sales:1,checked_minor_refusals:1});
   await pool.query("UPDATE global_quests SET ends_at=now()-interval '1 second'");
   assert.deepEqual(await post(a,`/me/shifts/${r.shift_id}/complete`),r);
   const b=await player(),without=await complete(b,2000,{sales:1});assert.equal(without.points,'225');assert.deepEqual(without.contributions,[]);
   assert.equal((await get(b,'/me/progression')).global_quests[0].last_shift_contribution,'0');
   await pool.query("UPDATE global_quests SET ends_at=now()+interval '1 day'");
  });
  await t.test('HR before/after real shift, irrespective of old intro, interrupted dialogue and no economic effects',async()=>{
   for(const introduced of [false,true]) {
    const p=await player();
    const before=await get(p,'/me/office');assert.equal(before.interactions.find(i=>i.npc_id==='hr').event_id,'hr_intro');
    if(introduced){const intro=await post(p,'/me/office/interact',{request_id:randomUUID(),npc_id:'hr'});await post(p,'/me/office/finish',{request_id:randomUUID(),dialogue_id:intro.dialogue_id});}
    await complete(p,0);
    const balance=await json('SELECT points FROM players WHERE id=$1',[p.id]);
    let conversation=await post(p,'/me/office/interact',{request_id:randomUUID(),npc_id:'hr'});
    assert(conversation.dialogue.some(l=>l.speaker==='coffee_clerk'));assert(!conversation.state.events.includes('hr_new_year_points_v1'));
    assert.equal((await get(p,'/me/office')).interactions.find(i=>i.npc_id==='hr').event_id,'hr_new_year_points_v1');
    conversation=await post(p,'/me/office/interact',{request_id:randomUUID(),npc_id:'hr'});
    const receipt=await post(p,'/me/office/finish',{request_id:randomUUID(),dialogue_id:conversation.dialogue_id});
    assert.equal(receipt.interactions.find(i=>i.npc_id==='hr').event_id,'');assert(receipt.state.events.includes('hr_new_year_points_v1'));
    assert.deepEqual(await json('SELECT points FROM players WHERE id=$1',[p.id]),balance);
    assert.equal((await json('SELECT count(*) n FROM economic_operations WHERE player_id=$1',[p.id])).n,'1');
   }
  });
  await t.test('compensation excludes missing primary contributions, incomplete receipt and merge; frozen drift is rejected',async()=>{
   const sampleAuth=await auth(sample);
   const c=await pool.connect();try {
    await c.query('BEGIN');await c.query("DELETE FROM global_contributions WHERE source=$1",['shift:'+legacy]);await c.query("UPDATE global_quests SET progress=progress-148");
    const plan=(await c.query("SELECT * FROM alpha_points_plan('new_year_2027') WHERE player_id=$1",[sample])).rows[0];
    assert.equal(plan.eligible,false);assert(plan.issues.includes('missing_expected_legacy_shift_contribution'));await c.query('ROLLBACK');
    await c.query('BEGIN');await c.query('UPDATE shop_shifts SET result=NULL WHERE id=$1',[legacy]);
    assert((await c.query("SELECT * FROM alpha_points_plan('new_year_2027') WHERE player_id=$1",[sample])).rows[0].issues.includes('incomplete_shift_receipts'));await c.query('ROLLBACK');
    await c.query('BEGIN');await c.query('INSERT INTO account_merge_audit(source_player_id,target_player_id) VALUES($1,$2)',[zero,sample]);
    assert((await c.query("SELECT * FROM alpha_points_plan('new_year_2027') WHERE player_id=$1",[sample])).rows[0].issues.includes('account_merge_history'));await c.query('ROLLBACK');
   }finally{c.release();}
   const batch=randomUUID(),digest=(await json("SELECT md5(alpha_points_snapshot('new_year_2027')::text) digest")).digest;
   await pool.query("SELECT alpha_points_freeze($1,'new_year_2027',$2)",[batch,digest]);
   const frozen=await json('SELECT snapshot FROM alpha_points_batches WHERE batch_id=$1',[batch]);assert(frozen.snapshot.players.some(p=>p.player_id===zero));
   await pool.query('UPDATE shop_progress SET money=money+1 WHERE player_id=$1',[sample]);
   await assert.rejects(pool.query('SELECT alpha_points_apply($1)',[batch]),/frozen_snapshot_changed/);
   await pool.query('UPDATE shop_progress SET money=money-1 WHERE player_id=$1',[sample]);
   // Inject failure after money-free accounting insert, verify whole package rollback.
   await pool.query(`CREATE FUNCTION alpha_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.player_id=${secondSample} AND NEW.amount=3000 THEN RAISE EXCEPTION 'injected_mid_batch'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER alpha_test_failure BEFORE INSERT ON global_contributions FOR EACH ROW EXECUTE FUNCTION alpha_test_failure()`);
   await assert.rejects(pool.query('SELECT alpha_points_apply($1)',[batch]),/injected_mid_batch/);
   assert.equal((await json('SELECT points FROM players WHERE id=$1',[sample])).points,'648');
   assert.equal((await json("SELECT count(*) n FROM economic_operations WHERE type='alpha_compensation'")).n,'0');
   await pool.query('DROP TRIGGER alpha_test_failure ON global_contributions; DROP FUNCTION alpha_test_failure()');
   const rollback=await pool.connect();try{await rollback.query('BEGIN');await rollback.query('SELECT alpha_points_apply($1)',[batch]);
    assert.equal((await rollback.query('SELECT points FROM players WHERE id=$1',[sample])).rows[0].points,'1988');
    const pendingChecks=(await rollback.query(fs.readFileSync(path.join(root,'ops/reconcile-in-transaction.sql'),'utf8'))).flatMap(r=>r.rows).filter(r=>r.issue.startsWith('error_'));assert.deepEqual(pendingChecks,[]);
    await rollback.query('ROLLBACK');
   }finally{rollback.release();}
   assert.equal((await json('SELECT points FROM players WHERE id=$1',[sample])).points,'648');
   assert.equal((await json('SELECT count(*) n FROM alpha_points_applications')).n,'0');
   // Both transactions must be waiting on independent PostgreSQL connections before release.
   const gate=await pool.connect();await gate.query('BEGIN');await gate.query('SELECT batch_id FROM alpha_points_batches WHERE batch_id=$1 FOR UPDATE',[batch]);
   const first=pool.query('SELECT alpha_points_apply($1) receipt',[batch]),second=pool.query('SELECT alpha_points_apply($1) receipt',[batch]);
   let waits=0;for(let i=0;i<200;i++){waits=Number((await json("SELECT count(*) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).n);if(waits>=2)break;await new Promise(r=>setTimeout(r,10));}
   await gate.query('COMMIT');gate.release();assert(waits>=2);
   const both=await Promise.all([first,second]);assert.deepEqual(both[0].rows,both[1].rows);
   assert.equal((await json('SELECT points FROM players WHERE id=$1',[sample])).points,'1988');
   assert.equal((await json('SELECT money FROM shop_progress WHERE player_id=$1',[sample])).money,'14881');
   assert.equal((await json('SELECT points FROM economic_opening_balances WHERE player_id=$1',[sample])).points,'648');
   const newPlayer=await player();
   assert.deepEqual((await pool.query('SELECT alpha_points_apply($1) receipt',[batch])).rows,both[0].rows);
   assert.equal((await json('SELECT points FROM players WHERE id=$1',[newPlayer.id])).points,'0');
   assert.equal((await json("SELECT count(*) n FROM economic_operations WHERE type='alpha_compensation' AND player_id=$1",[sample])).n,'1');
   assert.equal((await json('SELECT points FROM players WHERE id=$1',[secondSample])).points,'3000');
   assert.equal((await json("SELECT count(*) n FROM player_achievements pa JOIN achievements a ON a.id=pa.achievement_id WHERE pa.player_id=$1 AND a.code='three_hundred_bucks'",[secondSample])).n,'1');
   assert((await json("SELECT issues FROM alpha_points_plan('new_year_2027') WHERE player_id=$1",[sample])).issues.includes('already_compensated_do_not_pay_again'));
   const diag=await diagnostics(pool);assert.deepEqual(diag,[]);
   const alphaDiag=(await pool.query(fs.readFileSync(path.join(root,'ops/reconcile-alpha.sql'),'utf8'))).flatMap(r=>r.rows);assert.deepEqual(alphaDiag,[]);
   t.diagnostic('compensation COMMIT and repeat '+JSON.stringify({batch,receipt:both[0].rows,after:await get(sampleAuth,'/me/progression'),reconciliation_errors:diag}));
  });
 }finally{if(app)await app.close();await pool.end();await admin.query('DROP DATABASE '+name);await admin.end();}
});
