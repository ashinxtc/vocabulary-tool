import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {JSDOM} from 'jsdom';
import {app,html,main,session,turn} from './page.mjs';
import {createPronunciationPlayer,phoneticForAccent,youdaoUrl,speechLocale,voiceRate} from '../pronunciation.mjs';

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
    assert(run('leaveDialog.open && leaveKeep.hidden'));
    assert.equal(writes.length,1);
    await run('leaveFinish.onclick()');
    assert.equal(writes.length,2);
    assert.equal(writes[1].totalWords,1);
});

test('选择题重复点击不跳题，保留来源和题型，未答直接退出不生成场次',async t=>{
    const {init,run,writes}=app(t);await init();
    const start=()=>run("words=['cat','dog'].map(english=>({english,chinese:'义',mcOptions:[{english},{english:'other'},{english:'third'},{english:'fourth'}]}));launchHubExercise('library','mcq')");
    await start();
    run('mcBackToMenuButton.click()');await turn();
    assert(run('leaveDialog.open'));await run('leaveFinish.onclick()');
    assert.equal(writes.length,0);
    assert.match(run('messageDialogText.textContent'),/未答题/);
    run('messageDialogCloseButton.click()');await start();
    run("mcSpeakButton.click();[...mcOptionsContainer.children].find(b=>b.dataset.word===words[currentMcQuizIndex].english).click();mcNextButton.click();mcNextButton.click()");
    assert.equal(run('currentMcQuizIndex'),1);
    run("mcSpeakButton.click();[...mcOptionsContainer.children].find(b=>b.dataset.word==='other').click();mcNextButton.click()");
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
    run("showExampleSentenceEnabled=false");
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

// 仅接管一秒的反馈延迟。额外保留过期回调，以模拟切题时已经排队的浏览器事件。
function feedbackTimer(win){
    const timers=new Map(),schedule=win.setTimeout.bind(win),cancel=win.clearTimeout.bind(win);
    win.setTimeout=(fn,ms,...args)=>{
        if(ms!==1000)return schedule(fn,ms,...args);
        const key=Symbol();
        timers.set(key,fn);
        return key;
    };
    win.clearTimeout=key=>{if(!timers.delete(key) && typeof key!=='symbol')cancel(key)};
    const current=()=>{
        assert.equal(timers.size,1);
        return [...timers.values()][0];
    };
    return {current,empty:()=>assert.equal(timers.size,0),fire(){
        const fn=current();
        timers.clear();
        fn();
    }};
}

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
    const timer=feedbackTimer(win);
    typeValue(el,win,'cat');
    assert.equal(el('chinese-prompt').querySelectorAll('.done').length,3);
    assert.equal(run('score'),1);
    timer.fire();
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
    run("speechRecognition=mic;pronunciationCheckEnabled=true;autoSpeakCheckbox.checked=true;youdaoCheckbox.checked=false;showExampleSentenceEnabled=false;wordMetadataCache.set('cat',{});wordMetadataCache.set('owl',{})");
    await run("launchReviewMode('typing',[{english:'cat',chinese:'猫'},{english:'owl',chinese:'猫头鹰'}])");
    assert.deepEqual(spoken.map(x=>x.text),['cat']);
    typeValue(el,win,'cat');
    typeValue(el,win,'o');
    assert.deepEqual(spoken.map(x=>x.text),['cat','cat','owl']);
    spoken[0].onerror();
    spoken[1].onstart();spoken[1].onend();
    assert.equal(starts,0);
    spoken[2].onstart();
    spoken[2].onend();
    assert.equal(starts,1);
    assert.equal(run('pronunciationTarget'),'owl');
    el('speak-again-button').click();
    assert.equal(win.document.activeElement,el('english-input'));
    assert.equal(el('english-input').value,'o');
    assert.deepEqual(spoken.map(x=>x.text),['cat','cat','owl','owl']);
    typeValue(el,win,'owl');
    await run('showCompletionScreen()');
    spoken[3].onend();spoken[4].onend();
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
    el('answer-replay-checkbox').click();
    const spoken=[];
    win.speechSynthesis={cancel(){},speak(u){spoken.push(u.text)}};
    win.SpeechSynthesisUtterance=class {constructor(text){this.text=text}};
    let stops=0;
    win.testMic={stop(){stops++}};
    run("wordMetadataCache.set('cat',{phonetic:'/kat/'});wordMetadataCache.set('owl',{});typingWordsRepetitionCount=2;showExampleSentenceEnabled=false;autoSpeakCheckbox.checked=false;typingPrefs.read='first';youdaoCheckbox.checked=false");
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

test('跟打可先输入，延迟音标仅请求一次，返回时不会清空字母或错误推进',async t=>{
    const {init,run,win,el,writes}=app(t);await init();
    let release,requests=0;
    const waiting=new Promise(resolve=>{release=resolve});
    win.fetch=async (url,options)=>{
        requests++;
        assert.equal(url,'https://api.dictionaryapi.dev/api/v2/entries/en/zebra');
        assert.equal(options.body,undefined);
        await waiting;
        return {ok:true,json:async()=>[{word:'zebra',phonetic:'mock'}]};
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
    assert.equal(target.querySelector('.typing-letter.current').textContent,'b');
    assert.equal(target.querySelector('.syllable-start'),null);
    assert.equal(el('next-button').style.display,'none');
    const timer=feedbackTimer(win);
    typeValue(el,win,'zebra');
    timer.fire();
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
    run('showAnalysisPanel();showExampleSentenceEnabled=false');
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
    await turn();assert.equal(el('flashcard-content').style.display,'block');
    el('flashcard-next-button').click();await turn();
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
    el('message-dialog-close-button').click();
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
    el('message-dialog-close-button').click();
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
    win.testMic={stop:()=>{stopped++}};
    run(`speechRecognition=testMic;isListeningForPronunciation=true;
         chinesePrompt.textContent=englishInput.value=qiDraft.value=wordInput.value='私有释义';
         englishExampleSentence.textContent=flashcardExampleEng.textContent=analysisContent.textContent='私有释义';
         quickImportModal.style.display='flex';showMessage('私有释义');`);
    assert.equal(stopped,1);assert(!run('isListeningForPronunciation'));
    win.speechSynthesis={cancel:()=>{cancelled++}};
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
    return {drafts,store,pending,open,held};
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
    const timer=feedbackTimer(win);
    typeValue(el,win,'cat');
    const stale=timer.current();
    const restore=rewindPageClock(win);
    typeValue(el,win,'cat');
    stale();assert(el('clock-warning').hidden);
    timer.fire();await turn();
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
        else if(mode==='exit'){
            el('sb-back-to-menu-button').click();
            assert(el('quiz-leave').open && el('clock-warning').hidden);
            assert.deepEqual([writes.length,pending.size],[0,0]);
            await el('leave-finish').onclick();
        }else el('sb-next-button').click();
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
            assert.match(p.el('message-dialog-text').textContent,/尚未确认保存/);
            p.el('message-dialog-close-button').click();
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
            // “继续”取消了上次退出，但随后身份中断仍需保留未完成的整场。
            assert.deepEqual([drafts.size,pending.size],[1,0]);
            await p.init('device');await p.run('refreshDrafts()');await turn();await turn();
            assert.equal(drafts.get(id).steps[0].input,'ca');
            assert.deepEqual(p.sessions,prior);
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

// 用独立计时器控制每一路的先后顺序，覆盖迟到、超时及重复通知。无网络，也不启用麦克风。
function voiceFixture() {
    let now=0;
    const clips=[],played=[],spoken=[],notices=[],timers=new Map();
    const tick=ms=>{
        const target=now+ms;
        while(true){
            const due=[...timers].filter(([,time])=>time<=target).sort((a,b)=>a[1]-b[1])[0];
            if(!due)break;
            const [fn,at]=due;
            timers.delete(fn);now=at;fn();
        }
        now=target;
    };
    class Audio {
        constructor(src){this.src=src;this.readyState=0;this.currentTime=0;this.paused=true;}
        load(){if(this.src)clips.push(this);}
        play(){
            if(this.src?.startsWith('data:'))return Promise.resolve();
            played.push(this);this.paused=false;
            const task=Promise.withResolvers();
            this.resolve=task.resolve;this.reject=task.reject;
            return task.promise;
        }
        pause(){this.paused=true;}
        removeAttribute(name){if(name==='src')this.src='';}
    }
    const view={Audio,performance:{now:()=>now},
        setTimeout(fn,ms){timers.set(fn,now+ms);return fn;},clearTimeout(fn){timers.delete(fn);},
        speechSynthesis:{speak:u=>spoken.push(u),cancel(){},getVoices:()=>[{lang:'en-US',localService:true}]},
        SpeechSynthesisUtterance:class {constructor(text){this.text=text;}}};
    const player=createPronunciationPlayer({view,notify:m=>notices.push(m)});
    const read=(word,opts={})=>player.speak(word,{sources:['youdao'],browser:true,...opts});
    return {view,player,read,clips,played,spoken,tick,timers,notices};
}

test('发音地址不包含中文注释，保留短语、撇号和连字符，旧词典开关不能触发录音请求',()=>{
    for (const [text,word] of [['cat（名词）','cat'],['DON’T','DON\'T'],['good  morning','good morning'],['ice-cream','ice-cream'],['rock & roll','rock and roll']]) {
        const url=new URL(youdaoUrl(text));
        assert.equal(url.origin,'https://dict.youdao.com');assert.equal(url.pathname,'/dictvoice');
        assert.deepEqual([...url.searchParams],[['audio',word],['type','2']]);
    }
    for(const text of ['猫','cat 隐私备注','tea/coffee','','a'.repeat(121),null])assert.equal(youdaoUrl(text),null);
    const f=voiceFixture();
    for (const source of ['free','mw']){
        f.player.preload(['cat'],source);
        f.read('cat',{sources:[source],browser:false});
    }
    assert.deepEqual(f.clips,[]);assert.deepEqual(f.played,[]);assert.deepEqual(f.spoken,[]);
});

test('首词同步请求发音，预载最多三个不同词，切换和重听复用同一音频，退出释放资源',()=>{
    const f=voiceFixture();
    f.read('cat');assert.equal(f.played.length,1);
    f.player.preload(['dog','dog','apple','school','x'],'youdao');
    assert.equal(f.clips.length,4);
    const [cat,dog]=f.clips;
    assert(f.clips.every(a=>a.preload==='auto'));cat.readyState=4;cat.currentTime=1;
    cat.onplaying();dog.readyState=4;
    f.read('cat');assert.equal(f.played[1],cat);assert.equal(cat.currentTime,0);
    f.read('dog');assert.equal(f.played[2],dog);assert(cat.paused);
    f.player.clear();assert.equal(f.timers.size,0);assert(f.clips.every(c=>!c.src && c.paused));
});

test('有道同时触发媒体错误和 play 拒绝只切换一次，合成语音播完才触发自检',async()=>{
    const f=voiceFixture();let done=0;
    f.read('cat',{ended:()=>done++});
    const a=f.played[0],late=a.onended;
    a.onerror();a.reject(Error('重复通知'));await turn();
    assert.equal(f.played.length,1);assert.equal(f.spoken.length,1);
    const b=f.spoken[0];b.onstart();f.tick(5100);late();assert.equal(done,0);
    const end=b.onend;end();end();assert.equal(done,1);
    assert.equal(f.timers.size,0);assert.equal(f.spoken.length,1);
});

test('有道起播超时立即转一次本机语音，不等词典，手动重听可立即重试失败地址',async()=>{
    const f=voiceFixture();f.read('school');
    const a=f.played[0],error=a.onerror;
    f.tick(1249);assert.equal(f.spoken.length,0);
    f.tick(1);assert(a.paused);assert.equal(a.src,'');assert.deepEqual(f.spoken.map(u=>u.text),['school']);
    assert.equal(f.spoken[0].voice.localService,true);
    error();a.reject(Error());await turn();
    assert.equal(f.played.length,1);assert.equal(f.spoken.length,1);
    f.read('school',{manual:true});assert.equal(f.played.length,2);assert.notEqual(a,f.played[1]);
    f.player.clear();
});

test('禁止浏览器朗读、自动播放受限或设备报错时不启动麦克风，旧题和旧身份不补播',async()=>{
    const f=voiceFixture();let done=0;const ended=()=>done++;
    f.read('apple',{browser:false,ended});
    f.played[0].onerror();await turn();assert.equal(f.notices.length,1);assert.equal(done,0);
    f.read('cat',{ended});f.played[1].reject(new DOMException('blocked','NotAllowedError'));await turn();
    assert.match(f.notices.at(-1),/喇叭/);assert.equal(f.spoken.length,0);
    f.read('dog',{ended});const late=f.played[2].onerror;f.player.clear();
    late();f.played[2].reject(Error('old'));await turn();f.tick(5000);
    assert.equal(f.clips.length,3);assert.equal(f.spoken.length,0);assert.equal(done,0);
    f.read('manual',{sources:[],ended});
    f.spoken[0].onerror();f.spoken[0].onend();assert.equal(done,0);assert.equal(f.timers.size,0);
});

test('跟打未等词典就开始播放，只读首遍时下一遍不补播旧词，连续重听、暂停、换身份均清理旧事件',async t=>{
    const f=voiceFixture(),page=app(t),{win,el,init,run,writes}=page;
    await init();
    el('answer-replay-checkbox').click();
    win.Audio=f.view.Audio;
    const pending=Promise.withResolvers(),urls=[];
    win.fetch=async(url,opts)=>{if(opts.body)return {ok:true,json:async()=>({success:true,data:[]})};urls.push(url);return pending.promise};
    run("typingWordsRepetitionCount=2;typingPrefs.read='first';autoSpeakCheckbox.checked=true;showExampleSentenceEnabled=false");
    await run("words=[{english:'cat',chinese:'猫'},{english:'dog',chinese:'狗'}];launchHubExercise('library','typing-words')");
    assert.equal(f.played.length,1);assert.equal(f.clips.length,2);
    assert.equal(urls.length,1);assert.match(urls[0],/dictionaryapi.dev\/api\/v2\/entries\/en\/cat$/);
    const old=f.played[0],failed=old.onerror;
    typeValue(el,win,'cat');typeValue(el,win,'c');assert.equal(run('currentWordIndex'),1);
    assert(old.paused);failed();old.reject(Error('ack'));await turn();
    assert.equal(f.played.length,1);
    pending.resolve({ok:true,json:async()=>[{word:'cat',phonetic:'/kæt/'}]});await turn();
    assert.equal(el('english-input').value,'c');assert.equal(writes.length,0);
    el('speak-again-button').click();assert.equal(f.played.length,2);
    const late=f.played[1].onerror;
    run('pauseTyping()');assert(f.played[1].paused);late();await turn();
    assert.equal(f.played.length,2);
    await init('other');assert(f.clips.every(c=>c.src===''));assert.equal(writes.length,0);
});

test('发音和预取都不查询词典，文字音标临时失败可重试，相同词条只查一次，绝不播放返回的录音',async t=>{
    const f=voiceFixture(),{win,run,init}=app(t);await init();win.Audio=f.view.Audio;
    run('youdaoCheckbox.checked=false;browserVoiceCheckbox.checked=false');
    const calls=[];
    win.fetch=async (url,opts)=>{
        calls.push([url,opts.body]);
        if (calls.length===1) throw Error('offline');
        return {ok:true,json:async()=>[{word:'cat',phonetics:[{text:'/kæt/',audio:'https://api.dictionaryapi.dev/cat-us.mp3'}]}]};
    };
    run("speak('cat');prepareUpcoming(0)");await turn();assert.deepEqual(calls,[]);
    assert.equal((await run("getWordMetadata('cat')")).phonetic,'');
    const info=await run("Promise.all([getWordMetadata('cat'),getWordMetadata('CAT')])");
    assert.equal(info[0].phonetic,'/kæt/');assert.deepEqual(info[1],info[0]);
    assert(!JSON.stringify(info).includes('mp3'));
    run("speak('cat')");await turn();
    assert.deepEqual(calls,Array(2).fill(['https://api.dictionaryapi.dev/api/v2/entries/en/cat',undefined]));
    assert.equal(f.clips.length,0);assert.equal(f.played.length,0);
});

test('单词卡的音频不等待慢例句，离开后迟到的卡片和语音不能再次开麦或改动成绩',async t=>{
    const f=voiceFixture(),{init,win,run,writes,el}=app(t);await init();win.Audio=f.view.Audio;
    let count=0;win.testMic={start(){count++},stop(){}};
    const pending=Promise.withResolvers();
    win.fetch=async(url,opts)=>opts?.body?pending.promise:{ok:true,json:async()=>[]};
    run("speechRecognition=testMic;pronunciationCheckEnabled=true;autoSpeakEnabled=true;words=[{english:'cat',chinese:'猫'},{english:'dog',chinese:'狗'}];showPage('flashcard-section')");
    const shown=run('showFlashcard(0)');assert.equal(f.played.length,1);assert.equal(f.clips.length,2);
    const late=f.played[0].onended;run("showPage('setup-section');practiceOwner=null;++cardRequest");
    late();pending.resolve({ok:true,json:async()=>({success:true,data:{word:'cat',chinese:'猫'}})});await shown;
    assert.equal(count,0);assert.equal(f.played.length,1);assert.equal(writes.length,0);
    assert.equal(el('flashcard-section').style.display,'none');assert(f.played[0].paused);
});

test('发音缓存限制为 16 个，淘汰时不打断正在播放的词，短暂失败过期后恢复预取',()=>{
    const f=voiceFixture();
    f.read('current');
    const main=f.played[0];main.readyState=4;main.onplaying();
    for(let i=0;i<60;i++) f.player.preload(['word'+i],'youdao');
    assert.equal(f.clips.filter(a=>a.src).length,16);
    assert(!main.paused);assert.match(main.src,/current/);
    const failed=f.clips.at(-1);
    failed.onerror();assert(!failed.src);
    const before=f.clips.length;
    f.player.preload(['word59'],'youdao');
    assert.equal(f.clips.length,before);
    f.tick(12500);f.player.preload(['word59'],'youdao');
    assert.equal(f.clips.length,before+1);
    f.player.clear();assert(f.clips.every(a=>!a.src));
});

test('听音盲默即使关闭自动朗读也播题，重听使旧回调失效，收到真正播完事件后才开麦',async t=>{
    const f=voiceFixture(),{init,run,el,win,writes}=app(t);await init();win.Audio=f.view.Audio;
    let starts=0;win.mockMic={start(){starts++},stop(){}};
    run("speechRecognition=mockMic;pronunciationCheckEnabled=true;autoSpeakCheckbox.checked=false;showExampleSentenceEnabled=false");
    await run("words=[{english:'tea',chinese:'茶'}];launchHubExercise('library','dictation')");
    assert.equal(f.played.length,1);assert.equal(starts,0);
    const first=f.played[0];first.readyState=4;first.onplaying();
    const late=first.onended;
    el('dictation-card-speak-btn').click();assert.equal(f.played.length,2);
    late();assert.equal(starts,0);
    f.played[1].onplaying();f.played[1].onended();
    assert.equal(starts,1);assert.equal(run('pronunciationHideWord'),true);
    assert.equal(writes.length,0);assert.equal(el('english-input').value,'');
    run("stopPronunciation(true)");
});

test('音标慢查询不拖住有道、不请求词典云函数或备用录音，不改变跟打输入',async t=>{
    const f=voiceFixture(),{init,run,el,win,writes}=app(t);
    await init();win.Audio=f.view.Audio;
    const pending=Promise.withResolvers(),calls=[];
    win.fetch=async(url,opts)=>{calls.push([url,opts.body]);return pending.promise};
    run("autoSpeakCheckbox.checked=true;typingWordsRepetitionCount=1;showExampleSentenceEnabled=false");
    await run("words=[{english:'apple',chinese:'苹果'}];launchHubExercise('library','typing-words')");
    await turn();
    assert.equal(f.played.length,1);assert.equal(f.played[0].src,youdaoUrl('apple'));
    assert.deepEqual(calls,[['https://api.dictionaryapi.dev/api/v2/entries/en/apple',undefined]]);
    typeValue(el,win,'app');
    pending.resolve({ok:true,json:async()=>[{word:'apple',phonetic:'æpl',phonetics:[{audio:'https://api.dictionaryapi.dev/apple-us.mp3'}]}]});
    await turn();
    assert.equal((await run("getWordMetadata('ice-cream')")).syllables,'ice·cream');
    assert.equal(run("wordMetadataCache.get('apple').syllables"),'');
    assert.equal(win.document.querySelector('.typing-phonetic-badge').textContent,'/æpl/');
    assert.equal(win.document.querySelectorAll('.typing-letter.syllable-start').length,0);
    assert.equal(el('english-input').value,'app');assert.equal(writes.length,0);assert.equal(f.played.length,1);
    run('stopPronunciation(true)');
});

// 第二阶段发音。使用独立的英语示例，不调用外部词典或本机麦克风。
test('英美音标分开标注，排除异域链接、地区不明及混入查询参数的英音标记',()=>{
    for(const [accent,type,lang] of [['us','2','en-US'],['uk','1','en-GB'],['other','2','en-US']]){
        const u=new URL(youdaoUrl('don’t（动词）',accent));
        assert.deepEqual([...u.searchParams],[['audio',"don't"],['type',type]]);
        assert.equal(speechLocale(accent),lang);
    }
    assert.deepEqual(['0.8',1,'1.2',null,-3,'Infinity','2x'].map(voiceRate),[0.8,1,1.2,1,1,1,1]);
    const head='https://api.dictionaryapi.dev/media/';
    const sounds=[{audio:head+'word-us.mp3',text:'/us/'},{audio:head+'word-au.mp3'},
        {audio:head+'word.mp3?region=-uk.mp3'},{audio:'https://example.invalid/word-uk.mp3',text:'/bad/'},
        {audio:head+'word-uk.mp3'},{audio:head+'word-uk.mp3',text:'[uk]'},
        {audio:'//upload.wikimedia.org/test/En-gb-word.ogg'},{audio:head+'word-gb.mp3'}];
    assert.equal(phoneticForAccent(sounds,'uk'),'[uk]');
    assert.equal(phoneticForAccent(sounds,'us'),'/us/');
    assert.equal(phoneticForAccent(sounds.slice(0,4),'uk'),'');
});

test('英音预载和美音缓存隔离，调速复用本口音对象，旧回调和过期提示失效',async()=>{
    const f=voiceFixture(),events=[];
    f.player.preload(['water','tomato'],'youdao','uk');
    const [uk,other]=f.clips;
    uk.readyState=other.readyState=4;
    const props={accent:'uk',rate:0.8,started:e=>events.push(e),ended:()=>events.push('end'),stopped:()=>events.push('stop')};
    f.read('water',props);f.tick(15);uk.onplaying();uk.resolve();await turn();
    assert.equal(f.played[0],uk);assert.equal(uk.playbackRate,0.8);
    assert.deepEqual(events,[{source:'youdao',ms:15}]);
    const old=uk.onended;
    f.read('water',{accent:'us'});old();
    assert.equal(f.played.length,2);assert.notEqual(uk,f.played[1]);assert.match(f.played[1].src,/type=2$/);
    assert.deepEqual(events,[{source:'youdao',ms:15},'stop']);
    f.read('water',{...props,rate:1.2});assert.equal(f.played[2],uk);assert.equal(uk.playbackRate,1.2);
    assert.match(uk.src,/type=1$/);assert.match(other.src,/type=1$/);
    uk.onplaying();uk.onended();assert.equal(events.filter(e=>e==='end').length,1);
    assert.equal(f.timers.size,0);f.player.clear();
});

test('英式语音优先使用本地英音，缺少英音不偷偷改用美音，浏览器故障只提示一次',()=>{
    const f=voiceFixture();
    const us={lang:'en-US',localService:true},remote={lang:'en-GB',localService:false},gb={lang:'en_GB',localService:true};
    const gbOnly={accent:'uk',sources:[],rate:0.8};
    f.read('water',gbOnly);
    assert.deepEqual(f.played,[]);assert.deepEqual(f.spoken,[]);assert.match(f.notices[0],/英式/);
    f.view.speechSynthesis.getVoices=()=>[us,remote,gb];
    const started=[];
    f.read('water',{...gbOnly,started:e=>started.push(e)});
    const [speech]=f.spoken;
    assert.equal(speech.lang,'en-GB');assert.equal(speech.rate,0.9*0.8);assert.equal(speech.voice,gb);
    speech.onstart();speech.onstart();assert.deepEqual(started,[{source:'browser',ms:0}]);
    speech.onend();
    f.view.speechSynthesis.getVoices=()=>{throw Error('设备故障')};
    f.read('water',gbOnly);assert.equal(f.spoken.length,1);assert.equal(f.notices.length,2);assert.equal(f.timers.size,0);
});

test('英式试听只用 water，关闭设置或切换口音立刻停止，不开麦、不写入成绩和原档案',async t=>{
    const f=voiceFixture(),{win,el,run,init,sessions,writes}=app(t);await init();
    const before=structuredClone(sessions);
    let starts=0;win.mic={start(){starts++},stop(){}};win.Audio=f.view.Audio;
    run("speechRecognition=mic;pronunciationCheckEnabled=true;showSettingsModal()");
    el('voice-uk').click();win.document.querySelector('[name="voice-rate"][value="0.8"]').click();
    assert.equal(el('merriam-webster-tts-checkbox'),null);assert.equal(el('google-tts-checkbox'),null);
    assert.equal(win.localStorage.getItem('voice.accent'),'uk');assert.equal(win.localStorage.getItem('voice.rate'),'0.8');
    el('voice-preview').click();
    const a=f.played[0],late=a.onended;
    assert.match(a.src,/audio=water&type=1$/);assert.equal(a.playbackRate,0.8);
    a.onplaying();assert.match(el('voice-result').textContent,/英式 · 有道词典/);
    el('voice-us').click();late();assert(a.paused);assert.equal(a.src,'');
    assert.deepEqual(Array.from(run('voiceSources()')),['youdao']);
    el('voice-preview').click();const b=f.played[1],lateError=b.onerror;
    assert.match(b.src,/type=2$/);el('settings-close-button').click();lateError();await turn();
    assert(b.paused);assert.equal(run('previewing'),false);assert.equal(starts,0);
    assert.equal(writes.length,0);assert.deepEqual(sessions,before);assert.equal(run('activeDraft'),null);
});

test('英音试听不选已缓存的美音，失败后仍可手动重试，禁用浏览器后不合成也不查词',async t=>{
    const f=voiceFixture(),{win,run,init,el}=app(t);await init();win.Audio=f.view.Audio;
    const requests=[];win.fetch=async url=>{requests.push(url);throw Error('unexpected lookup')};
    win.speechSynthesis=f.view.speechSynthesis;win.SpeechSynthesisUtterance=f.view.SpeechSynthesisUtterance;
    run('browserVoiceCheckbox.checked=false;showSettingsModal()');
    el('voice-preview').click();await turn();assert.equal(f.played[0].src,youdaoUrl('water','us'));
    el('voice-uk').click();el('voice-preview').click();await turn();
    assert.equal(f.played[1].src,youdaoUrl('water','uk'));
    f.played[1].onerror();await turn();assert.match(el('voice-result').textContent,/无法播放/);
    el('voice-preview').click();await turn();
    assert.equal(f.played[2].src,youdaoUrl('water','uk'));f.played[2].onplaying();f.played[2].onended();
    assert.match(el('voice-result').textContent,/英式 · 有道词典/);
    assert.deepEqual(requests,[]);assert.deepEqual(f.spoken,[]);
    assert.equal(f.played.length,3);
});

test('英式跟打暂停换音保留半词、原统计和草稿编号，朗读与音标切换不影响判分',async t=>{
    const f=voiceFixture(),{drafts,pending,open}=localDraftFixture(t);
    const {win,el,run,sessions,writes}=await open();win.Audio=f.view.Audio;
    const prior=structuredClone(sessions);
    run("typingWordsRepetitionCount=1;autoSpeakCheckbox.checked=true;wordMetadataCache.set('water',{phonetic:'/us/',ukPhonetic:'/uk/'});wordMetadataCache.set('tea',{})");
    await run("words=[{english:'water',chinese:'水'},{english:'tea',chinese:'茶'}];launchHubExercise('library','typing-words')");
    typeValue(el,win,'wat');el('typing-pause').click();await turn();
    const [[id,old]]=drafts;
    assert.equal(old.steps[0].input,'wat');
    const stats=structuredClone(run('typingStats'));
    const choose=(key,v)=>{el('typing-'+key).value=v;el('typing-'+key).dispatchEvent(new win.Event('change'))};
    choose('accent','uk');choose('rate','1.2');el('typing-browser').click();
    assert.deepEqual(structuredClone(run('typingStats')),stats);
    assert.deepEqual([...win.document.querySelectorAll('.typing-phonetic-badge')].map(x=>x.textContent),['/uk/']);
    assert.equal(el('browser-voice-checkbox').checked,true);
    assert.equal(writes.length,0);el('typing-resume').click();
    assert.equal(f.played.length,1);assert.equal(el('english-input').value,'wat');
    assert(f.clips.some(a=>a.src.endsWith('audio=tea&type=1')));
    el('speak-again-button').click();
    assert.match(f.played[1].src,/water&type=1$/);assert.equal(f.played[1].playbackRate,1.2);
    typeValue(el,win,'water');
    assert.match(f.played[2].src,/water&type=1$/);assert.equal(f.played[2].playbackRate,1.2);
    typeValue(el,win,'t');await turn();
    assert.equal(run('activeDraft.id'),id);assert.equal(drafts.get(id).steps[0].input,'t');
    assert.match(f.played[3].src,/tea&type=1$/);
    typeValue(el,win,'tea');await run('showCompletionScreen()');await turn();
    assert.equal(sessions[0].id,id);assert.deepEqual(sessions.slice(1),prior);
    assert.deepEqual(writes.map(w=>[w.score,w.totalWords]),[[2,2]]);
    assert.equal(drafts.size,0);assert.equal(pending.size,0);
});

test('英式盲默自动读题与手动重听均使用英音，只有最后一遍结束才以 en-GB 自检',async t=>{
    const f=voiceFixture(),{init,run,el,win,writes}=app(t);await init();win.Audio=f.view.Audio;
    const languages=[];win.mic={start(){languages.push(this.lang)},stop(){}};
    el('voice-uk').click();
    run("speechRecognition=mic;pronunciationCheckEnabled=true;autoSpeakCheckbox.checked=false;showExampleSentenceEnabled=false");
    await run("words=[{english:'water',chinese:'水'}];launchHubExercise('library','dictation')");
    const first=f.played[0],late=first.onended;
    first.readyState=4;first.onplaying();
    el('dictation-card-speak-btn').click();late();assert.deepEqual(languages,[]);
    assert.deepEqual(f.played.map(a=>new URL(a.src).searchParams.get('type')),['1','1']);
    f.played[1].onplaying();f.played[1].onended();
    assert.deepEqual(languages,['en-GB']);
    const prompt=el('chinese-prompt').cloneNode(true);
    assert.equal(el('dictation-chinese-revealed').style.display,'none');
    assert.doesNotMatch(prompt.textContent,/water/i);
    prompt.querySelector('#dictation-chinese-revealed').remove();
    assert.doesNotMatch(prompt.textContent,/水/);assert.equal(writes.length,0);
    run('stopPronunciation(true)');
});

test('英式跟打可单独关闭浏览器朗读，听写沿用主页允许的后备语音',async t=>{
    const f=voiceFixture(),{init,run,el,win,writes}=app(t);await init();
    win.speechSynthesis=f.view.speechSynthesis;
    win.speechSynthesis.getVoices=()=>[{lang:'en-GB',localService:true}];
    win.SpeechSynthesisUtterance=f.view.SpeechSynthesisUtterance;
    el('voice-uk').click();
    run("youdaoCheckbox.checked=false;autoSpeakCheckbox.checked=false;wordMetadataCache.set('tea',{});showExampleSentenceEnabled=false");
    await run("words=[{english:'tea',chinese:'茶'}];launchHubExercise('library','typing-words')");
    el('typing-pause').click();el('typing-browser').click();el('typing-resume').click();
    el('speak-again-button').click();assert.deepEqual(f.spoken,[]);
    assert(el('browser-voice-checkbox').checked);
    run("goBackToMainMenu()");await turn();
    await run("words=[{english:'tea',chinese:'茶'}];launchHubExercise('library','dictation')");
    assert.deepEqual(f.spoken.map(s=>[s.text,s.lang]),[['tea','en-GB']]);
    assert.equal(writes.length,0);run('stopPronunciation(true)');
});

test('英式单词卡在恢复时使用匹配音标，不覆盖旧卡数据，翻卡后迟到的音标不串题',async t=>{
    const {init,run,win,el,writes}=app(t);await init();el('voice-uk').click();
    const late=Promise.withResolvers();
    win.fetch=async(url,opts)=>opts?.body?{ok:true,json:async()=>({success:true,data:[]})}:late.promise;
    run("autoSpeakEnabled=false;wordMetadataCache.set('tea',{ukPhonetic:'/tiː/'});words=[{english:'water',flashcardData:{word:'water',chinese:'水',phonetic:'/us/'}},{english:'tea',flashcardData:{word:'tea',chinese:'茶',phonetic:'/old/'}}];showPage('flashcard-section')");
    const before=structuredClone(run('words'));
    await run('showFlashcard(0)');
    assert.equal(el('flashcard-phonetic').textContent,'');
    await run('currentFlashcardIndex=1;showFlashcard(1)');
    assert.equal(el('flashcard-phonetic').textContent,'/tiː/');
    late.resolve({ok:true,json:async()=>[{word:'water',phonetics:[{text:'wɔːtə',audio:'https://api.dictionaryapi.dev/water-uk.mp3'}]}]});
    await turn();
    assert.equal(el('flashcard-phonetic').textContent,'/tiː/');
    await run('currentFlashcardIndex=0;showFlashcard(0)');
    assert.equal(el('flashcard-phonetic').textContent,'/wɔːtə/');
    el('voice-us').click();await run('showFlashcard(0)');
    assert.equal(el('flashcard-phonetic').textContent,'/us/');
    assert.deepEqual(structuredClone(run('words')),before);assert.equal(writes.length,0);
});

test('英式偏好保存受限时仍能使用并提示，全部音源不可用时不假报试听成功',async t=>{
    const {init,run,win,el,writes}=app(t);await init();
    run("showSettingsModal();youdaoCheckbox.checked=browserVoiceCheckbox.checked=false");
    win.Storage.prototype.setItem=()=>{throw new win.DOMException('blocked','SecurityError')};
    el('voice-uk').click();
    assert.equal(run('voicePrefs.accent'),'uk');
    assert.match(el('voice-warning').textContent,/未能保存/);
    assert(el('voice-preview').disabled);assert.equal(run('voiceSources().length'),0);
    el('voice-us').click();
    assert.deepEqual(Array.from(run('voiceSources()')),[]);assert(el('voice-preview').disabled);
    el('youdao-voice-checkbox').click();
    assert(!el('voice-preview').disabled);assert.equal(writes.length,0);
});

// 上线前发音保护。仅使用隔离草稿、合成词和本地事件替身。
const noSources='youdaoCheckbox.checked=browserVoiceCheckbox.checked=false;syncVoiceControls()';
const justYoudao=noSources+';youdaoCheckbox.checked=true;syncVoiceControls()';
function playToEnd(audio){
    audio.readyState=4;
    audio.onplaying();
    audio.onended();
}
function setVisibility(win,hidden) {
    Object.defineProperty(win.document,'hidden',{value:hidden,configurable:true});
    win.document.dispatchEvent(new win.Event('visibilitychange'));
}

test('听写无声且缺释义时保留原编号、已答题和半词，空输入返回可暂存，重试后只记一次',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const p=await open();
    p.win.Math.random=()=>.99;
    const original=structuredClone(p.sessions);
    await p.run("words=[{english:'cat',chinese:'猫'},{english:'owl',chinese:null}];launchHubExercise('library','dictation')");
    const id=p.run('activeDraft.id');
    typeValue(p.el,p.win,'cat');p.el('check-button').click();p.run(noSources);
    p.el('next-button').click();await turn();
    assert.equal(p.el('dictation-help').hidden,false);assert(p.el('dictation-spell').hidden);
    assert.equal(p.el('check-button').disabled,true);
    p.el('dictation-mode-toggle-btn').click();assert.match(p.el('message-dialog-text').textContent,/没有中文/);
    p.el('message-dialog-close-button').click();
    p.el('back-to-menu-button').click();assert(p.el('quiz-leave').open);
    p.el('leave-continue').click();
    typeValue(p.el,p.win,'ow');p.run('checkAnswer()');
    assert.equal(p.run('words[1].wasCorrect'),null);
    p.el('back-to-menu-button').click();await p.el('leave-keep').onclick();await turn();
    assert.equal(drafts.size,1);assert.equal(drafts.get(id).steps[0].input,'ow');
    assert.equal(drafts.get(id).summary.answered,1);assert.deepEqual(p.sessions,original);
    const q=await open(),f=voiceFixture();q.win.Audio=f.view.Audio;q.run(justYoudao);
    // 每次 open 默认生成带当前时间的测试历史，模拟刷新时沿用第一次的原件。
    q.sessions.splice(0,q.sessions.length,...structuredClone(original));
    await q.run('loadPracticeSessionsFromFirestore()');await turn();
    q.el('draft-list').querySelector('.resume-draft').click();await turn();await turn();
    assert.equal(q.run('activeDraft.id'),id);assert.equal(q.el('english-input').value,'ow');
    const first=f.played[0];first.onplaying();const late=first.onended;
    first.onerror();late();assert.equal(q.el('check-button').disabled,true);
    q.el('dictation-retry').click();playToEnd(f.played.at(-1));
    assert.equal(q.el('check-button').disabled,false);assert.equal(q.el('english-input').value,'ow');
    q.el('speak-again-button').click();f.played.at(-1).onerror();
    assert.equal(q.el('check-button').disabled,false);
    typeValue(q.el,q.win,'owl');q.el('check-button').click();q.el('next-button').click();await turn();await turn();
    assert.deepEqual(q.writes.map(r=>[r.totalWords,r.score,r.sessionWords[1].chinese]),[[2,2,null]]);
    assert.equal(q.sessions[0].id,id);assert.deepEqual(q.sessions.slice(1),original);
    assert.equal(drafts.size,0);assert.equal(pending.size,0);
});

test('听写在起播前、播放中及失败后都不能判错，切换中文保留输入，新题不继承播放状态',async t=>{
    const {init,el,win,run,writes}=app(t);await init();
    const f=voiceFixture();win.Audio=f.view.Audio;run(justYoudao);
    await run("words=[{english:'cat',chinese:'猫'},{english:'tea',chinese:'茶'}];launchHubExercise('library','dictation')");
    const text=run('words[0].english');
    typeValue(el,win,text.slice(0,1));
    const press=()=>{
        el('check-button').click();
        el('english-input').dispatchEvent(new win.KeyboardEvent('keyup',{key:'Enter',bubbles:true}));
        assert.equal(run('words[currentWordIndex].wasCorrect'),null);assert.equal(writes.length,0);
    };
    press();f.played[0].onended();press();assert(!el('dictation-help').hidden);
    el('dictation-youdao').click();f.played[1].onplaying();press();
    f.played[1].onerror();press();el('dictation-spell').click();
    assert.equal(el('english-input').value,text[0]);assert(el('dictation-help').hidden);
    assert.equal(el('check-button').disabled,false);
    typeValue(el,win,text);el('check-button').click();el('next-button').click();
    el('dictation-mode-toggle-btn').click();typeValue(el,win,'oops');press();
    playToEnd(f.played.at(-1));el('check-button').click();
    assert.equal(run('words[1].wasCorrect'),false);
    await run('showCompletionScreen()');
    assert.deepEqual(writes.map(r=>[r.mode,r.score]),[['mixed',1]]);
});

test('无可用音源时本次选择只读当前题，暂停重试不放宽设置，空输入明确结束才结算',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const {el,win,run,writes}=await open(),f=voiceFixture();
    win.Audio=f.view.Audio;win.SpeechSynthesisUtterance=f.view.SpeechSynthesisUtterance;
    win.speechSynthesis=f.view.speechSynthesis;
    run(noSources);
    await run("words=[{english:'cat',chinese:'猫'},{english:'owl',chinese:'鸟'}];launchHubExercise('library','dictation')");
    assert.equal(f.played.length,0);assert.equal(f.spoken.length,0);
    assert(!el('dictation-browser').hidden);
    el('dictation-browser').click();assert.equal(f.spoken.length,1);
    const first=f.spoken[0];first.onstart();setVisibility(win,true);first.onend();setVisibility(win,false);
    assert(el('check-button').disabled);assert(!el('dictation-help').hidden);
    el('dictation-youdao').click();playToEnd(f.played[0]);
    assert(!el('youdao-voice-checkbox').checked && !el('browser-voice-checkbox').checked);
    assert.equal(win.localStorage.getItem('voice.browser'),null);assert.equal(win.localStorage.getItem('voice.youdao'),null);
    typeValue(el,win,run('words[0].english'));el('check-button').click();el('next-button').click();
    assert(el('check-button').disabled);assert(!el('dictation-help').hidden);
    assert.equal(f.played.length,1);assert.equal(f.spoken.length,1);
    el('back-to-menu-button').click();assert(el('quiz-leave').open);assert.equal(writes.length,0);
    await el('leave-finish').onclick();assert.deepEqual(writes.map(r=>[r.score,r.totalWords]),[[1,1]]);
    assert.equal(drafts.size,0);
});

test('听写斜线的英美音、浏览器朗读、大小写和全角输入均保留完整词头，漏段不记错',async t=>{
    for(const accent of ['uk','us']){
        const f=voiceFixture();
        let done=0;
        f.read('Tea ／ Coffee',{accent,ended:()=>done++});
        for(const [i,text] of ['Tea','slash','Coffee'].entries()){
            assert.equal(done,0);assert.equal(f.played.length,i+1);
            const u=new URL(f.played[i].src);
            assert.equal(u.searchParams.get('audio'),text);
            assert.equal(u.searchParams.get('type'),accent==='uk'?'1':'2');
            playToEnd(f.played[i]);
        }
        assert.equal(done,1);
        f.view.speechSynthesis.getVoices=()=>[];
        f.read('and/or',{sources:[],accent});
        assert.equal(f.spoken[0].text,'and slash or');
        assert.equal(f.spoken[0].lang,speechLocale(accent));f.player.clear();
    }
    const {init,el,win,run,writes,sessions}=app(t);await init();
    const prior=structuredClone(sessions);
    await run("words=[{english:'tea ／ coffee',chinese:'茶或咖啡'}];launchHubExercise('library','dictation')");
    assert.match(el('chinese-prompt').textContent,/slash/);
    for(const v of ['tea','tea/','/coffee','tea//coffee']){
        typeValue(el,win,v);el('check-button').click();assert.equal(run('words[0].wasCorrect'),null);
        assert.equal(el('english-input').value,v);assert.equal(writes.length,0);
    }
    typeValue(el,win,'TEA/coffee');el('check-button').click();await run('showCompletionScreen()');
    assert.deepEqual(writes.map(s=>[s.score,s.sessionWords[0].english]),[[1,'tea ／ coffee']]);
    assert.deepEqual(sessions.slice(1),prior);
});

test('盲默切换立即取消旧音频与自检，下一题遵守关闭的自动朗读，回车只保存拼写',async t=>{
    const {init,el,win,run,writes}=app(t);await init();
    const f=voiceFixture();win.Audio=f.view.Audio;
    let starts=0,stops=0;win.mic={start(){starts++},stop(){stops++}};
    run('speechRecognition=mic;pronunciationCheckEnabled=true;autoSpeakCheckbox.checked=false');
    await run("words=[{english:'cat',chinese:'猫'},{english:'owl',chinese:'鸟'}];launchHubExercise('library','dictation')");
    const first=f.played[0],late=first.onended;first.readyState=4;first.onplaying();
    el('dictation-mode-toggle-btn').click();late();assert(first.paused);assert.equal(starts,0);
    el('dictation-mode-toggle-btn').click();playToEnd(f.played[1]);assert.equal(starts,1);
    el('dictation-mode-toggle-btn').click();assert.equal(stops,1);
    assert.equal(run('autoSpeakEnabled'),false);
    for(let i=0;i<2;i++){
        assert.equal(f.played.length,2+i);
        const expected=run('words[currentWordIndex].english');
        typeValue(el,win,expected);
        el('english-input').dispatchEvent(new win.KeyboardEvent('keyup',{key:'Enter',bubbles:true}));
        assert.equal(f.played.at(-1).src,youdaoUrl(expected));
        if(i===0)el('next-button').click();
    }
    assert.equal(f.played.length,4);await run('showCompletionScreen()');
    assert.deepEqual(writes.map(r=>[r.mode,r.score,...r.sessionWords.map(w=>w.answerMode)]),[['spelling',2,'spelling','spelling']]);
});

test('发音自检不接收共享许可，关闭即中止监听，旧响应和切换档案、断开同步都不再启动',async t=>{
    const {init,el,win,run,listeners,base}=app(t,'family');
    const calls=[],records=[];
    win.SpeechRecognition=class{
        start(){calls.push('start');records.push(this)}
        abort(){calls.push('abort')}
    };
    mockCloud(win,()=>({status:'ok'}));await init();await turn();
    const remote=value=>listeners.get(base.replace('/device','/family')+'/settings/preferences')({
        exists:()=>true,data:()=>({pronunciationCheck:value})
    });
    remote(true);assert(!el('pronunciation-check-checkbox').checked);
    await run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','dictation')");
    assert.deepEqual(calls,[]);el('pronunciation-check-checkbox').click();el('speak-again-button').click();
    assert.deepEqual(calls,['start']);
    el('pronunciation-check-checkbox').click();assert.deepEqual(calls,['start','abort']);
    const result={results:[[{transcript:'cat',confidence:1}]]};
    records[0].onresult(result);assert.equal(run('pronunciationResult'),null);
    el('pronunciation-check-checkbox').click();el('speak-again-button').click();
    records[0].onresult(result);records[0].onend();
    assert.equal(run('pronunciationResult'),null);assert(run('isListeningForPronunciation'));
    run('applyProfile({id:"b",name:"B"})');
    assert(!el('pronunciation-check-checkbox').checked);assert(!run('isListeningForPronunciation'));
    assert.deepEqual(calls,['start','abort','start','abort']);
    run('goBackToMainMenu()');el('pronunciation-check-checkbox').click();
    await run('leaveSharedSpace()');await turn();
    assert.equal(run('pronunciationCheckEnabled'),false);assert(!el('pronunciation-check-checkbox').checked);
});

test('隐藏跟打页面拦截迟到的播完、快捷重听和下一题，返回前台只前进一次',async t=>{
    const {init,el,win,run,writes}=app(t);await init();
    const f=voiceFixture();win.Audio=f.view.Audio;
    let starts=0;win.mic={start(){starts++},stop(){}};
    run("speechRecognition=mic;pronunciationCheckEnabled=true;typingPrefs.read='each';typingWordsRepetitionCount=1;wordMetadataCache.set('cat',{});wordMetadataCache.set('owl',{})");
    await run("words=[{english:'cat',chinese:'猫'},{english:'owl',chinese:'鸟'}];launchHubExercise('library','typing-words')");
    const old=f.played[0];old.readyState=4;old.onplaying();const late=old.onended;
    typeValue(el,win,'cat');assert.equal(f.played.length,2);
    const stale=f.played[1].onended;setVisibility(win,true);late();stale();
    assert(f.played[1].paused);
    el('speak-again-button').click();await new Promise(resolve=>setTimeout(resolve,1100));
    assert.equal(run('currentWordIndex'),0);assert.equal(f.played.length,2);assert.equal(starts,0);
    assert.equal(writes.length,0);
    setVisibility(win,false);setVisibility(win,false);
    assert.equal(run('currentWordIndex'),0);assert.equal(f.played.length,2);
    await new Promise(resolve=>setTimeout(resolve,1100));
    assert.equal(run('currentWordIndex'),1);assert.equal(f.played.length,3);
    playToEnd(f.played[2]);assert.equal(starts,1);
    typeValue(el,win,'o');setVisibility(win,true);setVisibility(win,false);
    assert.equal(el('english-input').value,'o');assert.equal(f.played.length,3);
    typeValue(el,win,'owl');await run('showCompletionScreen()');
    assert.deepEqual(writes.map(s=>[s.totalWords,s.score]),[[2,2]]);
});

test('分段听写中断、过期回调和后台切换都不能提前开麦或放行判分，重试从头读完整题',async t=>{
    const {init,el,win,run,writes}=app(t);await init();
    const f=voiceFixture();win.Audio=f.view.Audio;
    let starts=0;win.mic={start(){starts++},stop(){}};
    run(justYoudao+';speechRecognition=mic;pronunciationCheckEnabled=true;autoSpeakCheckbox.checked=false');
    await run("words=[{english:'and/or',chinese:'和或'}];launchHubExercise('library','dictation')");
    const part=()=>f.played.at(-1);
    const text=()=>new URL(part().src).searchParams.get('audio');
    typeValue(el,win,'and/or');assert.equal(text(),'and');
    playToEnd(part());assert.equal(text(),'slash');
    const stale=part().onended;part().onerror();stale();run('checkAnswer()');
    assert(el('check-button').disabled);assert(!el('dictation-help').hidden);assert.equal(starts,0);
    assert.equal(run('words[0].wasCorrect'),null);assert.equal(writes.length,0);
    el('dictation-retry').click();assert.equal(text(),'and');playToEnd(part());playToEnd(part());
    assert.equal(text(),'or');const late=part().onended;setVisibility(win,true);late();setVisibility(win,false);
    assert(el('check-button').disabled);assert.equal(starts,0);
    el('dictation-retry').click();
    for(const name of ['and','slash','or']){
        assert.equal(text(),name);assert(el('check-button').disabled);assert.equal(starts,0);playToEnd(part());
    }
    assert.equal(starts,1);assert.equal(el('english-input').value,'and/or');
    win.mic.onresult({results:[[{transcript:'and slash or',confidence:1}]]});
    assert(run('pronunciationResult.matched'));
    el('check-button').click();await run('showCompletionScreen()');
    assert.deepEqual(writes.map(r=>[r.mode,r.score,r.sessionWords[0].english]),[['dictation',1,'and/or']]);
});

// 单词卡时序、识别结果归属和地区音标。所有测试都使用自造词条和隔离存储。
async function selfCheckFixture(t,store=localDraftFixture(t)) {
    const page=await store.open();
    const {win,el,run,sessions}=page;
    const voice=voiceFixture(),mics=[],aborts=[];
    win.Audio=voice.view.Audio;
    win.SpeechRecognition=class {
        start(){mics.push(this)}
        abort(){aborts.push(this)}
    };
    run(justYoudao+";initSpeechRecognition();autoSpeakCheckbox.checked=true;showExampleSentenceEnabled=false;"+
        "typingWordsRepetitionCount=1;wordMetadataCache.set('cat',{});wordMetadataCache.set('owl',{})");
    el('pronunciation-check-checkbox').click();
    const play=()=>playToEnd(voice.played.at(-1));
    const say=(mic,text)=>mic.onresult({results:[[{transcript:text,confidence:.9}]]});
    const type=text=>typeValue(el,win,text);
    const start=mode=>run("words=[{english:'cat',chinese:'猫'}];launchHubExercise('library','"+mode+"')");
    const old=structuredClone(sessions);
    return {...store,...page,voice,mics,aborts,play,say,type,start,old};
}

test('单词卡慢例句不推迟播放，显示后才监听，停止、重听和识别反馈只作用于当前卡',async t=>{
    const {start,run,el,win,mics,aborts,play,say,writes,drafts}=await selfCheckFixture(t);
    const wait=Promise.withResolvers();win.fetch=()=>wait.promise;
    await start('flashcard');play();
    const id=run('activeDraft.id'),panel=el('flashcard-self-check'),stop=el('flashcard-stop-listening');
    const badge=el('flashcard-pronunciation-feedback');
    assert.equal(el('flashcard-content').style.display,'none');assert(panel.hidden);assert.equal(mics.length,0);
    wait.resolve({ok:true,json:async()=>({success:true,data:{word:'cat',chinese:'猫'}})});
    await turn();await turn();
    assert.equal(el('flashcard-content').style.display,'block');assert.equal(mics.length,1);
    assert.equal(badge.getAttribute('role'),'status');assert.match(badge.textContent,/请跟读/);
    assert(!panel.hidden && !stop.hidden);assert.equal(el('pronunciation-feedback').textContent,'');
    stop.click();assert(stop.hidden);assert.match(badge.textContent,/已停止/);
    assert.deepEqual(aborts,[mics[0]]);assert.equal(win.document.activeElement,el('flashcard-speak-button'));
    el('flashcard-speak-button').click();assert(panel.hidden);play();
    say(mics[0],'cut');mics[0].onerror({error:'not-allowed'});mics[0].onend();
    assert.equal(mics.length,2);assert(!stop.hidden);assert(!run('pronunciationDisabled'));
    say(mics[1],'<cat>');mics[1].onend();
    assert.match(badge.textContent,/<cat>/);assert.equal(badge.querySelector('cat'),null);assert(stop.hidden);
    assert.equal(run('activeDraft.id'),id);assert.doesNotMatch(JSON.stringify(drafts.get(id)),/spoken|pronunciation|<cat>/);
    el('flashcard-next-button').click();await turn();
    assert(panel.hidden);assert.equal(badge.textContent,'');assert.equal(writes.length,0);
});

test('卡片未显示时翻页、退后台、退出和重新授权均撤销待启动的自检',async t=>{
    const {run,win,el,play,mics,aborts,voice,writes}=await selfCheckFixture(t);
    const gate=Promise.withResolvers();win.fetch=()=>gate.promise;
    run("words=[{english:'cat',chinese:'猫'},{english:'owl',chinese:'猫头鹰',flashcardData:{word:'owl',chinese:'猫头鹰'}}];autoSpeakEnabled=true;showPage('flashcard-section')");
    const delayed=run('showFlashcard(0)');play();assert.equal(mics.length,0);
    el('flashcard-next-button').click();assert.equal(mics.length,0);
    gate.resolve({ok:true,json:async()=>({success:true,data:{word:'cat'}})});await delayed;
    assert.equal(el('flashcard-word').textContent,'owl');assert.equal(mics.length,0);
    play();assert.equal(mics.length,1);setVisibility(win,true);setVisibility(win,false);
    assert.deepEqual(aborts,[mics[0]]);assert(el('flashcard-self-check').hidden);
    const check=el('pronunciation-check-checkbox');
    el('flashcard-speak-button').click();check.click();check.click();play();assert.equal(mics.length,1);
    for (const exit of ['background','leave','off']){
        const wait=Promise.withResolvers();win.fetch=()=>wait.promise;
        const task=run("currentFlashcardIndex=0;delete words[0].flashcardData;showPage('flashcard-section');showFlashcard(0)");
        play();assert.equal(mics.length,1);
        if (exit==='background'){setVisibility(win,true);setVisibility(win,false);}
        if (exit==='leave')run("showPage('setup-section')");
        if (exit==='off'){check.click();check.click();}
        wait.resolve({ok:true,json:async()=>({success:true,data:{word:'cat'}})});await task;
        assert.equal(mics.length,1);assert(el('flashcard-self-check').hidden);
    }
    el('flashcard-speak-button').click();voice.played.at(-1).onerror();await turn();
    assert.equal(mics.length,1);assert.equal(writes.length,0);
});

test('单词卡浏览器合成只有结束没有起播不监听，缓存卡重读一次且无语音时能重试',async t=>{
    const {run,win,el,voice,mics,writes}=await selfCheckFixture(t);
    win.speechSynthesis=voice.view.speechSynthesis;
    win.SpeechSynthesisUtterance=voice.view.SpeechSynthesisUtterance;
    run(noSources+";browserVoiceCheckbox.checked=true;autoSpeakEnabled=true;showPage('flashcard-section')");
    await run("words=[{english:'cat',flashcardData:{word:'cat',chinese:'猫'}}];showFlashcard(0)");
    voice.spoken[0].onend();assert.equal(mics.length,0);
    el('flashcard-speak-button').click();const current=voice.spoken[1];
    current.onstart();assert.equal(mics.length,0);
    current.onend();current.onend();assert.equal(mics.length,1);
    mics[0].onerror({error:'no-speech'});mics[0].onend();
    assert.match(el('flashcard-pronunciation-feedback').textContent,/没听到/);
    assert(el('flashcard-stop-listening').hidden);
    el('flashcard-speak-button').click();voice.spoken[2].onstart();voice.spoken[2].onend();
    assert.equal(mics.length,2);assert.equal(writes.length,0);
});

test('同词两遍只读首遍，首遍停止后才到的结果不留提示、不影响次遍和结算',async t=>{
    const {start,run,el,type,play,mics,aborts,say,writes,old,sessions}=await selfCheckFixture(t);
    run("typingWordsRepetitionCount=2;typingPrefs.read='first'");
    await start('typing-words');play();const first=mics[0];
    type('cat');type('c');
    assert.equal(run('currentWordIndex'),1);assert.deepEqual(aborts,[first]);
    say(first,'cut');first.onerror({error:'not-allowed'});first.onend();
    assert.equal(mics.length,1);assert.equal(el('pronunciation-feedback').textContent,'');
    assert.equal(run('pronunciationResult'),null);assert(!run('pronunciationDisabled'));
    type('cat');await run('showCompletionScreen()');await turn();
    assert.doesNotMatch(el('wrong-words-list').textContent,/发音自检|发音成绩|发音薄弱|cut/);
    assert.deepEqual(writes.map(r=>[r.totalWords,r.score]),[[2,2]]);
    assert.deepEqual(sessions.slice(1),old);
});

test('同词每遍自检仅采纳当次有效结果，旧错误和结束事件不打断新监听，不写入草稿或正式成绩',async t=>{
    const {start,run,el,type,play,mics,say,writes,drafts,pending,old,sessions}=await selfCheckFixture(t);
    run("typingWordsRepetitionCount=2;typingPrefs.read='each'");
    await start('typing-words');play();const id=run('activeDraft.id');
    say(mics[0],'cut');mics[0].onend();type('cat');type('c');play();
    say(mics[0],'stale');mics[0].onerror({error:'service-not-allowed'});mics[0].onend();
    assert(run('isListeningForPronunciation'));assert.equal(run('pronunciationResult'),null);
    say(mics[1],'cat');mics[1].onend();say(mics[1],'stale');
    assert.equal(run('pronunciationResult.spoken'),'cat');await run('checkpoint()');
    const draft=drafts.get(id);assert.equal(draft.steps[0].input,'c');assert.equal(draft.summary.answered,1);
    assert.doesNotMatch(JSON.stringify(draft),/cut|spoken|pronunciation|stale/);
    type('cat');await run('showCompletionScreen()');await turn();
    const report=el('wrong-words-list').textContent;
    assert.match(report,/2个有朗读 · 匹配1个 · 不匹配1个/);assert.match(report,/你说: cut/);assert.doesNotMatch(report,/stale/);
    assert.equal(sessions[0].id,id);assert.deepEqual(sessions.slice(1),old);
    assert.deepEqual(writes.map(r=>[r.totalWords,r.score]),[[2,2]]);
    assert.doesNotMatch(JSON.stringify(writes),/cut|spoken|pronunciation/);
    assert.equal(drafts.size,0);assert.equal(pending.size,0);
});

test('重听失败和暂停不复用之前的识别，保留同一半词、草稿编号及已有判分',async t=>{
    const {start,run,el,voice,type,play,mics,say,writes,drafts}=await selfCheckFixture(t);
    run("typingWordsRepetitionCount=2;typingPrefs.read='each'");
    await start('typing-words');const id=run('activeDraft.id');
    type('cat');type('c');play();say(mics[0],'cut');mics[0].onend();
    el('speak-again-button').click();voice.played.at(-1).onerror();await turn();
    assert.equal(run('pronunciationResult'),null);assert.equal(el('pronunciation-feedback').textContent,'');
    el('speak-again-button').click();play();say(mics[1],'cut');mics[1].onend();
    el('typing-pause').click();el('typing-resume').click();await run('checkpoint()');
    assert.equal(run('pronunciationResult'),null);assert.equal(el('english-input').value,'c');
    const draft=drafts.get(id);
    assert.equal(draft.summary.answered,1);assert.equal(draft.steps[0].input,'c');assert.equal(draft.steps[1].wasCorrect,true);
    assert.equal(writes.length,0);
    type('cat');await run('showCompletionScreen()');
    assert.doesNotMatch(el('wrong-words-list').textContent,/发音自检|发音成绩|cut/);
    assert.deepEqual(writes.map(r=>[r.totalWords,r.score]),[[2,2]]);
});

test('换练习主体时同字同题也不接收旧自检，听写重听中关闭再开启不会借用之前的授权',async t=>{
    const {start,run,el,mics,say,play,type,writes}=await selfCheckFixture(t);
    await start('dictation');
    const opt=el('pronunciation-check-checkbox');
    opt.click();opt.click();play();assert.equal(mics.length,0);
    el('speak-again-button').click();play();assert.equal(mics.length,1);
    run('window.previous=practiceOwner;practiceOwner={...practiceOwner}');
    say(mics[0],'cut');mics[0].onerror({error:'not-allowed'});mics[0].onend();
    assert.equal(run('pronunciationResult'),null);assert.equal(run('pronunciationDisabled'),false);
    run('practiceOwner=previous');el('speak-again-button').click();play();
    say(mics[1],'cat');mics[1].onend();
    assert.doesNotMatch(el('pronunciation-feedback').textContent,/cat/);
    type('cat');el('check-button').click();assert.match(el('pronunciation-feedback').textContent,/cat/);
    await run('showCompletionScreen()');assert.deepEqual(writes.map(w=>[w.mode,w.score]),[['dictation',1]]);
});

test('词典明确的异地音标及重复的顶层文本不能回填美音，合法的美式和无冲突通用音标仍可用',()=>{
    const url='https://api.dictionaryapi.dev/test';
    const us={audio:url+'-us.mp3',text:'us'},uk={audio:url+'-uk.mp3',text:'[uk]'};
    for(const other of [uk,{audio:'//upload.wikimedia.org/media/En-gb-test.ogg',text:'gb'},
        {audio:url+'-au.mp3',text:'/au/'},{audio:url+'-ca.mp3',text:'ca'},
        {audio:'https://example.invalid/test-us.mp3',text:'bad'},{audio:'invalid',text:'invalid'}]){
        assert.equal(phoneticForAccent([other],'us',other.text),'');
        assert.equal(phoneticForAccent([{text:other.text},other,{audio:us.audio}],'us',other.text),'');
        assert.equal(phoneticForAccent([other,us],'us',other.text),'/us/');
    }
    assert.equal(phoneticForAccent([us],'uk','us'),'');
    assert.equal(phoneticForAccent([uk,us],'uk','us'),'[uk]');
    assert.equal(phoneticForAccent([{audio:us.audio}],'us','top'),'/top/');
    assert.equal(phoneticForAccent([{text:'  plain  '}],'us'),'/plain/');
    assert.equal(phoneticForAccent(null,'us',{}),'');
});

test('词典跨条目合并后美式缺失不显示英音，切换口音只改标注，保留半词、原计时与分数',async t=>{
    const {run,win,el,start,type,drafts,writes,voice}=await selfCheckFixture(t);
    const sound={audio:'https://api.dictionaryapi.dev/test-uk.mp3',text:'/UK-only/'};
    win.fetch=async(url,opts)=>({ok:true,json:async()=>opts.body?{success:true,data:[]}:[
        {word:'cat',phonetic:'/UK-only/'},{word:'CAT',phonetics:[sound]},
        {word:'cats',phonetics:[{audio:'https://api.dictionaryapi.dev/cats-us.mp3',text:'/different/'}]}
    ]});
    run("wordMetadataCache.clear();typingPrefs.phonetic=true");await start('typing-words');
    type('ca');await turn();
    const get=()=>[...win.document.querySelectorAll('.typing-phonetic-badge')].map(b=>b.textContent);
    const id=run('activeDraft.id');
    assert.match(voice.played[0].src,/cat&type=2$/);assert.deepEqual(get(),[]);
    assert.equal(run("wordMetadataCache.get('cat').phonetic"),'');
    el('typing-pause').click();
    const stats=structuredClone(run('typingStats'));
    for (const [accent,expected] of [['uk',['/UK-only/']],['us',[]]]){
        el('typing-accent').value=accent;el('typing-accent').dispatchEvent(new win.Event('change'));
        assert.deepEqual(get(),expected);assert.deepEqual(structuredClone(run('typingStats')),stats);
    }
    await run('checkpoint()');assert.equal(drafts.get(id).steps[0].input,'ca');assert.equal(writes.length,0);
    el('typing-resume').click();type('cat');await run('showCompletionScreen()');
    assert.deepEqual(writes.map(r=>[r.totalWords,r.score]),[[1,1]]);
});

test('旧卡音标与已知英音相同则隐藏，来源未核实的原卡有提示，按口音显示且不改原卡',async t=>{
    const {run,el,win,writes,init}=app(t);await init();
    const uk={audio:'https://api.dictionaryapi.dev/cat-uk.mp3',text:'uk'};
    const us={audio:'https://api.dictionaryapi.dev/cat-us.mp3',text:'us'};
    win.fetch=async()=>({ok:true,json:async()=>[{word:'cat',phonetics:[uk,us]}]});
    run("autoSpeakEnabled=false;showPage('flashcard-section');words=[{english:'cat',flashcardData:{word:'cat',phonetic:'[uk]',chinese:'猫'}}]");
    const before=structuredClone(run('words')),ipa=el('flashcard-phonetic'),note=el('flashcard-ipa-origin');
    await run('showFlashcard(0)');assert.equal(ipa.textContent,'[uk]');assert(!note.hidden);
    await run("wordMetadataCache.set('cat',{phonetic:'',ukPhonetic:'/uk/'});showFlashcard(0)");
    assert.equal(ipa.style.display,'none');assert.equal(ipa.textContent,'');assert(note.hidden);
    await run("wordMetadataCache.clear();getWordMetadata('cat')");
    await run('showFlashcard(0)');assert.equal(ipa.textContent,'/us/');
    el('voice-uk').click();await run('showFlashcard(0)');assert.equal(ipa.textContent,'/uk/');
    assert.deepEqual(structuredClone(run('words')),before);assert.equal(writes.length,0);
});

// 听音练习的退出、判分和格式保护
const listenPair=[{english:'cat',chinese:'猫'},{english:'owl',chinese:'猫头鹰'}];
async function startListenQuiz(p,mode='mcq',rows=listenPair,auto=true){
    p.win.Math.random=()=>.99;
    const items=mode==='mcq'?rows.map(w=>({...w,mcOptions:[w,...['river','winter','garden'].map(english=>({english,chinese:'干扰项'}))]})):rows;
    await p.run('autoSpeakCheckbox.checked='+auto+';words='+JSON.stringify(items)+';launchHubExercise("library","'+mode+'")');
    return p.run('activeDraft.id');
}
const chooseMc=(p,word)=>p.el('mc-options-container').querySelector('[data-word="'+word+'"]').click();
const resumeListening=async p=>{p.el('draft-list').querySelector('.resume-draft').click();await turn();await turn()};
const saveAndLeave=async p=>{await p.el('leave-keep').onclick();await turn();await turn()};

async function hangingDraftCheck(t,stage) {
    const db=localDraftFixture(t);
    const p=await db.open(),id=await startListenQuiz(p);
    chooseMc(p,'cat');p.el('mc-next-button').click();await turn();await turn();
    p.el('mc-back-to-menu-button').click();await saveAndLeave(p);
    const snapshot=structuredClone(db.drafts.get(id)),q=await db.open();
    const prior=structuredClone(q.sessions),wait=Promise.withResolvers();
    const {win,el,run}=q,read=win.getDocFromServer,schedule=win.setTimeout.bind(win);
    const timers=new Map(),delays=[];
    const cancel=win.clearTimeout.bind(win);
    win.setTimeout=(fn,ms,...args)=>{
        if (ms>9000 && ms<=10000){
            const key=Symbol();timers.set(key,fn);delays.push(ms);return key;
        }
        return schedule(fn,ms,...args);
    };
    win.clearTimeout=id=>{if(!timers.delete(id))cancel(id)};
    let profiles=0;
    win.getDocFromServer=path=>{
        const phase=path.includes('/profiles/')?(++profiles===1?'first':'last'):'session';
        return phase===stage?wait.promise:read(path);
    };
    await resumeListening(q);await turn();
    assert(run('openingDraft'));assert.equal(timers.size,1);assert.equal(db.held.has(id),stage!=='first');
    assert.deepEqual(delays.map(ms=>ms>0&&ms<=10000),Array(delays.length).fill(true));
    assert(delays.every((ms,i)=>!i||ms<=delays[i-1]));
    [...timers.values()][0]();await turn();await turn();
    assert(!run('openingDraft'));assert(!run('activeDraft'));assert(!db.held.has(id));
    assert.equal(timers.size,0);assert.equal(el('loader').style.display,'none');
    assert.match(el('message-dialog-text').textContent,/超时.*保留/);
    assert.deepEqual(db.drafts.get(id),snapshot);assert.equal(db.pending.size,0);
    assert.deepEqual(q.sessions,prior);assert.equal(q.writes.length,0);
    win.getDocFromServer=read;win.setTimeout=schedule;win.clearTimeout=cancel;
    return {q,db,wait,id,snapshot,prior};
}
for (const stage of ['first','session','last']){
    test('续练超时保留原件，释放锁后重试，旧响应不覆盖新场次 '+stage,async t=>{
        const {q,db,wait,id,prior}=await hangingDraftCheck(t,stage);
        q.el('retry-draft-check').click();await turn();await turn();
        assert.equal(q.run('activeDraft.id'),id);assert.equal(q.run('currentMcQuizIndex'),1);
        if(stage==='first')wait.reject(Error('late'));
        else wait.resolve({exists:()=>true,data:()=>({name:'已经变更'})});
        await turn();assert.equal(q.run('activeDraft.id'),id);assert(db.held.has(id));
        assert.equal(q.el('message-dialog').style.display,'none');
        q.el('mc-speak-button').click();chooseMc(q,'owl');q.el('mc-next-button').click();await turn();await turn();
        assert.deepEqual(q.writes.map(r=>[r.score,r.totalWords]),[[2,2]]);assert.equal(q.sessions[0].id,id);
        assert.deepEqual(q.sessions.slice(1),prior);assert.equal(db.pending.size,0);assert.equal(db.drafts.size,0);
    });
}
test('超时后发现已提交、待存、档案变化或另页接管时停止续练，不能清理或重复写入',async t=>{
    for(const state of ['submitted','pending','profile','locked']){
        const {q,db,wait,id,snapshot,prior}=await hangingDraftCheck(t,'session');
        const read=q.win.getDocFromServer;
        if(state==='submitted')q.win.getDocFromServer=path=>path.includes('/practiceSessions/')?
            Promise.resolve({exists:()=>true}):read(path);
        if(state==='pending')db.pending.set(id,{id,owner:snapshot.summary.owner});
        if(state==='profile')q.run('applyProfile(allUserProfiles[1])');
        if(state==='locked')db.held.add(id);
        q.el('retry-draft-check').click();await turn();await turn();
        wait.resolve({exists:()=>false});await turn();
        assert(!q.run('openingDraft'));assert(!q.run('activeDraft'));assert.equal(db.held.has(id),state==='locked');
        assert.deepEqual(db.drafts.get(id),snapshot);assert.equal(q.writes.length,0);
        assert.deepEqual(q.sessions,prior);assert.equal(db.pending.has(id),state==='pending');
    }
});


test('听写失败后改看中文，空白退出和再次续练仍可暂存，原场次完整结算一次',async t=>{
    for(const button of ['dictation-spell','dictation-mode-toggle-btn']){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open(),original=structuredClone(p.sessions);
        const id=await startListenQuiz(p,'dictation'),paper=structuredClone(drafts.get(id).paper);
        typeValue(p.el,p.win,'cat');p.el('check-button').click();
        p.run(noSources);p.el('next-button').click();assert(!p.el('dictation-help').hidden);
        p.el(button).click();assert.equal(p.el('chinese-prompt').textContent,'猫头鹰');
        p.el('back-to-menu-button').click();assert(p.el('quiz-leave').open);
        p.el('leave-continue').click();p.el('back-to-menu-button').click();await saveAndLeave(p);
        assert.deepEqual(p.sessions,original);assert.equal(p.writes.length,0);
        const q=await open();await resumeListening(q);
        assert.equal(q.el('chinese-prompt').textContent,'猫头鹰');assert.equal(q.el('english-input').value,'');
        q.el('back-to-menu-button').click();assert(q.el('quiz-leave').open);await saveAndLeave(q);
        const saved=drafts.get(id);assert.deepEqual(saved.paper,paper);
        assert.deepEqual([saved.summary.answered,saved.steps[0].index,saved.steps[0].listening,saved.steps[1].wasCorrect],[1,1,false,true]);
        const r=await open(),old=structuredClone(r.sessions);await resumeListening(r);
        typeValue(r.el,r.win,'owl');r.el('check-button').click();r.el('next-button').click();await turn();await turn();
        assert.deepEqual(r.writes.map(w=>[w.score,w.totalWords,w.mode]),[[2,2,'mixed']]);
        assert.equal(r.sessions[0].id,id);assert.deepEqual(r.sessions.slice(1),old);
        assert.deepEqual([drafts.size,pending.size],[0,0]);
    }
});

test('四选一已答反馈与下一题无声时可继续、暂存，恢复不重判，按原编号结算',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const p=await open(),prior=structuredClone(p.sessions);
    const id=await startListenQuiz(p),paper=structuredClone(drafts.get(id).paper);
    chooseMc(p,'cat');p.el('mc-back-to-menu-button').click();
    assert(p.el('quiz-leave').open && p.el('mc-quiz-section').inert);
    p.el('mc-next-button').click();assert.equal(p.run('currentMcQuizIndex'),0);
    await saveAndLeave(p);
    assert.deepEqual(p.sessions,prior);assert.equal(p.writes.length,0);
    const q=await open();q.run(noSources);await resumeListening(q);
    assert(q.el('mc-options-container').querySelector('.correct-answer'));
    assert.equal(q.run('score'),1);q.el('mc-next-button').click();
    q.el('mc-back-to-menu-button').click();assert(q.el('quiz-leave').open);
    chooseMc(q,'river');assert.equal(q.run('words[1].wasCorrect'),null);
    q.el('leave-continue').click();assert(!q.el('mc-quiz-section').inert);
    assert.equal(q.win.document.activeElement.id,'mc-speak-button');
    q.el('mc-back-to-menu-button').click();await saveAndLeave(q);
    assert.deepEqual(drafts.get(id).paper,paper);
    assert.deepEqual([drafts.get(id).summary.index,drafts.get(id).summary.answered,q.writes.length,pending.size],[1,1,0,0]);
    const r=await open(),old=structuredClone(r.sessions);await resumeListening(r);
    r.el('mc-speak-button').click();chooseMc(r,'owl');r.el('mc-next-button').click();await turn();await turn();
    assert.deepEqual(r.writes.map(w=>[w.score,w.totalWords,w.mode]),[[2,2,'mcq']]);
    assert.equal(r.sessions[0].id,id);assert.deepEqual(r.sessions.slice(1),old);
    assert.deepEqual([drafts.size,pending.size],[0,0]);
});

test('四选一暂存失败留在原题，只有明确结束才部分结算，存储不可用不显示暂存',async t=>{
    const {open,drafts,store}=localDraftFixture(t);
    const p=await open();const id=await startListenQuiz(p);
    chooseMc(p,'cat');p.el('mc-next-button').click();await turn();
    const save=store.save;store.save=async()=>{throw Error('模拟写入失败')};
    p.el('mc-back-to-menu-button').click();await saveAndLeave(p);
    assert.match(p.el('leave-status').textContent,/未能保存/);assert(p.el('quiz-leave').open);
    assert.equal(p.writes.length,0);assert.equal(drafts.get(id).summary.answered,1);
    store.save=save;await p.el('leave-finish').onclick();
    assert.deepEqual(p.writes.map(w=>[w.score,w.totalWords]),[[1,1]]);assert.equal(p.sessions[0].id,id);
    const q=app(t);await q.init();await startListenQuiz(q);
    q.el('mc-back-to-menu-button').click();assert(q.el('quiz-leave').open && q.el('leave-keep').hidden);
    q.el('leave-continue').click();assert.equal(q.writes.length,0);
});

test('四选一无音源、手动未听、起播中断或首次失败均不判分，成功后重播失败仍可作答',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const p=await open(),f=voiceFixture(),prior=structuredClone(p.sessions);
    p.win.Audio=f.view.Audio;p.run(noSources);
    const id=await startListenQuiz(p,'mcq',[listenPair[0]],false);
    const speaker=p.el('mc-speak-button'),options=p.el('mc-options-container');
    const locked=async()=>{
        assert.equal(options.querySelectorAll('button:disabled').length,4);
        chooseMc(p,'river');
        assert.equal(p.run('gradeChoice(words[0],"river",false)'),false);
        p.el('mc-next-button').click();await turn();
        assert.equal(p.run('words[0].wasCorrect'),null);
        assert.deepEqual([drafts.get(id).summary.answered,p.writes.length,pending.size],[0,0,0]);
        assert.deepEqual(p.sessions,prior);
    };
    assert.equal(f.played.length,0);await locked();
    speaker.click();assert.match(p.el('mc-audio-notice').textContent,/暂未判分/);await locked();
    p.run(justYoudao);speaker.click();await locked();
    f.played.at(-1).onerror();await locked();
    speaker.click();f.played.at(-1).onended();await locked();
    speaker.click();const first=f.played.at(-1),lateEnd=first.onended;first.onplaying();await locked();
    setVisibility(p.win,true);lateEnd();setVisibility(p.win,false);await locked();
    speaker.click();const second=f.played.at(-1),end=second.onended;second.onplaying();
    p.el('mc-back-to-menu-button').click();end();p.el('leave-continue').click();await locked();
    speaker.click();playToEnd(f.played.at(-1));
    assert.equal(options.querySelectorAll('button:enabled').length,4);
    speaker.click();f.played.at(-1).onerror();
    assert.match(p.el('mc-audio-notice').textContent,/可以继续作答/);
    chooseMc(p,'cat');chooseMc(p,'river');p.el('mc-next-button').click();await turn();await turn();
    assert.deepEqual(p.writes.map(w=>[w.score,w.totalWords]),[[1,1]]);assert.equal(p.sessions[0].id,id);
    assert.deepEqual(p.sessions.slice(1),prior);assert.deepEqual([drafts.size,pending.size],[0,0]);
});

test('四选一换题和刷新后重新听音，旧回调与只有结束事件的浏览器语音不解锁',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const p=await open(),f=voiceFixture();p.win.Audio=f.view.Audio;p.run(justYoudao);
    const id=await startListenQuiz(p);
    const first=f.played[0],lateEnd=first.onended;
    playToEnd(first);chooseMc(p,'cat');p.el('mc-next-button').click();lateEnd();
    assert.equal(p.el('mc-options-container').querySelectorAll('button:enabled').length,0);
    playToEnd(f.played[1]);p.el('mc-back-to-menu-button').click();await saveAndLeave(p);
    const q=await open();q.win.SpeechSynthesisUtterance=f.view.SpeechSynthesisUtterance;q.win.speechSynthesis=f.view.speechSynthesis;
    q.run(noSources+';browserVoiceCheckbox.checked=true;autoSpeakCheckbox.checked=false');await resumeListening(q);
    const count=()=>q.el('mc-options-container').querySelectorAll('button:enabled').length;
    assert.equal(count(),0);
    q.el('mc-speak-button').click();f.spoken.at(-1).onend();
    assert.equal(count(),0);assert.match(q.el('mc-audio-notice').textContent,/未确认发音开始/);
    q.el('mc-speak-button').click();const last=f.spoken.at(-1);last.onstart();assert.equal(count(),0);last.onend();
    assert.equal(count(),4);chooseMc(q,'river');q.el('mc-next-button').click();await turn();await turn();
    assert.deepEqual(q.writes.map(w=>[w.score,w.totalWords]),[[1,2]]);assert.equal(q.sessions[0].id,id);
    assert.equal(drafts.size,0);
});

test('听写格式提示与发音文本一致，括号、引号和 & 不泄露答案或因缺符号直接判错',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const p=await open(),f=voiceFixture(),old=structuredClone(p.sessions);
    p.win.Audio=f.view.Audio;p.run(justYoudao);
    const cases=[
        ['rock & roll','rock and roll','•••• & ••••'],['cat(s)','cats','•••(•)'],
        ['a (an)','a an','• (••)'],['“sing”','sing','"••••"'],['R&D','R and D','•&•'],
        ['Who ?','Who?','••• ?'],['book（s）','books','••••（•）']
    ];
    const rows=cases.map(([english])=>({english,chinese:'示例'}));
    const id=await startListenQuiz(p,'dictation',rows);
    for(const [i,[raw,spoken,pattern]] of cases.entries()){
        const hint=p.el('chinese-prompt').querySelector('.dictation-format');
        assert.ok(hint.textContent.endsWith(pattern));assert.doesNotMatch(hint.textContent,/[a-z]/i);
        const audio=f.played.at(-1);assert.equal(new URL(audio.src).searchParams.get('audio'),spoken);playToEnd(audio);
        typeValue(p.el,p.win,spoken);p.el('check-button').click();
        p.el('english-input').dispatchEvent(new p.win.KeyboardEvent('keyup',{key:'Enter',bubbles:true}));await turn();
        assert.match(p.el('feedback').textContent,/暂未判分/);
        assert.equal(p.el('english-input').value,spoken);
        assert.equal(p.run('words[currentWordIndex].wasCorrect'),null);
        assert.deepEqual([drafts.get(id).summary.answered,p.writes.length,pending.size],[i,0,0]);
        assert.equal(drafts.get(id).paper.questions[i].english,raw);
        typeValue(p.el,p.win,raw);p.el('check-button').click();
        assert.equal(p.run('words[currentWordIndex].wasCorrect'),true);
        p.el('next-button').click();
    }
    await turn();await turn();
    assert.deepEqual(p.writes.map(w=>[w.score,w.totalWords]),[[cases.length,cases.length]]);
    assert.deepEqual(Array.from(p.writes[0].sessionWords,w=>[w.english,w.wasCorrect]),cases.map(([en])=>[en,true]));
    assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),old);assert.equal(drafts.size,0);
});

test('听写符号和斜线共存时暂存不改原题，重听后补全，真正拼错仍计错且不放宽普通拼写',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const p=await open(),word='cat(s) / dog',rows=[{english:word,chinese:null}];
    const id=await startListenQuiz(p,'dictation',rows);
    const paper=structuredClone(drafts.get(id).paper);
    typeValue(p.el,p.win,'cats');p.el('check-button').click();assert.match(p.el('feedback').textContent,/斜线/);
    typeValue(p.el,p.win,'cats/dog');p.el('check-button').click();assert.match(p.el('feedback').textContent,/符号/);
    p.el('back-to-menu-button').click();await saveAndLeave(p);
    assert.equal(p.writes.length,0);assert.deepEqual(drafts.get(id).paper,paper);assert.equal(drafts.get(id).summary.answered,0);
    const q=await open();await resumeListening(q);
    assert.equal(q.el('english-input').value,'cats/dog');
    assert(q.el('chinese-prompt').querySelector('.dictation-format'));
    typeValue(q.el,q.win,'cat(s)／dog');q.el('check-button').click();await q.run('showCompletionScreen()');
    assert.equal(q.sessions[0].id,id);assert.deepEqual(q.writes.map(w=>[w.score,w.sessionWords[0].english]),[[1,word]]);
    for(const [mode,answer] of [['dictation','cot(s)'],['spelling','cats']]){
        const r=await open();
        await startListenQuiz(r,mode,[{english:'cat(s)',chinese:'猫'}]);
        typeValue(r.el,r.win,answer);r.el('check-button').click();
        assert.equal(r.run('words[0].wasCorrect'),false);assert(r.run('isCorrectionTyping'));
        await r.run('showCompletionScreen()');
        assert.deepEqual(r.writes.map(w=>[w.score,w.sessionWords[0].english]),[[0,'cat(s)']]);
    }
});

test('跟打和中文拼写的浏览器语音必须先开始再结束才自检，异常事件不改输入和成绩',async t=>{
    for(const mode of ['typing-words','spelling']){
        const {run,el,win,voice,mics,aborts,start,type,writes,sessions,old,drafts}=await selfCheckFixture(t);
        win.speechSynthesis=voice.view.speechSynthesis;
        win.SpeechSynthesisUtterance=voice.view.SpeechSynthesisUtterance;
        run(noSources+';browserVoiceCheckbox.checked=true;syncVoiceControls()');
        await start(mode);type('c');
        const bad=voice.spoken[0];
        bad.onend();bad.onstart();bad.onend();
        assert.equal(mics.length,0,mode);assert(!run('isListeningForPronunciation'));
        assert.match(win.document.querySelector('.voice-status-text').textContent,/未确认发音开始/);
        el('speak-again-button').click();
        const retry=voice.spoken[1];retry.onstart();bad.onend();assert.equal(mics.length,0);
        retry.onend();retry.onend();assert.equal(mics.length,1);
        assert.equal(el('english-input').value,'c');assert.equal(run('words[0].wasCorrect'),null);
        assert.deepEqual(sessions,old);assert.equal(writes.length,0);assert.equal(drafts.size,1);
        run('stopPronunciation()');assert.deepEqual(aborts,mics);
    }
});

function pressVoiceKey(p,init={},target=p.el('english-input')){
    target.dispatchEvent(new p.win.KeyboardEvent('keydown',{key:'Control',ctrlKey:true,bubbles:true,...init}));
}

test('缺释义弹窗中断待播和正在进行的自检，关闭不自动开麦，已经听完的题仍可作答',async t=>{
    const p=await selfCheckFixture(t);
    const {run,el,voice,mics,aborts,play,say,type,drafts,writes,old,sessions}=p;
    const id=await startListenQuiz(p,'dictation',[{english:'cat',chinese:null}]);
    const open=()=>el('dictation-mode-toggle-btn').click();
    const close=()=>el('message-dialog-close-button').click();
    type('ca');
    const first=voice.played[0];first.onplaying();const late=first.onended;
    open();assert.equal(el('message-dialog').style.display,'flex');
    late();pressVoiceKey(p);pressVoiceKey(p,{repeat:true},el('message-dialog-close-button'));
    el('speak-again-button').click();
    assert.equal(voice.played.length,1);assert.equal(mics.length,0);
    assert.match(el('dictation-notice').textContent,/暂停/);assert(el('check-button').disabled);
    close();late();pressVoiceKey(p,{isComposing:true});pressVoiceKey(p,{repeat:true});
    assert.equal(voice.played.length,1);assert.equal(mics.length,0);
    pressVoiceKey(p);pressVoiceKey(p,{repeat:true});assert.equal(voice.played.length,2);
    play();assert.equal(mics.length,1);assert(!el('check-button').disabled);
    open();assert.deepEqual(aborts,mics);assert(!run('isListeningForPronunciation'));
    close();say(mics[0],'cat');mics[0].onend();
    assert.equal(run('pronunciationResult'),null);assert.equal(mics.length,1);
    assert.equal(el('english-input').value,'ca');assert(!el('check-button').disabled);
    assert.equal(drafts.get(id).summary.answered,0);assert.equal(writes.length,0);assert.deepEqual(sessions,old);
    type('cat');el('check-button').click();el('next-button').click();await turn();await turn();
    assert.deepEqual(writes.map(w=>[w.score,w.sessionWords[0].pronunciation??null]),[[1,null]]);
    assert.equal(sessions[0].id,id);assert.deepEqual(sessions.slice(1),old);assert.equal(drafts.size,0);
});

test('提示先于出题时听写和四选一可手动重听，跟打和拼写不在弹窗后响应长按或组合输入',async t=>{
    for(const mode of ['dictation','mcq','typing-words','spelling']){
        const p=await selfCheckFixture(t);
        const {run,el,voice,play,mics,writes,sessions,old}=p;
        run("showMessage('本次保留原词练习。')");
        await startListenQuiz(p,mode,[listenPair[0]]);
        pressVoiceKey(p);assert.equal(voice.played.length,0,mode);
        if(mode==='dictation'){
            assert(el('check-button').disabled);assert(!el('dictation-help').hidden);
            assert(!run('dictationAudio.pending'));
        }
        if(mode==='mcq')assert(!run('mcAudio.pending'));
        el('message-dialog-close-button').click();
        pressVoiceKey(p,{repeat:true});pressVoiceKey(p,{isComposing:true});
        assert.equal(voice.played.length,0);assert.equal(mics.length,0);
        if(mode==='mcq')el('mc-speak-button').click();
        else pressVoiceKey(p);
        assert.equal(voice.played.length,1,mode);play();
        if(mode==='mcq')assert(run('mcAudio.ready'));
        else assert.equal(mics.length,1,mode);
        if(mode==='dictation')assert(!el('check-button').disabled);
        assert.deepEqual(sessions,old);assert.equal(writes.length,0);run('stopPronunciation()');
    }
});

test('听写斜线跟拼兼容全半角及周围空格，暂存和切换提示后仍按首次判题，保留原词与首次错误',async t=>{
    const rows=[
        ['and / or','and/xx','and／','AND／or','input'],
        ['and／or','ant/or','and / ','and / or','Enter'],
        ['red fox / blue bird / cat','red fox/blue bird/cot','red fox／blue bird/','red fox／ blue bird/cat','input']
    ];
    for(const [english,wrong,part,answer,method] of rows){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open();const id=await startListenQuiz(p,'dictation',[{english,chinese:'测试'}]);
        const paper=structuredClone(drafts.get(id).paper);
        typeValue(p.el,p.win,wrong);p.el('check-button').click();
        assert(p.run('isCorrectionTyping'));assert.equal(p.run('words[0].wasCorrect'),false);
        p.el('dictation-mode-toggle-btn').click();
        for(const bad of ['and','and//or','or/and','red fox/blue bird','red fox/bluebird/cat',part]){
            typeValue(p.el,p.win,bad);assert(p.run('isCorrectionTyping'),bad);
        }
        p.el('back-to-menu-button').click();await saveAndLeave(p);
        assert.equal(p.writes.length,0);assert.equal(pending.size,0);
        const saved=drafts.get(id);assert.deepEqual(saved.paper,paper);
        assert.deepEqual([saved.steps[0].input,saved.steps[0].correcting,saved.steps[1].answerMode],[part,true,'dictation']);
        const q=await open(),old=structuredClone(q.sessions);await resumeListening(q);
        const input=q.el('english-input');
        assert.equal(input.value,part);assert(q.run('isCorrectionTyping'));
        if(method==='input')typeValue(q.el,q.win,answer);
        else{
            input.value=answer;
            input.dispatchEvent(new q.win.KeyboardEvent('keyup',{key:'Enter',bubbles:true}));
        }
        assert(!q.run('isCorrectionTyping'));assert(input.disabled);assert.equal(input.value,answer);
        q.el('next-button').click();await turn();await turn();
        assert.equal(q.sessions[0].id,id);assert.deepEqual(q.sessions.slice(1),old);
        assert.deepEqual(q.writes.map(w=>[w.score,w.totalWords]),[[0,1]]);
        assert.deepEqual(Array.from(q.writes[0].sessionWords,w=>[w.english,w.wasCorrect,w.answerMode]),[[english,false,'dictation']]);
        assert.equal(drafts.size,0);assert.equal(pending.size,0);
    }
});

test('中文拼写的斜线跟拼即使切到听写也沿用原格式',async t=>{
    const p=await localDraftFixture(t).open();
    await startListenQuiz(p,'spelling',[{english:'and / or',chinese:'和或'}]);
    typeValue(p.el,p.win,'and/or');p.el('check-button').click();
    p.el('dictation-mode-toggle-btn').click();
    for(const answer of ['and／or','and/or']){
        typeValue(p.el,p.win,answer);assert(p.run('isCorrectionTyping'));
    }
    typeValue(p.el,p.win,'and / or');assert(!p.run('isCorrectionTyping'));
    assert.equal(p.run('words[0].answerMode'),'spelling');assert.equal(p.run('words[0].wasCorrect'),false);
});

// 上线前复查，退出、提示遮挡与输入法选词
const quizKey=(p,phase,options={},target=p.el('english-input'))=>
    target.dispatchEvent(new p.win.KeyboardEvent(phase,{key:'Enter',bubbles:true,cancelable:true,...options}));

test('反馈和末题空白跟拼必须明确选择，弹窗中的回车不推进，续答沿用原判分',async t=>{
    for(const wrong of [false,true]){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open(),before=structuredClone(p.sessions);
        const id=await startListenQuiz(p,'spelling',wrong?[listenPair[0]]:listenPair);
        typeValue(p.el,p.win,wrong?'cta':'cat');p.el('check-button').click();
        p.el('back-to-menu-button').click();assert(p.el('quiz-leave').open);
        quizKey(p,'keydown',{},p.el('leave-continue'));p.el('next-button').click();
        assert.equal(p.run('currentWordIndex'),0);
        p.el('leave-continue').click();quizKey(p,'keyup');
        assert.equal(p.win.document.activeElement,p.el(wrong?'english-input':'next-button'));
        p.el('back-to-menu-button').click();await saveAndLeave(p);
        assert.deepEqual(p.sessions,before);assert.equal(p.writes.length,0);
        const [cursor,result]=drafts.get(id).steps;
        assert.deepEqual([cursor.correcting,cursor.input,result.wasCorrect],[wrong,wrong?'':'cat',!wrong]);
        const q=await open(),old=structuredClone(q.sessions);await resumeListening(q);
        if(wrong)typeValue(q.el,q.win,'cat');
        else{
            q.el('next-button').click();q.el('back-to-menu-button').click();
            assert(q.el('quiz-leave').open);q.el('leave-continue').click();
            typeValue(q.el,q.win,'owl');q.el('check-button').click();
        }
        q.el('back-to-menu-button').click();await turn();await turn();
        assert.deepEqual(q.writes.map(w=>[w.totalWords,w.score]),[wrong?[1,0]:[2,2]]);
        assert.equal(q.sessions[0].id,id);assert.deepEqual(q.sessions.slice(1),old);
        assert.deepEqual([drafts.size,pending.size],[0,0]);
    }
});

test('跟打打错自动清空仍可暂存，完成首遍的延迟切题不能越过退出框或提示框',async t=>{
    for(const modal of ['leave','message']){
        const {open,drafts}=localDraftFixture(t);
        const p=await open();
        p.run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=2");
        const id=await startListenQuiz(p,'typing-words',[listenPair[0]],false);
        typeValue(p.el,p.win,'x');p.el('back-to-menu-button').click();assert(p.el('quiz-leave').open);
        await saveAndLeave(p);assert.equal(drafts.get(id).steps[0].typingStats.bad,1);
        const q=await open();await resumeListening(q);
        const timer=feedbackTimer(q.win);
        typeValue(q.el,q.win,'cat');
        const stale=timer.current();
        if(modal==='leave')q.el('back-to-menu-button').click();
        else q.run("showMessage('暂停提示')");
        timer.empty();stale();await turn();assert.equal(q.run('currentWordIndex'),0);
        assert.equal(drafts.get(id).summary.answered,1);assert.equal(q.writes.length,0);
        q.el(modal==='leave'?'leave-continue':'message-dialog-close-button').click();
        stale();assert.equal(q.run('currentWordIndex'),0);
        timer.fire();
        assert.equal(q.run('currentWordIndex'),1);
        q.el('back-to-menu-button').click();await saveAndLeave(q);
        const saved=drafts.get(id);
        assert.deepEqual([saved.summary.index,saved.summary.answered,saved.steps[0].input],[1,1,'']);
        const r=await open();await resumeListening(r);
        r.el('back-to-menu-button').click();assert(r.el('quiz-leave').open);
        r.el('leave-continue').click();typeValue(r.el,r.win,'cat');await r.run('showCompletionScreen()');await turn();
        assert.deepEqual(r.writes.map(w=>[w.score,w.totalWords]),[[2,2]]);
        assert.equal(r.sessions[0].id,id);assert.equal(drafts.size,0);
    }
});

test('提示遮挡时迟到的输入和组词不能判分或改变半词，关闭后恢复焦点且扣除等待用时',async t=>{
    for(const mode of ['spelling','typing-words']){
        const {open,drafts}=localDraftFixture(t);
        const p=await open(),{win,run,el}=p,input=el('english-input');
        let now=100;win.performance.now=()=>now;
        Object.defineProperty(win.document,'hidden',{value:false});
        run("wordMetadataCache.set('cat',{});typingWordsRepetitionCount=1");
        const id=await startListenQuiz(p,mode,[listenPair[0]],false);
        now+=500;typeValue(el,win,'c');now+=500;
        run("showMessage('提示')");assert.equal(win.document.activeElement,el('message-dialog-close-button'));
        assert(el('quiz-section').inert);
        now+=10000;win.document.dispatchEvent(new win.Event('visibilitychange'));
        run("showMessage('更新提示')");
        input.dispatchEvent(new win.CompositionEvent('compositionstart'));
        typeValue(el,win,'cat');input.dispatchEvent(new win.CompositionEvent('compositionend'));
        quizKey(p,'keyup');el('check-button').click();el('back-to-menu-button').click();await turn();
        assert.equal(input.value,'c');assert.equal(run('words[0].wasCorrect'),null);
        assert.equal(drafts.get(id).steps[0].input,'c');assert.equal(drafts.get(id).summary.answered,0);
        assert.equal(run('draftClock(activeDraft)'),1000);
        if(mode==='typing-words')assert.equal(run('typingSnapshot().elapsed'),500);
        if(mode==='spelling'){
            quizKey(p,'keydown',{},el('message-dialog-close-button'));el('message-dialog-close-button').click();
            quizKey(p,'keyup');assert.equal(run('words[0].wasCorrect'),null);
        }else quizKey(p,'keydown',{key:'Escape'},el('message-dialog-close-button'));
        assert(!el('quiz-section').inert);assert.equal(win.document.activeElement,input);
        now+=1000;typeValue(el,win,'cat');
        if(mode==='spelling'){quizKey(p,'keydown');quizKey(p,'keyup');}
        else assert.equal(run('typingSnapshot().elapsed'),1500);
        assert.equal(run('words[0].timeTakenSeconds'),2);
        await run('showCompletionScreen()');await turn();
        assert.deepEqual(p.writes.map(w=>w.score),[1]);assert.equal(p.sessions[0].id,id);
    }
});

test('听写与拼写选词回车不判半词，兼容 229 和先结束组词再抬键，下一次明确回车可提交',async t=>{
    for(const mode of ['dictation','spelling']){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open(),{el,win,run}=p,input=el('english-input'),old=structuredClone(p.sessions);
        const id=await startListenQuiz(p,mode,[listenPair[0]]);
        const compose=type=>input.dispatchEvent(new win.CompositionEvent('composition'+type,{bubbles:true}));
        compose('start');typeValue(el,win,'ca');el('check-button').click();
        quizKey(p,'keydown',{isComposing:true});quizKey(p,'keyup',{isComposing:true});
        quizKey(p,'keydown',{keyCode:229});compose('end');quizKey(p,'keyup');
        quizKey(p,'keydown',{keyCode:229});quizKey(p,'keyup');
        quizKey(p,'keydown',{key:'Process',code:'Enter',keyCode:229});quizKey(p,'keyup');
        quizKey(p,'keyup',{keyCode:229});await turn();
        assert.deepEqual([input.value,run('words[0].wasCorrect'),run('isCorrectionTyping')],['ca',null,false]);
        const saved=drafts.get(id);
        assert.deepEqual([saved.steps.length,saved.steps[0].input,saved.summary.answered], [1,'ca',0]);
        assert.deepEqual(p.sessions,old);assert.equal(pending.size,0);
        typeValue(el,win,'cat');quizKey(p,'keydown');quizKey(p,'keyup');
        assert.equal(run('words[0].wasCorrect'),true);
        el('next-button').click();await turn();await turn();
        assert.deepEqual(p.writes.map(w=>[w.score,w.totalWords]),[[1,1]]);
        assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),old);
    }
});

test('跟拼只在组词提交后解锁，选词回车不跳题也不改原错题',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const p=await open(),{el,win,run}=p,input=el('english-input');
    const id=await startListenQuiz(p,'spelling');
    typeValue(el,win,'cta');el('check-button').click();
    input.dispatchEvent(new win.CompositionEvent('compositionstart'));
    typeValue(el,win,'cat');quizKey(p,'keydown',{isComposing:true});
    assert(run('isCorrectionTyping'));assert.equal(el('next-button').style.display,'none');
    input.dispatchEvent(new win.CompositionEvent('compositionend'));
    assert.equal(win.document.activeElement,el('next-button'));
    assert.equal(quizKey(p,'keydown',{repeat:true},el('next-button')),false);
    quizKey(p,'keyup',{},el('next-button'));await turn();
    assert(!run('isCorrectionTyping'));assert.equal(run('currentWordIndex'),0);
    assert.equal(drafts.get(id).steps[1].wasCorrect,false);
    quizKey(p,'keydown',{},el('next-button'));assert.equal(run('currentWordIndex'),1);
    assert.equal(p.writes.length,0);
});

test('判分反馈时回车尊重返回按钮，持续按住不会替用户选中暂存，继续后仍可按回车前进',async t=>{
    for(const mode of ['dictation','spelling','typing-words']){
        const {open,drafts,pending}=localDraftFixture(t);
        const p=await open(),before=structuredClone(p.sessions);
        p.run("wordMetadataCache.set('cat',{});wordMetadataCache.set('owl',{});typingWordsRepetitionCount=1");
        const id=await startListenQuiz(p,mode);
        typeValue(p.el,p.win,'cat');
        if(mode==='typing-words'){
            // 续练停在已打完的第一题时，界面也有“下一题”按钮。
            p.el('back-to-menu-button').click();await saveAndLeave(p);await resumeListening(p);
        }else p.el('check-button').click();
        const back=p.el('back-to-menu-button'),next=p.el('next-button');
        assert.equal(next.style.display,'block');back.focus();
        // 测试 DOM 不自动执行回车的原生点击。先核对快捷键未拦截，再补发点击。
        assert.equal(quizKey(p,'keydown',{},back),true,mode);
        assert.equal(p.run('currentWordIndex'),0);
        back.click();assert(p.el('quiz-leave').open);
        assert.equal(quizKey(p,'keydown',{repeat:true},p.el('leave-keep')),false);
        quizKey(p,'keyup',{},p.el('leave-keep'));await turn();
        assert(p.el('quiz-leave').open);assert.equal(p.run('activeDraft.id'),id);
        assert.deepEqual(p.sessions,before);assert.equal(pending.size,0);
        p.el('leave-continue').click();assert.equal(p.win.document.activeElement,next);
        quizKey(p,'keydown',{},next);await turn();
        assert.equal(p.run('currentWordIndex'),1);assert.equal(p.run('words[1].wasCorrect'),null);
        assert.equal(drafts.get(id).summary.answered,1);assert.equal(p.writes.length,0);
    }
});

test('有道自检只匹配原题或本次完整读法，识别候选和斜线不放宽拼写，也不写入草稿和成绩',async t=>{
    const p=await selfCheckFixture(t),{run,el,voice,mics,play,type,drafts,sessions,writes,old}=p;
    const cases=[
        ['rock & roll','rock and roll','rock roll'],['R&D','R and D','rd'],['cat(s)','cats','cat'],
        ['R&D / cat(s)','R and D slash cats','r and d'],['P.E.','P.E.','P E'],["don't","don't",'dont']
    ];
    const id=await startListenQuiz(p,'dictation',cases.map(([english])=>({english,chinese:'示例'})));
    for (const [i,[english,reading,other]] of cases.entries()) {
        const finish=()=>{
            const parts=[];
            const count=english.split(/[/／]/).length*2-1;
            for(let part=0;part<count;part++){
                parts.push(new URL(voice.played.at(-1).src).searchParams.get('audio'));play();
            }
            assert.equal(parts.join(' '),reading);
        };
        for(const [n,transcripts] of [[other],[english],[other,reading]].entries()){
            if(n)el('speak-again-button').click();
            finish();
            const mic=mics.at(-1);
            mic.onresult({results:[transcripts.map(transcript=>({transcript,confidence:.9}))]});mic.onend();
            assert.equal(run('pronunciationResult.matched'),n!==0,english);
            assert.equal(run('pronunciationResult.target'),english.toLowerCase());
        }
        if(english!==reading){
            type(reading);el('check-button').click();assert.equal(run('words[currentWordIndex].wasCorrect'),null);
        }
        type(english);el('check-button').click();await turn();
        assert.equal(drafts.get(id).summary.answered,i+1);
        assert.doesNotMatch(JSON.stringify(drafts.get(id)),/"(reading|spoken|pronunciation)"/);
        el('next-button').click();
    }
    await turn();await turn();
    assert.match(el('wrong-words-list').textContent,/6个有朗读 · 匹配6个 · 不匹配0个/);
    assert.deepEqual(writes.map(w=>[w.score,w.totalWords]),[[6,6]]);
    assert.deepEqual(Array.from(writes[0].sessionWords,w=>w.english),cases.map(([english])=>english));
    assert.doesNotMatch(JSON.stringify(writes),/"(reading|spoken|pronunciation)"/);
    assert.equal(sessions[0].id,id);assert.deepEqual(sessions.slice(1),old);
});

test('自检读法只跟随播完的音源，单词卡和跟打重听不沿用有道的替换文本',async t=>{
    for(const mode of ['flashcard','typing-words']){
        const p=await selfCheckFixture(t),{win,voice,run,el,mics,play,say}=p;
        win.speechSynthesis=voice.view.speechSynthesis;
        win.SpeechSynthesisUtterance=voice.view.SpeechSynthesisUtterance;
        run("browserVoiceCheckbox.checked=true;typingPrefs.browser=true;typingPrefs.read='each';wordMetadataCache.set('r&d',{})");
        await startListenQuiz(p,mode,[{english:'R&D',chinese:'研发',flashcardData:{word:'R&D',chinese:'研发'}}]);
        await turn();play();say(mics[0],'r and d');mics[0].onend();assert.equal(run('pronunciationResult.matched'),true);
        const replay=el(mode==='flashcard'?'flashcard-speak-button':'speak-again-button');
        replay.click();voice.played.at(-1).onerror();
        const speech=voice.spoken.at(-1);
        assert.equal(speech.text,'R&D');speech.onstart();speech.onend();
        say(mics[1],'r and d');mics[1].onend();
        assert.equal(run('pronunciationResult.matched'),false);
        assert.equal(p.writes.length,0);assert.deepEqual(p.sessions,p.old);
    }
});

test('麦克风或识别服务拒绝后关闭自检，明确重开才重新监听，迟到事件不改半词和分数',async t=>{
    for (const [error,hint] of [['not-allowed',/麦克风权限/],['service-not-allowed',/识别服务/]]){
        const p=await selfCheckFixture(t),{el,run,play,mics,say,type}=p;
        const id=await startListenQuiz(p,'dictation',[listenPair[0]]);
        type('ca');play();
        const checkbox=el('pronunciation-check-checkbox'),reason=el('pronunciation-check-status');
        const first=mics[0];first.onerror({error});first.onend();
        assert(!checkbox.checked && !run('pronunciationCheckEnabled') && !run('isListeningForPronunciation'));
        assert.match(reason.textContent,hint);assert.match(reason.textContent,/重新勾选/);
        assert.match(el('voice-status-bar').textContent,hint);
        el('speak-again-button').click();play();assert.equal(mics.length,1);
        el('speak-again-button').click();checkbox.click();play();
        assert.equal(mics.length,1);assert(checkbox.checked);assert.equal(reason.textContent,'');
        assert.doesNotMatch(el('voice-status-bar').textContent,/自检已关闭/);
        el('speak-again-button').click();play();assert.equal(mics.length,2);assert.notEqual(mics[1],first);
        first.onerror({error});say(first,'bad');first.onend();assert(checkbox.checked);
        assert.equal(run('pronunciationResult'),null);assert.equal(el('english-input').value,'ca');
        mics[1].onerror({error:'no-speech'});mics[1].onend();
        assert(checkbox.checked);assert.match(el('pronunciation-feedback').textContent,/没听到/);
        el('speak-again-button').click();play();say(mics[2],'cat');mics[2].onend();
        type('cat');el('check-button').click();el('next-button').click();await turn();await turn();
        assert.deepEqual(p.writes.map(w=>w.score),[1]);assert.equal(p.sessions[0].id,id);
        assert.deepEqual(p.sessions.slice(1),p.old);
    }
});

test('自检接口缺失、创建失败或同步拒权均有提示，恢复后只响应该页主动重试',async t=>{
    const p=await selfCheckFixture(t),{win,el,run,mics,play}=p;
    const check=el('pronunciation-check-checkbox'),reason=el('pronunciation-check-status');
    const mic=win.SpeechRecognition;
    check.click();delete win.SpeechRecognition;
    check.click();assert(!check.checked);assert.match(reason.textContent,/不支持/);
    win.webkitSpeechRecognition=class {constructor(){throw Error('模拟创建失败')}};
    check.click();assert(!check.checked);assert.match(reason.textContent,/无法启动/);
    win.webkitSpeechRecognition=class {start(){throw new win.DOMException('模拟拒绝','NotAllowedError')}};
    check.click();await startListenQuiz(p,'dictation');play();
    assert(!check.checked);assert.match(reason.textContent,/麦克风权限/);
    assert(!run('isListeningForPronunciation'));assert(!el('check-button').disabled);
    win.webkitSpeechRecognition=mic;
    el('speak-again-button').click();play();assert.equal(mics.length,0);
    check.click();el('speak-again-button').click();play();assert.equal(mics.length,1);
    win.webkitSpeechRecognition=class {constructor(){throw Error('下一次失败')}};
    el('speak-again-button').click();play();
    assert(!check.checked);assert.match(reason.textContent,/无法启动/);
    assert.equal(p.writes.length,0);assert.deepEqual(p.sessions,p.old);
});

function archiveFromOtherTab(p){
    p.profiles[0].archivedAt=new Date();
    p.listeners.get(p.base+'/profiles')({docs:p.profiles.map(({id,...data})=>({id,data:()=>data}))});
}

test('跨页归档打断听写和四选一，旧音频、重听、选项和输入无效，恢复后同编号只结算一次',async t=>{
    for(const mode of ['dictation','mcq']){
        const p=await selfCheckFixture(t),{win,run,el,play,voice,mics,drafts,pending,open}=p;
        const mc=mode==='mcq',next=el(mc?'mc-next-button':'next-button');
        let now=100;win.performance.now=()=>now;
        const id=await startListenQuiz(p,mode),paper=structuredClone(drafts.get(id).paper);
        play();now+=200;
        if(mc)chooseMc(p,'cat');
        else {p.type('cat');el('check-button').click()}
        next.click();now+=300;
        const audio=voice.played.at(-1);audio.onplaying();const late=audio.onended;
        if(mc)late();else p.type('ow');
        archiveFromOtherTab(p);now+=35000;late();await turn();
        assert.equal(run('currentProfileId'),'b');
        assert(el('quiz-leave').open && !el('leave-keep').hidden && el('leave-continue').hidden && el('leave-finish').hidden);
        assert.match(el('leave-title').textContent,/已归档.*暂停/);
        assert.match(el('leave-status').textContent,/恢复.*原档案/);
        assert.equal(run('draftClock(activeDraft)'),500);
        el('leave-continue').click();el('leave-finish').click();
        el('quiz-leave').dispatchEvent(new win.Event('cancel',{cancelable:true}));
        if(mc){
            assert.equal(el('mc-options-container').querySelectorAll('button:enabled').length,0);
            el('mc-speak-button').click();chooseMc(p,'owl');
        }
        else {
            assert.equal(el('check-button').textContent,'练习已暂停');
            el('dictation-card-speak-btn').click();el('speak-again-button').click();pressVoiceKey(p);
            p.type('owl');quizKey(p,'keyup');el('check-button').click();
            assert.equal(el('english-input').value,'ow');
        }
        next.click();
        assert.equal(voice.played.length,mc?2:3);assert.equal(mics.length,mc?0:1);
        assert.equal(run('words[1].wasCorrect'),null);assert.equal(run('score'),1);
        await saveAndLeave(p);
        assert.deepEqual(p.sessions,p.old);assert.deepEqual([p.writes.length,pending.size],[0,0]);
        assert.equal(el('draft-list').childElementCount,0);
        const saved=drafts.get(id);
        assert.deepEqual(saved.paper,paper);
        assert.deepEqual([saved.summary.index,saved.summary.answered,saved.summary.owner.profileId,saved.steps[0].input],[1,1,'a',mc?'':'ow']);
        assert.equal(saved.steps[0].questionMs,300);
        const q=await open(),old=structuredClone(q.sessions);
        await resumeListening(q);assert.equal(q.run('activeDraft.id'),id);
        assert.equal(q.run('score'),1);assert.equal(q.run('practiceOwner.profileId'),'a');
        if(mc){q.el('mc-speak-button').click();chooseMc(q,'owl')}
        else {
            assert.equal(q.el('english-input').value,'ow');typeValue(q.el,q.win,'owl');q.el('check-button').click();
        }
        q.el(mc?'mc-next-button':'next-button').click();await turn();await turn();
        assert.deepEqual(q.writes.map(r=>[r.profileId,r.score,r.totalWords]),[['a',2,2]]);
        assert.equal(q.sessions[0].id,id);assert.deepEqual(q.sessions.slice(1),old);
        assert.deepEqual([pending.size,drafts.size],[0,0]);
    }
});

test('跨页归档发生在首题反馈、提示或返回框时都保留进度，写入失败可重试，续练不重复判分',async t=>{
    for(const phase of ['graded','message','leave','first']){
        const {open,store,drafts,pending}=localDraftFixture(t);
        const p=await open(),{run,el,win}=p,original=structuredClone(p.sessions);
        const id=await startListenQuiz(p,'dictation');
        if(phase!=='first')typeValue(el,win,phase==='graded'?'cat':'ca');
        if(phase==='graded')el('check-button').click();
        if(phase==='message')run("showMessage('请留意')");
        if(phase==='leave')el('back-to-menu-button').click();
        archiveFromOtherTab(p);
        if(phase==='message'){
            assert(!el('quiz-leave').open);el('message-dialog-close-button').click();
        }
        assert(el('quiz-leave').open);assert(el('leave-continue').hidden);
        el('next-button').click();assert.equal(run('currentWordIndex'),0);
        const save=store.save;store.save=async()=>{throw Error('模拟本机空间不足')};
        await saveAndLeave(p);assert(el('quiz-leave').open);assert.match(el('leave-status').textContent,/重试/);
        assert.equal(run('activeDraft.id'),id);assert.equal(el('leave-keep').disabled,false);
        store.save=save;await saveAndLeave(p);
        assert.equal(drafts.get(id).summary.answered,phase==='graded'?1:0);
        assert.deepEqual(p.sessions,original);assert.equal(pending.size,0);
        const q=await open();await resumeListening(q);
        assert.equal(q.run('activeDraft.id'),id);
        if(phase==='graded'){
            assert.equal(q.run('score'),1);q.el('next-button').click();assert.equal(q.run('currentWordIndex'),1);
        }else assert.equal(q.el('english-input').value,phase==='first'?'':'ca');
        q.el('back-to-menu-button').click();assert(!q.el('leave-continue').hidden && !q.el('leave-finish').hidden);
        q.el('leave-continue').click();assert(!q.el('quiz-leave').open);
        assert.equal(q.writes.length,0);
    }
});

test('恢复原档案后后台标签收到重复档案通知，不覆盖另一页主动选择的续练档案',async t=>{
    const p=await localDraftFixture(t).open(),{win,base,run,profiles,listeners}=p;
    const before=structuredClone(p.sessions);
    const notify=()=>listeners.get(base+'/profiles')({docs:profiles.map(({id,...data})=>({id,data:()=>data}))});
    const key='vocabProfile:'+base;
    archiveFromOtherTab(p);
    assert.equal(run('currentProfileId'),'b');
    assert.equal(win.localStorage.getItem(key),'b');
    delete profiles[0].archivedAt;notify();
    // 前台页恢复后主动选回甲，另一页仍在使用乙。刷新导致后台再次收到相同的名册。
    win.localStorage.setItem(key,'a');win.localStorage.setItem('currentUserProfile','A');
    notify();notify();
    assert.equal(run('currentProfileId'),'b');
    assert.equal(win.localStorage.getItem(key),'a');
    assert.equal(win.localStorage.getItem('currentUserProfile'),'A');
    run('currentProfileId=null');notify();
    assert.equal(run('currentProfileId'),'a');
    run('applyProfile(allUserProfiles[1])');notify();
    assert.equal(win.localStorage.getItem(key),'b');
    assert.deepEqual(p.sessions,before);assert.equal(p.writes.length,0);
});

test('身份中断保留未结束场次的原题、半词和跟拼，重新核对后同编号只结算一次',async t=>{
    for(const mode of ['dictation','spelling','mcq','typing-words','correction']){
        const p=await selfCheckFixture(t),{run,el,drafts,pending,store,play}=p;
        const mc=mode==='mcq',correcting=mode==='correction',typing=mode==='typing-words';
        const id=correcting?await startListenQuiz(p,'spelling',[listenPair[0]]):await startListenQuiz(p,mode);
        const paper=structuredClone(drafts.get(id).paper);
        play();
        if(mc)chooseMc(p,'cat');
        else{
            p.type(correcting?'cta':'cat');
            if(!typing)el('check-button').click();
        }
        if(!correcting&&!typing)el(mc?'mc-next-button':'next-button').click();
        if(!mc)p.type(correcting?'ca':'ow');
        await turn();
        if(mode==='dictation'||mc)el(mc?'mc-back-to-menu-button':'back-to-menu-button').click();
        if(mode==='dictation'||mc)assert(el('quiz-leave').open);
        const gate=Promise.withResolvers(),save=store.save;
        store.save=async(...args)=>{await gate.promise;return save(...args)};
        await p.init('other');gate.resolve();await turn();await turn();
        assert.deepEqual([p.writes.length,pending.size,drafts.size,el('draft-list').childElementCount],[0,0,1,0],mode);
        assert(!el('quiz-leave').open);assert.equal(el('english-input').value,'');
        assert.deepEqual(p.sessions,p.old);
        const {summary,steps,paper:saved}=drafts.get(id);
        assert.deepEqual(saved,paper);assert.deepEqual(summary.owner,paper.owner);
        assert.deepEqual([summary.index,summary.answered,steps[0].input,steps[0].correcting,steps[1].wasCorrect],
            [correcting?0:1,1,mc?'':correcting?'ca':'ow',correcting,!correcting],mode);
        store.save=save;
        const q=await p.open(),old=structuredClone(q.sessions);
        await resumeListening(q);assert.equal(q.run('activeDraft.id'),id);
        if(mc){q.el('mc-speak-button').click();chooseMc(q,'owl')}
        else{
            assert.equal(q.el('english-input').value,steps[0].input);
            typeValue(q.el,q.win,correcting?'cat':'owl');
            if(!correcting&&!typing)q.el('check-button').click();
        }
        await q.run('showCompletionScreen()');await turn();
        assert.deepEqual(q.writes.map(w=>[w.profileId,w.totalWords,w.score]),[correcting?['a',1,0]:['a',2,2]],mode);
        assert.equal(q.sessions[0].id,id);assert.deepEqual(q.sessions.slice(1),old);
        assert.deepEqual([pending.size,drafts.size],[0,0]);
    }
});

test('身份中断区分已判完末题、未答的下一题和无法建立草稿的情况',async t=>{
    for(const state of ['last','rest','storage']){
        const {open,drafts,pending,store}=localDraftFixture(t);
        const p=await open(),old=structuredClone(p.sessions);
        if(state==='storage')store.save=async()=>{throw Error('模拟首次草稿写入失败')};
        const id=await startListenQuiz(p,'spelling',state==='last'?[listenPair[0]]:listenPair,false);
        typeValue(p.el,p.win,'cat');p.el('check-button').click();await turn();
        await p.init('other');await turn();await turn();
        assert.deepEqual(p.sessions,old);assert.equal(p.writes.length,0);
        if(state==='rest'){
            assert.deepEqual([drafts.get(id).summary.answered,pending.size],[1,0]);
            const q=await open();await resumeListening(q);
            assert.equal(q.run('words[0].wasCorrect'),true);q.el('next-button').click();
            assert.equal(q.run('currentWordIndex'),1);
        }else{
            assert.equal(drafts.size,0);assert.equal(pending.size,1);
            assert.deepEqual([pending.get(id).record.totalWords,pending.get(id).owner.userId],[1,'device']);
        }
    }
});

test('单词卡跨页归档暂停加载、播放和跟读，保留后同一张卡只在原档案结算',async t=>{
    for(const state of ['loading','listening','preview']){
        const p=await selfCheckFixture(t),{win,run,el,voice,mics,aborts,play,drafts,pending,open}=p;
        const gate=Promise.withResolvers(),preview=state==='preview';
        win.fetch=async(_,opts)=>{
            const {data}=JSON.parse(opts.body);
            if(data.word==='owl' && state==='loading')await gate.promise;
            return {ok:true,json:async()=>({success:true,data:{word:data.word}})};
        };
        if(preview)await startListenQuiz(p,'flashcard');
        else await run("launchReviewMode('flashcard',"+JSON.stringify(listenPair)+")");
        await turn();const [[id,{paper}]]=drafts;
        const next=el('flashcard-next-button');
        next.click();await turn();
        assert.equal(run('currentFlashcardIndex'),1);
        const audio=voice.played.at(-1);audio.onplaying();const late=audio.onended;
        if(state==='listening')late();
        archiveFromOtherTab(p);gate.resolve();late();await turn();await turn();
        assert(el('quiz-leave').open && el('flashcard-section').inert);
        assert.match(el('leave-title').textContent,/归档.*暂停/);
        assert(el('leave-continue').hidden && el('leave-finish').hidden);
        assert.equal(run('flashcardSpinner.style.display'),'none');
        assert.equal(el('flashcard-content').style.display,'none');
        for(const id of ['flashcard-next-button','flashcard-prev-button','flashcard-speak-button']){
            assert(el(id).disabled);
            el(id).dispatchEvent(new win.Event('click'));
        }
        el('flashcard-back-to-menu-button').click();el('flashcard-finish-menu-button').click();
        run('playCardWord(1,true);showFlashcard(2)');
        assert.equal(voice.played.length,2);assert.deepEqual(aborts,mics);
        assert.equal(mics.length,state==='listening'?1:0);
        assert.equal(run('currentFlashcardIndex'),1);
        await saveAndLeave(p);
        assert.deepEqual(p.sessions,p.old);assert.deepEqual([p.writes.length,pending.size,drafts.size],[0,0,1]);
        const saved=drafts.get(id);
        assert.equal(saved.summary.index,1);assert.deepEqual(saved.paper,paper);
        assert.equal(saved.steps.some(s=>s.card?.word==='owl'),state!=='loading');
        assert.equal(el('draft-list').childElementCount,0);
        const q=await open(),prior=structuredClone(q.sessions);
        q.run("wordMetadataCache.set('owl',{})");mockCloud(q.win,()=>({word:'owl'}));
        await resumeListening(q);
        assert.equal(q.run('activeDraft.id'),id);
        assert.equal(q.el('flashcard-word').textContent,'owl');
        assert.equal(q.el('flashcard-progress').textContent,'单词卡 2 / 2');
        q.el('flashcard-next-button').click();await turn();await turn();
        assert.deepEqual(q.writes.map(r=>[r.profileId,r.mode,r.totalWords,r.countsForAccuracy]),preview?[]:[['a','flashcard',2,false]]);
        assert.deepEqual(q.sessions.slice(q.writes.length),prior);
        if(!preview)assert.equal(q.sessions[0].id,id);
        assert.deepEqual([drafts.size,pending.size],[0,0]);
    }
});

test('单词卡归档后写入失败可重试，等待保留时身份变化不丢卡也不提前计分',async t=>{
    const p=await selfCheckFixture(t),{store,drafts,run,el,win,pending}=p;
    mockCloud(win,()=>({word:'cat'}));
    await run("launchReviewMode('flashcard',[{english:'cat',chinese:'猫'}])");await turn();
    const [id]=drafts.keys(),save=store.save;
    store.save=async()=>{throw Error('模拟设备写入失败')};
    archiveFromOtherTab(p);await turn();await saveAndLeave(p);
    assert(el('quiz-leave').open);assert.match(el('leave-status').textContent,/未能保存/);
    assert(!el('leave-keep').disabled && el('leave-finish').hidden);
    const gate=Promise.withResolvers();
    store.save=async(...args)=>{await gate.promise;return save(...args)};
    el('leave-keep').click();await p.init('other');gate.resolve();await turn();await turn();
    assert(!el('quiz-leave').open);assert.equal(el('draft-list').childElementCount,0);
    assert.deepEqual([p.writes.length,drafts.size,pending.size],[0,1,0]);
    assert.equal(drafts.get(id).steps[1].card.word,'cat');
    assert.deepEqual(p.sessions,p.old);
});

test('复习卡未显示时按钮、连续点击和直接事件都不能越过当前卡，基础内容显示后才可结算',async t=>{
    const p=await selfCheckFixture(t),{win,run,el,voice,drafts,pending}=p;
    const gate=Promise.withResolvers(),last=Promise.withResolvers();
    win.fetch=async(_,options)=>{
        const {data}=JSON.parse(options.body);
        await (data.word==='cat'?gate:last).promise;
        return {ok:true,json:async()=>({success:true,data:null})};
    };
    await run("launchReviewMode('flashcard',"+JSON.stringify(listenPair)+")");
    const [id]=drafts.keys(),next=el('flashcard-next-button');
    for(const [i,wait] of [gate,last].entries()){
        assert.equal(voice.played.length,i+1);
        assert.equal(el('flashcard-content').style.display,'none');
        assert(next.disabled);
        next.click();next.dispatchEvent(new win.Event('click'));await turn();
        assert.equal(run('currentFlashcardIndex'),i);assert.equal(p.writes.length,0);
        assert.equal(drafts.get(id).summary.index,i);
        assert.equal(drafts.get(id).steps.length,i+1);
        wait.resolve();await turn();await turn();
        assert(!next.disabled);
        assert.equal(el('flashcard-content').style.display,'block');
        assert.equal(el('flashcard-chinese').textContent,listenPair[i].chinese);
        next.click();next.click();await turn();
    }
    assert.deepEqual(p.writes.map(r=>[r.score,r.totalWords,r.countsForAccuracy]),[[2,2,false]]);
    assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),p.old);
    assert.deepEqual([drafts.size,pending.size],[0,0]);
});

test('旧复习卡保留原页和已显示内容，完成前补看旧版跳过的卡片',async t=>{
    const p=await selfCheckFixture(t),{win,run,el,drafts,pending}=p;
    mockCloud(win,(_,data)=>({word:data.word}));
    await run("launchReviewMode('flashcard',"+JSON.stringify(listenPair)+")");await turn();
    el('flashcard-next-button').click();await turn();
    const [id]=drafts.keys();
    await run('closeDraft(takeDraft(),false)');
    const saved=drafts.get(id),original=structuredClone(saved.paper);
    saved.steps=saved.steps.filter(s=>s.card?.word!=='cat');
    assert.equal(saved.steps.length,2);
    const q=await p.open(),prior=structuredClone(q.sessions);
    q.run("wordMetadataCache.set('cat',{})");
    const requests=mockCloud(q.win,()=>({word:'cat'}));
    await resumeListening(q);
    assert.equal(q.el('flashcard-word').textContent,'owl');
    const next=q.el('flashcard-next-button');
    next.click();await turn();
    assert.equal(q.writes.length,0);assert.equal(q.el('flashcard-word').textContent,'cat');
    assert.deepEqual(drafts.get(id).paper,original);
    next.click();assert.equal(q.el('flashcard-word').textContent,'owl');
    next.click();await turn();await turn();
    assert.deepEqual(requests.map(r=>r.data.word),['cat']);
    assert.deepEqual([q.writes.length,q.sessions[0].id,q.writes[0].totalWords,drafts.size,pending.size],[1,id,2,0,0]);
    assert.deepEqual(q.sessions.slice(1),prior);
});

test('判分后聚焦再读一次按回车只重播，长按和选词不跳题，末题仍需明确结束',async t=>{
    for(const mode of ['dictation','spelling']){
        const p=await selfCheckFixture(t),{el,run,play,voice,drafts,pending,writes}=p;
        const id=await startListenQuiz(p,mode);
        const replay=el('speak-again-button'),next=el('next-button');
        for(const [i,w] of listenPair.entries()){
            play();p.type(w.english);el('check-button').click();await turn();
            assert.equal(next.style.display,'block');
            const saved=structuredClone(drafts.get(id)),count=voice.played.length;
            replay.focus();
            // jsdom 不触发原生按钮点击，核对 keydown 后手工模拟一次。
            assert.equal(quizKey(p,'keydown',{},replay),true);
            replay.click();play();
            assert.equal(quizKey(p,'keydown',{repeat:true},replay),false);
            assert.equal(quizKey(p,'keydown',{repeat:true},next),false);
            quizKey(p,'keyup',{},replay);
            assert.equal(quizKey(p,'keydown',{isComposing:true},replay),false);
            assert.equal(quizKey(p,'keydown',{keyCode:229},replay),false);
            if(mode==='dictation')assert.equal(quizKey(p,'keydown',{},el('dictation-mode-toggle-btn')),true);
            await turn();
            assert.equal(voice.played.length,count+1);
            assert.equal(run('currentWordIndex'),i);assert.deepEqual(drafts.get(id),saved);
            assert.deepEqual([writes.length,pending.size],[0,0]);assert.deepEqual(p.sessions,p.old);
            next.focus();assert.equal(quizKey(p,'keydown',{},next),false);
        }
        await turn();await turn();
        assert.deepEqual(writes.map(w=>[w.score,w.totalWords]),[[2,2]]);
        assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),p.old);
        assert.deepEqual([drafts.size,pending.size],[0,0]);
    }
});

test('自检展示实际命中候选及其置信度，判分前不剧透，续练与成绩中没有识别文本',async t=>{
    const p=await selfCheckFixture(t),{run,el,play,mics,writes,drafts}=p;
    const id=await startListenQuiz(p,'dictation');
    const badge=el('pronunciation-feedback');
    for(const [i,w] of listenPair.entries()){
        play();const mic=mics.at(-1);
        mic.onresult({results:[[null,{}, {transcript:'  '}]]});
        assert.equal(run('pronunciationResult'),null);
        const hit={transcript:' '+w.english.toUpperCase()+' ',confidence:i===0?.56:0};
        const options=[{transcript:'dog',confidence:.98},hit];
        if(i)options.unshift({transcript:'',confidence:.99});
        mic.onresult({results:[options]});mic.onend();
        assert.equal(run('pronunciationResult.spoken'),w.english);
        assert.equal(run('pronunciationResult.confidence'),hit.confidence);
        assert.equal(run('pronunciationResult.similarity'),1);
        assert.equal(badge.textContent.trim(),'发音正确');
        p.type(w.english);el('check-button').click();await turn();
        assert.equal(badge.textContent.trim(),'发音正确: '+w.english);
        assert.doesNotMatch(JSON.stringify(drafts.get(id)),/dog|"(confidence|spoken|pronunciation)"/);
        el('next-button').click();
    }
    await turn();await turn();
    assert.doesNotMatch(JSON.stringify(writes),/dog|"(confidence|spoken|pronunciation)"/);
    assert.deepEqual(writes.map(w=>[w.score,w.totalWords]),[[2,2]]);
    assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),p.old);
});

test('单词卡候选命中实际播放的读法，全部未命中时保留首个有效候选和缺失置信度',async t=>{
    const p=await selfCheckFixture(t),{run,el,mics,play,win}=p;
    mockCloud(win,()=>({word:'R&D'}));run("wordMetadataCache.set('r&d',{})");
    await startListenQuiz(p,'flashcard',[{english:'R&D',chinese:'研发'}]);
    await turn();play();const badge=el('flashcard-pronunciation-feedback');
    const old=mics[0];
    old.onresult({results:[[{transcript:'dog',confidence:.99},{transcript:'R and D',confidence:.48}]]});old.onend();
    assert.equal(badge.textContent.trim(),'发音正确: r and d');
    assert.equal(run('pronunciationResult.confidence'),.48);
    el('flashcard-speak-button').click();play();
    old.onresult({results:[[{transcript:'R&D',confidence:.9}]]});
    assert.equal(run('pronunciationResult'),null);
    mics[1].onresult({results:[[{transcript:''},{transcript:'dog'},{transcript:'cat',confidence:.8}]]});mics[1].onend();
    assert.equal(run('pronunciationResult.matched'),false);
    assert.equal(run('pronunciationResult.confidence'),null);
    assert.equal(badge.textContent.trim(),'发音待改进: dog');
    assert.deepEqual(p.sessions,p.old);assert.equal(p.writes.length,0);
});

const spaceVoiceFields=['autoSpeak'];
const voiceChoiceBoxes=el=>[el('auto-speak-checkbox')];
const voiceChoices=el=>voiceChoiceBoxes(el).map(box=>box.checked);

test('本机发音选项立即保存，按身份恢复，切换学员、英式口音和刷新不会重启自检',async t=>{
    const p=app(t),{win,run,el,sessions}=p,old=structuredClone(sessions);
    win.localStorage.setItem('voice.local.googleTts:device','false');
    win.localStorage.setItem('voice.local.merriamWebsterTts:device','true');
    await p.init();assert.deepEqual(voiceChoices(el),[true]);
    for(const box of voiceChoiceBoxes(el))box.click();
    const expected=[false];
    const values=spaceVoiceFields.map(field=>win.localStorage.getItem('voice.local.'+field+':device'));
    assert.deepEqual(values,expected.map(String));
    el('voice-uk').click();assert.equal(el('merriam-webster-tts-checkbox'),null);
    run('applyProfile(allUserProfiles[1])');
    assert.deepEqual(voiceChoices(el),expected);
    assert.deepEqual(Array.from(run('voiceSources()')),['youdao']);
    await p.init('another');assert.deepEqual(voiceChoices(el),[true]);
    await p.init('device');assert.deepEqual(voiceChoices(el),expected);
    el('voice-us').click();assert.deepEqual(Array.from(run('voiceSources()')),['youdao']);
    assert.equal(win.localStorage.getItem('voice.local.googleTts:device'),'false');
    assert.equal(win.localStorage.getItem('voice.local.merriamWebsterTts:device'),'true');
    const q=app(t);
    for(const key of Object.keys(win.localStorage))q.win.localStorage.setItem(key,win.localStorage.getItem(key));
    await q.init();assert.deepEqual(voiceChoices(q.el),expected);
    assert(!q.el('pronunciation-check-checkbox').checked);assert(!q.run('autoSpeakEnabled'));
    assert.deepEqual(sessions,old);assert.equal(p.writes.length+q.writes.length,0);
});

test('本机发音选择与共享偏好隔离，晚到快照不覆盖待存选择，撤权后恢复本机且不写旧空间',async t=>{
    const {win,run,el,init,listeners,base,sessions}=app(t),old=structuredClone(sessions),saved=[];
    mockCloud(win,()=>({status:'ok'}));
    win.setDoc=async(path,data,options)=>saved.push([path,structuredClone(data),options.merge]);
    await init();for(const box of voiceChoiceBoxes(el))box.click();
    const personal=voiceChoices(el);assert.deepEqual(personal,[false]);
    await run("connectSpace('family',{merge:false})");
    const path=base.replace('/device','/family')+'/settings/preferences';
    const remote=listeners.get(path);
    const update=data=>remote({exists:()=>true,data:()=>data});
    assert.deepEqual(voiceChoices(el),[true]);
    update({autoSpeak:true,googleTts:false,merriamWebsterTts:false,pronunciationCheck:true});
    assert.deepEqual(voiceChoices(el),[true]);
    assert(!el('pronunciation-check-checkbox').checked);
    el('auto-speak-checkbox').click();
    update({autoSpeak:true,googleTts:false,merriamWebsterTts:true});
    assert.deepEqual(voiceChoices(el),[false]);
    await run('saveSettingsToFirestore()');
    assert.equal(saved.length,1);assert.equal(saved[0][0],path);assert(saved[0][2]);
    assert.deepEqual(Object.keys(saved[0][1]).sort(),['autoSpeak','updatedAt']);
    assert.equal(saved[0][1].autoSpeak,false);
    assert(!Object.hasOwn(saved[0][1],'pronunciationCheck'));
    el('auto-speak-checkbox').click();await run('leaveSharedSpace(true)');
    update({autoSpeak:true,googleTts:true,merriamWebsterTts:false});
    assert.deepEqual(voiceChoices(el),personal);assert(!run('autoSpeakEnabled'));
    assert.equal(run('Object.keys(sharedSettingEdits).length'),0);
    await run('saveSettingsToFirestore()');assert.equal(saved.length,1);
    assert.deepEqual(sessions,old);
});

test('发音选择存储损坏按原默认值恢复，写入失败给出提示且不动其他本机内容',async t=>{
    const {win,el,init,sessions,writes,run}=app(t),old=structuredClone(sessions);
    for(const field of spaceVoiceFields)win.localStorage.setItem('voice.local.'+field+':device','invalid');
    await init();assert.deepEqual(voiceChoices(el),[true]);
    const proto=win.Storage.prototype;
    const before=Object.fromEntries(Object.entries(win.localStorage));
    proto.setItem=()=>{throw new win.DOMException('quota','QuotaExceededError')};
    for(const box of voiceChoiceBoxes(el)){
        box.click();
        assert.match(el('voice-warning').textContent,/未能记住/);
    }
    assert.deepEqual(voiceChoices(el),[false]);assert(!run('autoSpeakEnabled'));
    assert.deepEqual(Object.fromEntries(Object.entries(win.localStorage)),before);
    assert.equal(writes.length,0);assert.deepEqual(sessions,old);
});

async function startSentencePair(p){
    mockCloud(p.win,(action,data)=>{
        assert.equal(action,'generateSentences');
        return data.words.map(w=>({word:w.english,chinese:w.chinese,
            sentence:'I see an __.',distractors:['river','garden','winter']}));
    });
    return startListenQuiz(p,'sentence-blank');
}
const pickSentence=(page,word)=>[...page.el('sb-options-container').children].find(b=>b.textContent===word).click();

function giveAnswer(p,mode,word){
    if(mode==='mcq')return chooseMc(p,word);
    if(mode==='sentence')return pickSentence(p,word);
    typeValue(p.el,p.win,word);
    if(mode!=='typing-words')p.el('check-button').click();
}

for(const [mode,prefix] of [['spelling',''],['dictation',''],['typing-words',''],['mcq','mc-'],['sentence','sb-']]){
    test(mode+' 答对先保留反馈一秒，前后台与暂停不跳题，最后一题按原编号只结算一次',async t=>{
        const {open,drafts}=localDraftFixture(t);
        const p=await open(),{el,run,win}=p,prior=structuredClone(p.sessions);
        run("typingWordsRepetitionCount=1;wordMetadataCache.set('cat',{});wordMetadataCache.set('owl',{})");
        const id=mode==='sentence'?await startSentencePair(p):await startListenQuiz(p,mode);
        const timer=feedbackTimer(win);
        const index=()=>run('draftPosition(activeDraft.kind)');
        giveAnswer(p,mode,'cat');
        const stale=timer.current();
        await turn();
        assert.equal(index(),0);
        assert(el(prefix+'feedback').classList.contains('correct'));
        assert.equal(drafts.get(id).summary.answered,1);
        assert.equal(drafts.get(id).steps[1].wasCorrect,true);
        assert.deepEqual(p.sessions,prior);
        setVisibility(win,true);timer.empty();stale();
        win.dispatchEvent(new win.Event('pagehide'));
        setVisibility(win,false);timer.empty();
        win.dispatchEvent(new win.Event('pageshow'));
        setVisibility(win,false);
        stale();assert.equal(index(),0);
        const beforePause=timer.current();
        if(mode==='typing-words'){
            assert.equal(run('typingStartedAt'),null);
            el('typing-pause').click();assert(!el('typing-break').hidden);
            timer.empty();beforePause();assert.equal(index(),0);
            el('typing-resume').click();assert.equal(run('typingStartedAt'),null);
        }else{
            el(prefix+'back-to-menu-button').click();assert(el('quiz-leave').open);
            timer.empty();beforePause();assert.equal(index(),0);
            el('leave-continue').click();
        }
        beforePause();assert.equal(index(),0);
        timer.fire();assert.equal(index(),1);
        await turn();assert.deepEqual(p.sessions,prior);
        assert.equal(drafts.get(id).summary.index,1);
        giveAnswer(p,mode,'owl');
        assert(el(prefix+'feedback').classList.contains('correct'));
        const last=timer.current();
        assert.equal(p.writes.length,0);
        timer.fire();last();await turn();await turn();
        assert.deepEqual(p.writes.map(r=>[r.score,r.totalWords,Array.from(r.sessionWords,w=>w.english)]),[[2,2,['cat','owl']]]);
        assert.equal(p.sessions[0].id,id);
        assert.deepEqual(p.sessions.slice(1),prior);
        assert.equal(drafts.size,0);timer.empty();
    });
}

test('答错保留解析，跳过跟拼不倒计时，完成跟拼后自动继续且保留首次判错',async t=>{
    for(const [mode,prefix] of [['spelling',''],['dictation',''],['mcq','mc-'],['sentence','sb-']]){
        const {open}=localDraftFixture(t);
        const p=await open(),{el,win}=p;
        if(mode==='sentence')await startSentencePair(p);else await startListenQuiz(p,mode);
        const timer=feedbackTimer(win);
        giveAnswer(p,mode,'river');timer.empty();
        assert(el(prefix+'feedback').classList.contains('incorrect'));
        if(mode==='dictation'){
            typeValue(el,win,'cat');
            timer.fire();
        }else{
            if(mode==='spelling')el('correction-skip-link').click();
            timer.empty();el(prefix+'next-button').click();
        }
        assert.equal(p.run('draftPosition(activeDraft.kind)'),1);
        giveAnswer(p,mode,'owl');
        const last=timer.current();
        el(prefix+'next-button').click();last();timer.empty();
        await turn();await turn();
        assert.deepEqual(p.writes.map(r=>[r.score,Array.from(r.sessionWords,w=>w.wasCorrect)]),[[1,[false,true]]]);
    }
});

test('手动提前下一题、重听、跨场次恢复反馈均不会让旧倒计时跳题或提交草稿',async t=>{
    const {open,drafts}=localDraftFixture(t);
    const p=await open(),{el,win}=p;
    const id=await startListenQuiz(p,'spelling',listenPair,false);
    const timer=feedbackTimer(win);
    giveAnswer(p,'spelling','cat');
    const old=timer.current();
    let ended;
    win.HTMLMediaElement.prototype.play=async function(){this.onplaying?.();ended=this.onended};
    el('speak-again-button').click();timer.empty();old();
    assert.equal(p.run('currentWordIndex'),0);ended();
    const replay=timer.current();
    el('back-to-menu-button').click();await saveAndLeave(p);timer.empty();
    assert.equal(drafts.get(id).summary.answered,1);
    await resumeListening(p);replay();timer.empty();
    assert.equal(p.run('currentWordIndex'),0);
    assert.equal(p.run('activeDraft.id'),id);
    el('next-button').click();
    giveAnswer(p,'spelling','owl');old();replay();
    assert.equal(p.writes.length,0);timer.fire();await turn();await turn();
    assert.equal(p.writes.length,0);ended();await turn();await turn();
    assert.equal(p.sessions[0].id,id);
    assert.deepEqual(p.writes.map(r=>r.score),[2]);
});

test('句子填空首题、判分反馈和空白下一题可暂存，原题原选项只按原编号结算一次',async t=>{
    const {open,drafts,pending}=localDraftFixture(t);
    const p=await open(),old=structuredClone(p.sessions),id=await startSentencePair(p);
    const paper=structuredClone(drafts.get(id).paper);
    p.el('sb-back-to-menu-button').click();assert(p.el('quiz-leave').open);
    assert.match(p.el('leave-finish').textContent,/放弃本次练习/);
    await saveAndLeave(p);
    const q=await open(),priorQ=structuredClone(q.sessions);await resumeListening(q);pickSentence(q,'river');
    q.el('sb-back-to-menu-button').click();
    assert(q.el('sb-quiz-section').inert);assert.match(q.el('leave-finish').textContent,/只结算已答/);
    q.el('sb-next-button').click();assert.equal(q.run('sbCurrentIndex'),0);
    await saveAndLeave(q);assert.equal(drafts.get(id).summary.answered,1);
    const r=await open(),priorR=structuredClone(r.sessions);await resumeListening(r);
    assert.equal(r.el('sb-options-container').querySelector('.wrong-answer').textContent,'river');
    r.el('sb-next-button').click();r.el('sb-back-to-menu-button').click();pickSentence(r,'owl');
    assert.equal(r.run('sbQuizData[1].wasCorrect'),null);
    r.el('leave-continue').click();
    assert(!r.el('sb-quiz-section').inert);
    assert.equal(r.win.document.activeElement,r.el('sb-options-container').firstElementChild);
    r.el('sb-back-to-menu-button').click();await saveAndLeave(r);
    const saved=drafts.get(id);assert.deepEqual(saved.paper,paper);
    assert.deepEqual([saved.summary.index,saved.summary.answered,pending.size],[1,1,0]);
    for(const [page,prior] of [[p,old],[q,priorQ],[r,priorR]]){
        assert.deepEqual(page.sessions,prior);assert.equal(page.writes.length,0);
    }
    const f=await open(),priorF=structuredClone(f.sessions);await resumeListening(f);
    assert.equal(f.run('activeDraft.id'),id);
    assert.deepEqual([...f.el('sb-options-container').children].map(b=>b.textContent),Array.from(paper.questions[1].options));
    pickSentence(f,'owl');f.el('sb-back-to-menu-button').click();assert(f.el('quiz-leave').open);
    f.el('leave-continue').click();f.el('sb-next-button').click();f.el('sb-next-button').click();
    await turn();await turn();
    assert.deepEqual(f.writes.map(w=>[w.mode,w.score,w.totalWords]),[['sentence-blank',1,2]]);
    assert.equal(f.sessions[0].id,id);assert.deepEqual(f.sessions.slice(1),priorF);
    assert.deepEqual([drafts.size,pending.size],[0,0]);
});

test('句子填空暂存失败留在原题，主动结束遇到断网后只补存已答部分一次',async t=>{
    const {open,drafts,pending,store}=localDraftFixture(t),p=await open();
    const old=structuredClone(p.sessions),id=await startSentencePair(p);
    pickSentence(p,'cat');p.el('sb-next-button').click();await turn();
    const save=store.save;
    store.save=async()=>{throw Error('本机存储空间不足')};
    p.el('sb-back-to-menu-button').click();await saveAndLeave(p);
    assert(p.el('quiz-leave').open);assert.match(p.el('leave-status').textContent,/重试/);
    assert.equal(p.run('activeDraft.id'),id);assert.deepEqual(p.sessions,old);
    store.save=save;
    const put=p.win.setDoc;p.win.setDoc=async()=>{throw Error('模拟断网')};
    await p.el('leave-finish').onclick();await turn();
    assert.equal(pending.get(id).record.totalWords,1);assert.deepEqual(p.sessions,old);
    p.win.setDoc=put;
    await p.el('retry-practice').onclick();await turn();
    assert.deepEqual(p.writes.map(w=>[w.score,w.totalWords]),[[1,1]]);
    assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),old);
    assert.deepEqual([drafts.size,pending.size],[0,0]);
});

test('句子填空返回选择中跨页归档，暂停作答并只为原学员保留原题',async t=>{
    const {open,drafts,pending}=localDraftFixture(t),p=await open();
    const id=await startSentencePair(p);
    pickSentence(p,'cat');p.el('sb-next-button').click();p.el('sb-back-to-menu-button').click();
    archiveFromOtherTab(p);
    assert(p.el('leave-continue').hidden && p.el('leave-finish').hidden);
    pickSentence(p,'owl');p.el('leave-finish').click();await saveAndLeave(p);
    assert.equal(drafts.get(id).summary.answered,1);
    assert.equal(p.el('draft-list').childElementCount,0);
    assert.deepEqual([p.writes.length,pending.size],[0,0]);
    const q=await open();await resumeListening(q);
    assert.equal(q.run('activeDraft.id'),id);assert.equal(q.run('sbCurrentIndex'),1);
    pickSentence(q,'owl');q.el('sb-next-button').click();await turn();await turn();
    assert.deepEqual(q.writes.map(w=>[w.profileId,w.score,w.totalWords]),[['a',2,2]]);
    assert.equal(q.sessions[0].id,id);
});

test('单词卡预习和复习返回先停止跟读，继续与暂存不跳卡，恢复后仅完整复习入账',async t=>{
    for(const review of [false,true]){
        const p=await selfCheckFixture(t),{run,win,el,voice,mics,aborts,drafts,open,pending}=p;
        mockCloud(win,(_,data)=>({word:data.word}));
        if(review)await run("launchReviewMode('flashcard',"+JSON.stringify(listenPair)+")");
        else await startListenQuiz(p,'flashcard');
        await turn();
        const [[id,{paper}]]=drafts;
        const next=el('flashcard-next-button'),back=el('flashcard-back-to-menu-button');
        next.click();await turn();p.play();assert.equal(mics.length,1);
        back.click();
        assert(el('quiz-leave').open && el('flashcard-section').inert);
        assert.match(el('leave-status').textContent,/第 2 张/);assert.match(el('leave-finish').textContent,/放弃本次翻卡/);
        assert.deepEqual(aborts,mics);
        p.say(mics[0],'owl');mics[0].onend();
        for(const id of ['flashcard-next-button','flashcard-prev-button','flashcard-speak-button',
            'flashcard-finish-practice-button','flashcard-finish-menu-button'])el(id).click();
        assert.equal(run('pronunciationResult'),null);assert.equal(run('currentFlashcardIndex'),1);
        assert.equal(voice.played.length,2);
        el('quiz-leave').dispatchEvent(new win.Event('cancel',{cancelable:true}));
        assert(!el('quiz-leave').open && !el('flashcard-section').inert);
        assert.equal(win.document.activeElement.id,'flashcard-speak-button');assert.equal(mics.length,1);
        back.click();await saveAndLeave(p);
        assert.deepEqual([p.writes.length,pending.size,drafts.size],[0,0,1]);
        assert.deepEqual(p.sessions,p.old);assert.equal(drafts.get(id).summary.index,1);assert.deepEqual(drafts.get(id).paper,paper);
        const q=await open(),old=structuredClone(q.sessions);
        const calls=mockCloud(q.win,()=>({}));await resumeListening(q);
        assert.equal(q.run('activeDraft.id'),id);assert.equal(q.el('flashcard-word').textContent,'owl');
        assert.equal(calls.length,0);
        q.el('flashcard-next-button').click();await turn();await turn();
        assert.deepEqual(q.writes.map(w=>[w.mode,w.totalWords,w.countsForAccuracy]),review?[['flashcard',2,false]]:[]);
        if(review)assert.equal(q.sessions[0].id,id);
        assert.deepEqual(q.sessions.slice(q.writes.length),old);assert.deepEqual([drafts.size,pending.size],[0,0]);
        q.el('flashcard-finish-menu-button').click();assert(!q.el('quiz-leave').open);
        assert.equal(q.el('setup-section').style.display,'flex');
    }
});

test('单词卡加载中暂存失败可重试，迟到的例句和播完事件不污染原草稿及下一场',async t=>{
    const p=await selfCheckFixture(t),{run,el,win,drafts,pending,voice,store,mics}=p;
    const gate=Promise.withResolvers();
    win.fetch=async(_,opts)=>{
        const {data}=JSON.parse(opts.body);
        if(data.word==='owl')await gate.promise;
        return {ok:true,json:async()=>({success:true,data:{word:data.word,englishSentence:'Late reply'}})};
    };
    await run("launchReviewMode('flashcard',"+JSON.stringify(listenPair)+")");await turn();
    const id=run('activeDraft.id');
    el('flashcard-next-button').click();await turn();
    const audio=voice.played.at(-1);audio.onplaying();const late=audio.onended;
    const put=store.save;store.save=async()=>{throw Error('模拟空间不足')};
    el('flashcard-back-to-menu-button').click();await saveAndLeave(p);
    assert(el('quiz-leave').open);assert.match(el('leave-status').textContent,/重试/);
    assert.equal(run('currentFlashcardIndex'),1);assert.equal(run('activeDraft.id'),id);
    store.save=put;await saveAndLeave(p);
    const original=structuredClone(drafts.get(id));assert.equal(original.summary.index,1);
    assert(!original.steps.some(s=>s.card?.word==='owl'));
    const other=await startListenQuiz(p,'flashcard',[listenPair[0]]);await turn();
    gate.resolve();late();await turn();await turn();
    assert.equal(el('flashcard-word').textContent,'cat');assert.equal(mics.length,0);
    assert.notEqual(id,other);assert.deepEqual(drafts.get(id),original);
    el('flashcard-back-to-menu-button').click();el('leave-finish').click();await turn();
    assert.deepEqual([...drafts.keys()],[id]);assert.deepEqual(p.sessions,p.old);
    assert.deepEqual([p.writes.length,pending.size],[0,0]);
});

async function sharedSettingsPage(t,buffer=null){
    const p=app(t,'family'),{win,run,init,listeners,base,sessions}=p;
    if(buffer)win.sessionStorage.setItem(settingBufferKey,JSON.stringify(buffer));
    const sound=voiceFixture(),updates=[],old=structuredClone(sessions);
    win.Audio=sound.view.Audio;
    mockCloud(win,(_,data)=>({status:'ok',word:data.word}));
    win.setDoc=async(path,patch,options)=>updates.push({path,patch:structuredClone(patch),merge:options.merge});
    await init();
    run("typingWordsRepetitionCount=1;typingPrefs.read='each';wordMetadataCache.set('cat',{});wordMetadataCache.set('owl',{})");
    const path=base.replace('/device','/family')+'/settings/preferences';
    const receive=listeners.get(path);
    const send=(data,metadata={})=>receive({exists:()=>data!==null,data:()=>data,metadata});
    const flush=()=>run('saveSettingsToFirestore()');
    return {...p,sound,updates,old,path,send,flush};
}

test('共享设置仅有缓存或待确认写入时各题型不自动播放或预载，确认前允许手动听音',async t=>{
    const manual={dictation:'speak-again-button',spelling:'speak-again-button','typing-words':'speak-again-button',
        flashcard:'flashcard-speak-button',mcq:'mc-speak-button'};
    for(const [mode,button] of Object.entries(manual)){
        const p=await sharedSettingsPage(t),{run,el,sound,send}=p;
        send({autoSpeak:true},{fromCache:true});
        send({autoSpeak:true},{hasPendingWrites:true});
        assert(!run('sharedSettingsReady'));assert.deepEqual(Array.from(run('voiceSources()')),['youdao']);
        await startListenQuiz(p,mode);await turn();
        assert.equal(sound.played.length,0,mode);assert.equal(sound.clips.length,0,mode);
        if(mode==='dictation')assert(el('check-button').disabled);
        if(mode==='mcq')assert([...el('mc-options-container').children].every(b=>b.disabled));
        el(button).click();assert.equal(sound.played.length,1,mode);playToEnd(sound.played[0]);
        if(mode==='dictation')assert(!el('check-button').disabled);
        if(mode==='mcq')assert([...el('mc-options-container').children].every(b=>!b.disabled));
        send({autoSpeak:false,googleTts:false});await turn();
        assert.equal(sound.played.length,1);assert.equal(sound.clips.length,1);
        assert.deepEqual([p.updates.length,p.writes.length],[0,0]);assert.deepEqual(p.sessions,p.old);
    }
});

test('服务端确认没有共享设置才使用默认值，重新配对不沿用旧空间就绪状态',async t=>{
    const p=await sharedSettingsPage(t),{run,el,sound,send,listeners,base}=p;
    send(null,{fromCache:true});assert(!run('sharedSettingsReady'));
    send(null,{fromCache:false});assert(run('sharedSettingsReady'));
    await startListenQuiz(p,'spelling');assert.equal(sound.played.length,1);
    assert.equal(sound.clips.length,2);
    run('goBackToMainMenu()');await run("connectSpace('second',{merge:false})");
    el('message-dialog-close-button').click();assert(!run('sharedSettingsReady'));
    send({autoSpeak:true});assert(!run('sharedSettingsReady'));
    await startListenQuiz(p,'spelling');assert.equal(sound.played.length,1);assert.equal(sound.clips.length,2);
    listeners.get(base.replace('/device','/second')+'/settings/preferences')({exists:()=>true,data:()=>({autoSpeak:false})});
    assert(run('sharedSettingsReady'));assert(!el('auto-speak-checkbox').checked);
    assert.equal(p.updates.length,0);assert.deepEqual(p.sessions,p.old);
});

test('共享设置按字段合并，延迟快照保留手动选择，切换学员不回写未编辑的偏好',async t=>{
    const p=await sharedSettingsPage(t),{el,send,updates,flush,run,path}=p;
    const fields={autoSpeak:'auto-speak-checkbox',soundEffects:'sound-effects-checkbox',
        listeningDictationDefault:'listening-dictation-default-checkbox',showExampleSentence:'show-example-sentence-checkbox'};
    for(const [field,id] of Object.entries(fields)){
        const prior=Object.fromEntries(Object.entries(fields).map(([k,box])=>[k,el(box).checked]));
        el(id).click();send(prior);
        assert.equal(el(id).checked,!prior[field]);
        await flush();
        const last=updates.at(-1);
        assert.equal(last.path,path);assert(last.merge);
        assert.deepEqual(Object.keys(last.patch).sort(),[field,'updatedAt'].sort());
        assert.equal(last.patch[field],!prior[field]);
    }
    run("applyProfile({id:'b',name:'B'})");await flush();
    assert.equal(updates.length,Object.keys(fields).length);
    el('show-example-sentence-checkbox').click();el('auto-speak-checkbox').click();
    await run('leaveSharedSpace(true)');send({autoSpeak:false});await flush();
    assert.equal(updates.length,Object.keys(fields).length);assert(run('sharedSettingsReady'));
    assert.deepEqual(p.sessions,p.old);assert.equal(p.writes.length,0);
});

const settingBufferKey='vocab.pendingSettings.v1';
const readSettingBuffer=win=>JSON.parse(win.sessionStorage.getItem(settingBufferKey));

test('共享偏好拒写后提示重试，刷新仅保留本空间的手动选择，成功再清理',async t=>{
    const p=await sharedSettingsPage(t),{el,win,send,flush}=p;
    send({autoSpeak:true,googleTts:true});
    const failed=[],errors=[];
    win.console.error=(...args)=>errors.push(args.map(String));
    win.setDoc=async(path,patch)=>{failed.push({path,patch});throw Error('测试拒写')};
    el('auto-speak-checkbox').click();
    assert(!el('settings-save-notice').hidden);assert(el('retry-settings').hidden);
    await turn();
    assert.equal(failed.length,1);assert.deepEqual(errors,[['Save settings error:','Error: 测试拒写']]);
    assert.match(el('settings-save-notice').textContent,/未保存/);
    assert(!el('retry-settings').hidden);assert(el('settings-gear-button').classList.contains('unsaved'));
    const saved=readSettingBuffer(win);assert.equal(saved.failed,true);assert.deepEqual(saved.edits,{autoSpeak:false});
    const q=await sharedSettingsPage(t,saved);q.send({autoSpeak:true,googleTts:false},{fromCache:true});
    await turn();assert.equal(q.updates.length,0);assert(!q.run('sharedSettingsReady'));
    q.send({autoSpeak:true,googleTts:false});await turn();
    assert.equal(q.updates.length,0);assert.deepEqual(voiceChoices(q.el),[false]);
    assert(!q.el('retry-settings').hidden);
    q.el('retry-settings').click();q.el('retry-settings').click();await turn();
    assert.equal(q.updates.length,1);assert.equal(q.updates[0].path,p.path);assert(q.updates[0].merge);
    assert.deepEqual(Object.keys(q.updates[0].patch).sort(),['autoSpeak','updatedAt']);
    assert.equal(q.updates[0].patch.autoSpeak,false);
    assert(q.el('settings-save-notice').hidden);assert(!q.el('settings-gear-button').classList.contains('unsaved'));
    assert.equal(readSettingBuffer(q.win),null);
    await p.run('leaveSharedSpace(true)');await flush();assert.equal(failed.length,1);
    assert.equal(readSettingBuffer(win),null);assert(el('retry-settings').hidden);
    for(const page of [p,q]){assert.deepEqual(page.sessions,page.old);assert.equal(page.writes.length,0)}
});

test('共享设置在途连续修改按最新值提交，撤权后迟到的写入回执不补写或清空新空间',async t=>{
    const p=await sharedSettingsPage(t),{el,win,send,run,old,writes}=p;
    send({soundEffects:true,autoSpeak:true});
    const calls=[],releases=[];
    win.setDoc=(path,patch)=>new Promise(resolve=>{calls.push({path,patch});releases.push(resolve)});
    el('sound-effects-checkbox').click();await turn();assert.equal(calls.length,1);
    el('sound-effects-checkbox').click();el('auto-speak-checkbox').click();await turn();
    assert.deepEqual(readSettingBuffer(win).edits,{autoSpeak:false,soundEffects:true});
    assert.equal(calls.length,1);releases[0]();await turn();
    assert.deepEqual(calls.map(c=>[c.path,c.patch.soundEffects,c.patch.autoSpeak]),[[p.path,false,undefined],[p.path,true,false]]);
    el('auto-speak-checkbox').click();await run('leaveSharedSpace(true)');
    assert.equal(readSettingBuffer(win),null);
    await run("connectSpace('family2',{merge:false})");
    el('show-example-sentence-checkbox').click();await turn();
    assert.equal(calls.length,3);assert.equal(calls[2].path,p.path.replace('/family/','/family2/'));
    releases[1]();await turn();assert.deepEqual(readSettingBuffer(win).edits,{showExampleSentence:true});
    assert.equal(calls.length,3);releases[2]();await turn();assert.equal(readSettingBuffer(win),null);
    assert.equal(writes.length,0);assert.deepEqual(p.sessions,old);
});

test('共享偏好只恢复当前身份已确认空间的布尔开关，跳过已同步值，云端版本变化时先核对',async t=>{
    const first=await sharedSettingsPage(t);
    const version=n=>({toMillis:()=>n});
    first.send({updatedAt:version(1),soundEffects:true});
    first.el('sound-effects-checkbox').click();
    const pending=readSettingBuffer(first.win);await turn();
    assert.equal(pending.version,1);assert.equal(pending.failed,false);
    Object.assign(pending.edits,{pronunciationCheck:true,autoSpeak:'false',unrelated:true,googleTts:true,merriamWebsterTts:true});
    const wrong=await sharedSettingsPage(t,{...pending,scope:'another-login'});
    wrong.send({soundEffects:true});await turn();assert.equal(wrong.updates.length,0);
    assert.equal(readSettingBuffer(wrong.win),null);assert.deepEqual(voiceChoices(wrong.el),[true]);
    const confirmed=await sharedSettingsPage(t,pending);
    confirmed.send({soundEffects:false,updatedAt:version(2)});await turn();
    assert.equal(confirmed.updates.length,0);assert.equal(readSettingBuffer(confirmed.win),null);
    const restore=await sharedSettingsPage(t,pending);
    restore.send({soundEffects:true,updatedAt:version(1)},{hasPendingWrites:true});
    await turn();assert.equal(restore.updates.length,0);
    restore.send({soundEffects:true,updatedAt:version(1)});await turn();
    assert.equal(restore.updates.length,1);assert.equal(restore.updates[0].patch.soundEffects,false);
    assert.deepEqual(Object.keys(restore.updates[0].patch).sort(),['soundEffects','updatedAt']);
    assert(!restore.el('pronunciation-check-checkbox').checked);assert.equal(readSettingBuffer(restore.win),null);
    const conflict=await sharedSettingsPage(t,pending);
    conflict.send({soundEffects:true,updatedAt:version(2)});await turn();
    assert.equal(conflict.updates.length,0);assert(!conflict.el('retry-settings').hidden);
    conflict.el('retry-settings').click();await turn();assert.equal(conflict.updates.length,1);
    for(const p of [first,wrong,confirmed,restore,conflict]){assert.deepEqual(p.sessions,p.old);assert.equal(p.writes.length,0)}
});

test('原版待存偏好只保留有效变更，不将已移除的音源开关写回或当成未保存练习',async t=>{
    const old=await sharedSettingsPage(t);
    old.send({autoSpeak:true});old.el('auto-speak-checkbox').click();
    const active=readSettingBuffer(old.win);
    const legacy={googleTts:true,merriamWebsterTts:false};
    for(const keep of [true,false]){
        const edits=keep?{...legacy,...active.edits}:legacy;
        const p=await sharedSettingsPage(t,{...active,edits});
        p.send({autoSpeak:true,googleTts:false,merriamWebsterTts:true});
        await p.flush();
        assert.deepEqual(p.updates.map(u=>Object.keys(u.patch).sort()),keep?[['autoSpeak','updatedAt']]:[]);
        if (keep)assert.equal(p.updates[0].patch.autoSpeak,false);
        assert.equal(readSettingBuffer(p.win),null);
        assert.deepEqual(p.sessions,p.old);assert.equal(p.writes.length,0);
        assert.deepEqual(Array.from(p.run('voiceSources()')),['youdao']);
    }
});

test('浏览器拒绝暂存共享设置时仅在未确认期间保护刷新，恢复后不干扰离开',async t=>{
    const p=await sharedSettingsPage(t),{win,el,send,updates}=p;
    send({autoSpeak:true});
    const closing=()=>!win.dispatchEvent(new win.Event('beforeunload',{cancelable:true}));
    Object.defineProperty(win,'sessionStorage',{get(){throw Error('拒绝存储')}});
    assert(!closing());el('auto-speak-checkbox').click();
    assert(closing());assert.match(el('settings-save-notice').textContent,/不要关闭页面/);
    await turn();assert.equal(updates.length,1);assert(!closing());assert(el('settings-save-notice').hidden);
    assert.deepEqual(p.sessions,p.old);assert.equal(p.writes.length,0);
});

test('听写卡片只接受一次真实按键，输入法、重复、已拦截事件和过期卡片不重听',async t=>{
    const p=await selfCheckFixture(t),{el,win,voice,run,writes,old,sessions}=p;
    await startListenQuiz(p,'dictation');
    const badge=el('dictation-card-speak-btn');
    assert.equal(badge.getAttribute('aria-label'),'重新朗读当前单词');
    const press=(key,extra={},cancel=false)=>{
        const event=new win.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...extra});
        if(cancel)event.preventDefault();
        badge.dispatchEvent(event);
        assert(event.defaultPrevented);
    };
    p.type('c');badge.focus();
    for(const [i,key] of ['Enter',' '].entries()){
        press(key,{isComposing:true});press(key,{keyCode:229});press(key,{},true);
        assert.equal(voice.played.length,i+1);
        press(key);press(key,{repeat:true});press(key,{repeat:true});
        assert.equal(voice.played.length,i+2);assert.equal(el('english-input').value,'c');
        assert.equal(run('currentWordIndex'),0);assert.equal(run('words[0].wasCorrect'),null);
    }
    badge.click();assert.equal(voice.played.length,4);p.play();
    assert(!el('check-button').disabled);
    p.type('cat');el('check-button').click();await turn();
    assert.equal(run('words[0].wasCorrect'),true);
    assert.equal(voice.played.length,5);assert.equal(voice.played.at(-1).src,youdaoUrl('cat'));
    assert(!badge.isConnected);badge.click();press('Enter');
    assert.equal(voice.played.length,5);assert.equal(run('currentWordIndex'),0);
    assert.deepEqual(sessions,old);assert.equal(writes.length,0);
});

test('连续练习与续练分别标注发音自检范围，恢复后无自检不虚报匹配率，正式听写始终按原编号计分',async t=>{
    for(const mode of ['continuous','resumed','silent']){
        const local=localDraftFixture(t);
        let p=await selfCheckFixture(t,local);
        const id=await startListenQuiz(p,'dictation');
        const respond=(word,spoken)=>{
            p.play();
            if(spoken){
                const mic=p.mics.at(-1);
                p.say(mic,spoken);mic.onend();
            }
            p.type(word);p.el('check-button').click();
        };
        respond('cat','cut');p.el('next-button').click();await turn();await turn();
        const privateFields=/cut|"(pronunciation|spoken|confidence|transcript)"/;
        if(mode!=='continuous'){
            p.el('back-to-menu-button').click();await saveAndLeave(p);
            assert.doesNotMatch(JSON.stringify(local.drafts.get(id)),privateFields);
            assert.equal(p.writes.length,0);assert.deepEqual(p.sessions,p.old);
            p=await selfCheckFixture(t,local);
            if(mode==='silent')p.el('pronunciation-check-checkbox').click();
            await resumeListening(p);
        }
        assert.equal(p.run('currentWordIndex'),1);
        respond('owl',mode==='silent'?null:'owl');await turn();
        assert.doesNotMatch(JSON.stringify(local.drafts.get(id)),privateFields);
        p.el('next-button').click();await turn();await turn();
        const report=p.el('wrong-words-list').textContent;
        if(mode==='continuous'){
            assert.match(report,/发音自检.*2个有朗读 · 匹配1个 · 不匹配1个 · 匹配率50%/s);
            assert.doesNotMatch(report,/续练/);
        }else if(mode==='resumed'){
            assert.match(report,/本次续练后的发音自检.*最近一次恢复练习后.*1个有朗读 · 匹配1个 · 不匹配0个 · 匹配率100%/s);
            assert.doesNotMatch(report,/cut/);
        }else assert.doesNotMatch(report,/发音自检|匹配率|cut/);
        assert.deepEqual(p.writes.map(w=>[w.score,w.totalWords]),[[2,2]]);
        assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),p.old);
        assert.doesNotMatch(JSON.stringify(p.writes),privateFields);
        assert.equal(local.drafts.size,0);assert.equal(local.pending.size,0);
    }
});

// 短语与句子只改变播放方案，练习、识别和草稿仍对应完整原题。
const phraseSample='be no worse off';
const clipWord=a=>new URL(a.src).searchParams.get('audio');

test('答后重读独立于出题朗读，错词只读标准答案，完成跟拼沿用首次判错和原草稿编号',async t=>{
    const p=await selfCheckFixture(t),{el,win,voice,mics,drafts,writes}=p;
    const id=await startListenQuiz(p,'spelling',[listenPair[0]],false);
    assert(el('answer-replay-checkbox').checked && el('typing-answer-replay').checked);
    const timer=feedbackTimer(win);
    el('check-button').click();assert.equal(voice.played.length,0);
    giveAnswer(p,'spelling','car');timer.empty();
    assert.equal(voice.played.length,1);assert.equal(clipWord(voice.played[0]),'cat');
    p.play();p.type('ca');assert.equal(voice.played.length,1);
    p.type('cat');assert.equal(voice.played.length,2);assert.equal(clipWord(voice.played[1]),'cat');
    await turn();
    const draft=drafts.get(id);
    assert.deepEqual([draft.summary.answered,draft.steps[1].wasCorrect,draft.steps[0].correcting],[1,false,false]);
    p.play();assert.equal(mics.length,0);assert.equal(writes.length,0);
    timer.fire();await turn();await turn();
    assert.deepEqual(writes.map(r=>[r.score,r.totalWords,r.sessionWords[0].english]),[[0,1,'cat']]);
    assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),p.old);
    assert.doesNotMatch(JSON.stringify(writes),/answerReplay|answerPlayback|\bcar\b/);
});

test('答后重读等长短语最后一段结束，保留首遍自检，迟到事件不重复切题或保存',async t=>{
    const p=await selfCheckFixture(t),{el,win,voice,mics,writes}=p;
    const id=await startListenQuiz(p,'dictation',[{english:phraseSample,chinese:'情况不会更糟'},listenPair[1]]);
    const last=()=>voice.played.at(-1),timer=feedbackTimer(win);
    last().onerror();last().onerror();
    for(const part of ['be','no','worse off']){assert.equal(clipWord(last()),part);p.play();}
    p.say(mics[0],phraseSample);mics[0].onend();
    giveAnswer(p,'dictation',phraseSample);
    assert.match(el('pronunciation-feedback').textContent,/发音正确/);
    const late=last().onended;
    for(const part of ['be','no','worse off']){
        assert.equal(clipWord(last()),part);
        if(part==='be')timer.fire();
        assert.equal(p.run('currentWordIndex'),0);assert.equal(mics.length,1);
        p.play();await turn();
    }
    assert.equal(clipWord(last()),'owl');late();
    assert.equal(p.run('currentWordIndex'),1);assert.equal(writes.length,0);
    p.play();giveAnswer(p,'dictation','owl');p.play();timer.fire();await turn();late();await turn();
    assert.equal(mics.length,2);assert.equal(p.sessions[0].id,id);
    assert.deepEqual(writes.map(r=>[r.totalWords,r.score,r.sessionWords[0].english]),[[2,2,phraseSample]]);
});

test('答后重读按实际命中的同义词播放，跳过纠错、选择题与句子填空不额外发音',async t=>{
    const p=await selfCheckFixture(t);
    await p.run("autoSpeakCheckbox.checked=false;launchReviewMode('spelling',[{english:'big',chinese:'大的',accepted:['big','large']}])");
    giveAnswer(p,'spelling','large');assert.equal(clipWord(p.voice.played[0]),'large');
    p.play();p.el('next-button').click();await turn();await turn();
    assert.equal(p.writes[0].sessionWords[0].english,'large');
    for(const mode of ['mcq','sentence','spelling']){
        const q=await selfCheckFixture(t);
        if(mode==='sentence')await startSentencePair(q);else await startListenQuiz(q,mode,listenPair,mode==='mcq');
        if(mode==='mcq')q.play();
        giveAnswer(q,mode,mode==='spelling'?'bad':'cat');
        if(mode==='spelling'){q.play();q.el('correction-skip-link').click();}
        assert.equal(q.voice.played.length,mode==='sentence'?0:1);
    }
});

test('答后重读不抢跟打输入，重复按错不叠音，正确后立即打下一词不中断首字母',async t=>{
    const p=await selfCheckFixture(t),{el,voice,mics}=p;
    p.run("typingPrefs.read='manual'");
    await startListenQuiz(p,'typing-words',listenPair,false);
    p.type('x');const wrong=voice.played[0];assert.equal(clipWord(wrong),'cat');
    wrong.readyState=4;wrong.onplaying();const late=wrong.onended;
    await new Promise(r=>setTimeout(r,340));
    p.type('z');assert.equal(voice.played.length,1);
    await new Promise(r=>setTimeout(r,340));
    p.type('cat');assert.equal(voice.played.length,2);
    const end=voice.played[1].onended;
    p.type('o');late();end();await turn();
    assert.equal(p.run('currentWordIndex'),1);assert.equal(el('english-input').value,'o');
    assert.equal(mics.length,0);assert.equal(voice.played.length,2);
    el('typing-pause').click();el('typing-answer-replay').click();
    assert(!el('answer-replay-checkbox').checked);
    assert.equal(p.win.localStorage.getItem('voice.answerReplay'),'false');
    el('typing-resume').click();p.type('owl');assert.equal(voice.played.length,2);
    await p.run('showCompletionScreen()');assert.equal(p.writes[0].score,2);
});

test('答后重读失效、播放器无响应、双音源关闭或同步偏好未确认时均可自动完成',async t=>{
    for(const fault of ['error','blocked','pending','stalled','off','unconfirmed']){
        const p=await selfCheckFixture(t),{win,run,voice}=p;
        if(fault==='off')run(noSources);
        if(fault==='unconfirmed')run('sharedSettingsReady=false');
        const id=await startListenQuiz(p,'spelling',[listenPair[0]],false);
        const timer=feedbackTimer(win),schedule=win.setTimeout.bind(win),limits=new Map();
        win.setTimeout=(fn,ms,...args)=>{
            if(ms===2200 || ms===5000)limits.set(ms,fn);
            return schedule(fn,ms,...args);
        };
        giveAnswer(p,'spelling','cat');
        const a=voice.played[0],late=a?.onended;
        if(fault==='off'||fault==='unconfirmed')assert.equal(voice.played.length,0);
        if(fault==='error')a.onerror();
        if(fault==='blocked'){a.reject(new win.DOMException('blocked','NotAllowedError'));await turn();}
        if(fault==='stalled')a.onplaying();
        timer.fire();
        if(fault==='pending'||fault==='stalled'){
            assert.equal(p.writes.length,0);
            limits.get(fault==='pending'?2200:5000)();
        }
        await turn();late?.();await turn();
        assert.equal(run('answerPlayback'),null,fault);
        assert.deepEqual(p.writes.map(r=>[r.score,r.totalWords]),[[1,1]],fault);
        assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),p.old);
    }
});

test('答后重读与手动发音、暂停、后台或暂存恢复交错时，过期声音不能推进或开麦',async t=>{
    for(const action of ['manual','pause','hidden','leave']){
        const p=await selfCheckFixture(t),{el,win,voice,mics,run}=p;
        const mode=action==='pause'?'typing-words':'spelling';
        const id=await startListenQuiz(p,mode,listenPair,false),timer=feedbackTimer(win);
        giveAnswer(p,mode,'cat');const first=voice.played[0];first.readyState=4;first.onplaying();
        const late=first.onended;timer.fire();assert.equal(run('currentWordIndex'),0);
        if(action==='manual')el('speak-again-button').click();
        if(action==='pause')el('typing-pause').click();
        if(action==='hidden')setVisibility(win,true);
        if(action==='leave')el('back-to-menu-button').click();
        late();await turn();timer.empty();assert.equal(run('currentWordIndex'),0);
        assert.equal(p.drafts.get(id).summary.answered,1);
        if(action==='leave'){
            await saveAndLeave(p);await resumeListening(p);timer.empty();
            assert.equal(voice.played.length,1);assert.equal(run('activeDraft.id'),id);
            el('next-button').click();
        }else{
            if(action==='manual')p.play();
            if(action==='pause')el('typing-resume').click();
            if(action==='hidden')setVisibility(win,false);
            timer.fire();
        }
        late();await turn();assert.equal(run('currentWordIndex'),1);
        assert.equal(mics.length,0);assert.equal(p.writes.length,0);
        assert.equal(voice.played.length,action==='manual'?2:1);
    }
});

test('答后重读在本机偏好保存被拒时仍能关闭，不影响出题、手动重听和结算',async t=>{
    const p=await selfCheckFixture(t),{win,el,voice}=p;
    const prototype=Object.getPrototypeOf(win.localStorage),write=prototype.setItem;
    prototype.setItem=function(k,v){if(k==='voice.answerReplay')throw Error('拒绝');return write.call(this,k,v)};
    el('answer-replay-checkbox').click();assert.match(el('voice-warning').textContent,/未能保存/);
    assert(!el('typing-answer-replay').checked);
    await startListenQuiz(p,'spelling',[listenPair[0]],true);
    assert.equal(voice.played.length,1);p.play();
    const timer=feedbackTimer(win);giveAnswer(p,'spelling','cat');
    assert.equal(voice.played.length,1);
    el('speak-again-button').click();assert.equal(voice.played.length,2);p.play();
    timer.fire();await turn();await turn();assert.equal(p.writes[0].score,1);
});

test('短语连播在单词卡和跟打中可重听，暂停、半词和换卡不触发旧题自检或结算',async t=>{
    for(const mode of ['flashcard','typing-words']){
        const p=await selfCheckFixture(t),{voice,win,el,run,play,type,mics,drafts,old,writes}=p;
        const typing=mode==='typing-words';
        run("typingPrefs.read='each';wordMetadataCache.set('be no worse off',{})");
        const rows=[phraseSample,'cat'].map(english=>({english,chinese:'示例',flashcardData:{word:english,chinese:'示例'}}));
        const id=await startListenQuiz(p,mode,rows);await turn();
        const last=()=>voice.played.at(-1);
        assert.equal(clipWord(last()),phraseSample);last().onerror();last().onerror();
        assert.equal(clipWord(last()),'be');play();const cancelled=last(),late=cancelled.onended;
        if(typing){
            type('be no');el('typing-pause').click();await turn();
            assert.equal(drafts.get(id).steps[0].input,'be no');el('typing-resume').click();
        }
        el(typing?'speak-again-button':'flashcard-speak-button').click();
        late();assert.equal(mics.length,0);
        for(const word of ['be','no','worse off']){
            assert.equal(clipWord(last()),word);assert.equal(mics.length,0);play();
        }
        assert.equal(mics.length,1);p.say(mics[0],phraseSample);mics[0].onend();
        assert(run('pronunciationResult.matched'));
        if(typing)assert.equal(el('english-input').value,'be no');
        else{
            el('flashcard-speak-button').click();play();const stale=last().onended;
            await run('showFlashcard(1)');stale();assert.equal(mics.length,1);
            assert.equal(clipWord(last()),'cat');
        }
        assert.equal(writes.length,0);assert.deepEqual(p.sessions,old);
        assert.equal(run('activeDraft.id'),id);assert.equal(p.pending.size,0);
        assert.doesNotMatch(JSON.stringify(drafts.get(id)),/"(reading|spoken|pronunciation|split)"/);
        assert.equal(win.document.hidden,false);
    }
});

test('短语连播只在最后一段完成后允许听写和四选一判分，中断与重试均保留原题和旧记录',async t=>{
    for(const mode of ['dictation','mcq']){
        const p=await selfCheckFixture(t),{voice,play,el,run,writes,drafts,old}=p;
        const mc=mode==='mcq',id=await startListenQuiz(p,mode,[{english:phraseSample,chinese:'情况不会更糟'}]);
        const last=()=>voice.played.at(-1);
        const lock=()=>{
            if(mc)assert.equal(el('mc-options-container').querySelectorAll('button:enabled').length,0);
            else assert(el('check-button').disabled);
            assert.equal(p.mics.length,0);assert.equal(run('words[0].wasCorrect'),null);
            assert.equal(writes.length,0);assert.equal(drafts.get(id).summary.answered,0);
        };
        last().onerror();last().onerror();play();lock();
        if(!mc)p.type('be no');
        const overdue=last().onended;last().onerror();overdue();lock();
        el(mc?'mc-speak-button':'dictation-retry').click();
        for(const word of ['be','no','worse off']){
            lock();assert.equal(clipWord(last()),word);play();
        }
        if(mc){
            assert.equal(el('mc-options-container').querySelectorAll('button:enabled').length,4);
            chooseMc(p,phraseSample);el('mc-next-button').click();
        }else{
            assert.equal(el('english-input').value,'be no');assert.equal(p.mics.length,1);
            p.type(phraseSample);el('check-button').click();el('next-button').click();
        }
        await turn();await turn();
        assert.deepEqual(writes.map(w=>[w.score,w.totalWords,w.sessionWords[0].english]),[[1,1,phraseSample]]);
        assert.equal(p.sessions[0].id,id);assert.deepEqual(p.sessions.slice(1),old);
        assert.equal(drafts.size,0);assert.equal(p.pending.size,0);
    }
});

test('短语连播缺少后半段不跳词，重听才使用获准的浏览器整句朗读，明确只用有道则重试原片段',()=>{
    const f=voiceFixture(),done=[],last=()=>f.played.at(-1),opts={ended:s=>done.push(s),manual:true};
    f.read('come back',opts);last().onerror();playToEnd(last());last().onerror();
    assert.equal(f.spoken.length,0);assert.deepEqual(done,[]);assert.match(f.notices[0],/中断/);
    f.read('come back',opts);
    assert.deepEqual(f.spoken.map(u=>u.text),['come back']);assert.equal(f.played.length,3);
    f.spoken[0].onstart();f.spoken[0].onend();
    f.read('come back',{...opts,browser:false});
    for(const word of ['come','back']){assert.equal(clipWord(last()),word);playToEnd(last());}
    assert.deepEqual(done,['come back','come back']);assert.equal(f.spoken.length,1);
});

test('短语连播长句逐段预取，超过缓存容量仍播完整句，单次请求不超过长度限制',()=>{
    const f=voiceFixture(),done=[],segments=[];
    const text='This morning we saw a small red bird in the tree and watched it carry a green leaf to its nest before it flew over the river and came back to the old house.';
    assert.equal(youdaoUrl(text),null);f.read(text,{browser:false,ended:s=>done.push(s)});
    assert.equal(f.clips.length,2);
    for(let i=0;i<50 && !done.length;i++){
        const part=f.played[i],s=clipWord(part);
        assert(s.length<=120);segments.push(s);playToEnd(part);
        assert(f.clips.filter(a=>a.src).length<=16);
    }
    assert.equal(segments.join(' ')+'.',text);assert.deepEqual(done,[text]);
    assert.deepEqual(f.spoken,[]);assert.deepEqual(f.notices,[]);f.player.clear();
});

test('短语连播先试整段，保留可用组合，失败的组合才拆词，重听、语速和口音互不干扰',async()=>{
    const f=voiceFixture(),done=[],start=[];
    const read=(accent,rate)=>f.read(phraseSample,{accent,rate,manual:true,ended:s=>done.push(s),started:s=>start.push(s.source)});
    const part=()=>f.played.at(-1);
    read('us',.8);
    assert.deepEqual(f.clips.map(clipWord),[phraseSample]);
    const full=part(),old=full.onended;
    full.onerror();full.reject(Error('媒体重复通知'));await turn();old();
    assert.equal(clipWord(part()),'be no');
    const tail=f.clips.find(a=>a.src&&clipWord(a)==='worse off');
    assert(tail);tail.readyState=4;
    part().onerror();
    for(const word of ['be','no','worse off']){
        assert.equal(clipWord(part()),word);assert.equal(part().playbackRate,.8);
        assert.equal(new URL(part().src).searchParams.get('type'),'2');
        if(word==='worse off')assert.equal(part(),tail);
        assert.deepEqual(done,[]);playToEnd(part());
    }
    assert.deepEqual(start,['youdao']);assert.deepEqual(done,[phraseSample]);
    read('us',1.2);
    for(const word of ['be','no','worse off']){
        assert.equal(clipWord(part()),word);assert.equal(part().playbackRate,1.2);playToEnd(part());
    }
    read('uk',1);assert.equal(clipWord(part()),phraseSample);part().onerror();
    for(const word of ['be no','worse off']){
        assert.equal(clipWord(part()),word);assert.match(part().src,/type=1$/);playToEnd(part());
    }
    assert.deepEqual(done,Array(3).fill(phraseSample));assert.equal(start.length,3);
    assert.deepEqual(f.spoken,[]);assert.deepEqual(f.notices,[]);assert.equal(f.timers.size,0);
    f.tick(300000);read('us',1);assert.equal(clipWord(part()),phraseSample);f.player.clear();
    assert(f.clips.every(a=>!a.src && a.paused));
});

test('短语连播预载失败后直接按词读，没读的词组可再拆，已发声的残段不能替换或误报播完',()=>{
    const f=voiceFixture(),done=[];
    f.player.preload([phraseSample],'youdao');f.clips[0].onerror();
    f.read(phraseSample,{ended:s=>done.push(s)});
    const first=f.played[0];assert.equal(clipWord(first),'be no');
    const tail=f.clips.at(-1);assert.equal(clipWord(tail),'worse off');tail.onerror();
    playToEnd(first);assert.equal(clipWord(f.played[1]),'worse');playToEnd(f.played[1]);
    const last=f.played[2],late=last.onended;assert.equal(clipWord(last),'off');
    last.onplaying();last.onerror();late();
    assert.deepEqual(done,[]);assert.deepEqual(f.spoken,[]);assert.match(f.notices.at(-1),/中断/);
    f.player.clear();f.read(phraseSample);assert.equal(clipWord(f.played.at(-1)),phraseSample);
    f.played.at(-1).onplaying();f.played.at(-1).onerror();
    assert.equal(f.played.length,4);assert.deepEqual(f.spoken,[]);f.player.clear();
});

test('短语连播慢网共用起播预算，失败后只按授权整句朗读一次，停止后不补播',async()=>{
    for(const browser of [true,false]){
        const f=voiceFixture(),done=[];
        f.read(phraseSample,{browser,ended:s=>done.push(s)});
        f.tick(1249);assert.equal(f.spoken.length,0);assert.equal(f.played.length,3);
        const late=f.played.at(-1).onended;f.tick(1);
        for(const a of f.played)a.reject(Error('迟到'));
        await turn();late();f.tick(5000);
        assert.deepEqual(f.spoken.map(v=>v.text),browser?[phraseSample]:[]);
        assert.equal(f.notices.length,Number(!browser));assert.deepEqual(done,[]);
        if(browser){f.spoken[0].onstart();f.spoken[0].onend();assert.deepEqual(done,[phraseSample]);}
        assert.equal(f.timers.size,0);
    }
    const f=voiceFixture();f.read('good morning');f.played[0].onerror();
    const a=f.played[1],old=a.onended;a.onplaying();f.player.stop();old();a.reject(Error());await turn();
    assert.equal(f.played.length,2);assert.equal(f.spoken.length,0);assert.equal(f.timers.size,0);
    f.read('good morning',{sources:[]});assert.equal(f.spoken[0].text,'good morning');f.player.clear();
});

test('短语连播保留原文、缩写、连字符、标点、斜线和重复词，遇到数字或不支持的题面不漏读',()=>{
    for(const [raw,parts,reading] of [
        ["Don't stop, please!",["Don't",'stop','please'],"Don't stop, please!"],
        ['ice-cream / go home',['ice-cream','slash','go','home'],'ice-cream slash go home'],
        ['P.E. class',['P.E.','class'],'P.E. class'],
        ['very very good',['very','very','good'],'very very good'],
        ['rock & roll',['rock','and','roll'],'rock and roll']
    ]){
        const f=voiceFixture(),done=[];
        f.read(raw,{ended:s=>done.push(s)});
        for(const expected of parts){
            for(let i=0;i<2 && clipWord(f.played.at(-1)).includes(' ');i++)f.played.at(-1).onerror();
            assert.deepEqual(done,[]);assert.equal(clipWord(f.played.at(-1)),expected);
            playToEnd(f.played.at(-1));
        }
        assert.deepEqual(done,[reading]);assert.deepEqual(f.spoken,[]);
    }
    for(const raw of ['Room 42','A + B','R&D','hello '.repeat(51).trim(),'a'.repeat(121)+' end']){
        const f=voiceFixture();f.read(raw);f.played[0]?.onerror();
        assert.equal(f.played.length,Number(raw.length<=120));assert.equal(f.spoken[0].text,raw);f.player.clear();
    }
    const f=voiceFixture();f.read('good morning 隐私备注');
    assert.deepEqual(f.clips,[]);assert.deepEqual(f.spoken,[]);
});

test('短语连播遇到新元素播放限制时仅沿用前一个元素一次，首段禁止自动播放不强行重试',async()=>{
    const f=voiceFixture(),done=[],deny=a=>a.reject(new DOMException('blocked','NotAllowedError'));
    f.read('good morning',{ended:r=>done.push(r)});
    f.played[0].onerror();const good=f.played[1];playToEnd(good);
    const morning=f.played[2],late=morning.onended;deny(morning);await turn();late();
    assert.equal(f.played[3],good);assert.equal(clipWord(good),'morning');assert.deepEqual(done,[]);
    playToEnd(good);assert.deepEqual(done,['good morning']);assert.deepEqual(f.notices,[]);
    f.player.clear();f.read(phraseSample);deny(f.played[4]);await turn();
    assert.equal(f.played.length,5);assert.match(f.notices[0],/自动播放/);assert.deepEqual(f.spoken,[]);
});
