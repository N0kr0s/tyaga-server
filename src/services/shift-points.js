const {integer}=require('./economy');
const VERSION='alpha_points_v2';
function calculate(s) {
 const net=BigInt(integer(s.gross))-BigInt(integer(s.fines));
 if(!s.points_rules_version) {
  const points=(net>0n?net:0n)/100n+BigInt(Math.floor(Math.max(Math.round((s.rate-s.initial_rate)*1e6),0)/1000));
  return {net:net.toString(),points:points.toString(),points_rules_version:'legacy_v1'};
 }
 if(s.points_rules_version!==VERSION)throw new Error('unknown_points_rules_version');
 const earning=(net>0n?net:0n)/10n;
 const passport=BigInt(integer(s.checked_minor_refusals||0))*5n;
 const clean=Number(s.sales)>0 && BigInt(integer(s.fines))===0n && s.illegal_sales===0 ? 25n:0n;
 return {net:net.toString(),points:(earning+passport+clean).toString(),points_rules_version:VERSION,
  points_breakdown:{earning:earning.toString(),passport:passport.toString(),clean:clean.toString()},
  gross:integer(s.gross),fines:integer(s.fines)};
}
module.exports={VERSION,calculate};
