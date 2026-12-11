/** Real invitation/auth/SSR/service journeys; model replies and time passage are synthetic. */
import fs from 'node:fs';
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { materialGateway, type MaterialGateway } from '../helpers/materialGateway.js';
const evidence='/tmp/task10-material';
test.use({serviceWorkers:'block',viewport:{width:390,height:844}});
test.setTimeout(120000);
async function enter(page:Page,g:MaterialGateway,index=0){await page.goto(g.base+'/s/');await page.getByLabel('12 位邀请码').fill(g.codes[index]!);await page.getByRole('button',{name:'进入我的错题本'}).click();await page.request.post(g.base+'/s/stage',{form:{grade:'初中'}});await page.goto(g.base+'/s/capture?legacy=1');await expect(page.locator('[data-material-capture]')).toBeVisible();await expect(page.getByTestId('capture-examples')).toBeVisible();await expect(page.getByText('阿里云')).toHaveCount(0);}
async function photo(page:Page,text='SYNTHETIC ONLY'){const svg=`<svg width="780" height="1000"><rect width="100%" height="100%" fill="white"/><text x="50" y="100" font-size="24">${text}</text></svg>`;await page.locator('#library-input').setInputFiles({name:'same-file.jpg',mimeType:'image/jpeg',buffer:await sharp(Buffer.from(svg)).jpeg().toBuffer()});await expect(page.getByText('照片已保存，可以先离开',{exact:true})).toBeVisible();}
async function settled(g:MaterialGateway){await expect.poll(async()=>{const s=await g.snapshot();return s.material_job!.every(j=>!['running','queued'].includes(j.state));}).toBe(true);}
async function screen(page:Page,name:string){fs.mkdirSync(evidence,{recursive:true});await page.screenshot({path:`${evidence}/${name}.png`,fullPage:true});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);}
async function question(page:Page,g:MaterialGateway,number='1'){await page.goto(g.base+'/s/materials');await page.getByRole('link',{name:`第 ${number} 题`,exact:true}).click();}
/** Tools on the question page are folded groups; open one unless it is already open. */
async function tool(page:Page,name:string){const group=page.locator('details').filter({has:page.locator('summary',{hasText:new RegExp(`^${name}$`)})}).first();if(await group.getAttribute('open')===null)await group.locator('summary').first().click();}

// 整个文件走旧服务端渲染页面；#217 起这些 GET 一律 303 到单页应用，旧页面不再可达。
test.skip(true, 'legacy page unreachable since #217');

test('card first, unordered stems, next-day answers, one page choice and conflict',async({page})=>{
 const g=await materialGateway({pages:[{parts:[{role:'student_work',text:'1. x=3',number:'1'},{role:'student_work',text:'2. y=4',number:'2'}]},{code:'PAPER',parts:[{role:'question',number:'2',text:'2. Solve y + 1 = 4'},{role:'question',number:'1',text:'1. Solve x + 1 = 3'}]},{code:'PAPER',date:'2026-10-21',parts:[{role:'reference_answer',number:'1',text:'x=5'},{role:'reference_answer',number:'2',text:'y=3'}]}]});
 const started=Date.now();const actions:{type:string;path:string}[]=[];let cameraActions=0;let scrollEvents=0;const statusNavigations:number[]=[];
 page.on('request',r=>{if(r.isNavigationRequest())actions.push({type:r.method(),path:new URL(r.url()).pathname});});
 await page.exposeFunction('recordScroll',()=>scrollEvents++);await page.addInitScript(()=>window.addEventListener('scroll',()=>void (window as any).recordScroll(),{passive:true}));
 try{
 await enter(page,g);await photo(page,'1. x=3 / 2. y=4');cameraActions++;await settled(g);const navStart=actions.length;await page.getByRole('link',{name:'拍完了，查看材料'}).click();statusNavigations.push(actions.length-navStart);await page.getByRole('link',{name:'第 1 题',exact:true}).click();
 const cardUrl=page.url();const initial=await g.snapshot();const attempt=initial.material_attempt![0]!.id;
 const missingMetrics=await page.evaluate(()=>({supplementY:document.querySelector<HTMLAnchorElement>('a.nav-row[href*="capture?questionId"]')!.getBoundingClientRect().top,manualY:Array.from(document.querySelectorAll('summary')).find(s=>s.textContent==='参考答案')!.getBoundingClientRect().top}));
 await screen(page,'missing-stem-mobile');fs.writeFileSync(evidence+'/missing-layout.json',JSON.stringify(missingMetrics,null,2));
 expect(missingMetrics.supplementY).toBeLessThan(700);expect(missingMetrics.manualY).toBeLessThan(844);
 await tool(page,'参考答案');await page.getByText('输入正确答案 / 修改手工答案',{exact:true}).click();await page.getByLabel('答案',{exact:true}).fill('x=2');await page.getByLabel('来源说明（可不填）').fill('老师答案（合成）');await page.getByRole('button',{name:'保存手工答案'}).click();
 await page.goto(g.base+'/s/capture?legacy=1');await photo(page,'2. y+1=4 / 1. x+1=3');cameraActions++;await settled(g);const secondNavStart=actions.length;await page.getByRole('link',{name:'拍完了，查看材料'}).click();statusNavigations.push(actions.length-secondNavStart);
 const before=await g.snapshot();const card=before.material_asset![0]!.id;await page.goto(g.base+`/s/materials/assets/${card}/match`);await screen(page,'whole-page-candidates-mobile');await page.getByRole('button',{name:'和这张属于同一份试卷'}).click();
 await page.goto(cardUrl);await expect(page.locator('main')).toContainText('x=2');await expect(page.locator('main')).not.toContainText('待确定：');expect((await g.snapshot()).material_attempt!.some(a=>a.id===attempt)).toBe(true);
 await g.age();await page.goto(g.base+'/s/capture?legacy=1');await photo(page,'1. x=5 / 2. y=3');cameraActions++;await settled(g);const thirdNavStart=actions.length;await page.goto(cardUrl);statusNavigations.push(actions.length-thirdNavStart);await expect(page.getByTestId('answer-conflict')).toContainText('答案有两个版本：');await expect(page.getByTestId('answer-conflict')).toContainText('用哪个？');
 const basis=page.locator('form[action="/s/materials/answers/basis"]');for(const checkbox of await basis.getByRole('checkbox').all())await checkbox.uncheck();await basis.getByRole('checkbox',{name:/你手填的/}).check();await basis.getByRole('button',{name:'用选中的答案'}).click();await page.goto(cardUrl);await expect(page.getByTestId('answer-conflict')).toContainText('这次用你选的：x=2（你手填的）');await expect(page.getByText(/用哪个？/)).toHaveCount(0);
 await page.getByRole('button',{name:'收录到错题本',exact:true}).click();await page.goto(cardUrl);await expect(page.locator('main')).toContainText('已收录');await page.setViewportSize({width:1280,height:900});await screen(page,'sources-desktop');await page.setViewportSize({width:390,height:844});await screen(page,'sources-mobile');
 const final=await g.snapshot();expect(final.review_attempt).toHaveLength(0);expect(final.v2_reflection_turn).toHaveLength(0);expect(final.material_job!.filter(j=>j.kind!=='extract')).toHaveLength(0);
 const metrics={requiredLabelClicks:actions.filter(a=>a.type==='POST'&&a.path.endsWith('/hints')).length,perQuestionConfirmationClicks:actions.filter(a=>a.type==='POST'&&a.path==='/s/materials/links').length,wholedocumentChoiceSubmissions:actions.filter(a=>a.type==='POST'&&a.path.endsWith('/document')).length,postcaptureStatusNavigation:Math.max(...statusNavigations),statusNavigations,cameraSystemSelections:cameraActions,elapsedMs:Date.now()-started,scrollEvents,navigationRequests:actions.length,associationCorrections:actions.filter(a=>a.type==='POST'&&a.path==='/s/materials/links').length,answerConflictSelections:actions.filter(a=>a.type==='POST'&&a.path==='/s/materials/answers/basis').length,actions};
 expect(metrics.requiredLabelClicks).toBe(0);expect(metrics.perQuestionConfirmationClicks).toBe(0);expect(metrics.wholedocumentChoiceSubmissions).toBe(1);expect(metrics.postcaptureStatusNavigation).toBeLessThanOrEqual(1);fs.writeFileSync(evidence+'/journey-metrics.json',JSON.stringify(metrics,null,2));
 }finally{await g.close();}
});

test('unlabelled same-page material, explicit answer and grading failures recover without changing mastery',async({page})=>{
 const longNumber='1234567890123456789012345678901234567890123456789012345678901234';
 const config={delayMs:350,failOnce:['answer','grade'] as ('answer'|'grade')[],pages:[{failOnce:true,parts:[{role:'question' as const,text:'Solve 1 + 1 = ?',number:longNumber},{role:'student_work' as const,text:'3',number:longNumber}]}]};
 const g=await materialGateway(config);const start=Date.now();let labelSubmissions=0;let optionalAssociationChanges=0;let optionalLaterLabelApiWrites=0;page.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/hints'))labelSubmissions++;if(r.method()==='POST'&&r.url().endsWith('/materials/links'))optionalAssociationChanges++});
 try{await enter(page,g);await photo(page);await settled(g);await page.getByRole('link',{name:'拍完了，查看材料'}).click();await expect(page.getByText('1 张照片没整理成功，原图已保留。')).toBeVisible();await screen(page,'extraction-failure-mobile');await page.getByRole('button',{name:'一键重新整理',exact:true}).click();await settled(g);await question(page,g,longNumber);await expect(page.locator('main')).not.toContainText('待确定：');await screen(page,'long-number-mobile');
 expect(labelSubmissions).toBe(0);const requiredLabelClicks=labelSubmissions;const perQuestionConfirmationClicks=optionalAssociationChanges;const before=await g.snapshot();expect(before.material_job!.filter(j=>j.kind!=='extract')).toHaveLength(0);await page.reload();await page.reload();expect((await g.snapshot()).material_job).toEqual(before.material_job);
 await tool(page,'参考答案');await page.getByRole('button',{name:'生成 AI 参考答案',exact:true}).click();await settled(g);await question(page,g,longNumber);await expect(page.getByRole('button',{name:'重试生成参考答案'})).toBeVisible();await screen(page,'answer-retry-mobile');await page.getByRole('button',{name:'重试生成参考答案'}).click();await settled(g);await question(page,g,longNumber);await expect(page.locator('main')).toContainText('AI 生成 · 版本 1');
 await tool(page,'AI 批改');await page.getByRole('button',{name:'帮我批改',exact:true}).click();await settled(g);await question(page,g,longNumber);await expect(page.getByRole('button',{name:'重试本次批改'})).toBeVisible();await screen(page,'grade-retry-mobile');await page.getByRole('button',{name:'重试本次批改'}).click();await settled(g);await question(page,g,longNumber);await expect(page.locator('main')).toContainText('AI 建议');await expect(page.locator('main')).toContainText('未提供精确分数');
 const graded=await g.snapshot();expect(graded.material_answer).toHaveLength(1);expect(graded.material_grade).toHaveLength(1);expect(graded.review_attempt).toHaveLength(0);expect(graded.v2_reflection_turn).toHaveLength(0);expect(graded.error_item).toHaveLength(0);
 await page.getByRole('button',{name:'收录到错题本',exact:true}).click();await question(page,g,longNumber);const included=await g.snapshot();const item=included.error_item![0]!.id;const originalQuestion=included.material_question![0]!.id;await tool(page,'错题本');await page.getByRole('button',{name:'取消后续推荐',exact:true}).click();await question(page,g,longNumber);await expect(page.locator('main')).toContainText('已取消后续推荐');await page.getByRole('button',{name:'恢复收录',exact:true}).click();await question(page,g,longNumber);expect((await g.snapshot()).error_item![0]!.id).toBe(item);
 // A second contextual work capture creates another attempt while preserving this same learning item.
 await g.configure({...config,pages:[...config.pages,{parts:[{role:'student_work',number:longNumber,text:'2'}]}]});await tool(page,'补充或调整材料');await page.getByRole('link',{name:'补充材料',exact:true}).click();await photo(page,'SECOND WORK 2');await settled(g);const provisional=(await g.snapshot()).material_question!.find(q=>q.id!==originalQuestion)!;await page.goto(g.base+`/s/materials/questions/${provisional.id}`);await tool(page,'补充或调整材料');await page.getByRole('checkbox',{name:'调整这部分材料'}).check();await page.getByLabel('放到哪道题').selectOption(originalQuestion);await page.getByRole('button',{name:'选中的作答另记为一次'}).click();await page.goto(g.base+`/s/materials/questions/${originalQuestion}`);const twice=await g.snapshot();expect(twice.material_attempt!.filter(a=>a.question_id===originalQuestion)).toHaveLength(2);expect(twice.error_item).toHaveLength(1);expect(twice.error_item![0]!.id).toBe(item);
 // Optional long label is exercised only after proving the unlabelled journey.
 const asset=twice.material_asset![0]!;const session=await(await page.request.get(g.base+'/s/materials/session')).json();expect((await page.request.post(g.base+`/s/materials/assets/${asset.id}/hints`,{headers:{accept:'application/json','x-draft-namespace':session.draftNamespace},data:{label:'合成很长的试卷标签'.repeat(12)}})).status()).toBe(200);optionalLaterLabelApiWrites++;await page.goto(g.base+'/s/materials');await screen(page,'long-label-mobile');await page.setViewportSize({width:1280,height:900});await screen(page,'long-label-desktop');
 const legacy=await g.legacy();await page.goto(g.base+`/s/photos/${legacy.jobId}`);await expect(page.getByTestId('pick-candidate')).toHaveCount(1);await page.getByTestId('pick-candidate').click();await page.getByTestId('next-step-primary').click();await expect.poll(async()=>(await g.snapshot()).error_item!.length).toBe(2);
 fs.writeFileSync(evidence+'/same-page-metrics.json',JSON.stringify({elapsedMs:Date.now()-start,requiredLabelClicks,perQuestionConfirmationClicks,optionalAssociationChanges,extractionRetries:1,answerRetries:1,gradeRetries:1,optionalLaterLabelApiWrites},null,2));
 }finally{await g.close();}
});

test('same question, label and file stay private across two students and switched browser drafts',async({page,context})=>{
 const g=await materialGateway();try{await enter(page,g);await photo(page);await settled(g);await labelSame(0);const stateA=await g.snapshot();const assetA=stateA.material_asset![0]!,questionA=stateA.material_question![0]!;const nsA=await page.locator('[data-draft-namespace]').getAttribute('data-draft-namespace');
 await page.route('**/s/materials/uploads**',route=>route.abort());await photoDraft();const pendingA=await draftCount();expect(pendingA).toBe(1);
 await page.request.post(g.base+'/s/login',{form:{code:g.codes[1]!}});await page.request.post(g.base+'/s/stage',{form:{grade:'初中'}});await page.unroute('**/s/materials/uploads**');await page.goto(g.base+'/s/capture?legacy=1');await expect(page.getByTestId('photo-count')).toHaveText('已拍 0 张');await expect(page.locator('[data-upload-queue] li')).toHaveCount(0);await photo(page);await expect.poll(async()=>(await g.snapshot(1)).material_job!.every(j=>j.state==='succeeded')).toBe(true);await labelSame(1);await page.goto(g.base+'/s/materials');await expect(page.getByRole('link',{name:'第 1 题',exact:true})).toHaveCount(1);expect((await page.request.get(g.base+`/s/materials/questions/${questionA.id}`)).status()).toBe(404);expect((await page.request.get(g.base+`/s/materials/assets/${assetA.id}/image`)).status()).toBe(404);expect((await page.request.post(g.base+'/s/materials/captures',{headers:{accept:'application/json','x-draft-namespace':nsA!},data:{requestId:crypto.randomUUID()}})).status()).toBe(409);expect(await g.snapshot()).toEqual(stateA);expect(await draftCount()).toBe(0);
 await page.request.post(g.base+'/s/login',{form:{code:g.codes[2]!}});await page.goto(g.base+'/s/capture?legacy=1');await expect(page.getByTestId('photo-count')).toHaveText('已拍 1 张');await expect(page.locator('[data-upload-queue] li')).toHaveCount(0);expect(await draftCount()).toBe(0);await screen(page,'switched-account-mobile');
 async function labelSame(student:number){const current=await(await page.request.get(g.base+'/s/materials/session')).json();const id=(await g.snapshot(student)).material_asset![0]!.id;expect((await page.request.post(g.base+`/s/materials/assets/${id}/hints`,{headers:{accept:'application/json','x-draft-namespace':current.draftNamespace},data:{label:'同题号同标签同文件'}})).status()).toBe(200);}
 async function photoDraft(){await page.locator('#library-input').setInputFiles({name:'same-file.jpg',mimeType:'image/jpeg',buffer:await sharp({create:{width:80,height:120,channels:3,background:'#fff'}}).jpeg().toBuffer()});await expect(page.getByRole('button',{name:'重试',exact:true})).toBeVisible();}
 async function draftCount(){return page.evaluate(()=>new Promise<number>((resolve,reject)=>{const request=indexedDB.open('sel-material-drafts',1);request.onsuccess=()=>{const db=request.result;const count=db.transaction('uploads').objectStore('uploads').count();count.onsuccess=()=>{resolve(count.result);db.close()};count.onerror=()=>reject(count.error)}}));}
 }finally{await g.close();}
});

test('P1-1: the same photo uploaded twice is stored once and not sent to the AI again', async ({ page }) => {
  const g = await materialGateway();
  try {
    await enter(page, g);
    const svg = Buffer.from('<svg width="780" height="1000"><rect width="100%" height="100%" fill="white"/><text x="50" y="100" font-size="24">SYNTHETIC SAME PAGE</text></svg>');
    const same = await sharp(svg).jpeg().toBuffer();
    for (let round = 0; round < 2; round++) {
      await page.goto(g.base + '/s/capture?legacy=1');
      await page.locator('#library-input').setInputFiles({ name: 'same.jpg', mimeType: 'image/jpeg', buffer: same });
      await expect(page.getByText('照片已保存，可以先离开', { exact: true })).toBeVisible();
    }
    await expect(page.locator('[data-queue-warning]')).toContainText('这张已经拍过了，没有重复保存');
    await expect(page.getByTestId('photo-count')).toHaveText('已拍 1 张');
    const snapshot = await g.snapshot();
    expect(snapshot.material_asset).toHaveLength(1);
    expect(snapshot.material_job!.filter(j => j.kind === 'extract')).toHaveLength(1);
  } finally { await g.close(); }
});
