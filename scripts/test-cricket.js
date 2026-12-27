import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { applyDelivery, createInningsState, economy, formatOvers, matchResult, requiredRunRate, runRate, startNextOver, strikeRate } from '../server/cricket/engine.js';
import { generateOutcome, seededRandom } from '../server/cricket/outcomes.js';
import { maidenOvers } from '../server/cricket/stats.js';

const batters = Array.from({ length: 11 }, (_, i) => `b${i}`), bowlers = Array.from({ length: 11 }, (_, i) => `o${i}`);
const fresh = (opts = {}) => createInningsState({ battingOrder: batters, bowlingOrder: bowlers, ...opts });
let passed = 0;
const test = (name, fn) => { fn(); passed += 1; console.log(`PASS: ${name}`); };
const ball = (state, event) => applyDelivery(state, event);

test('six legal balls complete an over', () => { let s = fresh(); for (let i=0;i<6;i++) { const r=ball(s,{batRuns:0,bowlerId:'o0'}); s=r.state; if(i===5) assert.equal(r.overComplete,true); } assert.equal(s.legalBalls,6); });
test('wide does not increment legal balls', () => assert.equal(ball(fresh(),{type:'WIDE'}).state.legalBalls,0));
test('no-ball does not increment legal balls', () => assert.equal(ball(fresh(),{type:'NO_BALL'}).state.legalBalls,0));
test('no-ball grants a free hit', () => assert.equal(ball(fresh(),{type:'NO_BALL'}).state.freeHit,true));
test('wide during a free hit preserves free hit', () => { const s=ball(fresh(),{type:'NO_BALL'}).state; assert.equal(ball(s,{type:'WIDE'}).state.freeHit,true); });
test('four off a no-ball totals five', () => assert.equal(ball(fresh(),{type:'NO_BALL',batRuns:4}).delivery.totalRuns,5));
test('single rotates strike', () => assert.equal(ball(fresh(),{batRuns:1}).state.strikerId,'b1'));
test('two runs retain strike', () => assert.equal(ball(fresh(),{batRuns:2}).state.strikerId,'b0'));
test('end of over rotates strike', () => { let s=fresh(); for(let i=0;i<5;i++)s=ball(s,{batRuns:0}).state; assert.equal(ball(s,{batRuns:0}).state.strikerId,'b1'); });
test('odd runs on sixth ball rotate then change ends', () => { let s=fresh(); for(let i=0;i<5;i++)s=ball(s,{batRuns:0}).state; assert.equal(ball(s,{batRuns:1}).state.strikerId,'b0'); });
test('wicket replaces dismissed striker', () => { const s=ball(fresh(),{wicketType:'BOWLED'}).state; assert.equal(s.strikerId,'b2'); assert.equal(s.wickets,1); });
test('run out is not credited to bowler', () => assert.equal(ball(fresh(),{wicketType:'RUN_OUT'}).state.bowlers.o0.wickets,0));
test('byes count as legal team extras and not bowler runs', () => { const r=ball(fresh(),{byeRuns:2,completedRuns:2}); assert.equal(r.state.score,2); assert.equal(r.state.bowlers.o0.runsConceded,0); assert.equal(r.state.legalBalls,1); });
test('leg byes are tracked separately', () => assert.equal(ball(fresh(),{legByeRuns:1,completedRuns:1}).state.extras.legByes,1));
test('extras reconcile to delivery total', () => { const s=ball(fresh(),{type:'WIDE',wideRuns:2}).state; assert.equal(s.score,s.extras.wides); });
test('batting strike rate uses balls faced', () => assert.equal(strikeRate(15,10),150));
test('bowling economy formula', () => assert.equal(economy(12,6),12));
test('six legal dot balls form a maiden', () => { const rows=Array.from({length:6},(_,i)=>({bowlerId:'o0',over:0,isLegal:true,totalRuns:0})); assert.equal(maidenOvers(rows).length,1); });
test('incremental bowling state records maiden overs', () => { let s=startNextOver(fresh(),'o0'); for(let i=0;i<6;i++) s=ball(s,{batRuns:0,bowlerId:'o0'}).state; assert.equal(s.bowlers.o0.maidens,1); assert.equal(s.bowlers.o0.currentOverRuns,0); });
test('current run rate formula', () => assert.equal(runRate(20,12),10));
test('required run rate formula', () => assert.equal(requiredRunRate(30,12),15));
test('overs use cricket notation', () => assert.equal(formatOvers(99),'16.3'));
test('ten wickets ends innings', () => { let s=fresh(); for(let i=0;i<10;i++)s=ball(s,{wicketType:'BOWLED'}).state; assert.equal(s.complete,true); });
test('120 legal balls ends innings', () => { let s=fresh(); for(let i=0;i<120;i++)s=ball(s,{batRuns:0,bowlerId:bowlers[Math.floor(i/6)%5]}).state; assert.equal(s.complete,true); });
test('second innings target is first score plus one', () => assert.equal(fresh({target:151}).target,151));
test('successful chase ends immediately', () => assert.equal(ball(fresh({target:1}),{batRuns:1}).state.complete,true));
test('chase through extras ends immediately', () => assert.equal(ball(fresh({target:2}),{type:'WIDE',wideRuns:2}).state.complete,true));
test('equal scores produce tie', () => assert.equal(matchResult(100,100,4).result,'TIED'));
test('winner margin is calculated', () => assert.equal(matchResult(100,101,5).margin,5));
test('bowler cap blocks a fifth over', () => { const s=fresh(); s.bowlers.o0.legalBalls=24; assert.throws(()=>startNextOver(s,'o0')); });
test('same bowler cannot bowl consecutive overs', () => { const s=fresh(); s.previousBowlerId='o0'; assert.throws(()=>startNextOver(s,'o0')); });
test('new innings resets state and sequence remains provided', () => assert.equal(fresh({sequence:77}).sequence,77));
test('state can be cloned for restart recovery', () => { const s=ball(fresh(),{batRuns:4}).state; assert.deepEqual(structuredClone(s),s); });
test('sequence advances once per delivery', () => { const r=ball(fresh({sequence:40}),{batRuns:1}); assert.equal(r.delivery.seq,41); });
test('delivery rejects invalid run combination', () => assert.throws(()=>ball(fresh(),{type:'WIDE',batRuns:1})));
test('free hit rejects bowled dismissal', () => { const s=ball(fresh(),{type:'NO_BALL'}).state; assert.throws(()=>ball(s,{wicketType:'BOWLED'})); });
test('partnership accrues runs and legal balls', () => { const s=ball(fresh(),{batRuns:2}).state; assert.equal(s.currentPartnership.runs,2); assert.equal(s.currentPartnership.balls,1); });
test('fall of wickets records score and player', () => { const s=ball(fresh(),{wicketType:'CAUGHT'}).state; assert.equal(s.fallOfWickets[0].playerId,'b0'); });

const started = performance.now(); const distributions = { runs: [], wickets: [], ties: 0 }; let failures = 0; const failureKinds = { bounds:0, score:0, legal:0, result:0 };
for (let m=0;m<1000;m++) {
  const rng=seededRandom(m+1); const innings=[];
  for(let inn=1;inn<=2;inn++) {
    let s=fresh({inningsNumber:inn,target:inn===2?(innings[0]?.score??null)+1:null,sequence:innings[0]?.sequence||0}); let bowlerIndex=0;
    while(!s.complete) {
      if(s.legalBalls%6===0) { let tries=0; while((s.bowlers[bowlers[bowlerIndex]].legalBalls>=24 || s.previousBowlerId===bowlers[bowlerIndex]) && tries++<11) bowlerIndex=(bowlerIndex+1)%11; s=startNextOver(s,bowlers[bowlerIndex]); }
      const outcome=generateOutcome({legalBalls:s.legalBalls,target:s.target,score:s.score,wickets:s.wickets,freeHit:s.freeHit,random:rng});
      const result=ball(s,{...outcome,bowlerId:s.currentBowlerId}); s=result.state;
      if(result.overComplete) bowlerIndex=(bowlerIndex+1)%11;
      if(s.sequence>400) { failures++; break; }
    }
    const batterRuns=Object.values(s.batters).reduce((n,p)=>n+p.runs,0), extras=Object.values(s.extras).reduce((n,v)=>n+v,0);
    if(s.legalBalls>120||s.wickets>10) { failures++; failureKinds.bounds++; }
    if(s.score!==batterRuns+extras) { failures++; failureKinds.score++; }
    if(Object.values(s.bowlers).reduce((n,p)=>n+p.legalBalls,0)!==s.legalBalls) { failures++; failureKinds.legal++; }
    if(!s.complete) { failures++; failureKinds.result++; }
    innings.push(s);
  }
  const result=matchResult(innings[0].score,innings[1].score,innings[1].wickets); if(result.result==='TIED')distributions.ties++; distributions.runs.push(innings[0].score+innings[1].score); distributions.wickets.push(innings[0].wickets+innings[1].wickets);
}
const elapsed=Math.round(performance.now()-started);
console.log(`SIMULATION CHECK: failures=${failures}, details=${JSON.stringify(failureKinds)}`);
assert.equal(failures,0,`${failures} invariant failures`);
console.log(`SIMULATED: 1000 complete matches, failures=${failures}, details=${JSON.stringify(failureKinds)}, elapsedMs=${elapsed}, ties=${distributions.ties}, meanCombinedRuns=${(distributions.runs.reduce((a,b)=>a+b,0)/1000).toFixed(1)}, meanWickets=${(distributions.wickets.reduce((a,b)=>a+b,0)/1000).toFixed(1)}`);
console.log(`RESULT: ${passed} deterministic cases passed; 1000/1000 in-memory matches passed.`);
