#!/usr/bin/env node
import path from 'node:path';
import { discover } from '../discovery/core.mjs';
import { searchJobs } from '../discovery/search.mjs';

const searchHelp = {
  usage:'node scripts/discover.mjs search --root DIR --output state/discovery/NAME.json [--query TEXT] [--location TEXT] [--source ID] [--search-url URL] [--max-requests N] [--max-results-per-query N] [--timeout-ms N] [--plan] [--allow-loopback]',
  purpose:'Collect unverified discovery leads and indexed hits; employer verification and date/language/eligibility screening remain required.',
  coverage:'Defaults cover every catalog source, leadership/founding and hands-on AI, Berlin and Germany remote. Query, location and source flags may repeat.',
  access:'Blocked/unavailable sources are recorded with reasons and legitimate alternatives in NAME.run.json; partial results survive and transport failures exit nonzero.',
  output:'New files only. Incomplete hits remain in the report for normalization; only complete company/title/location records enter the lead array. No applications or candidate queue export.',
};

async function searchCommand(args) {
  if (args.length === 1 && args[0] === '--help') {console.log(JSON.stringify(searchHelp));return;}
  const options = {}, repeated = {'--query':'queries','--location':'locations','--source':'sources'};
  const scalar = {'--root':'root','--output':'output','--search-url':'searchUrl','--max-requests':'maxRequests','--max-results-per-query':'maxResultsPerQuery','--timeout-ms':'timeoutMs'};
  const switches = {'--plan':'planOnly','--allow-loopback':'allowLoopback'};
  while (args.length) {
    const flag = args.shift();
    if (Object.hasOwn(switches,flag)) {
      const key = switches[flag];
      if (Object.hasOwn(options,key)) throw new Error(`Duplicate option: ${flag}`);
      options[key] = true;
      continue;
    }
    const key = repeated[flag] ?? scalar[flag];
    if (!key) throw new Error(`Unknown search option: ${flag}`);
    const value = args.shift();
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    if (Object.hasOwn(repeated,flag)) (options[key] ??= []).push(value);
    else {
      if (Object.hasOwn(options,key)) throw new Error(`Duplicate option: ${flag}`);
      options[key] = ['maxRequests','maxResultsPerQuery','timeoutMs'].includes(key)?Number(value):value;
    }
  }
  if (!options.root || !options.output) throw new Error('Search requires --root and --output');
  options.root = path.resolve(options.root);
  const result = await searchJobs(options);
  console.log(JSON.stringify(result));
  if (result.report.hasFailures) {
    const failures = result.report.cells.filter(cell => ['blocked','unavailable','skipped_budget'].includes(cell.status));
    const counts = {};
    for (const {status} of failures) counts[status] = (counts[status] ?? 0) + 1;
    console.error(JSON.stringify({error:'Search coverage has failed cells',failedCells:failures.length,counts,report:options.output.replace(/\.json$/,'.run.json')}));
    process.exitCode = 1;
  }
}

try {
  const args = process.argv.slice(2);
  if (args[0] === 'search') {
    args.shift();
    await searchCommand(args);
  } else if ((args.length === 1 && args[0] === '--help') || (args.length === 2 && args[0] === 'run' && args[1] === '--help')) {
    console.log(JSON.stringify({usage:'node scripts/discover.mjs run --root DIR --config discovery.json --input leads.csv --output queue.json',searchUsage:searchHelp.usage,commands:['search','run'],version:1}));
  } else {
    if (args.shift() !== 'run') throw new Error('Unknown command; use search, run or --help');
    const options = {};
    while (args.length) {
      const option = args.shift();
      if (!['--root','--config','--input','--output'].includes(option)) throw new Error(`Unknown option: ${option}`);
      if (Object.hasOwn(options,option)) throw new Error(`Duplicate option: ${option}`);
      const value = args.shift();
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${option}`);
      options[option] = value;
    }
    for (const option of ['--root','--config','--input','--output']) if (!options[option]) throw new Error(`Missing ${option}`);
    console.log(JSON.stringify(await discover({root:path.resolve(options['--root']),configFile:options['--config'],inputFile:options['--input'],outputFile:options['--output']})));
  }
} catch (error) { console.error(JSON.stringify({error:error.message})); process.exitCode = 1; }
