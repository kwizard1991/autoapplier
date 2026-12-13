import { parse } from 'parse5';

/** Recognize page-level HTML access gates without treating job snippets as gates. */
export function challengePage(html) {
 const document=parse(html);
 const inert=node=>['script','style','template'].includes(node.nodeName);
 const attributes=node=>Object.fromEntries((node.attrs??[]).map(attr=>[attr.name,attr.value]));
 const pageText=(node,excluded)=>{
  const pending=[node],parts=[];
  while(pending.length){const next=pending.pop();if(inert(next)||excluded?.has(next))continue;
   if(next.value)parts.push(next.value);
   for(let i=(next.childNodes??[]).length-1;i>=0;i--)pending.push(next.childNodes[i]);
  }
  return parts.join(' ');
 };
 const normalize=value=>value.replace(/\s+/g,' ').trim();
 const heading=/^(?:(?:please )?verify you are human(?: to continue)?|access denied|sign in to continue|captcha(?: verification)?|authentication required)[.!:]?$/i;
 let challenge=false, waitingTitle=false, searchResults=false, cloudflareDetails=false, blockedHeading=false;
 const nodes=[],pending=[document],resultContainers=new Set();
 while(pending.length){
  const node=pending.pop();if(inert(node))continue;nodes.push(node);
  const attrs=attributes(node);
  if(node.nodeName==='a'&&(attrs.class??'').split(/\s+/).includes('result__a')&&attrs.href){
   searchResults=true;
   resultContainers.add(node);
   for(let parent=node.parentNode;parent&&parent!==document;parent=parent.parentNode){
    if(['body','html'].includes(parent.nodeName))break;
    const classes=(attributes(parent).class??'').split(/\s+/);
    if(parent.nodeName==='article'||classes.some(value=>['result','web-result'].includes(value))){resultContainers.add(parent);break;}
    if(classes.includes('result__body'))resultContainers.add(parent);
   }
  }
  for(let i=(node.childNodes??[]).length-1;i>=0;i--)pending.push(node.childNodes[i]);
 }
 // A heading quoted inside a recognized result describes that result, not the page.
 const resultNodes=new Set();
 for(const node of nodes){
  const attrs=attributes(node);
  if(resultContainers.has(node)||resultNodes.has(node.parentNode)||(attrs.class??'').split(/\s+/).includes('result__snippet'))resultNodes.add(node);
  if(resultNodes.has(node))continue;
  if(node.nodeName==='form'&&(attrs.id==='challenge-form'||/(?:^|\/)anomaly\.js(?:[?#]|$)/i.test(attrs.action??'')))challenge=true;
  if(/^(?:title|h1)$/.test(node.nodeName)) {
   const text=normalize(pageText(node));
   if(heading.test(text))challenge=true;
   if(node.nodeName==='title'&&/^just a moment[.!\u2026]*$/i.test(text))waitingTitle=true;
   if(node.nodeName==='h1'&&/^sorry,? you have been blocked[.!:]?$/i.test(text))blockedHeading=true;
  }
  if(attrs.id==='cf-error-details')cloudflareDetails=true;
  if(/^(?:cf-chl-|challenge-running)/i.test(attrs.id??''))challenge=true;
 }
 const text=normalize(pageText(document,resultNodes));
 return challenge||heading.test(text)||(cloudflareDetails&&blockedHeading&&/\bcloudflare ray id\b/i.test(text))||(waitingTitle&&!searchResults&&/\bverify you are human\b/i.test(text));
}
