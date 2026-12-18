// Explicit, opt-in 3-minute test: isolated PostgreSQL database and real Godot processes.
const {Pool}=require('pg');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const http=require('node:http');
const {spawn}=require('node:child_process');
(async()=>{
 if(process.env.TYAGA_LIVE_E2E!=='1')throw Error('Explicit opt-in required: TYAGA_LIVE_E2E=1');
 const evidence=process.env.TYAGA_E2E_EVIDENCE||'/tmp/tyaga-reaudit-e2e-'+process.pid;fs.mkdirSync(evidence,{recursive:true});
 const config={host:process.env.DB_HOST||'127.0.0.1',port:Number(process.env.DB_PORT||55437),user:process.env.DB_USER||'tyaga_test',password:process.env.DB_PASSWORD};
 if(!config.password)throw Error('Set DB_PASSWORD for isolated test role');
 const admin=new Pool({...config,database:'postgres'}),name='tyaga_e2e_'+Date.now();
 await admin.query('CREATE DATABASE '+name);
 Object.assign(process.env,{DB_HOST:config.host,DB_PORT:String(config.port),DB_USER:config.user,DB_PASSWORD:config.password,DB_NAME:name});
 const pool=require('../src/db');let app,proxy;
 const trace=[];let order=0,dropComplete=true,dropSale=true,dropBootstrap=true;
 try {
  const root=path.join(__dirname,'..');
  const clientRoot=process.env.TYAGA_CLIENT_ROOT||path.resolve(root,'../../tyaga');
  const sourceFiles=['src/server.js','src/routes/shop.js','src/services/shop-engine.js','src/services/economy.js','migrations/013_economic_operations.sql','migrations/014_launch_owned_shifts.sql','migrations/015_alpha_points.sql','src/services/shift-points.js','ops/network-recovery-e2e.js'];
  fs.writeFileSync(path.join(evidence,'source-sha256.json'),JSON.stringify({...Object.fromEntries(sourceFiles.map(file=>['server/'+file,createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')])),...Object.fromEntries(['scripts/network/game_api.gd','scripts/network/game_launch.gd','tests/shift/live_network_recovery.gd'].map(file=>['client/'+file,createHash('sha256').update(fs.readFileSync(path.join(clientRoot,file))).digest('hex')]))},null,2));
  await pool.query(fs.readFileSync(path.join(root,'schema.sql'),'utf8'));
  for(const file of fs.readdirSync(path.join(root,'migrations')).sort())await pool.query(fs.readFileSync(path.join(root,'migrations',file),'utf8'));
  const id=(await pool.query('INSERT INTO players DEFAULT VALUES RETURNING id')).rows[0].id;
  await pool.query('INSERT INTO shop_progress(player_id,money) VALUES($1,2000)',[id]);
  const token=randomBytes(32).toString('hex');await pool.query("INSERT INTO auth_sessions(player_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[id,createHash('sha256').update(token).digest('hex')]);
  app=require('../src/server').buildApp({logger:false});const upstream=await app.listen({host:'127.0.0.1',port:0});
  proxy=http.createServer(async(req,res)=>{
   const entry={order:++order,started_at:new Date().toISOString(),method:req.method,url:req.url};trace.push(entry);
   try {
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=Buffer.concat(chunks).toString();entry.request=body?JSON.parse(body):null;
    const response=await fetch(upstream+req.url,{method:req.method,headers:{authorization:req.headers.authorization,'content-type':'application/json','x-tyaga-device':req.headers['x-tyaga-device']||'','x-tyaga-launch':req.headers['x-tyaga-launch']||''},...(body?{body}:{})});
    const data=await response.text();entry.status=response.status;entry.response=JSON.parse(data);entry.finished_at=new Date().toISOString();
    let hide=false;
    if(dropComplete && req.url.endsWith('/complete') && response.ok){dropComplete=false;hide=true;}
    if(dropSale && req.url.endsWith('/actions') && entry.request.action==='sell' && response.ok){dropSale=false;hide=true;}
    if(dropBootstrap && req.url==='/me/game-launch' && response.ok && entry.response.cancelled_shift_ids.length){dropBootstrap=false;hide=true;}
    if(hide){entry.hidden_after_commit=true;res.socket.destroy();return;}
    res.writeHead(response.status,{'content-type':'application/json'});res.end(data);
   }catch(e){entry.proxy_error=e.message;res.destroy();}
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  const project=path.join(evidence,'project');fs.mkdirSync(path.join(project,'scripts/network'),{recursive:true});
  fs.copyFileSync(path.join(clientRoot,'scripts/network/game_api.gd'),path.join(project,'scripts/network/game_api.gd'));
  fs.copyFileSync(path.join(clientRoot,'tests/shift/live_network_recovery.gd'),path.join(project,'main.gd'));
  fs.copyFileSync(path.join(clientRoot,'scripts/network/game_launch.gd'),path.join(project,'scripts/network/game_launch.gd'));
  fs.writeFileSync(path.join(project,'project.godot'),`config_version=5\n[application]\nconfig/name="TYAGA_live_${randomUUID()}"\nrun/main_scene="res://main.tscn"\n[autoload]\nGameLaunch="*res://scripts/network/game_launch.gd"\nPlayerData="*res://player.gd"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n`);
  fs.writeFileSync(path.join(project,'main.tscn'),'[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Test" type="Node"]\nscript=ExtResource("1")\n');
  fs.writeFileSync(path.join(project,'player.gd'),'extends Node\nvar player_id := int(OS.get_environment("TYAGA_E2E_PLAYER"))\nvar token := OS.get_environment("TYAGA_E2E_TOKEN")\nvar money := 0\nvar points := 0\nfunc save_data() -> void:pass\n');
  const godot=process.env.GODOT_BIN||'/home/nokros/.local/share/Steam/steamapps/common/Godot Engine/godot.x11.opt.tools.64';
  async function snapshot(label){const rows={label,at:new Date().toISOString()};for(const table of ['players','shop_progress','shop_shifts','economic_opening_balances','economic_operations','points_transactions','global_contributions','global_quests'])rows[table]=(await pool.query('SELECT * FROM '+table)).rows;
   // Internal customer catalog contains only synthetic fixture characters, no live players.
   fs.writeFileSync(path.join(evidence,label+'.json'),JSON.stringify(rows,null,2));return rows;}
  await snapshot('before');
  for(const stage of ['play','recover','cancel_again','new']) {
   const output=await new Promise((resolve,reject)=>{
    const child=spawn(godot,['--headless','--path',project],{env:{...process.env,TYAGA_E2E_URL:'http://127.0.0.1:'+proxy.address().port,TYAGA_E2E_STAGE:stage,TYAGA_E2E_PLAYER:id,TYAGA_E2E_TOKEN:token}});
    let log='';const timer=setTimeout(()=>{child.kill();reject(Error('Godot stage timeout '+stage));},250000);
    child.stdout.on('data',b=>{log+=b;process.stdout.write(b);});child.stderr.on('data',b=>{log+=b;process.stdout.write(b);});
    child.on('error',reject);child.on('close',code=>{clearTimeout(timer);fs.writeFileSync(path.join(evidence,'godot-'+stage+'.log'),log);if(code!==0||log.includes('SCRIPT ERROR')||!log.includes('LIVE NETWORK STAGE PASS '+stage))reject(Error('stage failed '+stage));else resolve(log);});
   });
   await snapshot('after-'+stage);
  }
  const final=await snapshot('final');
  const completed=final.shop_shifts.filter(s=>s.status==='completed');assert.equal(completed.length,1);
  const receipt=completed[0].result;assert(receipt.net>0 && receipt.points>0);assert.equal(final.shop_progress[0].completed_shifts,'1');
  assert.equal(final.economic_operations.length,3);assert.equal(final.economic_operations.find(o=>o.type==='shift').money_delta,String(receipt.net));
  assert.equal(final.shop_progress[0].money,String(2000n+BigInt(receipt.net)-1850n));assert.equal(final.players[0].points,String(BigInt(receipt.points)+600n));
  assert.equal(final.points_transactions.length,3);assert.equal(final.global_contributions.length,3);
  assert.equal(final.shop_shifts.filter(s=>s.status==='abandoned').length,2);
  const completeTrace=trace.filter(r=>r.url.endsWith('/complete'));assert.equal(completeTrace.length,1);
  const recovered=trace.find(r=>r.url==='/me/game-launch'&&r.response?.recovery?.status==='completed');assert.deepEqual(recovered.response.recovery.result,completeTrace[0].response);
  const lostBoot=trace.find(r=>r.url==='/me/game-launch'&&r.hidden_after_commit);assert(lostBoot);
  const replayBoot=trace.find(r=>r.order>lostBoot.order&&r.url==='/me/game-launch'&&r.request.generation===lostBoot.request.generation);assert.deepEqual(replayBoot.response,lostBoot.response);
  const sale=trace.find(r=>r.hidden_after_commit&&r.url.endsWith('/actions')&&r.request.action==='sell');assert(sale);
  assert.equal(trace.filter(r=>r.url===sale.url&&r.request?.request_id===sale.request.request_id).length,2);
  assert.equal(trace.filter(r=>r.url===sale.url&&r.request?.action==='sell'&&r.status===200).length,2);
  const reject=trace.find(r=>r.response?.error==='shift_paused');assert(reject);
  const next=trace.find(r=>r.order>reject.order&&r.url.endsWith('/actions'));assert.equal(next.request.action,'resume');assert.notEqual(next.request.request_id,reject.request.request_id);
  const summary={postgres:(await pool.query('SHOW server_version')).rows[0].server_version,migration:'015',points_rules_version:receipt.points_rules_version,completed_shift:completed[0].id,receipt,operations:final.economic_operations.length,points_transactions:final.points_transactions.length,contributions:final.global_contributions.length,http_requests:trace.length,process_restarts:3,ready_state_fixture:false,result:'PASS'};
  fs.writeFileSync(path.join(evidence,'summary.json'),JSON.stringify(summary,null,2));console.log('LIVE HTTP POSTGRESQL RECOVERY PASS',JSON.stringify(summary));
 }finally{
  fs.writeFileSync(path.join(evidence,'http-trace.json'),JSON.stringify(trace,null,2));
  if(proxy)await new Promise(resolve=>proxy.close(resolve));if(app)await app.close();await pool.end();await admin.query('DROP DATABASE '+name);await admin.end();
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
