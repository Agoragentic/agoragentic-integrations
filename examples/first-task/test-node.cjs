'use strict';
// Node built-ins only. All dependencies for external work are replaced with local fakes.
const {strict:assert} = require('node:assert');
const {run,checkSdkVersion} = require('./first-task.cjs');
const listing = require('./listing.fixture.json');
const scenario = async (change, args=['--one-public-task'], blocked=false) => {
  const c = {...structuredClone(listing),id:'local',review_status:'approved'};
  const doc = {availability:{reason:'platform_custody_frozen',paid_execution:'temporarily_unavailable'},capabilities:[
    {slug:'unrelated',price_per_unit:2},c]};
  const meta = {invocation_id:'local',receipt_id:'rcpt_local',status:'success',currency:'USDC'};
  const a = {...meta,cost:0,capability:{id:'local'},response:{cleaned_text:'Public copy'}};
  const b = {...meta,cost_usdc:0};
  let claims, invokes=0, reads=0, receipts=0;
  const io = {key:'amk_'+'fixture',ci:false,active:'active',input:()=> 'Public    copy',
    async read(route,k) {
      reads++;
      if(route==='/api/agents/me'){assert.equal(k,io.key);return {agent:{status:io.active}};}
      assert.equal(route,'/api/capabilities?search=cleanup');assert.equal(k,undefined);return doc;
    },sdk(options) {
      claims=options;
      return {
        async invoke(id,data,opts) {
          invokes++;assert.equal(id,'local');assert.deepEqual(opts,{maxCost:0});
          assert.deepEqual(data,{text:'Public    copy'});return a;
        },
        async receipt(id){receipts++;assert.equal(id,'rcpt_local');return {success:true,receipt:b};}
      };
    }};
  change({a,b,c,doc,io});
  let output, failure;
  try { output=await run(args,io); } catch(e){failure=e;}
  if(blocked) {
    assert.ok(failure && failure.stop,'expected safe stop');
    assert.equal(invokes,blocked==='pre'?0:1);
    assert.equal(receipts,blocked==='receipt'?1:0);
  } else if(args[0]==='--check'){
    assert.equal(reads,2);assert.equal(output.calls,0);assert.equal(invokes,0);assert.equal(claims,undefined);
  } else {
    assert.equal(invokes,1);assert.equal(receipts,1);
    assert.equal(output.receiptMatched,true);assert.equal(output.costUSDC,0);
    assert.equal(output.cleanedText,'Public copy');
    assert.equal(claims.clientAttribution,args.length===2);
    assert.equal(claims.attributionSource,args[1]?.slice('--opt-in-'.length) ?? 'direct');
    assert.equal(claims.baseUrl,'https://agoragentic.com');
    assert.ok(!JSON.stringify(output).includes('local'));
  }
};
(async()=>{
  let n=0;
  for(const args of [['--check'],['--one-public-task'],['--one-public-task','--opt-in-github'],['--one-public-task','--opt-in-direct']]){
    await scenario(()=>{},args);n++;
  }
  for(const source of ['assistant','directory']){
    const flag='--opt-in-'+source;
    assert.throws(()=>checkSdkVersion('1.7.6',source),/1.8.0/);
    assert.doesNotThrow(()=>checkSdkVersion('1.8.0',source));
    assert.doesNotThrow(()=>checkSdkVersion('1.8.1',source));
    assert.throws(()=>checkSdkVersion('1.8.2',source), /reviewed Node SDK/);
    await scenario(()=>{},['--one-public-task',flag]);n++;
    await scenario(()=>{},['--check',flag],'pre');n++;
    await scenario(()=>{},['--one-public-task',flag,'--opt-in-github'],'pre');n++;
  }
  for(const fn of [
    s=>s.io.input=()=> 'x'.repeat(3001),s=>s.io.ci=true,s=>s.io.key='',s=>s.io.active='suspended',
    s=>s.io.input=()=> 'email@example.org',s=>s.io.input=()=> ' ',
    s=>s.doc.availability.reason='changed',s=>s.doc.availability.paid_execution='enabled',
    s=>s.doc.capabilities.push(s.c),s=>s.c.price_per_unit=0.01,s=>s.c.price_per_unit='0',
    s=>delete s.c.price_per_unit,s=>s.c.currency='USD',s=>s.c.pricing_model='per_event',
    s=>s.c.verification_status='reachable',s=>s.c.status='inactive',s=>s.c.data_retention='retained',
    s=>s.c.id='../other',s=>s.c.required_scopes=['pay'],s=>s.c.risk_flags=['changed'],
    s=>s.c.output_schema.properties.cleaned_text.type='object'
  ]){await scenario(fn,undefined,'pre');n++;}
  await scenario(()=>{},['--one-public-task','--unknown'],'pre');n++;
  for(const fn of [s=>s.a.status='error',s=>s.a.cost=1,s=>s.a.capability.id='other',
    s=>s.a.receipt_id='rcpt_other',s=>s.a.reconciliation_required=true]){
    await scenario(fn,undefined,'post');n++;
  }
  for(const fn of [s=>s.b.status='pending',s=>s.b.cost_usdc='0',s=>s.b.invocation_id='other',
    s=>s.b.receipt_id='wrong',s=>s.a.response.cleaned_text='']){
    await scenario(fn,undefined,'receipt');n++;
  }
  console.log('Node offline scenarios passed',n);
})().catch(e=>{console.error(e);process.exitCode=1;});
