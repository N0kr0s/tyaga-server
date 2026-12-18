const {applyOperation,fail}=require('./economy');
async function grantPoints(c,playerId,source,amount,type='other') {
 if(!Number.isSafeInteger(amount) || amount<=0)return;
 return applyOperation(c,playerId,'reward',source,0,amount,type);
}
async function completeQuest(c,playerId,code,moneyDelta=0) {
 const quest=(await c.query('SELECT * FROM quests WHERE code=$1 AND available FOR UPDATE',[code])).rows[0];
 if(!quest)fail('quest_unavailable');
 const inserted=await c.query('INSERT INTO player_quests(player_id,quest_code) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING quest_code',[playerId,code]);
 if(!inserted.rowCount)fail('quest_completed');
 await applyOperation(c,playerId,'quest',code,moneyDelta,quest.reward_points,'other',true);
 return true;
}
module.exports={grantPoints,completeQuest};
