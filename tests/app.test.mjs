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
    assert.equal(due(0),1); // 测试档案中的原词义是“示例”
    await run("markWordAsMastered('cat','示例')");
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

const typeValue=(el,win,value)=>{
    const input=el('english-input');
    input.value=value;
    input.dispatchEvent(new win.InputEvent('input',{bubbles:true}));
};

test('看词打字未完成不计错，快速连打不吞下一遍首字母，提前退出只结算完成遍次',async t=>{
    const {init,run,writes,el,win,sessions}=app(t);await init();
    const prior=structuredClone(sessions);
    run("wordMetadataCache.set('cat',{syllables:'cat'});typingWordsRepetitionCount=3;showExampleSentenceEnabled=false");
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
    assert.equal(run('words.length'),3);
    const type=value=>typeValue(el,win,value);
    type('C');type('CA');
    el('english-input').dispatchEvent(new win.KeyboardEvent('keyup',{key:'Enter'}));
    el('check-button').click();
    assert.equal(run('words[0].wasCorrect'),null);
    type('CAT');type('c');
    assert.equal(run('currentWordIndex'),1);
    assert.equal(el('chinese-prompt').querySelector('.current').textContent,'a');
    type('ca');type('cat');type('d');
    assert.equal(run('currentWordIndex'),2);
    assert.equal(run('words[2].wasCorrect'),null);
    assert.equal(el('chinese-prompt').querySelector('.missed').textContent,'c');
    await run('showCompletionScreen()');
    assert.equal(writes.length,1);
    assert.deepEqual(Array.from(writes[0].sessionWords,w=>w.wasCorrect),[true,true]);
    assert.deepEqual([writes[0].mode,writes[0].totalWords,writes[0].accuracy],['typing-words',2,1]);
    assert.deepEqual(sessions.slice(1),prior);
    assert.equal(run('typingRound'),null);
});

test('跟打重试只在最终正确时计一次，保留旧错题、正式分和重打用时',async t=>{
    const {init,run,writes,el,win,sessions}=app(t);
    sessions.splice(0,sessions.length,session('old','A',false));
    const prior=structuredClone(sessions);
    await init();
    run("wordMetadataCache.set('cat',{});showExampleSentenceEnabled=false");
    await run("launchReviewMode('typing',[{english:'cat',chinese:'猫'}])");
    const initial=run('wordStartTime');
    for(const value of ['car','cx']){
        typeValue(el,win,value);
        assert.equal(el('chinese-prompt').querySelectorAll('.missed').length,1);
        assert.equal(el('english-input').value,'');
        assert.equal(el('correction-guide-container').style.display,'none');
        typeValue(el,win,'cat');
        assert.equal(run('words[0].wasCorrect'),null);
        assert.equal(run('score'),0);
        await new Promise(resolve=>setTimeout(resolve,330));
        assert.equal(el('chinese-prompt').querySelector('.current').textContent,'c');
        assert.equal(run('wordStartTime'),initial);
    }
    typeValue(el,win,'cat');
    assert.equal(el('chinese-prompt').querySelectorAll('.done').length,3);
    assert.equal(run('score'),1);
    await new Promise(resolve=>setTimeout(resolve,220));
    await turn();
    assert.equal(writes.length,1);
    assert.deepEqual([writes[0].mode,writes[0].source,writes[0].score,writes[0].totalWords],['typing-words','review',1,1]);
    assert.ok(writes[0].sessionWords[0].timeTakenSeconds>=0.6);
    assert.deepEqual(Array.from(run('currentWrongSessions()'),s=>s.id),['old']);
    const report=run('analyzeLearningData()');
    assert.deepEqual([report.independentCorrect,report.independentAttempts,report.mastery.mastered.length],[0,1,0]);
    assert.deepEqual(sessions.slice(1),prior);
});

test('跟打朗读按题播放，迟到的语音结束事件不触发下一题或结算后的麦克风',async t=>{
    const {init,run,el,win,writes}=app(t);await init();
    const spoken=[];
    let starts=0;
    win.speechSynthesis={cancel(){},speak(utterance){spoken.push(utterance)}};
    win.SpeechSynthesisUtterance=class {constructor(text){this.text=text}};
    win.mic={start(){starts++},stop(){}};
    run("speechRecognition=mic;pronunciationCheckEnabled=true;autoSpeakCheckbox.checked=true;googleTtsCheckbox.checked=merriamWebsterTtsCheckbox.checked=false;showExampleSentenceEnabled=false;wordMetadataCache.set('cat',{});wordMetadataCache.set('owl',{})");
    await run("launchReviewMode('typing',[{english:'cat',chinese:'猫'},{english:'owl',chinese:'猫头鹰'}])");
    assert.deepEqual(spoken.map(x=>x.text),['cat']);
    typeValue(el,win,'cat');
    typeValue(el,win,'o');
    assert.deepEqual(spoken.map(x=>x.text),['cat','owl']);
    spoken[0].onerror();
    assert.equal(starts,0);
    spoken[1].onend();
    assert.equal(starts,1);
    assert.equal(run('pronunciationTarget'),'owl');
    el('speak-again-button').click();
    assert.equal(win.document.activeElement,el('english-input'));
    assert.equal(el('english-input').value,'o');
    assert.deepEqual(spoken.map(x=>x.text),['cat','owl','owl']);
    typeValue(el,win,'owl');
    await run('showCompletionScreen()');
    spoken[2].onend();
    assert.equal(starts,1);
    assert.equal(writes.length,1);
});

test('跟打误触输入法和粘贴不判分，零完成退出后拼写仍用原输入框判错',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    run("wordMetadataCache.set('cat',{});showExampleSentenceEnabled=false");
    await run("launchReviewMode('typing',[{english:'cat',chinese:'猫'}])");
    const input=el('english-input');
    typeValue(el,win,'c');
    input.dispatchEvent(new win.CompositionEvent('compositionstart'));
    typeValue(el,win,'c拼');
    assert.equal(run('typingRound.input'),'c');
    input.dispatchEvent(new win.CompositionEvent('compositionend',{data:'拼'}));
    assert.equal(input.value,'c');
    assert.match(el('feedback').textContent,/英文输入法/);
    assert.equal(input.dispatchEvent(new win.Event('paste',{cancelable:true})),false);
    assert.equal(input.dispatchEvent(new win.KeyboardEvent('keydown',{key:'c',repeat:true,cancelable:true})),false);
    typeValue(el,win,'cz');
    await run('showCompletionScreen()');
    assert.equal(writes.length,0);
    assert.equal(el('quiz-section').classList.contains('inline-typing'),false);
    el('message-dialog-close-button').click();
    await run("launchReviewMode('spelling',[{english:'cat',chinese:'猫'}])");
    assert.equal(input.getAttribute('aria-label'),null);
    assert.equal(el('check-button').style.display,'block');
    typeValue(el,win,'car');
    el('check-button').click();
    assert.equal(run('isCorrectionTyping'),true);
    typeValue(el,win,'cat');
    await new Promise(resolve=>setTimeout(resolve,330));
    assert.equal(run('words[0].wasCorrect'),false);
    assert.equal(el('next-button').style.display,'block');
    await run('showCompletionScreen()');
    assert.deepEqual(writes.map(w=>[w.mode,w.score,w.totalWords]),[['spelling',0,1]]);
});

test('旧跟打草稿的判错和已得分不重写，完整未提交答案需本人确认',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    run("wordMetadataCache.set('cat',{});showExampleSentenceEnabled=false;typingWordsRepetitionCount=3");
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
    run("words[0].wasCorrect=false;words[0].timeTakenSeconds=1;showNextWord();restoreQuizInput(words[0],{input:'ca',correcting:true})");
    assert.equal(run('isCorrectionTyping'),true);
    assert.equal(el('english-input').value,'ca');
    typeValue(el,win,'cat');
    el('next-button').click();
    run("words[1].wasCorrect=true;words[1].timeTakenSeconds=2;score=1;showNextWord();restoreQuizInput(words[1],{input:'cat',correcting:false})");
    assert.equal(el('next-button').style.display,'block');
    el('next-button').click();
    run("restoreQuizInput(words[2],{input:'CAT',correcting:false})");
    assert.equal(run('words[2].wasCorrect'),null);
    assert.equal(el('check-button').style.display,'block');
    assert.equal(writes.length,0);
    el('check-button').click();
    await run('showCompletionScreen()');
    assert.equal(writes.length,1);
    assert.deepEqual(Array.from(writes[0].sessionWords,w=>w.wasCorrect),[false,true,true]);
    assert.deepEqual([writes[0].score,writes[0].totalWords],[2,3]);
});

test('渐隐只影响跟打题面，后台暂停计时，退格、提示、中文输入法不计失误，退出后不残留',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    let now=100,hidden=false;
    Object.defineProperty(win.document,'hidden',{get:()=>hidden});
    win.performance.now=()=>now;
    const visibility=value=>{hidden=value;win.document.dispatchEvent(new win.Event('visibilitychange'));};
    const input=value=>typeValue(el,win,value);
    run("wordMetadataCache.set('tea',{syllables:'te·a'});typingWordsRepetitionCount=3;progressiveTyping=true;showExampleSentenceEnabled=false");
    await run("words=[{english:'tea',chinese:'tea 茶'}];launchHubExercise('library','typing-words')");
    const target=()=>el('chinese-prompt').querySelector('.typing-english-target').textContent;
    assert.equal(target(),'tea');
    now=4200;
    assert.equal(run('typingSnapshot().elapsed'),0);
    input('tea');input('t');
    assert.equal(target(),'t_a');
    assert.doesNotMatch(el('chinese-prompt').textContent,/tea/);
    assert.doesNotMatch(el('english-input').getAttribute('aria-label'),/tea/);
    now+=2000;visibility(true);now+=60000;
    assert.equal(run('typingSnapshot().elapsed'),2000);
    visibility(false);now+=1000;
    input('t拼');input('te');assert.equal(target(),'tea');
    input('t');assert.equal(target(),'t_a');
    el('typing-reveal').click();
    assert.equal(target(),'tea');
    assert.deepEqual(Array.from(run('[typingSnapshot().elapsed,typingStats.good,typingStats.bad]')),[3000,5,0]);
    assert.equal(el('typing-meter').querySelector('[data-typing="wpm"]').textContent,'20');
    input('tea');input('t');assert.equal(target(),'t__');
    input('tx');assert.equal(target(),'t__');
    await run('showCompletionScreen()');
    assert.equal(writes.length,1);
    assert.equal(writes[0].score,2);
    assert.equal(el('typing-meter').hidden,true);
    assert.equal(el('typing-reveal').hidden,true);
    assert.equal(el('score-display').querySelector('[data-typing="clean"]').textContent,'2/2');
    assert.ok(!('typingStats' in writes[0]) && writes[0].sessionWords.every(word=>!('typingStats' in word)));
});

test('旧草稿按原遍次和原进度续打，不从已输入部分猜测键速，未采集的早期按键明确注明',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    run("wordMetadataCache.set('tea',{});progressiveTyping=true;showExampleSentenceEnabled=false");
    run("words=[{english:'tea',chinese:'茶',wasCorrect:true,timeTakenSeconds:2},{english:'tea',chinese:'茶',wasCorrect:null}];beginSession()");
    run("resumeDraftView({summary:{kind:'quiz',index:1,answered:1},paper:{typing:true,repetitions:2,startedAt:Date.now()-3000,owner:practiceOwner,details:{mode:'typing-words',practiceMode:'看词打字练习'}},cursor:{input:'te',questionMs:500,listening:false},items:words,score:1,combo:1,best:1})");
    assert.equal(el('english-input').value,'te');
    assert.equal(el('chinese-prompt').querySelector('.typing-english-target').textContent,'tea');
    assert.match(el('typing-meter').textContent,/仅统计恢复后/);
    assert.equal(writes.length,0);
    typeValue(el,win,'tea');
    await run('showCompletionScreen()');
    assert.match(el('score-display').textContent,/仅统计恢复后.*正确输入 1 个字符/s);
    assert.deepEqual([writes[0].score,writes[0].totalWords],[2,2]);
});

test('跟打后中文默写合并同义题并按实际答对的英文记分，缺中文词仍可听音，原记录保持不变',async t=>{
    const {init,run,writes,el,win,sessions}=app(t);await init();
    const prior=structuredClone(sessions);
    run("typingWordsRepetitionCount=1;showExampleSentenceEnabled=false;for(const name of ['big','large','owl'])wordMetadataCache.set(name,{})");
    await run("words=[{english:'big',chinese:'大的'},{english:'large',chinese:'大的'},{english:'owl',chinese:null}];launchHubExercise('library','typing-words')");
    for(const value of ['big','large','owl'])typeValue(el,win,value);
    await run('showCompletionScreen()');
    const before=structuredClone(writes[0]);
    assert.match(el('typing-next').textContent,/3 词.*合为一题.*1 词缺少有效中文/);
    el('typing-sheet').click();
    assert.match(el('sheet-source').textContent,/可出 1 题.*相同释义.*owl/);
    el('sheet-back').click();
    await el('typing-spelling').onclick();
    assert.equal(el('chinese-prompt').textContent,'大的');
    assert.equal(run('words.length'),1);
    assert.equal(run('words[0].wasCorrect'),null);
    assert.equal(writes.length,1);
    typeValue(el,win,'LARGE');
    el('check-button').click();
    await run('showCompletionScreen()');
    assert.equal(writes.length,2);
    assert.deepEqual(structuredClone(writes[0]),before);
    assert.deepEqual([writes[1].mode,writes[1].source,writes[1].score,writes[1].sessionWords[0].english],['spelling','library',1,'large']);
    assert.deepEqual(sessions.slice(2),prior);
    assert.equal(el('typing-next'),null);
});

test('跟打后默写核对失败保留结算，核对期间换档和旧按钮双击不串人、不重复保存',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    run("wordMetadataCache.set('owl',{});showExampleSentenceEnabled=false");
    await run("launchReviewMode('typing',[{english:'owl',chinese:null}])");
    typeValue(el,win,'owl');await run('showCompletionScreen()');
    assert.ok(el('typing-spelling').disabled && el('typing-sheet').disabled);
    const button=el('typing-dictation');
    const get=win.getDocFromServer;
    win.getDocFromServer=async()=>{throw Error('离线')};
    await button.onclick();
    assert.match(el('message-dialog-text').textContent,/未能核对练习档案/);
    el('message-dialog-close-button').click();
    assert.equal(run('submittedSession.mode'),'typing-words');
    assert.ok(!button.disabled && !el('typing-next').inert);
    let release,requests=0;
    win.getDocFromServer=path=>new Promise(resolve=>{requests++;release=()=>resolve(get(path));});
    const current=button.onclick();await button.onclick();
    assert.equal(requests,1);
    run('applyProfile(allUserProfiles[1])');
    release();await current;
    assert.equal(el('typing-next'),null);
    await button.onclick();
    assert.equal(requests,1);
    assert.equal(el('completion-section').style.display,'block');
    assert.deepEqual(writes.map(r=>[r.source,r.profileId,r.mode,r.score]),[['review','a','typing-words',1]]);
});

test('提前结束只传递已完成的词，复习后出卷再换人关闭预览，恢复原选词并保留旧成绩',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    run("selectedLibraryWords=[{english:'cat',chinese:'猫'}];wordMetadataCache.set('tea',{});wordMetadataCache.set('owl',{});showExampleSentenceEnabled=false");
    await run("launchReviewMode('typing',[{english:'tea',chinese:'茶'},{english:'owl',chinese:'猫头鹰'}])");
    typeValue(el,win,'tea');typeValue(el,win,'o');
    await run('showCompletionScreen()');
    el('typing-sheet').click();
    assert.equal(run('worksheet.source'),'review');
    assert.deepEqual(Array.from(run('worksheet.questions'),w=>w.english),['tea']);
    assert.equal(el('sheet-back').textContent,'返回跟打结果');
    run('applyProfile(allUserProfiles[1])');
    assert.equal(run('worksheet'),null);
    assert.equal(run('practiceOwner'),null);
    assert.equal(el('sheet-rows').childElementCount,0);
    assert.equal(el('setup-section').style.display,'flex');
    assert.deepEqual(Array.from(run('words'),w=>w.english),['cat']);
    assert.deepEqual(writes.map(row=>[row.profileId,row.totalWords,row.score]),[['a',1,1]]);
});

test('暂停保留输入并冻结跟打、单题和草稿计时，回车恢复，不拦截 Tab、输入法和普通拼写',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    let now=300;
    win.performance.now=()=>now;
    Object.defineProperty(win.document,'hidden',{get:()=>false});
    run("wordMetadataCache.set('tea',{});showExampleSentenceEnabled=false");
    await run("launchReviewMode('typing',[{english:'tea',chinese:'茶'}])");
    const input=el('english-input');
    const press=(key,mods={},target=input)=>target.dispatchEvent(new win.KeyboardEvent('keydown',{key,...mods,bubbles:true,cancelable:true}));
    now+=500;
    typeValue(el,win,'t');
    assert.ok(press('Tab'));
    assert.ok(press('Escape',{isComposing:true}));
    assert.ok(press('t',{altKey:true,ctrlKey:true}));
    assert.equal(run('typingPrefs.meaning'),true);
    now+=1500;
    assert.equal(press('Escape'),false);
    assert.equal(el('typing-break').hidden,false);
    const cursor=run('draftClock(activeDraft)');
    now+=60000;
    win.document.dispatchEvent(new win.Event('visibilitychange'));
    typeValue(el,win,'tax');
    assert.equal(run('draftClock(activeDraft)'),cursor);
    assert.equal(run('typingSnapshot().elapsed'),1500);
    assert.deepEqual(Array.from(run('[typingRound.input,typingStats.bad,typingStats.good]')),['t',0,1]);
    assert.equal(writes.length,0);
    press('Enter',{},el('typing-resume'));
    assert.equal(input.value,'t');
    assert.equal(win.document.activeElement,input);
    now+=2000;
    typeValue(el,win,'tea');
    assert.equal(run('draftClock(activeDraft)'),cursor+2000);
    assert.equal(run('typingSnapshot().elapsed'),3500);
    await run('showCompletionScreen()');
    assert.equal(writes[0].sessionWords[0].timeTakenSeconds,4);
    assert.ok(!el('typing-weak') && el('typing-export'));
    el('restart-button').click();
    await run("launchReviewMode('spelling',[{english:'tea',chinese:'茶'}])");
    assert.ok(press('Escape') && press('t',{altKey:true}));
    assert.equal(el('typing-break').hidden,true);
    assert.equal(el('back-to-menu-button').textContent,'返回主页');
    assert.equal(run('typingPrefs.meaning'),true);
});

test('跟打朗读间隔、例句和音效偏好保存在本机，重置后跟随原设置，暂停时停止监听',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    const spoken=[];
    win.speechSynthesis={cancel(){},speak(u){spoken.push(u.text)}};
    win.SpeechSynthesisUtterance=class {constructor(text){this.text=text}};
    let stops=0;
    win.testMic={stop(){stops++}};
    run("wordMetadataCache.set('cat',{phonetic:'/kat/'});wordMetadataCache.set('owl',{});typingWordsRepetitionCount=2;showExampleSentenceEnabled=false;autoSpeakCheckbox.checked=false;typingPrefs.read='first'");
    await run("words=[{english:'cat',chinese:'猫'},{english:'owl',chinese:'猫头鹰'}];launchHubExercise('library','typing-words')");
    assert.deepEqual(spoken,['cat']);
    typeValue(el,win,'cat');typeValue(el,win,'c');
    assert.deepEqual(spoken,['cat']);
    run('speechRecognition=testMic;isListeningForPronunciation=true');
    el('typing-pause').click();
    assert.equal(stops,1);
    assert.ok(el('typing-example').disabled);
    el('typing-sounds').click();
    el('typing-phonetic').click();
    assert.equal(run('soundEffectsEnabled'),false);
    assert.equal(run('typingSounds()'),true);
    assert.equal(JSON.parse(win.localStorage.getItem('typingPreferences')).phonetic,false);
    assert.equal(win.localStorage.getItem('soundEffectsEnabled'),'false');
    el('typing-resume').click();
    typeValue(el,win,'cat');typeValue(el,win,'o');
    assert.deepEqual(spoken,['cat','owl']);
    el('typing-pause').click();
    el('typing-reset').click();
    assert.equal(el('typing-read').value,'default');
    assert.equal(el('typing-phonetic').checked,true);
    assert.equal(run('typingSounds()'),false);
    assert.equal(el('auto-speak-checkbox').checked,false);
    el('typing-resume').click();
    typeValue(el,win,'owl');typeValue(el,win,'o');
    assert.deepEqual(spoken,['cat','owl']);
    assert.equal(writes.length,0);
});

test('从误按反馈暂停再继续不会复活旧定时器，专项和导出在切换档案后立即失效',async t=>{
    const {init,run,writes,el,win}=app(t);await init();
    run("wordMetadataCache.set('tea',{});showExampleSentenceEnabled=false");
    await run("launchReviewMode('typing',[{english:'tea',chinese:'茶'}])");
    typeValue(el,win,'tx');
    el('typing-pause').click();el('typing-resume').click();
    typeValue(el,win,'te');
    await new Promise(resolve=>setTimeout(resolve,340));
    assert.equal(el('english-input').value,'te');
    assert.equal(el('chinese-prompt').querySelectorAll('.done').length,2);
    typeValue(el,win,'tea');await run('showCompletionScreen()');
    assert.deepEqual(Array.from(el('typing-insights').querySelectorAll('tbody tr > *'),e=>e.textContent),['E','X × 1','1','左手中指']);
    const train=el('typing-weak'),download=el('typing-export'),before=structuredClone(writes);
    let exports=0;
    win.URL.createObjectURL=()=>{exports++;return 'blob:test'};
    train.click();
    assert.equal(el('drill-keys').querySelectorAll('button').length,26);
    const key=el('drill-keys').querySelector('[data-key=e]');
    run('applyProfile(allUserProfiles[1])');
    train.click();download.click();key.click();
    assert.equal(exports,0);
    assert.ok(!el('typing-insights') && !el('typing-next') && !el('typing-drill'));
    assert.ok(!el('completion-section').classList.contains('drilling'));
    assert.deepEqual(structuredClone(writes),before);
    assert.deepEqual(writes.map(w=>[w.profileId,w.score,w.totalWords]),[['a',1,1]]);
});

test('离线报告只含已结算词和汇总，转义导入文本，保留早期草稿的缺失标注',async t=>{
    const {init,run,win}=app(t);await init();
    const source={profileName:'privateProfile',profileId:'privateId',userId:'privateUid',score:1,totalWords:1,accuracy:1,
        endTime:new Date(),practiceMode:'<script>bad()</script>',totalDurationSeconds:5,
        sessionWords:[{english:'a<b & "c"',chinese:'<img src=x onerror=bad()>',wasCorrect:true,timeTakenSeconds:null,raw:'secretInput'}]};
    win.rawReport=source;
    const html=run("typingReportHtml(rawReport,{...typingCounters(false,null),bad:2,unknown:2},[])");
    const doc=new win.DOMParser().parseFromString(html,'text/html');
    assert.equal(doc.querySelectorAll('script,img,iframe,form,link,audio').length,0);
    assert.match(doc.querySelector('meta[http-equiv]').content,/default-src 'none'/);
    assert.doesNotMatch(html,/privateProfile|privateId|privateUid|secretInput/);
    assert.deepEqual(Array.from(doc.querySelectorAll('tbody tr td'),el=>el.textContent),['1','a<b & "c"','<img src=x onerror=bad()>','正确','未获取']);
    assert.match(doc.body.textContent,/仅统计恢复后的跟打.*2 次误按未获取字母明细/s);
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
    const confirmed=run('getCurrentLibraryWordSet()');
    assert.deepEqual(Array.from(confirmed.keys()),['cup','tea']);
    assert.deepEqual(Array.from(confirmed,([key,meanings])=>[key,[...meanings]]),[['cup',['杯子']],['tea',[]]]);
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

test('跟打可先输入，延迟词典仅请求一次，音节和音标不会清空字母或错误推进',async t=>{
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
    typeValue(el,win,'ze');
    const target=el('chinese-prompt').querySelector('.typing-english-target');
    release();await turn();
    assert.equal(run("wordMetadataCache.get('zebra').phonetic"),'/mock/');
    assert.equal(el('english-input').value,'ze');
    assert.equal(target.querySelectorAll('.done').length,2);
    assert.equal(target.querySelector('.syllable-start.current').textContent,'b');
    assert.equal(el('next-button').style.display,'none');
    typeValue(el,win,'zebra');
    await new Promise(resolve=>setTimeout(resolve,220));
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

test('同词多义从错题选择到跟打、续练、重新出卷保留全部释义与候选，其他题型仍按原方式选词',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const p=await open();
    const bad=(english,chinese,accepted)=>({english,chinese,wasCorrect:false,...(accepted?{accepted}:{})});
    const seed=[
        [bad('bank','银行'),bad('big','大的',['big','large']),bad('bank','河岸')],
        [bad('BANK','银行'),bad('bank','河岸'),bad('big','大的')]
    ];
    p.sessions.splice(0,p.sessions.length,...seed.map((sessionWords,i)=>({
        ...session('bank'+i,'A',false,i+1),profileId:'a',sessionWords,totalWords:sessionWords.length
    })),session('other','B',false));
    const before=structuredClone(p.sessions);
    await p.init();await turn();
    p.run("switchHubSegment('wrong');selectHubMode('wrong','spelling')");
    p.el('hub-wrong-btn-select-all').click();
    assert.equal(p.el('hub-wrong-stat-tag').textContent,'已选 2/2 组 (共 2 词)');
    p.run("selectHubMode('wrong','typing-words')");
    assert.equal(p.el('hub-wrong-stat-tag').textContent,'已选 2/2 组 (共 4 词)');
    assert.match(p.el('hub-wrong-launch-btn').textContent,/4 词/);
    p.el('hub-wrong-btn-latest-1').click();
    assert.equal(p.el('hub-wrong-stat-tag').textContent,'已选 1/2 组 (共 4 词)');
    p.el('hub-wrong-btn-invert').click();
    assert.equal(p.el('hub-wrong-stat-tag').textContent,'已选 1/2 组 (共 3 词)');
    p.el('hub-wrong-btn-select-all').click();
    const questions=page=>structuredClone(page.run('worksheet.items.map(w=>[w.chinese,w.accepted])'));
    await p.run("launchHubExercise('wrong','worksheet')");
    const direct=questions(p);
    assert.deepEqual(direct,[['银行',['bank']],['大的',['big','large']],['河岸',['bank']]]);
    p.run("closeWorksheetPreview();typingWordsRepetitionCount=2;for(const name of ['big','large','bank'])wordMetadataCache.set(name,{})");
    await p.run("launchHubExercise('wrong','typing-words')");
    const pairs=[['bank','银行'],['big','大的'],['large','大的'],['bank','河岸']].flatMap(pair=>[pair,pair]);
    assert.deepEqual(structuredClone(p.run('words.map(w=>[w.english,w.chinese])')),pairs);
    typeValue(p.el,p.win,'bank');typeValue(p.el,p.win,'ba');await turn();
    await p.run('closeDraft(takeDraft(),false)');
    const [[id,draft]]=drafts;
    assert.equal(draft.steps[0].input,'ba');
    assert.deepEqual(p.sessions,before);
    const q=await open();
    const prior=structuredClone(q.sessions);
    q.run("for(const name of ['big','large','bank'])wordMetadataCache.set(name,{})");
    q.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
    assert.equal(q.el('english-input').value,'ba');
    for(const [english] of pairs.slice(1))typeValue(q.el,q.win,english);
    await q.run('showCompletionScreen()');
    q.el('typing-sheet').click();
    assert.deepEqual(questions(q),direct);
    assert.equal(q.sessions[0].id,id);
    assert.deepEqual(q.sessions.slice(1),prior);
    assert.deepEqual(q.writes.map(r=>[r.score,r.totalWords]),[[8,8]]);
    assert.deepEqual(structuredClone(q.writes[0].sessionWords.map(w=>[w.english,w.chinese])),pairs);
    assert.equal(drafts.size,0);
});

const exampleTestStart="showExampleSentenceEnabled=true;typingPrefs.example=true;typingWordsRepetitionCount=3;"+
    "wordMetadataCache.set('cat',{});words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')";
function delayedExamples(win){
    const jobs=[];
    win.fetch=async (url,options)=>{
        const {action,data}=JSON.parse(options.body);
        if(action==='dictionary')return {ok:true,json:async()=>({success:true,data:null})};
        assert.equal(action,'exampleSentenceDeepSeek');
        const {promise,resolve,reject}=Promise.withResolvers();
        jobs.push({word:data.word,resolve,reject});
        return {ok:true,json:async()=>({success:true,data:await promise})};
    };
    return jobs;
}

test('同词三遍预加载与显示共用一次例句请求，渐隐不泄题，关闭例句零请求',async t=>{
    const {init,run,win,el,writes}=app(t);await init();
    const jobs=delayedExamples(win);
    for(const disabled of ['showExampleSentenceEnabled','typingPrefs.example']){
        await run(exampleTestStart.replace(disabled+'=true',disabled+'=false'));await turn();
        assert.deepEqual(jobs,[]);
        run('goBackToMainMenu()');
    }
    run('progressiveTyping=true');
    await run(exampleTestStart);await turn();
    assert.deepEqual(jobs.map(j=>j.word),['cat']);
    typeValue(el,win,'cat');typeValue(el,win,'c');
    jobs[0].resolve({englishSentence:'A cat.',chineseSentence:'一只猫。'});await turn();
    assert.equal(el('example-sentence-container').style.display,'none');
    assert.equal(el('english-example-sentence').textContent,'');
    await run("preloadExampleSentence({english:' cat '})");
    assert.deepEqual(jobs.map(j=>j.word),['cat']);
    assert.equal(writes.length,0);
});

test('例句同词失败可重试，切换身份后旧请求失败或迟到均不覆盖新缓存',async t=>{
    const {init,run,win,el}=app(t);await init();
    const jobs=delayedExamples(win);
    await run(exampleTestStart);await turn();
    const retry=()=>run('showExampleSentenceForWord(words[0])');
    const example=englishSentence=>({englishSentence,chineseSentence:'一只猫。'});
    jobs[0].reject(Error('模拟服务中断'));await turn();
    assert.equal(run('exampleSentenceCache.size'),0);
    const incomplete=retry();await turn();jobs[1].resolve({englishSentence:'缺少中文'});await incomplete;
    assert.equal(run('exampleSentenceCache.size'),0);
    const old=retry();await turn();
    await init('second');await run(exampleTestStart);await turn();
    jobs[2].resolve(example('Previous identity.'));await old;await turn();
    assert.equal(el('english-example-sentence').textContent,'');
    assert.equal(run('exampleSentenceCache.size'),1);
    const current=retry();await turn();
    assert.deepEqual(jobs.map(j=>j.word),Array(4).fill('cat'));
    jobs[3].resolve(example('A cat.'));await current;await turn();
    assert.equal(el('english-example-sentence').textContent,'A cat.');
    typeValue(el,win,'cat');typeValue(el,win,'c');await turn();
    assert.equal(el('english-example-sentence').textContent,'A cat.');
    assert.equal(jobs.length,4);
    run("goBackToMainMenu()");
    await run(exampleTestStart);await turn();
    await init('third');await run(exampleTestStart);await turn();
    jobs[4].reject(Error('旧请求失败'));await turn();
    assert.equal(run('exampleSentenceCache.size'),1);
    jobs[5].resolve(example('New cat.'));await turn();
    assert.equal(el('english-example-sentence').textContent,'New cat.');
    assert.equal(jobs.length,6);
});

// 只回拨 JSDOM 页面的日期，不修改系统时间和单调计时器。
function rewindPageClock(win){
    const RealDate=win.Date;
    win.Date=class extends RealDate {
        constructor(...args){if(args.length)super(...args);else super(RealDate.now()-60000)}
        static now(){return RealDate.now()-60000}
    };
    return ()=>{win.Date=RealDate};
}

test('时间回拨时两遍跟打均保留，重复重试不改成绩，校准后断网补存沿用原号',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const {run,el,win,writes,sessions}=await open();
    const prior=structuredClone(sessions);
    await run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
    typeValue(el,win,'cat');
    const restore=rewindPageClock(win);
    typeValue(el,win,'cat');
    await new Promise(resolve=>setTimeout(resolve,225));await turn();
    const [[id,draft]]=drafts;
    assert.equal(draft.summary.answered,2);
    assert.deepEqual(draft.steps.slice(1).map(s=>s.wasCorrect),[true,true]);
    assert.equal(el('clock-warning').hidden,false);
    assert.match(el('clock-detail').textContent,/已保留练习草稿/);
    assert.equal(el('quiz-section').inert,true);
    assert.equal(win.document.activeElement,el('clock-retry'));
    const original=structuredClone(draft);
    await el('clock-retry').onclick();await el('clock-retry').onclick();
    assert.match(el('clock-detail').textContent,/仍早于/);
    assert.deepEqual(drafts.get(id),original);
    assert.deepEqual([writes.length,pending.size,run('pendingPractice.size')],[0,0,0]);
    assert.deepEqual(sessions,prior);
    restore();
    const put=win.setDoc;
    win.setDoc=async()=>{throw Error('模拟断网')};
    const retry=el('clock-retry').onclick;
    await Promise.all([retry(),retry()]);await turn();
    assert.equal(el('clock-warning').hidden,true);
    assert.equal(el('quiz-section').inert,false);
    assert.deepEqual([...pending.keys()],[id]);
    assert.equal(drafts.size,0);
    assert.deepEqual(sessions,prior);
    win.setDoc=put;
    el('message-dialog-close-button').click();
    await el('retry-practice').onclick();await turn();await retry();
    assert.deepEqual(writes.map(w=>[w.totalWords,w.score,+w.startTime]),[[2,2,draft.paper.startedAt]]);
    assert.ok(+writes[0].endTime>=+writes[0].startTime);
    assert.equal(sessions[0].id,id);
    assert.deepEqual(sessions.slice(1),prior);
    assert.equal(pending.size,0);
});

test('时间回拨后可保留草稿稍后继续，未校准不得恢复，校准后题序和半个输入不变',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const first=await open();
    await first.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
    typeValue(first.el,first.win,'cat');typeValue(first.el,first.win,'ca');await turn();
    rewindPageClock(first.win);
    await first.run('showCompletionScreen()');await turn();
    const [[id,draft]]=drafts;
    const snapshot=structuredClone(draft);
    assert.equal(snapshot.steps[0].input,'ca');
    assert.equal(first.el('clock-later').hidden,false);
    const oldRetry=first.el('clock-retry').onclick;
    first.el('clock-later').click();await turn();await oldRetry();
    assert.equal(first.el('clock-warning').hidden,true);
    assert.deepEqual(drafts.get(id),snapshot);
    assert.deepEqual([first.writes.length,pending.size],[0,0]);
    const next=await open();
    const restore=rewindPageClock(next.win);
    const resume=async()=>{next.el('draft-list').querySelector('.resume-draft').click();await turn();await turn()};
    await resume();
    assert.match(next.el('message-dialog-text').textContent,/设备时间早于练习开始时间.*已保留本机草稿/);
    assert.deepEqual(drafts.get(id),snapshot);
    assert.equal(next.run('practiceOwner'),null);
    restore();next.el('message-dialog-close-button').click();
    next.run("wordMetadataCache.set('cat',{})");
    await resume();
    assert.equal(next.el('english-input').value,'ca');
    assert.deepEqual(Array.from(next.run('words.map(w=>w.wasCorrect)')),[true,null]);
    typeValue(next.el,next.win,'cat');await next.run('showCompletionScreen()');
    assert.equal(next.sessions[0].id,id);
    assert.deepEqual(next.writes.map(w=>[w.totalWords,w.score]),[[2,2]]);
    assert.deepEqual([drafts.size,pending.size],[0,0]);
});

test('时间异常且本机草稿不可用时不承诺落盘，原页可重试，换身份后旧按钮失效',async t=>{
    const {init,el,win,run,writes}=app(t);await init();
    await run(startSpelling);await run(correctCat);
    const restore=rewindPageClock(win);
    await run('showCompletionScreen()');
    assert.equal(el('clock-later').hidden,true);
    assert.match(el('clock-detail').textContent,/答案仍在本页，请勿刷新或关闭页面/);
    assert.equal(writes.length,0);
    restore();await el('clock-retry').onclick();
    assert.deepEqual(writes.map(w=>w.score),[1]);
    run('goBackToMainMenu()');
    await run(startSpelling);await run(correctCat);
    rewindPageClock(win);await run('showCompletionScreen()');
    const retry=el('clock-retry').onclick;
    await init('other');await retry();
    assert.equal(el('clock-warning').hidden,true);
    assert.equal(el('clock-retry').onclick,null);
    assert.equal(writes.length,1);
    assert.equal(run('pendingPractice.size'),0);
});

test('时间异常时填空和复习卡保留草稿，原场次重试仍区分复习量和正式答题',async t=>{
    for(const mode of ['finish','exit','cards']){
        const {open,drafts,pending}=localDraftFixture(t);
        const {run,win,writes,sessions,el}=await open();
        const prior=structuredClone(sessions);
        mockCloud(win,(action,data)=>action==='flashcardData'?{word:'tea',chinese:'茶'}:
            action==='dictionary'?null:data.words.map(w=>({word:w.english,sentence:'Try __ now.',chinese:w.chinese,distractors:['other','third','fourth']})));
        if(mode==='cards')await run("launchReviewMode('flashcard',[{english:'tea',chinese:'茶'}])");
        else {
            await run("words=[{english:'tea',chinese:'茶'}];launchHubExercise('library','sentence-blank')");
            run("[...sbOptionsContainer.children].find(b=>b.textContent==='tea').click()");
        }
        await turn();
        const [id]=drafts.keys(), restore=rewindPageClock(win);
        if(mode==='cards')await run('showFlashcard(1)');
        else run(mode==='exit'?'sbBackToMenuButton.click()':'sbNextButton.click()');
        await turn();
        assert.equal(el('clock-warning').hidden,false,mode);
        assert.ok(drafts.has(id));
        assert.deepEqual([writes.length,pending.size],[0,0]);
        restore();await el('clock-retry').onclick();await turn();
        assert.equal(el('clock-warning').hidden,true);
        assert.equal(sessions[0].id,id);
        assert.deepEqual(sessions.slice(1),prior);
        assert.deepEqual(writes.map(w=>[w.score,w.countsForAccuracy!==false]),[[1,mode!=='cards']]);
        assert.equal(drafts.size,0);
    }
});

test('跟打两百个正确字符和一次误按，实时、结算和导出显示相同，最终全对不增错题',async t=>{
    const {init,run,writes,sessions,win,el}=app(t);await init();
    const previous=structuredClone(sessions);
    const wrongBefore=Array.from(run('currentWrongSessions()'),r=>r.id);
    await run("wordMetadataCache.set('apple',{});typingWordsRepetitionCount=40;words=[{english:'apple',chinese:'苹果'}];launchHubExercise('library','typing-words')");
    typeValue(el,win,'x');
    el('typing-pause').click();el('typing-resume').click();
    for(let pass=0;pass<40;pass++)typeValue(el,win,'apple');
    const meter=id=>Array.from(el(id).querySelectorAll('[data-typing="accuracy"],[data-typing="clean"]'),v=>v.textContent);
    assert.deepEqual(meter('typing-meter'),['99.5%','39/40']);
    const stats=run('typingSnapshot()');
    assert.deepEqual([stats.good,stats.bad,stats.finished],[200,1,40]);
    await run('showCompletionScreen()');
    assert.deepEqual(meter('score-display'),['99.5%','39/40']);
    assert.deepEqual(writes.map(r=>[r.totalWords,r.score,r.accuracy]),[[40,40,1]]);
    assert.ok(writes[0].sessionWords.every(w=>w.wasCorrect));
    assert.deepEqual(Array.from(run('currentWrongSessions()'),r=>r.id),wrongBefore);
    assert.deepEqual(sessions.slice(1),previous);
    const report=run('typingReportHtml(submittedSession,typingStats,typingMistakes(typingStats))');
    assert.match(report,/最终正确率 100%[\s\S]*按键准确率 99\.5% · 无错遍数 39\/40/);
    const long=run('typingReportHtml(submittedSession,{...typingStats,good:20000},[])');
    assert.match(long,/按键准确率 &lt;100%/);
});

test('时间异常等待最后一题写入确认后才能暂存离开，写入被拒仍能原页结算',async t=>{
    for(const fail of [false,true]){
        const {open,drafts,store}=localDraftFixture(t);
        const {run,win,el,writes,sessions}=await open();
        await run(startSpelling);
        const [[id,draft]]=drafts, saved=structuredClone(draft);
        const gate=Promise.withResolvers(), save=store.save;
        store.save=async(...args)=>{await gate.promise;return save(...args)};
        await run(correctCat);
        const restore=rewindPageClock(win);
        await run('showCompletionScreen()');
        assert.match(el('clock-detail').textContent,/正在保存本机草稿/);
        assert.equal(el('clock-later').hidden,true);
        el('clock-later').click();
        assert.equal(run('activeDraft.id'),id);
        assert.deepEqual(drafts.get(id),saved);
        if(fail)gate.reject(Error('模拟空间不足'));
        else gate.resolve();
        await turn();await turn();
        assert.equal(el('clock-later').hidden,fail);
        assert.match(el('clock-detail').textContent,fail?/答案仍在本页/:/已保留练习草稿/);
        assert.equal(writes.length,0);
        if(fail)assert.deepEqual(drafts.get(id),saved);
        else assert.equal(drafts.get(id).summary.answered,1);
        restore();await el('clock-retry').onclick();
        assert.equal(sessions[0].id,id);
        assert.deepEqual(writes.map(w=>w.score),[1]);
        assert.equal(drafts.size,0);
    }
});

test('时间回拨时刷新尚未写完的输入，校准后从本标签页恢复最新草稿再结算',async t=>{
    const {open,drafts,store}=localDraftFixture(t);
    const first=await open();
    await first.run(startSpelling);
    const [[id,original]]=drafts;
    const before=structuredClone(original);
    const save=store.save;
    store.save=async()=>{throw Error('模拟刷新打断最后一次写入')};
    typeValue(first.el,first.win,'ca');await turn();
    const key=first.run('tailKey(activeDraft.id)');
    const tail=first.win.sessionStorage.getItem(key);
    assert.equal(JSON.parse(tail).cursor.input,'ca');
    await first.run('closeDraft(takeDraft(),false)');
    store.save=save;
    const next=await open();
    next.win.sessionStorage.setItem(key,tail);
    const restore=rewindPageClock(next.win);
    // 草稿解码模块运行在本测试的 Node 上下文，和页面各自持有 Date。
    const now=Date.now;
    const moduleClock=t.mock.method(Date,'now',()=>now()-60000);
    await next.run('refreshDrafts()');
    assert.match(next.el('draft-warning').textContent,/设备时间/);
    assert.deepEqual(drafts.get(id),before);
    assert.equal(next.win.sessionStorage.getItem(key),tail);
    moduleClock.mock.restore();restore();
    next.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
    assert.equal(next.el('english-input').value,'ca');
    assert.equal(next.win.sessionStorage.getItem(key),null);
    assert.equal(drafts.get(id).steps[0].input,'ca');
    await next.run(correctCat);await next.run('showCompletionScreen()');
    assert.equal(next.sessions[0].id,id);
    assert.deepEqual(next.writes.map(r=>r.score),[1]);
    assert.equal(drafts.size,0);
});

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

test('跟打后默写答错再攻坚，续练保留候选，答对同义词按原编号补存且不增错题',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const p=await open(), before=structuredClone(p.sessions);
    await p.run("wordMetadataCache.set('big',{});wordMetadataCache.set('large',{});typingWordsRepetitionCount=1;words=[{english:'big',chinese:'大的'},{english:'large',chinese:'大的'}];launchHubExercise('library','typing-words')");
    for(const word of ['big','large'])typeValue(p.el,p.win,word);
    await p.run('showCompletionScreen()');await p.el('typing-spelling').onclick();
    typeValue(p.el,p.win,'small');p.el('check-button').click();typeValue(p.el,p.win,'big');
    await p.run('showCompletionScreen()');
    const candidates=['big','large'];
    assert.deepEqual(structuredClone(p.writes[1].sessionWords[0].accepted),candidates);
    assert.deepEqual(p.sessions.slice(2),before);
    const first=structuredClone(p.sessions);
    p.el('retest-session-wrong-btn').click();await turn();
    typeValue(p.el,p.win,'lar');await turn();await p.run('closeDraft(takeDraft(),false)');
    const [[id,draft]]=drafts;
    assert.deepEqual(draft.paper.questions[0].accepted,candidates);
    assert.equal(draft.summary.kind,'quiz-v2');
    assert.deepEqual(structuredClone(p.sessions),first);
    const {el,win,run,writes,sessions}=await open();
    const prior=structuredClone(sessions);
    el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.equal(el('english-input').value,'lar');
    typeValue(el,win,'LARGE');el('check-button').click();await turn();
    assert.equal(drafts.get(id).steps[1].selected,'large');
    const put=win.setDoc;
    win.setDoc=async()=>{throw Error('模拟断网')};
    await run('showCompletionScreen()');await turn();
    assert.deepEqual([drafts.size,pending.size,writes.length],[0,1,0]);
    assert.deepEqual(pending.get(id).record.sessionWords[0].accepted,candidates);
    win.setDoc=put;await el('retry-practice').onclick();await turn();
    assert.deepEqual([writes.length,sessions[0].id,writes[0].score,writes[0].sessionWords[0].english,pending.size],[1,id,1,'large',0]);
    assert.deepEqual(sessions.slice(1),prior);
    assert.ok(!run('currentWrongSessions()').some(s=>s.id===id));
});

test('补存按原件核对候选，旧格式允许缺失，新版异文不清除本机草稿',async t=>{
    for(const legacy of [true,false]){
        const {open,drafts,pending,store}=localDraftFixture(t);
        const {run,el,win,writes,sessions}=await open();
        const before=structuredClone(sessions);
        await run("wordMetadataCache.set('big',{});wordMetadataCache.set('large',{});typingWordsRepetitionCount=1;words=[{english:'big',chinese:'大的'},{english:'large',chinese:'大的'}];launchHubExercise('library','typing-words')");
        typeValue(el,win,'big');typeValue(el,win,'large');
        await run('showCompletionScreen()');await el('typing-spelling').onclick();
        typeValue(el,win,'large');el('check-button').click();await turn();
        const [[id,saved]]=drafts;
        if(legacy)saved.summary.kind=saved.paper.kind='quiz';
        const raw=structuredClone(saved);
        const {setDoc,buildSession}=win, remove=store.remove;
        win.buildSession=options=>{
            const row=buildSession(options);
            delete row.sessionWords[0].accepted;
            return row;
        };
        store.remove=async()=>{throw Error('模拟中断')};
        win.setDoc=async()=>{throw Error('模拟断网')};
        await run('showCompletionScreen()');await turn();
        assert.deepEqual([pending.size,drafts.size,writes.length],[1,1,1]);
        const queued=structuredClone(pending.get(id).record.sessionWords);
        store.remove=remove;win.setDoc=setDoc;win.buildSession=buildSession;
        run('goBackToMainMenu()');await turn();await el('retry-practice').onclick();await turn();
        assert.deepEqual([pending.size,sessions[0].id,writes.length],[0,id,2]);
        assert.deepEqual(structuredClone(writes[1].sessionWords),queued);
        if(legacy)assert.equal(drafts.size,0);
        else assert.deepEqual(drafts.get(id),raw);
        assert.deepEqual(sessions.slice(2),before);
    }
});

test('错题本中文练习保留候选，听音只按播放词判分，旧单答案不推测同义词',async t=>{
    for(const mode of ['spelling','dictation','legacy']){
        const {run,init,sessions,el,win,writes}=app(t);
        sessions[0].sessionWords=[{english:'big',chinese:'大的',wasCorrect:false,
            ...(mode==='legacy'?{}:{accepted:['big','large']})}];
        const before=structuredClone(sessions);
        await init();run("switchHubSegment('wrong')");el('hub-wrong-btn-select-all').click();
        await run("launchHubExercise('wrong','spelling')");
        if(mode==='dictation')el('dictation-mode-toggle-btn').click();
        typeValue(el,win,'large');el('check-button').click();await run('showCompletionScreen()');
        const answer=writes[0].sessionWords[0];
        assert.equal(answer.wasCorrect,mode==='spelling');
        assert.equal(answer.english,mode==='spelling'?'large':'big');
        assert.equal(answer.answerMode,mode==='dictation'?'dictation':'spelling');
        assert.deepEqual(structuredClone(answer.accepted??null),mode==='legacy'?null:['big','large']);
        assert.deepEqual(sessions.slice(1),before);
    }
});

test('旧词性原文留在选词与词库，跟打、中文默写和在线交卷只要求英文',async t=>{
    const {open}=localDraftFixture(t);
    const {run,el,win,sessions,writes}=await open(),prior=structuredClone(sessions);
    const selected=[{english:'book（名词）',chinese:'书'}];
    win.legacySelection=structuredClone(selected);
    await run("applySelection(legacySelection);wordMetadataCache.set('book',{});typingWordsRepetitionCount=1;launchHubExercise('library','typing-words')");
    assert.equal(el('chinese-prompt').querySelector('.typing-english-target').textContent,'book');
    typeValue(el,win,'book');await run('showCompletionScreen()');
    el('typing-sheet').click();
    assert.deepEqual(structuredClone(run('worksheet.items[0].accepted')),['book']);
    el('sheet-back').click();await el('typing-spelling').onclick();
    typeValue(el,win,'book');el('check-button').click();await run('showCompletionScreen()');
    run('goBackToMainMenu()');await run("launchHubExercise('library','worksheet')");
    el('sheet-config').querySelector('[data-output="online"]').click();el('sheet-generate').click();await turn();
    const field=el('sheet-rows').querySelector('input');
    field.value='book';field.dispatchEvent(new win.Event('input',{bubbles:true}));
    await el('sheet-submit').onclick();await turn();
    assert.deepEqual(writes.map(r=>[r.score,r.sessionWords[0].english]),[[1,'book'],[1,'book'],[1,'book']]);
    assert.deepEqual(win.legacySelection,selected);
    assert.deepEqual(JSON.parse(win.localStorage.getItem('selectedLibraryWordsCache')),selected);
    assert.deepEqual(sessions.slice(3),prior);
});

test('听音提示和切换拼写前均隐藏答案，刷新保留输入，判分后揭示原释义',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const first=await open();
    await first.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=1;words=[{english:'cat',chinese:'CAT 猫'}];launchHubExercise('library','typing-words')");
    typeValue(first.el,first.win,'cat');await first.run('showCompletionScreen()');
    await first.el('typing-dictation').onclick();
    first.el('dictation-hint-toggle-btn').click();
    assert.equal(first.el('chinese-prompt').querySelector('.dictation-revealed-text').textContent,'____ 猫');
    typeValue(first.el,first.win,'ca');await first.run('closeDraft(takeDraft(),false)');
    const [[id,raw]]=drafts;
    assert.equal(raw.paper.questions[0].chinese,'CAT 猫');
    const {el,win,writes,run}=await open();
    el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.equal(el('english-input').value,'ca');
    assert.doesNotMatch(el('chinese-prompt').textContent,/CAT/);
    el('dictation-mode-toggle-btn').click();
    assert.equal(el('chinese-prompt').textContent,'____ 猫');
    typeValue(el,win,'cat');el('check-button').click();
    assert.equal(el('chinese-prompt').textContent,'CAT 猫');
    await run('showCompletionScreen()');
    assert.equal(drafts.has(id),false);
    assert.deepEqual([writes[0].score,writes[0].mode,writes[0].sessionWords[0].chinese],[1,'spelling','CAT 猫']);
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

test('升级前的未交卷答案原样续答，旧词头和纯英文均得分，题面与无障碍标签隐藏英文',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const first=await open(), type=await openTestSheet(first,'book#书\npen#钢笔');
    type(0,'book（名词）');type(1,'pe');
    await first.run('closeDraft(takeDraft(),false)');
    const [[id,draft]]=drafts;
    draft.paper.questions=[
        {english:'book（名词）',accepted:['book（名词）'],chinese:'BOOK 书'},
        {english:'pen（名词）',accepted:['pen（名词）'],chinese:'pen 钢笔'}
    ];
    const raw=structuredClone(draft);
    const {el,win,writes,sessions}=await open(), prior=structuredClone(sessions);
    el('draft-list').querySelector('.resume-draft').click();await turn();
    const fields=el('sheet-rows').querySelectorAll('input');
    assert.deepEqual(Array.from(fields,f=>f.value),['book（名词）','pe']);
    assert.deepEqual(Array.from(fields,f=>f.getAttribute('aria-label')),['第 1 题，____ 书','第 2 题，____ 钢笔']);
    assert.doesNotMatch(el('sheet-rows').textContent,/book|pen/i);
    assert.deepEqual(drafts.get(id),raw);
    fields[1].value='pen';fields[1].dispatchEvent(new win.Event('input',{bubbles:true}));
    await el('sheet-submit').onclick();await turn();
    assert.deepEqual([sessions[0].id,writes.length,writes[0].score,drafts.size,pending.size],[id,1,2,0,0]);
    assert.deepEqual(Array.from(writes[0].sessionWords,w=>w.english),['book','pen']);
    assert.ok(writes[0].sessionWords.every(w=>!('response' in w)));
    assert.deepEqual(sessions.slice(1),prior);
});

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

test('连续写入中首个事务失败，试卷更正、清空和跟打判分随下一次进度一起保存',async t=>{
    for(const mode of ['cursor','next','clear','typing']){
        const {open,store,drafts,pending}=localDraftFixture(t);
        const p=await open(), prior=structuredClone(p.sessions);
        const typing=mode==='typing';
        let fill;
        if(typing){
            await p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
        }else{
            fill=await openTestSheet(p);fill(0,'cta');
            if(mode!=='next')fill(1,'pear');
            await turn();
        }
        const [id]=drafts.keys(), gate=Promise.withResolvers(), save=store.save;
        let first=true;
        store.save=async(...args)=>{
            if(first){first=false;await gate.promise;throw Error('模拟单次写入中断');}
            return save(...args);
        };
        if(typing){
            typeValue(p.el,p.win,'cat');typeValue(p.el,p.win,'c');
        }else{
            fill(0,'cat');
            if(mode==='next')fill(1,'pear');
            if(mode==='clear'){fill(0,'cts');fill(0,'');}
            p.win.dispatchEvent(new p.win.Event('pagehide'));
        }
        const key='vocab-practice-tail:'+id;
        assert.ok(p.win.sessionStorage.getItem(key));
        const closing=p.run('closeDraft(takeDraft(),false)');
        gate.resolve();await closing;await turn();
        assert.equal(p.win.sessionStorage.getItem(key),null);
        assert.deepEqual(p.sessions,prior);
        const d=drafts.get(id);
        assert.equal(d.summary.answered,typing || mode==='clear'?1:2);
        if(typing)assert.deepEqual([d.steps[1].wasCorrect,d.steps[0].input],[true,'c']);
        else assert.deepEqual(d.steps.slice(1).map(s=>s.response),[mode==='clear'?'':'cat','pear']);
        const q=await open(),before=structuredClone(q.sessions);
        q.run("wordMetadataCache.set('cat',{})");
        q.el('draft-list').querySelector('.resume-draft').click();await turn();
        if(typing){
            assert.equal(q.el('english-input').value,'c');
            typeValue(q.el,q.win,'cat');await q.run('showCompletionScreen()');
        }else{
            const fields=q.el('sheet-rows').querySelectorAll('input');
            assert.deepEqual(Array.from(fields,f=>f.value),[mode==='clear'?'':'cat','pear']);
            if(mode==='clear'){fields[0].value='cat';fields[0].dispatchEvent(new q.win.Event('input',{bubbles:true}));}
            await q.el('sheet-submit').onclick();
        }
        await turn();
        assert.deepEqual([q.sessions[0].id,q.writes.length,q.writes[0].score,q.writes[0].totalWords,drafts.size,pending.size],[id,1,2,2,0,0]);
        assert.deepEqual(q.sessions.slice(1),before);
    }
});

test('旧版同一进度编号漏写题目可以补回，内容冲突时保留两份且不自动覆盖',async t=>{
    for(const mode of ['worksheet','typing','conflict']){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open();
        if(mode==='typing'){
            await p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
            typeValue(p.el,p.win,'cat');typeValue(p.el,p.win,'c');
        }else{
            const fill=await openTestSheet(p);
            fill(0,'cat');fill(1,'pear');
        }
        await turn();await p.run('closeDraft(takeDraft(),false)');
        const [[id,d]]=drafts;
        const {revision,index,answered,updatedAt}=d.summary;
        delete d.summary.writer;
        const key='vocab-practice-tail:'+id;
        const tail=JSON.stringify({revision,index,answered,updatedAt,cursor:d.steps[0],updates:[d.steps[1]]});
        if(mode==='typing')d.steps.pop();
        else d.steps[1].response='cta';
        if(mode==='conflict')d.summary.updatedAt++;
        const original=structuredClone(d),q=await open(),before=structuredClone(q.sessions);
        q.win.sessionStorage.setItem(key,tail);
        await q.run('refreshDrafts()');
        q.el('draft-list').querySelector('.resume-draft').click();await turn();
        if(mode==='conflict'){
            assert.deepEqual(drafts.get(id),original);
            assert.equal(q.win.sessionStorage.getItem(key),tail);
            assert.equal(q.run('practiceOwner'),null);
        }else{
            assert.equal(q.win.sessionStorage.getItem(key),null);
            if(mode==='typing'){
                assert.equal(q.el('english-input').value,'c');
                assert.equal(drafts.get(id).steps[1].wasCorrect,true);
            }else assert.deepEqual(Array.from(q.el('sheet-rows').querySelectorAll('input'),f=>f.value),['cat','pear']);
        }
        assert.deepEqual(q.sessions,before);assert.equal(pending.size,0);
    }
});

test('试卷保存失败后取消离开保留输入，确认放弃仅撤回当前未存更改',async t=>{
    const {open,store,drafts,pending}=localDraftFixture(t);
    const p=await open(),prior=structuredClone(p.sessions);
    const fill=await openTestSheet(p);
    fill(0,'cat');fill(1,'pear');await turn();
    const [[id,d]]=drafts,original=structuredClone(d);
    const key='vocab-practice-tail:'+id;
    p.win.sessionStorage.setItem(key+'-other','other');
    const save=store.save,gate=Promise.withResolvers();
    store.save=async()=>{await gate.promise;throw Error('模拟写入中断')};
    fill(0,'wrong');
    const prompts=[];
    p.win.confirm=text=>{prompts.push(text);return prompts.length===2;};
    const leaving=p.el('sheet-back').onclick();
    assert.equal(prompts.length,0);
    gate.resolve();await leaving;await turn();
    assert.match(prompts[0],/放弃本页/);
    assert.equal(p.el('sheet-rows').querySelector('input').value,'wrong');
    assert.ok(p.win.sessionStorage.getItem(key));
    store.save=save;
    await p.el('sheet-back').onclick();await turn();await turn();
    assert.equal(prompts.length,2);
    assert.equal(p.win.sessionStorage.getItem(key),null);
    assert.equal(p.win.sessionStorage.getItem(key+'-other'),'other');
    assert.deepEqual(drafts.get(id),original);
    p.el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.deepEqual(Array.from(p.el('sheet-rows').querySelectorAll('input'),f=>f.value),['cat','pear']);
    assert.equal(p.writes.length,0);assert.equal(pending.size,0);assert.deepEqual(p.sessions,prior);
});

test('多场补存隔离首场冲突，正常场次只存一次，网络或档案变化立即停止',async t=>{
    for(const mode of ['conflict','offline','switch']){
        const {open,pending}=localDraftFixture(t);
        const p=await open(), prior=structuredClone(p.sessions);
        p.win.setDoc=async()=>{throw Error('模拟断线')};
        for(let i=0;i<2;i++){
            await p.run(startSpelling);await p.run(correctCat);await p.run('showCompletionScreen()');
            p.run('goBackToMainMenu()');await turn();
        }
        assert.equal(pending.size,2);assert.deepEqual(p.sessions,prior);
        const [[first,entry],[second]]=pending;
        const original=structuredClone(entry);
        const q=await open();
        const other=structuredClone(entry.record);
        other.sessionWords[0].english='owl';
        q.sessions.unshift({id:first,...other});
        const before=structuredClone(q.sessions),read=q.win.getDocFromServer;
        const requests=[];
        q.win.getDocFromServer=async path=>{
            requests.push(path.split('/').at(-1));
            if(mode==='offline')throw Error('模拟断网');
            if(mode==='switch')q.run('applyProfile(allUserProfiles[1])');
            return read(path);
        };
        const retry=q.el('retry-practice');
        await Promise.all([retry.onclick(),retry.onclick()]);await turn();
        assert.deepEqual(pending.get(first),original);
        if(mode==='conflict'){
            assert.deepEqual(requests,[first,second]);
            assert.deepEqual([...pending.keys()],[first]);
            assert.equal(q.sessions[0].id,second);
            assert.equal(q.writes.length,1);
            assert.match(q.el('message-dialog-text').textContent,/同一编号.*未覆盖/);
            assert.match(q.el('pending-practice-text').textContent,/1 场.*冲突/);
            await retry.onclick();await turn();
            assert.equal(q.writes.length,1);assert.deepEqual([...pending.keys()],[first]);
            assert.deepEqual(structuredClone(q.sessions.slice(1)),before);
        }else{
            assert.deepEqual(requests,[first]);
            assert.deepEqual([...pending.keys()],[first,second]);
            assert.equal(q.writes.length,0);assert.deepEqual(structuredClone(q.sessions),before);
            if(mode==='switch')assert.equal(q.el('pending-practice').hidden,true);
        }
    }
});


test('在线试卷多答案转间隔复习和学习分析，刷新、听音切换、补存与原题兼容',async t=>{
    for(const mode of ['review','analysis','dictation']){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open(),first=structuredClone(p.sessions);
        const fill=await openTestSheet(p,'big#大的\nlarge#大的');
        fill(0,'small');await p.el('sheet-submit').onclick();await turn();
        const expected=['big','large'];
        assert.deepEqual(structuredClone(p.writes[0].sessionWords[0].accepted),expected);
        await p.el('sheet-back').onclick();await turn();
        const prior=structuredClone(p.sessions);
        const list=mode==='analysis'?'analyzeLearningData().practice.selected':'getReviewPlan(filterSessionsByProfile(allPracticeSessions),null).selected';
        await p.run("wordMetadataCache.set('big',{});launchReviewMode('spelling',"+list+".filter(w=>w.english==='big'))");
        const [[id,d]]=drafts;
        assert.deepEqual(d.paper.questions[0].accepted,expected);
        if(mode==='dictation')p.el('dictation-mode-toggle-btn').click();
        typeValue(p.el,p.win,'lar');await p.run('closeDraft(takeDraft(),false)');
        assert.deepEqual(structuredClone(p.sessions),prior);
        const q=await open();
        q.sessions.splice(0,q.sessions.length,...structuredClone(prior));
        q.run("wordMetadataCache.set('big',{})");
        q.el('draft-list').querySelector('.resume-draft').click();await turn();
        assert.equal(q.el('english-input').value,'lar');
        typeValue(q.el,q.win,'large');q.el('check-button').click();
        const put=q.win.setDoc;
        q.win.setDoc=async()=>{throw Error('模拟断线')};
        await q.run('showCompletionScreen()');await turn();
        assert.deepEqual([...pending.keys()],[id]);assert.equal(drafts.size,0);
        q.win.setDoc=put;await q.el('retry-practice').onclick();await turn();
        const [saved]=q.writes;
        const correct=mode!=='dictation',word=saved.sessionWords[0];
        assert.deepEqual([q.sessions[0].id,saved.source,saved.score,saved.totalWords,word.english,word.wasCorrect,word.answerMode],
            [id,'review',Number(correct),1,correct?'large':'big',correct,correct?'spelling':'dictation']);
        assert.deepEqual(structuredClone(word.accepted),expected);
        assert.equal(q.run('currentWrongSessions().some(s=>s.id==='+JSON.stringify(id)+')'),!correct);
        assert.deepEqual(structuredClone(q.sessions.slice(1)),prior);assert.deepEqual(q.sessions.slice(2),first);
        assert.equal(pending.size,0);
    }
});

test('试卷连续写入失败仍保留最新输入，另一标签页已续答时不重放旧分支',async t=>{
    for(const otherTab of [false,true]){
        const {open,store,drafts,pending}=localDraftFixture(t);
        const first=await open(),type=await openTestSheet(first);
        type(0,'cta');await first.run('closeDraft(takeDraft(),false)');
        const [id]=drafts.keys(),key='vocab-practice-tail:'+id;
        const resume=async page=>{
            page.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
        };
        const enter=(page,i,answer)=>{
            const field=page.el('sheet-rows').querySelectorAll('input')[i];
            field.value=answer;field.dispatchEvent(new page.win.Event('input',{bubbles:true}));
        };
        const q=await open();
        await resume(q);
        const save=store.save;
        store.save=async()=>{throw Error('模拟连续写入失败')};
        enter(q,0,'ca');await turn();enter(q,0,'cat');await turn();enter(q,1,'pear');await turn();
        const tail=q.win.sessionStorage.getItem(key);
        assert.deepEqual(JSON.parse(tail).updates.map(v=>v.response),['cat','pear']);
        assert.equal(drafts.get(id).steps[1].response,'cta');
        const page=await open(),old=structuredClone(page.sessions);
        page.win.sessionStorage.setItem(key,tail);
        await page.run('refreshDrafts()'); // 此时原标签仍持有锁
        await q.run('closeDraft(takeDraft(),false)');store.save=save;
        if(otherTab){
            const other=await open();await resume(other);enter(other,0,'newer');
            await other.run('closeDraft(takeDraft(),false)');
            const current=structuredClone(drafts.get(id));
            await resume(page);
            assert.equal(page.run('practiceOwner'),null);
            assert.match(page.el('message-dialog-text').textContent,/保留两份进度/);
            assert.equal(page.win.sessionStorage.getItem(key),tail);
            assert.deepEqual(drafts.get(id),current);
            assert.equal(current.steps[1].response,'newer');
        }else{
            await resume(page);
            assert.deepEqual(Array.from(page.el('sheet-rows').querySelectorAll('input'),f=>f.value),['cat','pear']);
            assert.equal(page.win.sessionStorage.getItem(key),null);
        }
        assert.equal(page.writes.length,0);assert.equal(pending.size,0);assert.deepEqual(page.sessions,old);
    }
});

test('放弃更改时清除本页暂存被拒则留在原卷，不谎报成功或改写旧稿',async t=>{
    const {open,drafts,store}=localDraftFixture(t);
    const page=await open(),type=await openTestSheet(page);
    type(0,'cat');await turn();
    const [[id,d]]=drafts,before=structuredClone(d),key='vocab-practice-tail:'+id;
    store.save=async()=>{throw Error('模拟暂存失败')};
    type(0,'wrong');await turn();
    const tail=page.win.sessionStorage.getItem(key);
    const storage=page.win.Storage.prototype,remove=storage.removeItem;
    page.win.confirm=()=>true;
    storage.removeItem=function(k){if(k===key)throw Error('模拟拒绝清理');return remove.call(this,k)};
    try{await page.el('sheet-back').onclick();}finally{storage.removeItem=remove;}
    assert.equal(page.run('activeDraft.id'),id);
    assert.equal(page.win.sessionStorage.getItem(key),tail);
    assert.equal(page.el('sheet-rows').querySelector('input').value,'wrong');
    assert.deepEqual(drafts.get(id),before);
    assert.equal(page.writes.length,0);
    await page.el('sheet-back').onclick();await turn();
    assert.equal(page.run('activeDraft'),null);
    assert.equal(page.win.sessionStorage.getItem(key),null);
    assert.deepEqual(drafts.get(id),before);
});

test('半词返回可继续、保留进度再返回，续练时仍可再次保留，原编号只结算一次',async t=>{
    for(const mode of ['spelling','dictation','typing-words','correction']){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open(),prior=structuredClone(p.sessions);
        await p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=1;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','"+(mode==='correction'?'spelling':mode)+"')");
        if(mode==='correction'){typeValue(p.el,p.win,'cta');p.el('check-button').click();}
        typeValue(p.el,p.win,'ca');
        const [id]=drafts.keys();
        const resume=async page=>{
            page.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
            assert.equal(page.el('english-input').value,'ca');
            assert.equal(page.run('activeDraft.id'),id);
        };
        p.el('back-to-menu-button').click();await turn();
        assert.ok(p.el('quiz-leave')?.open);
        p.el('leave-continue').click();
        assert.equal(p.el('english-input').value,'ca');
        assert.equal(p.el('quiz-leave').open,false);
        for(let i=0;i<2;i++){
            if(i)await resume(p);
            p.el('back-to-menu-button').click();
            p.el('leave-keep').click();p.el('leave-keep').click();await turn();await turn();
            assert.equal(p.run('practiceOwner'),null);
            assert.equal(drafts.get(id).steps[0].input,'ca');
            assert.equal(drafts.get(id).steps[0].correcting,mode==='correction');
            assert.equal(drafts.get(id).steps[0].listening,mode==='dictation');
            assert.deepEqual(p.sessions,prior);assert.equal(pending.size,0);
        }
        const q=await open(),before=structuredClone(q.sessions);
        q.run("wordMetadataCache.set('cat',{})");
        await resume(q);
        typeValue(q.el,q.win,'cat');
        if(mode==='spelling'||mode==='dictation')q.el('check-button').click();
        await q.run('showCompletionScreen()');await turn();
        assert.deepEqual([q.writes.length,q.sessions[0].id,q.writes[0].totalWords,q.writes[0].score,drafts.size,pending.size],
            [1,id,1,Number(mode!=='correction'),0,0]);
        assert.deepEqual(q.sessions.slice(1),before);
    }
});

test('半词暂存失败留在原页，稍后重试成功，明确结束只计已判分的题',async t=>{
    for(const keep of [true,false]){
        const {open,store,drafts,pending}=localDraftFixture(t);
        const p=await open(),prior=structuredClone(p.sessions);
        await p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
        typeValue(p.el,p.win,'cat');typeValue(p.el,p.win,'c');await turn();
        const [[id,d]]=drafts,original=structuredClone(d),save=store.save;
        store.save=async()=>{throw Error('模拟暂存失败')};
        typeValue(p.el,p.win,'ca');await turn();
        p.el('back-to-menu-button').click();await turn();
        assert.ok(p.el('quiz-leave')?.open);
        p.el('leave-keep').click();await turn();
        assert.match(p.el('leave-status').textContent,/未能保存/);
        assert.deepEqual(drafts.get(id),original);
        assert.equal(p.el('english-input').value,'ca');
        assert.equal(pending.size,0);assert.deepEqual(p.sessions,prior);
        store.save=save;
        if(keep){
            p.el('leave-keep').click();await turn();await turn();
            assert.equal(p.run('practiceOwner'),null);
            assert.equal(drafts.get(id).steps[0].input,'ca');
            assert.equal(drafts.get(id).summary.answered,1);
            assert.deepEqual(p.sessions,prior);
        }else{
            p.el('leave-finish').click();p.el('leave-finish').click();await turn();await turn();
            assert.deepEqual([p.sessions[0].id,p.writes.length,p.writes[0].score,p.writes[0].totalWords,drafts.size],[id,1,1,1,0]);
            assert.deepEqual(p.sessions.slice(1),prior);
        }
    }
});

test('半词等待保存时切换身份不串档，主动放弃首题不会把未提交内容计错',async t=>{
    for(const switching of [true,false]){
        const {open,drafts,store,pending}=localDraftFixture(t);
        const p=await open(),prior=structuredClone(p.sessions);
        await p.run(startSpelling);typeValue(p.el,p.win,'ca');await turn();
        const [id]=drafts.keys();
        p.el('back-to-menu-button').click();await turn();
        assert.ok(p.el('quiz-leave')?.open);
        if(switching){
            const gate=Promise.withResolvers(),save=store.save;
            store.save=async(...args)=>{await gate.promise;return save(...args)};
            p.el('leave-keep').click();
            assert.equal(p.el('leave-finish').disabled,true);
            await p.init('other');gate.resolve();await turn();await turn();
            assert.equal(p.el('draft-list').childElementCount,0);
            assert.equal(drafts.get(id).steps[0].input,'ca');
            assert.equal(drafts.get(id).summary.owner.userId,'device');
        }else{
            p.el('leave-finish').click();await turn();
            assert.equal(drafts.size,0);assert.match(p.el('message-dialog-text').textContent,/未答题/);
        }
        assert.equal(p.el('quiz-leave').open,false);
        assert.deepEqual(p.sessions,prior);assert.equal(pending.size,0);assert.equal(p.writes.length,0);
    }
});

test('同词不同义跟打转默写后两题答错，结算和立即攻坚都保留题面，刷新后不重复计分',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const p=await open(),prior=structuredClone(p.sessions);
    await p.run("wordMetadataCache.set('bank',{});typingWordsRepetitionCount=1;words=[{english:'bank',chinese:'银行'},{english:'bank',chinese:'河岸'}];launchHubExercise('library','typing-words')");
    for(let i=0;i<2;i++)typeValue(p.el,p.win,'bank');
    await p.run('showCompletionScreen()');await p.el('typing-spelling').onclick();
    for(let i=0;i<2;i++){
        typeValue(p.el,p.win,'bad');p.el('check-button').click();typeValue(p.el,p.win,'bank');
        p.el('next-button').click();await turn();
    }
    await turn();
    const meanings=['河岸','银行'];
    assert.deepEqual(Array.from(p.writes[1].sessionWords,w=>w.chinese).sort(),meanings);
    assert.equal(p.el('wrong-words-list').querySelectorAll('li').length,2);
    const button=p.el('retest-session-wrong-btn');
    assert.match(button.textContent,/2 题/);
    button.click();await turn();
    assert.deepEqual(Array.from(p.run('words'),w=>w.chinese).sort(),meanings);
    typeValue(p.el,p.win,'ba');await p.run('closeDraft(takeDraft(),false)');
    const [id]=drafts.keys();
    const q=await open(),before=structuredClone(q.sessions);
    q.run("wordMetadataCache.set('bank',{})");
    q.el('draft-list').querySelector('.resume-draft').click();await turn();
    assert.equal(q.el('english-input').value,'ba');
    for(let i=0;i<2;i++){
        typeValue(q.el,q.win,'bank');q.el('check-button').click();q.el('next-button').click();await turn();
    }
    assert.deepEqual([q.sessions[0].id,q.writes.length,q.writes[0].score,q.writes[0].totalWords],[id,1,2,2]);
    assert.deepEqual(Array.from(q.writes[0].sessionWords,w=>w.chinese).sort(),meanings);
    assert.deepEqual(q.sessions.slice(1),before);assert.deepEqual(p.sessions.slice(2),prior);
});

test('间隔复习和分析优先最近错义，两义都错时各出一题，跨日答对一义不抹去另一义',async t=>{
    const p=app(t);
    const record=(id,chinese,ok,days,alt)=>({...session(id,'A',ok,days),profileId:'a',mode:'spelling',
        sessionWords:[{english:'bank',chinese,wasCorrect:ok,timeTakenSeconds:1,...(alt?{accepted:['bank',alt]}:{})}]});
    p.sessions.splice(0,p.sessions.length,record('older','银行',true,8),record('recent','河岸',false,3,'shore'),session('other','B',false));
    await p.init();
    const check=async expected=>{
        const prior=structuredClone(p.sessions);
        await p.run('loadPracticeSessionsFromFirestore()');await turn();
        const plan=p.run('getReviewPlan(filterSessionsByProfile(allPracticeSessions),null)');
        const analysis=p.run('analyzeLearningData()');
        assert.equal(plan.totalPracticedWords,1);assert.equal(analysis.distinctWords,1);
        assert.equal(analysis.totalWords,p.sessions.filter(s=>s.profileId==='a').length);
        for(const rows of [plan.selected,analysis.practice.selected]){
            assert.deepEqual(Array.from(rows,w=>w.chinese),expected);
            for(const w of rows)assert.deepEqual(structuredClone(w.accepted),w.chinese==='银行'?['bank','lender']:['bank','shore']);
        }
        assert.deepEqual(p.sessions,prior);
    };
    await check(['河岸']);
    p.sessions.unshift(record('again','银行',false,2,'lender'),record('repeat',' 银行 ',false,2,'lender'));
    await check(['银行','河岸']);
    assert.equal(p.run('getReviewPlan(filterSessionsByProfile(allPracticeSessions),1).selected.length'),1);
    p.sessions.unshift(record('pass','银行',true,1,'lender'));
    await check(['河岸']);
    await p.run("launchReviewMode('spelling',getReviewPlan(filterSessionsByProfile(allPracticeSessions),null).selected)");
    assert.equal(p.el('chinese-prompt').textContent,'河岸');
    typeValue(p.el,p.win,'shore');p.el('check-button').click();await p.run('showCompletionScreen()');
    assert.deepEqual([p.writes[0].score,p.writes[0].sessionWords[0].english],[1,'shore']);
});

test('旧词性与新词头共用学习统计和复习题，保留两次原始作答及词库原件',async t=>{
    const p=app(t);
    const row=(id,english,days)=>({...session(id,'A',false,days),profileId:'a',mode:'spelling',
        sessionWords:[{english,chinese:'书',wasCorrect:false,timeTakenSeconds:2}]});
    p.sessions.splice(0,p.sessions.length,row('old','book（名词）',5),row('new','book',3),session('other','B',false));
    const prior=structuredClone(p.sessions);
    await p.init();
    const analysis=p.run('analyzeLearningData()');
    assert.deepEqual([analysis.distinctWords,analysis.totalWords,analysis.mastery.weak.length,analysis.mastery.weak[0].totalCount],[1,2,1,2]);
    assert.deepEqual(Array.from(analysis.practice.selected,w=>w.english),['book']);
    assert.equal(p.el('wrong-words-count-display').textContent,'1');
    for(const english of ['book','book（名词）']){
        p.win.seed=[{english,chinese:'书'}];p.run('applySelection(seed)');
        const plan=p.run('getReviewPlan(filterSessionsByProfile(allPracticeSessions),null,new Date(),getCurrentLibraryWordSet())');
        assert.deepEqual(Array.from(plan.selected,w=>[w.english,w.chinese,w.totalCount,w.errorCount]),[['book','书',2,2]]);
        assert.equal(p.run('selectedLibraryWords[0].english'),english);
    }
    p.run("switchHubSegment('wrong');selectHubMode('wrong','spelling')");
    p.el('hub-wrong-btn-select-all').click();
    assert.equal(p.run("selectedWrongWords('spelling').words.length"),1);
    await p.run("launchReviewMode('spelling',getReviewPlan(filterSessionsByProfile(allPracticeSessions),null).selected)");
    assert.deepEqual(Array.from(p.run('words'),w=>w.english),['book']);
    typeValue(p.el,p.win,'book');p.el('check-button').click();await p.run('showCompletionScreen()');
    assert.equal(p.writes[0].score,1);assert.deepEqual(p.sessions.slice(1),prior);
});

test('草稿初次写入不可用时不承诺暂存，取消退出保留输入并扣除对话框等待时间',async t=>{
    const {open,store,drafts}=localDraftFixture(t);
    const p=await open(),prior=structuredClone(p.sessions);
    store.save=async()=>{throw Error('模拟无可用空间')};
    let clock=1000;
    p.win.performance.now=()=>clock;
    await p.run(startSpelling);
    clock+=1000;
    typeValue(p.el,p.win,'ca');p.el('back-to-menu-button').click();
    assert.ok(p.el('quiz-leave').open && p.el('leave-keep').hidden);
    assert.match(p.el('leave-status').textContent,/无法保存/);
    clock+=60000;
    p.el('leave-continue').click();
    assert.equal(p.el('english-input').value,'ca');
    assert.deepEqual(p.sessions,prior);
    clock+=1000;
    typeValue(p.el,p.win,'cat');p.el('check-button').click();await p.run('showCompletionScreen()');
    assert.deepEqual([p.writes.length,p.writes[0].score,p.writes[0].sessionWords[0].timeTakenSeconds,drafts.size],[1,1,2,0]);
    assert.deepEqual(p.sessions.slice(1),prior);
});

test('保留进度尚未返回时切换身份，已判题和半词一起留给原档案，续答按原编号只计一场',async t=>{
    for(const mode of ['typing-words','spelling','dictation','correction']){
        const {open,drafts,pending,store}=localDraftFixture(t);
        const p=await open(),before=structuredClone(p.sessions);
        p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2");
        if(mode==='typing-words'){
            await p.run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
            typeValue(p.el,p.win,'cat');
        }else if(mode==='correction'){
            await p.run(startSpelling);
            typeValue(p.el,p.win,'cta');p.el('check-button').click();
        }else{
            await p.run("words=[{english:'cat',chinese:'猫'},{english:'dog',chinese:'狗'}];launchHubExercise('library','"+mode+"')");
            typeValue(p.el,p.win,p.run('words[0].english'));p.el('check-button').click();p.el('next-button').click();
        }
        const target=p.run('words[currentWordIndex].english'),input=target.slice(0,2);
        typeValue(p.el,p.win,input);await turn();await turn();
        const [[id,prior]]=drafts;
        assert.equal(prior.summary.answered,1);
        const gate=Promise.withResolvers(),save=store.save;
        store.save=async(...args)=>{await save(...args);await gate.promise};
        p.el('back-to-menu-button').click();p.el('leave-keep').click();await turn();
        assert.ok(p.el('leave-keep').disabled);
        await p.init('other');gate.resolve();await turn();await turn();
        assert.equal(p.el('quiz-leave').open,false);assert.equal(p.el('english-input').value,'');
        assert.equal(p.el('draft-list').childElementCount,0);
        assert.deepEqual(p.sessions,before);
        assert.deepEqual([drafts.size,pending.size,p.writes.length],[1,0,0]);
        const current=drafts.get(id);
        assert.deepEqual(current.paper,prior.paper);assert.deepEqual(current.summary.owner,prior.summary.owner);
        assert.deepEqual(current.steps.slice(1),prior.steps.slice(1));assert.equal(current.steps[0].input,input);
        store.save=save;
        const q=await open(),original=structuredClone(q.sessions);
        q.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
        assert.equal(q.el('english-input').value,input);assert.equal(q.run('activeDraft.id'),id);
        typeValue(q.el,q.win,target);
        if(mode==='dictation'||mode==='spelling')q.el('check-button').click();
        await q.run('showCompletionScreen()');await turn();
        assert.deepEqual([q.sessions[0].id,q.writes.length,q.writes[0].score,q.writes[0].totalWords,drafts.size,pending.size],
            [id,1,mode==='correction'?0:2,mode==='correction'?1:2,0,0]);
        assert.deepEqual(q.sessions.slice(1),original);
    }
});

test('保留半词后写入失败再切换身份，原档案能核对标签页暂存，继续或明确结束可撤回保留选择',async t=>{
    for(const action of ['switch','continue','finish']){
        const {open,drafts,pending,store}=localDraftFixture(t);
        const p=await open(),prior=structuredClone(p.sessions);
        await p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
        typeValue(p.el,p.win,'cat');typeValue(p.el,p.win,'c');await turn();
        const [id]=drafts.keys(),save=store.save;
        store.save=async()=>{throw Error('模拟设备写入失败')};
        typeValue(p.el,p.win,'ca');await turn();
        p.el('back-to-menu-button').click();await p.el('leave-keep').onclick();
        assert.match(p.el('leave-status').textContent,/未能保存/);
        store.save=save;
        if(action==='finish'){
            await p.el('leave-finish').onclick();await turn();
            assert.deepEqual([p.writes.length,p.sessions[0].id,p.writes[0].totalWords,drafts.size],[1,id,1,0]);
            assert.deepEqual(p.sessions.slice(1),prior);
        }else{
            if(action==='continue')p.el('leave-continue').click();
            await p.init('other');await turn();await turn();
            assert.deepEqual(p.sessions,prior);assert.equal(p.el('draft-list').childElementCount,0);
            if(action==='continue'){
                assert.deepEqual([drafts.size,pending.size,pending.get(id)?.record.totalWords],[0,1,1]);
            }else{
                assert.deepEqual([drafts.size,pending.size],[1,0]);
                await p.init('device');await p.run('refreshDrafts()');await turn();await turn();
                assert.equal(drafts.get(id).steps[0].input,'ca');
                assert.deepEqual(p.sessions,prior);
            }
        }
    }
});

test('保留进度等待期间共享授权失效，原共享草稿不结算也不转到本机空间',async t=>{
    const {open,drafts,pending,store}=localDraftFixture(t);
    const p=await open(),prior=structuredClone(p.sessions);
    p.run("syncCode='demo-shared';profileSpace=getUserDataPath()");
    await p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2;words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','typing-words')");
    typeValue(p.el,p.win,'cat');typeValue(p.el,p.win,'ca');await turn();
    const [[id,old]]=drafts;assert.match(old.summary.owner.path,/demo-shared/);
    const gate=Promise.withResolvers(),save=store.save;
    store.save=async(...args)=>{await gate.promise;await save(...args)};
    p.el('back-to-menu-button').click();p.el('leave-keep').click();
    const revoked=p.run('leaveSharedSpace(true)');await turn();
    gate.resolve();await revoked;await turn();await turn();
    assert.equal(p.run('syncCode'),'');assert.equal(p.el('quiz-leave').open,false);
    assert.deepEqual([drafts.size,pending.size,p.el('draft-list').childElementCount,p.writes.length],[1,0,0,0]);
    assert.deepEqual(drafts.get(id).paper,old.paper);
    assert.equal(drafts.get(id).steps[0].input,'ca');
    assert.deepEqual(p.sessions,prior);
});

test('自动复习和分析中旧词头待核对时，正常题仍能开练、保留半词并按原编号结算',async t=>{
    for(const route of ['spelling','typing','analysis']){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open();
        const record=(id,english,chinese)=>({...session(id,'A',false,3),profileId:'a',mode:'spelling',
            sessionWords:[{english,chinese,wasCorrect:false,timeTakenSeconds:1}]});
        p.sessions.splice(0,p.sessions.length,record('amb','test（待核对）','测验'),record('cat','cat','猫'),
            record('book','book（名词）','书'),{...record('other','other（说明）','其他'),profileName:'B',profileId:'b'});
        const old=structuredClone(p.sessions);
        await p.run('loadPracticeSessionsFromFirestore()');await turn();
        p.run("wordMetadataCache.set('book',{});wordMetadataCache.set('cat',{})");
        if(route==='analysis'){
            p.run('showAnalysisPanel()');
            assert.match(p.el('analysis-content').textContent,/test（待核对）/);
            p.el('analysis-start').click();
        }else{
            if(route==='typing')p.el('review-details').querySelector('[data-mode="typing"]').click();
            assert.equal(p.el('review-summary-title').textContent,'今日复习 2 词');
            assert.match(p.el('review-check').textContent,/test（待核对）/);
            assert.doesNotMatch(p.el('review-check').textContent,/other（说明）/);
            p.el('review-quick-start').click();
        }
        await turn();await turn();
        assert.equal(p.el('quiz-section').style.display,'block');
        const targets=Array.from(p.run('words'),w=>w.english);
        assert.deepEqual([...targets].sort(),['book','cat']);
        const [id]=drafts.keys();
        typeValue(p.el,p.win,targets[0].slice(0,1));p.el('back-to-menu-button').click();
        await p.el('leave-keep').onclick();await turn();
        assert.deepEqual(p.sessions,old);assert.equal(pending.size,0);
        const q=await open(),prior=structuredClone(q.sessions);
        q.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
        assert.equal(q.el('english-input').value,targets[0].slice(0,1));
        for(const target of targets){
            typeValue(q.el,q.win,target);
            if(route!=='typing'){q.el('check-button').click();q.el('next-button').click()}
            await turn();
        }
        if(route==='typing')await q.run('showCompletionScreen()');
        await turn();
        assert.deepEqual([q.writes.length,q.sessions[0].id,q.writes[0].score,q.writes[0].totalWords,drafts.size],[1,id,2,2,0]);
        assert.deepEqual(q.sessions.slice(1),prior);
    }
});

test('旧词头全部待核对时停用空练习，其他模式仍可选，换档后清空提示且不写历史',async t=>{
    const p=app(t);
    const row=(id,english)=>({...session(id,'A',false),profileId:'a',mode:'spelling',
        sessionWords:[{english,chinese:'测验',wasCorrect:false,timeTakenSeconds:2}]});
    p.sessions.splice(0,p.sessions.length,row('a','test（待核对）'),row('b','<b>word</b>（旧备注）'),session('b1','B',false));
    const prior=structuredClone(p.sessions);
    await p.init();
    assert.equal(p.el('review-quick-start').hidden,true);
    assert.equal(p.el('review-extra-challenge-btn'),null);
    assert.match(p.el('review-details').textContent,/待核对/);
    assert.match(p.el('review-check').textContent,/2 个词/);
    assert.equal(p.el('review-check').querySelector('b'),null);
    const mode=m=>p.el('review-details').querySelector('[data-mode="'+m+'"]').click();
    for(const m of ['flashcard','typing','mcq','spelling']){
        mode(m);
        const filtered=['spelling','typing'].includes(m);
        assert.equal(p.el('review-quick-start').hidden,filtered);
        assert.equal(p.run('currentDisplayReviewWords.length'),filtered?0:2);
        assert.equal(!!p.el('review-check').textContent,filtered);
    }
    p.run('showAnalysisPanel()');
    assert.equal(p.el('analysis-start'),null);
    assert.match(p.el('analysis-content').textContent,/test（待核对）/);
    p.run("hideAnalysisPanel();applyProfile(allUserProfiles.find(p=>p.id==='b'),false)");
    await turn();
    assert.equal(p.el('review-check').textContent,'');
    assert.equal(p.el('review-quick-start').hidden,false);
    assert.deepEqual(p.sessions,prior);assert.equal(p.writes.length,0);
});

test('随机加练只选可练词，选词范围没有正常题时不越界，手动选词仍逐条核对',async t=>{
    const p=app(t);
    const old='pen（待确认）';
    p.sessions.splice(0,p.sessions.length,{...session('ok','A',true,0),sessionWords:['cat',old].map(english=>({english,chinese:'示例',wasCorrect:true}))});
    const prior=structuredClone(p.sessions);
    await p.init();
    assert.match(p.el('review-extra-challenge-btn').textContent,/随机练 1 词/);
    p.run("applySelection([{english:'pen（待确认）',chinese:'示例'}]);currentReviewScope='library';updateReviewCard()");
    assert.equal(p.el('review-extra-challenge-btn'),null);
    assert.equal(p.el('review-quick-start').hidden,true);
    await p.run("launchHubExercise('library','spelling')");
    assert.match(p.el('message-dialog-text').textContent,/核对英文词头/);
    assert.equal(p.run('practiceOwner'),null);
    p.el('message-dialog-close-button').click();
    p.run("currentReviewScope='all';updateReviewCard()");
    p.el('review-extra-challenge-btn').click();await turn();await turn();
    assert.deepEqual(Array.from(p.run('words'),w=>w.english),['cat']);
    assert.deepEqual(p.sessions,prior);assert.equal(p.writes.length,0);
});

// 同一英文可能对应不同题目。复习范围只用于新组题，旧记录、词库和草稿不跟着筛掉。
function reviewRecord(id,english,chinese,correct,days,accepted=null) {
    return {...session(id,'A',correct,days),profileId:'a',practiceMode:'单词拼写',mode:'spelling',
        sessionWords:[{english,chinese,wasCorrect:correct,timeTakenSeconds:1,...(accepted?{accepted}:{})}]};
}

test('已选词按明确释义复习，未选错义不抢占配额，切回全部仍优先错义',async t=>{
    const p=app(t);
    p.sessions.splice(0,p.sessions.length,
        reviewRecord('finance','bank',' 银行 ',true,6,['bank','lender']),reviewRecord('river','bank','河岸',false,2,['bank','shore']),
        reviewRecord('noun','book（名词）','书',false,4),reviewRecord('verb','book','预订',false,3,['book','reserve']));
    const prior=structuredClone(p.sessions);
    await p.init();
    const selection=[{english:'BANK',chinese:'银行'},{english:'book','chinese':'书'}];
    p.win.selection=structuredClone(selection);
    p.run("applySelection(selection);currentReviewScope='library';updateReviewCard()");
    const items=()=>structuredClone(p.run('currentDisplayReviewWords.map(w=>[w.english,w.chinese,w.accepted]).sort()'));
    for(const mode of ['spelling','typing','flashcard','mcq']){
        p.el('review-details').querySelector('[data-mode="'+mode+'"]').click();
        assert.deepEqual(items(),[['bank','银行',['bank','lender']],['book','书',null]]);
        assert.equal(p.el('review-summary-title').textContent,'已选词 2 词');
    }
    p.el('review-details').querySelector('[data-mode="spelling"]').click();
    p.el('review-details').querySelector('[data-scope="all"]').click();
    assert.deepEqual(items().map(w=>w[1]),['河岸','书','预订']);
    p.el('review-details').querySelector('[data-scope="library"]').click();
    assert.deepEqual(structuredClone(p.run('selectedLibraryWords')),selection);
    p.run("applySelection([selection[0]])");
    p.el('review-quick-start').click();await turn();await turn();
    assert.equal(p.el('chinese-prompt').textContent,'银行');
    assert.deepEqual(structuredClone(p.run('words[0].accepted')),['bank','lender']);
    assert.deepEqual(p.sessions,prior);
});

test('已选释义缺失或不符时不借用其他题面，混合范围和随机加练仅含能确认的题',async t=>{
    const p=app(t);
    p.sessions.splice(0,p.sessions.length,reviewRecord('missing','bank',null,false,4),reviewRecord('other','book','预订',false,2),
        reviewRecord('good','cat','猫',true,0),reviewRecord('bad','cat','猫科动物',false,2));
    const prior=structuredClone(p.sessions);
    await p.init();
    p.run("applySelection([{english:'bank',chinese:'银行'},{english:'book（名词）',chinese:'书'}]);currentReviewScope='library';updateReviewCard()");
    assert.equal(p.el('review-quick-start').hidden,true);
    assert.equal(p.el('review-extra-challenge-btn'),null);
    assert.match(p.el('review-check').textContent,/历史.*释义.*未获取|历史.*缺少.*释义/);
    assert.match(p.el('review-check').textContent,/bank/);
    assert.doesNotMatch(p.el('review-check').textContent,/预订/);
    p.run("applySelection([...selectedLibraryWords,{english:'cat',chinese:'猫'}])");
    assert.equal(p.el('review-quick-start').hidden,true);
    assert.match(p.el('review-extra-challenge-btn').textContent,/随机练 1 词/);
    p.el('review-extra-challenge-btn').click();await turn();await turn();
    assert.deepEqual(structuredClone(p.run('words.map(w=>[w.english,w.chinese])')),[['cat','猫']]);
    assert.deepEqual(p.sessions,prior);
});

test('熟记速验只保护本义，刷新后其他错义仍可复习和分析，切换范围和档案不串用',async t=>{
    const p=app(t);
    p.sessions.splice(0,p.sessions.length,reviewRecord('finance','bank','银行',false,5,['bank','lender']),
        reviewRecord('river','bank','河岸',false,2,['bank','shore']),{...reviewRecord('other','bank','河岸',false,2),profileId:'b',profileName:'B'});
    const before=structuredClone(p.sessions);
    await p.init();p.el('review-expand').click();p.el('open-review-list-btn').click();
    p.win.document.querySelector('.review-modal-master-btn[data-chinese="河岸"]').click();
    p.el('verify-spelling-input').value='bank';await p.el('verify-submit-btn').onclick();await turn();
    const cues=()=>Array.from(p.run('currentDisplayReviewWords'),w=>w.chinese);
    assert.deepEqual(cues(),['银行']);
    assert.equal(p.win.document.querySelectorAll('.review-modal-master-btn').length,1);
    assert.match(p.el('verify-feedback').textContent,/河岸/);
    assert.deepEqual([p.writes.length,p.writes[0].practiceMode,p.writes[0].mode,p.writes[0].countsForAccuracy],[1,'标记熟记','mastery-meaning',false]);
    assert.deepEqual(p.sessions.slice(1),before);
    p.run("closeMasteryVerifyGate()");
    await p.run('loadPracticeSessionsFromFirestore()');await turn();
    assert.deepEqual(cues(),['银行']);
    const analysis=p.run('analyzeLearningData()');
    assert.deepEqual([analysis.totalWords,analysis.independentAttempts,analysis.distinctWords],[2,2,1]);
    assert.deepEqual(structuredClone(analysis.practice.selected.map(w=>[w.chinese,w.accepted])),[['银行',['bank','lender']]]);
    p.run("applySelection([{english:'BANK',chinese:' 河岸 '}]);currentReviewScope='library';updateReviewCard()");
    assert.deepEqual(cues(),[]);
    assert.equal(p.el('review-extra-challenge-btn'),null);
    p.run("currentReviewScope='all';applyProfile(allUserProfiles[1])");
    assert.deepEqual(cues(),['河岸']);
    p.run("applyProfile(allUserProfiles[0])");
    assert.deepEqual(cues(),['银行']);
    assert.deepEqual(p.sessions.slice(1),before);
});

test('新熟记各义独立到期和遇错解除，旧整词熟记仍按完整档案核对，缺失释义不覆盖明确题面',async t=>{
    const p=app(t);
    const mark=(id,meaning,days,legacy=false)=>({...reviewRecord(id,'book（名词）',meaning,true,days),
        practiceMode:'标记熟记',source:'mastery',mode:legacy?null:'mastery-meaning',countsForAccuracy:false});
    const old=reviewRecord('old','book',' 书 ',false,50), other=reviewRecord('other','book','预订',false,45);
    const noun=mark('noun','书',4),verb=mark('verb','预订',9);
    const again=reviewRecord('again','BOOK','预订',false,2);
    p.sessions.splice(0,p.sessions.length,old,other,noun,verb);
    await p.init();
    const due=(days=0,filter=false)=>Array.from(p.run('getReviewPlan(practiceView().rows,null,new Date(Date.now()+'+days+'*86400000),'+(filter?'getCurrentLibraryWordSet()':'null')+').selected'),w=>w.chinese);
    assert.deepEqual(due(),[]);assert.deepEqual(due(22),['预订']);assert.deepEqual(due(27),['预订','书']);
    const change=async(...extras)=>{
        p.sessions.splice(0,p.sessions.length,old,other,...extras);
        await p.run('loadPracticeSessionsFromFirestore()');await turn();
    };
    await change(again,noun,verb);assert.deepEqual(due(),['预订']);
    await change(mark('none',null,1));assert.deepEqual(due(),['预订','书']);
    const legacy=mark('legacy','书',4,true);
    await change(legacy);assert.deepEqual(due(),[]);
    p.run("applySelection([{english:'book',chinese:'书'}])");
    assert.deepEqual(due(0,true),[]);
    await change(again,legacy);assert.deepEqual(due(0,true),['书']);
    assert.deepEqual(due(),['预订','书']);
    assert.equal(p.writes.length,0);
});

test('同义拼写按完整候选组只出一题，跨日答对实际备选词后刷新不再推同题，旧记录与未结算草稿安全',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const history=[reviewRecord('old','big','大的',false,8,['big','large']),reviewRecord('other','large',' 大的 ',true,6,['large','big'])];
    const run=async()=>{
        const p=await open();
        p.sessions.splice(0,p.sessions.length,...structuredClone(history));
        await p.run("wordMetadataCache.set('big',{});wordMetadataCache.set('large',{});loadPracticeSessionsFromFirestore()");await turn();
        return p;
    };
    const p=await run();
    for(const rows of [p.run('currentDisplayReviewWords'),p.run('analyzeLearningData().practice.selected')]){
        assert.deepEqual(structuredClone(rows.map(w=>[w.english,w.chinese,w.accepted])),[['big','大的',['big','large']]]);
    }
    p.el('review-quick-start').click();await turn();await turn();
    typeValue(p.el,p.win,'lar');p.el('back-to-menu-button').click();p.el('leave-keep').click();await turn();await turn();
    const [[id,old]]=drafts;
    assert.equal(old.paper.questions.length,1);
    const q=await run();
    q.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
    assert.equal(q.el('english-input').value,'lar');
    typeValue(q.el,q.win,'large');q.el('check-button').click();await q.run('showCompletionScreen()');await turn();
    assert.deepEqual([q.writes.length,q.sessions[0].id,q.writes[0].score,q.writes[0].totalWords,drafts.size,pending.size],[1,id,1,1,0,0]);
    assert.equal(q.writes[0].sessionWords[0].english,'large');
    assert.deepEqual(structuredClone(q.writes[0].sessionWords[0].accepted),['big','large']);
    assert.deepEqual(q.sessions.slice(1),history);assert.deepEqual(p.sessions,history);
    await q.run("goBackToMainMenu();loadPracticeSessionsFromFirestore()");await turn();
    assert.equal(q.run('currentDisplayReviewWords.length'),0);
    assert.match(q.el('review-extra-challenge-btn').textContent,/随机练 1 词/);
    const analysis=q.run('analyzeLearningData()');
    assert.deepEqual([analysis.practice.selected.length,analysis.distinctWords,analysis.totalWords,analysis.independentCorrect],[0,2,3,2]);
    assert.equal(q.run("currentWrongSessions().length"),1);
    q.run("applySelection([{english:'big',chinese:'大的'}]);currentReviewScope='library';updateReviewCard()");
    assert.equal(q.run('currentDisplayReviewWords.length'),0);
});

test('错题本同义拼写合并反序候选，切换听写保留两个发音目标，跟打和原错题不变',async t=>{
    const p=app(t);
    p.sessions.splice(0,p.sessions.length,reviewRecord('one','big','大的',false,5,['big','large']),
        reviewRecord('two','large','大的',false,4,['large','big']));
    const before=structuredClone(p.sessions);
    await p.init();p.run("switchHubSegment('wrong');selectHubMode('wrong','spelling')");
    p.el('hub-wrong-btn-select-all').click();
    for(const [mode,n] of [['spelling',1],['dictation',2],['typing-words',2],['spelling',1]]){
        p.win.modeName=mode;
        p.run("selectHubMode('wrong',modeName)");
        assert.equal(p.run("selectedWrongWords(modeName).words.length"),n);
        assert.match(p.el('hub-wrong-stat-tag').textContent,new RegExp('共 '+n+' 词'));
    }
    await p.run("launchHubExercise('wrong','spelling')");
    assert.equal(p.run('words.length'),1);
    assert.deepEqual(Array.from(p.run('words[0].accepted')).sort(),['big','large']);
    assert.deepEqual(p.sessions,before);
});

test('熟记后的分析不从历史薄弱词补回已保护的释义，缺少提示单独列出',async t=>{
    const p=app(t);
    p.sessions.splice(0,p.sessions.length,reviewRecord('river','bank','河岸',false,4),reviewRecord('unknown','bank',null,false,1));
    await p.init();await p.run("markWordAsMastered('bank','河岸')");await turn();
    const analysis=p.run('analyzeLearningData()');
    assert.deepEqual(structuredClone(analysis.practice.selected),[]);
    assert.deepEqual(structuredClone(analysis.practice.missing),['bank']);
    assert.equal(p.run('currentDisplayReviewWords[0].chinese'),null);
});

test('同义组命中后的下个复习日按实际答对词核对，新错立即恢复，互不相同的答案组不丢失',async t=>{
    const p=app(t);
    p.sessions.splice(0,p.sessions.length,reviewRecord('old','big','大的',false,8,['big','large']),
        reviewRecord('hit','large','大的',true,1,['big','large']));
    await p.init();
    assert.equal(p.run('currentDisplayReviewWords.length'),0);
    assert.equal(p.run('analyzeLearningData().practice.selected.length'),0);
    assert.equal(p.run('getReviewPlan(practiceView().rows,null,new Date(Date.now()+2*86400000)).selected.length'),1);
    p.sessions.unshift(reviewRecord('miss','big','大的',false,0,['big','large']),reviewRecord('other','big','大的',false,2,['big','huge']));
    await p.run('loadPracticeSessionsFromFirestore()');await turn();
    assert.deepEqual(structuredClone(p.run('currentDisplayReviewWords.map(w=>w.accepted)')),[['big','large'],['big','huge']]);
    p.run("currentReviewMode='typing';updateReviewCard()");
    assert.deepEqual(Array.from(p.run('currentDisplayReviewWords'),w=>w.english),['big']);
    p.run("switchHubSegment('wrong');selectHubMode('wrong','spelling')");
    p.el('hub-wrong-btn-select-all').click();
    const wrong=p.run("selectedWrongWords('spelling').words");
    assert.deepEqual(structuredClone(wrong.map(w=>w.accepted).sort()),[['big','huge'],['big','large']]);
    assert.equal(p.writes.length,0);
});

test('旧卷两道同组错题仍按原题结算，新开立即攻坚只练一次',async t=>{
    const p=app(t);await p.init();
    const before=structuredClone(p.sessions);
    await p.run("wordMetadataCache.set('big',{});wordMetadataCache.set('large',{});launchReviewMode('spelling',[{english:'big',chinese:'大的',accepted:['big','large']},{english:'large',chinese:'大的',accepted:['large','big']}])");
    for(let i=0;i<2;i++){
        typeValue(p.el,p.win,'small');p.el('check-button').click();
        typeValue(p.el,p.win,p.run("words[currentWordIndex].english"));p.el('next-button').click();await turn();
    }
    await turn();
    assert.deepEqual([p.writes.length,p.writes[0].totalWords,p.writes[0].score],[1,2,0]);
    assert.deepEqual(Array.from(p.writes[0].sessionWords,w=>w.english).sort(),['big','large']);
    assert.deepEqual(p.sessions.slice(1),before);
    assert.match(p.el('retest-session-wrong-btn').textContent,/1 题/);
    p.el('retest-session-wrong-btn').click();await turn();
    assert.equal(p.run('words.length'),1);
    assert.deepEqual(Array.from(p.run('words[0].accepted')).sort(),['big','large']);
});
