import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runCli} from '../sdk/node/agent-os.js';

const saved = (runtimeId, state, at = '2026-12-15T10:00:00Z') => ({
    runtimeId, owner: 'Avery', id: runtimeId + '-' + state, at, state,
});
const row = runtimeId => ({ owner: 'Avery', runtimeId, receipts: [saved(runtimeId,'running')] });
async function run(t, snapshot, extra = []) {
    const dir = mkdtempSync(join(tmpdir(),'run-summary-'));
    t.after(() => rmSync(dir,{recursive:true,force:true}));
    const file = join(dir,'sample.json');
    const raw = JSON.stringify(snapshot);
    writeFileSync(file,raw);
    let stdout='',stderr='';
    const env = new Proxy({}, {get(){assert.fail('Read hosted configuration');}});
    t.mock.method(globalThis,'fetch',()=>assert.fail('No hosted request'));
    const code=await runCli(['explain-run','--file',file,...extra],env,{
        stdout:{write:s=>{stdout+=s;}},stderr:{write:s=>{stderr+=s;}},
    },{spawn(){assert.fail('No subprocess');}});
    assert.equal(readFileSync(file,'utf8'),raw);
    assert.ok(!stdout.includes('DO-NOT-COPY')&&!stderr.includes('DO-NOT-COPY'));
    return {code,...JSON.parse(stdout||stderr)};
}
test('an empty draft and a reviewed plan have no runtime evidence',async t=>{
    for(const [input,stage] of [[{},'draft'],[{owner:'Avery',reviewReady:true,state:'running'},'ready for review']]) {
        const report=await run(t,input);
        assert.equal(report.code,0);
        assert.equal(report.live_verified,false);
        assert.equal(report.result.state,stage);
        assert.equal(report.result.receipt,null);
    }
});
test('the latest matching event wins across restarts and a stopped child leaves an incomplete handoff',async t=>{
    const plan={...row('lead'),children:[row('one'),row('two')]};
    const first=await run(t,plan);
    assert.equal(first.result.incomplete,false);
    plan.children[1].receipts.unshift({...saved('two','stopped','2026-12-15T10:05:00Z'),note:'DO-NOT-COPY'});
    const after=await run(t,plan);
    assert.equal(after.result.incomplete,true);
    assert.equal(after.result.parts[1].state,'stopped');
    assert.equal(after.result.parts[1].receipt.id,'two-stopped');
    assert.match(after.result.next,/child/);
});
test('a preview cannot claim a runtime and unknown receipt scope is rejected',async t=>{
    const report=await run(t,{owner:'Avery',runtimeId:'first',children:[row('one'),{owner:'B'}]});
    assert.equal(report.result.state,'draft');
    assert.equal(report.result.incomplete,true);
    for (const bad of [{owner:'Different'},{runtimeId:'two'},{state:'resumed'},{at:'2026-02-30T00:00:00Z'},{at:'invalid'},{id:''}]) {
        const item = row('one');
        Object.assign(item.receipts[0],bad);
        assert.equal((await run(t,item)).code,2);
    }
});
test('ambiguous evidence and repeated child identities do not yield progress',async t=>{
    for(const item of [
        {...row('one'),receipts:[saved('one','running'),saved('one','stopped')]},
        {...row('one'),receipts:[saved('one','running'),saved('one','running','2026-12-15T11:00:00Z')]},
        {...row('lead'),children:[row('one'),row('one')]},
        {children:[null]}, {receipts:[{}]}, {children:'DO-NOT-COPY'}
    ]) assert.equal((await run(t,item)).code,2);
    assert.equal((await run(t,row('first'),['--yes'])).code,2);
});
test('saved runs accept exactly one MiB and reject a larger snapshot', async t => {
    const padding = 1024 * 1024 - Buffer.byteLength(JSON.stringify({note:''}));
    assert.equal((await run(t, {note:'a'.repeat(padding)})).code, 0);
    assert.equal((await run(t, {note:'a'.repeat(padding + 1)})).code, 2);
});
test('recorded deployment remains separate from a running agent',async t=>{
    const r=await run(t,{...row('first'),receipts:[saved('first','deployed')]});
    assert.equal(r.result.state,'deployed');
    assert.match(r.result.next,/start receipt/);
});
