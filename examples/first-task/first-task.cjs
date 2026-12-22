'use strict';
// Node 22+. With no arguments this only exercises in-memory fixtures.
const fs = require('node:fs');
const path = require('node:path');
const origin = 'https://agoragentic.com';
const validId = x => typeof x === 'string' && /^[\w-]{1,100}$/.test(x);
const safe = msg => { const e = new Error(msg); e.stop = true; throw e; };
function choose(doc) {
  const av = doc?.availability;
  if (av?.reason !== 'platform_custody_frozen' || av?.paid_execution !== 'temporarily_unavailable')
    safe('Service terms changed. Review them before proceeding.');
  const items = doc.capabilities?.filter(c => c.slug === 'text-cleanup');
  if (items?.length !== 1) safe('No unique Text cleanup match. Stop.');
  const c = items[0];
  if (!validId(c.id) || c.status !== 'active' || c.review_status !== 'approved' ||
      c.name !== 'Text cleanup' || c.verification_status !== 'verified' ||
      c.currency !== 'USDC' || c.pricing_model !== 'per_call' || c.price_per_unit !== 0 ||
      c.data_retention !== 'none' || ![c.required_scopes,c.risk_flags].every(v => Array.isArray(v) && !v.length) ||
      c.input_schema?.properties?.text?.type !== 'string' ||
      c.output_schema?.properties?.cleaned_text?.type !== 'string')
    safe('Listing, terms or schema changed. No substitute will run.');
  return c.id;
}
function validText(t) {
  return typeof t === 'string' && !!t.trim() && t.length <= 3000 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]|amk_|bearer\s|private key|https?:\/\/|@|password|api[_ -]?key/i.test(t);
}
async function processTask(sdk, target, text) {
  if (!validId(target) || !validText(text)) safe('Use short public copy only.');
  const a = await sdk.invoke(target, {text}, {maxCost:0});
  if (a?.status !== 'success' || a.cost !== 0 || a.currency !== 'USDC' ||
      a.capability?.id !== target || !validId(a.invocation_id) || !validId(a.receipt_id) ||
      a.receipt_id !== 'rcpt_' + a.invocation_id || a.reconciliation_required || a.payment_method)
    safe('Result unconfirmed. Check existing activity before attempting anything else.');
  const r = await sdk.receipt(a.receipt_id);
  const b = r?.receipt;
  if (r?.success !== true || b?.invocation_id !== a.invocation_id ||
      b.receipt_id !== a.receipt_id || b.status !== 'success' ||
      b.currency !== 'USDC' || b.cost_usdc !== 0)
    safe('Receipt mismatch. Inspect existing activity. Do not rerun.');
  const cleaned = a.response?.cleaned_text;
  if (!validText(cleaned)) safe('Receipt matched. Review the provider output privately. Do not rerun.');
  return {receiptMatched:true, costUSDC:0, cleanedText:cleaned};
}
async function read(pathname, key) {
  const r = await fetch(origin+pathname,{redirect:'error',signal:AbortSignal.timeout(15000),
    headers:key ? {Authorization:'Bearer '+key} : {}});
  if (r.status === 401) safe('401. Check the existing agent key locally. No work sent.');
  if (!r.ok) safe('Preflight unavailable. No work sent.');
  return r.json();
}
const consentSources = new Map(['direct','github','assistant','directory'].map(source => ['--opt-in-'+source,source]));
function checkSdkVersion(version, source) {
  if (version === '1.8.0' || version === '1.8.1') return;
  if (version !== '1.7.6') safe('Use a reviewed Node SDK build (1.8.0, 1.8.1 or legacy 1.7.6).');
  if (source === 'assistant' || source === 'directory')
    safe('This optional source needs SDK 1.8.0. No task was sent. Omit the flag to use 1.7.6 without attribution.');
}
async function run(args, io) {
  if (!args.length) return io.demo();
  const [mode, consent, ...extra] = args;
  const live = mode === '--one-public-task';
  if ((!live && mode !== '--check') || extra.length || (consent !== undefined &&
      (!live || !consentSources.has(consent))))
    safe('Choose --check or --one-public-task with optional consent.');
  if (io.ci) safe('CI disabled.');
  const key = io.key;
  if (typeof key !== 'string' || !/^amk_[A-Za-z0-9_-]+$/.test(key)) safe('Set AGORAGENTIC_API_KEY privately using an existing authorized key.');
  const text = live ? io.input() : null;
  if (live && !validText(text)) safe('Only reviewed public text up to 3,000 characters is allowed.');
  const me = await io.read('/api/agents/me',key);
  if (me?.agent?.status !== 'active') safe('No active agent. No work sent.');
  const target = choose(await io.read('/api/capabilities?search=cleanup'));
  if (!live) return {mode:'check',active:true,listing:'Text cleanup',maxCostUSDC:0,calls:0};
  const sdk = io.sdk({apiKey:key,baseUrl:origin,clientAttribution:!!consent,
    attributionSource:consentSources.get(consent) || 'direct'});
  return {mode:'single task',...await processTask(sdk,target,text)};
}
function loadSdk(opts) {
  const fn = require.resolve('agoragentic');
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fn),'package.json'),'utf8'));
  if (pkg.name !== 'agoragentic') safe('Unexpected SDK package. No task sent.');
  checkSdkVersion(pkg.version, opts.attributionSource);
  return require('agoragentic')(opts);
}
function demo() {
  const id = 'example', a = {invocation_id:'example',receipt_id:'rcpt_example',status:'success',currency:'USDC'};
  return processTask({invoke:async()=>({...a,capability:{id}, cost:0,response:{cleaned_text:'Public notes'}}),
    receipt:async()=>({success:true,receipt:{...a,cost_usdc:0}})},id,'Public    notes')
    .then(result=>({mode:'offline fixture',realCalls:0,example:result}));
}
module.exports={run,choose,processTask,checkSdkVersion};
if (require.main === module) {
  const io={demo,read,sdk:loadSdk,get key(){return process.env.AGORAGENTIC_API_KEY;},
    get ci(){return !!process.env.CI;},input:()=>{
      if (process.stdin.isTTY) safe('Pipe one reviewed public paragraph on stdin. No work sent.');
      const text=fs.readFileSync(0,'utf8');
      if (text.length > 3000) safe('Input exceeds 3,000 characters. No work sent.');
      return text.trim();
    }};
  run(process.argv.slice(2),io).then(out=>console.log(JSON.stringify(out)))
    .catch(e=>{console.error(e?.stop === true ? e.message :
      'Stopped. Check the SDK, key and existing activity privately. No automatic retry.');process.exitCode=1;});
}
