import http from 'node:http';
let submissions=0;
const server=http.createServer((req,res)=>{
  if(req.url==='/count'){res.setHeader('content-type','application/json');return res.end(JSON.stringify({submissions}));}
  res.setHeader('content-type','text/html');
  if(req.url==='/submit'){submissions++;return res.end('<!doctype html><title>Application receipt</title><h1 id="receipt">Application received</h1><p>Your fictional application was recorded.</p>');}
  res.end('<!doctype html><title>Fictional application</title><h1>Fictional Labs application</h1><p>Local test form. Use fictional information only.</p><form method="post" action="/submit" enctype="multipart/form-data"><p><label>Email <input id="email" name="email" type="email" required></label></p><p><label>CV <input id="cv" name="cv" type="file" required></label></p><button id="submit">Submit application</button></form>');
});
server.listen(4179,'127.0.0.1',()=>console.log('Fixture: http://127.0.0.1:4179/'));
setTimeout(()=>{server.closeAllConnections();server.close();},10*60*1000).unref();
