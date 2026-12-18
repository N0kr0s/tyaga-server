const {parseContext,assertCurrent,ownActive}=require('../services/game-launch');
const pool=require('../db');
const {isDeepStrictEqual}=require('node:util');
const {applyOperation,fail}=require('../services/economy');
const {checkAndGrantAchievements}=require('../services/achievements');
module.exports=async function(f) {
 const auth={preHandler:[f.authenticate,parseContext]};
 async function snapshot(id,c=pool) {
  const profile=(await c.query('SELECT nickname,avatar_url,selected_skin_id,selection_version FROM player_profiles WHERE player_id=$1',[id])).rows[0]||{selection_version:'0',selected_skin_id:null};
  if(profile.avatar_url) {
   try {const url=new URL(profile.avatar_url);if(url.protocol==='https:' && url.hostname==='t.me')profile.avatar_url=(process.env.PUBLIC_AVATAR_BASE_URL||'https://auth.tyaga-game.ru/avatar').replace(/\/$/,'')+url.pathname+url.search;}catch{}
  }
  const skins=(await c.query(`SELECT s.*,CASE WHEN s.is_free THEN 0 ELSE s.bonus_points END AS purchase_bonus,
   (ps.player_id IS NOT NULL OR (s.is_free AND NOT s.requires_identity AND NOT s.requires_achievement AND NOT s.is_secret)) AS owned
   FROM skins s LEFT JOIN player_skins ps ON ps.skin_id=s.id AND ps.player_id=$1
   WHERE s.is_active AND (NOT s.is_secret OR ps.player_id IS NOT NULL) ORDER BY s.id`,[id])).rows;
  const selected_skin=skins.find(s=>s.owned && String(s.id)===String(profile.selected_skin_id))||skins.find(s=>s.owned && s.name==='Yanibox')||null;
  return {...profile,selected_skin,skins};
 }
 f.get('/me/profile',auth,r=>snapshot(r.playerId));
 f.post('/me/profile/nickname',{...auth,schema:{body:{type:'object',additionalProperties:false,required:['nickname'],properties:{nickname:{type:'string',minLength:1,maxLength:32}}}}},async(r,reply)=>{
  const nickname=r.body.nickname.trim().normalize('NFC');
  if(!nickname || /[\p{Cc}\p{Cf}<>]/u.test(nickname))return reply.code(400).send({error:'invalid_nickname'});
  await pool.query('INSERT INTO player_profiles(player_id,nickname) VALUES($1,$2) ON CONFLICT(player_id) DO UPDATE SET nickname=excluded.nickname',[r.playerId,nickname]);
  return {nickname};
 });
 const identifier={anyOf:[{type:'string',pattern:'^[0-9]+$'},{type:'integer',minimum:0,maximum:Number.MAX_SAFE_INTEGER}]};
 for(const operation of ['purchase','select']) {
  const version=operation==='purchase'?'offer_version':'selection_version';
  f.post('/me/profile/skins/'+operation,{...auth,schema:{body:{type:'object',additionalProperties:false,required:['request_id','skin_id',version],properties:{request_id:{type:'string',format:'uuid'},skin_id:identifier,[version]:identifier}}}},async r=>{
   const c=await pool.connect();
   try {
    await c.query('BEGIN');
    await c.query('SELECT id FROM players WHERE id=$1 FOR UPDATE',[r.playerId]);
    const old=(await c.query('SELECT payload,response FROM profile_requests WHERE player_id=$1 AND operation=$2 AND request_id=$3',[r.playerId,operation,r.body.request_id])).rows[0];
    if(old) {
     if(!isDeepStrictEqual(old.payload,r.body))fail('request_conflict');
     await c.query('COMMIT');return old.response;
    }
    await assertCurrent(c,r);
    if(await ownActive(c,r))fail('finish_shift_first');
    await c.query('INSERT INTO shop_progress(player_id) VALUES($1) ON CONFLICT DO NOTHING',[r.playerId]);
    await c.query('INSERT INTO player_profiles(player_id) VALUES($1) ON CONFLICT DO NOTHING',[r.playerId]);
    const skin=(await c.query('SELECT * FROM skins WHERE id=$1 AND is_active FOR UPDATE',[r.body.skin_id])).rows[0];
    if(!skin)fail('skin_not_found');
    const owned=(await c.query('SELECT 1 FROM player_skins WHERE player_id=$1 AND skin_id=$2',[r.playerId,skin.id])).rowCount>0;
    if(operation==='purchase') {
     if(String(skin.offer_version)!==String(r.body.offer_version))fail('offer_changed');
     if(!owned) {
      if(skin.requires_identity||skin.is_secret)fail('skin_requires_unlock');
      const missing=(await c.query('SELECT 1 FROM skin_requirements sr WHERE sr.skin_id=$1 AND NOT EXISTS(SELECT 1 FROM player_achievements pa WHERE pa.player_id=$2 AND pa.achievement_id=sr.achievement_id)',[skin.id,r.playerId])).rowCount;
      if(missing || (skin.requires_achievement && !(await c.query('SELECT 1 FROM skin_requirements WHERE skin_id=$1',[skin.id])).rowCount))fail('achievement_required');
      const added=await c.query("INSERT INTO player_skins(player_id,skin_id,source) VALUES($1,$2,'purchase') ON CONFLICT DO NOTHING RETURNING skin_id",[r.playerId,skin.id]);
      if(added.rowCount!==1)fail('ownership_conflict');
      await applyOperation(c,r.playerId,'skin',String(skin.id),skin.is_free?'0':(-BigInt(skin.price)).toString(),skin.is_free?'0':skin.bonus_points,'skin_purchase',true);
     }
    } else {
     if(!owned) {
      if(!skin.is_free||skin.requires_identity||skin.requires_achievement||skin.is_secret)fail('skin_not_owned');
      await c.query("INSERT INTO player_skins(player_id,skin_id,source) VALUES($1,$2,'starter') ON CONFLICT DO NOTHING",[r.playerId,skin.id]);
     }
     const changed=await c.query('UPDATE player_profiles SET selected_skin_id=$2,selection_version=selection_version+1 WHERE player_id=$1 AND selection_version=$3 RETURNING selection_version',[r.playerId,skin.id,r.body.selection_version]);
     if(changed.rowCount!==1)fail('selection_conflict');
    }
    await checkAndGrantAchievements(c,r.playerId);
    const response={operation,request_id:r.body.request_id,skin_id:skin.id,profile:await snapshot(r.playerId,c)};
    await c.query('INSERT INTO profile_requests VALUES($1,$2,$3,$4,$5)',[r.playerId,operation,r.body.request_id,r.body,response]);
    await c.query('COMMIT');return response;
   }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  });
 }
 for(const path of ['/me/profile/skin','/players/:playerId/skins/:skinId/purchase'])f.post(path,auth,async(r,reply)=>reply.code(410).send({error:'use_profile_purchase_and_select'}));
};
