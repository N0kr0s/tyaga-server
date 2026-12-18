const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const {Pool}=require('pg');
const enabled=process.env.TYAGA_DB_TESTS==='1';
test('Reaudit: migration 012 -> 013 and reconciliation diagnostics',{skip:!enabled},async t=>{
 const evidence=process.env.TYAGA_REAUDIT_EVIDENCE||'/tmp/tyaga-reaudit-experiments';fs.mkdirSync(evidence,{recursive:true});
 const config={host:process.env.DB_HOST||'127.0.0.1',port:Number(process.env.DB_PORT||55437),user:process.env.DB_USER||'tyaga_test',password:process.env.DB_PASSWORD||'tyaga_test_only'};
 const admin=new Pool({...config,database:'postgres'});let pool;const report={experiments:[]};
 async function database(label,fn){
  const name='tyaga_reaudit_'+label+'_'+Date.now();await admin.query('CREATE DATABASE '+name);
  Object.assign(process.env,{DB_HOST:config.host,DB_PORT:String(config.port),DB_USER:config.user,DB_PASSWORD:config.password,DB_NAME:name});
  delete require.cache[require.resolve('../src/db')];pool=require('../src/db');
  for(const key of Object.keys(require.cache))if(key.includes('/src/')&&!key.endsWith('/db.js'))delete require.cache[key];
  try{
   await pool.query(fs.readFileSync(path.join(__dirname,'../schema.sql'),'utf8'));
   for(const name of fs.readdirSync(path.join(__dirname,'../migrations')).sort().filter(n=>n<='012_automatic_achievements.sql'))await pool.query(fs.readFileSync(path.join(__dirname,'../migrations',name),'utf8'));
   await fn(pool);
  }finally{await pool.end();await admin.query('DROP DATABASE '+name);}
 }
 const diagSql=fs.readFileSync(path.join(__dirname,'../ops/reconcile.sql'),'utf8').replace(/^BEGIN ISOLATION LEVEL.*;\n/m,'').replace(/^COMMIT;\n?/m,'');
 async function diag(c){return (await c.query(diagSql)).flatMap(r=>r.rows);}
 const errors=rows=>rows.filter(r=>r.issue.startsWith('error_'));
 const migration=()=>fs.readFileSync(path.join(__dirname,'../migrations/013_economic_operations.sql'),'utf8');
 async function snapshot(c){const out={};for(const table of ['players','shop_progress','player_quests','player_achievements','office_state','office_requests','points_transactions','global_contributions','global_quests','player_skins','player_profiles'])out[table]=(await c.query('SELECT * FROM '+table)).rows;return out;}
 try{
 await t.test('migration preserves balances/valid rights, counts invalid selection, detects and rolls back corruption',()=>database('migration',async c=>{
  const a=(await c.query('INSERT INTO players(points) VALUES(123) RETURNING id')).rows[0].id;
  const b=(await c.query('INSERT INTO players DEFAULT VALUES RETURNING id')).rows[0].id;
  await c.query('INSERT INTO shop_progress(player_id,money) VALUES($1,1000),($2,0)',[a,b]);
  const skin=(await c.query("SELECT id FROM skins WHERE name='Nokros'")).rows[0].id;
  await c.query("INSERT INTO player_skins(player_id,skin_id,source) VALUES($1,$2,'purchase')",[a,skin]);
  await c.query('INSERT INTO player_profiles(player_id,selected_skin_id) VALUES($1,$3),($2,$3)',[a,b,skin]);
  await c.query("INSERT INTO points_transactions(player_id,amount,type) VALUES($1,123,'other')",[a]);
  await c.query("UPDATE global_quests SET progress=12,starts_at=now()-interval '1 hour',ends_at=now()+interval '1 hour'");
  await c.query("INSERT INTO global_contributions(event_code,source,player_id,amount) VALUES('new_year_2027','legacy',$1,12)",[a]);
  const before=await snapshot(c);
  const preflight=await c.query(fs.readFileSync(path.join(__dirname,'../ops/preflight-013.sql'),'utf8'));
  assert.equal(preflight[2].rows[0].selected_skins_to_reset,'1');
  await c.query(migration());
  const after=await snapshot(c);
  assert.deepEqual(before.players,after.players);assert.deepEqual(before.shop_progress,after.shop_progress);assert.deepEqual(before.player_skins,after.player_skins);
  assert.equal(after.player_profiles.find(p=>p.player_id===a).selected_skin_id,skin);assert.equal(after.player_profiles.find(p=>p.player_id===b).selected_skin_id,null);
  const zero=(await c.query('INSERT INTO players DEFAULT VALUES RETURNING id')).rows[0].id;
  let diagnostics=await diag(c);assert.equal(errors(diagnostics).length,0);
  assert(diagnostics.some(r=>r.issue==='legacy_points_without_operation'));assert(diagnostics.some(r=>r.issue==='legacy_contribution_without_operation'));
  const {applyOperation}=require('../src/services/economy');
  const tx=await c.connect();try{await tx.query('BEGIN');await tx.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[zero]);await tx.query('INSERT INTO shop_progress(player_id) VALUES($1)',[zero]);await applyOperation(tx,zero,'reward','new-player',30,100);await tx.query('COMMIT');}finally{tx.release();}
  assert.equal(errors(await diag(c)).length,0);
  const corruptions=[];
  async function corrupt(label,sql,args,expected){const tx=await c.connect();try{await tx.query('BEGIN');await tx.query(sql,args);const detected=await diag(tx);assert(detected.some(r=>r.issue===expected),label+': '+JSON.stringify(detected));corruptions.push({label,expected,detected});await tx.query('ROLLBACK');}finally{tx.release();}assert.equal(errors(await diag(c)).length,0);}
  await corrupt('unexplained new balance','UPDATE players SET points=1 WHERE id=$1',[b],'error_balance_mismatch');
  const noOpening=(await c.query('INSERT INTO players DEFAULT VALUES RETURNING id')).rows[0].id;
  await corrupt('missing opening for nonzero balance','UPDATE players SET points=1 WHERE id=$1',[noOpening],'error_missing_opening_balance');
  await corrupt('posting owner','UPDATE points_transactions SET player_id=$1 WHERE operation_id IS NOT NULL',[b],'error_points_owner_mismatch');
  await corrupt('posting amount','UPDATE points_transactions SET amount=amount+1 WHERE operation_id IS NOT NULL',[],'error_points_amount_mismatch');
  await corrupt('contribution owner','UPDATE global_contributions SET player_id=$1 WHERE operation_id IS NOT NULL',[b],'error_contribution_owner_mismatch');
  await corrupt('contribution amount','UPDATE global_contributions SET amount=amount+1 WHERE operation_id IS NOT NULL',[],'error_contribution_amount_mismatch');
  await corrupt('new missing posting basis',"INSERT INTO points_transactions(player_id,amount,type) VALUES($1,1,'other')",[zero],'error_new_points_without_operation');
  await corrupt('new missing contribution basis',"INSERT INTO global_contributions(event_code,source,player_id,amount) VALUES('new_year_2027','missing-new',$1,1)",[zero],'error_new_contribution_without_operation');
  const tx2=await c.connect();try{await tx2.query('BEGIN');await tx2.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[zero]);await applyOperation(tx2,zero,'shift',randomUUID(),0,1);const detected=await diag(tx2);assert(detected.some(r=>r.issue==='error_operation_basis_missing'));corruptions.push({label:'missing gameplay shift basis',detected});await tx2.query('ROLLBACK');}finally{tx2.release();}
  assert.equal(errors(await diag(c)).length,0);
  report.experiments.push({name:'migration',postgres:(await c.query('SHOW server_version')).rows[0].server_version,before,preflight:preflight.flatMap(r=>r.rows),after,initial_diagnostics:diagnostics,corruptions,final_diagnostics:await diag(c),result:'PASS'});
 }));
 const baseline=process.env.TYAGA_BASELINE_DIR;
 await t.test('same coffee rejection and reward grounds on original and current handlers',{skip:!baseline},async()=>{
  const comparison=[];
  for(const version of ['baseline','current'])await database(version,async c=>{
   if(version==='current'){await c.query(migration());await c.query(fs.readFileSync(path.join(__dirname,'../migrations/014_launch_owned_shifts.sql'),'utf8'));}
   const id=(await c.query('INSERT INTO players DEFAULT VALUES RETURNING id')).rows[0].id;
   await c.query('INSERT INTO shop_progress(player_id,money) VALUES($1,350)',[id]);
   await c.query("INSERT INTO office_state(player_id,accepted) VALUES($1,'[\"coconut_raf\"]')",[id]);
   await c.query("UPDATE quests SET available=false WHERE code='coconut_raf'");
   await c.query("UPDATE global_quests SET starts_at=now()-interval '1 hour',ends_at=now()+interval '1 hour'");
   const device=randomBytes(32).toString('hex'),launch=randomUUID();
   const token=randomBytes(32).toString('hex');await c.query("INSERT INTO auth_sessions(player_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[id,createHash('sha256').update(token).digest('hex')]);
   const f=require('fastify')({ajv:{customOptions:{removeAdditional:false}}});
   f.decorate('authenticate',require('../src/services/auth').requireAuth);
   let rewards;
   if(version==='baseline'){
    const dbPath=path.join(baseline,'src/db.js');require.cache[require.resolve(dbPath)]={id:dbPath,filename:dbPath,loaded:true,exports:c};
    await f.register(require(path.join(baseline,'src/routes/office.js')));rewards=require(path.join(baseline,'src/services/shop-rewards.js'));
   }else{await f.register(require('../src/routes/shop'));await f.register(require('../src/routes/office'));rewards=require('../src/services/shop-rewards');}
   await f.ready();
   try{
    if(version==='current') {
     const boot=await f.inject({method:'POST',url:'/me/game-launch',headers:{authorization:'Bearer '+token,'x-tyaga-device':device,'x-tyaga-launch':launch},payload:{generation:'1'}});assert.equal(boot.statusCode,200,boot.body);
    }
    const before=await snapshot(c);const request={request_id:'11111111-1111-4111-a111-111111111111',npc_id:'coffee_clerk'};
    const r=await f.inject({method:'POST',url:'/me/office/interact',payload:request,headers:{authorization:'Bearer '+token,'x-tyaga-device':device,'x-tyaga-launch':launch}});
    const after=await snapshot(c);
    assert.equal(r.statusCode,version==='baseline'?200:409);
    assert.equal(after.shop_progress[0].money,version==='baseline'?'0':'350');
    if(version==='current')assert.deepEqual(before,after);
    const tx=await c.connect();try{await tx.query('BEGIN');await tx.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[id]);for(const basis of ['same','same','different'])await rewards.grantPoints(tx,id,basis,100);await tx.query('COMMIT');}finally{tx.release();}
    const final=await snapshot(c);assert.equal(final.players[0].points,version==='baseline'?'300':'200');assert.equal(final.global_quests[0].progress,'200');
    comparison.push({version,request,coffee_http:r.statusCode,coffee_response:r.json(),before,after_coffee:after,after_rewards:final,operation_count:version==='current'?(await c.query('SELECT count(*) FROM economic_operations')).rows[0].count:null});
   }finally{await f.close();}
  });
  report.experiments.push({name:'baseline-vs-current',comparison,result:'PASS'});
 });
 }finally{fs.writeFileSync(path.join(evidence,'experiments.json'),JSON.stringify(report,null,2));await admin.end();}
});
