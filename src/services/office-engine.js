function matches(condition, state) {
  return Object.entries(condition).every(([key,v]) => {
    if(key==='all') return v.every(c=>matches(c,state));
    if(key==='any') return v.some(c=>matches(c,state));
    if(key==='not') return !matches(v,state);
    const fields={money_gte:'money',shifts_gte:'completed_shifts',rate_gte:'shop_rate'};
    if(fields[key]) return Number(state[fields[key]])>=v;
    const lists={quest_accepted:'accepted',quest_completed:'completed',event_completed:'events',achievement:'achievements'};
    return lists[key] ? state[lists[key]].includes(v) : false;
  });
}
function choose(catalog,npc,state) {
  const ordered=catalog.events.filter(e=>e.npc_id===npc).sort((a,b)=>b.priority-a.priority || a.id.localeCompare(b.id));
  const normal=ordered.find(e=>(e.repeatable || !state.events.includes(e.id)) && matches(e.available_if,state));
  const recovery=ordered.find(e=>state.events.includes(e.id) && e.effects.some(x=>x.type==='achievement' && !state.achievements.includes(x.id)));
  return recovery ? {...recovery,recovery:true,marker:'!',commit_on_start:false,requirements:[],effects:recovery.effects.filter(x=>x.type==='achievement' && !state.achievements.includes(x.id))} : normal;
}
function failure(event,state) {
  const failed=event.requirements.find(r=>!matches(r.condition,state));
  return failed ? event.failure_replies[failed.reason] || event.failure_replies.default || [] : null;
}
module.exports={matches,choose,failure};
