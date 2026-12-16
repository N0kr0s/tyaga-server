const pool = require('../db');
const {grantPoints}=require('../services/shop-rewards');
const {checkAndGrantAchievements}=require('../services/achievements');
module.exports = async function(f) {
  const auth={preHandler:f.authenticate};
  async function snapshot(id) {
    const profile=(await pool.query('SELECT nickname,selected_skin_id FROM player_profiles WHERE player_id=$1',[id])).rows[0]||{};
    const skins=(await pool.query(`SELECT s.id,s.name,s.price,s.is_free,s.requires_identity,s.requires_achievement,
      (ps.player_id IS NOT NULL OR (s.is_free AND NOT s.requires_identity AND NOT s.requires_achievement)) AS owned FROM skins s
      LEFT JOIN player_skins ps ON ps.skin_id=s.id AND ps.player_id=$1
      WHERE s.is_active AND (NOT s.is_secret OR ps.player_id IS NOT NULL) ORDER BY s.id`,[id])).rows;
    const selected_skin=skins.find(s=>s.owned && String(s.id)===String(profile.selected_skin_id)) || skins.find(s=>s.owned && s.name==='Yanibox') || null;
    return {...profile,selected_skin_id:selected_skin?.id||null,selected_skin,skins};
  }
  f.get('/me/profile',auth,r=>snapshot(r.playerId));
  f.post('/me/profile/nickname',{...auth,schema:{body:{type:'object',additionalProperties:false,required:['nickname'],properties:{nickname:{type:'string',minLength:1,maxLength:32}}}}},async(r,reply)=>{
    const nickname=r.body.nickname.trim().normalize('NFC');
    if(!nickname || /[\p{Cc}\p{Cf}<>]/u.test(nickname))return reply.code(400).send({error:'invalid_nickname'});
    await pool.query('INSERT INTO player_profiles(player_id,nickname) VALUES($1,$2) ON CONFLICT(player_id) DO UPDATE SET nickname=excluded.nickname',[r.playerId,nickname]);
    return {nickname};
  });
  const purchase = async(r,reply)=>{
    const c=await pool.connect();
    try{
      await c.query('BEGIN');
      const player=(await c.query('SELECT points FROM players WHERE id=$1 FOR UPDATE',[r.playerId])).rows[0];
      await c.query('INSERT INTO shop_progress(player_id) VALUES($1) ON CONFLICT DO NOTHING',[r.playerId]);
      const balance=(await c.query('SELECT money FROM shop_progress WHERE player_id=$1 FOR UPDATE',[r.playerId])).rows[0];
      const active=(await c.query("SELECT 1 FROM shop_shifts WHERE player_id=$1 AND status='active'",[r.playerId])).rowCount;
      const skin=(await c.query('SELECT * FROM skins WHERE id=$1 AND is_active',[r.body.skin_id])).rows[0];
      let error='';
      if(!player||!skin)error='skin_not_found';
      else if(active)error='finish_shift_first';
      else {
        const owned=(await c.query('SELECT 1 FROM player_skins WHERE player_id=$1 AND skin_id=$2',[r.playerId,skin.id])).rowCount>0;
        if(!owned){
          if(skin.requires_identity||skin.is_secret)error='skin_requires_unlock';
          const missing=(await c.query('SELECT 1 FROM skin_requirements sr WHERE sr.skin_id=$1 AND NOT EXISTS(SELECT 1 FROM player_achievements pa WHERE pa.player_id=$2 AND pa.achievement_id=sr.achievement_id)',[skin.id,r.playerId])).rowCount;
          if(missing || (skin.requires_achievement && !(await c.query('SELECT 1 FROM skin_requirements WHERE skin_id=$1',[skin.id])).rowCount))error='achievement_required';
          const price=skin.is_free?0:Number(skin.price);
          if(!error && Number(balance.money)<price)error='not_enough_money';
          if(!error){
            if(price>0){
              await c.query('UPDATE shop_progress SET money=money-$2,revision=revision+1 WHERE player_id=$1',[r.playerId,price]);
              await grantPoints(c,r.playerId,'skin:'+skin.id+':'+r.playerId,500);
            }
            await c.query("INSERT INTO player_skins(player_id,skin_id,source) VALUES($1,$2,'purchase') ON CONFLICT DO NOTHING",[r.playerId,skin.id]);
          }
        }
        if(!error)await c.query('INSERT INTO player_profiles(player_id,selected_skin_id) VALUES($1,$2) ON CONFLICT(player_id) DO UPDATE SET selected_skin_id=excluded.selected_skin_id',[r.playerId,skin.id]);
      }
      if(error){await c.query('ROLLBACK');return reply.code(400).send({error});}
      await checkAndGrantAchievements(c,r.playerId);
      await c.query('COMMIT');return snapshot(r.playerId);
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  };
  f.post('/me/profile/skin',{...auth,schema:{body:{type:'object',additionalProperties:false,required:['skin_id'],properties:{skin_id:{type:'integer',minimum:1}}}}},purchase);
  f.post('/players/:playerId/skins/:skinId/purchase',auth,async(r,reply)=>{
    if(Number(r.params.playerId)!==Number(r.playerId))return reply.code(403).send({error:'forbidden'});
    const skin_id=Number(r.params.skinId);
    if(!Number.isSafeInteger(skin_id)||skin_id<=0)return reply.code(400).send({error:'invalid_skin_id'});
    r.body={skin_id};
    return purchase(r,reply);
  });
};
