const {createHash}=require('node:crypto');
const {fail}=require('./economy');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function parseContext(r) {
 const device=r.headers['x-tyaga-device'],launch=r.headers['x-tyaga-launch'];
 if(typeof device!=='string'||! /^[0-9a-f]{64}$/i.test(device)||typeof launch!=='string'||!UUID.test(launch))fail('game_launch_required');
 r.gameContext={deviceHash:createHash('sha256').update(device).digest('hex'),launchId:launch.toLowerCase()};
}
async function assertCurrent(c,r) {
 const ctx=r.gameContext;
 const row=(await c.query('SELECT launch_id FROM game_devices WHERE player_id=$1 AND device_hash=$2',[r.playerId,ctx.deviceHash])).rows[0];
 if(!row||row.launch_id!==ctx.launchId)fail('game_launch_expired');
}
function assertDevice(row,r) {
 if(row.owner_device_hash!==r.gameContext.deviceHash)fail('shift_device_mismatch');
}
async function assertShiftCurrent(c,row,r) {
 assertDevice(row,r);await assertCurrent(c,r);
 if(row.owner_launch_id!==r.gameContext.launchId)fail('shift_launch_expired');
}
async function ownActive(c,r) {
 return (await c.query("SELECT id FROM shop_shifts WHERE player_id=$1 AND status='active' AND owner_device_hash=$2 AND owner_launch_id=$3",[r.playerId,r.gameContext.deviceHash,r.gameContext.launchId])).rowCount>0;
}
module.exports={parseContext,assertCurrent,assertDevice,assertShiftCurrent,ownActive};
