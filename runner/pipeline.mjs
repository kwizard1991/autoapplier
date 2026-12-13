import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {normalizeIdentity,validateQueue} from '../shared/contracts.mjs';
import {readJSON,localPath} from './config.mjs';
import {acquireLock,openState,registeredStates} from './state.mjs';
import {loadMapping,submitApplication} from './browser.mjs';
import {checkHistory,historyKey,rememberHistoryAliases,confirmedUnsent,postingURL,postingIdentityURLs} from './history.mjs';
import {prepareApplication} from './preparation.mjs';
import {loadAnswers} from './answers.mjs';
import {submitAutomaticApplication} from './auto-browser.mjs';

const companyKey=name=>normalizeIdentity(name.replace(/\s*\([^)]*\)\s*/g,' '));
function tracker(root){const rows=readJSON(localPath(root,'tracker-MASTER.json'));if(!Array.isArray(rows)||rows.some(r=>!r||typeof r.company!=='string'||typeof r.stage!=='string'))throw new Error('Invalid tracker array');return rows;}
function reconcile(root,receipt,historyConfig){
  const identity=name=>historyKey(root,name,historyConfig||{});
  const rows=tracker(root),company=rows.filter(r=>identity(r.company)===identity(receipt.company));
  const identities=new Set([postingURL(receipt.url),...(receipt.postingURLs||[]).map(postingURL)].filter(Boolean));
  const hits=company.filter(r=>r.role===receipt.title&&postingURL(r.link)&&identities.has(postingURL(r.link)));
  if(hits.length===1&&(['Applied','Interview','Offer'].includes(hits[0].stage)||hits[0].applied)){
    if(hits[0].applied===receipt.submittedAt.slice(0,10)&&hits[0].cv===receipt.document)return;
    throw new Error('Tracker application conflicts with receipt date or document');
  }
  if(hits.length>1)throw new Error('Ambiguous tracker posting');
  const args=hits.length?['set','--company',hits[0].company,'--role',hits[0].role,'--match-link',hits[0].link]:['add','--company',receipt.company,'--role',receipt.title,'--location',receipt.location,'--source','Independent application runner'];
  args.push('--stage','Applied','--link',receipt.url,'--cv',receipt.document,'--applied',receipt.submittedAt.slice(0,10),'--followup','auto');
  if(hits.length&&!['Lead','Shortlist'].includes(hits[0].stage)){
    // A durable confirmed receipt records a past send. Later eligibility
    // decisions remain in the ledgers and cannot invalidate that observation.
    if(!historyConfig||!confirmedUnsent(hits[0]))throw new Error('Tracker application conflicts with receipt');
    args.push('--note',`Prior unsent decision retained as history; later submitted on ${receipt.submittedAt.slice(0,10)} after owner reopening of this exact posting. Receipt ${receipt.id}.`);
  }
  // The durable receipt identifies this posting; retain other roles and decisions.
  if(!hits.length&&company.length)args.push('--force');
  const result=spawnSync(process.execPath,[localPath(root,'scripts/tracker.mjs'),...args],{cwd:root,encoding:'utf8',timeout:10000,windowsHide:true});
  if(result.status!==0)throw new Error('Tracker reconciliation failed; receipt preserved');
}
function screen(c,filters){
  if(typeof c.location!=='string'||typeof c.language!=='string'||typeof c.publishedAt!=='string'||!Number.isFinite(Date.parse(c.publishedAt))||typeof c.germanRequired!=='boolean')return ['needs-input','Missing language, location, freshness or German requirement evidence'];
  if(!filters.locations.some(x=>normalizeIdentity(x)===normalizeIdentity(c.location))||!filters.languages.includes(c.language)||c.germanRequired)return ['rejected','Location or language filter failed'];
  const age=(Date.now()-Date.parse(c.publishedAt))/86400000;if(age<0||age>filters.maxAgeDays)return ['rejected','Job freshness filter failed'];
  const validURL=(value,protocols)=>{try{if(typeof value!=='string'||!value.trim())return false;const url=new URL(value);return protocols.includes(url.protocol)&&!url.username&&!url.password&&(url.protocol==='file:'||Boolean(url.hostname));}catch{return false;}};
  if(!c.provenance||!Number.isFinite(Date.parse(c.provenance.verifiedAt))||!validURL(c.provenance.careersUrl,['http:','https:'])||!validURL(c.provenance.sourceUrl,['http:','https:','file:']))return ['needs-input','Official provenance missing or malformed'];
  if(!validURL(c.url,['http:','https:'])||/(^|\.)linkedin\.com$/i.test(new URL(c.url).hostname))return ['needs-input','Official employer application target required'];
  return null;
}
function weeklyCount(rows,states,week,automatic=false,identity=companyKey){
  const historical=rows.filter(r=>!(automatic&&confirmedUnsent(r))&&((r.applied&&(!Number.isFinite(Date.parse(r.applied))||Date.parse(r.applied)>=week))||(['Applied','Interview','Offer','Rejected'].includes(r.stage)&&!r.applied)));
  const attempts=new Map();
  for(const state of states){
    for(const r of state.receipts)if(Date.parse(r.submittedAt)>=week){
      const key=identity(r.company)+':'+(r.id||JSON.stringify([r.url,r.submittedAt,r.document]));
      attempts.set(key,{...attempts.get(key),...r});
    }
    for(const r of Object.values(state.records))if(r.company&&['submitting','submission-unknown','submitted'].includes(r.status)&&(!r.updatedAt||!Number.isFinite(Date.parse(r.updatedAt))||Date.parse(r.updatedAt)>=week)){
      const key=identity(r.company)+':'+(r.attemptId||JSON.stringify([r.candidateId,r.updatedAt]));
      if(!attempts.has(key))attempts.set(key,r);
    }
  }
  let count=historical.length;const matched=new Set();
  for(const attempt of attempts.values()){
    // Only a receipt with matching application evidence can account for an existing row.
    const identities=new Set([attempt.url,...(attempt.postingURLs||[])].map(postingURL).filter(Boolean));
    const index=attempt.submittedAt?historical.findIndex((r,i)=>!matched.has(i)&&identity(r.company)===identity(attempt.company)&&r.role===attempt.title&&identities.has(postingURL(r.link))&&r.applied===attempt.submittedAt.slice(0,10)&&r.cv===attempt.document):-1;
    if(index>=0)matched.add(index);else count++;
  }
  return count;
}
export async function run(root,config,queueFile){
  const unlock=acquireLock(root);
  try{
    rememberHistoryAliases(root,config.history);
    const stores=registeredStates(root,config.stateDir);
    const {state,save}=openState(root,config.stateDir);
    for(const receipt of state.receipts)if(!receipt.reconciled){try{reconcile(root,receipt,config.preparation?.mode==='automatic'?(config.history||{}):null);receipt.reconciled=true;delete receipt.reconciliationError;}catch{receipt.reconciliationError='Tracker reconciliation failed; resume to retry reconciliation only';}save();}
    const queue=readJSON(localPath(root,queueFile));validateQueue(queue);
    let submitted=0;
    const automatic=config.preparation?.mode==='automatic';
    const identity=name=>historyKey(root,name,config.history);
    const priorAttempt=(company,states)=>states.some(store=>
      store.receipts.some(r=>identity(r.company)===identity(company))||
      Object.values(store.records).some(r=>r.company&&identity(r.company)===identity(company)&&['submitted','submitting','submission-unknown'].includes(r.status)));
    const historyStop=c=>{
      if(automatic)return checkHistory(root,c,config.history);
      const hits=tracker(root).filter(r=>identity(r.company)===identity(c.company));
      return hits.length>1||hits.some(r=>!['Lead','Shortlist'].includes(r.stage)||r.applied)?{status:'needs-input',reason:'Existing company application or ambiguous tracker record'}:null;
    };
    for(const c of queue.candidates){
      const key=automatic?createHash('sha256').update(c.company+'\n'+c.id).digest('hex'):companyKey(c.company);const previous=state.records[key];
      if(previous&&['submitted','submitting','submission-unknown'].includes(previous.status))continue;
      const record={candidateId:c.id,company:c.company,status:'discovered',updatedAt:new Date().toISOString()};state.records[key]=record;save();
      const stop=(status,reason)=>{record.status=status;record.reason=reason;save();};
      try{
        if(priorAttempt(c.company,[...stores.map(store=>store.state),state])){stop('needs-input','Existing company attempt; uncertain submissions require manual reconciliation');continue;}
        const blocked=historyStop(c);if(blocked){stop(blocked.status,blocked.reason);continue;}
      }catch(error){stop('needs-input','Company history requires input: '+error.message);continue;}
      const rows=tracker(root);
      const failed=screen(c,config.filters);if(failed){stop(...failed);continue;}
      record.status='screened';save();
      let app=config.applications[c.id];
      let preparedHashes=[];
      if(automatic){
        try{
          const prepared=await prepareApplication({root,candidate:c,config});
          preparedHashes=[...Object.values(prepared.sourceHashes).map(({file,sha256})=>[file,sha256]),...prepared.documentHashes];
          const assertSources=()=>{for(const [file,digest] of preparedHashes)if(createHash('sha256').update(fs.readFileSync(localPath(root,file))).digest('hex')!==digest)throw new Error('Prepared source changed; preparation must be repeated');};
          assertSources();
          app={...prepared,answers:await loadAnswers(root,config.preparation,app?.answers||{})};
          assertSources();
          record.documents=app.documents;record.manifest=app.manifest;
        }catch(error){stop('needs-input','Preparation requires input: '+error.message);continue;}
      }else if(!app?.reviewed||!app.documents?.length){stop('needs-input','Reviewed supplied documents required');continue;}
      try{for(const doc of app.documents)if(!fs.statSync(localPath(root,doc)).isFile())throw new Error('Not a file');}catch{stop('needs-input','Reviewed document missing');continue;}
      record.status='prepared';save();
      if(!config.autoSubmit){stop('checked','Automatic submission disabled');continue;}
      const week=Date.now()-7*86400000;
      const recent=weeklyCount(rows,[...stores.map(store=>store.state),state],week,automatic,identity);
      if(recent>=config.weeklyCap||submitted>=config.maxPerRun){stop('needs-input','Application limit reached');continue;}
      record.status='checked';save();
      try{
        const callbacks={onFilled:async()=>{record.status='filled';save();},beforeSubmit:async()=>{
          for(const [file,digest] of preparedHashes)if(createHash('sha256').update(fs.readFileSync(localPath(root,file))).digest('hex')!==digest)throw new Error('Prepared document or source changed; preparation must be repeated');
          const blocked=historyStop(c);if(blocked)throw new Error('Company history recheck: '+blocked.reason);
          const fresh=registeredStates(root,config.stateDir).map(store=>store.state);
          if(priorAttempt(c.company,fresh))throw new Error('Existing company attempt found at submission recheck');
          if(weeklyCount(tracker(root),[...fresh,state],Date.now()-7*86400000,automatic,identity)>=config.weeklyCap||submitted>=config.maxPerRun)throw new Error('Application limit reached at submission recheck');
          record.status='submitting';record.attemptId=randomUUID();save();submitted++;
        }};
        const evidence=config.browser.adapter==='automatic'
          ?await submitAutomaticApplication({root,candidate:c,application:app,browser:config.browser,evidenceDir:config.stateDir+'/evidence/'+createHash('sha256').update(c.id).digest('hex'),...callbacks})
          :await submitApplication({root,candidate:c,application:app,automatic,browser:config.browser,evidenceDir:config.stateDir+'/evidence/'+createHash('sha256').update(c.id).digest('hex'),mapping:loadMapping(root,config.browser.mappingFile),...callbacks});
        const receipt={id:record.attemptId,candidateId:c.id,company:c.company,title:c.title,location:c.location,url:c.url,...(automatic?{postingURLs:postingIdentityURLs(c)}:{}),document:app.documents[0],submittedAt:new Date().toISOString(),evidence,reconciled:false};
        state.receipts.push(receipt);record.status='submitted';save();
        try{reconcile(root,receipt,automatic?(config.history||{}):null);receipt.reconciled=true;}catch{receipt.reconciliationError='Tracker reconciliation failed; resume to retry reconciliation only';}save();
      }catch(error){stop(record.attemptId?'submission-unknown':'needs-input',record.attemptId?'Submission outcome uncertain; automatic retry forbidden':error.message);}
    }
    return state;
  }finally{unlock();}
}
export function status(root,config){const file=localPath(root,config.stateDir+'/state.json');return fs.existsSync(file)?readJSON(file):{version:1,records:{},receipts:[]};}
