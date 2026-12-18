const {randomUUID}=require('node:crypto');
function fail(code) {const e=new Error(code);e.statusCode=409;throw e;}
function integer(value) {
 if(typeof value==='number' && !Number.isSafeInteger(value))throw new Error('unsafe_economic_integer');
 return BigInt(value).toString();
}
// Caller owns a transaction and the player's row lock. All amounts stay exact in SQL.
async function applyOperation(c,playerId,type,basis,money=0,points=0,transactionType='other',purchase=false) {
 money=integer(money);points=integer(points);
 await c.query(`INSERT INTO economic_opening_balances(player_id,money,points)
 SELECT p.id,COALESCE(s.money,0),p.points FROM players p LEFT JOIN shop_progress s ON s.player_id=p.id
 WHERE p.id=$1 ON CONFLICT DO NOTHING`,[playerId]);
 const inserted=await c.query(`INSERT INTO economic_operations(operation_id,player_id,type,basis,money_delta,points_delta)
 VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(player_id,type,basis) DO NOTHING RETURNING *`,[randomUUID(),playerId,type,basis,money,points]);
 if(!inserted.rowCount) {
  const old=(await c.query('SELECT * FROM economic_operations WHERE player_id=$1 AND type=$2 AND basis=$3',[playerId,type,basis])).rows[0];
  if(old.money_delta!==money || old.points_delta!==points)fail('operation_conflict');
  return {operation:old,created:false};
 }
 const op=inserted.rows[0];
 if(money!=='0') {
  const updated=await c.query(`UPDATE shop_progress SET money=money+$2::bigint,money_earned=money_earned+GREATEST($2::bigint,0),revision=revision+1
   WHERE player_id=$1 AND ($3::boolean=false OR money>= -$2::bigint) RETURNING money`,[playerId,money,purchase && BigInt(money)<0n]);
  if(updated.rowCount!==1)fail('not_enough_money');
 }
 if(points!=='0') {
  await c.query('UPDATE players SET points=points+$2 WHERE id=$1',[playerId,points]);
  await c.query('INSERT INTO points_transactions(player_id,amount,type,operation_id) VALUES($1,$2,$3,$4)',[playerId,points,transactionType,op.operation_id]);
 }
 if(BigInt(points)>0n) {
  const events=await c.query('SELECT * FROM global_quests ORDER BY code FOR UPDATE');
  for(const event of events.rows) {
   const added=await c.query(`INSERT INTO global_contributions(event_code,source,player_id,amount,operation_id)
    SELECT code,$2,$3,$4,$5 FROM global_quests WHERE code=$1 AND starts_at<=clock_timestamp() AND ends_at>clock_timestamp()
    ON CONFLICT DO NOTHING RETURNING amount`,[event.code,op.operation_id,playerId,points,op.operation_id]);
   if(added.rowCount)await c.query('UPDATE global_quests SET progress=progress+$2 WHERE code=$1',[event.code,points]);
  }
 }
 return {operation:op,created:true};
}
module.exports={applyOperation,fail,integer};
