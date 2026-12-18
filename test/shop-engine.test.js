const assert = require("node:assert/strict");
const e = require("../src/services/shop-engine");
const cat = require("../src/shop-customers.json");
let now = 0,
  s = e.start(0.8, now);
function action(a, dt = 0) {
  now += dt * 1000;
  e.act(s, a, cat, now);
}
action("heartbeat", 1.3);
action("next");
action("heartbeat", 1.3);
assert.equal(s.phase, "counter");
assert.equal(e.publicState(s).current.birth_year, undefined);
assert.throws(() => action("open"));
action("document");
action("heartbeat", 0.4);
action("open");
assert.equal(e.publicState(s).current.birth_year, s.current.birth_year);
assert.throws(() => action("return"));
action("heartbeat", 0.6);
action("return");
action("heartbeat", 0.4);
action("sell");
assert(s.last_outcome.amount >= 100 && s.last_outcome.amount <= 440);
assert.throws(() => action("sell"));
action("pause");
let elapsed = s.elapsed;
action("heartbeat", 5);
assert.equal(s.elapsed, elapsed);
action("resume");
// A randomly selected minor can produce the longer fine reaction.
// Keep heartbeats frequent enough to avoid a disconnect pause, and wait for departure.
for (let tick = 0; tick < 5 && s.phase !== "gap"; tick++) action("heartbeat", 2);
assert.equal(s.phase, "gap");
console.log("SHOP ENGINE PASS");

const lost=e.start(.8,0);e.advance(lost,10000);assert.equal(lost.elapsed,0);assert.equal(lost.paused,true);console.log("DISCONNECT CLOCK PASS");
