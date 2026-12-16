function validate(catalog) {
 const ids=new Set(), errors=[];
 const check=(c,label)=>{
  if(!c || Array.isArray(c) || typeof c!=='object') {errors.push(label+': condition must be an object');return;}
  for(const [key,v] of Object.entries(c)) {
   if(['all','any'].includes(key)) {if(!Array.isArray(v))errors.push(label+': '+key+' must be array');else v.forEach(x=>check(x,label));}
   else if(key==='not')check(v,label);
   else if(['money_gte','shifts_gte','rate_gte'].includes(key)) {if(!Number.isFinite(v))errors.push(label+': invalid '+key);}
   else if(['quest_accepted','quest_completed','event_completed','achievement'].includes(key)) {if(typeof v!=='string' || !v)errors.push(label+': invalid ID');else if(key==='event_completed' && !catalog.events.some(e=>e.id===v))errors.push(label+': unknown event '+v);}
   else errors.push(label+': unknown condition '+key);
  }
 };
 const lines=(value,label)=>{if(!Array.isArray(value) || value.some(l=>!catalog.characters[l.speaker] || typeof l.text!=='string'))errors.push(label+': invalid dialogue');};
 for(const e of catalog.events) {
  if(ids.has(e.id))errors.push('duplicate event '+e.id);ids.add(e.id);
  if(!catalog.characters[e.npc_id])errors.push(e.id+': unknown npc');
  if(!Number.isFinite(e.priority) || typeof e.repeatable!=='boolean' || typeof e.marker!=='string')errors.push(e.id+': invalid event fields');
  check(e.available_if,e.id);lines(e.dialogue,e.id);
  if(!Array.isArray(e.requirements) || !Array.isArray(e.effects)) {errors.push(e.id+': missing arrays');continue;}
  for(const r of e.requirements)check(r.condition,e.id);
  for(const line of Object.values(e.failure_replies||{}))lines(line,e.id);
  if(e.repeatable && e.effects.length)errors.push(e.id+': repeatable rewards forbidden');
  for(const effect of e.effects) {
   if(['money','points','reputation'].includes(effect.type)) {
    if(!Number.isFinite(effect.amount) || (effect.type!=='reputation' && !Number.isSafeInteger(effect.amount)) || (effect.type==='points' && effect.amount<=0))errors.push(e.id+': invalid amount');
   } else if(!['accept_quest','complete_quest','achievement'].includes(effect.type) || typeof effect.id!=='string')errors.push(e.id+': unknown effect');
  }
 }
 if(errors.length)throw new Error(errors.join('\n'));
}
module.exports=validate;
