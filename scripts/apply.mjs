#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {example,loadConfig} from '../runner/config.mjs';

try{
  const args=process.argv.slice(2);
  if(args.length===1&&['--help','help'].includes(args[0])){console.log(JSON.stringify({usage:'apply.mjs init|run|status --root DIR [--config application.json] [--queue queue.json]'}));}
  else{
    const command=args.shift();if(!['init','run','status'].includes(command))throw new Error('Unknown command; use --help');
    const options={};const allowed=command==='run'?['root','config','queue']:command==='status'?['root','config']:['root'];
    while(args.length){const key=args.shift();if(!key.startsWith('--')||!allowed.includes(key.slice(2))||Object.hasOwn(options,key.slice(2))||!args.length||args[0].startsWith('--'))throw new Error('Unknown, duplicate or missing option');options[key.slice(2)]=args.shift();}
    if(!options.root)throw new Error('--root required');const root=fs.realpathSync(path.resolve(options.root));
    if(command==='init')console.log(JSON.stringify(example,null,2));
    else{if(!options.config)throw new Error('--config required');const config=loadConfig(root,options.config);const {run,status}=await import('../runner/pipeline.mjs');if(command==='run'&&!options.queue)throw new Error('--queue required');console.log(JSON.stringify(command==='run'?await run(root,config,options.queue):status(root,config)));}
  }
}catch(error){console.error(`ERROR: ${error.message}`);process.exitCode=1;}
