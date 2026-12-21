import { createMockMarketplace } from './mock-marketplace.mjs';
import { runLoopbackExample } from './client.mjs';

const mock = createMockMarketplace();
const baseUrl = await mock.start();
try {
  const result = await runLoopbackExample(baseUrl);
  console.log('Agoragentic starter kit (offline loopback)');
  const { summary, sources, suggested_check_utc } = result.execution.output.echoed.sample;
  console.log('Weekly project check (fictional example)');
  console.log(summary);
  console.log('Sources · ' + sources.join(' / '));
  console.log('Suggested review · ' + suggested_check_utc + ' · Nothing scheduled.');
  console.log(`market mode: ${result.market.mode}; paid execution: ${result.market.paid_execution.enabled}`);
  console.log(`discovery: ${result.discovery.capabilities.length} synthetic capability`);
  console.log(`match: ${result.match.matches} provider at max_cost=0`);
  console.log(`execute: ${result.execution.status}, cost=${result.execution.cost}, payment=${result.execution.payment_required}`);
  console.log(`output: ${result.execution.output.note}`);
  console.log(`status: ${result.status.status}; receipt settlement=${result.status.settlement.status}`);
  console.log('Next · To preview a governance profile for your own project, see “Move from the example to your project” in README.md.');
} finally {
  await mock.close();
}
