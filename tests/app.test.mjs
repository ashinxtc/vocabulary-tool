import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {JSDOM} from 'jsdom';
import {app,html,main,session,turn} from './page.mjs';

test('入口模块和云函数可解析，静态 DOM 标识无重复',()=>{
    const result=spawnSync(process.execPath,['--check','--input-type=module'],{input:main,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    const server=spawnSync(process.execPath,['--check','functions/index.js'],{encoding:'utf8'});
    assert.equal(server.status,0,server.stderr);
    const dom=new JSDOM(html);
    const ids=[...dom.window.document.querySelectorAll('[id]')].map(e=>e.id);
    assert.equal(ids.length,new Set(ids).size);
    dom.window.close();
});

test('错题操作可还原；档案切换、改名、归档和恢复不改写原记录',async t=>{
    const {init,run,el,profiles,sessions,win}=app(t);
    mockCloud(win,(action,data)=>{
        if(action==='manageProfile'){
            assert.equal(data.kind,'rename');
            const profile=profiles.find(p=>p.id===data.profileId);
            assert.equal(profile.name,data.previousName);
            profile.legacyNames??=[profile.name];
            profile.name=data.name;
            return {id:profile.id,name:profile.name};
        }
        assert.equal(action,'archiveProfile');
        profiles.find(p=>p.id===data.profileId).archivedAt=data.restore?null:new Date();
        return {archived:!data.restore};
    });
    const original=structuredClone(sessions);
    await init();
    run("switchHubSegment('wrong')");
    assert.equal(run('currentWrongSessions().length'),1);
    el('clear-wrong-words-button').click();
    el('confirm-wrong-archive').click(); await turn();
    assert.ok(profiles[0].wrongArchivedAt);
    assert.equal(run('persistentWrongWords.length'),0);
    assert.equal(run('analyzeLearningData().totalSessions'),2);
    assert.equal(el('hub-wrong-launch-btn').disabled,true);
    run('applyProfile(allUserProfiles[1])');
    assert.equal(run('currentWrongSessions()[0].id'),'b1');
    run('applyProfile(allUserProfiles[0])');
    el('restore-wrong-words-button').click(); el('confirm-wrong-archive').click();await turn();
    assert.equal(run('currentWrongSessions()[0].id'),'a1');
    run('showSettingsModal()');
    el('settings-user-list').querySelector('.rename-user-btn').click();
    el('rename-user-input').value='New A';el('confirm-rename-user').click();await turn();
    assert.equal(run('currentUserProfile'),'New A');
    assert.equal(run('analyzeLearningData().totalSessions'),2);
    el('settings-user-list').querySelector('.archive-user-btn').click();
    el('confirm-profile-archive').click();await turn();
    assert.equal(run('currentProfileId'),'b');
    el('settings-user-list').querySelector('.archive-user-btn').click();
    el('confirm-profile-archive').click();await turn();
    assert.equal(run('visibleProfiles().length'),2);
    assert.deepEqual(sessions,original);
});

test('复习卡片全部完成时计时和总分一致，双击只写一次，预习不误记场次',async t=>{
    const {init,run,writes,win}=app(t);await init();
    win.fetch=async()=>({ok:true,json:async()=>({success:true,data:null})});
    await run("launchReviewMode('flashcard',[{english:'cat',chinese:'猫'},{english:'dog',chinese:'狗'}])");
    await turn(); await run('showFlashcard(1)');
    await Promise.all([run('showFlashcard(2)'),run('showFlashcard(2)')]);
    assert.equal(writes.length,1);
    assert.deepEqual(Array.from(writes[0].sessionWords,w=>w.wasCorrect),[true,true]);
    assert.equal(writes[0].score,2);
    assert.equal(writes[0].accuracy,1);
    assert.equal(writes[0].countsForAccuracy,false);
    assert.ok(writes[0].startTime && writes[0].totalDurationSeconds<60);
    assert.equal(run('currentWrongSessions().length'),1);
    assert.equal(run('analyzeLearningData().totalWords'),2);
    run('goBackToMainMenu()');await turn();
    await run("launchHubExercise('library','flashcard')");await turn();await run('showFlashcard(2)');
    assert.equal(writes.length,1);
});

test('中途退出和重复提交都只保存本次已答题，归属锁定在开始档案',async t=>{
    const {init,run,writes}=app(t);await init();
    await run("words=[{english:'That’s enough',chinese:'够了'},{english:'book',chinese:'书'}];launchHubExercise('library','spelling')");
    await run("englishInput.value=words[0].english.replace('’',String.fromCharCode(39)).toUpperCase();checkAnswer()");
    await run('checkAnswer()');
    run('applyProfile(allUserProfiles[1])');
    await Promise.all([run('showCompletionScreen()'),run('showCompletionScreen()')]);
    assert.equal(writes.length,1);
    assert.equal(writes[0].profileId,'a');
    assert.equal(writes[0].score,1);
    assert.equal(writes[0].totalWords,1);
    assert.equal(run('analyzeLearningData().totalWords'),2);
});

test('熟记按档案隔离并按期失效，忽略无法确认归属的全局缓存',async t=>{
    const {init,run,win}=app(t); await init();
    win.localStorage.setItem('mastered_words_global',JSON.stringify({cat:{masteredAt:Date.now()}}));
    const due=days=>run('getReviewPlan(filterSessionsByProfile(allPracticeSessions),null,new Date(Date.now()+'+days+'*86400000)).selected.length');
    assert.equal(due(0),1);
    await run("markWordAsMastered('cat','猫')");
    assert.equal(due(0),0);
    assert.equal(due(31),1);
    run("applyProfile(allUserProfiles[1])");
    assert.equal(due(0),1);
    assert.ok(win.localStorage.getItem('mastered_words_global'));
});

test('分析按最新时间计算，兼容旧错题、错题攻坚与立即重测',async t=>{
    const {init,run,sessions}=app(t);
    sessions.splice(0,sessions.length,session('1','A',true,0),session('2','A',true,30));
    await init();
    assert.equal(run('analyzeLearningData().mastery.mastered.length'),1);
    run('allPracticeSessions.reverse()');
    assert.equal(run('analyzeLearningData().mastery.mastered.length'),1);
    for(const mode of ['错题练习','错题攻坚 (听音盲默)','错题当场攻坚']){
        sessions.push({...session('extra','A',false,0),practiceMode:mode});
        await run('loadPracticeSessionsFromFirestore()');
        assert.equal(run('analyzeLearningData().mastery.mastered[0].accuracy'),1);
        sessions.pop();
    }
});

function mockCloud(win,respond) {
    const calls=[];
    win.fetch=async (url,options)=>{
        const {action,data}=JSON.parse(options.body);
        calls.push({action,data,header:options.headers.Authorization});
        return {ok:true,json:async()=>({success:true,data:respond(action,data)})};
    };
    return calls;
}

test('恢复连接不复制数据，远端偏好不切换档案，断开后旧监听失效',async t=>{
    const {init,run,el,win,listeners,base,writes}=app(t,'family');
    const calls=mockCloud(win,()=>({status:'ok'}));
    assert.equal(run('currentUserProfile'),null);
    await init();
    assert.deepEqual(calls.map(c=>[c.action,c.header]),[['syncAccess','Bearer mock']]);
    assert.equal(run('currentProfileId'),'a');
    const remote=base.replace('/device','/family');
    const onSettings=listeners.get(remote+'/settings/preferences');
    onSettings({exists:()=>true,data:()=>({currentUserProfile:'B',soundEffects:true})});
    assert.equal(run('currentProfileId'),'a');
    assert.equal(run('soundEffectsEnabled'),true);
    const stale=listeners.get(remote+'/profiles');
    run('handleClearSyncCode()');
    el('confirm-clear-sync').click();await turn();
    stale({docs:[]});
    assert.equal(run('currentProfileId'),'a');
    assert.equal(run('getUserDataPath()'),base);
    assert.equal(win.localStorage.getItem('vocabSyncCode'),null);
    assert.equal(writes.length,0);
});

test('旧码需要配对时不显示姓名或已同步，不清空旧码，允许切回本机',async t=>{
    const {init,run,el,win}=app(t,'family');
    mockCloud(win,()=>({status:'pair'}));
    await init();
    assert.ok(el('pair-confirm'));
    assert.equal(run('currentUserProfile'),null);
    assert.equal(el('sync-status-text').textContent,'未同步');
    assert.equal(win.localStorage.getItem('vocabSyncCode'),'family');
    el('clear-sync-button').click();el('confirm-clear-sync').click();await turn();
    assert.equal(run('currentProfileId'),'a');
});

test('新设备仅连接时不自动复制个人空间的档案',async t=>{
    const {init,run,el,win,writes}=app(t);
    await init();
    mockCloud(win,()=>({status:'ok'}));
    await run("connectSpace('family')");
    assert.ok(el('join-merge'));
    assert.equal(run('syncCode'),'');
    el('join-only').click();await turn();
    assert.equal(run('syncCode'),'family');
    assert.equal(writes.length,0);
});

test('句子填空按实际选项记分，重复进入完成页不会重复写入，提前退出不计未答题',async t=>{
    const {init,run,win,writes}=app(t);await init();
    const calls=mockCloud(win,(_,data)=>data.words.map(w=>({
        word:w.english,sentence:'Try __ now.',chinese:w.chinese,distractors:['other','third','fourth']
    })));
    const start=()=>run("words=[{english:'tea',chinese:'茶'},{english:'milk',chinese:'牛奶'}];launchHubExercise('library','sentence-blank')");
    await start();
    assert.equal(calls[0].action,'generateSentences');
    run("[...sbOptionsContainer.children].find(b=>b.textContent==='tea').click();sbNextButton.click();sbNextButton.click()");
    assert.equal(run('sbCurrentIndex'),1);
    run("[...sbOptionsContainer.children].find(b=>b.textContent==='other').click();sbNextButton.click();showSbCompletion()");
    await turn();
    assert.equal(writes.length,1);
    assert.deepEqual(Array.from(writes[0].sessionWords,w=>[w.english,w.wasCorrect]),[['tea',true],['milk',false]]);
    assert.deepEqual([writes[0].score,writes[0].accuracy,writes[0].source],[1,0.5,'library']);
    run('goBackToMainMenu()');
    await start();
    run("sbOptionsContainer.firstChild.click();sbBackToMenuButton.click()");await turn();
    assert.equal(writes.length,2);
    assert.equal(writes[1].totalWords,1);
});

test('选择题重复点击不跳题，保留来源和题型，未答直接退出不生成场次',async t=>{
    const {init,run,writes}=app(t);await init();
    const start=()=>run("words=['cat','dog'].map(english=>({english,chinese:'义',mcOptions:[{english},{english:'other'},{english:'third'},{english:'fourth'}]}));launchHubExercise('library','mcq')");
    await start();
    run('mcBackToMenuButton.click()');await turn();
    assert.equal(writes.length,0);
    run('goBackToMainMenu()');await start();
    run("[...mcOptionsContainer.children].find(b=>b.dataset.word===words[currentMcQuizIndex].english).click();mcNextButton.click();mcNextButton.click()");
    assert.equal(run('currentMcQuizIndex'),1);
    run("[...mcOptionsContainer.children].find(b=>b.dataset.word==='other').click();mcNextButton.click()");
    await turn();
    assert.equal(writes.length,1);
    assert.deepEqual([writes[0].source,writes[0].mode,writes[0].score,writes[0].totalWords],['library','mcq',1,2]);
});

test('归属不明和缺少日期的历史记录仍能核对，不会擅自归入个人统计',async t=>{
    const {init,run,el,sessions}=app(t);
    sessions.push(session('lost','曾用名',false));
    sessions.push({...session('unknown-time','A',true),endTime:null});
    const original=structuredClone(sessions);
    await init();
    assert.equal(run('allPracticeSessions.length'),sessions.length);
    assert.match(el('history-status').textContent,/1 条记录需核实所属档案/);
    assert.match(el('history-status').textContent,/1 条记录缺少有效结束时间/);
    assert.equal(run('analyzeLearningData().totalWords'),2);
    assert.deepEqual(sessions,original);
});

test('登录后可管理他人创建的公共词库，私有范围隔离，名称和文档 ID 只作为文字使用',async t=>{
    const {init,run,el,win}=app(t);await init();
    const name='T "><b>示例</b>';
    const key='lib" data-extra="bad';
    win.getDocs=async()=>({docs:[
        {id:key,data:()=>({name,id:'forged',userId:'device'})},
        {id:'other',data:()=>({name:'另一个库',userId:'owner'})}
    ]});
    await run('loadLibrariesForManageMode()');
    const list=el('libraries-list');
    assert.equal(list.querySelectorAll('.library-item').length,2);
    assert.equal(list.querySelectorAll('.delete-library-button').length,2);
    assert.equal(list.querySelectorAll('.rename-library-button').length,2);
    assert.equal(list.querySelector('b,[data-extra]'),null);
    assert.doesNotMatch(list.textContent,/只读/);
    assert.equal(run("canManageLibrary({name:'旧词库'})"),true);
    assert.equal(run("canManageSubset({libraryId:'missing',userId:'device'})"),false);
    const button=[...list.querySelectorAll('.rename-library-button')].find(b=>b.dataset.id===key);
    assert.equal(button.dataset.id,key);
    button.click();
    assert.equal(el('rename-input').value,name);
    run("libraryAdmin=true;setLibraryScope('private')");
    assert.equal(run("canManageLibrary({userId:'owner'})"),false);
    assert.equal(run("canManageLibrary({userId:'device'})"),true);
    run("setLibraryScope('public');isAuthReady=false");
    assert.equal(run("canManageLibrary({userId:'device'})"),false);
});

test('保存子集若有未识别行或未确认删除，不提交批次',async t=>{
    const {init,run,win,el}=app(t);await init();
    run("allLibraries=[{id:'lib',userId:'device'}];selectedLibraryId='lib';selectedSubsetId='unit'");
    let commits=0,prompts=0;
    win.where=()=>null;
    win.getDocs=async()=>({docs:[{id:'w',data:()=>({english:'tea',chinese:'茶'})}]});
    mockCloud(win,()=>{commits++;throw Error('不应提交')});
    win.confirm=()=>{prompts++;return false};
    el('subset-words-input').value='';
    el('save-subset-words-button').click();await turn();
    assert.match(el('message-dialog-text').textContent,/缺少打开单元时的词表/);
    assert.equal(prompts,0);
    run("subsetBaseline={id:'unit',snapshot:wordSnapshot([{id:'w',english:'tea',chinese:'茶'}])}");
    el('subset-words-input').value='tea#';
    el('save-subset-words-button').click();await turn();
    assert.match(el('message-dialog-text').textContent,/有 1 行需要核对/);
    assert.equal(prompts,0);
    el('subset-words-input').value='tea#茶\nTea#茶饮';
    el('save-subset-words-button').click();await turn();
    assert.match(el('message-dialog-text').textContent,/不能新增重名词/);
    assert.equal(prompts,0);
    el('subset-words-input').value='';
    el('save-subset-words-button').click();await turn();
    assert.equal(prompts,1);
    assert.equal(commits,0);
});

test('听写跟拼不能抹掉首次错误，立即重测是另一次错题练习',async t=>{
    const {init,run,el,writes}=app(t);await init();
    run("googleTtsCheckbox.checked=merriamWebsterTtsCheckbox.checked=false;showExampleSentenceEnabled=false");
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','dictation')");
    await run("englishInput.value='dog';checkAnswer()");
    assert.equal(run('isCorrectionTyping'),true);
    run("englishInput.value='cat';englishInput.dispatchEvent(new Event('input'))");
    assert.equal(run('isCorrectionTyping'),false);
    await run('showCompletionScreen()');
    el('retest-session-wrong-btn').click();await turn();
    await run("englishInput.value='cat';checkAnswer()");
    await run('showCompletionScreen()');
    assert.deepEqual(writes.map(r=>[r.mode,r.source,r.score,r.totalWords]),[
        ['dictation','library',0,1],['dictation','wrong',1,1]
    ]);
});

test('看词打字按真实作答次数记录，提前退出不计剩余重复次数',async t=>{
    const {init,run,writes}=app(t);await init();
    run("wordMetadataCache.set('cat',{syllables:'cat'});typingWordsRepetitionCount=3;showExampleSentenceEnabled=false");
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
    assert.equal(run('words.length'),3);
    await run("englishInput.value='cat';checkAnswer()");
    run('nextButton.click()');
    await run("englishInput.value='dog';checkAnswer()");
    await run('showCompletionScreen()');
    assert.equal(writes.length,1);
    assert.deepEqual(Array.from(writes[0].sessionWords,w=>w.wasCorrect),[true,false]);
    assert.deepEqual([writes[0].mode,writes[0].totalWords,writes[0].accuracy],['typing-words',2,0.5]);
});

test('批量修正标点只处理有权限的单词',async t=>{
    const {init,run,win}=app(t);await init();
    win.getDocs=async path=>({docs:path.endsWith('wordLibraries')
        ? [{id:'own',data:()=>({userId:'device'})}]
        : ['own','another'].map(id=>({id,data:()=>({libraryId:id,english:'That’s'})}))});
    await run('scanPunctuationIssues()');
    assert.deepEqual(Array.from(run('pendingPunctuationFixes'),f=>f.id),['own']);
});

test('五遍跟打保留原分和词次，次日可拼写，继续跟打不推迟自测或改变原始记录',async t=>{
    const {init,run,sessions}=app(t);
    const day=(n,h)=>new Date(2026,1,n,h);
    const helped={...session('type','A',true),mode:'typing-words',practiceMode:'看词打字练习',
        sessionWords:Array.from({length:5},()=>({english:'cat',chinese:'猫',wasCorrect:true})),
        score:5,totalWords:5,endTime:day(1,23)};
    sessions.splice(0,sessions.length,helped);
    await init();
    const plan=(d,h)=>run('getReviewPlan(filterSessionsByProfile(allPracticeSessions),15,new Date(2026,1,'+d+','+h+'))');
    assert.equal(plan(1,23).selected.length,0);
    const morning={...helped,endTime:day(1,0)};
    sessions[0]=morning;
    await run('loadPracticeSessionsFromFirestore()');
    assert.equal(plan(1,23).selected.length,0);
    sessions[0]=helped;
    await run('loadPracticeSessionsFromFirestore()');
    const item=plan(2,6).selected[0];
    assert.deepEqual([item.stage,item.intervalDays,item.totalCount,item.reason],[0,1,5,'待独立拼写']);
    const analysis=run('analyzeLearningData()');
    assert.deepEqual([analysis.totalWords,analysis.overallAccuracy,analysis.mastery.pendingRecallCount,analysis.mastery.mastered.length],[5,1,1,0]);
    sessions.push({...helped,id:'copy',endTime:day(2,7)});
    await run('loadPracticeSessionsFromFirestore()');
    assert.equal(plan(2,8).selected[0].totalCount,10);
    sessions.push({...session('free','A',true),endTime:day(2,9)});
    const original=structuredClone(sessions);
    await run('loadPracticeSessionsFromFirestore()');
    assert.equal(plan(2,10).allStats[0].stage,1);
    assert.equal(plan(2,10).selected.length,0);
    assert.deepEqual(sessions,original);
});

test('掌握度要求跨日独立通过，排除跟打、选择题与填空的重复加分，保留所有场次成绩',async t=>{
    const {init,run,sessions}=app(t);
    const today=session('a','A',true,0);
    sessions.splice(0,sessions.length,today,{...today,id:'again'},
        ...['typing-words','mcq','sentence-blank'].map(mode=>({...session(mode,'A',false,0),mode})));
    await init();
    const first=run('analyzeLearningData()');
    assert.deepEqual([first.totalWords,first.overallAccuracy,first.mastery.learning[0].accuracy,first.mastery.mastered.length],[5,0.4,1,0]);
    sessions.unshift(session('yesterday','A',true,2));
    await run('loadPracticeSessionsFromFirestore()');
    const second=run('analyzeLearningData()');
    assert.deepEqual([second.totalWords,second.mastery.mastered[0].totalCount,second.mastery.mastered[0].accuracy],[6,3,1]);
});

test('选词逐层查询，折叠重开共享请求，前后 N 和半选准确，临时列表不改变已确认范围',async t=>{
    const {win,init,el,run,writes}=app(t);
    await init();
    const queries=[];
    const snapshot=rows=>({docs:rows.map(({id,...rest})=>({id,data:()=>rest}))});
    const tree=el('library-selection-tree');
    const find=selector=>tree.querySelector(selector);
    win.query=(path,condition)=>({path,condition});
    win.where=(...args)=>args;
    let resolveWords;
    win.getDocs=async q=>{
        const table=(q.path || q).split('/').pop();
        queries.push([table,q.condition || null]);
        if(table==='wordLibraries')return snapshot([{id:'test',name:'教材'}, {id:'other',name:'别的词库'}]);
        if(table==='wordSubsets')return snapshot([{id:'two',name:'单元 2'},{id:'one',name:'单元 1'}]);
        return new Promise(resolve=>{resolveWords=resolve});
    };
    run("selectHubMode('library','mcq')");
    await run("openWordLibraryModal('select-spell')");
    assert.deepEqual(queries,[['wordLibraries',null]]);
    const lib=Array.from(tree.querySelectorAll('.library-header')).find(btn=>btn.textContent.includes('教材'));
    lib.click();lib.click();lib.click();await turn();
    assert.deepEqual(queries,[['wordLibraries',null],['wordSubsets',['libraryId','==','test']]]);
    const unit=lib.nextElementSibling.querySelector('.subset-node');
    const toggle=unit.querySelector('.subset-disclosure'), input=unit.querySelector('.subset-count-input');
    toggle.click();toggle.click();toggle.click();
    input.value='2';unit.querySelector('.subset-last-btn').click();await turn();
    assert.equal(el('confirm-library-selection-button').disabled,true);
    assert.deepEqual(queries,[['wordLibraries',null],['wordSubsets',['libraryId','==','test']],['libraryWords',['subsetId','==','one']]]);
    resolveWords(snapshot([{id:'t3',english:'tea'},{id:'t2',english:'cup',chinese:'杯子'},
        {id:'t1',english:'cat',chinese:'猫'},{id:'none',chinese:'缺少英文'}]));
    await turn();
    const checked=()=>Array.from(tree.querySelectorAll('.word-checkbox:checked'),el=>el.dataset.english);
    assert.deepEqual(checked(),['cup','tea']);
    assert.match(tree.textContent,/英文缺失/);
    assert.match(tree.textContent,/暂无释义/);
    assert.ok(find('.subset-checkbox').indeterminate);
    input.value='1';
    input.dispatchEvent(new win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
    await turn();
    assert.deepEqual(checked(),['cat']);
    find('.subset-checkbox').click();await turn();
    assert.deepEqual(checked(),['cat','cup','tea']);
    find('.word-checkbox').click();
    assert.equal(el('selected-word-count').textContent,'2');
    el('confirm-library-selection-button').click();
    const actual=JSON.parse(win.localStorage.getItem('selectedLibraryWordsCache'));
    assert.deepEqual(actual.map(w=>[w.english,w.chinese,w.libraryId,w.subsetId]),[['cup','杯子','test','one'],['tea',null,'test','one']]);
    run("words=[{english:'other'}];allWordsInCurrentLibrary=[{english:'notSelected'}]");
    assert.deepEqual(Array.from(run('getCurrentLibraryWordSet()')),['cup','tea']);
    assert.equal(queries.length,3);
    assert.equal(writes.length,0);
});

test('选词失败可重试，空单元不误选，关闭重开后旧请求不能覆盖勾选和缓存',async t=>{
    const {win,init,el,run,writes}=app(t);
    await init();
    const tree=el('library-selection-tree');
    const find=s=>tree.querySelector(s);
    let attempts=0,finish;
    const snap=(id,name)=>({docs:[{id,data:()=>({name})}]});
    win.query=path=>path;
    win.where=()=>{};
    win.getDocs=async path=>{
        if(path.endsWith('wordLibraries'))return snap('L','教材');
        if(path.endsWith('wordSubsets'))return snap('U','单元 1');
        attempts++;
        if(attempts===1)throw Error('模拟断网');
        if(attempts===2)return {docs:[]};
        if(attempts===3)return new Promise(resolve=>{finish=resolve});
        return {docs:[{id:'1',data:()=>({english:'new',chinese:'新'})}]};
    };
    const open=async()=>{
        await run("openWordLibraryModal('select-spell')");
        find('.library-header').click();await turn();
        find('.subset-checkbox').click();await turn();
    };
    win.localStorage.setItem('selectedLibraryWordsCache','[{"english":"old"}]');
    await open();
    assert.equal(el('confirm-library-selection-button').disabled,true);
    assert.equal(find('.subset-checkbox').checked,false);
    find('.picker-retry').click();await turn();
    assert.match(tree.textContent,/暂无单词/);
    assert.ok(find('.subset-checkbox').disabled);
    el('modal-close-button').click();
    await open();
    el('modal-close-button').click();
    await open();
    assert.equal(el('selected-word-count').textContent,'1');
    finish({docs:[]});await turn();
    assert.equal(el('selected-word-count').textContent,'1');
    assert.equal(find('.word-checkbox:checked').dataset.english,'new');
    assert.equal(win.localStorage.getItem('selectedLibraryWordsCache'),'[{"english":"old"}]');
    assert.equal(writes.length,0);
});

test('已选词复习在空范围可返回全部，保鲜练习严格限制在已确认词表',async t=>{
    const {init,el,run,sessions}=app(t);
    sessions.splice(0,sessions.length,{...session('1','A',true,0),sessionWords:['cat','dog'].map(english=>({english,chinese:'词',wasCorrect:true}))});
    await init();
    el('review-expand').click();
    assert.equal(el('review-details').hidden,false);
    const choose=scope=>el('review-details').querySelector('[data-scope="'+scope+'"]').click();
    choose('library');
    assert.ok(el('review-open-library-btn'));
    run("selectedLibraryWords=[{english:'tea'}];updateReviewCard()");
    assert.match(el('review-details').textContent,/已选单词暂无练习记录/);
    choose('all');
    run("selectedLibraryWords=[{english:'cat'}];words=[{english:'dog'}]");
    choose('library');
    el('review-extra-challenge-btn').click();
    await turn();
    assert.equal(el('quiz-section').style.display,'block');
    assert.deepEqual(Array.from(run('words'),w=>w.english),['cat']);
    assert.equal(el('review-details').hidden,true);
});

test('跟打可先作答，延迟词典仅请求一次，不清空答案、覆盖反馈或隐藏下一题',async t=>{
    const {init,run,win,el,writes}=app(t);await init();
    let release,requests=0;
    const waiting=new Promise(resolve=>{release=resolve});
    win.fetch=async (_url,options)=>{
        if(!options.body)return {ok:true,json:async()=>[]};
        const {action}=JSON.parse(options.body);
        assert.equal(action,'dictionary');
        requests++;
        await waiting;
        return {ok:true,json:async()=>({success:true,data:[{meta:{id:'zebra'},hwi:{hw:'ze*bra',prs:[{ipa:'mock'}]}}]})};
    };
    run("typingWordsRepetitionCount=5;showExampleSentenceEnabled=false");
    await run("words=[{english:'zebra',chinese:'斑马'}];launchHubExercise('library','typing-words')");
    await turn();
    assert.equal(requests,1);
    assert.match(el('progress').textContent,/第 1\/5 遍/);
    assert.equal(el('chinese-prompt').querySelector('.typing-english-target').textContent,'zebra');
    el('english-input').value='zebra';
    el('check-button').click();
    release();await turn();
    assert.equal(run("wordMetadataCache.get('zebra').phonetic"),'/mock/');
    assert.equal(el('english-input').value,'zebra');
    assert.equal(el('english-input').disabled,true);
    assert.equal(el('next-button').style.display,'block');
    el('next-button').click();
    assert.match(el('progress').textContent,/第 2\/5 遍/);
    assert.equal(el('chinese-prompt').querySelector('.typing-phonetic-badge').textContent,'/mock/');
    await run('showCompletionScreen()');
    assert.deepEqual(writes.map(s=>[s.score,s.totalWords]),[[1,1]]);
});

test('打字复习和即时重测只显示实际题量，不继承系统词库五遍设置',async t=>{
    const {init,run,el}=app(t);await init();
    run("typingWordsRepetitionCount=5;showExampleSentenceEnabled=false;wordMetadataCache.set('cat',{});wordMetadataCache.set('dog',{})");
    await run("launchReviewMode('typing',[{english:'cat'},{english:'dog'}])");
    assert.equal(el('progress').textContent,'第 1 / 2 题');
    await run("startImmediateRetest([{english:'dog'}])");
    assert.equal(el('progress').textContent,'第 1 / 1 题');
});

test('无日期和缺计时显式提示，分析题次、词数、正式与辅助成绩各有分母；切换空档案彻底清除内容',async t=>{
    const {init,run,el,sessions,writes}=app(t);
    const formal=session('first','A',false,0);
    const typing={...session('second','A',true,0),mode:'typing-words',totalDurationSeconds:null};
    typing.sessionWords[0].timeTakenSeconds=null;
    const undated={...session('old','A',true),endTime:null};
    sessions.splice(0,sessions.length,formal,typing,undated);
    const old=structuredClone(sessions);
    await init();
    const data=run('analyzeLearningData()');
    assert.deepEqual([data.totalSessions,data.totalWords,data.distinctWords,data.independentAttempts,data.independentCorrect,data.independentAccuracy,data.overallAccuracy],[2,2,1,1,0,0,0.5]);
    assert.deepEqual([data.totalDuration,data.timedSessions,data.timedWords,data.avgTimePerWord,data.trendDiff,data.undatedCount],[2,1,1,2,null,1]);
    run('showAnalysisPanel()');
    const panel=el('analysis-content');
    assert.match(panel.textContent,/2秒/);
    assert.match(panel.textContent,/时长覆盖 1 \/ 2 场/);
    assert.match(panel.textContent,/1 场缺少有效日期/);
    assert.match(panel.textContent,/累计满 6 个练习日/);
    assert.doesNotMatch(panel.textContent,/上升|下降/);
    assert.ok(panel.querySelector('.analysis-days').open);
    const stale=el('analysis-start');
    assert.ok(stale);
    run("applyProfile(allUserProfiles.find(p=>p.id==='b'))");
    assert.equal(panel.textContent,'');
    assert.equal(el('analysis-empty').style.display,'block');
    stale.click();
    assert.match(el('message-dialog-text').textContent,/档案已变化/);
    assert.equal(writes.length,0);
    assert.deepEqual(sessions,old);
});

test('平均用时和总时长均缺失时不显示零，分析推荐直接拼写并只写入当前档案的一场',async t=>{
    const {init,run,el,sessions,writes}=app(t);
    const task={...session('one','A',false,0),totalDurationSeconds:null};
    task.sessionWords[0].timeTakenSeconds=null;
    sessions.splice(0,sessions.length,task,session('other','B',false));
    const old=structuredClone(sessions);
    await init();
    run('showAnalysisPanel();googleTtsCheckbox.checked=merriamWebsterTtsCheckbox.checked=false;showExampleSentenceEnabled=false');
    assert.deepEqual(Array.from(el('analysis-content').querySelectorAll('.overview-val'),s=>s.textContent).slice(3,5),['未获取','未获取']);
    assert.deepEqual(Array.from(run('analyzeLearningData().practice.selected'),w=>w.english),['cat']);
    el('analysis-start').click();await turn();
    assert.equal(el('analysis-modal').style.display,'none');
    assert.equal(writes.length,0);
    await run("englishInput.value='cat';checkAnswer()");
    await run('showCompletionScreen()');
    assert.equal(writes.length,1);
    const [written]=writes;
    assert.deepEqual([written.mode,written.source,written.profileId,written.totalWords,written.score],['spelling','review','a',1,1]);
    assert.deepEqual(sessions.slice(1),old);
});

test('跨六个本地练习日的趋势显示百分点，包含无明细的旧成绩但不补造词和计时',async t=>{
    const {init,run,sessions,el}=app(t);
    const days=Array.from({length:6},(_,i)=>({
        id:'day'+i,profileName:'A',endTime:new Date(2025,5,i*2+1,12),practiceMode:'看词打字练习',
        sessionWords:[],totalWords:i===0 || i===5?10:1,score:i===0?0:i===5?10:1
    }));
    sessions.splice(0,sessions.length,...days);
    await init();
    run('showAnalysisPanel()');
    const data=run('analyzeLearningData()');
    assert.deepEqual([data.totalWords,data.distinctWords,data.summaryOnlyCount,data.timedWords,data.independentAccuracy,data.dailyTrend.length],[24,0,6,0,null,6]);
    assert.match(el('analysis-content').textContent,/上升 83.3 个百分点/);
    assert.equal(el('analysis-content').querySelectorAll('.analysis-trend-row').length,6);
    assert.equal(el('analysis-start'),null);
});

test('快速导入草稿改动、重开或稍后返回的上一个文件均不覆盖新版预览',async t=>{
    const {init,run,win,el,writes}=app(t);
    await init();
    await run('openQuickImportModal()');
    let release;
    win.slowFile={name:'first.txt',text:()=>new Promise(resolve=>{release=resolve;})};
    const pending=run('handleQuickImportFile(slowFile)');
    await run("handleQuickImportFile({name:'latest.txt',text:async()=>'dog 狗'})");
    release('cat 猫');
    await pending;
    assert.equal(el('qi-draft').value,'dog 狗');
    assert.equal(el('qi-preview-list').textContent,'dog — 狗');
    let complete;
    win.fetch=async()=>new Promise(resolve=>{complete=resolve;});
    const first=run('handleQuickImportAIAnalysis()');
    await turn();
    run("qiDraft.value='pear 梨';qiDraft.dispatchEvent(new Event('input'))");
    assert.ok(el('qi-save-button').hidden);
    await run('previewQuickImport()');
    complete({ok:true,json:async()=>({success:true,data:{libraryName:'过期',subsets:[{name:'旧分组',indices:[1]}]}})});
    await first;
    assert.equal(el('qi-ai-text').textContent,'');
    assert.equal(el('qi-preview-list').textContent,'pear — 梨');
    await run('closeQuickImportModal();openQuickImportModal()');
    assert.equal(el('qi-draft').value,'');
    assert.ok(el('qi-ai-confirm').hidden);
    assert.equal(writes.length,0);
});

test('校对阻止未知词义与分组漏词，双击确认只写一次，网络重试保持同一个请求号',async t=>{
    const {init,run,el,win,writes}=app(t);
    await init();
    await run('openQuickImportModal()');
    const draft=async text=>{
        el('qi-draft').value=text;
        el('qi-draft').dispatchEvent(new win.Event('input'));
        await run('previewQuickImport()');
    };
    const calls=mockCloud(win,action=>action==='translate'?[{english:'cat',chinese:'未识别'}]:{libraryName:'书',subsets:[{name:'甲',indices:[1]}]});
    await draft('cat#[未识别]');
    assert.match(el('qi-status').textContent,/第 1 行/);
    await draft('cat');
    assert.match(el('qi-status').textContent,/缺少可靠释义/);
    assert.ok(el('qi-save-button').hidden);
    await draft('cat 猫\ndog 狗');
    await run('handleQuickImportAIAnalysis()');
    assert.match(el('qi-status').textContent,/分组缺少/);
    assert.ok(el('qi-ai-confirm').hidden);
    assert.deepEqual(calls.map(r=>r.action),['translate','analyzeStructure']);
    await draft('## <b>标题</b>\ncat 猫\ndog 狗');
    await run('handleQuickImportAIAnalysis()');
    assert.equal(el('qi-ai-text').querySelector('b'),null);
    const attempts=[];
    win.fetch=async(_,options)=>{
        attempts.push(JSON.parse(options.body));
        if(attempts.length===1)throw Error('模拟丢失回执');
        return {ok:true,json:async()=>({success:true,data:{added:2,skipped:0,subsets:1,conflicts:[]}})};
    };
    el('qi-ai-confirm').click();
    el('qi-ai-confirm').click();
    await turn();
    assert.match(el('qi-status').textContent,/模拟丢失回执/);
    assert.equal(attempts.length,1);
    el('qi-ai-confirm').click();
    await turn();
    assert.equal(attempts.length,2);
    assert.equal(attempts[0].action,'importVocabulary');
    assert.match(attempts[0].data.requestId,/^[\da-f-]{36}$/i);
    assert.deepEqual(attempts[0],attempts[1]);
    assert.equal(el('quick-import-modal').style.display,'none');
    assert.equal(writes.length,0);
});

test('管理页连续两次保存后，远端新增的词阻止过时草稿覆盖已有词库',async t=>{
    const {init,run,win,el}=app(t);
    await init();
    const words=[{id:'w',english:'tea',chinese:'茶',subsetId:'unit',libraryId:'lib'}];
    win.where=()=>null;
    win.getDocs=async path=>({docs:path.endsWith('libraryWords')?words.map(({id,...row})=>({id,data:()=>row})):[]});
    win.remoteWords=words;
    run("allLibraries=[{id:'lib',userId:'device'}];selectedLibraryId='lib';selectedSubsetId='unit';subsetBaseline={id:'unit',snapshot:wordSnapshot(remoteWords)}");
    let commits=0;
    mockCloud(win,(action,data)=>{
        assert.equal(action,'manageVocabulary');
        assert.deepEqual(data.baseline,[['w','tea',words[0].chinese]]);
        words[0].chinese=data.words[0].chinese;commits++;
        return {added:0,updated:1,deleted:0,skipped:0,after:words};
    });
    const save=async text=>{
        el('subset-words-input').value=text;
        el('save-subset-words-button').click();
        await turn();
    };
    await save('tea#茶叶');
    await save('tea#茶水');
    assert.deepEqual([commits,words[0].chinese],[2,'茶水']);
    words.push({id:'new',english:'milk',chinese:'牛奶',subsetId:'unit',libraryId:'lib'});
    await save('tea#热茶');
    assert.match(el('message-dialog-text').textContent,/单元已被其他操作修改/);
    assert.deepEqual([commits,words[0].chinese,words[1].chinese],[2,'茶水','牛奶']);
});

test('121 个词按批次核对，合并同名单元，编辑后原分组作废，回执总数不符不提示成功',async t=>{
    const {init,run,el,win,writes}=app(t);
    await init();
    await run('openQuickImportModal()');
    const input=Array.from({length:121},(_,i)=>'token'+i);
    el('qi-draft').value=input.map(w=>w+'#词义'+w).join('\n');
    const calls=mockCloud(win,(action,data)=>action==='analyzeStructure'?{
        libraryName:'词库',subsets:[{name:'同一单元',indices:data.items.map((w,i)=>i+1)}]
    }:{added:120,skipped:0,conflicts:[],subsets:1});
    await run('previewQuickImport()');
    await run('handleQuickImportAIAnalysis()');
    assert.deepEqual(calls.map(r=>r.data.items.length),[120,1]);
    assert.deepEqual(calls.flatMap(r=>r.data.items.map(w=>w.english)),input);
    assert.equal(el('qi-ai-text').querySelectorAll('summary').length,1);
    assert.deepEqual(Array.from(el('qi-ai-text').querySelectorAll('li'),node=>node.textContent),input.map(w=>w+' — 词义'+w));
    el('qi-ai-confirm').click();
    await turn();
    assert.match(el('qi-status').textContent,/回执中的词数/);
    assert.equal(el('quick-import-modal').style.display,'flex');
    el('qi-draft').value='new 新';
    el('qi-draft').dispatchEvent(new win.Event('input'));
    assert.equal(el('qi-ai-text').textContent,'');
    assert.ok(el('qi-ai-confirm').hidden);
    assert.equal(writes.length,0);
});

test('四选一备用接口实测入参，译文不齐不泄露答案，AI 填空异常不记作答',async t=>{
    const {init,win,el,run,writes}=app(t);
    await init();
    const api=mockCloud(win,action=>action==='mcqOptionsDeepSeek' ?
        [{original_word:'cat',distractors:['cut','cap','cot']}] : []);
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','mcq')");
    assert.deepEqual(api.map(r=>r.action),['mcqOptions','mcqOptionsDeepSeek','translate']);
    assert.deepEqual(api[1].data.wordList,[{english:'cat'}]);
    assert.deepEqual(Array.from(el('mc-options-container').children,n=>n.textContent).sort(),['cap','cat','cot','cut']);
    assert.match(el('mc-feedback').textContent,/部分释义未获取/);
    run('goBackToMainMenu()');
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','sentence-blank')");
    assert.match(el('message-dialog-text').textContent,/填空题缺词/);
    assert.equal(writes.length,0);
});

const startSpelling = "words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','spelling')";
const correctCat = "englishInput.value='cat';checkAnswer()";

test('提前结算立刻冻结答题，点击下一题或回车都不改变本场明细与结果',async t=>{
    const {run,init,el,win,writes}=app(t); await init();
    let resume;
    const put=win.setDoc;
    win.setDoc=async(...args)=>{await new Promise(r=>{resume=r});return put(...args)};
    await run("words=[{english:'cat',chinese:'猫'},{english:'dog',chinese:'狗'}]; launchHubExercise('library','spelling')");
    await run("englishInput.value=words[0].english;checkAnswer()");
    el('next-button').click();
    const pending=run('showCompletionScreen()');await turn();
    assert.equal(el('quiz-section').inert,true);
    await run("englishInput.value=words[1].english;checkAnswer()");
    el('next-button').click();el('back-to-menu-button').click();
    assert.equal(run('words[1].wasCorrect'),null);
    assert.equal(run('currentWordIndex'),1);
    run('words[1].wasCorrect=true'); // 即使外部回调迟到，已冻结的快照仍不变
    resume();await pending;
    assert.equal(el('quiz-section').inert,false);
    assert.match(el('score-display').textContent,/共 1 道/);
    assert.deepEqual(writes.map(s=>[s.totalWords,s.score,s.sessionWords.length]),[[1,1,1]]);
});

test('归档或切换后结算重测失效，旧按钮及卡片转练习均不能把题目送给另一人',async t=>{
    const {run,init,el,win,writes}=app(t); await init();
    await run(startSpelling); await run("englishInput.value='dog';checkAnswer()");
    await run('showCompletionScreen()');
    const button=el('retest-session-wrong-btn');
    assert.ok(button);
    run("applyProfiles({docs:[{id:'a',data:()=>({name:'A',archivedAt:new Date()})},{id:'b',data:()=>({name:'B'})}]})");
    assert.equal(run('currentProfileId'),'b');
    assert.equal(el('retest-session-wrong-btn'),null);
    assert.match(el('completion-owner-note').textContent,/档案已变化/);
    button.click();
    assert.equal(run('practiceOwner.profileId'),'a');
    assert.deepEqual(writes.map(r=>r.profileId),['a']);
    run('goBackToMainMenu()');await turn();
    win.fetch=async()=>({ok:true,json:async()=>({success:true,data:null})});
    await run("launchReviewMode('flashcard',[{english:'cat',chinese:'猫'}])");
    await run('showFlashcard(1)');
    run('applyProfile(allUserProfiles[0])');
    assert.ok(el('flashcard-finish-practice-button').disabled);
    el('flashcard-finish-practice-button').click();
    assert.deepEqual(writes.map(r=>r.profileId),['a','b']);
});

test('写入失败可返回后重试，待存记录不跨档案，双击只保存原快照一次',async t=>{
    const {run,win,init,el,writes,sessions}=app(t);await init();
    const before=structuredClone(sessions),calls=[],put=win.setDoc;
    win.setDoc=async(path,data)=>{
        calls.push([path,data]);
        if(calls.length===1)throw Error('模拟拒绝');
        return put(path,data);
    };
    await run(startSpelling);await run(correctCat);
    await run('showCompletionScreen()');
    assert.equal(writes.length,0);
    assert.equal(run('isSavingSession'),false);
    assert.match(el('message-dialog-text').textContent,/重试保存/);
    assert.equal(el('pending-practice').hidden,false);
    el('message-dialog-close-button').click();
    el('restart-button').click();await turn();
    run('applyProfile(allUserProfiles[1])');
    assert.equal(el('pending-practice').hidden,true);
    el('retry-practice').click();await turn();
    assert.equal(calls.length,1);
    run('applyProfile(allUserProfiles[0])');
    el('retry-practice').click();el('retry-practice').click();await turn();
    assert.equal(calls.length,2);
    assert.equal(calls[0][0],calls[1][0]);
    assert.equal(calls[0][1].sessionWords,calls[1][1].sessionWords);
    assert.equal(el('pending-practice').hidden,true);
    assert.deepEqual(writes.map(r=>[r.profileId,r.score,r.sessionWords[0].english]),[['a',1,'cat']]);
    assert.deepEqual(sessions.slice(1),before);
});

test('写入后丢失回执仅核对原 ID，内容冲突保留待存项，任何情况都不覆盖',async t=>{
    for(const conflict of [true,false]){
        const {run,win,init,el,writes,sessions}=app(t);await init();
        const put=win.setDoc;
        let calls=0;
        win.setDoc=async(...args)=>{calls++; await put(...args); throw Error('模拟回执丢失')};
        await run(startSpelling);await run(correctCat);await run('showCompletionScreen()');
        if(conflict)sessions[0]={...sessions[0],sessionWords:[{...sessions[0].sessionWords[0],english:'dog'}]};
        const before=structuredClone(sessions);
        await el('retry-practice').onclick();
        assert.equal(calls,1);
        assert.equal(writes.length,1);
        assert.equal(el('pending-practice').hidden,!conflict);
        assert.deepEqual(structuredClone(sessions),before);
    }
});

test('部分缓存和本地未提交快照都不能宣告合并完成，保留原空间和身份',async t=>{
    for(const metadata of [{fromCache:true,hasPendingWrites:false},{fromCache:false,hasPendingWrites:true}]){
        const {run,init,win,el,base,sessions}=app(t);await init();
        mockCloud(win,()=>({status:'ok'}));
        const before=structuredClone(sessions);
        win.getDocsFromServer=async path=>({docs:[],metadata:path===base+'/practiceSessions'?metadata:{fromCache:false,hasPendingWrites:false}});
        await run("connectSpace('family',{merge:true})");
        assert.equal(run('syncCode'),'');
        assert.equal(run('currentProfileId'),'a');
        assert.equal(win.localStorage.getItem('vocabSyncCode'),null);
        assert.match(el('message-dialog-text').textContent,/原记录已保留/);
        assert.deepEqual(sessions,before);
    }
});

test('过大的跟打在展开前拦截，原题单可减少遍数继续，未生成残缺场次',async t=>{
    const {run,init,el,writes}=app(t);await init();
    await run("words=Array.from({length:2000},(_,i)=>({english:'word'+i,chinese:'中文释义'.repeat(10)}));typingWordsRepetitionCount=50;launchHubExercise('library','typing-words')");
    assert.match(el('message-dialog-text').textContent,/减少每词遍数/);
    assert.equal(run('words.length'),2000);
    assert.equal(run('practiceOwner'),null);
    assert.equal(writes.length,0);
    el('message-dialog-close-button').click();
    await run("typingWordsRepetitionCount=5;launchHubExercise('library','typing-words')");
    assert.equal(run('words.length'),10000);
    assert.equal(run('practiceOwner.profileId'),'a');
});

test('未补存的个人练习会阻止合并，补存成功后可重新验证',async t=>{
    const {run,win,init,el,writes}=app(t);await init();
    mockCloud(win,()=>({status:'ok'}));
    const put=win.setDoc;
    win.setDoc=async()=>{throw Error('模拟断网')};
    await run(startSpelling);await run(correctCat);await run('showCompletionScreen()');
    el('message-dialog-close-button').click();el('restart-button').click();await turn();
    await run("connectSpace('family',{merge:true})");
    assert.equal(run('syncCode'),'');
    assert.match(el('message-dialog-text').textContent,/先在原档案重试/);
    assert.equal(writes.length,0);
    win.setDoc=put;await el('retry-practice').onclick();
    assert.deepEqual(writes.map(s=>s.profileId),['a']);
    assert.equal(run('pendingPractice.size'),0);
});

test('错题明细首次展开逐行显示，全部展开、收起和再次展开不会遗漏或重复',async t=>{
    const {run,init,el,sessions}=app(t);
    const answers=Array.from({length:240},(_,i)=>({english:'term'+i,chinese:'含义'+i,wasCorrect:i%3!==0}));
    sessions[0].sessionWords=answers;
    await init();run("switchHubSegment('wrong')");
    const list=run("inlineWrongWordsSessionsList.querySelector('.session-words-list')");
    const header=run("inlineWrongWordsSessionsList.querySelector('.session-header')");
    const toggle=el('hub-wrong-btn-toggle-expand');
    assert.equal(list.children.length,0);
    toggle.click();
    assert.ok(list.classList.contains('show'));
    assert.deepEqual(Array.from(list.children,li=>li.textContent.trim()),answers.map(w=>w.english+': '+w.chinese));
    assert.equal(list.querySelectorAll('.incorrect').length,answers.filter(w=>!w.wasCorrect).length);
    toggle.click();assert.equal(list.classList.contains('show'),false);
    header.click();assert.equal(list.children.length,answers.length);
    assert.ok(list.classList.contains('show'));
});

test('填空结算等待写入并阻止提前返回，提交后重复点击不会再建记录',async t=>{
    const {run,init,el,win,writes}=app(t);await init();
    mockCloud(win,(_,data)=>data.words.map(w=>({word:w.english,sentence:'Try __ now.',chinese:w.chinese,distractors:['other','third','fourth']})));
    let release;
    const put=win.setDoc;
    win.setDoc=async(...args)=>{await new Promise(r=>{release=r});return put(...args)};
    await run("words=[{english:'tea',chinese:'茶'}];launchHubExercise('library','sentence-blank')");
    run("[...sbOptionsContainer.children].find(b=>b.textContent==='tea').click();sbNextButton.click();sbBackToMenuButton.click()");
    await turn();
    assert.equal(run('isSavingSession'),true);
    assert.equal(el('sb-restart-btn'),null);
    release();await turn();
    assert.ok(el('sb-restart-btn'));
    await run('showSbCompletion()');
    assert.deepEqual(writes.map(s=>[s.mode,s.totalWords,s.score]),[['sentence-blank',1,1]]);
});

test('错题填空生成失败不影响系统词库原题，下一场来源、释义和答题内容一致',async t=>{
    const {init,el,run,win,writes}=app(t);await init();
    const calls=mockCloud(win,()=>[]);
    run("applySelection([{english:'tea',chinese:'茶'}]); switchHubSegment('wrong')");
    el('hub-wrong-launch-btn').disabled=false;
    run("inlineWrongWordsSessionsList.querySelector('.wrong-session-checkbox').checked=true");
    await run("launchHubExercise('wrong','sentence-blank')");
    assert.deepEqual(calls[0].data.words.map(w=>w.english),['cat']);
    assert.match(el('message-dialog-text').textContent,/生成句子填空失败/);
    assert.equal(run('words[0].english'),'tea');
    el('message-dialog-close-button').click();
    await run("switchHubSegment('library'); launchHubExercise('library','spelling')");
    assert.equal(el('chinese-prompt').textContent,'茶');
    await run("englishInput.value='tea';checkAnswer()");
    await run('showCompletionScreen()');
    assert.deepEqual(writes.map(s=>[s.source,s.mode,s.sessionWords[0].english,s.score]),[['library','spelling','tea',1]]);
});

test('拼写和听写逐题记录，纯切换与混合作答有独立场次标签',async t=>{
    const {init,run,writes}=app(t);await init();
    await run(startSpelling);
    await run("toggleListeningDictation();englishInput.value='cat';checkAnswer()");
    await run('showCompletionScreen()');
    assert.equal(writes[0].mode,'dictation');
    assert.match(writes[0].practiceMode,/听音盲默/);
    run('goBackToMainMenu()');
    await run("words=[{english:'cat',chinese:'猫'},{english:'dog',chinese:'狗'}];launchHubExercise('library','spelling')");
    await run('englishInput.value=words[currentWordIndex].english;checkAnswer()');
    await run('nextButton.click();toggleListeningDictation();englishInput.value=words[currentWordIndex].english;checkAnswer()');
    await run('showCompletionScreen()');
    assert.equal(writes[1].mode,'mixed');
    assert.match(writes[1].practiceMode,/混合/);
    assert.deepEqual(Array.from(writes[1].sessionWords,w=>w.answerMode),['spelling','dictation']);
    assert.equal(run('isIndependentRecall(submittedSession)'),true);
});

test('缺译文的复习词给出听写提示，关闭自动朗读也不出现空白，保留 null',async t=>{
    const {init,run,el,writes}=app(t);await init();
    await run("launchReviewMode('spelling',[{english:'tiger',chinese:null}])");
    assert.match(el('chinese-prompt').textContent,/释义缺失，本题改为听写/);
    await run("englishInput.value='tiger';checkAnswer()");
    await run('showCompletionScreen()');
    assert.deepEqual(writes.map(s=>[s.source,s.mode,s.sessionWords[0].chinese]),[['review','dictation',null]]);
});

test('翻卡后旧请求迟到不会改变新卡、进度或已完成界面',async t=>{
    const {init,run,win,el}=app(t);await init();
    const release=new Map();
    win.fetch=async(_,options)=>{
        const {action,data}=JSON.parse(options.body);
        assert.equal(action,'flashcardData');
        return new Promise(resolve=>release.set(data.word,()=>resolve({ok:true,json:async()=>({success:true,data:{word:data.word}})})));
    };
    run("for(const en of ['cat','dog'])wordMetadataCache.set(en,{syllables:en})");
    await run("words=[{english:'cat',chinese:'猫'},{english:'dog',chinese:'狗'}];launchHubExercise('library','flashcard')");
    await turn();
    run('flashcardNextButton.click()');await turn();
    release.get('dog')();await turn();
    assert.match(el('flashcard-word').textContent,/dog/i);
    release.get('cat')();await turn();
    assert.match(el('flashcard-word').textContent,/dog/i);
    assert.match(run('flashcardProgress.textContent'),/2 \/ 2/);
    run('flashcardNextButton.click()');await turn();
    assert.equal(run('flashcardContent.style.display'),'none');
});

test('12 词填空分 10 和 2 词轮换，失败重试不跳过，显示与请求一致',async t=>{
    const {init,run,win,el}=app(t);await init();
    let fail=true;
    const calls=mockCloud(win,(_,data)=>fail?[]:data.words.map(w=>({
        word:w.english,sentence:'Try __ now.',chinese:w.chinese,distractors:['other','third','fourth']
    })));
    run("hubModePreferences.library='sentence-blank';applySelection(Array.from({length:12},(_,i)=>({english:'term'+i,chinese:'词义'+i})))");
    const begin=()=>run("launchHubExercise('library','sentence-blank')");
    assert.match(el('hub-library-launch-text').textContent,/本轮 10 词/);
    await begin();el('message-dialog-close-button').click();
    fail=false;await begin();run('goBackToMainMenu()');
    assert.match(el('hub-library-launch-text').textContent,/本轮 2 词/);
    await begin();run('goBackToMainMenu()');await begin();
    const groups=calls.filter(c=>c.action==='generateSentences').map(c=>c.data.words.map(w=>w.english));
    assert.deepEqual(groups.map(g=>g.length),[10,10,2,10]);
    assert.deepEqual(groups[0],groups[1]);
    assert.deepEqual(groups[0],groups[3]);
    assert.deepEqual(groups[1].concat(groups[2]),Array.from({length:12},(_,i)=>'term'+i));
});

test('键盘首次 A 计入本轮，逐键正确，只有主动填写公开昵称并确认才提交',async t=>{
    const {init,run,el,win}=app(t);await init();
    const calls=mockCloud(win,()=>null);
    run('startTypingPractice(); for(const key of alphabet) handleTypingKeyPress({key})');
    assert.deepEqual(Array.from(run('Object.entries(typingSessionStats.totalPresses)'),([k,v])=>[k,v]),
        Array.from('abcdefghijklmnopqrstuvwxyz',k=>[k,1]));
    assert.equal(run('Object.keys(typingSessionStats.errors).length'),0);
    assert.equal(calls.length,0);
    el('share-typing-score').click();
    assert.equal(el('score-nickname').value,'');
    el('publish-score').click();await turn();assert.equal(calls.length,0);
    el('score-nickname').value='小白熊';el('publish-score').click();await turn();
    assert.deepEqual(calls.map(({action,data})=>[action,data.user,data.consent]),[['typingScore','小白熊',true]]);
    assert.ok(calls[0].data.score>0);
});

test('旧记录缺明细未计分，无保存及结束日期的错题归档后明确告知保留数量',async t=>{
    const {init,sessions,run,el}=app(t);
    sessions.push({id:'undated',profileName:'A',sessionWords:[{english:'date',wasCorrect:false}]},
        {id:'empty',profileName:'A',practiceMode:'单词拼写',endTime:new Date(),score:1,totalWords:1});
    const original=structuredClone(sessions);
    await init();run("switchHubSegment('wrong')");
    assert.match(el('history-status').textContent,/1 场练习缺少逐词明细/);
    el('clear-wrong-words-button').click();
    assert.match(el('message-dialog-text').textContent,/1 场错题日期未知/);
    el('confirm-wrong-archive').click();await turn();
    assert.match(el('history-status').textContent,/1 场错题日期未知/);
    assert.deepEqual(Array.from(run('currentWrongSessions()'),s=>s.id),['undated']);
    assert.deepEqual(sessions,original);
});

test('三列 CSV 不发送翻译或保存，带引号的逗号仍可识别',async t=>{
    const {init,run,el,win}=app(t);await init();
    const calls=mockCloud(win,()=>[]);
    await run('openQuickImportModal()');
    el('qi-draft').value='English,Chinese,Notes\ntea,茶,饮品';
    await run('previewQuickImport()');
    assert.equal(calls.length,0);
    assert.match(el('qi-status').textContent,/两列/);
    assert.equal(run('qiPrepared'),null);
    el('qi-draft').value='English,Chinese\ntea,"茶,茶叶"';
    await run('previewQuickImport()');
    assert.equal(run('qiPrepared.words[0].chinese'),'茶,茶叶');
    assert.equal(calls.length,0);
});

test('再次开始前按词条 ID 核对释义，归档后不使用旧缓存也不误开随机练习',async t=>{
    const {init,win,run,el}=app(t);await init();
    let archived=false;
    win.where=()=>null;
    const original=win.getDocFromServer;
    win.getDocFromServer=async path=>path.includes('/profiles/')?original(path):({id:path.split('/').at(-1),exists:()=>true,
        data:()=>path.endsWith('/unit')?{name:'本单元',libraryId:'lib',archivedAt:archived?new Date():null}:{name:'新版'}});
    win.getDocsFromServer=async()=>({docs:[{id:'id',data:()=>({english:'tea',chinese:'茶叶',libraryId:'lib',subsetId:'unit'})}]});
    run("applySelection([{wordId:'id',english:'tea',chinese:'旧义',subsetId:'unit',libraryId:'lib'}])");
    await run("launchHubExercise('library','spelling')");
    assert.equal(el('chinese-prompt').textContent,'茶叶');
    assert.equal(JSON.parse(win.localStorage.getItem('selectedLibraryWordsCache'))[0].chinese,'茶叶');
    run('goBackToMainMenu()');archived=true;
    await run("launchHubExercise('library','mcq')");
    assert.equal(run('practiceOwner'),null);
    assert.match(el('message-dialog-text').textContent,/归档/);
    assert.deepEqual(JSON.parse(win.localStorage.getItem('selectedLibraryWordsCache')),[]);
});

test('私有选词缓存按身份隔离，切换范围不丢失旧公共选词',async t=>{
    const {init,run,win}=app(t);await init();
    run("applySelection([{english:'apple'}]);setLibraryScope('private');applySelection([{english:'milk'}])");
    assert.deepEqual(JSON.parse(win.localStorage.getItem('selectedLibraryWordsCache')),[{english:'apple'}]);
    await init('next');run("setLibraryScope('private')");
    assert.equal(run('words.length'),0);
    await init('device');
    assert.equal(run('libraryScope'),'private');
    assert.equal(run('words[0].english'),'milk');
    run("setLibraryScope('public')");
    assert.equal(run('words[0].english'),'apple');
});

test('旧页面直达新版，旧代码不会加载和写入无归属记录',async()=>{
    const {readFileSync}=await import('node:fs');
    for(const filename of ['index-old.html','index20260605.html','智能英语单词默写工具0802增加重命名功能.html']){
        const dom=new JSDOM(readFileSync(new URL('../'+filename,import.meta.url),'utf8'));
        const doc=dom.window.document;
        assert.equal(doc.querySelector('meta[http-equiv=refresh]').content,'0;url=./index.html');
        assert.equal(doc.querySelector('a').getAttribute('href'),'./index.html');
        assert.equal(doc.querySelectorAll('script').length,0);
        assert.ok(doc.querySelector('template').content.querySelector('script[type=module]'));
        dom.window.close();
    }
});

test('个人空间单次订阅，缓存提示、服务端核对、重试及同路径过期回调相互隔离',async t=>{
    const feeds=[];
    const {init,run,el,win,writes}=app(t,null,{onSnapshot:(path,options,next,fail)=>{
        if(!path.endsWith('/practiceSessions'))return ()=>{};
        assert.ok(options.includeMetadataChanges);
        const feed={next,fail,closed:false};
        feeds.push(feed);return ()=>{feed.closed=true};
    }});
    const data=(key,fromCache)=>({metadata:{fromCache},docs:[{id:key,data:()=>session(key,'A',false)}]});
    const get=win.getDocs;
    win.getDocs=path=>{assert.ok(!path.endsWith('/practiceSessions'));return get(path)};
    const starting=init();await turn();
    const [first]=feeds;
    first.next(data('cached',true));
    await starting;
    assert.equal(run('currentWrongSessions()[0].id'),'cached');
    assert.match(el('history-notice-text').textContent,/缓存/);
    first.next(data('server',false));
    assert.equal(el('history-notice').hidden,true);
    run('goBackToMainMenu();goBackToMainMenu()');
    assert.equal(feeds.length,1);
    first.fail(Error('listener interrupted'));
    assert.equal(first.closed,true);
    assert.equal(run('allPracticeSessions[0].id'),'server');
    assert.equal(el('retry-history').hidden,false);
    el('retry-history').click();el('retry-history').click();
    assert.equal(feeds.length,2);
    feeds[1].next(data('new',false));await turn();
    first.next(data('stale',false));first.fail(Error('late'));
    assert.equal(run('allPracticeSessions[0].id'),'new');
    assert.equal(el('history-notice').hidden,true);
    assert.equal(writes.length,0);
});

test('切换空间时首批记录失败保留个人历史，断开重连后旧回调不能覆盖同名共享空间',async t=>{
    const feeds=[];
    const {init,run,el,win,writes}=app(t,null,{onSnapshot:(path,opts,next,fail)=>{
        if(!path.endsWith('/practiceSessions'))return ()=>{};
        const feed={next,fail,closed:false};
        feeds.push(feed);
        if(path.includes('/device/'))queueMicrotask(()=>feed.next(snapshot('local')));
        return ()=>{feed.closed=true};
    }});
    const snapshot=id=>({docs:[{id,data:()=>session(id,'A',false)}]});
    mockCloud(win,()=>({status:'ok'}));
    await init();
    const connect=()=>run("connectSpace('family',{resume:true})");
    const refused=connect();await turn();
    feeds[1].fail(Error('read failed'));await refused;
    assert.equal(run('syncCode'),'');
    assert.equal(run('currentWrongSessions()[0].id'),'local');
    assert.equal(feeds[0].closed,false);
    assert.equal(feeds[1].closed,true);
    assert.match(el('message-dialog-text').textContent,/原记录已保留/);
    const ok=connect();await turn();
    feeds[2].next(snapshot('first'));await ok;
    assert.equal(feeds[0].closed,true);
    assert.equal(run('currentWrongSessions()[0].id'),'first');
    await run('leaveSharedSpace()');
    const again=connect();await turn();
    feeds[4].next(snapshot('second'));await again;
    feeds[2].next(snapshot('late'));
    feeds[2].fail({code:'permission-denied'});
    assert.equal(run('syncCode'),'family');
    assert.equal(run('currentWrongSessions()[0].id'),'second');
    assert.deepEqual(feeds.map(f=>f.closed),[true,true,true,true,false]);
    assert.equal(writes.length,0);
});

test('跨页错题选择、反选、展开、启动和切换档案均按完整列表核算',async t=>{
    const {init,run,el,win,sessions}=app(t);
    const source=Array.from({length:113},(_,i)=>({
        ...session('g'+i,'A',false),endTime:new Date(Date.UTC(2025,3,1)-i*60000),
        sessionWords:[{english:'term'+i,chinese:'含义'+i,wasCorrect:false}]
    }));
    sessions.splice(0,sessions.length,...source,session('b1','B',false));
    const before=structuredClone(sessions);
    await init();run("switchHubSegment('wrong')");
    const all=selector=>Array.from(win.document.querySelectorAll(selector));
    const ids=()=>Array.from(run('selectedWrongWords().words'),w=>w.english);
    const action=id=>el('hub-wrong-btn-'+id).click();
    const terms=source.map(s=>s.sessionWords[0].english);
    assert.equal(all('.wrong-session-checkbox').length,50);
    assert.equal(all('.session-words-list li').length,0);
    assert.deepEqual(ids(),terms);
    action('latest-1');assert.deepEqual(ids(),terms.slice(0,1));
    action('latest-3');action('invert');assert.deepEqual(ids(),terms.slice(3));
    assert.equal(el('hub-wrong-select-all-cb').indeterminate,true);
    all('.wrong-session-checkbox')[6].click();
    all('.session-header')[2].click();
    el('wrong-load-more').click();
    assert.equal(all('.wrong-session-checkbox').length,100);
    assert.equal(all('.session-words-list.show li').length,1);
    assert.deepEqual(ids(),terms.slice(3).filter(s=>s!=='term6'));
    action('toggle-expand');
    assert.equal(all('.session-words-list.show').length,0);
    action('toggle-expand');
    assert.equal(el('wrong-load-more'),null);
    assert.deepEqual(all('.session-words-list.show li .incorrect').map(n=>n.textContent.trim()),
        terms.map((s,i)=>s+': 含义'+i));
    action('deselect-all');
    assert.equal(el('hub-wrong-launch-btn').disabled,true);
    el('hub-wrong-select-all-cb').click();
    assert.deepEqual(ids(),terms);
    run("applyProfile(allUserProfiles[1])");
    assert.deepEqual(ids(),['cat']);
    assert.equal(all('.session-words-list li').length,0);
    run("applyProfile(allUserProfiles[0])");
    assert.equal(all('.wrong-session-checkbox').length,50);
    action('latest-3');action('invert');
    await run("launchHubExercise('wrong','spelling')");
    assert.deepEqual(Array.from(run('words'),w=>w.english).sort(),terms.slice(3).sort());
    assert.deepEqual(sessions,before);
});

test('复习缓存随历史和档案更新，跨日及熟记期满按当前时间重算',async t=>{
    const {init,run,win,sessions}=app(t);
    sessions.splice(0,sessions.length,{...session('mark','A',true,1),practiceMode:'标记熟记'},session('other','B',false));
    await init();
    win.reference=Date.now();
    const stat=days=>run("buildWordMemoryStats(practiceView().rows,new Date(reference+"+days+"*86400000)).get('cat')");
    assert.equal(stat(0).protectedByMark,true);
    assert.ok(!stat(31).protectedByMark);
    assert.equal(stat(0).stage,5);
    run("applyProfile(allUserProfiles[1])");
    assert.equal(stat(0).errorCount,1);
    run("applyProfile(allUserProfiles[0])");
    sessions.push(session('miss','A',false,0));
    await run('loadPracticeSessionsFromFirestore()');
    assert.ok(!stat(0).protectedByMark);
    assert.equal(stat(0).errorCount,1);
});

test('同步码拒写保留原空间及全部监听，档案 ID 不同且偏好不可用时仍整组切换',async t=>{
    const {win,init,run,el,listeners,base}=app(t,'first');
    mockCloud(win,()=>({status:'ok',canInvite:true}));
    const previous=base.replace('/device','/first'),next=base.replace('/device','/second');
    const get=win.getDocs, writes=[];
    win.getDocs=async path=>path===next+'/profiles'?
        {docs:[{id:'other',data:()=>({name:'家庭乙'})}]}:get(path);
    win.setDoc=async(path,data)=>writes.push([path.split('/practiceSessions/')[0],data.profileId,data.profileName]);
    await init();
    const original=new Map(listeners),prior=run('historyFeed');
    const proto=win.Storage.prototype,save=proto.setItem;
    proto.setItem=function(key,value){
        if(key==='vocabSyncCode')throw new win.DOMException('blocked','SecurityError');
        return save.call(this,key,value);
    };
    await run("connectSpace('second',{merge:false})");
    assert.deepEqual(listeners,original);
    assert.equal(run('historyFeed'),prior);
    assert.equal(prior.closed,false);
    assert.equal(run('syncCode'),'first');
    assert.equal(win.localStorage.getItem('vocabSyncCode'),'first');
    assert.equal(el('current-user-display').textContent,'A');
    assert.match(el('message-dialog-text').textContent,/无法保存同步码/);
    await run(startSpelling);await run(correctCat);await run('showCompletionScreen()');
    assert.deepEqual(writes,[[previous,'a','A']]);
    run('goBackToMainMenu()');
    proto.setItem=function(key,value){
        if(key!=='vocabSyncCode')throw new win.DOMException('quota','QuotaExceededError');
        return save.call(this,key,value);
    };
    proto.getItem=()=>{throw new win.DOMException('blocked','SecurityError')};
    await run("connectSpace('second',{merge:false})");
    assert.equal(prior.closed,true);
    assert.equal(run('syncCode'),'second');
    assert.equal(el('current-user-display').textContent,'家庭乙');
    assert.equal(run('currentProfileId'),'other');
    assert.equal(run('captureOwner().path'),next);
    for(const [path,listener] of original){
        if(path===run('TYPING_SCORES_DOC'))assert.equal(listeners.get(path),listener);
        else assert.equal(listeners.has(path),false,path);
    }
    original.get(previous+'/profiles')({docs:[]});
    listeners.get(next+'/settings/preferences')({exists:()=>true,data:()=>({soundEffects:false,listeningDictationDefault:false})});
    await run(startSpelling);await run(correctCat);await run('showCompletionScreen()');
    assert.deepEqual(writes,[[previous,'a','A'],[next,'other','家庭乙']]);
    proto.removeItem=()=>{throw new win.DOMException('blocked','SecurityError')};
    await run('leaveSharedSpace()');
    assert.equal(run('syncCode'),'');
    assert.equal(run('captureOwner().path'),base);
    assert.match(el('message-dialog-text').textContent,/未能清除同步码/);
});

test('注册目标空间监听中途失败时撤销新监听，旧档案、历史和偏好保持不变',async t=>{
    const {win,run,init,base,listeners}=app(t);
    await init();
    mockCloud(win,()=>({status:'ok'}));
    const original=new Map(listeners), listen=win.onSnapshot;
    win.onSnapshot=(path,...args)=>{
        if(path.endsWith('/settings/preferences'))throw Error('无法订阅');
        return listen(path,...args);
    };
    await run("connectSpace('family',{merge:false})");
    assert.deepEqual(listeners,original);
    assert.equal(run('captureOwner().path'),base);
    assert.equal(win.localStorage.getItem('vocabSyncCode'),null);
    assert.equal(run('currentProfileId'),'a');
    assert.equal(run('currentWrongSessions().length'),1);
    run("syncCode='mismatch'");
    assert.equal(run('captureOwner()'),null);
    assert.equal(run("beginSession({path:getUserDataPath(),userId,profileId:'a'},[{english:'cat'}])"),false);
});

test('直接换身份只保留已判分题，原身份已有的待存不丢失，恢复后逐场核对补存',async t=>{
    const {init,run,win,el,sessions,writes}=app(t);
    await init();
    const before=structuredClone(sessions), save=win.setDoc;
    win.setDoc=async()=>{throw Error('模拟未确认')};
    await run(startSpelling);await run(correctCat);await run('showCompletionScreen()');
    const first=run('[...pendingPractice.keys()][0]');
    run("goBackToMainMenu();setLibraryScope('private')");
    mockCloud(win,(_,data)=>data.words.map(w=>({
        word:w.english,sentence:'Try __ now.',chinese:w.chinese,distractors:['other','third','fourth']
    })));
    await run("words=[{english:'tea',chinese:'私有释义'},{english:'milk',chinese:'牛奶'}];launchHubExercise('library','sentence-blank')");
    run("[...sbOptionsContainer.children].find(b=>b.textContent==='other').click()");
    assert.equal(run('sbQuizData[0].wasCorrect'),false);
    await init('next');await turn();
    assert.equal(el('setup-section').style.display,'flex');
    assert.equal(el('sb-quiz-section').style.display,'none');
    assert.equal(run('sbQuizData.length'),0);
    assert.equal(el('sb-sentence').textContent,'');
    assert.equal(el('sb-options-container').childElementCount,0);
    assert.equal(el('identity-storage-warning').hidden,false);
    assert.equal(el('pending-practice').hidden,true);
    assert.equal(run('pendingPractice.size'),2);
    assert.equal(run('[...pendingPractice.keys()][0]'),first);
    win.setDoc=save;
    el('retry-practice').click();await turn();
    assert.deepEqual(sessions,before);
    await init();await turn();
    assert.equal(el('pending-practice').hidden,false);
    await el('retry-practice').onclick();
    assert.deepEqual(writes.map(s=>[s.userId,s.profileId,s.score,s.totalWords,s.sessionWords[0].english]),
        [['device','a',1,1,'cat'],['device','a',0,1,'tea']]);
    assert.equal(run('pendingPractice.size'),0);
    assert.deepEqual(sessions.slice(2),before);
});

test('切换身份清空题面、选项、例句、导入、弹窗和语音，迟到的例句与词典不能回填',async t=>{
    const {init,run,el,win,writes}=app(t);await init();
    const pending=[];
    let stopped=0,cancelled=0;
    win.fetch=async()=>new Promise(resolve=>pending.push(()=>resolve({ok:true,
        json:async()=>({success:true,data:{englishSentence:'secret',chineseSentence:'私有释义'}})})));
    await run(startSpelling);
    run(`speechRecognition={stop:()=>{}};isListeningForPronunciation=true;
         chinesePrompt.textContent=englishInput.value=qiDraft.value=wordInput.value='私有释义';
         englishExampleSentence.textContent=flashcardExampleEng.textContent=analysisContent.textContent='私有释义';
         quickImportModal.style.display='flex';showMessage('私有释义');`);
    win.speechSynthesis={cancel:()=>{cancelled++}};
    run("speechRecognition").stop=()=>{stopped++};
    const requests=run("Promise.all([preloadExampleSentence(words[0]),getWordMetadata('secretword')])");
    await turn();
    assert.ok(pending.length>=2);
    await init('next');
    for(const release of pending)release();
    await requests;await turn();
    assert.equal(stopped,1);
    assert.equal(cancelled,1);
    assert.equal(run('practiceOwner'),null);
    assert.equal(run('speechRecognition'),null);
    assert.equal(run('pendingPractice.size'),0);
    assert.equal(run('wordMetadataCache.size+exampleSentenceCache.size+pendingWordMetadata.size'),0);
    assert.equal(el('quiz-section').style.display,'none');
    assert.equal(el('quick-import-modal').style.display,'none');
    assert.equal(el('message-dialog').style.display,'none');
    assert.equal(win.document.body.textContent.includes('私有释义'),false);
    for(const id of ['word-input','english-input','qi-draft'])assert.equal(el(id).value,'');
    assert.deepEqual(writes,[]);
});

test('原身份已有保存请求时切换，迟到回执不重复入队、不结束新练习',async t=>{
    const {init,run,el,win}=app(t);await init();
    let finish;
    const writes=[];
    win.setDoc=async(path,record)=>{
        writes.push([path.split('/practiceSessions/')[0],record.userId]);
        await new Promise(resolve=>finish=resolve);
    };
    await run(startSpelling);await run(correctCat);
    const previous=run('showCompletionScreen()');await turn();
    assert.equal(run('pendingPractice.size'),1);
    const first=finish;
    await init('next');await turn();
    assert.equal(run('pendingPractice.size'),1);
    await run(startSpelling);await run(correctCat);
    const current=run('showCompletionScreen()');await turn();
    assert.equal(run('pendingPractice.size'),2);
    first();await previous;
    assert.equal(run('isSavingSession'),true);
    assert.equal(el('quiz-section').inert,true);
    assert.equal(el('completion-section').style.display,'none');
    finish();await current;
    assert.deepEqual(writes.map(([path,uid])=>[path.split('/').at(-1),uid]),[['device','device'],['next','next']]);
    assert.equal(run('pendingPractice.size'),0);
    assert.equal(run('practiceOwner.userId'),'next');
    assert.equal(el('completion-section').style.display,'block');
});

test('异步出题跨身份往返也不能恢复旧题或继续请求下一批',async t=>{
    const {init,run,win,el,writes}=app(t);
    await init();
    const calls=[];
    let finish;
    win.fetch=async(_,opts)=>{
        const {action}=JSON.parse(opts.body);
        calls.push(action);
        return new Promise(resolve=>finish=()=>resolve({ok:true,json:async()=>({success:true,data:[
            {word:'tea',sentence:'Try __ now.',chinese:'私有题',distractors:['other','third','fourth']}
        ]})}));
    };
    const request=run("startSentenceBlank('library',[{english:'tea',chinese:'私有题'}])");
    await turn();await init('next');await init('device');
    finish();await request;
    assert.deepEqual(calls,['generateSentences']);
    assert.equal(run('practiceOwner'),null);
    assert.equal(run('sbQuizData.length'),0);
    assert.equal(el('setup-section').style.display,'flex');
    assert.equal(el('message-dialog').style.display,'none');
    assert.equal(win.document.body.textContent.includes('私有题'),false);
    assert.deepEqual(writes,[]);
});

test('待核实清单只列原编号、日期和原因，未获取时间显式提示，切换后不残留',async t=>{
    const {run,init,el,sessions,profiles,writes}=app(t);
    sessions.push({id:'<em>旧编号</em>',profileName:'A',startTime:null,endTime:null,
        sessionWords:[{english:'secret',wasCorrect:false}]});
    profiles[0].createdAt=new Date('2000-01-01T00:00:00Z');
    const before=structuredClone(sessions);
    await init();
    assert.equal(el('history-review').hidden,false);
    const toggled=()=>new Promise(resolve=>el('history-review').addEventListener('toggle',resolve,{once:true}));
    const opened=toggled();
    el('history-review').open=true;
    await opened;
    const list=el('history-review-list');
    assert.equal(list.children.length,1);
    assert.match(list.textContent,/练习时间未获取.*缺少练习时间.*<em>旧编号<\/em>/);
    assert.doesNotMatch(list.textContent,/secret/);
    assert.equal(list.querySelector('em'),null);
    assert.deepEqual(sessions,before);
    const closed=toggled();
    run('resetSpace()');
    await closed;
    assert.equal(el('history-review').hidden,true);
    assert.equal(list.textContent,'');
    assert.deepEqual(writes,[]);
});

test('连接期间更换身份，旧验证回执不能修改新身份的连接或档案',async t=>{
    const {run,win,init,listeners,el}=app(t);
    await init();
    let finish;
    win.fetch=async()=>new Promise(resolve=>finish=()=>resolve({ok:true,json:async()=>({success:true,data:{status:'ok'}})}));
    const old=run("connectSpace('former',{merge:false})");await turn();
    await init('next');
    mockCloud(win,()=>({status:'ok'}));
    await run("connectSpace('current',{merge:false})");
    const retained=new Map(listeners);
    finish();await old;
    assert.equal(run('syncCode'),'current');
    assert.equal(win.localStorage.getItem('vocabSyncCode'),'current');
    assert.equal(run('captureOwner().userId'),'next');
    assert.deepEqual(listeners,retained);
    assert.match(el('message-dialog-text').textContent,/同步已连接/);
});

test('个人档案订阅同步改名和归档，切入共享空间后过期通知不能改档案',async t=>{
    const {init,run,base,win,listeners,profiles,el,writes}=app(t);
    await init();
    const send=listeners.get(base+'/profiles');
    assert.equal(typeof send,'function');
    const notify=()=>send({docs:profiles.map(({id,...data})=>({id,data:()=>data}))});
    profiles[0].name='已更名';notify();
    assert.equal(el('current-user-display').textContent,'已更名');
    await run(startSpelling);await run(correctCat);
    profiles[0].archivedAt=new Date();notify();
    assert.equal(run('currentProfileId'),'b');
    assert.equal(run('practiceOwner.profileId'),'a');
    assert.match(el('persistent-profile-display').textContent,/已更名/);
    await run('showCompletionScreen()');
    run('goBackToMainMenu()');await run(startSpelling);await run(correctCat);await run('showCompletionScreen()');
    assert.deepEqual(writes.map(w=>[w.profileId,w.profileName]),[['a','已更名'],['b','B']]);
    run('goBackToMainMenu()');
    mockCloud(win,()=>({status:'ok'}));
    await run("connectSpace('family',{merge:false})");
    assert.equal(listeners.has(base+'/profiles'),false);
    send({docs:[]});
    assert.equal(run('currentProfileId'),'b');
    await run('leaveSharedSpace()');
    assert.equal(typeof listeners.get(base+'/profiles'),'function');
    assert.notEqual(listeners.get(base+'/profiles'),send);
});

test('归档通知迟到和服务器未确认时拦住新开练习，恢复后不改写历史',async t=>{
    const {init,run,profiles,sessions,writes,win,el}=app(t);
    await init();
    const original=structuredClone(sessions), get=win.getDocFromServer;
    profiles[0].archivedAt=new Date();
    assert.equal(run('currentProfileId'),'a');
    await run(startSpelling);
    assert.equal(run('practiceOwner'),null);
    assert.equal(run('currentProfileId'),'b');
    assert.match(el('message-dialog-text').textContent,/档案已变化/);
    win.getDocFromServer=async()=>({metadata:{fromCache:true,hasPendingWrites:false}});
    await run("launchReviewMode('flashcard',[{english:'tea',chinese:'茶'}])");
    assert.equal(run('practiceOwner'),null);
    assert.match(el('message-dialog-text').textContent,/未能核对/);
    win.getDocFromServer=async()=>{throw Error('离线')};
    assert.equal(await run("markWordAsMastered('tea','茶')"),false);
    assert.deepEqual(sessions,original);assert.deepEqual(writes,[]);
    win.getDocFromServer=get;
    await run(startSpelling);
    assert.equal(run('practiceOwner.profileId'),'b');
    assert.deepEqual(sessions,original);
});

test('历史同名档案按编号提示，不能直接开练，原编号记录和同名档案均不合并',async t=>{
    const {init,run,profiles,sessions,writes,el}=app(t);
    profiles.push({id:'new-A',name:'ａ',legacyNames:[]});
    const before=structuredClone({profiles,sessions});
    await init();
    run('showSettingsModal()');
    assert.equal(el('profile-name-warning').hidden,false);
    for(const id of ['a','new-A'])assert.ok(el('settings-user-list').querySelector('[data-id="'+id+'"] .user-name').textContent.includes('编号 '+id));
    assert.equal(await run("createProfile('a')"),false);
    await run(startSpelling);
    assert.equal(run('practiceOwner'),null);
    assert.match(el('message-dialog-text').textContent,/同名档案/);
    assert.deepEqual(writes,[]);
    assert.deepEqual({profiles,sessions},before);
});

test('待存概览按当前身份和场次编号去重，跨档案只读索引，身份变化后丢弃过期清单',async t=>{
    const entries=[],reads=[];
    let release;
    const {init,run,win,el,base}=app(t,null,{pendingStorage:async(_,op,owner)=>{
        reads.push([op,owner.userId,owner.profileId??null]);
        if(op==='owners')return entries;
        if(op==='list')return [];
        throw Error('不应写入');
    }});
    Object.defineProperty(win,'indexedDB',{value:{}});
    entries.push({id:'local',userId:'device',path:base,profileId:'b'},
        {id:'other',userId:'device',path:base.replace('/device','/family'),profileId:'a'},
        {id:'foreign',userId:'unrelated',path:base,profileId:'b'});
    await init();await turn();
    run("pendingPractice.set('local',{entry:{id:'local',owner:{userId,path:getUserDataPath(),profileId:'b'},record:{answer:'秘密答案'}},local:true,busy:false});renderPendingPractice()");
    assert.match(el('pending-overview-text').textContent,/共有 2 场.*其中 2 场/);
    await el('pending-review').onclick();
    assert.equal(el('pending-groups').children.length,2);
    assert.doesNotMatch(el('pending-groups').textContent,/秘密答案|family|foreign/);
    assert.deepEqual(reads.filter(([op])=>op==='list'),[]);
    el('message-dialog-close-button').click();
    win.pendingStorage=async(_,op,owner)=>owner.userId==='device'?new Promise(resolve=>release=()=>resolve(entries)):[];
    const stale=run('restorePendingPractice()');
    await init('next');release();await stale;
    assert.equal(el('pending-overview').hidden,true);
    assert.equal(el('pending-practice').hidden,true);
    assert.equal(el('pending-overview-text').textContent,'');
    assert.equal(run('pendingPractice.size'),1);
});

test('公共随机出题逐次核对新义与单元，未确认快照不复用旧题，旧版随机选择入口同样拦截',async t=>{
    const {init,run,win,el,writes}=app(t);await init();
    const calls=mockCloud(win,(action,data)=>{
        assert.equal(action,'generateSentences');
        return data.words.map(w=>({word:w.english,sentence:'Try __ now.',chinese:w.chinese,distractors:['fox','pear','ant']}));
    });
    const rows={
        wordLibraries:[{id:'lib',name:'词库'}],wordSubsets:[{id:'unit',libraryId:'lib',name:'单元'}],
        libraryWords:[{id:'a',english:'tea',chinese:'旧义',libraryId:'lib',subsetId:'unit'},
            {id:'b',english:'bad',chinese:'已移除',libraryId:'lib',subsetId:'unit',removedAt:new Date()},
            {id:'c',english:'wrong',chinese:'归属不明',libraryId:'other',subsetId:'unit'}]
    };
    let cached=false;
    const reads=[];
    win.getDocsFromServer=async path=>{
        const key=path.split('/').at(-1);reads.push(key);
        return {metadata:{fromCache:cached,hasPendingWrites:false},docs:rows[key].map(({id,...data})=>({id,data:()=>data}))};
    };
    const source=()=>run("launchHubExercise('library','sentence-blank')");
    await source();run('goBackToMainMenu()');
    rows.libraryWords[0].chinese='新义';
    await run("startSentenceBlank('library',[])");run('goBackToMainMenu()');
    assert.deepEqual(calls.map(c=>c.data.words),[[{english:'tea',chinese:'旧义'}],[{english:'tea',chinese:'新义'}]]);
    rows.wordSubsets[0].archivedAt=new Date();
    await source();
    assert.match(el('message-dialog-text').textContent,/没有可用/);
    el('message-dialog-close-button').click();
    run("mcQuizRadio.checked=true;document.querySelector('input[name=mc-source][value=random]').checked=true;randomWordCountInput.value='1';startButton.disabled=false;startButton.click()");
    await turn();
    assert.match(el('message-dialog-text').textContent,/没有可用/);
    cached=true;
    rows.wordSubsets[0].archivedAt=null;
    await run("launchHubExercise('library','mcq')");
    assert.match(el('message-dialog-text').textContent,/暂停随机出题/);
    assert.equal(run('practiceOwner'),null);
    assert.equal(calls.length,2);
    assert.deepEqual(reads,Array.from({length:5},()=>['wordLibraries','wordSubsets','libraryWords']).flat());
    assert.deepEqual(writes,[]);
});

test('创建后列表仍是旧值时按服务端编号确认，回执不符时不替换当前档案',async t=>{
    const {init,run,win,base,sessions,writes}=app(t);
    await init();
    const before=structuredClone(sessions),seen=[];
    mockCloud(win,(action,data)=>{
        assert.equal(action,'manageProfile');
        return {id:data.name==='小蓝'?'blue':'red',name:data.name};
    });
    win.getDocFromServer=async path=>{
        seen.push(path);
        return {exists:()=>true,data:()=>({name:'小蓝'}),metadata:{fromCache:false,hasPendingWrites:false}};
    };
    assert.equal(await run("createProfile('小蓝')"),true);
    assert.equal(run('currentProfileId'),'blue');
    assert.deepEqual((await win.getDocs(base+'/profiles')).docs.map(d=>d.id),['a','b']);
    await assert.rejects(run("createProfile('小红')"),/档案状态已变化/);
    assert.equal(run('currentProfileId'),'blue');
    assert.deepEqual(seen,[base+'/profiles/blue',base+'/profiles/red']);
    assert.deepEqual(sessions,before);assert.deepEqual(writes,[]);
});

test('随机题取词中更换词库范围时丢弃迟到结果并关闭加载提示，开场核对失败不残留上一档案的练习词',async t=>{
    const {init,run,win,el,writes}=app(t);
    await init();
    const releases=[];
    win.getDocsFromServer=()=>new Promise(resolve=>releases.push(()=>resolve({docs:[],metadata:{fromCache:false,hasPendingWrites:false}})));
    const late=run("launchHubExercise('library','mcq')");
    await turn();
    assert.equal(el('loader').style.display,'flex');
    assert.equal(releases.length,3);
    run("setLibraryScope('private')");
    releases.forEach(f=>f());await late;
    assert.equal(el('loader').style.display,'none');
    assert.equal(run('practiceOwner'),null);
    win.getDocFromServer=async()=>{throw Error('断网')};
    await run("launchReviewMode('flashcard',[{english:'tea',chinese:'茶'}])");
    assert.equal(run('practiceOwner'),null);
    assert.equal(run('words.length'),0);assert.equal(run('originalWords.length'),0);
    assert.deepEqual(writes,[]);
});

test('其他标签页移除待存副本后只在服务端确认原场次逐题相同才消除提醒，冲突和未找到均保留',async t=>{
    const {init,run,base,el,sessions,writes,win}=app(t,null,{pendingStorage:async()=>[]});
    Object.defineProperty(win,'indexedDB',{value:{}});
    await init();
    const before=structuredClone(sessions), owner={userId:'device',path:base,profileId:'a'};
    const record={...sessions[0],userId:owner.userId,profileId:owner.profileId};
    delete record.id;
    win.entries=['saved','conflict','absent'].map(id=>({id,owner,record}));
    run("for(const entry of entries)pendingPractice.set(entry.id,{entry,local:true,busy:false})");
    const seen=[];
    win.getDocFromServer=async path=>{
        seen.push(path);
        const id=path.split('/').at(-1);
        const data=structuredClone(record);
        if(id==='conflict')data.sessionWords[0].english='与原文不同';
        return {id,exists:()=>id!=='absent',metadata:{fromCache:false,hasPendingWrites:false},data:()=>data};
    };
    await run('restorePendingPractice()');
    assert.deepEqual([...run('pendingPractice.keys()')],['conflict','absent']);
    assert.deepEqual(seen.sort(),win.entries.map(e=>base+'/practiceSessions/'+e.id).sort());
    assert.match(el('pending-practice-text').textContent,/2 场.*请勿关闭/);
    assert.deepEqual(sessions,before);assert.deepEqual(writes,[]);
});

function localDraftFixture(t){
    const drafts=new Map(),pending=new Map(),held=new Set();
    const belongs=(a,b)=>['userId','path','profileId'].every(k=>a[k]===b[k]);
    const store={
        async list(owner){return [...drafts.values()].map(d=>structuredClone(d.summary)).filter(s=>belongs(s.owner,owner))},
        async read(id){return structuredClone(drafts.get(id)??{summary:null,paper:null,steps:[]})},
        async save(summary,cursor,updates=[],paper=null){
            const prior=drafts.get(summary.id);
            const results=new Map((prior?.steps.slice(1)??[]).map(s=>[s.index,s]));
            for(const step of updates)results.set(step.index,step);
            drafts.set(summary.id,structuredClone({summary,paper:paper??prior.paper,steps:[cursor,...results.values()]}));
        },
        async remove(id){drafts.delete(id)}
    };
    async function open(){
        const page=app(t,null,{
            openDraftStore:async()=>store,
            claimPracticeDraft:async(_,id)=>{
                if(held.has(id))return null;
                held.add(id);
                return ()=>held.delete(id);
            },
            pendingStorage:async(_,op,owner,entry)=>{
                if(op==='put')return pending.set(entry.id,structuredClone(entry));
                if(op==='delete')return pending.delete(entry.id);
                if(op==='owners')return [...pending.values()].map(e=>({id:e.id,...e.owner})).filter(o=>o.userId===owner.userId);
                if(op==='list')return [...pending.values()].filter(e=>belongs(e.owner,owner)).map(e=>structuredClone(e));
                throw Error('未知待存操作');
            }
        });
        Object.defineProperty(page.win.navigator,'locks',{value:{}});
        Object.defineProperty(page.win,'indexedDB',{value:{}});
        await page.init();await turn();
        return page;
    }
    return {drafts,store,pending,open};
}

test('隔日恢复保留开场时间，答题用时与总时长均排除中断，重复提交也只计一场',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const first=await open();
    await first.run(startSpelling);
    first.el('english-input').value='ca';
    first.el('english-input').dispatchEvent(new first.win.Event('input'));
    await first.run('closeDraft(takeDraft(),false)');
    const [[id,d]]=drafts;
    const started=d.paper.startedAt-=86400000;
    d.steps[0].elapsed=4200;
    d.steps[0].questionMs=1300;
    const {run,el,writes,sessions}=await open();
    const before=structuredClone(sessions);
    assert.equal(el('draft-list').childElementCount,1);
    el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.equal(el('english-input').value,'ca');
    assert.deepEqual(sessions,before);
    assert.equal(pending.size,0);
    await run(correctCat);await run('Promise.all([showCompletionScreen(),showCompletionScreen()])');await turn();
    assert.deepEqual(sessions.slice(1),before);
    assert.equal(sessions[0].id,id);
    assert.equal(+writes[0].startTime,started);
    assert.ok(writes[0].totalDurationSeconds>=4.2 && writes[0].totalDurationSeconds<60);
    const time=writes[0].sessionWords[0].timeTakenSeconds;
    assert.ok(time>=1.3 && time<60);
    assert.deepEqual([drafts.size,pending.size,writes.length],[0,0,1]);
});

test('当前身份无法打开其他身份的草稿，服务器已有同号成绩或离线时停止恢复并保留双方原件',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const first=await open();
    await first.run(startSpelling);await first.run(correctCat);await first.run('closeDraft(takeDraft(),false)');
    const [[id,d]]=drafts;
    const copy=structuredClone(d);
    const {el,run,win,init,sessions,writes}=await open();
    sessions.push(session(id,'A',false));
    const before=structuredClone(sessions);
    el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.match(el('message-dialog-text').textContent,/已有同编号/);
    assert.equal(run('practiceOwner'),null);
    const get=win.getDocFromServer;
    win.getDocFromServer=path=>path.includes('/profiles/')?get(path):Promise.reject(Error('未连接'));
    el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.match(el('message-dialog-text').textContent,/已保留本机草稿/);
    win.getDocFromServer=get;
    await init('another');await turn();
    assert.equal(el('draft-list').childElementCount,0);
    assert.equal(el('practice-drafts').hidden,true);
    assert.equal(run('practiceOwner'),null);
    assert.deepEqual(drafts.get(id),copy);
    assert.deepEqual(sessions,before);
    assert.equal(writes.length,0);
});

test('草稿和待存交接中断，重试成功后只清理逐题相同的草稿，异文保留且禁止重复结算',async t=>{
    for(const changed of [false,true]){
        const {store,drafts,pending,open}=localDraftFixture(t);
        const first=await open();
        await first.run(startSpelling);await first.run(correctCat);
        const [[id,d]]=drafts;
        const remove=store.remove;
        store.remove=async()=>{throw Error('模拟草稿清理失败')};
        first.win.setDoc=async()=>{throw Error('模拟断网')};
        await first.run('showCompletionScreen()');await turn();
        assert.deepEqual([...drafts.keys()],[id]);
        assert.deepEqual([...pending.keys()],[id]);
        assert.equal(first.writes.length,0);
        store.remove=remove;
        if(changed)d.paper.questions[0].english='dog';
        const kept=structuredClone(d);
        const {el,writes,sessions}=await open();
        const before=structuredClone(sessions);
        assert.equal(el('practice-drafts').hidden,true);
        await el('retry-practice').onclick();await turn();
        assert.deepEqual(sessions.slice(1),before);
        assert.deepEqual([sessions[0].id,writes.length,writes[0].sessionWords[0].english,pending.size],[id,1,'cat',0]);
        if(changed){
            assert.deepEqual(drafts.get(id),kept);
            el('draft-list').querySelector('.resume-draft').click();await turn();
            assert.match(el('message-dialog-text').textContent,/已有同编号/);
            assert.equal(writes.length,1);
        }else assert.equal(drafts.size,0);
    }
});

test('浏览器不支持草稿或写入空间不足时提示关闭风险，仍可正常结算并保留旧成绩',async t=>{
    for(const quota of [false,true]){
        const {open,store}=localDraftFixture(t);
        const page=quota?await open():app(t,null,{pendingStorage:async()=>[]});
        const {run,el,win,sessions,writes}=page;
        if(!quota)await page.init();
        const before=structuredClone(sessions);
        await run(startSpelling);
        if(quota){
            assert.equal(el('draft-warning').hidden,true);
            store.save=async()=>{throw Error('模拟配额不足')};
        }
        await run(correctCat);await turn();
        assert.match(el('draft-warning').textContent,/请勿刷新或关闭/);
        const closing=new win.Event('beforeunload',{cancelable:true});
        win.dispatchEvent(closing);
        assert.equal(closing.defaultPrevented,true);
        await run('showCompletionScreen()');await turn();
        assert.deepEqual(writes.map(row=>[row.score,row.totalWords]),[[1,1]]);
        assert.deepEqual(sessions.slice(1),before);
        const after=new win.Event('beforeunload',{cancelable:true});
        win.dispatchEvent(after);
        assert.equal(after.defaultPrevented,false);
    }
});

async function openTestSheet(page,source='cat#猫\npear#梨'){
    const {el,run}=page;
    el('word-input').value=source;
    await run("launchHubExercise('custom','worksheet')");
    assert.equal(el('worksheet-section').style.display,'block');
    el('sheet-config').querySelector('[data-output="online"]').click();
    el('sheet-generate').click();
    await turn();
    assert.equal(el('sheet-exam').hidden,false);
    return (index,text)=>{
        const input=el('sheet-rows').querySelectorAll('input')[index];
        input.value=text;
        input.dispatchEvent(new page.win.Event('input',{bubbles:true}));
    };
}

test('生成试卷只读原词，切换档案后移除上一个学员的题面及打印状态',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const {el,run,profiles,sessions,writes,win}=await open();
    const original=structuredClone(sessions);
    const list=[{english:'pear',chinese:'梨 <img src=x>'},{english:'bad',chinese:null}];
    win.testWords=structuredClone(list);
    run('applySelection(testWords)');
    await run("launchHubExercise('library','worksheet')");
    assert.equal(el('sheet-rows').rows.length,1);
    assert.match(el('sheet-source').textContent,/未出题 1 词.*bad/);
    assert.equal(el('sheet-rows').querySelector('img'),null);
    assert.equal(win.document.body.classList.contains('sheet-print'),true);
    assert.deepEqual(win.testWords,list);
    run('applyProfile(allUserProfiles[1])');await turn();
    assert.equal(run('currentProfileId'),profiles[1].id);
    assert.equal(el('sheet-rows').childElementCount,0);
    assert.equal(win.document.body.classList.contains('sheet-print'),false);
    assert.equal(run('worksheet'),null);
    assert.deepEqual([drafts.size,pending.size,writes.length],[0,0,0]);
    assert.deepEqual(sessions,original);
});

test('试卷中途切换身份不计分，原学员可继续，双击交卷只写入一场且保留原来所有成绩',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const page=await open(), type=await openTestSheet(page);
    type(1,'pa');type(1,'pear');type(0,'hat');
    await page.init('other');await turn();
    assert.deepEqual([drafts.size,pending.size,page.writes.length],[1,0,0]);
    assert.equal(page.el('sheet-rows').textContent,'');
    assert.equal(page.el('draft-list').childElementCount,0);
    const [[id]]=drafts;
    const {el,run,writes,sessions}=await open();
    const original=structuredClone(sessions);
    el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.deepEqual(Array.from(el('sheet-rows').querySelectorAll('input'),i=>i.value),['hat','pear']);
    assert.equal(run('practiceOwner.profileId'),'a');
    const submit=el('sheet-submit');
    await Promise.all([submit.onclick(),submit.onclick()]);await turn();
    assert.deepEqual([writes.length,drafts.size,pending.size],[1,0,0]);
    assert.deepEqual([sessions[0].id,sessions[0].profileId,sessions[0].userId,sessions[0].score],[id,'a','device',1]);
    assert.deepEqual(sessions.slice(1),original);
});

test('错题试卷再出卷保留原题的全部答案，二次作答可写另一同义词',async t=>{
    const {open}=localDraftFixture(t);
    const page=await open(), {el,run,sessions,writes}=page;
    const type=await openTestSheet(page,'big#大的\nlarge#大的\npear#梨');
    type(0,'small');type(1,'pear');
    await el('sheet-submit').onclick();await turn();
    assert.equal(writes[0].score,1);
    const original=structuredClone(sessions);
    run("goBackToMainMenu();switchHubSegment('wrong')");
    el('hub-wrong-btn-latest-1').click();
    await run("launchHubExercise('wrong','worksheet')");
    assert.deepEqual(structuredClone(run('worksheet.items')),[
        {english:'big',chinese:'大的',accepted:['big','large']}
    ]);
    el('sheet-config').querySelector('[data-output="online"]').click();
    el('sheet-generate').click();await turn();
    type(0,' LARGE ');
    await el('sheet-submit').onclick();await turn();
    assert.deepEqual(writes.map(r=>[r.source,r.score,r.totalWords]),[['custom',1,2],['wrong',1,1]]);
    assert.equal(writes[1].sessionWords[0].english,'large');
    assert.deepEqual(structuredClone(sessions.slice(1)),original);
});

test('错题试卷按选中场次保留同词不同义，重复词义合并，旧题和其他练习保持兼容',async t=>{
    const {init,run,el,sessions}=app(t);
    const wrong=(english,chinese,extra={})=>({english,chinese,wasCorrect:false,...extra});
    const rows=[
        [wrong('bank','河岸'),wrong('flower','花朵'),wrong('pear','梨',{wasCorrect:true})],
        [wrong('bank','银行'),wrong('BANK','河岸'),wrong('flower','花儿')],
        [wrong('bank','银行'),wrong('cat','猫',{accepted:['wrong','fake']})]
    ];
    sessions.splice(0,sessions.length,...rows.map((sessionWords,i)=>({
        ...session('r'+i,'A',false),endTime:new Date(1700000000000-i*1000),sessionWords
    })),session('other','B',false));
    const before=structuredClone(sessions);
    await init();run("switchHubSegment('wrong')");
    const preview=async action=>{
        el('hub-wrong-btn-'+action).click();
        await run("launchHubExercise('wrong','worksheet')");
        const items=structuredClone(run('worksheet.items'));
        run('closeWorksheetPreview()');await turn();
        return items.map(q=>[q.chinese,q.accepted]);
    };
    const latest=[['河岸',['bank']],['花朵',['flower']]];
    assert.deepEqual(await preview('latest-1'),latest);
    assert.deepEqual(await preview('select-all'),[...latest,['银行',['bank']],['花儿',['flower']],['猫',['cat']]]);
    assert.deepEqual(Array.from(run('selectedWrongWords().words'),w=>w.english.toLowerCase()),['bank','flower','cat']);
    assert.deepEqual(sessions,before);
});

test('在线试卷拒绝错误的已填数量、冒用的答案或被伪判分的草稿，保留副本',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const initial=await open(), type=await openTestSheet(initial);
    type(1,'pear');
    await initial.el('sheet-back').onclick();await turn();
    const [[id,original]]=drafts;
    for(const change of [d=>d.summary.answered=0,d=>d.paper.questions[1].accepted=['apple'],d=>d.steps[1].wasCorrect=true]){
        const altered=structuredClone(original);change(altered);
        drafts.set(id,structuredClone(altered));
        const {el,writes,run}=await open();
        el('draft-list').querySelector('button').click();await turn();
        assert.match(el('message-dialog-text').textContent,/保留本机草稿/);
        assert.equal(run('practiceOwner'),null);
        assert.deepEqual(drafts.get(id),altered);
        assert.deepEqual([pending.size,writes.length],[0,0]);
    }
});

test('试卷保存回执不明时按场次核对，同步确认后清除匹配草稿，不重写服务器原件',async t=>{
    const {open,drafts,pending,store}=localDraftFixture(t);
    const page=await open(), type=await openTestSheet(page,'large#大的\nbig#大的\ntea#茶');
    type(0,'big');type(1,'coffe');
    const put=page.win.setDoc, remove=store.remove;
    store.remove=async()=>{throw Error('模拟清理中断')};
    page.win.setDoc=async(...args)=>{await put(...args);throw Error('模拟回执中断')};
    await page.el('sheet-submit').onclick();await turn();
    assert.deepEqual([drafts.size,pending.size,page.writes.length],[1,1,1]);
    const original=structuredClone(page.sessions);
    store.remove=remove;
    page.run('goBackToMainMenu()');await turn();
    await page.el('retry-practice').onclick();await turn();
    assert.deepEqual([drafts.size,pending.size,page.writes.length],[0,0,1]);
    assert.deepEqual(structuredClone(page.sessions),original);
});

test('升级前没有候选列表的试卷待存单按原格式补存，旧草稿核对后清理',async t=>{
    const {open,drafts,pending,store}=localDraftFixture(t);
    const page=await open(), type=await openTestSheet(page,'big#大的\nlarge#大的');
    const {win,el,run,sessions,writes}=page;
    const original=structuredClone(sessions);
    const {buildSession,setDoc}=win, remove=store.remove;
    win.buildSession=options=>{
        const record=buildSession(options);
        for(const w of record.sessionWords)delete w.accepted;
        return record;
    };
    store.remove=async()=>{throw Error('模拟关闭页面时草稿尚未清理')};
    win.setDoc=async()=>{throw Error('模拟旧版保存中断')};
    type(0,'small');
    await el('sheet-submit').onclick();await turn();
    assert.deepEqual([drafts.size,pending.size,writes.length],[1,1,0]);
    const [[id,entry]]=pending;
    assert.ok(!('accepted' in entry.record.sessionWords[0]));
    win.buildSession=buildSession;win.setDoc=setDoc;store.remove=remove;
    run('goBackToMainMenu()');await turn();
    await el('retry-practice').onclick();await turn();
    assert.deepEqual([drafts.size,pending.size,writes.length],[0,0,1]);
    assert.equal(sessions[0].id,id);
    assert.deepEqual(structuredClone(writes[0].sessionWords),entry.record.sessionWords);
    assert.deepEqual(sessions.slice(1),original);
});
