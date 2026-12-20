import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import * as rules from '../browser-extension/rules.js';
const source = (await fs.readFile(new URL('../browser-extension/background.js', import.meta.url),'utf8')).replace(/^import .*;\r?\n/gm, '') + '\nglobalThis.internals = {ready, nextBeijingRun, getRun: () => activeRun};';
const game = {title:'Test game',url:'https://store.epicgames.com/p/test-game',id:'test',namespace:'test',start:'2026-09-10T00:00:00Z',end:new Date(Date.now()+86400000).toISOString()};
const clone = value => structuredClone(value);
const tick = () => new Promise(resolve => setImmediate(resolve));
async function make({data={},session='browser-a',sessionData,toolbarState,engine=async()=>({status:'claimed'}),games=[game],fetcher,actionFailure,existingTabs=[]}={}) {
 const local=clone(data), tabs=new Map(), alarms=new Map(), removed=[], created=[], timers=new Map(); let nextTab=100,nextTimer=0;
 for(const tab of existingTabs)tabs.set(tab.id,clone(tab));
 const callbacks={};
 const toolbar={text:null,color:null,textColor:null,title:null,...toolbarState}, toolbarHistory=[];
 const localWrites=[], sessionStore=clone(sessionData ?? (session?{epicSessionId:session}:{}));
 const action=Object.fromEntries([
  ['setBadgeText','text','text'], ['setBadgeBackgroundColor','color','color'],
  ['setBadgeTextColor','textColor','color'], ['setTitle','title','title'],
 ].map(([method,key,field])=>[method,async details=>{
  assert.equal(details.tabId,undefined,'Toolbar indication must apply to every tab');
  if(actionFailure===method)throw Error('mock action API failure');
  toolbar[key]=details[field];toolbarHistory.push({...toolbar});
 }]));
 const evt=name=>({addListener(fn){callbacks[name]=fn;}});
 const storage=(data,writes=[])=>({async get(keys){return Object.fromEntries((typeof keys==='string'?[keys]:keys).filter(k=>k in data).map(k=>[k,clone(data[k])]));}, async set(changes){writes.push(clone(changes));Object.assign(data,clone(changes));}});
 const chrome={action,runtime:{id:'extension',onMessage:evt('message'),onStartup:evt('startup'),onInstalled:evt('install')},storage:{local:storage(local,localWrites),session:storage(sessionStore)},alarms:{async create(name,opts){alarms.set(name,{name,scheduledTime:opts.when});},async get(name){return alarms.get(name);},async clear(name){return alarms.delete(name);},onAlarm:evt('alarm')},tabs:{async create(opts){const tab={id:nextTab++,...opts};tabs.set(tab.id,tab);created.push(tab);return tab;},async get(id){if(!tabs.has(id))throw Error('missing tab');return tabs.get(id);},async remove(id){removed.push(id);tabs.delete(id);callbacks.removed?.(id);},onRemoved:evt('removed')}};
 const context={...rules,selectWeeklyPcGames:()=>clone(games),chrome,crypto:{randomUUID},Date,URL,AbortController,console,fetch:fetcher|| (async()=>({ok:true,json:async()=>({})})),claimGame:engine,setTimeout(fn,ms){const id=++nextTimer;timers.set(id,{fn,ms});return id;},clearTimeout(id){timers.delete(id);}};
 vm.runInNewContext(source,context); await context.internals.ready;
 async function message(type,extra={}){return new Promise(resolve=>{assert.equal(callbacks.message({type,...extra},{id:'extension'},resolve),true);});}
 async function settle(){for(let i=0;i<15;i++)await tick();}
 return {local,tabs,created,removed,alarms,timers,callbacks,message,settle,context,toolbar,toolbarHistory,localWrites,sessionData:sessionStore};
}
let count=0;
async function test(name,fn){await fn();console.log(`ok ${++count}: ${name}`);}
await test('fresh install keeps schedule off until explicitly enabled without requiring a successful claim',async()=>{const m=await make();assert.equal(m.local.settings.enabled,false);assert.equal(m.toolbar.text,'');assert.equal(m.alarms.size,0);assert.equal((await m.message('setEnabled',{enabled:true})).ok,true);assert.equal(m.created.length,0);});
await test('successful manual run opens and closes exactly its own one tab then enables Beijing schedule',async()=>{const m=await make();m.tabs.set(9,{id:9,url:'https://example.com'});await m.message('runNow');await m.settle();assert.equal(m.local.status.state,'claimed');assert.equal(m.toolbar.text,'✓');assert.equal(m.toolbar.color,'#15803d');assert.equal(m.created.length,1);assert.deepEqual(m.removed,[100]);assert.ok(m.tabs.has(9));assert.equal(m.local.job,null);assert.deepEqual(m.local.settings.scheduleTimes,['00:20','12:00','20:00']);assert.equal((await m.message('setEnabled',{enabled:true})).ok,true);const when=new Date(m.alarms.get('epic-daily').scheduledTime);const utcHM=`${String(when.getUTCHours()).padStart(2,'0')}:${String(when.getUTCMinutes()).padStart(2,'0')}`;assert.ok(['16:20','04:00','12:00'].includes(utcHM));});
await test('verification keeps one tracked tab and does not enable a disabled schedule',async()=>{const m=await make({engine:async()=>({status:'needs_attention',reason:'security_check'})});await m.message('runNow');await m.settle();assert.equal(m.local.job.phase,'manual');assert.equal(m.toolbar.text,'!');assert.equal(m.toolbar.color,'#dc2626');assert.equal(m.local.settings.enabled,false);assert.equal(m.created.length,1);assert.deepEqual(m.removed,[]);assert.equal((await m.message('runNow')).ok,false);await m.message('stop');assert.deepEqual(m.removed,[100]);assert.equal(m.local.job,null);});
await test('closing retained tab clears ownership and allows manual run',async()=>{const m=await make({engine:async()=>({status:'needs_login'})});await m.message('runNow');await m.settle();m.tabs.delete(100);m.callbacks.removed(100);await m.settle();assert.equal(m.local.job,null);assert.equal((await m.message('runNow')).ok,true);await m.settle();assert.equal(m.created.length,2);});
await test('concurrent requests open only one tab; stop cancels in-flight engine results',async()=>{let finish;const m=await make({engine:()=>new Promise(resolve=>{finish=resolve;})});const outcomes=await Promise.all([m.message('runNow'),m.message('runNow')]);await m.settle();assert.equal(outcomes.filter(x=>x.ok).length,1);assert.equal(m.created.length,1);await m.message('stop');finish({status:'claimed'});await m.settle();assert.equal(m.local.status.state,'stopped');assert.equal(m.local.job,null);assert.deepEqual(m.removed,[100]);});
for(const trigger of ['alarm','timer'])await test(`deadline ${trigger} preserves the checkout and ignores late completion`,async()=>{
 let finish;const m=await make({engine:()=>new Promise(resolve=>{finish=resolve;})});
 await m.message('runNow');await m.settle();
 const alarm=[...m.alarms.values()].find(x=>x.name.startsWith('epic-deadline-'));
 if(trigger==='alarm')m.callbacks.alarm(alarm);else [...m.timers.values()].find(x=>x.ms===300000).fn();
 await m.settle();
 assert.equal(m.local.status.state,'needs_attention');assert.equal(m.toolbar.text,'!');
 assert.equal(m.local.settings.enabled,false);assert.equal(m.local.job.phase,'manual');
 assert.equal(m.local.job.tabId,100);assert.deepEqual(m.removed,[]);
 assert.match(m.local.status.note,/5 分钟.*保留领取页/);
 finish({status:'claimed'});m.callbacks.alarm(alarm);await m.settle();
 assert.equal(m.local.status.state,'needs_attention');assert.deepEqual(m.removed,[]);
 await m.message('stop');assert.deepEqual(m.removed,[100]);assert.equal(m.local.job,null);
});
await test('empty or oversized discovery never reports success or opens a tab',async()=>{for(const games of [[],Array.from({length:11},(_,i)=>({...game,id:String(i)}))]){const m=await make({games});await m.message('runNow');await m.settle();assert.ok(['no_free_games','failed'].includes(m.local.status.state));assert.equal(m.created.length,0);assert.equal(m.local.settings.enabled,false);assert.equal((await m.message('setEnabled',{enabled:true})).ok,true);}});
await test('opt-out keeps the old interrupted-job cleanup behavior without resubmission',async()=>{const m=await make({data:{settings:{enabled:true,keepScheduleOnFailure:false},status:{state:'running',running:true,games:[{...game,status:'pending'}]},job:{runId:'old',sessionId:'browser-a',tabId:4,phase:'running'}}});assert.equal(m.local.status.state,'interrupted');assert.equal(m.toolbar.text,'!');assert.equal(m.local.settings.enabled,false);assert.equal(m.local.job,null);assert.deepEqual(m.removed,[4]);assert.equal(m.created.length,0);});
await test('cross-session IDs are never closed; detached job blocks until explicit stop',async()=>{const m=await make({session:'browser-b',data:{settings:{enabled:true},status:{state:'running',running:true,games:[]},job:{runId:'old',sessionId:'browser-a',tabId:4,phase:'running'}}});assert.deepEqual(m.removed,[]);assert.equal(m.local.job.phase,'detached');assert.equal((await m.message('runNow')).ok,false);await m.message('stop');assert.equal(m.local.job,null);assert.deepEqual(m.removed,[]);});
await test('scheduled run claims a new promotion and advances to the next Beijing slot without catch-up loops',async()=>{const newGame={...game,id:'new-game',url:'https://store.epicgames.com/p/new-game'};const m=await make({games:[newGame],data:{settings:{enabled:true,hour:23,minute:35},status:{state:'already_owned',games:[{...game,status:'already_owned'}]}}});assert.deepEqual(m.local.settings.scheduleTimes,['23:35']);m.callbacks.alarm({name:'epic-daily',scheduledTime:1});await m.settle();assert.equal(m.created.length,1);assert.equal(m.local.status.state,'claimed');assert.equal(m.alarms.get('epic-daily').scheduledTime> Date.now(),true);});
await test('content-script messages cannot start claims',async()=>{const m=await make();assert.equal(m.callbacks.message({type:'runNow'},{id:'extension',tab:{id:9}},()=>{}),false);assert.equal(m.created.length,0);});
await test('stop during a late promotions response preserves stopped state and opens no tab',async()=>{let reply;const m=await make({fetcher:()=>new Promise(resolve=>{reply=resolve;})});await m.message('runNow');await m.settle();await m.message('stop');reply({ok:true,json:async()=>({})});await m.settle();assert.equal(m.local.status.state,'stopped');assert.equal(m.local.job,null);assert.equal(m.created.length,0);});
await test('partial success followed by failure preserves results and permits schedule activation',async()=>{let calls=0;const m=await make({games:[game,{...game,title:'Second game',url:'https://store.epicgames.com/p/second-game'}],engine:async()=>({status:++calls===1?'claimed':'failed',reason:'test_failure'})});await m.message('runNow');await m.settle();assert.equal(m.local.status.state,'failed');assert.deepEqual(m.local.status.games.map(x=>x.status),['claimed','failed']);assert.equal(m.local.settings.enabled,false);assert.equal(m.created.length,1);assert.deepEqual(m.removed,[100]);assert.equal((await m.message('setEnabled',{enabled:true})).ok,true);});
await test('already-owned is persisted as skipped while the next game is checked in the same tab',async()=>{
 let finishSecond;const seen=[];
 const m=await make({games:[game,{...game,title:'Second game',url:'https://store.epicgames.com/p/second-game'}],engine:async(tabId,current)=>{
  seen.push({tabId,title:current.title});
  return seen.length===1?{status:'already_owned'}:new Promise(resolve=>{finishSecond=resolve;});
 }});
 await m.message('runNow');await m.settle();
 assert.equal(seen.length,2);assert.equal(m.created.length,1);
 assert.equal(seen[0].tabId,seen[1].tabId);
 assert.equal(m.local.status.games[0].status,'already_owned');
 assert.match(m.local.status.games[0].reason,/已跳过领取/);
 assert.equal(m.local.status.state,'running');
 assert.equal(m.toolbar.text,'…');assert.equal(m.toolbar.color,'#2563eb');
 finishSecond({status:'already_owned'});await m.settle();
 assert.equal(m.local.status.state,'already_owned');
 assert.equal(m.toolbar.text,'✓');assert.equal(m.toolbar.color,'#15803d');
 assert.deepEqual(m.local.status.games.map(item=>item.status),['already_owned','already_owned']);
 assert.equal(m.local.job,null);assert.equal(m.local.settings.enabled,false);
});
await test('a partial failure stays red across popup reads, Stop and worker restart',async()=>{
 let calls=0;
 const m=await make({games:[game,{...game,title:'Second game'}],engine:async()=>({status:++calls===1?'claimed':'needs_attention',reason:'请完成验证码'})});
 await m.message('runNow');await m.settle();
 assert.equal(m.toolbar.text,'!');assert.equal(m.toolbar.color,'#dc2626');
 assert.match(m.toolbar.title,/Second game：请完成验证码/);
 await m.message('getStatus');assert.equal(m.toolbar.text,'!');
 await m.message('stop');assert.equal(m.toolbar.text,'!');
 const restarted=await make({data:m.local});
 assert.equal(restarted.toolbar.text,'!');assert.equal(restarted.created.length,0);
});
await test('persisted login, timeout and interrupted states restore red without starting a claim',async()=>{
 for(const state of ['needs_login','failed','interrupted','needs_attention']){
  const m=await make({data:{status:{state,games:[],running:false}}});
  assert.equal(m.toolbar.text,'!');assert.equal(m.toolbar.color,'#dc2626');assert.equal(m.created.length,0);
 }
});
await test('persisted complete ownership restores green but inconsistent success never does',async()=>{
 for(const state of ['claimed','already_owned']){
  for(const statuses of [['claimed','already_owned'],['claimed','pending'],[]]){
   const m=await make({data:{status:{state,games:statuses.map(status=>({...game,status}))}}});
   assert.equal(m.toolbar.text,statuses.length===2&&statuses[1]==='already_owned'?'✓':'!');
   assert.equal(m.created.length,0);
  }
 }
});
await test('schedule changes update the tooltip without clearing the last result',async()=>{
 const m=await make({data:{status:{state:'claimed',games:[{...game,status:'claimed'}],updatedAt:'2026-09-17T15:57:58Z'}}});
 assert.match(m.toolbar.title,/每日定时已关闭/);assert.match(m.toolbar.title,/09.17.*23:57/);
 await m.message('setEnabled',{enabled:true});
 assert.equal(m.toolbar.text,'✓');assert.match(m.toolbar.title,/每日定时已开启/);
 await m.message('setEnabled',{enabled:false});
 assert.equal(m.toolbar.text,'✓');assert.match(m.toolbar.title,/每日定时已关闭/);
});
await test('retry transitions red to blue and only turns green when the whole run succeeds',async()=>{
 let finish;
 const m=await make({data:{status:{state:'failed',games:[]}},engine:()=>new Promise(resolve=>{finish=resolve;})});
 assert.equal(m.toolbar.text,'!');
 await m.message('runNow');await m.settle();assert.equal(m.toolbar.text,'…');
 finish({status:'claimed'});await m.settle();assert.equal(m.toolbar.text,'✓');
 assert.ok(m.toolbarHistory.some(item=>item.text==='…'&&item.color==='#2563eb'));
});
await test('stopping an active run shows amber even if a late engine result reports success',async()=>{
 let finish;const m=await make({engine:()=>new Promise(resolve=>{finish=resolve;})});
 await m.message('runNow');await m.settle();await m.message('stop');
 finish({status:'claimed'});await m.settle();
 assert.equal(m.toolbar.text,'–');assert.equal(m.toolbar.color,'#a16207');
});
await test('an empty weekly list is amber and does not claim success',async()=>{
 const m=await make({games:[]});await m.message('runNow');await m.settle();
 assert.equal(m.toolbar.text,'–');assert.equal(m.toolbar.color,'#a16207');
});
await test('toolbar API rejection cannot turn a completed claim into a failure',async()=>{
 for(const actionFailure of ['setBadgeText','setBadgeBackgroundColor','setBadgeTextColor','setTitle']){
  const m=await make({actionFailure});await m.message('runNow');await m.settle();
  assert.equal(m.local.status.state,'claimed');assert.equal(m.local.job,null);
  assert.deepEqual(m.removed,[100]);
 }
});
await test('engine progress is persisted for the popup and toolbar before a manual pause',async()=>{
 let finish;const m=await make({engine:async(tab,current,cancelled,progress)=>{
  await progress('已点击获取，尚未提交订单');
  return new Promise(resolve=>{finish=resolve;});
 }});
 await m.message('runNow');await m.settle();
 assert.match(m.local.status.note,/Test game：已点击获取/);
 assert.match(m.toolbar.title,/尚未提交订单/);
 finish({status:'needs_attention',reason:'checkout not ready'});await m.settle();
 assert.equal(m.local.status.state,'needs_attention');assert.equal(m.toolbar.text,'!');
});
await test('Continue reuses the retained tab, skips completed games and resumes exactly one saved stage',async()=>{
 const games=[game,{...game,title:'Second',url:'https://store.epicgames.com/p/second'},
  {...game,title:'Third',url:'https://store.epicgames.com/p/third'}];
 const calls=[];let fetches=0;
 const m=await make({games,fetcher:async()=>{fetches++;return {ok:true,json:async()=>({})};},
  engine:async(tab,current,cancelled,progress,stage)=>{
   calls.push({tab,title:current.title,stage});
   if(current.title===game.title)return {status:'already_owned'};
   if(current.title==='Second'&&stage===null){
    await progress('Submitting','submitted');return {status:'needs_attention',reason:'verification'};
   }
   return {status:'claimed'};
  }});
 await m.message('runNow');await m.settle();
 assert.equal(m.local.job.games[1].resumeStage,'submitted');
 assert.equal(m.local.job.games[0].resumeStage,undefined);
 const oldAlarm=`epic-deadline-${m.local.job.runId}`;
 assert.equal((await m.message('resume')).ok,true);await m.settle();
 assert.deepEqual(calls.map(call=>[call.title,call.stage]),[[game.title,null],['Second',null],['Second','submitted'],['Third',null]]);
 assert.ok(calls.every(call=>call.tab===100));assert.equal(fetches,1);
 assert.equal(m.created.length,1);assert.deepEqual(m.removed,[100]);
 assert.equal(m.local.status.state,'claimed');assert.equal(m.toolbar.text,'✓');assert.equal(m.local.job,null);
 m.callbacks.alarm({name:oldAlarm});await m.settle();assert.equal(m.local.status.state,'claimed');
});

await test('duplicate Continue requests start only one engine and Stop cancels a late resumed result',async()=>{
 let finish;let calls=0;
 const m=await make({engine:async(tab,current,cancelled,progress,stage)=>{
  calls++;if(stage===null){await progress('Submitted','submitted');return {status:'needs_attention'};}
  return new Promise(resolve=>{finish=resolve;});
 }});
 await m.message('runNow');await m.settle();
 const answers=await Promise.all([m.message('resume'),m.message('resume')]);await m.settle();
 assert.equal(answers.filter(answer=>answer.ok).length,1);assert.equal(calls,2);
 assert.equal(m.created.length,1);assert.equal(m.toolbar.text,'…');
 await m.message('stop');finish({status:'claimed'});await m.settle();
 assert.equal(m.local.status.state,'stopped');assert.equal(m.local.job,null);assert.deepEqual(m.removed,[100]);
});

await test('Continue rejects closed, detached and legacy task records without opening another tab',async()=>{
 for(const change of ['closed','detached','legacy','invalid_url']){
  const m=await make({engine:async(tab,current,cancelled,progress)=>{await progress('Submitted','submitted');return {status:'needs_attention'};}});
  await m.message('runNow');await m.settle();
  if(change==='closed')m.tabs.delete(100);
  if(change==='detached'){m.local.job.phase='detached';m.local.job.sessionId='other-session';}
  if(change==='legacy')delete m.local.job.games[0].resumeStage;
  if(change==='invalid_url')m.local.job.games[0].url=null;
  assert.equal((await m.message('resume')).ok,false);assert.equal(m.created.length,1);assert.deepEqual(m.removed,[]);
 }
});

await test('a paused job survives same-session worker sleep and continues only on an explicit request',async()=>{
 const first=await make({engine:async(tab,current,cancelled,progress)=>{await progress('Submitted','submitted');return {status:'needs_attention'};}});
 await first.message('runNow');await first.settle();let calls=0;
 const restarted=await make({data:first.local,existingTabs:[{id:100,url:game.url}],engine:async(tab,current,cancelled,progress,stage)=>{
  calls++;assert.equal(tab,100);assert.equal(stage,'submitted');return {status:'claimed'};
 }});
 assert.equal(calls,0);assert.equal(restarted.local.job.phase,'manual');assert.equal(restarted.toolbar.text,'!');
 assert.equal((await restarted.message('resume')).ok,true);await restarted.settle();
 assert.equal(calls,1);assert.equal(restarted.created.length,0);assert.equal(restarted.local.status.state,'claimed');
});

await test('a deadline pause retains the submitted checkpoint for Continue',async()=>{
 let finish;
 const m=await make({engine:async(tab,current,cancelled,progress,stage)=>{
  if(stage==='submitted')return {status:'claimed'};
  await progress('Submitted','submitted');return new Promise(resolve=>{finish=resolve;});
 }});
 await m.message('runNow');await m.settle();
 m.callbacks.alarm([...m.alarms.values()].find(alarm=>alarm.name.startsWith('epic-deadline-')));await m.settle();
 assert.equal(m.local.job.games[0].resumeStage,'submitted');
 await m.message('resume');await m.settle();
 finish({status:'failed'});await m.settle();
 assert.equal(m.local.status.state,'claimed');assert.equal(m.local.job,null);assert.equal(m.created.length,1);
});

await test('ordinary worker wake and unrelated tab closure do not rewrite saved results or redraw the toolbar',async()=>{
 const first=await make({data:{status:{state:'already_owned',games:[{...game,status:'already_owned'}]}}});
 const restarted=await make({data:first.local,sessionData:first.sessionData,toolbarState:first.toolbar});
 await restarted.message('getStatus');
 restarted.callbacks.removed(999);await restarted.settle();
 assert.equal(restarted.localWrites.length,0);assert.equal(restarted.toolbarHistory.length,0);
 assert.equal(restarted.toolbar.text,'✓');assert.deepEqual(restarted.local,first.local);
 assert.equal(restarted.created.length,0);
});

await test('a new browser session restores the badge even when no local data needs rewriting',async()=>{
 const first=await make({data:{status:{state:'already_owned',games:[{...game,status:'already_owned'}]}}});
 const restarted=await make({data:first.local,session:null});
 assert.equal(restarted.localWrites.length,0);assert.equal(restarted.toolbarHistory.length,4);
 assert.equal(restarted.toolbar.text,'✓');assert.ok(restarted.sessionData.epicToolbarKey);
});

await test('a cached green badge never suppresses a new failure indication',async()=>{
 const first=await make({data:{status:{state:'already_owned',games:[{...game,status:'already_owned'}]}}});
 const data=clone(first.local);data.status.state='failed';data.status.note='New failure';
 const restarted=await make({data,sessionData:first.sessionData,toolbarState:first.toolbar});
 assert.equal(restarted.toolbar.text,'!');assert.equal(restarted.toolbar.color,'#dc2626');
 assert.equal(restarted.toolbarHistory.length,4);
});

await test('failed toolbar updates are not cached as successful across worker sleep',async()=>{
 const first=await make({actionFailure:'setTitle'});
 assert.equal(first.sessionData.epicToolbarKey,undefined);
 const restarted=await make({data:first.local,sessionData:first.sessionData});
 assert.equal(restarted.toolbarHistory.length,4);assert.ok(restarted.sessionData.epicToolbarKey);
});

await test('manual pause shows its actual cause instead of implying a security challenge',async()=>{
 const reason='未识别商品按钮，页面结构可能已变化';
 const m=await make({engine:async()=>({status:'needs_attention',reason})});
 await m.message('runNow');await m.settle();
 assert.ok(m.local.status.note.includes(reason));assert.doesNotMatch(m.local.status.note,/验证码|安全验证/);
 assert.equal(m.local.job.phase,'manual');assert.equal(m.toolbar.text,'!');
});

for (const keep of [true, false]) {
 for (const outcome of ['needs_attention', 'needs_login', 'failed']) {
  await test(`failure policy keep=${keep} handles ${outcome} without losing the red result`,async()=>{
   const m=await make({data:{settings:{enabled:true,keepScheduleOnFailure:keep}},
    engine:async()=>({status:outcome,reason:'Needs checking'})});
   await m.message('runNow');await m.settle();
   assert.equal(m.local.settings.enabled,keep);assert.equal(m.alarms.has('epic-daily'),keep);
   assert.equal(m.local.status.nextRunAt!==null,keep);assert.equal(m.toolbar.text,'!');
   assert.match(m.local.status.note,keep?/定时仍开启/:/定时已关闭/);
   assert.equal(m.created.length,1);
  });
 }
}
await test('failure policy is migrated on, can be changed independently, and never silently enables daily checks',async()=>{
 const m=await make({data:{settings:{enabled:false}}});
 assert.equal(m.local.settings.keepScheduleOnFailure,true);
 assert.equal((await m.message('setKeepScheduleOnFailure',{enabled:false})).ok,true);
 assert.equal(m.local.settings.keepScheduleOnFailure,false);assert.equal(m.local.settings.enabled,false);
 assert.equal((await m.message('setKeepScheduleOnFailure',{enabled:'true'})).ok,false);
 await m.message('setKeepScheduleOnFailure',{enabled:true});
 assert.equal(m.alarms.has('epic-daily'),false);assert.equal(m.created.length,0);
});
await test('network discovery failure keeps the next daily alarm, and an empty week does too',async()=>{
 for(const keep of [true,false]){
  const failed=await make({data:{settings:{enabled:true,keepScheduleOnFailure:keep}},fetcher:async()=>{throw Error('offline');}});
  await failed.message('runNow');await failed.settle();
  assert.equal(failed.local.settings.enabled,keep);assert.equal(failed.created.length,0);
  const empty=await make({data:{settings:{enabled:true,keepScheduleOnFailure:keep}},games:[]});
  await empty.message('runNow');await empty.settle();
  assert.equal(empty.local.settings.enabled,true);assert.ok(empty.alarms.has('epic-daily'));
 }
});
await test('daily alarm resumes the same submitted checkpoint and skips completed games',async()=>{
 const current={...game,end:new Date(Date.now()+86400000).toISOString()};
 const calls=[];
 const m=await make({games:[current],data:{settings:{enabled:true}},engine:async(tab,g,cancel,progress,stage)=>{
  calls.push({tab,stage});
  if(stage===null){await progress('Submitted','submitted');return {status:'needs_attention'};}
  return {status:'claimed'};
 }});
 await m.message('runNow');await m.settle();
 assert.equal(m.local.settings.enabled,true);assert.equal(m.toolbar.text,'!');
 m.callbacks.alarm({name:'epic-daily'});await m.settle();
 assert.deepEqual(calls,[{tab:100,stage:null},{tab:100,stage:'submitted'}]);
 assert.equal(m.created.length,1);assert.equal(m.local.status.state,'claimed');
 assert.equal(m.local.settings.enabled,true);assert.ok(m.alarms.has('epic-daily'));
});
await test('worker wake preserves a paused or interrupted checkpoint and enabled schedule without launching a claim',async()=>{
 for(const phase of ['manual','running']){
  let calls=0;
  const g={...game,status:'needs_attention',resumeStage:'submitted',end:new Date(Date.now()+86400000).toISOString()};
  const m=await make({existingTabs:[{id:44,url:game.url}],data:{settings:{enabled:true},
   status:{state:'needs_attention',running:phase==='running',games:[g]},
   job:{runId:'paused',sessionId:'browser-a',phase,tabId:44,games:[g]}},engine:async()=>{calls++;return {status:'claimed'};}});
  assert.equal(m.local.settings.enabled,true);assert.equal(m.local.job.phase,'manual');
  assert.equal(m.local.job.games[0].resumeStage,'submitted');assert.equal(calls,0);
  assert.deepEqual(m.removed,[]);assert.equal(m.toolbar.text,'!');
 }
});
await test('expired old-session tasks do not block the next week or close any old tab IDs',async()=>{
 const m=await make({session:'browser-b',data:{settings:{enabled:true},
  status:{state:'needs_attention',games:[{...game,status:'needs_attention'}]},
  job:{phase:'manual',sessionId:'browser-a',runId:'old',tabId:77,games:[{...game,end:'2000-01-01T00:00:00Z',status:'needs_attention',resumeStage:'submitted'}]}}});
 m.tabs.set(77,{id:77,url:'https://example.com'});
 m.callbacks.alarm({name:'epic-daily'});await m.settle();
 assert.equal(m.created.length,1);assert.equal(m.local.status.state,'claimed');
 assert.ok(m.tabs.has(77));assert.deepEqual(m.removed,[100]);assert.equal(m.local.settings.enabled,true);
});
await test('manual Continue retires an expired current-session task instead of resuming it',async()=>{
 const m=await make({existingTabs:[{id:100,url:game.url}],data:{settings:{enabled:true},
  status:{state:'needs_attention',games:[{...game,status:'needs_attention'}]},
  job:{phase:'manual',sessionId:'browser-a',runId:'old',tabId:100,
   games:[{...game,end:'2000-01-01T00:00:00Z',status:'needs_attention',resumeStage:'checkout'}]}}});
 const answer=await m.message('resume');await m.settle();
 assert.equal(answer.ok,false);assert.match(answer.error,/已过期/);assert.equal(m.local.job,null);
 assert.deepEqual(m.removed,[100]);assert.equal(m.created.length,0);
});
await test('a current unresolved order without a usable tab gets a daily reminder and cannot be resubmitted',async()=>{
 for(const end of [new Date(Date.now()+86400000).toISOString(),undefined]){
  let calls=0;
  const m=await make({session:'browser-b',data:{settings:{enabled:true},status:{state:'needs_attention',games:[]},
   job:{phase:'manual',sessionId:'browser-a',runId:'old',tabId:77,games:[{...game,end,status:'needs_attention',resumeStage:'submitted'}]}},engine:async()=>{calls++;}});
  m.callbacks.alarm({name:'epic-daily'});await m.settle();
  assert.equal(calls,0);assert.equal(m.created.length,0);assert.deepEqual(m.removed,[]);
  assert.equal(m.local.settings.enabled,true);assert.ok(m.alarms.has('epic-daily'));
  assert.match(m.local.status.note,/无法安全继续/);assert.equal(m.toolbar.text,'!');
 }
});
await test('closing a submitted checkout preserves its checkpoint for daily checks instead of creating a new order',async()=>{
 const m=await make({games:[{...game,end:new Date(Date.now()+86400000).toISOString()}],
  data:{settings:{enabled:true}},engine:async(tab,g,cancel,progress)=>{
   await progress('Submitted','submitted');return {status:'needs_attention'};
  }});
 await m.message('runNow');await m.settle();m.tabs.delete(100);m.callbacks.removed(100);await m.settle();
 assert.equal(m.local.job.phase,'detached');assert.equal(m.local.settings.enabled,true);
 m.callbacks.alarm({name:'epic-daily'});await m.settle();
 assert.equal(m.created.length,1);assert.equal(m.local.job.games[0].resumeStage,'submitted');
});
await test('an unexpected error after submission preserves the checkpoint for the next daily run',async()=>{
 for(const fail of ['throw','failed']){
  const stages=[];
  const m=await make({games:[{...game,end:new Date(Date.now()+86400000).toISOString()}],data:{settings:{enabled:true}},
   engine:async(tab,g,cancel,progress,stage)=>{
    stages.push(stage);if(stage==='submitted')return {status:'claimed'};
    await progress('Submitted','submitted');
    if(fail==='throw')throw Error('Lost acknowledgement');
    return {status:'failed',reason:'Read failed after submission'};
   }});
  await m.message('runNow');await m.settle();
  assert.equal(m.local.job.phase,'manual');assert.equal(m.local.job.games[0].resumeStage,'submitted');
  assert.deepEqual(m.removed,[]);assert.equal(m.toolbar.text,'!');
  m.callbacks.alarm({name:'epic-daily'});await m.settle();
  assert.deepEqual(stages,[null,'submitted']);assert.equal(m.created.length,1);assert.equal(m.local.status.state,'claimed');
 }
});
await test('Stop only cancels this run; disabling daily checks is explicit and survives failure policy',async()=>{
 let finish;
 const m=await make({data:{settings:{enabled:true}},engine:()=>new Promise(resolve=>{finish=resolve;})});
 await m.message('runNow');await m.settle();await m.message('stop');
 assert.equal(m.local.settings.enabled,true);assert.ok(m.alarms.has('epic-daily'));
 finish({status:'failed'});await m.settle();assert.equal(m.local.status.state,'stopped');
 await m.message('setEnabled',{enabled:false});m.callbacks.alarm({name:'epic-daily'});await m.settle();
 assert.equal(m.local.settings.enabled,false);assert.equal(m.alarms.has('epic-daily'),false);assert.equal(m.created.length,1);
});
await test('the five-minute bound still cancels work while retaining the daily alarm',async()=>{
 let finish;
 const m=await make({data:{settings:{enabled:true}},engine:()=>new Promise(resolve=>{finish=resolve;})});
 await m.message('runNow');await m.settle();
 m.callbacks.alarm([...m.alarms.values()].find(a=>a.name.startsWith('epic-deadline-')));await m.settle();
 assert.equal(m.local.status.state,'needs_attention');assert.equal(m.local.settings.enabled,true);
 assert.ok(m.alarms.has('epic-daily'));assert.equal(m.created.length,1);
 finish({status:'claimed'});await m.settle();assert.equal(m.local.status.state,'needs_attention');
});

await test('setScheduleTimes validates, deduplicates, sorts and immediately reschedules the next Beijing slot',async()=>{
 const m=await make({data:{settings:{enabled:true}}});
 assert.equal((await m.message('setScheduleTimes',{scheduleTimes:[]})).ok,false);
 assert.equal((await m.message('setScheduleTimes',{scheduleTimes:['25:00']})).ok,false);
 assert.equal((await m.message('setScheduleTimes',{scheduleTimes:['00:00','01:00','02:00','03:00','04:00','05:00','06:00','07:00','08:00']})).ok,false);
 const res=await m.message('setScheduleTimes',{scheduleTimes:['20:00','00:15','12:30','00:15']});
 assert.equal(res.ok,true);
 assert.deepEqual(m.local.settings.scheduleTimes,['00:15','12:30','20:00']);
 assert.match(m.toolbar.title,/00:15、12:30、20:00/);
 const next=m.context.internals.nextBeijingRun;
 assert.equal(new Date(next({scheduleTimes:['00:20','12:00','20:00']},Date.parse('2026-12-20T15:45:00Z'))).toISOString(),'2026-12-20T16:20:00.000Z');
 assert.equal(new Date(next({scheduleTimes:['00:20','12:00','20:00']},Date.parse('2026-12-20T16:20:00Z'))).toISOString(),'2026-12-21T04:00:00.000Z');
 assert.equal(new Date(next({scheduleTimes:['00:20','12:00','20:00']},Date.parse('2026-12-21T04:00:00Z'))).toISOString(),'2026-12-21T12:00:00.000Z');
});

await test('scheduled check skips opening tabs when all active promotions are already confirmed, while manual run still checks',async()=>{
 const m=await make({data:{settings:{enabled:true,scheduleTimes:['00:20','12:00','20:00']},
  status:{state:'claimed',games:[{...game,status:'claimed'}]}}});
 m.callbacks.alarm({name:'epic-daily'});await m.settle();
 assert.equal(m.created.length,0);assert.equal(m.local.status.state,'claimed');
 assert.equal(m.toolbar.text,'✓');assert.match(m.local.status.note,/已跳过/);
 await m.message('runNow');await m.settle();
 assert.equal(m.created.length,1);assert.equal(m.local.status.state,'claimed');
});

await test('scheduled check preserves confirmed state on transient network failure while current promotion is still active',async()=>{
 const m=await make({fetcher:async()=>{throw Error('offline');},
  data:{settings:{enabled:true,scheduleTimes:['00:20','12:00','20:00']},
  status:{state:'claimed',games:[{...game,status:'claimed'}]}}});
 m.callbacks.alarm({name:'epic-daily'});await m.settle();
 assert.equal(m.created.length,0);assert.equal(m.local.status.state,'claimed');
 assert.equal(m.toolbar.text,'✓');
});

console.log(`Passed ${count} mocked lifecycle checks; no browser was launched.`);
