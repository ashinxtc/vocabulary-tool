// 仅启动回环地址上的临时 demo 项目，不读取 .firebaserc 或任何生产凭据。
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {host,projectId,startFirestore} from './local-firestore.mjs';
import {once} from 'node:events';
import {createServer as httpServer} from 'node:http';
import {createRequire} from 'node:module';
import {app as page,session} from './page.mjs';
import {prepareOptions,checkedSentences,resolveGroups} from '../vocabulary-import.mjs';
import * as client from 'firebase/firestore';
import {setTimeout as pause} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {initializeTestEnvironment,assertFails,assertSucceeds} from '@firebase/rules-unit-testing';
import {setLogLevel,doc,getDoc,getDocs,collection,setDoc,deleteDoc,updateDoc,serverTimestamp} from 'firebase/firestore';

const {port,stop}=await startFirestore();
const require=createRequire(new URL('../functions/index.js',import.meta.url));
const {getApp,deleteApp}=require('firebase-admin/app');
const {getFirestore}=require('firebase-admin/firestore');
const {syncAccess,verifiedUid,checkQuota,recordTypingScore,manageProfile}=require('./access.js');
let env,admin;
try {
  setLogLevel('silent');
  env=await initializeTestEnvironment({projectId,firestore:{host,port,rules:readFileSync('firestore.rules','utf8')}});
  const dbFor=uid=>env.authenticatedContext(uid).firestore();
  const a=dbFor('deviceA'),b=dbFor('deviceB'),unknown=env.unauthenticatedContext().firestore();
  const root='artifacts/vocabulary-29bb0', pub=root+'/public/data', path=root+'/users/deviceA';
  const allow=assertSucceeds,deny=assertFails;
  const {geminiProxy}=require('./index.js');
  admin=getApp();
  assert.equal(admin.options.projectId,projectId);
  const store=getFirestore(admin);
  const auth={getUser:async uid=>{
    if (uid==='deviceA') return {uid};
    throw Object.assign(Error('mock'),{code:'auth/user-not-found'});
  }, verifyIdToken:async t=>t==='valid'?{uid:'deviceA'}:null};
  await assert.rejects(verifiedUid(null,auth),{status:401});
  await assert.rejects(verifiedUid('Bearer invalid',auth),{status:401});
  assert.equal(await verifiedUid('Bearer valid',auth),'deviceA');
  console.log('PASS 登录令牌缺失、无效和成功分支（模拟验证器）');
  const authService=require('firebase-admin/auth').getAuth(admin);
  authService.verifyIdToken=async token=>token==='models'?{uid:'modelTest'}:auth.verifyIdToken(token);
  authService.getUser=auth.getUser;
  const handler=httpServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    req.body=body ? JSON.parse(body) : {};
    req.get=name=>req.headers[name.toLowerCase()];
    res.status=code=>{res.statusCode=code;return res;};
    res.json=obj=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(obj));};
    await geminiProxy(req,res);
  });
  handler.listen(0,host);
  await once(handler,'listening');
  try {
    const localFetch=globalThis.fetch;
    const request=(action,token,data={word:'cat',code:'testfamily'})=>localFetch('http://'+host+':'+handler.address().port+'/',{
      method:'POST',headers:token?{Authorization:'Bearer '+token}:{},
      body:JSON.stringify({action,data}),signal:AbortSignal.timeout(5000)
    });
    assert.equal((await request('syncAccess')).status,401);
    assert.equal((await request('dictionary','invalid')).status,401);
    assert.deepEqual(await (await request('syncAccess','valid')).json(),{success:true,data:{status:'new'}});
    assert.deepEqual(await (await request('dictionary','valid')).json(),{success:true,data:[]});
    console.log('PASS 云函数 HTTP 入口鉴权、合法请求分发和未配置词典密钥时的回退');
    const image={base64Data:'YWJj',mimeType:'image/png',fileName:'one.png'};
    assert.equal((await request('extractText','valid',image)).status,503);
    assert.equal((await request('importVocabulary',null,{})).status,401);
    assert.equal((await request('typingScore','valid',{score:1,user:'档案名'})).status,400);
    assert.equal((await request('manageVocabulary',null,{})).status,401);
    assert.equal((await request('archiveProfile',null,{})).status,401);
    assert.equal((await request('importVocabulary','valid',{})).status,400);
    await checkModelCompatibility(request,store,root+'/users/modelTest');
    const items=['a','b','c'].map(english=>({english,chinese:'释义'}));
    const inputs=[];
    let output;
    try {
      process.env.GEMINI_API_KEY=process.env.DEEPSEEK_API_KEY='simulated';
      globalThis.fetch=async(url,options)=>{
        assert.ok(['generativelanguage.googleapis.com','api.deepseek.com'].includes(new URL(url).hostname));
        inputs.push(JSON.parse(options.body));
        return Response.json(output);
      };
      const gemini=(parts,finishReason='STOP')=>({candidates:[{finishReason,content:{parts}}]});
      const deep=(data,finish_reason='stop')=>({choices:[{finish_reason,message:{content:JSON.stringify(data)}}]});
      output=gemini([{text:'## Chapter 1'},{text:'ignore',thought:true},{text:'turn off#关闭'}]);
      assert.deepEqual(await (await request('extractText','valid',image)).json(),{success:true,data:'## Chapter 1\nturn off#关闭'});
      assert.equal(inputs.at(-1).contents[0].parts[1].inlineData.data,image.base64Data);
      const pdf={...image,mimeType:'application/pdf',fileName:'book.pdf'};
      assert.equal((await request('extractText','valid',pdf)).status,200);
      assert.equal(inputs.at(-1).contents[0].parts[1].inlineData.mimeType,'application/pdf');
      for(const reply of [gemini([{text:'incomplete'}],'MAX_TOKENS'),gemini([])]){
        output=reply;
        assert.equal((await request('extractText','valid',image)).status,422);
      }
      output=gemini([{text:'[{"english":'},{text:'"b","chinese":"含义"}]'}]);
      assert.deepEqual((await (await request('translate','valid',{words:['b']})).json()).data,[{english:'b',chinese:'含义'}]);
      const valid={libraryName:'组',subsets:[{name:'甲',indices:[3,1]},{name:'乙',indices:[2]}]};
      output=deep(valid);
      assert.deepEqual((await (await request('analyzeStructure','valid',{items})).json()).data,valid);
      assert.deepEqual(JSON.parse(inputs.at(-1).messages[1].content),[[1,'a','释义'],[2,'b','释义'],[3,'c','释义']]);
      for(const reply of [deep(valid,'length'),deep({...valid,subsets:[{name:'甲',indices:[1,3,3]}]}),deep({...valid,subsets:[{name:'甲',indices:[1,3]}]})]){
        output=reply;
        assert.equal((await request('analyzeStructure','valid',{items})).status,422);
      }
      assert.equal((await request('analyzeStructure','valid',{items:Array(121).fill(items[0])})).status,400);
      output=deep([{original_word:'cat',distractors:['cot','cap','cut']}]);
      assert.deepEqual((await (await request('mcqOptionsDeepSeek','valid',{wordList:[{english:'cat'}],allQuizWords:['cat']})).json()).data[0].distractors,['cot','cap','cut']);
      assert.match(inputs.at(-1).messages[0].content,/English distractors/);
      output=gemini([{text:'[invalid'}]);
      assert.equal((await request('translate','valid',{words:['cat']})).status,422);
      assert.equal((await request('translate','valid',{words:[null]})).status,400);
      assert.equal(inputs.length,11);
    } finally {
      globalThis.fetch=localFetch;
      delete process.env.GEMINI_API_KEY;
      delete process.env.DEEPSEEK_API_KEY;
    }
    console.log('PASS 本机模拟 AI 多段识别、空响应、截断、翻译、按编号分组和备选模型英文选项');
  } finally {
    handler.closeAllConnections();
    await new Promise(resolve=>handler.close(resolve));
  }

  const p=path+'/profiles/p1',s=path+'/practiceSessions/s1';
  await store.doc(p).set({name:'原名'});
  const record={profileId:'p1',userId:'deviceA',profileName:'原名',sessionWords:[{english:'tea',wasCorrect:false}]};
  await deny(getDoc(doc(unknown,p)));
  await deny(getDocs(collection(b,path+'/profiles')));
  await allow(getDoc(doc(a,p)));
  await deny(setDoc(doc(a,path+'/profiles/direct'),{name:'路过',legacyNames:[]}));
  await deny(updateDoc(doc(a,p),{name:'新名',legacyNames:['原名']}));
  await manageProfile({db:store,uid:'deviceA',data:{space:'deviceA',kind:'rename',profileId:'p1',name:'新名',previousName:'原名'}});
  assert.deepEqual((await getDoc(doc(a,p))).data(),{name:'新名',legacyNames:['原名']});
  await deny(updateDoc(doc(a,p),{legacyNames:['别人']}));
  await allow(updateDoc(doc(a,p),{wrongArchivedAt:serverTimestamp()}));
  await allow(updateDoc(doc(a,p),{wrongArchivedAt:null}));
  await deny(deleteDoc(doc(a,p)));
  await allow(setDoc(doc(a,s),record));
  await deny(getDoc(doc(b,s)));
  await deny(setDoc(doc(b,s+'2'),{...record,userId:'deviceB'}));
  await deny(setDoc(doc(a,s+'3'),{...record,userId:'deviceB'}));
  await deny(setDoc(doc(a,s+'-legacy'),{profileName:'原名',userId:'deviceA',sessionWords:record.sessionWords}));
  await deny(updateDoc(doc(a,s),{score:42}));
  await deny(deleteDoc(doc(a,s)));
  assert.deepEqual((await getDoc(doc(a,s))).data(),record);
  const settings=doc(a,path+'/settings/preferences');
  await allow(setDoc(settings,{autoSpeak:true,updatedAt:serverTimestamp()}));
  await allow(updateDoc(settings,{autoSpeak:false}));
  await deny(updateDoc(settings,{currentUserProfile:'Other'}));
  console.log('PASS 私有档案隔离、原名保护、归档可还原、历史只读、偏好限制');

  {
    const edit=(space,body,uid=space)=>manageProfile({db:store,uid,data:{space,...body}});
    const first='createTogether', list=space=>store.collection(root+'/users/'+space+'/profiles');
    const competing=await Promise.allSettled([' Ａlice ','alice'].map(name=>edit(first,{kind:'create',name})));
    assert.deepEqual(competing.map(profileStatus).sort(),[200,409]);
    const [winner]=(await list(first).get()).docs;
    assert.equal((await list(first).get()).size,1);
    assert.deepEqual(winner.data().legacyNames,[]);
    assert.ok(winner.data().createdAt.toMillis()>0);
    const spare=await edit(first,{kind:'create',name:'备用'});
    await assert.rejects(edit(first,{kind:'create',name:'alice'},'outsider'),{status:403});
    await assert.rejects(edit(first,{kind:'create',name:'<b>注入</b>'}),{status:400});
    await deny(getDoc(doc(a,root+'/profileLocks/'+first)));
    await deny(setDoc(doc(dbFor(first),root+'/profileLocks/'+first),{revision:'bad'}));
    const renamed=await Promise.allSettled([[winner.id,winner.data().name],[spare.id,'备用']].map(([profileId,previousName])=>
      edit(first,{kind:'rename',profileId,previousName,name:'同一人'})));
    assert.deepEqual(renamed.map(profileStatus).sort(),[200,409]);
    const after=(await list(first).get()).docs;
    assert.equal(after.filter(r=>r.data().name==='同一人').length,1);
    const kept=after.find(r=>r.data().name!=='同一人');
    await assert.rejects(edit(first,{kind:'rename',profileId:kept.id,previousName:'过时',name:'不得覆盖'}),{status:409});
    await kept.ref.update({archivedAt:new Date()});
    await assert.rejects(edit(first,{kind:'create',name:kept.data().name}),{status:409});
    assert.equal((await kept.ref.get()).data().name,kept.data().name);
    console.log('PASS 空名册并发新建、同时改名只成功一次，拒绝越权、旧名称与归档重名');

    const source='copySource',space='copyTarget';
    const copies=[{id:'a',name:'学员甲',archived:false},{id:'b',name:'学员乙',archived:true}];
    for(const row of copies)await list(source).doc(row.id).create({name:row.name,legacyNames:['旧名'],createdAt:new Date(0),
      archivedAt:row.archived?new Date(1):null,wrongArchivedAt:new Date(2)});
    const copy=()=>edit(space,{kind:'copy',profiles:copies},source);
    await assert.rejects(copy(),{status:403});
    await store.doc(root+'/syncGroups/'+space+'/members/'+source).create({revokedAt:null});
    const conflicting=list(space).doc('original');
    await conflicting.create({name:'学员乙'});
    await assert.rejects(copy(),{status:409});
    assert.deepEqual((await list(space).get()).docs.map(d=>[d.id,d.data()]),[['original',{name:'学员乙'}]]);
    await conflicting.update({name:'其他学员'});
    assert.deepEqual(await copy(),{ids:['a','b']});
    for(const row of copies){
      const original=(await list(source).doc(row.id).get()).data();
      assert.deepEqual(original.legacyNames,['旧名']);
      assert.deepEqual((await list(space).doc(row.id).get()).data(),{...original,legacyNames:[]});
    }
    await assert.rejects(copy(),{status:409});
    assert.equal((await list(space).get()).size,3);
    console.log('PASS 跨空间复制只取本人原件，批内重名整批不写，授权后按原编号及归档时间复制');
  }

  const join=(uid,code,opts={},now=0,action='syncAccess')=>syncAccess({db:store,auth,uid,action,data:{code,...opts},now});
  const space=root+'/users/family';
  const memberPath=root+'/syncGroups/family/members/deviceB';
  await deny(setDoc(doc(b,memberPath),{joinedAt:new Date()}));
  await assert.rejects(join('deviceB','deviceA',{create:true}),{status:403});
  await store.doc(root+'/users/quiet/profiles/p1').set({name:'仍未练习'});
  assert.equal((await join('deviceB','quiet',{create:true})).status,'pair');
  await deny(getDoc(doc(b,root+'/users/quiet/profiles/p1')));
  await store.doc(space+'/profiles/p1').set({name:'原名'});
  await store.doc(space+'/practiceSessions/original').set(record);
  assert.equal((await join('deviceB','family',{create:true})).status,'pair');
  await deny(getDoc(doc(b,space+'/profiles/p1')));
  await assert.rejects(join('deviceB','family',{},0,'syncInvite'),{status:403});
  assert.equal((await join('deviceA','family')).status,'ok');
  await allow(getDoc(doc(a,space+'/profiles/p1')));
  const {invite}=await join('deviceA','family',{},0,'syncInvite');
  await assert.rejects(join('deviceB','family',{invite},600001),{status:403});
  await assert.rejects(join('deviceB','family',{invite:'wrong'}),{status:403});
  assert.equal((await join('deviceB','family',{invite})).status,'ok');
  await assert.rejects(join('deviceC','family',{invite}),{status:403});
  await deny(getDoc(doc(b,root+'/syncGroups/family')));
  await allow(getDoc(doc(b,space+'/profiles/p1')));
  await allow(setDoc(doc(b,space+'/practiceSessions/b'),{...record,userId:'deviceB'}));
  await deny(deleteDoc(doc(b,space+'/practiceSessions/original')));
  assert.deepEqual((await getDoc(doc(b,space+'/practiceSessions/original'))).data(),record);
  assert.equal((await join('deviceC','newfamily')).status,'new');
  assert.equal((await join('deviceC','newfamily',{create:true})).status,'ok');
  assert.equal((await join('deviceD','newfamily',{create:true})).status,'pair');
  console.log('PASS 旧设备、首次建组、新设备准入、过期及重复配对、禁止自行授权');

  {
    // 新空间按创建者管理。老空间没有可核实的创建者，不能把权限授给先登录的人。
    const device=(uid,action,data={},code='newfamily')=>join(uid,code,data,1,action);
    const secret=(await device('deviceC','syncInvite')).invite;
    assert.equal((await device('deviceD','syncAccess',{invite:secret})).canInvite,false);
    await device('deviceD','syncLabel',{label:'测试平板'});
    const devices=await device('deviceC','syncDevices');
    assert.deepEqual(devices.devices.map(d=>[d.id,d.self,d.owner,d.label,d.joinedAt]),[
      ['deviceC',true,true,null,0],['deviceD',false,false,'测试平板',1]]);
    assert.deepEqual((await device('deviceD','syncDevices')).devices.map(d=>d.id),['deviceD']);
    await assert.rejects(device('deviceD','syncInvite'),{status:403});
    await assert.rejects(device('deviceD','syncRevoke',{deviceId:'deviceC'}),{status:403});
    await assert.rejects(device('deviceC','syncRevoke',{deviceId:'deviceC'}),{status:403});
    const authorized=dbFor('deviceD'), protectedSpace=root+'/users/newfamily';
    const profileDoc=protectedSpace+'/profiles/study', practiceDoc=protectedSpace+'/practiceSessions/prior';
    const deviceRecord={...record,userId:'deviceD',profileId:'study'};
    await store.doc(profileDoc).create({name:'学员'});
    await allow(setDoc(doc(authorized,practiceDoc),deviceRecord));
    await allow(getDoc(doc(authorized,root+'/syncGroups/newfamily/members/deviceD')));
    await deny(getDoc(doc(authorized,root+'/syncGroups/newfamily/members/deviceC')));
    const unused=(await device('deviceC','syncInvite')).invite;
    await device('deviceC','syncRevoke',{deviceId:'deviceD'});
    await deny(client.getDocFromServer(doc(authorized,practiceDoc)));
    await deny(setDoc(doc(authorized,practiceDoc+'2'),deviceRecord));
    await deny(updateDoc(doc(authorized,profileDoc),{name:'无效'}));
    await deny(updateDoc(doc(authorized,root+'/syncGroups/newfamily/members/deviceD'),{revokedAt:null}));
    await assert.rejects(device('deviceD','syncDevices'),{status:403});
    await assert.rejects(device('deviceD','syncAccess',{invite:unused}),{status:403});
    assert.deepEqual(await join('deviceD','newfamily',{create:true}),{status:'pair',revoked:true});
    assert.deepEqual((await store.doc(practiceDoc).get()).data(),deviceRecord);
    const {archiveProfile}=require('./access.js');
    const archive=(uid,profileId,restore=false)=>archiveProfile({db:store,uid,data:{space:'newfamily',profileId,restore}});
    await assert.rejects(archive('deviceD','study'),{status:403});
    const fresh=(await device('deviceC','syncInvite')).invite;
    assert.equal((await device('deviceD','syncAccess',{invite:fresh})).status,'ok');
    await allow(client.getDocFromServer(doc(authorized,practiceDoc)));
    console.log('PASS 创建者设备列表、命名、撤销与重新配对，撤销后历史不能恢复权限，原始练习逐字段不变');

    assert.deepEqual((await device('deviceA','syncDevices',{},'family')).devices.map(d=>[d.id,d.owner]),[['deviceA',false]]);
    await assert.rejects(device('deviceA','syncRevoke',{deviceId:'deviceB'},'family'),{status:403});
    await device('deviceB','syncRevoke',{deviceId:'deviceB'},'family');
    assert.deepEqual(await join('deviceB','family'),{status:'pair',revoked:true});
    await assert.rejects(device('deviceA','syncRevoke',{deviceId:'deviceA'},'family'),{status:409});
    assert.deepEqual((await store.doc(space+'/practiceSessions/original').get()).data(),record);
    console.log('PASS 旧空间无默认管理员，只允许撤销本机，保留最后一台有效设备');

    await store.doc(protectedSpace+'/profiles/other').create({name:'同学'});
    await deny(updateDoc(doc(authorized,profileDoc),{archivedAt:serverTimestamp()}));
    const results=await Promise.allSettled([archive('deviceC','study'),archive('deviceD','other')]);
    assert.deepEqual(results.map(r=>r.status==='fulfilled'?r.value.archived:r.reason.status).sort(),[409,true]);
    const archivedRows=(await store.collection(protectedSpace+'/profiles').get()).docs;
    const archived=archivedRows.filter(d=>d.data().archivedAt);
    assert.equal(archived.length,1);
    assert.equal(archivedRows.filter(d=>!d.data().archivedAt).length+archived.length,2);
    await archive('deviceC',archived[0].id,true);
    assert.deepEqual((await store.collection(protectedSpace+'/profiles').get()).docs.filter(d=>!d.data().archivedAt).map(d=>d.id),['other','study']);
    assert.deepEqual((await store.doc(practiceDoc).get()).data(),deviceRecord);
    console.log('PASS 两端并发归档仍有一个有效档案，恢复后两档案齐全，原始学习记录不变');
  }

  const lib=pub+'/wordLibraries/l',subset=pub+'/wordSubsets/t',word=pub+'/libraryWords/w';
  await allow(setDoc(doc(a,lib),{userId:'deviceA',name:'A'}));
  await allow(setDoc(doc(a,subset),{userId:'deviceA',libraryId:'l',name:'T'}));
  await allow(setDoc(doc(a,word),{userId:'deviceA',libraryId:'l',subsetId:'t',english:'cat',chinese:'猫'}));
  await allow(getDoc(doc(b,word)));
  await deny(updateDoc(doc(b,word),{english:'dog'}));
  const librarian=env.authenticatedContext('teacher',{libraryAdmin:true}).firestore();
  await allow(updateDoc(doc(librarian,lib),{name:'管理员改名'}));
  await deny(getDoc(doc(librarian,p)));
  await deny(deleteDoc(doc(b,lib)));
  await allow(updateDoc(doc(b,lib),{name:'共同教材'}));
  await allow(updateDoc(doc(b,subset),{name:'共同单元'}));
  await allow(setDoc(doc(b,subset+'2'),{userId:'deviceB',libraryId:'l',name:'Q'}));
  await deny(setDoc(doc(b,subset+'3'),{userId:'deviceA',libraryId:'l',name:'Q'}));
  await deny(setDoc(doc(b,subset+'3'),{userId:'deviceB',libraryId:'missing',name:'Q'}));
  await deny(setDoc(doc(b,subset+'3'),{userId:'deviceB',libraryId:'l',name:'Q',removedCount:2}));
  await deny(updateDoc(doc(b,subset),{libraryId:'missing'}));
  for(const location of [lib,subset]){
    await deny(updateDoc(doc(unknown,location),{name:'无登录'}));
    await deny(updateDoc(doc(b,location),{userId:'deviceB'}));
    await deny(updateDoc(doc(b,location),{archivedAt:serverTimestamp()}));
    await deny(updateDoc(doc(b,location),{name:'   '}));
    await deny(updateDoc(doc(b,location),{name:'A'.repeat(121)}));
    assert.equal((await getDoc(doc(b,location))).data().userId,'deviceA');
  }
  console.log('PASS 跨账号公共词库和子集改名、新建子集，拒绝未登录、伪造归属和直接归档');
  await deny(updateDoc(doc(a,word),{chinese:'旧页面覆盖'}));
  await deny(updateDoc(doc(a,word),{normalizedFrom:'dog',english:'Dog'}));
  await deny(deleteDoc(doc(a,lib)));
  await deny(deleteDoc(doc(a,subset)));
  await deny(deleteDoc(doc(a,word)));
  await deny(updateDoc(doc(a,lib),{archivedAt:serverTimestamp()}));
  await deny(updateDoc(doc(a,word),{userId:'deviceB'}));
  const board=doc(a,pub+'/typingScores/top10');
  await deny(setDoc(board,{scores:[]}));
  await recordTypingScore(store,{score:4,user:'A'});
  await recordTypingScore(store,{score:3,user:'B'});
  assert.deepEqual((await getDoc(board)).data().scores.map(s=>s.score),[3,4]);
  await assert.rejects(recordTypingScore(store,{score:-1,user:'X'}),{status:400});
  await checkQuota(store,'deviceB','syncAccess');
  await deny(getDoc(doc(b,root+'/limits/deviceB-sync')));
  console.log('PASS 共享词库读写分离、排行榜事务、服务端限额隔离');

  const {importVocabulary}=require('./import-vocabulary.js');
  const submit=(data,uid='deviceA')=>importVocabulary({db:store,uid,data});
  const existing=(await store.doc(word).get()).data();
  const append={kind:'append',requestId:randomUUID(),libraryId:'l',subsetId:'t',
      words:[{english:'CAT',chinese:'内容冲突'},{english:'dog',chinese:'狗'}]};
  await assert.rejects(submit(append,''),{status:401});
  await assert.rejects(submit({...append,libraryId:'absent'}),{status:409});
  const applied=await submit(append);
  assert.deepEqual(applied,{libraryId:'l',added:1,skipped:1,conflicts:['CAT'],subsets:1});
  assert.deepEqual(await submit(append),applied);
  assert.deepEqual(await submit(append,'deviceB'),{...applied,added:0,skipped:2});
  const sharedAppend={...append,requestId:randomUUID(),subsetId:'t2',words:[{english:'moon',chinese:'月亮'}]};
  assert.equal((await submit(sharedAppend,'deviceB')).added,1);
  await assert.rejects(submit({...append,words:[append.words[1]]}),{status:409});
  assert.equal((await submit({...append,requestId:randomUUID()},'teacher')).added,0);
  assert.deepEqual((await store.doc(word).get()).data(),existing);
  const receipt=doc(a,root+'/importReceipts/deviceA-'+append.requestId);
  await deny(getDoc(receipt));
  await deny(setDoc(receipt,{digest:'fake'}));
  const subsetWords=await store.collection(pub+'/libraryWords').where('subsetId','==','t').get();
  assert.deepEqual(subsetWords.docs.map(d=>d.data().english).sort(),['cat','dog']);
  console.log('PASS 追加只写新词、冲突保留、权限和目标校验、重复请求回执与客户端隔离');

  const many=Array.from({length:505},(_,i)=>({english:'token'+i,chinese:'词义'+i}));
  const batchPlan={kind:'create',requestId:randomUUID(),libraryName:'多单元',subsets:[
      {name:'甲',words:many.slice(0,1)},{name:'乙',words:many.slice(1)}
  ]};
  const beforeCount=async()=>Promise.all(['wordLibraries','wordSubsets','libraryWords'].map(async name=>(await store.collection(pub+'/'+name).get()).size));
  const baseline=await beforeCount();
  for(const words of [[many[1],many[1]],[{english:'empty',chinese:null}],Array.from({length:2001},(_,i)=>({...many[0],english:'w'+i}))]){
    await assert.rejects(submit({...batchPlan,subsets:[batchPlan.subsets[0],{name:'丙',words}]}),{status:400});
    assert.deepEqual(await beforeCount(),baseline);
  }
  const forcedFailure={collection:name=>store.collection(name),runTransaction:callback=>store.runTransaction(async tx=>{
    await callback(tx);
    throw Error('模拟提交前中断');
  })};
  await assert.rejects(importVocabulary({db:forcedFailure,auth,uid:'deviceA',data:batchPlan}),/模拟提交前中断/);
  assert.deepEqual(await beforeCount(),baseline);
  const created=await submit(batchPlan);
  assert.deepEqual(await submit(batchPlan),created);
  assert.deepEqual([created.added,created.skipped,created.subsets],[505,0,2]);
  await assert.rejects(submit({...batchPlan,requestId:randomUUID()}),{status:409});
  const imported=async name=>(await store.collection(pub+'/'+name).where('libraryId','==',created.libraryId).get()).docs;
  const groups=await imported('wordSubsets'), all=await imported('libraryWords');
  assert.equal(groups.length,2);
  assert.equal(all.length,505);
  for(const g of batchPlan.subsets){
    const matches=groups.filter(d=>d.data().name===g.name);
    assert.equal(matches.length,1);
    const unit=all.filter(d=>d.data().subsetId===matches[0].id).map(d=>d.data());
    assert.deepEqual(unit.map(w=>[w.english,w.chinese,w.userId]).sort(),g.words.map(w=>[w.english,w.chinese,'deviceA']).sort());
  }
  assert.deepEqual((await store.doc(s).get()).data(),record);
  console.log('PASS 505 词原子导入、异常中断回滚、拒绝超限和重复、跨单元逐词核对及原学习记录复核');

  const full=Array.from({length:150},(_,i)=>({name:'上限'+i,words:[]}));
  for(let i=0;i<2000;i++)full[i%full.length].words.push({english:'term'+i,chinese:'释义'+i});
  const maxPlan={kind:'create',requestId:randomUUID(),libraryName:'导入上限',subsets:full};
  await assert.rejects(submit({...maxPlan,subsets:[...full,{name:'多余',words:many.slice(0,1)}]}),{status:400});
  const maxImport=await submit(maxPlan);
  assert.deepEqual([maxImport.subsets,maxImport.added,maxImport.skipped],[150,2000,0]);
  const maxDocs=async name=>(await store.collection(pub+'/'+name).where('libraryId','==',maxImport.libraryId).get()).docs;
  const maxUnits=await maxDocs('wordSubsets'),maxWords=await maxDocs('libraryWords');
  const maxNames=new Map(maxUnits.map(u=>[u.id,u.data().name]));
  assert.deepEqual([maxNames.size,maxWords.length],[150,2000]);
  const expected=full.flatMap(g=>g.words.map(w=>[g.name,w.english,w.chinese]));
  const actual=maxWords.map(d=>d.data()).map(w=>[maxNames.get(w.subsetId),w.english,w.chinese]);
  assert.deepEqual(actual.sort(),expected.sort());
  assert.deepEqual((await store.doc(s).get()).data(),record);
  console.log('PASS 导入上限 150 单元 2000 词按单元、英文和释义逐项比对，超出单元上限拒绝提交');
  const {manageVocabulary}=require('./import-vocabulary.js');
  const manage=(data,uid='deviceA')=>manageVocabulary({db:store,uid,data});
  await assert.rejects(manage({...sharedAppend,kind:'restoreWords'},null),{status:401});
  const moon=(await store.collection(pub+'/libraryWords').where('subsetId','==','t2').get()).docs[0];
  const corrected=await manage({kind:'replace',libraryId:'l',subsetId:'t2',confirmedCount:0,
    baseline:[[moon.id,'moon','月亮']],words:[{english:'Moon',chinese:'月亮'}]},'deviceC');
  assert.deepEqual(corrected.after,[{id:moon.id,english:'Moon',chinese:'月亮'}]);
  assert.deepEqual((await moon.ref.get()).data(),{...moon.data(),english:'Moon'});
  {
    const refs=['first','second','legacy'].map(id=>store.doc(pub+'/libraryWords/'+id));
    const rows=[['bank','银行'],['bank','河岸'],['book（名词）','书']];
    const words=rows.map(([english,chinese])=>({english,chinese}));
    for(const [i,ref] of refs.entries())await ref.create({...words[i],userId:'deviceA',libraryId:'l',subsetId:'old'});
    await store.doc(pub+'/wordSubsets/old').create({name:'旧词条',libraryId:'l',userId:'deviceA'});
    const original=await Promise.all(refs.map(async ref=>(await ref.get()).data()));
    const change={libraryId:'l',subsetId:'old',kind:'replace',baseline:rows.map((r,i)=>[refs[i].id,...r]),confirmedCount:0,words};
    await assert.rejects(manage({...change,words:[...words,words[0]]},'deviceB'),{status:400});
    await assert.rejects(manage({...change,words:[...words,{english:'cat（新）',chinese:'猫'}]},'deviceB'),{status:400});
    await assert.rejects(manage({...change,baseline:[change.baseline[0],change.baseline[0],change.baseline[2]]},'deviceB'),{status:409});
    const removal={...change,words:words.slice(1)};
    await assert.rejects(manage(removal,'deviceB'),{status:409});
    assert.deepEqual(await Promise.all(refs.map(async ref=>(await ref.get()).data())),original);
    const saved=await manage({...removal,confirmedCount:1},'deviceB');
    assert.deepEqual(saved.after,[{id:'second',...words[1]},{id:'legacy',...words[2]}]);
    assert.ok((await refs[0].get()).data().removedAt);
    const restored=await manage({kind:'restoreWords',libraryId:'l',subsetId:'old'},'deviceC');
    assert.deepEqual([restored.added,restored.skipped],[1,0]);
    assert.deepEqual(await Promise.all(refs.map(async ref=>(await ref.get()).data())),[{...original[0],removedAt:null},...original.slice(1)]);
    assert.equal((await manage({...change,words:[],confirmedCount:3},'deviceB')).deleted,3);
    assert.equal((await manage({kind:'restoreWords',libraryId:'l',subsetId:'old'},'deviceC')).added,3);
    assert.deepEqual(await Promise.all(refs.map(async ref=>(await ref.get()).data())),original.map(w=>({...w,removedAt:null})));
    console.log('PASS 旧单元保留中文注释、同词多义原 ID，单条与整组移除后可恢复，拒绝新重名及异常词头');
  }
  await store.doc(pub+'/wordSubsets/punctuation-test').create({name:'标点',libraryId:'l',userId:'deviceA'});
  const normalized=pub+'/libraryWords/normalize';
  await store.doc(normalized).create({userId:'deviceA',libraryId:'l',subsetId:'punctuation-test',english:'That’s',removedAt:null});
  await allow(updateDoc(doc(a,normalized),{english:"That's",normalizedFrom:'That’s'}));
  await deny(updateDoc(doc(a,normalized),{english:"That",normalizedFrom:'That’s'}));
  assert.equal((await store.doc(normalized).get()).data().english,"That's");
  await store.doc(normalized).update({removedAt:new Date()});
  await deny(updateDoc(doc(a,normalized),{english:"That",normalizedFrom:"That's"}));
  console.log('PASS 只按原词修正标点，拒绝过期提交和修改已移除词条');
  const privatePlan={kind:'create',scope:'private',requestId:randomUUID(),libraryName:'私有教材',
    subsets:[{name:'甲',words:[{english:'tea',chinese:'茶'},{english:'coffee',chinese:'咖啡'}]}]};
  const importedPrivate=await submit(privatePlan);
  const home=root+'/privateData/deviceA',privateLib=home+'/wordLibraries/'+importedPrivate.libraryId;
  const privateUnit=(await store.collection(home+'/wordSubsets').get()).docs[0];
  const privateRows=async()=>(await store.collection(home+'/libraryWords').get()).docs;
  assert.deepEqual((await privateRows()).map(d=>[d.data().english,d.data().chinese]).sort(),[['coffee','咖啡'],['tea','茶']]);
  assert.equal((await store.doc(pub+'/wordLibraries/'+importedPrivate.libraryId).get()).exists,false);
  assert.deepEqual(await submit(privatePlan),importedPrivate);
  await assert.rejects(submit({...privatePlan,scope:'public'}),{status:409});
  await assert.rejects(submit({...privatePlan,scope:'unexpected'}),{status:400});
  for(const ref of [privateLib,privateUnit.ref.path,...(await privateRows()).map(d=>d.ref.path)]){
    await allow(getDoc(doc(a,ref)));
    await deny(getDoc(doc(b,ref)));
    await deny(getDoc(doc(librarian,ref)));
    await deny(deleteDoc(doc(a,ref)));
  }
  await deny(getDocs(collection(b,home+'/libraryWords')));
  const targetUnit={scope:'private',libraryId:importedPrivate.libraryId,subsetId:privateUnit.id};
  await assert.rejects(manage({...targetUnit,kind:'subset',archive:true,name:'甲'},'teacher'),{status:409});
  await assert.rejects(submit({...append,...targetUnit,requestId:randomUUID()},'deviceB'),{status:409});
  console.log('PASS 私有词库、单元、词条与回执隔离，其他身份和公共管理员均不能读写');

  const unitBefore=await privateRows();
  const snapshot=unitBefore.map(d=>[d.id,d.data().english,d.data().chinese]);
  const replacePrivate={...targetUnit,kind:'replace',baseline:snapshot,confirmedCount:1,words:[{english:'tea',chinese:'茶叶'}]};
  await assert.rejects(manage({...replacePrivate,confirmedCount:0}),{status:409});
  assert.deepEqual((await privateRows()).map(d=>d.data()),unitBefore.map(d=>d.data()));
  const removed=await manage(replacePrivate);
  assert.deepEqual([removed.updated,removed.deleted,removed.after.length],[1,1,1]);
  const archivedWord=(await privateRows()).find(d=>d.data().removedAt);
  assert.deepEqual([archivedWord.id,archivedWord.data().chinese],[unitBefore.find(d=>d.data().english==='coffee').id,'咖啡']);
  assert.equal((await manage({...targetUnit,kind:'restoreWords'})).added,1);
  assert.deepEqual((await privateRows()).filter(d=>!d.data().removedAt).map(d=>d.id),unitBefore.map(d=>d.id));
  await manage({...replacePrivate,baseline:snapshot.map(([id,en,zh])=>[id,en,en==='tea'?'茶叶':zh])});
  await submit({...targetUnit,kind:'append',requestId:randomUUID(),words:[{english:'COFFEE',chinese:'咖啡饮品'}]});
  assert.deepEqual(await manage({...targetUnit,kind:'restoreWords'}),{added:0,updated:0,deleted:0,skipped:1});
  const restoredRows=await privateRows();
  assert.deepEqual(restoredRows.map(d=>[d.data().english,d.data().chinese,!!d.data().removedAt]).sort(),
    [['COFFEE','咖啡饮品',false],['coffee','咖啡',true],['tea','茶叶',false]]);
  assert.equal(restoredRows.length,1+2);
  console.log('PASS 未确认移除整笔不写，单词可按原 ID 恢复，重名冲突时保留两个版本');

  const activeRows=await store.collection(pub+'/libraryWords').where('subsetId','==','t').get();
  const change={kind:'replace',libraryId:'l',subsetId:'t',confirmedCount:0,
    baseline:activeRows.docs.map(d=>[d.id,d.data().english,d.data().chinese]),
    words:[{english:'cat',chinese:'猫咪'},{english:'dog',chinese:'狗'}]};
  const race=await Promise.allSettled([manage(change,'deviceB'),manage({...change,words:[{english:'cat',chinese:'小猫'},change.words[1]]},'teacher')]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.deepEqual(race.filter(r=>r.status==='rejected').map(r=>r.reason.status),[409]);
  const winning=race.find(r=>r.status==='fulfilled').value.after;
  const actualRows=(await store.collection(pub+'/libraryWords').where('subsetId','==','t').get()).docs;
  assert.deepEqual(actualRows.map(d=>[d.id,d.data().english,d.data().chinese]).sort(),winning.map(w=>[w.id,w.english,w.chinese]).sort());
  await assert.rejects(manage(change),{status:409});
  assert.deepEqual((await store.doc(s).get()).data(),record);
  console.log('PASS 同一词表两端并发保存仅一方提交，过期草稿不能覆盖，学习原件不变');
  // 只在回环模拟器中恢复，使用新根目录，避免真实授权和数据变动。
  {
    assert.equal(store.projectId,'demo-vocab-local');
    assert.match(process.env.FIRESTORE_EMULATOR_HOST,/^127\.0\.0\.1:\d+$/);
    const {Timestamp}=require('firebase-admin/firestore');
    const invitation=await join('deviceC','newfamily',{},10,'syncInvite');
    assert.ok(invitation.invite);
    const locations=[
      'syncGroups/newfamily','syncGroups/newfamily/members/deviceC','syncGroups/newfamily/members/deviceD',
      'syncGroups/family','syncGroups/family/members/deviceA','syncGroups/family/members/deviceB',
      'users/newfamily/profiles/study','users/newfamily/profiles/other','users/newfamily/practiceSessions/prior',
      'users/deviceA/settings/preferences',
      'public/data/wordLibraries/l','public/data/wordSubsets/t',...actualRows.map(d=>'public/data/libraryWords/'+d.id),
      'privateData/deviceA/wordLibraries/'+importedPrivate.libraryId,'privateData/deviceA/wordSubsets/'+privateUnit.id,
      ...restoredRows.map(d=>'privateData/deviceA/libraryWords/'+d.id),
      ...[privatePlan,append].map(plan=>'importReceipts/deviceA-'+plan.requestId)
    ];
    assert.equal(new Set(locations).size,locations.length);
    const copyRoot='artifacts/isolated-local-restore';
    const read=async base=>(await store.getAll(...locations.map(p=>store.doc(base+'/'+p))))
      .map(d=>[d.ref.path.slice(base.length+1),d.exists?d.data():null]).sort(([a],[b])=>a.localeCompare(b));
    const original=await read(root);
    assert.deepEqual(original.filter(([,data])=>data===null),[]);
    assert.equal(original.length,locations.length);
    assert.ok(original.find(([p])=>p==='syncGroups/family/members/deviceB')[1].revokedAt);
    assert.equal((await read(copyRoot)).filter(([,data])=>data!==null).length,0);
    const decoded=JSON.parse(JSON.stringify(original),(_,v)=>v && Number.isInteger(v._seconds) &&
      Number.isInteger(v._nanoseconds) && Object.keys(v).length===2?new Timestamp(v._seconds,v._nanoseconds):v);
    assert.deepEqual(decoded,original);
    const batch=store.batch();
    for(const [p,data] of decoded)batch.create(store.doc(copyRoot+'/'+p),data);
    await batch.commit();
    assert.deepEqual(await read(copyRoot),original);
    assert.deepEqual(await read(root),original);
    await deny(getDoc(doc(a,copyRoot+'/syncGroups/newfamily')));
    const counts=['syncGroups','users','public','privateData','importReceipts'].map(type=>original.filter(([p])=>p.split('/')[0]===type).length);
    assert.deepEqual(counts,[6,4,4,5,2]);
    assert.equal(counts.reduce((a,b)=>a+b,0),original.length);
    console.log('PASS 隔离恢复授权与配对、学习、公共词库、私有词库、导入回执共 '+original.length+' 份文档，逐路径和字段核对，不激活副本权限');
  }


  // 将真实页面的存取逻辑接到本机模拟器。仅身份验证、外部服务及浏览器媒体是替身。
  const owner='parent',device=dbFor(owner), personal=root+'/users/'+owner,shared=root+'/users/shared';
  const sourceDoc=store.doc(personal+'/practiceSessions/old');
  const {id,...old}=session('old','小明',false);
  await store.doc(personal+'/profiles/student').set({name:'小明'});
  await sourceDoc.set({...old,userId:owner});
  const original=(await sourceDoc.get()).data();
  const cleanups=[];
  // JSDOM 与 Node 分属两个 JS 环境，SDK 要求对象和数组来自同一环境。
  // 只转换这两种容器，Date、Timestamp 和 serverTimestamp 哨兵保持原样。
  const toSdk=value=>{
    if (Array.isArray(value)) return Array.from(value,toSdk);
    if (value && value.constructor?.name==='Object') {
      return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,toSdk(item)]));
    }
    return value;
  };
  const {init,run,el}=page({after:f=>cleanups.push(f)},null,{
    ...client,Date,initializeFirestore:()=>device,persistentLocalCache:()=>{},persistentMultipleTabManager:()=>{},
    addDoc:(ref,row)=>client.addDoc(ref,toSdk(row)),updateDoc:(ref,row)=>client.updateDoc(ref,toSdk(row)),
    setDoc:(ref,row,opts)=>client.setDoc(ref,toSdk(row),opts),
    runTransaction:(db,fn)=>client.runTransaction(db,tx=>fn({
      get:ref=>tx.get(ref),set:(ref,row)=>tx.set(ref,toSdk(row))
    })),
    writeBatch:db=>{
      const batch=client.writeBatch(db);
      return {set:(ref,row)=>batch.set(ref,toSdk(row)),commit:()=>batch.commit()};
    },
    fetch:async(_url,options)=>{
      const {action,data}=JSON.parse(options.body);
      assert.ok(['syncAccess','manageProfile'].includes(action));
      const result=await (action==='manageProfile'?manageProfile:syncAccess)({db:store,auth,uid:owner,action,data});
      return {ok:true,json:async()=>({success:true,data:result})};
    }
  });
  const until=async condition=>{
    for(let i=0;i<120;i++){if(run(condition))return;await pause(25)}
    assert.fail('页面未达到预期状态 '+condition);
  };
  try {
    await init(owner);
    assert.equal(run('currentWrongSessions()[0].id'),'old');
    await run("connectSpace('shared',{create:true})");
    assert.equal(run('syncCode'),'shared');
    await run("migrateDataToSyncCode(getUserDataPath(),userId)");
    const records=store.collection(shared+'/practiceSessions');
    assert.deepEqual((await records.get()).docs.map(d=>d.id),['old']);
    assert.deepEqual((await records.doc('old').get()).data(),{...original,profileId:'student'});
    run('switchHubSegment("wrong");setWrongArchive(false)');
    await el('confirm-wrong-archive').onclick({currentTarget:el('confirm-wrong-archive')});
    await until('currentWrongSessions().length===0 && activeProfile()?.wrongArchivedAt');
    assert.match(el('message-dialog-text').textContent,/错题已归档，练习记录已保留/);
    el('message-dialog-close-button').click();
    assert.equal(run('analyzeLearningData().totalWords'),1);
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','spelling')");
    await run("englishInput.value='wrong';checkAnswer()");
    await run('showCompletionScreen()');
    await until('currentWrongSessions().length===1');
    const rows=(await records.get()).docs;
    assert.equal(rows.length,2);
    const created=rows.find(d=>d.id!=='old').data();
    assert.equal(created.profileId,'student');
    assert.equal(created.score,0);
    assert.equal(created.sessionWords[0].wasCorrect,false);
    assert.ok(created.savedAt.toMillis()>0);
    run('setWrongArchive(true)');
    await el('confirm-wrong-archive').onclick({currentTarget:el('confirm-wrong-archive')});
    await until('currentWrongSessions().length===2');
    assert.match(el('message-dialog-text').textContent,/错题已恢复，练习记录已保留/);
    el('message-dialog-close-button').click();
    assert.deepEqual((await sourceDoc.get()).data(),original);
    assert.deepEqual((await records.doc('old').get()).data(),{...original,profileId:'student'});
    console.log('PASS 页面与模拟器联测，旧记录合并两次仅一份，归档后新增错题可见，恢复后逐字段核对原始记录');
    // 目标映射只允许本人新建，其他成员也不能读取、修改或移除。
    const binding=space+'/mergeOwners/deviceA/profiles/p1';
    await allow(setDoc(doc(a,binding),{targetId:'p1'}));
    await deny(getDoc(doc(b,binding)));
    await deny(setDoc(doc(b,binding),{targetId:'p1'}));
    await deny(updateDoc(doc(a,binding),{targetId:'next'}));
    await deny(deleteDoc(doc(a,binding)));
    await deny(setDoc(doc(a,space+'/mergeOwners/deviceA/profiles/missing'),{targetId:'p1'}));
    assert.deepEqual((await store.doc(binding).get()).data(),{targetId:'p1'});
    console.log('PASS 档案映射仅本人可建可读，缺少来源、修改和删除被拒绝');

    const legacyTarget=root+'/users/legacyCopy';
    const destination=store.collection(legacyTarget+'/practiceSessions');
    const profiles=store.collection(legacyTarget+'/profiles');
    await store.doc(root+'/syncGroups/legacyCopy/members/'+owner).set({joinedAt:new Date()});
    await profiles.doc('renamed').create({name:'小明的新名',legacyNames:['小明']});
    await profiles.doc('new').create({name:'小明',legacyNames:[]});
    await destination.doc('randomID').create(original);
    const migrate=()=>run("migrateDataToSyncCode('"+legacyTarget+"',userId)");
    await migrate();
    assert.deepEqual((await destination.get()).docs.map(s=>s.id),['randomID']);
    const mapping=store.doc(legacyTarget+'/mergeOwners/'+owner+'/profiles/student');
    assert.deepEqual((await mapping.get()).data(),{targetId:'renamed'});
    await profiles.doc('renamed').update({name:'再次改名'});
    const another={...old,userId:owner,profileId:'student',startTime:new Date(777),endTime:new Date(888)};
    await store.doc(personal+'/practiceSessions/another').create(another);
    await migrate();await migrate();
    assert.deepEqual((await destination.get()).docs.map(s=>[s.id,s.data().profileId??null]),[['another','renamed'],['randomID',null]]);
    assert.deepEqual((await destination.doc('randomID').get()).data(),original);
    assert.deepEqual((await sourceDoc.get()).data(),original);
    console.log('PASS 旧随机副本改名并复用旧名后再合并，保留原件，新场次只归原档案');

    // 创建一个空缓存的独立客户端。授权请求成功，但 Firestore 只能读到缓存。
    const offline=dbFor(owner);
    await getDoc(doc(offline,personal+'/profiles/student'));
    await getDoc(doc(offline,legacyTarget+'/profiles/new'));
    await client.disableNetwork(offline);
    const cold=await getDocs(collection(offline,personal+'/practiceSessions'));
    assert.equal(cold.metadata.fromCache,true);assert.equal(cold.size,0);
    const beforeCold=(await destination.get()).docs.map(d=>[d.id,d.data()]);
    const shadow=page({after:f=>cleanups.push(f)},null,{
      ...client,Date,initializeFirestore:()=>offline,persistentLocalCache:()=>{},persistentMultipleTabManager:()=>{},
      fetch:async()=>({ok:true,json:async()=>({success:true,data:{status:'ok'}})})
    });
    await shadow.init(owner);
    await shadow.run("connectSpace('legacyCopy')");
    shadow.el('join-merge').click();
    for(let i=0;i<150&&shadow.run('switchingSpace');i++)await pause(20);
    assert.equal(shadow.run('switchingSpace'),false);
    assert.equal(shadow.run('syncCode'),'');
    assert.equal(shadow.win.localStorage.getItem('vocabSyncCode'),null);
    assert.match(shadow.el('message-dialog-text').textContent,/原记录已保留/);
    assert.deepEqual((await destination.get()).docs.map(d=>[d.id,d.data()]),beforeCold);
    assert.deepEqual((await sourceDoc.get()).data(),original);
    await client.enableNetwork(offline);
    await shadow.run("connectSpace('legacyCopy',{merge:true})");
    assert.equal(shadow.run('syncCode'),'legacyCopy');
    assert.deepEqual((await destination.get()).docs.map(d=>[d.id,d.data()]),beforeCold);
    shadow.run('detachSyncListeners();leaderboardUnsubscribe?.()');
    console.log('PASS 仅缓存档案时合并不切空间、不报成功，恢复联网后重试逐条一致');

    const longWords=Array.from({length:2000},(_,i)=>({english:'term'+String(i).padStart(4,'0'),chinese:'这是一个用于英语词汇释义长度测试的示例。'.repeat(2)+i}));
    const longImport=await submit({kind:'create',requestId:randomUUID(),libraryName:'长释义',subsets:[{name:'全部',words:longWords}]});
    const readBack=(await store.collection(pub+'/libraryWords').where('libraryId','==',longImport.libraryId).get()).docs
      .map(d=>d.data()).map(({english,chinese})=>({english,chinese})).sort((a,b)=>a.english.localeCompare(b.english));
    assert.deepEqual(readBack,longWords);
    assert.equal(longImport.added,readBack.length);
    const longId=longImport.libraryId;
    const longUnit=(await store.collection(pub+'/wordSubsets').where('libraryId','==',longId).get()).docs[0];
    const longRows=async()=>(await store.collection(pub+'/libraryWords').where('subsetId','==',longUnit.id).get()).docs.map(d=>[d.id,d.data()]);
    const allBefore=await longRows();
    const whole={kind:'library',libraryId:longId,name:'长释义'},part={kind:'subset',libraryId:longId,subsetId:longUnit.id,name:'全部'};
    for(const item of [part,whole]){
      assert.deepEqual(await manage({...item,archive:true},'deviceB'),{archived:true});
      if(item===whole)await deny(setDoc(doc(b,subset+'3'),{userId:'deviceB',libraryId:longId,name:'归档后不可新增'}));
      await assert.rejects(submit({...append,libraryId:longId,subsetId:longUnit.id,requestId:randomUUID()}),{status:409});
      assert.deepEqual(await longRows(),allBefore);
      assert.deepEqual(await manage({...item,archive:false},'deviceC'),{archived:false});
      assert.deepEqual(await longRows(),allBefore);
    }
    assert.equal(allBefore.length,2000);
    assert.deepEqual((await store.doc(s).get()).data(),record);
    console.log('PASS 2000 词单元和整库分别归档、恢复，阻止追加，逐 ID 和全部原始字段一致');
    const fullAnswers=readBack.flatMap(w=>Array.from({length:5},(_,i)=>({...w,wasCorrect:i!==2,timeTakenSeconds:0.5})));
    const minimum=fullAnswers.reduce((n,w)=>n+Buffer.byteLength(w.english)+Buffer.byteLength(w.chinese),0);
    assert.equal(minimum,1314450);
    // 实际页面展开五遍，批量注入作答，使用页面保存、重读及合并路径。
    run('syncCode="";resetSpace()');
    await run('initUserProfile()');
    const pre=(await store.collection(personal+'/practiceSessions').get()).docs.map(d=>[d.id,d.data()]);
    const beforeIds=new Set(pre.map(([id])=>id));
    run('words='+JSON.stringify(readBack)+';typingWordsRepetitionCount=5;showExampleSentenceEnabled=false;words.slice(0,8).forEach(w=>wordMetadataCache.set(w.english,{}))');
    await run("launchHubExercise('library','typing-words')");
    assert.equal(run('words.length'),10000);
    run('words.forEach((w,i)=>{w.wasCorrect=i%5!==2;w.timeTakenSeconds=0.5})');
    await run('savePracticeSessionToFirestore()');
    assert.equal(run('pendingPractice.size'),0);
    const personalDocs=(await store.collection(personal+'/practiceSessions').get()).docs;
    const segments=personalDocs.filter(d=>!beforeIds.has(d.id));
    assert.ok(segments.length>1);
    for(const d of segments)assert.ok(Buffer.byteLength(JSON.stringify(d.data()))<1048576);
    const {joinPractice}=await import('../practice-store.mjs');
    const checkLarge=(docs,id)=>{
      const {sessions,incomplete}=joinPractice(docs.map(d=>({id:d.id,...d.data()})));
      assert.deepEqual(incomplete,[]);
      const rows=sessions.filter(x=>x.mode==='typing-words');
      assert.equal(rows.length,1);
      assert.deepEqual([rows[0].profileId,rows[0].score,rows[0].totalWords],[id,fullAnswers.reduce((n,w)=>n+Number(w.wasCorrect),0),10000]);
      assert.deepEqual(rows[0].sessionWords,fullAnswers);
    };
    checkLarge(personalDocs,'student');
    assert.equal(run("allPracticeSessions.filter(s=>s.mode==='typing-words').length"),1);
    assert.equal(run("currentWrongSessions().filter(s=>s.mode==='typing-words').length"),1);
    await migrate(); await migrate();
    checkLarge((await destination.get()).docs,'renamed');
    for (const [id,value] of pre)assert.deepEqual((await store.doc(personal+'/practiceSessions/'+id).get()).data(),value);
    for (const [id,value] of beforeCold)assert.deepEqual((await destination.doc(id).get()).data(),value);
    console.log('PASS 实际导入长释义 2000 词并跟打五遍，'+segments.length+' 份文档原子保存，10000 次作答逐字段核对，重复合并只计一场');

    // 演练包含旧副本、新映射及多段练习的 JSON 往返，不触及已有目标。
    const {Timestamp}=require('firebase-admin/firestore');
    const restoredPath=root+'/users/localPracticeRestore';
    const collections=['profiles','practiceSessions','mergeOwners/'+owner+'/profiles'];
    const contents=async path=>{
      const entries=[];
      for(const group of collections) {
        const docs=(await store.collection(path+'/'+group).get()).docs;
        for(const d of docs) entries.push([group+'/'+d.id,d.data()]);
      }
      return entries;
    };
    const savedCopy=await contents(legacyTarget);
    assert.deepEqual(await contents(restoredPath),[]);
    const decoded=JSON.parse(JSON.stringify(savedCopy),(_,v)=>
      v && Number.isInteger(v._seconds) && Number.isInteger(v._nanoseconds) &&
      Object.keys(v).length===2 ? new Timestamp(v._seconds,v._nanoseconds) : v);
    assert.deepEqual(decoded,savedCopy);
    const restoreBatch=store.batch();
    for(const [relative,value] of decoded)restoreBatch.create(store.doc(restoredPath+'/'+relative),value);
    await restoreBatch.commit();
    const restoredCopy=await contents(restoredPath);
    assert.deepEqual(restoredCopy,savedCopy);
    assert.deepEqual(await contents(legacyTarget),savedCopy);
    const counts=collections.map(group=>restoredCopy.filter(([path])=>path.startsWith(group+'/')).length);
    assert.ok(counts.every(n=>n>0));
    assert.equal(counts.reduce((a,b)=>a+b,0),restoredCopy.length);
    checkLarge((await store.collection(restoredPath+'/practiceSessions').get()).docs,'renamed');
    assert.deepEqual((await store.doc(restoredPath+'/mergeOwners/'+owner+'/profiles/student').get()).data(),{targetId:'renamed'});
    console.log('PASS 隔离恢复，逐字段复核档案 '+counts[0]+'、练习文档 '+counts[1]+'、映射 '+counts[2]+'，还原长场次 10000 次作答');

    // 将提交失败注入第二批，首批在真实模拟器成功。重连后必须只补缺项。
    const batchOwner='batchDevice', batchDb=dbFor(batchOwner);
    const localPath=root+'/users/'+batchOwner, remotePath=root+'/users/batchSpace';
    const seed=store.batch();
    seed.create(store.doc(root+'/syncGroups/batchSpace/members/'+batchOwner),{joinedAt:new Date()});
    seed.create(store.doc(localPath+'/profiles/learner'),{name:'学员',legacyNames:[]});
    for(let i=0;i<401;i++)seed.create(store.doc(localPath+'/practiceSessions/id'+String(i).padStart(3,'0')),{
      ...record,userId:batchOwner,profileId:'learner',profileName:'学员',
      startTime:new Date(i*1000),endTime:new Date(i*1000+600)
    });
    await seed.commit();
    const scan=async base=>(await store.collection(base+'/practiceSessions').get()).docs.map(d=>[d.id,d.data()]);
    const expectedRows=await scan(localPath);
    let attempt=0;
    const interrupted=page({after:f=>cleanups.push(f)},null,{
      ...client,Date,initializeFirestore:()=>batchDb,persistentLocalCache:()=>{},persistentMultipleTabManager:()=>{},
      fetch:async(_url,options)=>{
        const {action,data}=JSON.parse(options.body);
        assert.ok(['syncAccess','manageProfile'].includes(action));
        const result=action==='manageProfile'?await manageProfile({db:store,uid:batchOwner,data}):{status:'ok'};
        return {ok:true,json:async()=>({success:true,data:result})};
      },
      runTransaction:(db,fn)=>client.runTransaction(db,tx=>fn({get:ref=>tx.get(ref),set:(ref,row)=>tx.set(ref,toSdk(row))})),
      writeBatch:db=>{
        const batch=client.writeBatch(db);
        return {set:(ref,row)=>batch.set(ref,toSdk(row)),commit:async()=>{
          if(++attempt===2) throw Error('测试第二批中断');
          return batch.commit();
        }};
      }
    });
    await interrupted.init(batchOwner);
    const connect=()=>interrupted.run("connectSpace('batchSpace',{merge:true})");
    await connect();
    assert.match(interrupted.el('message-dialog-text').textContent,/第二批中断/);
    assert.equal(interrupted.run('syncCode'),'');
    assert.deepEqual(await scan(localPath),expectedRows);
    const partial=await scan(remotePath);
    assert.equal(partial.length,400);
    assert.deepEqual(partial,expectedRows.slice(0,400));
    await connect();
    assert.equal(interrupted.run('syncCode'),'batchSpace');
    assert.equal(attempt,3);
    assert.deepEqual(await scan(remotePath),expectedRows);
    assert.deepEqual(await scan(localPath),expectedRows);
    interrupted.run('detachSyncListeners();leaderboardUnsubscribe?.()');
    console.log('PASS 401 场迁移第二批中断后只补缺少的一场，源和目标逐 ID 逐字段一致');
  } finally {
    run('detachSyncListeners();leaderboardUnsubscribe?.()');
    for (const close of cleanups) close();
  }
  // 使用第二个管理端连接，不共享进程内的写入队列，独立验证数据库事务。
  const peer=require('firebase-admin/app').initializeApp({projectId},'profile-peer');
  try {
    const other=getFirestore(peer), space='sharedRace', uids=['leftDevice','rightDevice'];
    assert.notEqual(other,store);
    const roster=store.collection(root+'/users/'+space+'/profiles');
    const membership=i=>store.doc(root+'/syncGroups/'+space+'/members/'+uids[i]);
    for(const i of [0,1])await membership(i).create({revokedAt:null});
    const act=(i,body)=>manageProfile({db:i?other:store,uid:uids[i],data:{space,...body}});
    const compete=async bodies=>{
      const results=await Promise.allSettled(bodies.map((body,i)=>act(i,body)));
      assert.deepEqual(results.map(profileStatus).sort(),[200,409]);
      return results.find(r=>r.status==='fulfilled').value;
    };
    const made=await compete(['Learner',' ＬＥＡＲＮＥＲ '].map(name=>({kind:'create',name})));
    assert.deepEqual((await roster.get()).docs.map(d=>[d.id,d.data().name]),[[made.id,made.name]]);
    const spare=await act(0,{kind:'create',name:'另一人'});
    const renamed=await compete([made,spare].map(p=>({kind:'rename',profileId:p.id,previousName:p.name,name:'新姓名'})));
    const expected=[made,spare].map(p=>[p.id,p.id===renamed.id?'新姓名':p.name]).sort();
    assert.deepEqual((await roster.get()).docs.map(d=>[d.id,d.data().name]).sort(),expected);
    await membership(1).update({revokedAt:new Date()});
    await assert.rejects(act(1,{kind:'create',name:'拒绝新增'}),{status:403});
    await assert.rejects(act(1,{kind:'rename',profileId:renamed.id,previousName:'新姓名',name:'拒绝改名'}),{status:403});
    assert.deepEqual((await roster.get()).docs.map(d=>[d.id,d.data().name]).sort(),expected);
    console.log('PASS 两个独立服务端连接并发建档和改名各成功一次，授权撤销后名册逐项不变');
  } finally {await deleteApp(peer);}
} finally {
  if (env) await env.cleanup();
  if (admin) await deleteApp(admin);
  await stop();
}

function profileStatus(result){
  if(result.status==='fulfilled')return 200;
  if(!Number.isInteger(result.reason?.status))throw result.reason;
  return result.reason.status;
}

async function checkModelCompatibility(request,store,space){
  // 走真实 HTTP 入口、配额及本机数据库。仅替换上游请求，不发出任何站外流量。
  const profile={name:'原档案',legacyNames:['旧名']};
  const session={profileId:'p',profileName:'旧名',userId:'modelTest',sessionWords:[{english:'old',wasCorrect:false}]};
  await store.doc(space+'/profiles/p').create(profile);
  await store.doc(space+'/practiceSessions/old').create(session);
  const snapshot=async()=>Promise.all(['profiles','practiceSessions'].map(async name=>
    (await store.collection(space+'/'+name).get()).docs.map(d=>[d.id,d.data(),d.updateTime])));
  const before=await snapshot();
  const savedFetch=globalThis.fetch;
  const calls=[];
  let reply;
  const gemini=(value,finishReason='STOP')=>({candidates:[{finishReason,content:{parts:[
    {thought:true,text:'ignored'},{text:JSON.stringify(value)}]}}]});
  const deep=value=>({choices:[{finish_reason:'stop',message:{reasoning_content:'ignored',content:JSON.stringify(value)}}]});
  const word={word:'tea'}, words=[{english:'tea',chinese:'茶'}];
  const example={englishSentence:'I drink tea.',chineseSentence:'我喝茶。'};
  const ask=async(action,data,response,status=200,expectedCalls=1)=>{
    reply=response;
    const n=calls.length;
    const res=await request(action,'models',data);
    const body=await res.json();
    assert.equal(res.status,status,action+' '+JSON.stringify(body));
    assert.equal(calls.length,n+expectedCalls,action);
    assert.equal(body.success,status===200);
    if(!body.success){
      assert.ok(body.error);
      assert.doesNotMatch(body.error,/simulated|rawError|ignored/);
      assert.ok(!('data' in body));
    }
    return body.data;
  };
  try{
    process.env.GEMINI_API_KEY=process.env.DEEPSEEK_API_KEY='simulated';
    globalThis.fetch=async(url,options)=>{
      calls.push({url,...options,body:JSON.parse(options.body)});
      const next=Array.isArray(reply)?reply.shift():reply;
      if(next instanceof Error)throw next;
      return next instanceof Response?next:Response.json(next);
    };
    const image={base64Data:'YWJj',fileName:'demo'};
    for(const type of ['image/jpeg','image/webp','image/heic','image/heif','image/gif','image/png','application/pdf']){
      const text=await ask('extractText',{...image,mimeType:type},{candidates:[{finishReason:'STOP',content:{parts:[{text:'tea#茶'}]}}]});
      assert.equal(text,'tea#茶');
      const payload=calls.at(-1).body;
      assert.deepEqual(payload.contents[0].parts[1].inlineData,{mimeType:type,data:image.base64Data});
      assert.equal(payload.generationConfig,undefined);
    }
    assert.deepEqual(await ask('translate',{words:['tea'],model:'client-value',url:'https://invalid.local'},gemini(words)),words);
    assert.equal(calls.at(-1).body.generationConfig.responseJsonSchema.items.properties.chinese.type,'string');
    const verification=[{english:'tea',provided_chinese:'茶',is_accurate:true}];
    assert.deepEqual(await ask('verify',{wordsWithChinese:words},gemini(verification)),[{...verification[0],correct_chinese:null}]);
    const card={...example,syllables:'tea',partOfSpeech:'noun',chinese:'茶'};
    assert.deepEqual(await ask('flashcardData',word,gemini(card)),card);
    assert.deepEqual(await ask('exampleSentence',word,gemini(example)),example);
    assert.deepEqual(await ask('exampleSentenceDeepSeek',word,deep(example)),example);
    const options={original_word:'tea',distractors:['sea','key','pie']};
    const quiz={wordList:['tea','book'],allQuizWords:['tea','book','egg']};
    const partial=[options,{original_word:'book',distractors:['look','egg','dog']}];
    const checked=[options,{original_word:'book',distractors:null}];
    assert.deepEqual(await ask('mcqOptions',quiz,gemini(partial)),checked);
    assert.deepEqual(await ask('mcqOptionsDeepSeek',{...quiz,wordList:quiz.wordList.map(english=>({english}))},
      deep({items:partial})),checked);
    const row={word:'tea',chinese:'茶',sentence:'I drink _______.',distractors:options.distractors};
    for(const data of [{items:[row]},[row]])assert.deepEqual(await ask('generateSentences',{words},deep(data)),[row]);
    const group={libraryName:'饮品',subsets:[{name:'热饮',indices:[1]}]};
    assert.deepEqual(await ask('analyzeStructure',{items:words},deep(group)),group);
    assert.deepEqual(resolveGroups(words,group).subsets[0].words,words);
    const one={wordList:['tea'],allQuizWords:['tea']};
    assert.deepEqual(await ask('mcqOptions',one,gemini(options)),[options]);
    assert.deepEqual(await ask('mcqOptions',one,gemini([options,options])),[{original_word:'tea',distractors:null}]);
    const questions=[...words,{english:'book',chinese:'书'}].map(w=>({...w}));
    const backup=[];
    const meanings={sea:'海',key:'钥匙',pie:'派',look:'看',cook:'做饭',hook:'钩'};
    await prepareOptions(questions,
      (list,allQuizWords)=>ask('mcqOptions',{wordList:list.map(w=>w.english),allQuizWords},
        gemini([options,{original_word:'book',distractors:['book','tea','look']}])),
      (list,allQuizWords)=>{
        backup.push(...list.map(w=>w.english));
        return ask('mcqOptionsDeepSeek',{wordList:list,allQuizWords},
          deep({items:[{original_word:'book',distractors:['book','look','cook','hook']}]}));
      },
      names=>ask('translate',{words:names},gemini(names.map(english=>({english,chinese:meanings[english]})).reverse())));
    assert.deepEqual(backup,['book']);
    assert.deepEqual(questions.map(w=>w.mcOptions.map(o=>[o.english,o.chinese])),[
      [['tea','茶'],['sea','海'],['key','钥匙'],['pie','派']],
      [['book','书'],['look','看'],['cook','做饭'],['hook','钩']]
    ]);
    const corrected=await ask('generateSentences',{words},deep({items:[{...row,word:'Tea',chinese:'错误提示'}]}));
    assert.deepEqual(checkedSentences(words,corrected),[row]);
    console.log('PASS 页面与函数联测只补选项不合格的一题，乱序翻译还原，填空及分组沿用原词义');
    for(const {url,method,headers,body,signal,redirect} of calls){
      assert.equal(method,'POST');
      assert.equal(redirect,'error');
      assert.ok(signal instanceof AbortSignal);
      assert.doesNotMatch(JSON.stringify(body),/simulated|client-value|invalid\.local|原档案|旧名|modelTest/);
      if(body.contents){
        assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
        assert.equal(headers['X-goog-api-key'],'simulated');
        assert.equal(body.contents[0].role,'user');
        if(body.contents[0].parts.length===1){
          assert.equal(body.generationConfig.responseMimeType,'application/json');
          assert.ok(['array','object'].includes(body.generationConfig.responseJsonSchema.type));
          assert.ok(!('responseSchema' in body.generationConfig));
        }
      }else{
        assert.equal(url,'https://api.deepseek.com/chat/completions');
        assert.equal(headers.Authorization,'Bearer simulated');
        assert.equal(body.model,'deepseek-flash');
        assert.deepEqual(body.thinking,{type:'disabled'});
        assert.deepEqual(body.response_format,{type:'json_object'});
        assert.equal(body.stream,false);
        assert.ok(!('temperature' in body));
        assert.match(JSON.stringify(body.messages),/json/i);
      }
    }
    console.log('PASS 两个模型的官方地址、请求头、结构化参数和旧页面返回格式，隔离错题、档案与客户端配置');
    for(const raw of [{},gemini(example,null),gemini(example,'SAFETY'),gemini({englishSentence:'Hi'}),new Response('rawError')])
      await ask('exampleSentence',word,raw,422);
    for(const content of [' ',null,'{','{"englishSentence":"Hello"}'])
      await ask('exampleSentenceDeepSeek',word,{choices:[{finish_reason:'stop',message:{content}}]},422);
    await ask('exampleSentenceDeepSeek',word,{choices:[{message:{content:JSON.stringify(example)}}]},422);
    await ask('flashcardData',word,gemini(example),422);
    await ask('verify',{wordsWithChinese:words},gemini([{...verification[0],is_accurate:false}]),422);
    await ask('translate',{words:['tea']},gemini([{english:'tea'}]),422);
    for(const items of [[],[row,row],[{...row,word:'other'}],[{...row,sentence:'No blank.'}],
      [{...row,distractors:['tea','pie','cup']}],[{...row,distractors:['Sea','sea','pie']}]])
      await ask('generateSentences',{words},deep({items}),422);
    for(const [action,data] of [['verify',{}],['exampleSentenceDeepSeek',{word:' '}],['generateSentences',{words:[null]}],
      ['mcqOptionsDeepSeek',{wordList:[{}]}],['extractText',{...image,mimeType:'image/svg+xml'}]])
      await ask(action,data,null,400,0);
    assert.deepEqual(await ask('translate',{words:[]},null,200,0),[]);
    console.log('PASS 模型缺字段、空内容、无结束标记、输出截断、错词与重复选项，非法输入不调用服务');
    for(const [code,status] of [[400,502],[401,503],[403,503],[404,503],[408,504],[429,429],[500,502],[504,504]])
      await ask('exampleSentence',word,new Response('rawError simulated',{status:code}),status);
    const busy=()=>new Response('rawError simulated',{status:503});
    const fallback='https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent';
    assert.deepEqual(await ask('translate',{words:['tea']},[busy(),gemini(words)],200,2),words);
    const [main,backupCall]=calls.slice(-2);
    assert.match(main.url,/gemini-3\.5-flash-lite:generateContent$/);
    assert.equal(backupCall.url,fallback);
    assert.deepEqual(backupCall.body,main.body);
    assert.deepEqual(backupCall.headers,main.headers);
    assert.equal(backupCall.signal,main.signal);
    const text={candidates:[{finishReason:'STOP',content:{parts:[{text:'tea#茶'}]}}]};
    assert.equal(await ask('extractText',{...image,mimeType:'application/pdf'},[busy(),text],200,2),'tea#茶');
    assert.deepEqual(calls.at(-2).body,calls.at(-1).body);
    await ask('exampleSentence',word,[busy(),busy()],503,2);
    await ask('flashcardData',word,[busy(),gemini(card,'MAX_TOKENS')],422,2);
    await ask('exampleSentenceDeepSeek',word,busy(),503);
    process.env.VOCAB_GEMINI_MODEL='gemini-3.1-flash-lite';
    await ask('exampleSentence',word,busy(),503);
    assert.equal(calls.at(-1).url,fallback);
    delete process.env.VOCAB_GEMINI_MODEL;
    console.log('PASS Gemini 主模型仅在 503 时切换一次，同一时限、原样传参，备用模型和 DeepSeek 不重试');
    await ask('exampleSentenceDeepSeek',word,new DOMException('rawError','TimeoutError'),504);
    await ask('exampleSentence',word,new Error('rawError',{cause:{code:'UND_ERR_CONNECT_TIMEOUT'}}),504);
    await ask('exampleSentence',word,new Error('rawError'),502);
    for(const model of ['gemini-2.5-flash','gemini-test?key=secret','https://invalid.local']){
      process.env.VOCAB_GEMINI_MODEL=model;
      await ask('exampleSentence',word,null,503,0);
    }
    process.env.VOCAB_GEMINI_MODEL='gemini-local-mock';
    await ask('exampleSentence',word,gemini(example));
    assert.equal(calls.at(-1).url,'https://generativelanguage.googleapis.com/v1beta/models/gemini-local-mock:generateContent');
    for(const model of ['deepseek-chat','deepseek-reasoner','deepseek-test/other']){
      process.env.VOCAB_DEEPSEEK_MODEL=model;
      await ask('exampleSentenceDeepSeek',word,null,503,0);
    }
    process.env.VOCAB_DEEPSEEK_MODEL='deepseek-local-mock';
    await ask('exampleSentenceDeepSeek',word,deep(example));
    assert.equal(calls.at(-1).body.model,'deepseek-local-mock');
    delete process.env.DEEPSEEK_API_KEY;
    await ask('exampleSentenceDeepSeek',word,null,503,0);
    assert.deepEqual(await snapshot(),before);
    console.log('PASS 模型服务端切换、停用名称、密钥缺失、限流及超时均无自动重放，原档案及答错记录未变化');
  }finally{
    globalThis.fetch=savedFetch;
    for(const k of ['GEMINI_API_KEY','DEEPSEEK_API_KEY','VOCAB_GEMINI_MODEL','VOCAB_DEEPSEEK_MODEL'])delete process.env[k];
  }
}
