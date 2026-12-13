import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

test('model transport rejects unreferenced prose and never marks proposals reviewed', async () => {
  const { complete } = await import('../models.mjs');
  const config = { adapter: 'manual' };
  await assert.rejects(complete({ facts: { f1: 'Fictional fact' }, proposal: { text: 'Claim', factRefs: ['missing'] } }, config), /fact/i);
  const result = await complete({ facts: { f1: 'Fictional fact' }, proposal: { text: 'Claim', factRefs: ['f1'] } }, config);
  assert.equal(result.reviewed, false);
});

test('HTTP model transport enforces schema, timeout and request budget against a local endpoint', async t => {
  const { complete } = await import('../models.mjs');
  const server = http.createServer((req,res) => {
    if (req.url === '/slow') return;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{content:req.url==='/valid'?JSON.stringify({text:'Fictional fact',factRefs:['f1']}):'{}'}}]}));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = {adapter:'http',endpoint:`http://127.0.0.1:${server.address().port}`,model:'fixture',timeoutMs:1000,maxRequests:1,maxResponseBytes:2048};
  await assert.rejects(complete({ facts: {} }, base), /proposal|schema|text/i);
  await assert.rejects(complete({ facts: {} }, base), /budget/i);
  await assert.rejects(complete({ facts: {} }, {...base,timeoutMs:30,endpoint:base.endpoint+'/slow'}), /timeout|abort/i);
  const valid=await complete({facts:{f1:'Fictional fact'}},{...base,endpoint:base.endpoint+'/valid'});
  assert.equal(valid.reviewed,false);
  assert.equal(valid.text,'Fictional fact');
});
