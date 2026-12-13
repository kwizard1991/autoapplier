import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {rankFactIds} from '../models.mjs';

test('optional ranking accepts IDs only and rejects unknown, duplicate or prose output',async t=>{
  let answer={factIds:['f2','f1']};
  const server=http.createServer((req,res)=>{req.resume();res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(answer)}}]}));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const config={adapter:'http',endpoint:`http://127.0.0.1:${server.address().port}`,model:'fixture',timeoutMs:1000,maxRequests:4,maxResponseBytes:2048,maxTokens:256};
  const request={facts:{f1:'Built fictional forecasts',f2:'Evaluated fictional retrieval'},job:'Fictional retrieval lead'};
  assert.deepEqual(await rankFactIds(request,config),['f2','f1']);
  answer={factIds:['unknown']};await assert.rejects(rankFactIds(request,config),/fact/i);
  answer={factIds:['f1','f1']};await assert.rejects(rankFactIds(request,config),/fact/i);
  answer={factIds:['f1'],text:'invented'};await assert.rejects(rankFactIds(request,config),/schema/i);
});
