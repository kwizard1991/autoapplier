import fs from 'node:fs';
import {strict,localPath,readJSON} from './config.mjs';
import {nativePayload,submissionBoundary,requireRecordedValue,transportField,answerKey,inspectForm,fingerprint,saveScreenshot,verifySelectedFile,approvedChoice,supportedReceipt} from './auto-browser.mjs';
import {normalizeAnswerKey} from './answers.mjs';
import {mappedChoiceQuestion,approvedCheckbox} from './choice-policy.mjs';
import {receiptConflict,receiptExpression,requireDeclarations} from './form-semantics.mjs';

export function loadMapping(root,file) {
  const m=readJSON(localPath(root,file));
  strict(m,['version','allowedHosts','fields','uploads','requiredAnswers','submitSelector','successSelector','successText'],'mapping');
  if(m.version!==1||!Array.isArray(m.allowedHosts)||!m.allowedHosts.length||m.allowedHosts.some(x=>typeof x!=='string'||!x||x.includes('/')))throw new Error('Invalid mapping hosts');
  for(const k of ['fields','uploads','requiredAnswers'])if(!Array.isArray(m[k]))throw new Error(`Mapping ${k} required`);
  for(const f of m.fields){strict(f,['answer','selector'],'field');if(typeof f.answer!=='string'||typeof f.selector!=='string'||!f.selector)throw new Error('Invalid field');}
  for(const f of m.uploads){strict(f,['document','selector'],'upload');if(!Number.isInteger(f.document)||f.document<0||typeof f.selector!=='string'||!f.selector)throw new Error('Invalid upload');}
  for(const k of ['submitSelector','successSelector','successText'])if(typeof m[k]!=='string'||!m[k])throw new Error(`Mapping ${k} required`);
  if(m.requiredAnswers.some(x=>typeof x!=='string'))throw new Error('Invalid required answers');
  return m;
}
export async function submitApplication({root,candidate,application,automatic=false,browser:config,mapping,beforeSubmit,onFilled,evidenceDir}) {
  const allow=url=>{const u=new URL(url);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&mapping.allowedHosts.includes(u.hostname);};
  if(!allow(candidate.url))throw new Error('Application host is not allowlisted');
  for(const answer of mapping.requiredAnswers)if(!Object.hasOwn(application.answers,answer)||application.answers[answer]==='')throw new Error(`Missing factual answer: ${answer}`);
  const documents=application.documents.map(p=>localPath(root,p));documents.forEach(p=>{if(!fs.statSync(p).isFile())throw new Error('Document is not a file');});
  const {chromium}=await import('playwright');
  const browser=await chromium.launch({headless:config.headless});
  try{
    const context=await browser.newContext({acceptDownloads:false,serviceWorkers:'block'});
    let violation='';
    if(!automatic)await context.route('**/*',async route=>{if(!allow(route.request().url())){violation='Unexpected host request';await route.abort();}else await route.continue();});
    context.on('page',p=>p.on('framenavigated',frame=>{if(frame.url()!=='about:blank'&&!allow(frame.url()))violation='Unexpected frame navigation';}));
    const page=await context.newPage();page.setDefaultTimeout(config.timeoutMs||5000);page.setDefaultNavigationTimeout(config.timeoutMs||10000);
    const boundary=automatic?await submissionBoundary(context,page,allow):null;
    await page.goto(candidate.url,{waitUntil:'domcontentloaded'});
    const guard=async()=>{
      boundary?.check();
      if(automatic&&page.frames().length!==1)throw new Error('Embedded application form requires input');
      if(violation||!allow(page.url())||context.pages().length!==1)throw new Error(violation||'Unexpected browser navigation');
      if(await page.locator('iframe[src*="captcha"], [id*="captcha"], [class*="captcha"], input[type="password"], [data-sitekey]').count())throw new Error('Authentication or challenge requires input');
      const body=(await page.locator('body').innerText()).toLowerCase();if(/verify you are human|security challenge|sign in to apply/.test(body))throw new Error('Challenge requires input');
      if(automatic&&/(?:create|register)(?:\s+for)?\s+an?\s+account\s+to\s+apply|(?:log|sign)\s+in\s+to\s+apply/i.test(body))throw new Error('Account creation or authentication requires input');
    };
    await guard();
    if(await page.locator(mapping.successSelector).count()&&await page.locator(mapping.successSelector).isVisible())throw new Error('Success evidence already present before submission');
    let initialForm,initialSubmitter,initialFingerprint;
    const omitted=new Set();
    const choiceValues=new Map();
    const radioChecked=new Set();
    const radioGroups=new Set();
    const mappedControl=async(control,selector)=>control.evaluate((element,{target,radio})=>
      element===target||(radio&&element.type==='radio'&&target?.type==='radio'&&element.name&&element.name===target.name&&element.form===target.form),
      {target:await page.locator(selector).elementHandle(),radio:automatic});
    const preflight=async()=>{
      const selectors=[...mapping.fields,...mapping.uploads].map(item=>item.selector);
      for(const field of mapping.fields)if(!Object.hasOwn(application.answers,field.answer))throw new Error(`Missing factual answer: ${field.answer}`);
      for(const upload of mapping.uploads)if(!documents[upload.document])throw new Error('Missing reviewed document');
      for(const selector of selectors)if(await page.locator(selector).count()!==1)throw new Error('Form field mapping changed');
      const required=page.locator('input[required],select[required],textarea[required],[aria-required="true"]');
      for(let i=0;i<await required.count();i++){
        const field=required.nth(i);let matched=false;
        for(const selector of selectors)if(await mappedControl(field,selector))matched=true;
        if(!matched)throw new Error('Unknown required form field');
      }
      if(automatic){
        const submit=page.locator(mapping.submitSelector);
        if(await submit.count()!==1)throw new Error('Submit mapping changed');
        const form=await submit.evaluateHandle(e=>e.form);
        if(!await form.evaluate(e=>!!e))throw new Error('Expected native mapped form');
        const snapshot=await form.evaluate(inspectForm,await submit.elementHandle());
        if(!allow(snapshot.formAttributes.action))throw new Error('Form action host is not allowlisted');
        requireDeclarations(snapshot.formAttributes.declarations,application.answers);
        // inspectForm contains element handles only for inferred operations.
        const currentFingerprint=fingerprint(snapshot);
        if(initialForm){
          if(!await submit.evaluate((e,original)=>e===original,initialSubmitter)||!await submit.evaluate((e,original)=>e.form===original,initialForm)||currentFingerprint!==initialFingerprint)throw new Error('Mapped application form changed during preparation');
        }else{
          initialForm=form;initialSubmitter=await submit.elementHandle();initialFingerprint=currentFingerprint;
        }
        if(!mapping.uploads.some(upload=>upload.document===0))throw new Error('Generated application requires its checked CV upload');
        for(const item of [...mapping.fields,...mapping.uploads]){
          const loc=page.locator(item.selector);
          if(!await loc.evaluate((e,owner)=>e.form===owner&&!!e.name&&!e.matches(':disabled'),initialForm))throw new Error('Mapped control must belong to the submitting form');
          const index=await loc.evaluate(e=>Array.from(e.form.elements).filter(control=>
            !['submit','button','reset','fieldset','output'].includes(control.type)&&control.tagName!=='FIELDSET').indexOf(e));
          const meta=snapshot.controls[index];
          if(!meta)throw new Error('Mapped control metadata is missing');
          if(Object.hasOwn(item,'document')){
            if(meta.type!=='file')throw new Error('Mapped upload requires a native file control');
            continue;
          }
          const keys=[answerKey(meta.name,application.answers),answerKey(meta.label,application.answers),answerKey(meta.autocomplete,application.answers)].filter(Boolean);
          if(keys.some(key=>key!==item.answer))throw new Error('Mapped answer conflicts with the substantive form question');
          if(meta.label&&!mappedChoiceQuestion(meta.label,item.answer,answerKey(meta.label,application.answers)))throw new Error('Mapped field requires its own recognized accessible question');
          if(!keys.length)throw new Error('Mapped field requires a recognizable approved question');
          if(meta.type==='checkbox')approvedCheckbox(meta,application.answers[item.answer]);
          if(/consent|marketing|privacy|declaration|agree|certif|attest/i.test(meta.name+' '+meta.label)&&
              (!/consent|marketing|privacy|declaration|agree|certif|attest/i.test(item.answer)||item.answer!==normalizeAnswerKey(meta.name))&&answerKey(meta.label,application.answers)!==item.answer)throw new Error('Declaration requires its own recorded answer');
          if(item.answer==='date_of_birth'&&!meta.required){
            if(meta.value)throw new Error('Unexpected value in an optional birth-date field');
            omitted.add(item.selector);
          }
          if(meta.type==='select-one')choiceValues.set(item.selector,approvedChoice(meta.choices,application.answers[item.answer]).value);
          if(meta.type==='radio'){
            const group=snapshot.controls.map((control,index)=>({...control,index}))
              .filter(control=>control.type==='radio'&&control.name===meta.name);
            if(group.some(control=>answerKey(control.label,application.answers)!==item.answer))throw new Error('Mapped radio group has conflicting questions');
            const selected=approvedChoice(group.map(control=>({...control,label:control.choiceLabel})),application.answers[item.answer]);
            if(selected.index!==index)throw new Error('Mapped radio does not target the approved displayed choice');
            radioChecked.add(item.selector);
            radioGroups.add(meta.name);
          }
        }
        const attrs=await submit.evaluate(e=>({type:e.type,name:e.name,value:e.value,form:!!e.form,
          method:e.hasAttribute('formmethod')?e.formMethod:e.form?.method,
          encoding:e.hasAttribute('formenctype')?e.formEnctype:e.form?.enctype,
          target:(e.hasAttribute('formtarget')?e.formTarget:e.form?.target)||document.querySelector('base[target]')?.target||'_self',
          skip:e.formNoValidate||e.form?.noValidate}));
        if(!attrs.form||attrs.type!=='submit'||attrs.method!=='post'||attrs.encoding!=='multipart/form-data'||attrs.target!=='_self'||attrs.skip)throw new Error('Unsupported mapped automatic submit control');
        requireRecordedValue(attrs.name,attrs.value,application.answers);
        // Explicit selectors override field inference, not unanswered-question policy.
        const controls=page.locator('input,select,textarea,button,[contenteditable="true"],[role="checkbox"],[role="combobox"],[role="textbox"]');
        for(let i=0;i<await controls.count();i++){
          const loc=controls.nth(i);
          const info=await loc.evaluate(e=>({type:e.type,disabled:e.matches(':disabled'),name:e.name,value:e.value,checked:e.checked,custom:e.isContentEditable||(!['INPUT','SELECT','TEXTAREA','BUTTON'].includes(e.tagName))}));
          if(info.disabled||['button','reset','submit'].includes(info.type))continue;
          let matched=false;for(const selector of selectors)if(await loc.evaluate((e,s)=>e.matches(s),selector))matched=true;
          if(info.custom)throw new Error('Unsupported custom mapped form question');
          if(matched)continue;
          if(info.type==='radio'&&radioGroups.has(info.name)&&await loc.evaluate((e,owner)=>e.form===owner,initialForm))continue;
          if(info.type==='hidden'&&info.name&&transportField(info.name))continue;
          if(info.type==='hidden'&&info.name){requireRecordedValue(info.name,info.value,application.answers,await loc.evaluate(e=>e.required));continue;}
          throw new Error('Unmapped substantive form field requires an approved mapping and answer');
        }
      }
    };
    await preflight();
    const known=[];
    for(const field of mapping.fields){
      if(automatic&&omitted.has(field.selector)){known.push(field.selector);continue;}
      if(!Object.hasOwn(application.answers,field.answer))throw new Error(`Missing factual answer: ${field.answer}`);
      const loc=page.locator(field.selector);if(await loc.count()!==1)throw new Error('Form field mapping changed');
      const type=await loc.getAttribute('type');const tag=await loc.evaluate(e=>e.tagName.toLowerCase());
      if(type==='checkbox'||type==='radio'){if(!radioChecked.has(field.selector)&&typeof application.answers[field.answer]!=='boolean')throw new Error('Boolean factual answer required');await loc.setChecked(radioChecked.has(field.selector)?true:application.answers[field.answer]);}
      else if(tag==='select')await loc.selectOption(automatic?choiceValues.get(field.selector):String(application.answers[field.answer]));
      else await loc.fill(String(application.answers[field.answer]));
      known.push(field.selector);
    }
    for(const upload of mapping.uploads){await guard();await preflight();if(!documents[upload.document])throw new Error('Missing reviewed document');const loc=page.locator(upload.selector);if(await loc.count()!==1)throw new Error('Upload mapping changed');await loc.setInputFiles(documents[upload.document]);known.push(upload.selector);}
    const required=page.locator('input[required],select[required],textarea[required],[aria-required="true"]');
    for(let i=0;i<await required.count();i++){
      const loc=required.nth(i);let matched=false;for(const selector of known)if(await mappedControl(loc,selector))matched=true;
      if(!matched)throw new Error('Unknown required form field');
      if(!await loc.evaluate(e=>typeof e.checkValidity!=='function'||e.checkValidity()))throw new Error('Required form value failed validation');
    }
    const submit=page.locator(mapping.submitSelector);if(await submit.count()!==1||!await submit.isEnabled())throw new Error('Submit mapping changed');
    const action=await submit.evaluate(e=>e.hasAttribute('formaction')?e.formAction:(e.form?.action||window.location.href));if(!allow(action))throw new Error('Form action host is not allowlisted');
    const filledScreenshot=automatic?await saveScreenshot(page,root,evidenceDir,'filled',config.timeoutMs||5000):undefined;
    await onFilled(automatic?{screenshot:filledScreenshot}:undefined);await guard();await preflight();
    let payload;
    if(automatic){
      if(await page.locator(mapping.successSelector).count()&&await page.locator(mapping.successSelector).isVisible())throw new Error('Success evidence already present before submission');
      for(const field of mapping.fields){
        if(omitted.has(field.selector))continue;
        const actual=await page.locator(field.selector).evaluate(e=>['checkbox','radio'].includes(e.type)?e.checked:e.value);
        const expected=radioChecked.has(field.selector)?true:choiceValues.has(field.selector)?choiceValues.get(field.selector):application.answers[field.answer];
        if(actual!==expected&&actual!==String(expected))throw new Error('Mapped form answer failed readback');
      }
      for(const upload of mapping.uploads){
        await verifySelectedFile(page.locator(upload.selector),documents[upload.document]);
      }
      payload=await nativePayload(submit);
      await guard();await preflight();
    }
    await beforeSubmit();
    if(automatic){const url=new URL(action);url.hash='';boundary.arm(url.href,payload);}
    await submit.click({noWaitAfter:true});
    if(automatic){
      const deadline=Date.now()+(config.timeoutMs||5000);
      while(Date.now()<deadline){
        await guard();
        const document=boundary.document;
        if(document){
          const texts=await page.locator(mapping.successSelector).evaluateAll(nodes=>nodes
            .filter(node=>node.getClientRects().length&&getComputedStyle(node).visibility==='visible')
            .map(node=>node.innerText));
          if(texts.length===1&&texts[0].includes(mapping.successText)&&supportedReceipt(texts[0])&&!await page.evaluate(receiptConflict,receiptExpression)){
            if(boundary.document!==document)throw new Error('Receipt document changed during verification');
            const receiptScreenshot=await saveScreenshot(page,root,evidenceDir,'receipt',config.timeoutMs||5000);
            await guard();
            if(boundary.document!==document)throw new Error('Receipt document changed during verification');
            return {url:page.url(),evidence:texts[0],filledScreenshot,receiptScreenshot};
          }
        }
        await page.waitForTimeout(25);
      }
      throw new Error('Fresh application request receipt was not found');
    }
    const evidence=page.locator(mapping.successSelector);await evidence.waitFor({state:'visible'});
    const text=await evidence.innerText();if(!text.includes(mapping.successText))throw new Error('Submission success evidence mismatch');
    await guard();return {url:page.url(),evidence:text};
  }finally{await browser.close();}
}
