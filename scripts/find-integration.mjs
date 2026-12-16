import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const read = p => JSON.parse(fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8'));
export const protocolGuide = [
  'A2A means Agent2Agent. Start with the agent card.',
  'MCP means Model Context Protocol. This repository carries a source-only adapter.',
  'Agent Client Protocol (ACP) uses the acp/ client adapter.',
  'Agoragentic Commerce Draft 0.1 was formerly called Agent Commerce Protocol. It is a historical specification.',
  'Virtuals ACP is a separate external system. Neither local entry implies its support.'
];
const topics = {
  automate: ['n8n','dify','flowise','langflow','zapier-mcp','composio','clawteam'],
  discover: ['a2a','mcp','agent-client-protocol','ard-profile','scrumboy','cline-mcp','zapier-mcp','pdf-mcp'],
  govern: ['harness-core','codex-harness-mapping','premortem-golden-loop','risk-fork','skillspector','agent-os',
    'opencode-harness-plugin','gstack-harness-bridge','humanlayer','micro-ecf'],
  inspect: ['nullclear','agenttax','mppscan','x402scan','syrin','claude-view','langsmith','anchor-safe-pay',
    'anydoc-document-evidence','buzz-signed-workspace-evidence','hyperframes-receipt-video','interchange-runpay'],
  commerce: ['nullclear','x402','open-wallet-standard','coinbase-agentic-wallets','dfns','lifi','safe','tempo-mpp',
    'u402','superfluid','olas','reown','anchor-safe-pay','x402-spotcheck-buyer','interchange','interchange-sam']
};
const transport = {
  n8n:'HTTP', nullclear:'HTTP', mcp:'stdio', 'agent-client-protocol':'stdio', a2a:'HTTP card',
  'ard-profile':'metadata', 'micro-ecf':'local CLI', 'harness-core':'local CLI',
  'premortem-golden-loop':'local CLI', 'agent-os':'HTTP'
};
const special = {
  n8n:'Community node', nullclear:'Advisory adapter', a2a:'Agent2Agent card',
  mcp:'Model Context Protocol source', 'agent-client-protocol':'Agent Client Protocol manifest',
  'ard-profile':'Discovery metadata', 'risk-fork':'Source library'
};
const taskNames = ['all','integrate','reference', ...Object.keys(topics)];
function classify(item) {
  const kind = item.path.endsWith('.md') ? 'Guide' : item.path.endsWith('.json') ? 'Metadata' : 'Source';
  const tasks = Object.keys(topics).filter(key => topics[key].includes(item.id));
  if(kind !== 'Source') tasks.push('reference');
  if(kind === 'Source') tasks.push('integrate');
  return { artifact:special[item.id] ?? kind, tasks };
}

// Metadata has no live signal. A proven fixture or a ready maturity label
// cannot establish present host availability or permission to spend.
export function directory(manifest, {task='all', query='', market='unknown'} = {}) {
  if (!taskNames.includes(task)) throw Error('Pick a task from ' + taskNames.join(', '));
  const ids = new Set();
  return manifest.integrations.map(item => {
    if (!item.id || ids.has(item.id) || !item.path || !item.docs) throw Error('Incomplete or duplicate catalog row');
    ids.add(item.id);
    const {evidence, requirements} = item.capability_record ?? {};
    const version = manifest.packages?.[item.id.replaceAll('-', '_')]?.version;
    const level = evidence?.proof_class ?? 'unknown';
    const bound = level !== 'static' && level !== 'unknown' && evidence?.evidence_ref;
    return {
      id:item.id, name:item.name, maturity:item.status, ...classify(item),
      transport:transport[item.id] ?? 'unknown', version:version ?? 'unknown',
      hostVersion:evidence?.host_version_tested ?? 'unknown', testLevel:level,
      lastTest:bound ? evidence.last_verified_at ?? null : null,
      lastInspection:evidence?.last_verified_at ?? null, evidence:evidence?.evidence_ref ?? null,
      availability: requirements?.network_required === false ? 'local evidence only' : 'unknown',
      paid: market === 'paused' ? 'paused' : 'unverified', docs:item.docs, source:item.path
    };
  }).filter(row => (task==='all'||row.tasks.includes(task)) &&
    [row.id,row.name,row.artifact,row.transport].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
}
export function catalog(options) {
  const manifest = read('integrations.json');
  const versions = {n8n:read('n8n/package.json').version, a2a:read('a2a/agent-card.json').version};
  return directory(manifest,options).map(row=>({...row,version:versions[row.id] ?? row.version}));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const args=process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('node scripts/find-integration.mjs [--task NAME] [--query TEXT] [--json]');
    console.log(taskNames.join(', '));
    console.log(protocolGuide.join('\n'));
  } else {
    const options={};
    for(let i=0;i<args.length;i++) {
      if(args[i]==='--json')continue;
      if(!['--task','--query'].includes(args[i]) || !args[i+1] || args[i+1].startsWith('--')) throw Error('Check --help');
      options[args[i].slice(2)]=args[++i];
    }
    const rows=catalog(options);
    if(args.includes('--json'))console.log(JSON.stringify(rows,null,2));
    else {
      console.log('Offline catalog • ' + rows.length + ' matches. Live availability and paid execution unverified.');
      for (const r of rows) {
        console.log([r.name,r.artifact,r.transport,'version '+r.version,'test level '+r.testLevel,
          'last test '+(r.lastTest ?? 'unknown'),'availability '+r.availability, r.docs].join(' | '));
      }
    }
  }
}
