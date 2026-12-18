const {test}=require('node:test');
const assert=require('node:assert/strict');
const {calculate,VERSION}=require('../src/services/shift-points');
const engine=require('../src/services/shop-engine');
const state=(gross=0,extra={})=>({...engine.start(.8,0),gross,...extra});
test('alpha_points_v2 exact base, independent bonuses, debt, rating and legacy compatibility',()=>{
 for(const [gross,points] of [[0,'0'],[9,'0'],[10,'1'],[19,'1'],[20,'2']])assert.equal(calculate(state(gross)).points,points);
 assert.equal(calculate(state(100,{fines:600})).points,'0');
 assert.equal(calculate(state(2000,{sales:1,checked_minor_refusals:1})).points,'230');
 assert.equal(calculate(state(0,{checked_minor_refusals:1})).points,'5');
 assert.equal(calculate(state(2000,{sales:1,fines:1})).points,'199');
 assert.equal(calculate(state(2000,{sales:1,illegal_sales:1})).points,'200');
 for(const rate of [.1,.8,1])assert.equal(calculate(state(2000,{sales:1,rate})).points,'225');
 assert.equal(calculate(state('90071992547409930')).points,'9007199254740993');
 const old=state(366,{rate:.803,initial_rate:.8});delete old.points_rules_version;
 assert.equal(calculate(old).points,'6');
 assert.throws(()=>calculate(state(90071992547409930)),/unsafe_economic_integer/);
 assert.throws(()=>calculate(state(0,{points_rules_version:'invalid'})),/unknown_points_rules_version/);
});
test('server counts only an inspected minor refusal once per visit; illegal sale tracked even without fine',()=>{
 function visit(age,inspected) {
  const s=state();s.phase='counter';s.current={id:1,birth_year:2026-age,birth_month:1,birth_day:1,inspected,deadline:500};return s;
 }
 for(const [age,inspected,want] of [[17,true,1],[18,true,0],[17,false,0]]) {
  const s=visit(age,inspected);engine.act(s,'refuse',[],0);
  assert.equal(s.checked_minor_refusals,want);
  assert.throws(()=>engine.act(s,'refuse',[],0),/invalid_action/);
  assert.equal(s.checked_minor_refusals,want);
 }
 const lost=visit(17,true);lost.current.deadline=0;engine.advance(lost,0);assert.equal(lost.checked_minor_refusals,0);
 let noFine;
 for(let i=0;i<100;i++){const s=visit(17,true);engine.act(s,'sell',[],0);assert.equal(s.illegal_sales,1);if(s.fines===0){noFine=s;break;}}
 assert(noFine,'Exercise a real illegal sale where random fine did not occur');
 assert.equal(calculate(noFine).points_breakdown.clean,'0');
 // Actual birthday at the simulation date, not just a nominal birth year.
 const birthday=visit(18,true);birthday.current.birth_month=10;birthday.current.birth_day=29;
 engine.act(birthday,'refuse',[],0);assert.equal(birthday.checked_minor_refusals,1);
 assert.equal(engine.start(.8,0).points_rules_version,VERSION);
});
