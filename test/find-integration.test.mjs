import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const manifest=JSON.parse(fs.readFileSync(new URL('../integrations.json',import.meta.url)));
const script=new URL('../scripts/find-integration.mjs',import.meta.url);
const cli=(...args)=>execFileSync(process.execPath,[fileURLToPath(script),...args],{encoding:'utf8'});
test('offline directory exposes the full catalog with explicit unknowns',async()=>{
  const rows=JSON.parse(cli('--json'));
  assert.deepEqual(rows.map(r=>r.id),manifest.integrations.map(r=>r.id));
  for (const r of rows) {
    for (const k of ['artifact','testLevel','version','hostVersion','transport','availability','docs','paid'])assert.ok(r[k],r.id+' '+k);
    assert.ok(r.tasks.length);
    assert.ok('lastTest' in r);
    if (['static','unknown'].includes(r.testLevel)) assert.equal(r.lastTest,null);
    assert.equal(r.paid,'unverified');
    assert.ok(!('install' in r || 'execute' in r));
  }
});
test('task and query filters separate protocols, n8n and advisory evidence',async()=>{
  const rows=JSON.parse(cli('--task','automate','--query','N8N','--json'));
  assert.equal(rows.length,1); assert.equal(rows[0].artifact,'Community node');
  assert.equal(rows[0].testLevel,'static'); assert.ok(rows[0].lastInspection); assert.equal(rows[0].lastTest,null);
  assert.equal(rows[0].version,JSON.parse(fs.readFileSync(new URL('../n8n/package.json',import.meta.url))).version);
  const {catalog,directory}=await import(script);
  assert.equal(catalog({query:'nullclear',task:'inspect'})[0].artifact,'Advisory adapter');
  assert.match(catalog({query:'ard-profile'})[0].artifact,/metadata/);
  assert.equal(catalog({query:'harness-core'})[0].testLevel,'local');
  assert.equal(catalog({query:'agent-client-protocol'})[0].transport,'stdio');
  assert.match(catalog({query:'a2a'})[0].artifact,/Agent2Agent/);
  assert.match(cli('--help'),/Model Context Protocol.*\nAgent Client Protocol.*\nAgoragentic Commerce Draft.*\nVirtuals ACP/);
  assert.throws(()=>directory(manifest,{task:'missing'}),/Pick a task/);
  assert.throws(()=>directory({integrations:[manifest.integrations[0],manifest.integrations[0]]}),/duplicate/);
});
test('unknown and paused cannot be converted to a paid action', async()=>{
  const {catalog}=await import(script);
  for(const market of ['paused','available',undefined]){
    const rows=catalog({market});
    assert.ok(rows.every(r=>r.paid===(market==='paused'?'paused':'unverified')));
    assert.doesNotMatch(JSON.stringify(rows),/"(install|execute|fund|invoke|next_action)":/);
  }
});

test('catalog JSON distinguishes declared capabilities from missing evidence', () => {
  const rows = JSON.parse(cli('--json'));
  const dimensions = JSON.parse(fs.readFileSync(new URL('../integrations.schema.json', import.meta.url)))
    .$defs.integrationCapabilityRecord.properties.capabilities.required;
  const unknown = Object.fromEntries(dimensions.map(key => [key, 'unknown']));
  for (const [index, entry] of manifest.integrations.entries()) {
    const row = rows[index];
    const record = entry.capability_record;
    assert.equal(row.id, entry.id);
    assert.deepEqual(row.capabilities, record?.capabilities ?? unknown, entry.id);
    assert.deepEqual(row.requirements, record?.requirements ?? {
      network_required: null, spend_capable: null
    }, entry.id);
    assert.equal(row.evidence, record?.evidence.evidence_ref ?? null);
  }
});

test('a ready label and unrecognized fields cannot supply capability or payment claims', async () => {
  const {directory} = await import(script);
  const item = {id:'sample', name:'Sample', status:'ready', path:'sample/index.js', docs:'sample/README.md'};
  const [missing, partial] = directory({integrations:[item, {...item, id:'partial', capability_record:{
    capabilities:{pre_action_enforcement:'host_enforced', receipt_support:'none', execute:'ignored'},
    requirements:{network_required:false, spend_capable:'false', install:'ignored'}
  }}]});
  assert.equal(missing.capabilities.pre_action_enforcement, 'unknown');
  assert.equal(missing.requirements.spend_capable, null);
  assert.equal(partial.capabilities.pre_action_enforcement, 'unknown');
  assert.equal(partial.capabilities.receipt_support, 'none');
  assert.deepEqual(partial.requirements, {network_required:false, spend_capable:null});
  assert.equal(partial.paid, 'unverified');
  assert.ok(!('execute' in partial.capabilities));
});

test('offline text distinguishes declarations from proof and live authority', () => {
  const source = cli('--task', 'automate', '--query', 'n8n');
  assert.match(source, /test level static.*last test unknown/);
  assert.match(source, /Declared .*enforcement none.*receipts hosted_execution/);
  assert.match(source, /network required yes.*spend capable yes/);
  assert.match(source, /paid execution unverified/);
  const mapping = cli('--task', 'govern', '--query', 'codex-harness-mapping');
  assert.match(mapping, /mapping documented.*enforcement none/);
  assert.match(mapping, /network required no.*spend capable no/);
  assert.match(cli('--query', 'openai-agents-ts'), /Capabilities and requirements unknown/);
  assert.match(cli('--help'), /unknown.*none/);
});
