const {parseContext,assertCurrent,ownActive}=require('../services/game-launch');
const pool=require('../db');
const catalog=require('../office-catalog.json');
const engine=require('../services/office-engine');
require('../services/office-validation')(catalog);
const {createHash,randomUUID}=require('node:crypto');
const {grantPoints,completeQuest}=require('../services/shop-rewards');
const {checkAndGrantAchievements}=require('../services/achievements');
const {applyOperation,fail}=require('../services/economy');
const {isDeepStrictEqual}=require('node:util');
const version=createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
module.exports=async function(f) {
 const auth={preHandler:[f.authenticate,parseContext]};
 const quests=new Set((await pool.query('SELECT code FROM quests')).rows.map(r=>r.code));
 const achievements=new Set((await pool.query('SELECT code FROM achievements')).rows.map(r=>r.code));
 function checkReferences(condition) {
  for(const [key,value] of Object.entries(condition)) {
   if(key==='all' || key==='any')value.forEach(checkReferences);
   else if(key==='not')checkReferences(value);
   else if(['quest_accepted','quest_completed'].includes(key) && !quests.has(value))throw new Error('Unknown office quest '+value);
   else if(key==='achievement' && !achievements.has(value))throw new Error('Unknown office achievement '+value);
  }
 }
 for(const event of catalog.events) {
  checkReferences(event.available_if);event.requirements.forEach(r=>checkReferences(r.condition));
  for(const effect of event.effects) {
   if(['accept_quest','complete_quest'].includes(effect.type) && !quests.has(effect.id))throw new Error('Unknown quest '+effect.id);
   if(effect.type==='achievement' && !achievements.has(effect.id))throw new Error('Unknown achievement '+effect.id);
  }
 }
 async function tx(id,fn,requireIdle=true) {
  const c=await pool.connect();
  try {
   await c.query('BEGIN');
   await c.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[id]);
   await c.query('INSERT INTO shop_progress(player_id) VALUES($1) ON CONFLICT DO NOTHING',[id]);
   await c.query('INSERT INTO office_state(player_id) VALUES($1) ON CONFLICT DO NOTHING',[id]);
   const active=await c.query("SELECT id FROM shop_shifts WHERE player_id=$1 AND status='active'",[id]);
   if(requireIdle && active.rowCount) { const e=new Error('shift_active'); e.statusCode=409; throw e; }
   const result=await fn(c); await c.query('COMMIT');return result;
  } catch(e) {await c.query('ROLLBACK');throw e;} finally {c.release();}
 }
 async function state(c,id) {
  const p=(await c.query('SELECT * FROM shop_progress WHERE player_id=$1',[id])).rows[0];
  const o=(await c.query('SELECT * FROM office_state WHERE player_id=$1',[id])).rows[0];
  const owned=(await c.query('SELECT a.code,a.name FROM achievements a JOIN player_achievements pa ON pa.achievement_id=a.id WHERE pa.player_id=$1',[id])).rows;
  return {...p,...o,points:(await c.query('SELECT points FROM players WHERE id=$1',[id])).rows[0].points,completed:(await c.query('SELECT quest_code FROM player_quests WHERE player_id=$1',[id])).rows.map(r=>r.quest_code),achievements:owned.map(r=>r.code),achievement_names:Object.fromEntries(owned.filter(r=>r.code).map(r=>[r.code,r.name]))};
 }
 async function effects(c,id,event) {
  const money=event.effects.filter(e=>e.type==='money').reduce((n,e)=>n+e.amount,0);
  const quest=event.effects.find(e=>e.type==='complete_quest');
  if(quest)await completeQuest(c,id,quest.id,money);
  else if(money)await applyOperation(c,id,'office',event.id,money,0,'other',money<0);
  for(const effect of event.effects) {
   if(effect.type==='accept_quest') await c.query("UPDATE office_state SET accepted=CASE WHEN accepted ? $2 THEN accepted ELSE accepted || jsonb_build_array($2::text) END WHERE player_id=$1",[id,effect.id]);
   else if(effect.type==='complete_quest') continue;
   else if(effect.type==='money') continue;
   else if(effect.type==='reputation') await c.query('UPDATE shop_progress SET shop_rate=GREATEST(0,LEAST(1,shop_rate+$2)),revision=revision+1 WHERE player_id=$1',[id,effect.amount]);
   else if(effect.type==='points') await grantPoints(c,id,'office:'+event.id+':'+id,effect.amount);
   else if(effect.type==='achievement') {
    await c.query('INSERT INTO player_achievements(player_id,achievement_id) SELECT $1,id FROM achievements WHERE code=$2 ON CONFLICT DO NOTHING',[id,effect.id]);
    const present=await c.query('SELECT 1 FROM player_achievements pa JOIN achievements a ON a.id=pa.achievement_id WHERE pa.player_id=$1 AND a.code=$2',[id,effect.id]);
    if(present.rowCount!==1)fail('achievement_unavailable');
   }
   else throw new Error('unknown_office_effect');
  }
  if(!event.repeatable) await c.query("UPDATE office_state SET events=CASE WHEN events ? $2 THEN events ELSE events || jsonb_build_array($2::text) END WHERE player_id=$1",[id,event.id]);
  await checkAndGrantAchievements(c,id);
 }
 function snapshot(s) {return {version,state:s,interactions:Object.keys(catalog.characters).filter(id=>id!=='player').map(npc=>{const e=engine.choose(catalog,npc,s);return {npc_id:npc,event_id:e?.id||'',marker:e?.marker||''};})};}
 f.get('/me/office',auth,r=>tx(r.playerId,async c=>{await checkAndGrantAchievements(c,r.playerId);const result=snapshot(await state(c,r.playerId));await assertCurrent(c,r);result.active_shift=await ownActive(c,r);return result;},false));
 const schema={body:{type:'object',additionalProperties:false,required:['request_id'],properties:{request_id:{type:'string',format:'uuid'},npc_id:{type:'string',maxLength:64},dialogue_id:{type:'string',format:'uuid'}}}};
 for(const operation of ['interact','finish']) f.post('/me/office/'+operation,{...auth,schema},r=>tx(r.playerId,async c=>{
  const payload={operation,...r.body};
  const prior=(await c.query('SELECT payload,response FROM office_requests WHERE player_id=$1 AND request_id=$2',[r.playerId,r.body.request_id])).rows[0];
  if(prior) {
   if(!isDeepStrictEqual(prior.payload,payload)) {const e=new Error('request_id_conflict');e.statusCode=409;throw e;}
   return prior.response;
  }
  await assertCurrent(c,r);
  if(await ownActive(c,r))fail('shift_active');
  let s=await state(c,r.playerId), response;
  if(operation==='interact') {
   const event=engine.choose(catalog,r.body.npc_id,s);
   if(!event) response={...snapshot(s),dialogue:[],dialogue_id:''};
   else {
    const denied=engine.failure(event,s);
    let dialogueId='';
    if(!denied) {
     if(event.commit_on_start) await effects(c,r.playerId,event);
     else {
      dialogueId=randomUUID();
      await c.query('DELETE FROM office_dialogues WHERE player_id=$1',[r.playerId]);
      await c.query('INSERT INTO office_dialogues(id,player_id,event_id,version) VALUES($1,$2,$3,$4)',[dialogueId,r.playerId,event.id,version]);
     }
    }
    response={...snapshot(await state(c,r.playerId)),dialogue:denied || event.dialogue,dialogue_id:dialogueId};
   }
  } else {
   const row=(await c.query('SELECT * FROM office_dialogues WHERE id=$1 AND player_id=$2 FOR UPDATE',[r.body.dialogue_id,r.playerId])).rows[0];
   if(!row || row.version!==version) {const e=new Error('dialogue_expired');e.statusCode=409;throw e;}
   let event=catalog.events.find(e=>e.id===row.event_id);
   const recovery=s.events.includes(event.id) && event.effects.some(x=>x.type==='achievement' && !s.achievements.includes(x.id));
   if(recovery)event={...event,available_if:{},requirements:[],effects:event.effects.filter(x=>x.type==='achievement' && !s.achievements.includes(x.id))};
   if(!row.completed && (event.repeatable || !s.events.includes(event.id) || recovery)) {
    if(!engine.matches(event.available_if,s) || engine.failure(event,s)) {const e=new Error('conditions_changed');e.statusCode=409;throw e;}
    await effects(c,r.playerId,event);
   }
   await c.query('UPDATE office_dialogues SET completed=true WHERE id=$1',[row.id]);
   response=snapshot(await state(c,r.playerId));
  }
  await c.query('INSERT INTO office_requests VALUES($1,$2,$3,$4)',[r.playerId,r.body.request_id,payload,response]);
  return response;
 },false));
};
