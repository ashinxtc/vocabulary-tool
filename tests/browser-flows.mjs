import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {createRequire} from 'node:module';
import {timeMs} from '../learning-data.mjs';

const root='artifacts/vocabulary-29bb0';
async function until(check,label){
    for(let i=0;i<100;i++){
        if(await check())return;
        await pause(50);
    }
    assert.fail('未达到预期状态 '+label);
}
const show=(p,id)=>p.locator('#'+id).waitFor({state:'visible'});
const click=(p,id)=>p.locator('#'+id).click();
const fill=(p,id,value)=>p.locator('#'+id).fill(value);
const isText=async(p,id,text)=>until(async()=> (await p.locator('#'+id).textContent())?.trim()===text,id+' '+text);
async function closeMessage(p,expected){
    await show(p,'message-dialog');
    assert.match(await p.locator('#message-dialog-text').innerText(),expected);
    await click(p,'message-dialog-close-button');
}
async function ready(p){
    await show(p,'welcome-user-input');
    await p.locator('#loader').waitFor({state:'hidden'});
}
const history=async(store,space)=>{
    const snap=await store.collection(root+'/users/'+space+'/practiceSessions').get();
    return new Map(snap.docs.map(d=>[d.id,d.data()]));
};

// 仅演练本次模拟档案的 JSON 往返。目标是同一模拟器下的独立空目录。
async function verifyRestore(store){
    assert.equal(store.projectId,'demo-vocab-local');
    assert.match(process.env.FIRESTORE_EMULATOR_HOST,/^127\.0\.0\.1:\d+$/);
    const source=store.doc(root+'/users/demo-shared');
    const dest=store.doc(root+'/users/demo-restore-local');
    const {Timestamp}=createRequire(new URL('../functions/index.js',import.meta.url))('firebase-admin/firestore');
    const groups=['profiles','practiceSessions','settings'];
    const read=async ref=>{
        const entries=[];
        for (const name of groups) {
            const snapshot=await ref.collection(name).get();
            for(const doc of snapshot.docs)entries.push({path:name+'/'+doc.id,fields:doc.data()});
        }
        return entries;
    };
    assert.deepEqual(await read(dest),[]);
    const original=await read(source);
    for(const name of groups)assert.ok(original.some(row=>row.path.startsWith(name+'/')),name);
    const copy=JSON.stringify(original);
    const rows=JSON.parse(copy,(_,value)=>{
        if(value && typeof value==='object' && Object.keys(value).length===2 &&
            Number.isInteger(value._seconds) && Number.isInteger(value._nanoseconds)){
            const t=new Timestamp(value._seconds,value._nanoseconds);
            assert.equal(timeMs(value),t.toMillis());
            return t;
        }
        return value;
    });
    assert.deepEqual(rows,original);
    const batch=store.batch();
    for (const {path,fields} of rows){
        const [name,id]=path.split('/');
        assert.ok(groups.includes(name) && id);
        batch.create(dest.collection(name).doc(id),fields);
    }
    await batch.commit();
    const restored=await read(dest);
    assert.deepEqual(restored,original);
    assert.deepEqual(await read(source),original);
    console.log('PASS 模拟空间备份恢复到独立目录，逐字段一致 '+groups.map(name=>
        name+'='+restored.filter(row=>row.path.startsWith(name+'/')).length).join(' '));
}
async function answer(p,value){
    await fill(p,'english-input',value);
    await click(p,'check-button');
}
async function followWord(p,value){
    const target=p.locator('#quiz-section.inline-typing .typing-english-target');
    await until(async()=>await target.textContent()===value,'跟打题面 '+value);
    assert.equal(await p.locator('#check-button').isVisible(),false);
    assert.equal(await p.locator('#next-button').isVisible(),false);
    assert.equal(await p.locator('#english-input').evaluate(input=>input===document.activeElement),true);
    await p.keyboard.type(value);
}
async function spell(p,word){
    await click(p,'hub-tab-custom');
    await fill(p,'word-input',word);
    await p.locator('#hub-custom-modes-grid [data-mode="spelling"]').click();
    await click(p,'hub-custom-launch-btn');
    await show(p,'english-input');
}

async function sizeHome(p,width,height) {
    await p.setViewportSize({width,height});
    await p.evaluate(async()=>{
        await document.fonts.ready;
        window.scrollTo(0,0);
        const frame = () => new Promise(resolve=>requestAnimationFrame(resolve));
        await frame();
        const transitions=document.getAnimations().filter(a=>a instanceof CSSTransition);
        await Promise.allSettled(transitions.map(a=>a.finished));
        await frame();
    });
}
async function captureHome(p, tag) {
    if (!process.env.VOCAB_CAPTURE_DIR) return;
    const initial=p.viewportSize();
    for(const [width,height] of [[1920,953],[390,844]]){
        await sizeHome(p,width,height);
        const metrics=await p.locator('#hub-library-launch-btn').evaluate(button=>{
            const box=button.getBoundingClientRect();
            return {top:box.top,bottom:box.bottom,pageWidth:document.documentElement.scrollWidth,
                seats:[...document.querySelectorAll('#hub-library-modes-grid button')].map(b=>b.offsetTop)};
        });
        console.log('Home '+tag+' '+width,JSON.stringify(metrics));
        await p.screenshot({path:process.env.VOCAB_CAPTURE_DIR+'/'+tag+'-'+width+'.png',animations:'disabled'});
    }
    await p.setViewportSize(initial);
}

async function checkHome(p) {
    const initial=p.viewportSize();
    for(const [width,height] of [[1920,953],[1366,768],[768,1024],[600,900],[390,844],[360,800],[320,568]]){
        await sizeHome(p,width,height);
        const measurements = await p.evaluate(()=>{
            const rect=id=>document.getElementById(id).getBoundingClientRect();
            const nav=document.getElementById('hub-segmented-nav');
            const rows=new Map();
            for(const card of document.querySelectorAll('#hub-library-modes-grid button')){
                const top=card.offsetTop;
                rows.set(top,(rows.get(top)||0)+1);
            }
            return {width:document.documentElement.scrollWidth,tabOverflow:nav.scrollWidth-nav.clientWidth,
                rows:[...rows.values()],button:Math.ceil(rect('hub-library-launch-btn').bottom+scrollY),
                quick:Math.ceil(rect('review-quick-start').bottom+scrollY)};
        });
        assert.ok(measurements.width<=width && measurements.tabOverflow<=1, JSON.stringify({width,measurements}));
        assert.deepEqual(measurements.rows,width<=600 ? [2,2,2] : [3,3]);
        assert.ok(measurements.quick<=height);
        console.log('Viewport',width,height,JSON.stringify(measurements));
        if (process.env.VOCAB_CAPTURE_DIR && width===320)await p.screenshot({path:process.env.VOCAB_CAPTURE_DIR+'/after-320.png',animations:'disabled'});
        assert.ok(measurements.button<=height,JSON.stringify({height,measurements}));
    }
    await p.setViewportSize({width:390,height:844});
    for(const segment of ['custom','wrong','typing','library']) {
        await click(p,'hub-tab-'+segment);
        const layout=await p.locator('#hub-panel-'+segment).evaluate(panel=>({
            full:document.documentElement.scrollWidth,overflow:panel.scrollWidth-panel.clientWidth
        }));
        assert.ok(layout.full<=390 && layout.overflow<=1,segment+JSON.stringify(layout));
    }
    await click(p,'settings-gear-button');
    await p.locator('#dark-mode-toggle').check();
    await click(p,'settings-close-button');
    assert.equal(await p.locator('html').getAttribute('data-theme'),'dark');
    await click(p,'review-expand');
    await show(p,'start-review-main-btn');
    assert.equal(await p.locator('#review-expand').getAttribute('aria-expanded'),'true');
    assert.ok(await p.locator('#review-details').evaluate(el=>el.scrollWidth<=el.clientWidth));
    if(process.env.VOCAB_CAPTURE_DIR)await p.locator('#review-card').screenshot({path:process.env.VOCAB_CAPTURE_DIR+'/review-dark.png',animations:'disabled'});
    await click(p,'review-expand');
    await click(p,'settings-gear-button');
    await p.locator('#dark-mode-toggle').uncheck();
    await click(p,'settings-close-button');
    await click(p,'review-quick-start');
    await isText(p,'progress','第 1 / 15 题');
    await click(p,'back-to-menu-button');
    await closeMessage(p,/未答题/);
    await p.setViewportSize(initial);
    console.log('PASS 七种视口核对题型布局、导航、复习快捷入口和首屏按钮，切换深色模式，窄屏切换四个分区并直接开始拼写');
}

async function checkLibrary(p,store,code) {
    const base=store.doc(root+'/public/data');
    const add=store.batch();
    const seed=[
        ['wordLibraries/food',{name:'生活英语'}],['wordLibraries/other',{name:'第二词库'}],
        ['wordSubsets/animals',{libraryId:'food',name:'单元 2'}],
        ['wordSubsets/fruit',{libraryId:'food',name:'单元 10'}],
        ['wordSubsets/unrelated',{libraryId:'other',name:'未展开'}],
        ...[['zebra','斑马'],['ant','蚂蚁'],['dog','狗']].map(([english,chinese])=>['libraryWords/'+english,{libraryId:'food',subsetId:'animals',english,chinese}]),
        ['libraryWords/apple',{libraryId:'food',subsetId:'fruit',english:'apple',chinese:'苹果'}],
        ['libraryWords/other',{libraryId:'other',subsetId:'unrelated',english:'other',chinese:'其他'}]
    ];
    for(const [path,row] of seed)add.create(base.collection(path.split('/')[0]).doc(path.split('/')[1]),row);
    await add.commit();
    const before=await history(store,code);
    await click(p,'restart-button');
    await click(p,'hub-tab-library');
    await p.setViewportSize({width:390,height:844});
    const tree=p.locator('#library-selection-tree');
    const lib=tree.locator('.library-node').filter({hasText:'生活英语'});
    const units=lib.locator('.subset-node');
    const pick=async()=>{
        await lib.locator('.library-header').click();
        await units.first().waitFor();
    };
    await click(p,'hub-library-launch-btn');
    await lib.waitFor();
    assert.equal(await tree.locator('.subset-node').count(),0);
    await pick();
    assert.deepEqual(await lib.locator('.subset-name').allTextContents(),['单元 2','单元 10']);
    await lib.locator('.picker-counts').click();
    await lib.locator('.lib-count').filter({hasText:'4 词'}).waitFor();
    assert.equal(await tree.locator('.word-checkbox').count(),0);
    const first=units.first();
    await first.locator('.subset-count-input').fill('2');
    await first.locator('.subset-first-btn').click();
    await isText(p,'selected-word-count','2');
    await first.locator('.subset-disclosure').click();
    const checked=()=>tree.locator('.word-checkbox:checked').evaluateAll(boxes=>boxes.map(cb=>cb.dataset.english));
    assert.deepEqual(await checked(),['ant','dog']);
    await units.last().locator('.subset-checkbox').check();
    await isText(p,'selected-word-count','3');
    assert.deepEqual(await checked(),['ant','dog','apple']);
    assert.equal(await tree.locator('.subset-node').count(),2);
    assert.ok(await tree.evaluate(el=>el.scrollWidth<=el.clientWidth));
    if(process.env.VOCAB_CAPTURE_DIR)await p.screenshot({path:process.env.VOCAB_CAPTURE_DIR+'/picker-390.png',animations:'disabled'});
    await click(p,'confirm-library-selection-button');
    await p.locator('#selected-library-display').filter({hasText:'生活英语'}).waitFor();
    await click(p,'select-library-for-practice-button');
    await pick();
    await first.locator('.subset-checkbox').check();
    await isText(p,'selected-word-count','3');
    await click(p,'modal-close-button');
    await p.reload();
    await isText(p,'current-user-display','复习测试');
    await p.locator('#loader').waitFor({state:'hidden'});
    await p.locator('#hub-library-launch-text').filter({hasText:'3 词'}).waitFor();
    await click(p,'review-expand');
    await p.locator('#review-details [data-scope="library"]').click();
    await p.locator('#review-details .review-goal-title').filter({hasText:'暂无练习记录'}).waitFor();
    await p.locator('#review-details [data-scope="all"]').click();
    await click(p,'review-expand');
    assert.deepEqual(await history(store,code),before);
    console.log('PASS 模拟词库逐层展开、计数、快选、跨单元、取消、刷新恢复和已选词筛选');
    await p.locator('#hub-library-modes-grid [data-mode="typing-words"]').click();
    await p.locator('#hub-library-repetition-box [data-count="5"]').click();
    await click(p,'select-library-for-practice-button');
    await pick();
    await first.locator('.subset-count-input').fill('1');
    await first.locator('.subset-last-btn').click();
    await isText(p,'selected-word-count','1');
    await click(p,'confirm-and-start');
    for(let i=1;i<=5;i++){
        await isText(p,'progress','第 1 / 1 词 · 第 '+i+'/5 遍 (总计 '+i+'/5 题)');
        await followWord(p,'zebra');
    }
    await show(p,'score-display');
    await until(async()=>[...await history(store,code)].some(([id,row])=>!before.has(id)&&row.mode==='typing-words'),'五遍跟打保存');
    const after=await history(store,code);
    for(const [id,row] of before)assert.deepEqual(after.get(id),row);
    const added=[...after].filter(([id])=>!before.has(id)).map(([,row])=>row);
    assert.equal(added.length,1);
    assert.deepEqual(added[0].sessionWords.map(w=>[w.english,w.wasCorrect]),Array(5).fill(['zebra',true]));
    assert.deepEqual([added[0].profileId,added[0].score,added[0].totalWords],['gap',5,5]);
    await click(p,'restart-button');
    await p.locator('#hub-library-launch-text').filter({hasText:'1 词'}).waitFor();
    await click(p,'analysis-quick-btn');
    await p.locator('#analysis-content').filter({hasText:'待听写或拼写后评估掌握度'}).waitFor();
    await click(p,'analysis-close-button');
    for(const [path,row] of seed)assert.deepEqual((await store.doc(base.path+'/'+path).get()).data(),row);
    console.log('PASS 选好后直接跟打五遍，保存一场五次正确，分析提示待自测，已选词恢复为一个，历史及词库逐项一致');
}

export async function exerciseBrowser({open,store,auth}){
    const a=await open({width:1440,height:900});
    await ready(a);
    await fill(a,'welcome-user-input','小明');
    await click(a,'welcome-user-btn');
    await closeMessage(a,/欢迎/);
    await isText(a,'current-user-display','小明');
    const accounts=await auth.listUsers();
    assert.equal(accounts.users.length,1);
    const uid=accounts.users[0].uid;
    await click(a,'settings-gear-button');
    await a.locator('#auto-speak-checkbox').uncheck();
    await click(a,'settings-close-button');
    console.log('PASS 桌面匿名登录和创建个人档案');
    await spell(a,'cat#猫');
    await isText(a,'chinese-prompt','猫');
    await answer(a,'dog');
    await fill(a,'english-input','cat');
    await click(a,'next-button');
    await show(a,'score-display');
    const original=await history(store,uid);
    assert.equal(original.size,1);
    const record=[...original.values()][0];
    assert.equal(record.score,0);
    assert.equal(record.totalWords,1);
    assert.equal(record.sessionWords[0].wasCorrect,false);
    await click(a,'restart-button');
    await click(a,'analysis-quick-btn');
    await show(a,'trend-chart-canvas');
    await click(a,'analysis-close-button');
    console.log('PASS 拼写、跟拼、结算、分析图表和逐词记录');

    await click(a,'settings-gear-button');
    await fill(a,'sync-code-input','demo-shared');
    await click(a,'set-sync-button');
    await click(a,'create-space');
    await closeMessage(a,/同步已连接/);
    await isText(a,'settings-sync-status','已同步');
    const code='demo-shared';
    assert.deepEqual(await history(store,code),original);
    // 真正修改一个共享偏好，供后面的备份还原测试逐字段核对。
    const settingsRef=store.doc(root+'/users/'+code+'/settings/preferences');
    await a.locator('#auto-speak-checkbox').uncheck();
    await until(async()=>(await settingsRef.get()).data()?.autoSpeak===false,'已保存共享朗读设置');
    await click(a,'invite-device');
    const invite=await a.locator('#message-dialog-text strong').innerText();
    assert.ok(invite);
    await closeMessage(a,/配对码/);
    await click(a,'settings-close-button');
    const b=await open({width:390,height:844});
    await ready(b);
    await fill(b,'welcome-sync-input',code);
    await click(b,'welcome-sync-btn');
    await show(b,'pair-code');
    assert.equal(await b.locator('#current-user-display').isVisible(),false);
    await fill(b,'pair-code',invite);
    await click(b,'pair-confirm');
    await closeMessage(b,/同步已连接/);
    await isText(b,'current-user-display','小明');
    await isText(b,'sync-status-text','已同步');
    assert.equal((await auth.listUsers()).users.length,2);
    console.log('PASS 独立窄屏设备首次加入需配对，初次同步不改写源数据');

    await click(a,'hub-tab-wrong');
    await click(b,'hub-tab-wrong');
    await isText(b,'wrong-words-count-display','1');
    await click(b,'clear-wrong-words-button');
    await click(b,'confirm-wrong-archive');
    await closeMessage(b,/错题已归档/);
    await isText(a,'wrong-words-count-display','0');
    await click(a,'restore-wrong-words-button');
    await click(a,'confirm-wrong-archive');
    await closeMessage(a,/错题已恢复/);
    await isText(b,'wrong-words-count-display','1');
    assert.deepEqual(await history(store,code),original);
    assert.deepEqual(await history(store,uid),original);
    console.log('PASS 跨设备归档和恢复双向同步，旧记录逐字段一致');

    // 按旧网页的实际存储格式构造历史档案，不给旧记录补 profileId。
    const base=root+'/users/'+code;
    const legacy=store.collection(base+'/practiceSessions');
    const end=new Date(Date.now()-35*86400000);
    const common={profileName:'小雨',userId:uid,startTime:new Date(+end-31000),endTime:end,totalDurationSeconds:31};
    const summary={...common,sessionWords:[],score:3,totalWords:4,accuracy:0.75,practiceMode:'看词打字练习'};
    const card={...common,practiceMode:'单词卡复习',startTime:null,totalDurationSeconds:1797768000,
        sessionWords:[{english:'bird',chinese:'鸟',wasCorrect:false}],score:1,totalWords:1,accuracy:1};
    await store.doc(base+'/profiles/old').create({name:'小雨'});
    await legacy.doc('old-total').create(summary);
    await legacy.doc('old-card').create(card);
    const snapshot=await history(store,code);
    await click(b,'settings-gear-button');
    const profile=b.locator('#settings-user-list .user-list-item[data-id="old"]');
    await profile.locator('.user-name').click();
    await closeMessage(b,/已切换/);
    await profile.locator('.rename-user-btn').click();
    await fill(b,'rename-user-input','小雨同学');
    await click(b,'confirm-rename-user');
    await closeMessage(b,/重命名/);
    await click(b,'settings-close-button');
    await isText(b,'wrong-words-count-display','0');
    await click(b,'analysis-quick-btn');
    await show(b,'analysis-content');
    const overview=b.locator('#analysis-content .overview-val');
    assert.deepEqual((await overview.allTextContents()).slice(0,3),['1','4','75%']);
    assert.match(await b.locator('#analysis-content').innerText(),/缺少逐词明细/);
    await click(b,'analysis-close-button');
    await b.reload();
    await isText(b,'current-user-display','小雨同学');
    await isText(a,'current-user-display','小明');
    assert.deepEqual(await history(store,code),snapshot);
    console.log('PASS 旧版打字汇总、冲突卡片、改名与刷新恢复，另一台设备仍选中原档案');

    await click(a,'settings-gear-button');
    const archive=a.locator('#settings-user-list [data-id="old"] .archive-user-btn');
    await archive.click();
    await click(a,'confirm-profile-archive');
    await isText(b,'current-user-display','小明');
    await archive.filter({hasText:'恢复'}).click();
    await click(a,'confirm-profile-archive');
    await archive.filter({hasText:'归档'}).waitFor();
    await click(a,'settings-close-button');
    await click(b,'settings-gear-button');
    await click(b,'clear-sync-button');
    await click(b,'confirm-clear-sync');
    await ready(b);
    assert.deepEqual(await history(store,code),snapshot);
    assert.deepEqual(await history(store,uid),original);
    console.log('PASS 整份档案归档、恢复和解除同步均保留所有历史场次');

    await click(a,'hub-tab-custom');
    await fill(a,'word-input','apple 苹果');
    await a.locator('#file-upload').setInputFiles({name:'book.xls',mimeType:'application/octet-stream',buffer:Buffer.from('dummy')});
    await closeMessage(a,/Excel.*CSV/);
    assert.equal(await a.locator('#word-input').inputValue(),'apple 苹果');
    await fill(a,'word-input','cat 猫\n#缺英文');
    await click(a,'hub-custom-launch-btn');
    await closeMessage(a,/第 2 行/);
    assert.deepEqual(await history(store,code),snapshot);
    assert.equal(await a.locator('#word-input').inputValue(),'cat 猫\n#缺英文');
    await a.locator('#file-upload').setInputFiles({name:'broken.xlsx',mimeType:'application/octet-stream',buffer:Buffer.from('dummy')});
    await click(a,'upload-confirm-button');
    await closeMessage(a,/Excel.*CSV/);
    assert.equal(await a.locator('#word-input').inputValue(),'cat 猫\n#缺英文');
    await fill(a,'word-input','');
    await a.locator('#file-upload').setInputFiles({name:'copy.tsv',mimeType:'text/tab-separated-values',
        buffer:Buffer.from('英文\t中文\nice cream\t冰淇淋\napple\t苹果')});
    await click(a,'upload-confirm-button');
    await click(a,'hub-custom-launch-btn');
    await isText(a,'progress','第 1 / 2 题');
    await click(a,'back-to-menu-button');
    await closeMessage(a,/未答题/);
    await click(a,'hub-tab-library');
    await click(a,'open-quick-import-button');
    await a.locator('#qi-file-input').setInputFiles({name:'words.csv',mimeType:'text/csv',
        buffer:Buffer.from('English,Chinese\r\n"hello, world","你好，世界"\r\nice cream,冰淇淋')});
    await isText(a,'qi-preview-count','2');
    assert.deepEqual(await a.locator('#qi-preview-list li').allTextContents(),['hello, world — 你好，世界','ice cream — 冰淇淋']);
    await click(a,'qi-close-button');
    assert.deepEqual(await history(store,code),snapshot);
    console.log('PASS 无效文件保留输入、错误行反馈、本地 TSV 练习、CSV 快速导入预览、空答退出');

    await click(a,'review-expand');
    await a.locator('#review-card [data-mode="flashcard"]').click();
    await click(a,'start-review-main-btn');
    await show(a,'flashcard-content');
    await click(a,'flashcard-next-button');
    await show(a,'flashcard-finish-menu-button');
    await until(async()=>[...await history(store,code)].some(([id,row])=>!snapshot.has(id) && row.mode==='flashcard'),'复习卡片写入');
    const cards=[...await history(store,code)].filter(([id])=>!snapshot.has(id)).map(([,r])=>r);
    assert.equal(cards.length,1);
    assert.equal(cards[0].score,cards[0].sessionWords.filter(w=>w.wasCorrect===true).length);
    assert.equal(cards[0].countsForAccuracy,false);
    assert.ok(cards[0].startTime && cards[0].totalDurationSeconds>=0 && cards[0].totalDurationSeconds<60);
    await click(a,'flashcard-finish-menu-button');
    await click(a,'analysis-quick-btn');
    await show(a,'analysis-content');
    assert.deepEqual((await a.locator('#analysis-content .overview-val').allTextContents()).slice(0,3),['1','1','0%']);
    await click(a,'analysis-close-button');
    console.log('PASS 复习卡片完成数、时间、分析正确率与答题记录分离');

    const words=Array.from({length:30},(_,i)=>{
        const english=(i<20?'easy':'hard')+i;
        return {english,chinese:'第'+(i+1)+'项含义（'+english+'）',wasCorrect:i<20,timeTakenSeconds:1};
    });
    const batch=store.batch();
    batch.create(store.doc(base+'/profiles/gap'),{name:'复习测试'});
    for (const day of [20,18]){
        const last = new Date(Date.now()-day*86400000);
        batch.create(legacy.doc('gap'+day),{userId:uid,profileName:'复习测试',practiceMode:'单词拼写',score:20,totalWords:30,
            startTime:new Date(+last-30000),endTime:last,totalDurationSeconds:30,accuracy:20/30,sessionWords:words});
    }
    await batch.commit();
    const beforePractice=await history(store,code);
    await click(a,'settings-gear-button');
    await a.locator('#settings-user-list .user-list-item[data-id="gap"] .user-name').click();
    await closeMessage(a,/已切换/);
    await click(a,'settings-close-button');
    await show(a,'review-quick-start');
    await captureHome(a,'after');
    await checkHome(a);
    assert.deepEqual(await history(store,code),beforePractice);
    await click(a,'review-expand');
    await show(a,'toggle-review-quota-btn');
    await a.locator('#review-card [data-mode="spelling"]').click();
    await click(a,'toggle-review-quota-btn');
    assert.match(await a.locator('#start-review-main-btn').innerText(),/30 词/);
    await click(a,'toggle-review-quota-btn');
    await click(a,'open-review-list-btn');
    const selected=await a.locator('#review-modal-list .review-modal-item').filter({hasText:'今日精选'}).locator('.review-modal-word-eng').allTextContents();
    assert.equal(selected.filter(w=>w.startsWith('easy')).length,10);
    assert.equal(selected.filter(w=>w.startsWith('hard')).length,5);
    assert.equal(new Set(selected).size,15);
    await click(a,'review-modal-start-btn');
    await show(a,'english-input');
    const answered=[];
    for (let i=1;i<=15;i++){
        await isText(a,'progress','第 '+i+' / 15 题');
        const prompt=await a.locator('#chinese-prompt').innerText();
        const {english}=words.find(w=>w.chinese.replace(w.english,'____')===prompt)??{};
        assert.ok(english,'复习题保留中文编号、遮盖英文答案 '+prompt);
        answered.push(english);
        await answer(a,english);
        await click(a,'next-button');
    }
    await show(a,'score-display');
    assert.deepEqual(answered.slice().sort(),selected.slice().sort());
    const after=await history(store,code);
    for(const [id,data] of beforePractice)assert.deepEqual(after.get(id),data);
    const newRows=[...after].filter(([id])=>!beforePractice.has(id)).map(([,row])=>row);
    assert.equal(newRows.length,1);
    assert.deepEqual(newRows[0].sessionWords.map(w=>w.english),answered);
    assert.equal(newRows[0].score,15);
    assert.equal(newRows[0].profileId,'gap');
    console.log('PASS 断练后 20 熟悉词、10 难词精选 10+5，切换全部后恢复，预览、实答、落库逐词一致');
    await checkLibrary(a,store,code);
    await checkP2(a,store,code);
    await verifyRestore(store);
    await checkPracticeSafety(open,store);
    await checkPersonalHistory(open,store,auth);
    await checkReleaseP0(open,store,auth);
    await checkReleaseP1(open,store,auth);
    await checkReleaseP2(open,store,auth);
    await checkInlineTyping(open,store,auth);
    await checkWorksheets(open,store,auth);
    await checkSharedLibraries(open,store,auth);
    await checkPracticeRecovery(open,store,auth);
    await checkStudyProgress(open,store,auth);
    await checkDraftAndReview(open,store,auth);
    await checkReviewMeanings(open,store,auth);
    await checkPronunciation(open,store,auth);
    await checkVoiceChoices(open,store,auth);
    await checkVoiceSafety(open,store,auth);
}

async function checkSharedLibraries(open,store,auth) {
    const {person,one}=releaseHelpers(open,store,auth);
    const owner=await person('作者甲'), {p,uid}=await person('编辑乙');
    await one(owner.p);
    await until(async()=> (await history(store,owner.uid)).size===1,'原有成绩');
    const before=await history(store,owner.uid);
    const base=store.doc(root+'/public/data');
    const lib=base.collection('wordLibraries').doc('shared-test');
    const unit=base.collection('wordSubsets').doc('shared-unit');
    const word=base.collection('libraryWords').doc('shared-word');
    const privateLib=store.doc(root+'/privateData/'+owner.uid+'/wordLibraries/'+lib.id);
    const original={userId:owner.uid,name:'个人资料'};
    await privateLib.create(original);
    await lib.create({userId:owner.uid,name:'共同教材'});
    await unit.create({userId:owner.uid,libraryId:lib.id,name:'共同单元'});
    await word.create({userId:owner.uid,libraryId:lib.id,subsetId:unit.id,english:'tea',chinese:'茶'});
    await click(p,'hub-tab-library');
    await click(p,'open-manage-modal-button');
    const library=p.locator('#libraries-list .library-item[data-id="shared-test"]');
    const row=p.locator('#subsets-list .modal-list-item').filter({hasText:'共同单元'});
    const done=async expected=>{
        await p.locator('#message-dialog-text').filter({hasText:expected}).waitFor();
        await closeMessage(p,expected);
    };
    await library.locator('.rename-library-button').click();
    await lib.update({name:'甲已更名'});
    await fill(p,'rename-input','过期改名');await click(p,'confirm-rename');
    await done(/词库或登录状态已变化/);
    assert.equal((await lib.get()).data().name,'甲已更名');
    await click(p,'modal-close-button');await click(p,'open-manage-modal-button');
    await library.locator('.rename-library-button').click();
    await fill(p,'rename-input','共同教材新版');await click(p,'confirm-rename');await done(/名称已更新/);
    await library.locator('span').first().click();
    await click(p,'toggle-new-subset');await fill(p,'new-subset-name-input','乙添加的单元');
    await click(p,'create-subset-button');await done(/创建成功/);
    const units=(await base.collection('wordSubsets').where('libraryId','==',lib.id).get()).docs;
    assert.deepEqual(units.map(d=>[d.data().name,d.data().userId]).sort(),[['共同单元',owner.uid],['乙添加的单元',uid]].sort());
    await row.locator('.rename-subset-button').click();await fill(p,'rename-input','共同单元新版');
    await click(p,'confirm-rename-subset');await done(/名称已更新/);
    await row.locator('span').first().click();
    await until(async()=> (await p.locator('#subset-words-input').inputValue())==='tea#茶','读取他人词条');
    await fill(p,'subset-words-input','tea#茶叶\npear#梨');await click(p,'save-subset-words-button');
    await done(/新增 1 个，更新 1 个/);
    assert.equal((await word.get()).data().chinese,'茶叶');
    await fill(p,'subset-words-input','pear#梨');
    p.once('dialog',dialog=>dialog.accept());
    await click(p,'save-subset-words-button');await done(/移除 1 个/);
    assert.ok((await word.get()).data().removedAt);
    await click(p,'words-drawer-close');
    await row.locator('.restore-words').click();await click(p,'confirm-delete-subset');await done(/恢复 1 词/);
    assert.equal((await word.get()).data().removedAt,null);
    for(const [item,kind,ref] of [[row,'subset',unit],[library,'library',lib]]){
        for(const archived of [true,false]){
            await item.locator('.delete-'+kind+'-button').click();
            await click(p,'confirm-delete-'+kind);await done(archived?/归档完成/:/恢复完成/);
            assert.equal(!!(await ref.get()).data().archivedAt,archived);
        }
    }
    await click(p,'modal-close-button');
    await click(p,'open-quick-import-button');
    await p.locator('#qi-library-select').selectOption({label:'共同教材新版'});
    await p.locator('#qi-subset-select').selectOption({label:'共同单元新版'});
    await fill(p,'qi-draft','apple 苹果\ntea 原义冲突');await click(p,'qi-preview-button');
    await click(p,'qi-save-button');await done(/新增 1 个词，保留已有 1 个词/);
    const actual=(await base.collection('libraryWords').where('subsetId','==',unit.id).get()).docs;
    assert.deepEqual(actual.map(d=>[d.data().english,d.data().chinese,d.data().userId]).sort(),
        [['apple','苹果',uid],['pear','梨',uid],['tea','茶叶',owner.uid]]);
    const second=base.collection('libraryWords').doc('second-meaning');
    const legacy=base.collection('libraryWords').doc('legacy-note');
    for(const [ref,english,chinese] of [[second,'tea','茶水'],[legacy,'book（名词）','书']])
        await ref.create({userId:owner.uid,libraryId:lib.id,subsetId:unit.id,english,chinese});
    await click(p,'open-manage-modal-button');
    await library.locator('span').first().click();await row.locator('span').first().click();
    const value=()=>p.locator('#subset-words-input').inputValue();
    await until(async()=> (await value()).includes('tea#茶水'),'旧词和同词多义');
    await fill(p,'subset-words-input',(await value()).replace('tea#茶叶','tea#茶树叶')+'\nblue#蓝色');
    await click(p,'save-subset-words-button');await done(/新增 1 个，更新 1 个，移除 0 个，未变更 4 个/);
    assert.equal((await word.get()).data().chinese,'茶树叶');
    assert.equal((await second.get()).data().chinese,'茶水');
    assert.equal((await legacy.get()).data().english,'book（名词）');
    await fill(p,'subset-words-input',(await value()).replace('tea#茶水',''));
    p.once('dialog',dialog=>dialog.accept());
    await click(p,'save-subset-words-button');await done(/移除 1 个/);
    assert.ok((await second.get()).data().removedAt);
    await click(p,'words-drawer-close');
    await row.locator('.restore-words').click();await click(p,'confirm-delete-subset');await done(/恢复 1 词/);
    assert.equal((await second.get()).data().removedAt,null);
    assert.equal((await word.get()).data().chinese,'茶树叶');
    console.log('PASS 旧词库直接增补，带中文注释的词原样保留，同词不同义分开修改、移除和恢复');
    for(const ref of [lib,unit,word])assert.equal((await ref.get()).data().userId,owner.uid);
    assert.deepEqual((await privateLib.get()).data(),original);
    assert.deepEqual(await history(store,owner.uid),before);
    assert.equal((await history(store,uid)).size,0);
    console.log('PASS 跨匿名账号公共词库改名、防覆盖、新建单元、编辑、追加、移除、归档与恢复，私有词库和成绩原样保留');
}

async function officeFixtures() {
    const Zip=createRequire(new URL('../functions/index.js',import.meta.url))('jszip');
    const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const ns='http://schemas.openxmlformats.org/';
    const zip=(main,format)=>{
        const z=new Zip();
        z.file('[Content_Types].xml',xml+'<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/'+main+'" ContentType="application/vnd.openxmlformats-officedocument.'+format+'.main+xml"/></Types>');
        z.file('_rels/.rels',xml+'<Relationships xmlns="'+ns+'package/2006/relationships"><Relationship Id="rId1" Type="'+ns+'officeDocument/2006/relationships/officeDocument" Target="'+main+'"/></Relationships>');
        return z;
    };
    const compress=z=>z.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
    const book=zip('xl/workbook.xml','spreadsheetml.sheet');
    const sheetNs=ns+'spreadsheetml/2006/main';
    book.file('xl/workbook.xml',xml+'<workbook xmlns="'+sheetNs+'" xmlns:r="'+ns+'officeDocument/2006/relationships"><sheets><sheet name="交通" sheetId="1" r:id="rId1"/><sheet name="水果" sheetId="2" r:id="rId2"/></sheets></workbook>');
    book.file('xl/_rels/workbook.xml.rels',xml+'<Relationships xmlns="'+ns+'package/2006/relationships">'+
        ['worksheets/sheet1.xml','/xl/worksheets/sheet2.xml','sharedStrings.xml'].map((target,i)=>'<Relationship Id="rId'+(i+1)+'" Type="'+ns+'officeDocument/2006/relationships/'+(i===2?'sharedStrings':'worksheet')+'" Target="'+target+'"/>').join('')+'</Relationships>');
    book.file('xl/sharedStrings.xml',xml+'<sst xmlns="'+sheetNs+'"><si><r><t>take </t></r><r><t>off</t></r></si><si><t>起飞</t></si></sst>');
    const worksheet=body=>xml+'<worksheet xmlns="'+sheetNs+'"><sheetData>'+body+'</sheetData></worksheet>';
    const row=(n,a,b)=>'<row r="'+n+'"><c r="A'+n+'" t="inlineStr"><is><t>'+a+'</t></is></c><c r="B'+n+'" t="inlineStr"><is><t>'+b+'</t></is></c></row>';
    book.file('xl/worksheets/sheet1.xml',worksheet(row(1,'英文','中文')+'<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c></row>'));
    book.file('xl/worksheets/sheet2.xml',worksheet(row(1,'english','chinese')+row(2,'pear','梨')+row(3,'apple','苹果')+row(4,'peach','桃')));
    const excel=await compress(book);
    book.file('xl/worksheets/sheet2.xml',worksheet('<row r="1"><c r="A1"><f>SUM(B1:B4)</f></c></row>'));
    const formula=await compress(book);
    const doc=zip('word/document.xml','wordprocessingml.document');
    const para=t=>'<w:p><w:r><w:t>'+t+'</w:t></w:r></w:p>';
    doc.file('word/document.xml',xml+'<w:document xmlns:w="'+ns+'wordprocessingml/2006/main"><w:body>'+para('Unit 1')+
        '<w:p><w:r><w:t>blue sky</w:t><w:tab/><w:t>蓝天</w:t></w:r></w:p><w:tbl><w:tr><w:tc>'+para('sun')+'</w:tc><w:tc>'+para('太阳')+'</w:tc></w:tr></w:tbl></w:body></w:document>');
    return {excel,formula,word:await compress(doc)};
}

async function checkP2(p,store,code){
    const before=await history(store,code);
    const {word,excel,formula}=await officeFixtures();
    const base=store.doc(root+'/public/data');
    const collection=name=>base.collection(name);
    const rows=async (name,field,id)=>(await collection(name).where(field,'==',id).get()).docs;
    const target=async name=>{
        const matches=await rows('wordLibraries','name',name);
        assert.equal(matches.length,1);
        const units=await rows('wordSubsets','libraryId',matches[0].id);
        const data=await rows('libraryWords','libraryId',matches[0].id);
        return {lib:matches[0],units,data,byName:Object.fromEntries(units.map(u=>[u.data().name,
            data.filter(w=>w.data().subsetId===u.id).map(w=>w.data().english+'#'+w.data().chinese).sort()]))};
    };
    const snapshot=async tag=>{
        const modal=p.locator('#'+(tag.startsWith('analysis')?'analysis-modal':'quick-import-modal')+' .modal-content');
        const layout=await modal.evaluate(el=>[el,...el.querySelectorAll('#analysis-body,.qi-body,#qi-preview,#qi-save-bar,.analysis-section')].filter(n=>n.clientWidth).map(n=>[n.id || n.className,n.scrollWidth-n.clientWidth]));
        assert.ok(layout.every(([,extra])=>extra<=1),tag+JSON.stringify(layout));
        if(process.env.VOCAB_CAPTURE_DIR)await p.screenshot({path:process.env.VOCAB_CAPTURE_DIR+'/p2-'+tag+'.png',animations:'disabled'});
    };
    const file=async(name,buffer,mimeType='application/octet-stream')=>p.locator('#qi-file-input').setInputFiles({name,mimeType,buffer});
    const status=async text=>p.locator('#qi-status').filter({hasText:text}).waitFor();
    const preview=async text=>{
        await fill(p,'qi-draft',text);
        assert.equal(await p.locator('#qi-save-button').isVisible(),false);
        await click(p,'qi-preview-button');
    };
    const api=[];
    p.on('request',r=>{if(r.url().endsWith('/api'))api.push(r.postDataJSON());});
    await p.setViewportSize({width:390,height:844});
    await click(p,'hub-tab-library');
    await click(p,'open-quick-import-button');
    await file('课文.docx',word);
    await isText(p,'qi-preview-count','2');
    assert.deepEqual(await p.locator('#qi-preview-list li').allTextContents(),['blue sky — 蓝天','sun — 太阳']);
    await file('有公式.xlsx',formula);
    await status('含公式');
    assert.match(await p.locator('#qi-draft').inputValue(),/blue sky/);
    assert.equal(await p.locator('#qi-save-button').isVisible(),false);
    await file('课本.xlsx',excel);
    await isText(p,'qi-preview-count','4');
    await click(p,'qi-ai-analyze');
    await show(p,'qi-ai-confirm');
    assert.deepEqual(await p.locator('#qi-ai-text summary').allTextContents(),['交通 · 1 词','水果 · 3 词']);
    assert.equal(api.filter(r=>['translate','analyzeStructure','extractText','importVocabulary'].includes(r.action)).length,0);
    await p.locator('#qi-ai-text summary').last().click();
    await p.locator('#qi-ai-confirm').scrollIntoViewIfNeeded();
    await snapshot('groups');
    await click(p,'qi-back');
    await show(p,'qi-save-button');
    await click(p,'qi-ai-analyze');
    await click(p,'qi-ai-confirm');
    await closeMessage(p,/已创建 2 个单元。新增 4 个词/);
    const stored=await target('课本');
    assert.equal(stored.data.length,4);
    assert.deepEqual(stored.byName,{'交通':['take off#起飞'],'水果':['apple#苹果','peach#桃','pear#梨']});
    console.log('PASS 本机解压 DOCX 正文和表格、拒绝公式保留草稿、XLSX 两张表逐词确认 1+3 分组，未发起 AI 请求');

    await click(p,'open-quick-import-button');
    await file('page.png',Buffer.from('local fixture'),'image/png');
    await status('第 2 行');
    assert.match(await p.locator('#qi-draft').inputValue(),/未识别/);
    await preview('pear 梨\nrun\nmissing');
    await status('缺少可靠释义');
    assert.deepEqual(await p.locator('#qi-preview-list li').allTextContents(),['pear — 梨','run — 跑步','missing — 释义未获取']);
    assert.equal(await p.locator('#qi-save-button').isVisible(),false);
    await preview('pear 梨\nrun\npen 笔\nbook 书');
    await click(p,'qi-ai-analyze');
    await show(p,'qi-ai-confirm');
    assert.deepEqual(await p.locator('#qi-ai-text li').allTextContents(),['run — 跑步','pen — 笔','pear — 梨','book — 书']);
    await fill(p,'qi-proposed-name','课堂练习');
    await click(p,'qi-ai-confirm');
    await closeMessage(p,/新增 4 个词/);
    assert.deepEqual((await target('课堂练习')).byName,{'动作':['run#跑步'],'物品':['book#书','pear#梨','pen#笔']});
    assert.deepEqual(api.filter(r=>r.action==='translate').map(r=>r.data.words),[['run','missing'],['run']]);
    console.log('PASS 模拟图片识别、逐行修复、翻译漏词阻止写入、按不连续编号还原分组，确认后逐词落库');

    await click(p,'open-quick-import-button');
    await p.locator('#qi-library-select').selectOption({label:'课本'});
    await p.locator('#qi-subset-select').selectOption({label:'水果'});
    await preview('Apple 旧义冲突\ngrape 葡萄\nGRAPE 葡萄');
    await status('已合并 1 条');
    await click(p,'qi-save-button');
    await closeMessage(p,/新增 1 个词，保留已有 1 个词.*保留原义.*Apple/);
    const appended=await target('课本');
    assert.equal(appended.data.length,5);
    for(const original of [stored.lib,...stored.units,...stored.data])assert.deepEqual((await original.ref.get()).data(),original.data());
    assert.deepEqual(appended.byName,{'交通':['take off#起飞'],'水果':['apple#苹果','grape#葡萄','peach#桃','pear#梨']});
    assert.equal(api.filter(r=>r.action==='importVocabulary').length,3);
    assert.deepEqual(await history(store,code),before);
    console.log('PASS 重新打开后追加、重复词和冲突释义保留，原词库和学习记录逐字段一致');

    await click(p,'analysis-quick-btn');
    await show(p,'analysis-start');
    await snapshot('analysis');
    await click(p,'analysis-close-button');
    await p.setViewportSize({width:320,height:568});
    await click(p,'settings-gear-button');
    await p.locator('#dark-mode-toggle').check();
    await click(p,'settings-close-button');
    await click(p,'open-quick-import-button');
    await preview('pear 梨\nrun 跑步');
    await p.locator('#qi-save-button').scrollIntoViewIfNeeded();
    await snapshot('draft-dark');
    await click(p,'qi-close-button');
    await click(p,'analysis-quick-btn');
    await p.locator('#analysis-start').scrollIntoViewIfNeeded();
    await snapshot('analysis-dark');
    assert.ok(await p.locator('#analysis-body').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    assert.equal(await p.locator('html').getAttribute('data-theme'),'dark');
    console.log('PASS 390 像素浅色和 320 像素深色导入与分析弹窗、图表及按钮无横向溢出');
    const suggested=await p.locator('.analysis-words').innerText();
    const expected=suggested.split(' · ');
    assert.ok(expected.length>0 && expected.length<=10);
    await click(p,'analysis-start');
    await isText(p,'progress','第 1 / '+expected.length+' 题');
    const prompt=await p.locator('#chinese-prompt').innerText();
    const candidates=[...before.values()].flatMap(row=>row.sessionWords??[])
        .filter(w=>w.chinese?.replace(w.english,'____')===prompt).map(w=>w.english);
    assert.ok(candidates.some(word=>expected.includes(word)),prompt+' 属于预览');
    await click(p,'back-to-menu-button');
    await closeMessage(p,/未答题/);
    assert.deepEqual(await history(store,code),before);
    console.log('PASS 窄屏学习分析推荐词进入拼写，首题来自预览，未答题退出不新增记录');
}

// 额外两个隔离会话，验证旧结算页、保存等待、拒绝后刷新及回执丢失。
async function checkPracticeSafety(open,store) {
    const code='safe-practice';
    const a=await open({width:1366,height:768});
    await ready(a);
    await fill(a,'welcome-user-input','学员甲');await click(a,'welcome-user-btn');
    await closeMessage(a,/欢迎/);
    await click(a,'settings-gear-button');
    await a.locator('#auto-speak-checkbox').uncheck();
    await fill(a,'sync-code-input',code);await click(a,'set-sync-button');await click(a,'create-space');
    await closeMessage(a,/同步已连接/);
    await click(a,'invite-device');
    const invite=await a.locator('#message-dialog-text strong').innerText();
    await closeMessage(a,/配对码/);await click(a,'settings-close-button');
    const b=await open({width:390,height:844});
    await ready(b);await fill(b,'welcome-sync-input',code);await click(b,'welcome-sync-btn');
    await fill(b,'pair-code',invite);await click(b,'pair-confirm');await closeMessage(b,/同步已连接/);
    const profiles=store.collection(root+'/users/'+code+'/profiles');
    const original=(await profiles.get()).docs[0].id;
    await profiles.doc('second').create({name:'学员乙',legacyNames:[]});
    const begin=async words=>{
        await click(a,'hub-tab-custom');await fill(a,'word-input',words);
        const mode=a.locator('#hub-custom-modes-grid [data-mode="spelling"]');
        if(await mode.getAttribute('aria-pressed')!=='true')await mode.click();
        await click(a,'hub-custom-launch-btn');await show(a,'english-input');
    };
    await begin('fish#鱼');await answer(a,'mouse');
    await fill(a,'english-input','fish');await click(a,'next-button');
    await show(a,'retest-session-wrong-btn');
    const first=await history(store,code);
    assert.deepEqual([...first.values()].map(s=>[s.profileId,s.score]),[[original,0]]);
    await click(b,'settings-gear-button');
    await b.locator('#settings-user-list [data-id="'+original+'"] .archive-user-btn').click();
    await click(b,'confirm-profile-archive');
    await isText(a,'current-user-display','学员乙');
    await show(a,'completion-owner-note');
    assert.equal(await a.locator('#retest-session-wrong-btn').count(),0);
    assert.deepEqual(await history(store,code),first);
    console.log('PASS 两设备归档后原题重测立即失效，原档案逐字段未变');
    await click(a,'restart-button');
    await begin('cat#猫\ndog#狗');
    const word=async()=>({'猫':'cat','狗':'dog'})[(await a.locator('#chinese-prompt').innerText()).trim()];
    const firstAnswer=await word();
    await answer(a,firstAnswer);await click(a,'next-button');await isText(a,'progress','第 2 / 2 题');
    assert.notEqual(await word(),firstAnswer);
    await a.evaluate(()=>window.holdPractice=true);
    await click(a,'back-to-menu-button');await show(a,'quiz-leave');
    assert.deepEqual(await history(store,code),first);
    await click(a,'leave-finish');
    await a.waitForFunction(()=>typeof window.resumePractice==='function');
    assert.equal(await a.locator('#quiz-section').evaluate(el=>el.inert),true);
    await a.keyboard.type('dog');await a.keyboard.press('Enter');
    await a.evaluate(()=>window.resumePractice());
    await show(a,'score-display');
    assert.match(await a.locator('#score-display').innerText(),/共 1 道/);
    const after=await history(store,code);
    const added=[...after].filter(([id])=>!first.has(id)).map(([,s])=>s);
    assert.deepEqual(added.map(s=>[s.profileId,s.totalWords,s.sessionWords.map(w=>w.english)]),[['second',1,[firstAnswer]]]);
    await click(a,'restart-button');
    console.log('PASS 真实点击提前返回，等待写入时键盘无法追加答案，结算与实际明细一致');

    const failOnce=async effect=>{
        await begin('tea#茶');await answer(a,'tea');
        await a.evaluate(which=>window.failPractice=which,effect);
        await click(a,'next-button');
        await closeMessage(a,/本机保留/);await show(a,'retry-practice');
        return a.evaluate(()=>window.observedId);
    };
    const failedId=await failOnce('before');
    assert.deepEqual(await history(store,code),after);
    await a.reload();await isText(a,'current-user-display','学员乙');
    await show(a,'retry-practice');await click(a,'retry-practice');
    await a.locator('#pending-practice').waitFor({state:'hidden'});
    const restored=await history(store,code);
    assert.deepEqual([...restored].filter(([id])=>!after.has(id)).map(([id,s])=>
        [id,s.profileId,s.sessionWords[0].english,s.score]),[[failedId,'second','tea',1]]);
    for(const [id,s] of after)assert.deepEqual(restored.get(id),s);
    console.log('PASS 保存被拒后刷新，从 IndexedDB 恢复待存原件，沿用同一 ID 补存一次');
    const lostId=await failOnce('after');
    const stored=await history(store,code);
    assert.deepEqual([...stored.keys()].filter(id=>!restored.has(id)),[lostId]);
    await click(a,'retry-practice');await a.locator('#pending-practice').waitFor({state:'hidden'});
    assert.deepEqual(await history(store,code),stored);
    await a.reload();await isText(a,'current-user-display','学员乙');
    const left=await a.evaluate(async()=>{
        const req=indexedDB.open('vocabulary-pending-practice');
        const db=await new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)});
        const count=db.transaction('pending').objectStore('pending').count();
        try{return await new Promise((resolve,reject)=>{count.onsuccess=()=>resolve(count.result);count.onerror=()=>reject(count.error)});}
        finally{db.close()}
    });
    assert.equal(left,0);
    console.log('PASS 写入成功但回执丢失，重试不新增、不改写，已确认的本机待存副本清零');
    assert.equal(await b.locator('#invite-device').isVisible(),false);
    await click(b,'manage-devices');await fill(b,'device-label','书房平板');
    await click(b,'save-device-label');
    await b.locator('#authorized-devices').filter({hasText:'书房平板'}).waitFor();
    await closeMessage(b,/只能管理本机|只有创建者/);
    await click(b,'settings-close-button');
    await click(b,'hub-tab-custom');await fill(b,'word-input','owl#猫头鹰');
    const spelling=b.locator('#hub-custom-modes-grid [data-mode="spelling"]');
    if(await spelling.getAttribute('aria-pressed')!=='true')await spelling.click();
    await click(b,'hub-custom-launch-btn');
    await show(b,'english-input');await answer(b,'owl');
    await show(b,'next-button');
    await click(a,'settings-gear-button');await click(a,'manage-devices');
    await a.locator('#authorized-devices > div').filter({hasText:'书房平板'}).locator('.revoke-device').click();
    await click(a,'confirm-revoke');
    await a.locator('#authorized-devices').waitFor();
    assert.equal(await a.locator('.revoke-device').count(),0);
    await closeMessage(a,/创建者/);
    await click(a,'settings-close-button');
    await closeMessage(b,/未确认的练习仍归原空间/);
    await ready(b);
    assert.equal(await b.locator('#pending-practice').isVisible(),false);
    assert.equal(await b.locator('#quiz-section').isVisible(),false);
    assert.equal(await b.evaluate(()=>localStorage.getItem('vocabSyncCode')),null);
    await fill(b,'welcome-sync-input',code);await click(b,'welcome-sync-btn');
    await show(b,'pair-code');
    await closeMessage(b,/授权已撤销/);
    assert.deepEqual(await history(store,code),stored);
    console.log('PASS 双设备标记、撤销、在线切回本机，旧身份须重新配对，共享历史逐字段不变');

    const uid=(await store.doc(root+'/syncGroups/'+code).get()).data().ownerUid;
    const privateBase=root+'/privateData/'+uid;
    await click(a,'hub-tab-library');
    await a.locator('#library-scope').selectOption('private');
    await click(a,'open-quick-import-button');
    assert.match(await a.locator('#quick-import-modal .library-visibility').innerText(),/私有词库/);
    await fill(a,'qi-draft','## 学校\ntea#茶\nmilk#牛奶\n## 家里\nbook#书');
    await click(a,'qi-preview-button');await click(a,'qi-ai-analyze');
    await fill(a,'qi-proposed-name','个人教材');
    await click(a,'qi-ai-confirm');await closeMessage(a,/已创建 2 个单元。新增 3 个词/);
    const privateDocs=async kind=>(await store.collection(privateBase+'/'+kind).get()).docs;
    const [lib]=await privateDocs('wordLibraries');
    assert.equal(lib.data().name,'个人教材');
    assert.equal((await store.collection(root+'/public/data/wordLibraries').where('name','==','个人教材').get()).size,0);
    await click(a,'select-library-for-practice-button');
    await a.locator('.library-header').click();
    await a.locator('.subset-node').filter({hasText:'学校'}).locator('.subset-checkbox').check();
    await isText(a,'selected-word-count','2');await click(a,'confirm-library-selection-button');
    await click(a,'open-manage-modal-button');
    const library=a.locator('#libraries-list .library-item').filter({hasText:'个人教材'});
    const unit=a.locator('#subsets-list .modal-list-item').filter({hasText:'学校'});
    await library.locator('span').first().click();
    await unit.locator('span').first().click();
    await until(async()=> (await a.locator('#subset-words-input').inputValue()).includes('tea#茶'),'已读单元');
    await fill(a,'subset-words-input','tea#茶叶\nmilk#牛奶');
    await click(a,'save-subset-words-button');await closeMessage(a,/更新 1 个/);
    const selected=()=>a.evaluate(uid=>JSON.parse(localStorage.getItem('selectedLibraryWordsCache:'+uid)),uid);
    assert.deepEqual((await selected()).map(w=>[w.english,w.chinese]),[['milk','牛奶'],['tea','茶叶']]);
    await click(a,'modal-close-button');await a.reload();
    await isText(a,'current-user-display','学员乙');
    assert.equal(await a.locator('#library-scope').inputValue(),'private');
    await a.locator('#selected-library-display').filter({hasText:'个人教材'}).waitFor();
    const contents=async()=>new Map((await privateDocs('libraryWords')).map(d=>[d.id,d.data()]));
    const activeWords=await contents();
    await click(a,'open-manage-modal-button');
    await library.locator('.delete-library-button').click();
    await click(a,'confirm-delete-library');
    await a.locator('#message-dialog-text').filter({hasText:'归档完成'}).waitFor();
    await closeMessage(a,/归档完成/);
    assert.deepEqual(await selected(),[]);
    assert.ok((await lib.ref.get()).data().archivedAt);
    await library.locator('.delete-library-button').click();await click(a,'confirm-delete-library');
    await a.locator('#message-dialog-text').filter({hasText:'恢复完成'}).waitFor();
    await closeMessage(a,/恢复完成/);
    assert.equal((await lib.ref.get()).data().archivedAt,null);
    assert.deepEqual(await contents(),activeWords);
    assert.deepEqual(await history(store,code),stored);
    console.log('PASS 私有导入、选词、编辑释义、刷新、归档及恢复，原词条和学习历史逐项一致');

    await click(a,'modal-close-button');
    await click(a,'settings-gear-button');await click(a,'invite-device');
    const again=await a.locator('#message-dialog-text strong').innerText();
    await closeMessage(a,/配对码/);
    await b.reload();await ready(b);
    await fill(b,'welcome-sync-input',code);await click(b,'welcome-sync-btn');
    await fill(b,'pair-code',again);await click(b,'pair-confirm');
    await closeMessage(b,/同步已连接/);
    await show(b,'retry-practice');
    assert.deepEqual(await history(store,code),stored);
    await click(b,'retry-practice');
    await b.locator('#pending-practice').waitFor({state:'hidden'});
    const retried=await history(store,code);
    for(const [id,data] of stored)assert.deepEqual(retried.get(id),data);
    const recovered=[...retried].filter(([id])=>!stored.has(id));
    assert.deepEqual(recovered.map(([,r])=>[r.profileId,r.score,r.sessionWords.map(w=>w.english)]),[['second',1,['owl']]]);
    assert.equal(retried.size,stored.size+recovered.length);
    console.log('PASS 答题中途撤销后原答题留在本机，刷新重新配对后仅补存原空间原档案一次');

    // 同样在两台已连接设备上撤权，第二次中断时仍有未答题，必须保留整份草稿。
    await click(b,'hub-tab-custom');await fill(b,'word-input','cat#猫\nowl#猫头鹰');
    if(await spelling.getAttribute('aria-pressed')!=='true')await spelling.click();
    await click(b,'hub-custom-launch-btn');await show(b,'english-input');
    const deviceWord=async()=>({'猫':'cat','猫头鹰':'owl'})[await b.locator('#chinese-prompt').innerText()];
    const firstWord=await deviceWord();await answer(b,firstWord);await click(b,'next-button');
    const secondWord=await deviceWord();assert.notEqual(firstWord,secondWord);
    await fill(b,'english-input',secondWord.slice(0,2));
    await click(b,'back-to-menu-button');await show(b,'quiz-leave');
    const [{id:partialId}]=(await readPracticeDrafts(b)).items;
    await click(a,'manage-devices');await a.locator('.revoke-device').click();await click(a,'confirm-revoke');
    await a.locator('#authorized-devices').waitFor();await closeMessage(a,/创建者/);
    await closeMessage(b,/重新配对.*本机进度/);await ready(b);
    assert.equal(await b.locator('#quiz-leave').isVisible(),false);
    const local=await readPracticeDrafts(b);
    assert.deepEqual(local.queued,[]);
    assert.deepEqual(local.items.map(d=>[d.id,d.owner.profileId,d.answered,d.total]),[[partialId,'second',1,2]]);
    await click(a,'invite-device');
    const renewed=await a.locator('#message-dialog-text strong:visible').innerText();
    await closeMessage(a,/配对码/);await click(a,'settings-close-button');
    await b.reload();await ready(b);await fill(b,'welcome-sync-input',code);await click(b,'welcome-sync-btn');
    await fill(b,'pair-code',renewed);await click(b,'pair-confirm');await closeMessage(b,/同步已连接/);
    await show(b,'practice-drafts');await b.locator('.resume-draft').click();await show(b,'english-input');
    assert.equal(await deviceWord(),secondWord);
    assert.equal(await b.locator('#english-input').inputValue(),secondWord.slice(0,2));
    assert.deepEqual(await history(store,code),retried);
    await answer(b,secondWord);await click(b,'next-button');await show(b,'score-display');
    const completed=await history(store,code);
    for(const [id,record] of retried)assert.deepEqual(completed.get(id),record);
    assert.deepEqual([...completed].filter(([id])=>!retried.has(id)).map(([id,r])=>
        [id,r.profileId,r.score,r.totalWords,...r.sessionWords.map(w=>w.english)]),
        [[partialId,'second',2,2,firstWord,secondWord]]);
    assert.deepEqual(await readPracticeDrafts(b),{items:[],steps:0,papers:0,queued:[]});
    console.log('PASS 返回框等待选择时撤销设备，重新配对恢复第二题半词，已判分题与续答同号仅存一场');
}

async function checkPersonalHistory(open,store,auth){
    const known=new Set((await auth.listUsers()).users.map(u=>u.uid));
    const p=await open({width:390,height:844});
    await ready(p);
    await fill(p,'welcome-user-input','分批测试');
    await click(p,'welcome-user-btn');
    await closeMessage(p,/欢迎/);
    const users=(await auth.listUsers()).users.filter(u=>!known.has(u.uid));
    assert.equal(users.length,1);
    const uid=users[0].uid;
    const base=store.doc(root+'/users/'+uid);
    const [profile]=await base.collection('profiles').listDocuments();
    const words=Array.from({length:101},(_,i)=>'term'+String.fromCharCode(97+Math.floor(i/26),97+i%26));
    const batch=store.batch();
    words.forEach((english,i)=>batch.create(base.collection('practiceSessions').doc('practice-'+i),{
        userId:uid,profileId:profile.id,profileName:'分批测试',practiceMode:'单词拼写',mode:'spelling',
        score:0,totalWords:1,accuracy:0,endTime:new Date(Date.UTC(2025,6,1)-i*10000),
        sessionWords:[{english,chinese:'测试词'+i,wasCorrect:false,timeTakenSeconds:1}]
    }));
    await batch.commit();
    // 个人空间无需返回首页或刷新即可接收另一个客户端写入的记录。
    await isText(p,'wrong-words-count-display','101');
    const before=await history(store,uid);
    assert.equal(before.size,words.length);
    await click(p,'hub-tab-wrong');
    const boxes=p.locator('.wrong-session-checkbox');
    assert.equal(await boxes.count(),50);
    await isText(p,'hub-wrong-stat-tag','已选 101/101 组 (共 101 词)');
    await click(p,'hub-wrong-btn-latest-3');
    await click(p,'hub-wrong-btn-invert');
    await isText(p,'hub-wrong-stat-tag','已选 98/101 组 (共 98 词)');
    await p.locator('#hub-wrong-modes-grid [data-mode="spelling"]').click();
    await click(p,'hub-wrong-launch-btn');
    await isText(p,'progress','第 1 / 98 题');
    await click(p,'back-to-menu-button');
    await closeMessage(p,/未答题/);
    await click(p,'hub-tab-wrong');
    await click(p,'wrong-load-more');await click(p,'wrong-load-more');
    assert.equal(await boxes.count(),101);
    assert.deepEqual(await boxes.evaluateAll(nodes=>nodes.map(box=>[box.value,box.checked])),
        words.map((_,i)=>['practice-'+i,i>=3]));
    assert.equal(await p.locator('.session-words-list li').count(),0);
    await p.locator('#inline-wrong-words-sessions-list .session-header').last().click();
    assert.match(await p.locator('.session-words-list.show').innerText(),/测试词100/);
    assert.deepEqual(await history(store,uid),before);
    console.log('PASS 窄屏个人空间实时接收 101 场，仅渲染 50 组仍可启动反选的 98 词，展开最后一组，原件逐条一致');
}

function releaseHelpers(open,store,auth) {
    const person=async (label,{answerReplay=true}={})=>{
        const known=new Set((await auth.listUsers()).users.map(u=>u.uid));
        const p=await open({width:1366,height:810});
        await ready(p);await fill(p,'welcome-user-input',label);
        await click(p,'welcome-user-btn');await closeMessage(p,/欢迎/);
        await isText(p,'current-user-display',label);
        const created=(await auth.listUsers()).users.filter(u=>!known.has(u.uid));
        assert.equal(created.length,1);
        const uid=created[0].uid;
        const profiles=store.collection(root+'/users/'+uid+'/profiles');
        const [ref]=await profiles.listDocuments();
        await click(p,'settings-gear-button');await p.locator('#auto-speak-checkbox').uncheck();
        if(!answerReplay)await p.locator('#answer-replay-checkbox').uncheck();
        await click(p,'settings-close-button');
        return {p,uid,ref,profiles};
    };
    const begin=async(p,items)=>{
        await click(p,'hub-tab-custom');await fill(p,'word-input',items);
        const mode=p.locator('#hub-custom-modes-grid [data-mode="spelling"]');
        if(await mode.getAttribute('aria-pressed')!=='true')await mode.click();
        await click(p,'hub-custom-launch-btn');await show(p,'english-input');
    };
    const one=async p=>{
        await begin(p,'owl#猫头鹰');await isText(p,'chinese-prompt','猫头鹰');
        await answer(p,'owl');await click(p,'next-button');await show(p,'score-display');
    };

    return {person,begin,one};
}

async function checkReleaseP0(open,store,auth) {
    const {person,one}=releaseHelpers(open,store,auth);
    {
        const {p,uid,ref}=await person('本机甲');
        const code='preflight-quota';
        await click(p,'settings-gear-button');
        await fill(p,'sync-code-input',code);await click(p,'set-sync-button');await click(p,'create-space');
        await closeMessage(p,/同步已连接/);
        const inFamily=store.doc(root+'/users/'+code+'/profiles/'+ref.id);
        assert.equal((await inFamily.get()).data().name,'本机甲');
        await click(p,'clear-sync-button');await click(p,'confirm-clear-sync');
        await isText(p,'settings-sync-status','未设置');
        await isText(p,'current-user-display','本机甲');
        await inFamily.update({name:'家庭甲'});
        assert.equal((await ref.get()).data().name,'本机甲');
        // 只模拟写入同步码时浏览器存储配额耗尽，网络、身份和数据库用实际模拟器。
        await p.evaluate(()=>{
            const save=Storage.prototype.setItem;
            Storage.prototype.setItem=function(k,v){
                if(k==='vocabSyncCode'){Storage.prototype.setItem=save;throw new DOMException('模拟存储空间不足','QuotaExceededError')}
                return save.call(this,k,v);
            };
        });
        await fill(p,'sync-code-input',code);await click(p,'set-sync-button');await click(p,'join-only');
        await show(p,'message-dialog');
        await closeMessage(p,/暂未连接/);
        const status=await p.locator('#settings-sync-status').innerText();
        await click(p,'settings-close-button');
        const displayed=await p.locator('#current-user-display').innerText();
        const remembered=await p.evaluate(()=>localStorage.getItem('vocabSyncCode'));
        await one(p);
        const home=await history(store,uid),family=await history(store,code);

        assert.deepEqual([status,displayed,remembered],['未设置','本机甲',null]);
        const results=rows=>[...rows.values()].map(s=>[s.profileId,s.profileName,s.score,s.sessionWords.map(w=>w.english)]);
        assert.deepEqual(results(home),[[ref.id,'本机甲',1,['owl']]]);
        assert.deepEqual(results(family),[]);

        await click(p,'restart-button');
        await click(p,'settings-gear-button');
        await p.evaluate(()=>{
            const save=Storage.prototype.setItem;
            Storage.prototype.setItem=function(k,v){
                if(k==='currentUserProfile'||k.startsWith('vocabProfile:'))throw new DOMException('模拟偏好拒写','SecurityError');
                return save.call(this,k,v);
            };
        });
        await fill(p,'sync-code-input',code);await click(p,'set-sync-button');await click(p,'join-only');
        await closeMessage(p,/同步已连接/);
        await isText(p,'settings-sync-status','已同步');
        await show(p,'profile-preference-warning');
        await click(p,'settings-close-button');
        await isText(p,'current-user-display','家庭甲');
        await one(p);
        assert.deepEqual(await history(store,uid),home);
        assert.deepEqual(results(await history(store,code)),[[ref.id,'家庭甲',1,['owl']]]);
        await p.context().close();
        console.log('PASS 同步码配额失败只写本机，重连后偏好拒写只写已核对的共享档案');
    }
    {
        // 上一代代码创建时只有 name 和 createdAt，改名只改 name，练习只带 profileName。
        const {p,uid,ref,profiles}=await person('原学员新名');
        const code='legacy-preflight';
        const start=new Date('2025-02-04T10:00:00Z'),end=new Date(+start+2000);
        const original={name:'旧名',createdAt:new Date('2025-01-01T00:00:00Z')};
        await ref.set(original);
        const rows=store.collection(root+'/users/'+uid+'/practiceSessions');
        const session={userId:uid,profileName:'旧名',practiceMode:'单词拼写',startTime:start,endTime:end,totalDurationSeconds:2,
            score:0,totalWords:1,accuracy:0,sessionWords:[{english:'owl',chinese:'猫头鹰',wasCorrect:false,timeTakenSeconds:2}]};
        await rows.doc('legacy').create(session);
        await ref.update({name:'原学员新名'});
        const newPerson=profiles.doc('reused-name');
        await newPerson.create({name:'旧名',createdAt:new Date('2025-04-10T00:00:00Z')});
        const before=await history(store,uid);
        const beforeProfiles=(await profiles.get()).docs.map(d=>[d.id,d.data()]);
        await p.reload();await isText(p,'current-user-display','原学员新名');
        await p.locator('#loader').waitFor({state:'hidden'});await until(async()=>/需核实所属档案/.test(await p.locator('#history-status').textContent()),'旧记录归属提示');
        const wrong1=await p.locator('#wrong-words-count-display').textContent();
        const missing=await p.locator('#history-status').textContent();
        await click(p,'settings-gear-button');
        await p.locator('#history-review summary').click();
        await show(p,'history-review-list');
        const audit=await p.locator('#history-review-list li').allTextContents();
        assert.equal(audit.length,1);
        assert.match(audit[0],/练习早于同名档案的创建时间 · 记录编号 legacy/);
        assert.doesNotMatch(audit[0],/owl|猫头鹰/);
        await p.locator('#settings-user-list [data-id="reused-name"] .user-name').click();
        await closeMessage(p,/已切换/);
        const wrong2=await p.locator('#wrong-words-count-display').textContent();
        await fill(p,'sync-code-input',code);await click(p,'set-sync-button');await click(p,'create-space');
        await show(p,'message-dialog');
        const notice=await p.locator('#message-dialog-text').innerText();
        const dest=await history(store,code);
        assert.deepEqual(await history(store,uid),before);
        assert.deepEqual((await profiles.get()).docs.map(d=>[d.id,d.data()]),beforeProfiles);

        assert.deepEqual([wrong1,wrong2],['0','0']);
        assert.match(missing,/有 1 条记录需核实所属档案/);
        assert.match(notice,/无法确定所属档案/);
        assert.deepEqual([...dest.keys()],[]);
        assert.deepEqual((await store.collection(root+'/users/'+code+'/profiles').get()).docs.map(d=>d.id),[]);
        await p.context().close();
        console.log('PASS 改名后新人复用旧名，早期记录明确待核实，两个档案不误计且不复制');
    }

    for(const answered of [false,true]){
        const {p,uid,ref}=await person('原学员');
        const base=store.doc(root+'/privateData/'+uid);
        await base.collection('wordLibraries').doc('private').create({name:'虚拟私有词库',userId:uid});
        await base.collection('wordSubsets').doc('unit').create({name:'虚拟单元',libraryId:'private',userId:uid});
        const word=base.collection('libraryWords').doc('word');
        await word.create({english:'owl',chinese:'模拟私有资料',libraryId:'private',subsetId:'unit',userId:uid});
        const before=(await word.get()).data();
        await click(p,'hub-tab-library');await p.locator('#library-scope').selectOption('private');
        await click(p,'select-library-for-practice-button');await p.locator('.library-header').click();
        await p.locator('.subset-node').filter({hasText:'虚拟单元'}).locator('.subset-checkbox').check();
        await isText(p,'selected-word-count','1');await click(p,'confirm-library-selection-button');
        await p.locator('#hub-library-modes-grid [data-mode="spelling"]').click();
        await click(p,'hub-library-launch-btn');await isText(p,'chinese-prompt','模拟私有资料');
        if(answered){
            await answer(p,'owl');await show(p,'next-button');
        }
        assert.equal(new URL(p.url()).hostname,'127.0.0.1');
        const beforeUsers=new Set((await auth.listUsers()).users.map(u=>u.uid));
        // 只允许模拟器退出。确认新身份已生效，再核对界面和持久化数据。
        await p.evaluate(async()=>{
            const sdk=await import('/firebase-auth.js'),a=sdk.getAuth();
            if(a.emulatorConfig?.host!=='127.0.0.1')throw Error('local auth emulator required');
            await sdk.signOut(a);
        });
        await until(()=>p.evaluate(async original=>{
            const a=(await import('/firebase-auth.js')).getAuth();
            return !!a.currentUser && a.currentUser.uid!==original;
        },uid),'新的模拟身份');
        const newUsers=(await auth.listUsers()).users.filter(u=>!beforeUsers.has(u.uid));
        assert.equal(newUsers.length,1);
        await isText(p,'current-user-display','未选择');
        await show(p,'welcome-user-input');
        assert.equal(await p.locator('#quiz-section').isVisible(),false);
        assert.equal(await p.locator('#english-input').isVisible(),false);
        assert.equal(await p.locator('#english-input').inputValue(),'');
        assert.equal(await p.locator('#chinese-prompt').textContent(),'');
        assert.equal(await p.locator('body').textContent().then(s=>s.includes('模拟私有资料')),false);
        assert.equal(await p.locator('#pending-practice').isVisible(),false);
        const queued=()=>p.evaluate(async()=>{
            const req=indexedDB.open('vocabulary-pending-practice');
            const db=await new Promise((res,rej)=>{req.onsuccess=()=>res(req.result);req.onerror=()=>rej(req.error)});
            try{
                const all=db.transaction('pending').objectStore('pending').getAll();
                return await new Promise((res,rej)=>{all.onsuccess=()=>res(all.result);all.onerror=()=>rej(all.error)});
            }finally{db.close()}
        });
        if(answered)await until(async()=>(await queued()).length===1,'原身份待存');
        const jobs=await queued();
        assert.deepEqual(jobs.map(({owner,record})=>[owner.userId,owner.path,owner.profileId,record.userId,
            record.profileId,record.score,record.sessionWords.map(w=>w.english)]),
            answered?[[uid,root+'/users/'+uid,ref.id,uid,ref.id,1,['owl']]]:[]);
        await fill(p,'welcome-user-input','新学员');await click(p,'welcome-user-btn');await closeMessage(p,/欢迎/);
        await isText(p,'current-user-display','新学员');
        assert.equal(await p.locator('#pending-practice').isVisible(),false);
        assert.deepEqual(await queued(),jobs);
        assert.deepEqual((await word.get()).data(),before);
        for(const id of [uid,newUsers[0].uid])assert.deepEqual([...(await history(store,id)).keys()],[]);
        await p.context().close();
        console.log(answered?'PASS 切换身份时已判分私有题仅在原身份待存，新身份不能查看或补存':
            'PASS 切换身份清空私有题面并停止答题，未作答不产生记录，词库原件不变');
    }
}

async function checkReleaseP1(open,store,auth) {
    const {person,begin,one}=releaseHelpers(open,store,auth);
    const anotherTab=async p=>{
        const q=await p.context().newPage();
        q.setDefaultTimeout(7500);
        q.on('pageerror',e=>{throw Error(e.message)});
        await q.goto(p.url());
        return q;
    };
    const pending=p=>p.evaluate(async()=>{
        const req=indexedDB.open('vocabulary-pending-practice');
        const db=await new Promise((res,rej)=>{req.onsuccess=()=>res(req.result);req.onerror=()=>rej(req.error)});
        try{
            if(!db.objectStoreNames.contains('pending'))return {count:null,missing:['pending']};
            const count=db.transaction('pending').objectStore('pending').count();
            return {count:await new Promise((res,rej)=>{count.onsuccess=()=>res(count.result);count.onerror=()=>rej(count.error)}),missing:[]};
        }finally{db.close()}
    });
    {
        const {p,uid,ref,profiles}=await person('学员甲');
        await profiles.doc('second').create({name:'学员乙',legacyNames:[]});
        const q=await anotherTab(p);
        await isText(q,'current-user-display','学员甲');
        await begin(p,'pear#梨');await answer(p,'pear');await show(p,'next-button');
        await q.bringToFront();
        await click(q,'settings-gear-button');
        await q.locator('#settings-user-list [data-id="'+ref.id+'"] .archive-user-btn').click();
        await click(q,'confirm-profile-archive');await isText(q,'current-user-display','学员乙');
        assert.ok((await ref.get()).data().archivedAt);
        await p.bringToFront();await isText(p,'current-user-display','学员乙');
        assert.match(await p.locator('#persistent-profile-display').innerText(),/仍归开练档案 学员甲/);
        await click(p,'next-button');await show(p,'score-display');
        const before=await history(store,uid);
        const result=records=>[...records.values()].map(s=>[s.profileId,s.profileName,s.score,s.sessionWords.map(w=>w.english)]);
        assert.deepEqual(result(before),[[ref.id,'学员甲',1,['pear']]]);
        await click(p,'restart-button');await one(p);
        const saved=await history(store,uid);
        for(const [id,fields] of before)assert.deepEqual(saved.get(id),fields);
        assert.deepEqual(result(new Map([...saved].filter(([id])=>!before.has(id)))),[['second','学员乙',1,['owl']]]);
        assert.equal(saved.size,2);
        await p.reload();await isText(p,'current-user-display','学员乙');
        assert.deepEqual(await history(store,uid),saved);
        await p.context().close();
        console.log('PASS 个人空间跨标签页归档，原练习写回甲，下一场只写乙，两场刷新后逐字段一致');
    }
    {
        const {p,profiles,uid}=await person('起始档案');
        const q=await anotherTab(p);
        await isText(q,'current-user-display','起始档案');
        for(const tab of [p,q]){
            await tab.bringToFront();await click(tab,'user-switcher-trigger');
            if(tab===q)await tab.locator('#user-switcher-list .user-switcher-item').filter({hasText:'同名测试'}).waitFor();
            await click(tab,'user-switcher-create');await fill(tab,'inline-create-input','同名测试');
            await click(tab,'inline-create-btn');
            await closeMessage(tab,tab===p?/创建成功/:/已存在|同名/);
        }
        const matched=(await profiles.get()).docs.filter(d=>d.data().name==='同名测试');
        assert.equal(matched.length,1);
        await p.bringToFront();await isText(p,'current-user-display','同名测试');
        await q.bringToFront();await click(q,'settings-gear-button');
        await q.locator('#settings-user-list [data-id="'+matched[0].id+'"] .rename-user-btn').click();
        await fill(q,'rename-user-input','改名成功');await click(q,'confirm-rename-user');await closeMessage(q,/已重命名/);
        await p.bringToFront();await isText(p,'current-user-display','改名成功');
        assert.deepEqual((await profiles.get()).docs.map(d=>d.data().name).sort(),['起始档案','改名成功'].sort());
        assert.equal((await history(store,uid)).size,0);
        await p.context().close();
        console.log('PASS 双标签页依次创建同名档案仅保留一份，改名后另一页按原编号同步');
    }
    {
        const {p,uid,ref}=await person('存档甲');
        const code='archived-pending';
        await click(p,'settings-gear-button');await fill(p,'sync-code-input',code);await click(p,'set-sync-button');await click(p,'create-space');
        await closeMessage(p,/同步已连接/);await click(p,'settings-close-button');
        const profiles=store.collection(root+'/users/'+code+'/profiles');
        await profiles.doc('backup').create({name:'存档乙',legacyNames:[]});
        await begin(p,'pear#梨');await answer(p,'pear');await show(p,'next-button');
        await profiles.doc(ref.id).update({archivedAt:new Date()});
        await show(p,'next-button');await isText(p,'current-user-display','存档乙');
        await p.evaluate(()=>window.failPractice='before');
        await click(p,'next-button');await show(p,'score-display');
        const id=await p.evaluate(()=>window.observedId);
        await show(p,'pending-review');
        assert.match(await p.locator('#pending-overview-text').textContent(),/共有 1 场/);
        assert.equal((await pending(p)).count,1);
        assert.equal((await history(store,code)).size,0);
        await p.reload();await isText(p,'current-user-display','存档乙');
        await show(p,'pending-review');
        assert.equal(await p.locator('#pending-practice').isVisible(),false);
        assert.match(await p.locator('#pending-overview-text').textContent(),/共有 1 场/);
        await click(p,'pending-review');await show(p,'pending-groups');
        const summary=await p.locator('#pending-groups').innerText();
        assert.match(summary,/存档甲（已归档）.*1 场/);
        assert.doesNotMatch(summary,/pear|梨/);
        assert.equal((await pending(p)).count,1);
        await p.locator('#pending-groups button').filter({hasText:'恢复并切换'}).click();
        await isText(p,'current-user-display','存档甲');
        await show(p,'retry-practice');
        const q=await anotherTab(p);
        await isText(q,'current-user-display','存档甲');
        await show(q,'retry-practice');
        assert.equal((await history(store,code)).size,0);
        await p.bringToFront();
        await click(p,'retry-practice');
        await p.locator('#pending-practice').waitFor({state:'hidden'});
        await p.locator('#pending-overview').waitFor({state:'hidden'});
        const restored=await history(store,code);
        assert.deepEqual([...restored].map(([key,d])=>[key,d.profileId,d.score,d.sessionWords.map(w=>w.english)]),[[id,ref.id,1,['pear']]]);
        assert.equal((await pending(p)).count,0);
        assert.equal((await history(store,uid)).size,0);
        assert.equal((await profiles.doc(ref.id).get()).data().archivedAt,null);
        await q.bringToFront();
        await q.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
        await q.locator('#pending-practice').waitFor({state:'hidden'});
        await q.locator('#pending-overview').waitFor({state:'hidden'});
        assert.deepEqual(await history(store,code),restored);
        await p.context().close();
        console.log('PASS 归档后保存失败，刷新仍显示待存总数，原档案恢复后按原编号补存一次');
    }
    {
        const {p,uid}=await person('随机练习测试');
        const base=store.doc(root+'/privateData/'+uid);
        const lib=base.collection('wordLibraries').doc('testlib');
        const unit=base.collection('wordSubsets').doc('testunit');
        const word=base.collection('libraryWords').doc('testword');
        await lib.create({name:'模拟课本',userId:uid});
        await unit.create({name:'模拟单元',libraryId:lib.id,userId:uid});
        await word.create({english:'owl',chinese:'旧义',libraryId:lib.id,subsetId:unit.id,userId:uid});
        const requests=[];
        const url=new URL('/api',p.url()).href;
        assert.equal(new URL(url).hostname,'127.0.0.1');
        await p.route(url,route=>{
            const {action,data}=route.request().postDataJSON();
            if(action==='generateSentences'){
                requests.push([action,data.words.map(w=>[w.english,w.chinese])]);
                return route.fulfill({json:{success:true,data:data.words.map(w=>({word:w.english,chinese:w.chinese,
                    sentence:'There is an __ nearby.',distractors:['panda','fox','pear']}))}});
            }
            if(action==='mcqOptions'){
                requests.push([action,data.wordList]);
                return route.fulfill({json:{success:true,data:[{original_word:'owl',distractors:['garden','river','winter']}]}});
            }
            return route.fallback();
        });
        await click(p,'hub-tab-library');await p.locator('#library-scope').selectOption('private');
        const launch=async mode=>{
            await p.locator('#hub-library-modes-grid [data-mode="'+mode+'"]').click();
            await click(p,'hub-library-launch-btn');
        };
        for(const meaning of ['旧义','新义']){
            if(meaning==='新义')await word.update({chinese:meaning});
            await launch('sentence-blank');await show(p,'sb-sentence');
            await click(p,'sb-back-to-menu-button');await show(p,'quiz-leave');
            await click(p,'leave-finish');await show(p,'hub-library-launch-btn');
            await launch('mcq');await show(p,'mc-options-container');
            assert.match(await p.locator('#mc-options-container [data-word="owl"]').innerText(),new RegExp(meaning));
            await click(p,'mc-back-to-menu-button');await click(p,'leave-finish');await closeMessage(p,/未答题/);
        }
        assert.deepEqual(requests,[
            ['generateSentences',[['owl','旧义']]],['mcqOptions',['owl']],
            ['generateSentences',[['owl','新义']]],['mcqOptions',['owl']]
        ]);
        const before=(await word.get()).data();
        for(const target of [unit,lib]){
            await target.update({archivedAt:new Date()});
            for(const mode of ['sentence-blank','mcq']){
                await launch(mode);
                await closeMessage(p,/没有可用的随机练习单词/);
            }
            assert.equal(requests.length,4);
            await target.update({archivedAt:null});
        }
        await launch('sentence-blank');await show(p,'sb-sentence');
        assert.equal(requests.length,5);
        assert.deepEqual(requests.at(-1),['generateSentences',[['owl','新义']]]);
        assert.deepEqual((await word.get()).data(),before);
        assert.equal((await history(store,uid)).size,0);
        await p.context().close();
        console.log('PASS 随机填空和选择题使用最新释义，单元或整库归档后停止请求，恢复后重新可用');
    }
}

const readPracticeDrafts=async p=>p.evaluate(async()=>{
    const read=req=>new Promise((resolve,reject)=>{
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
    });
    const draft=await read(indexedDB.open('vocabulary-practice-drafts'));
    const pending=await read(indexedDB.open('vocabulary-pending-practice'));
    try{
        const tx=draft.transaction(['summaries','papers','steps']);
        const [items,papers,steps,queued]=await Promise.all([
            read(tx.objectStore('summaries').getAll()),read(tx.objectStore('papers').count()),
            read(tx.objectStore('steps').count()),read(pending.transaction('pending').objectStore('pending').getAllKeys())
        ]);
        return {items,papers,steps,queued};
    }finally{draft.close();pending.close()}
});

async function checkReleaseP2(open,store,auth){
    const {person,begin,one}=releaseHelpers(open,store,auth);
    const summary=readPracticeDrafts;
    const empty=async p=>assert.deepEqual(await summary(p),{items:[],papers:0,steps:0,queued:[]});
    const resume=async(p,showId)=>{
        await p.reload();
        await show(p,'practice-drafts');
        await p.locator('#draft-list .resume-draft').first().click();
        await show(p,showId);
        assert.equal(await p.locator('#draft-warning').isVisible(),false);
    };
    const choose=async(p,mode,words,count=null)=>{
        await click(p,'hub-tab-custom');
        await fill(p,'word-input',words);
        await p.locator('#hub-custom-modes-grid [data-mode="'+mode+'"]').click();
        if(count)await p.locator('#hub-custom-repetition-box [data-count="'+count+'"]').click();
        await click(p,'hub-custom-launch-btn');
    };
    {
        const {p,uid,ref}=await person('进度甲');
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);
        assert.equal(prior.size,1);
        await begin(p,'pear#梨\ncat#猫');
        const key={'梨':'pear','猫':'cat'};
        const word=async()=>key[await p.locator('#chinese-prompt').innerText()];
        const first=await word();
        await answer(p,first);await click(p,'next-button');await isText(p,'progress','第 2 / 2 题');
        const second=await word();
        assert.notEqual(first,second);
        await fill(p,'english-input',second[0]);
        const {items,queued,papers}=await summary(p);
        assert.deepEqual([items.length,papers,queued.length],[1,1,0]);
        const [{id,index,answered}]=items;
        assert.deepEqual([index,answered],[1,1]);
        await p.reload();await show(p,'practice-drafts');
        assert.match(await p.locator('#draft-list').innerText(),/第 2 \/ 2 题/);
        assert.equal(await p.locator('#pending-practice').isVisible(),false);
        assert.deepEqual(await history(store,uid),prior);
        assert.deepEqual((await summary(p)).queued,[]);
        const q=await p.context().newPage();q.setDefaultTimeout(7500);
        q.on('pageerror',e=>{throw Error(e.message)});
        await q.goto(p.url());await show(q,'practice-drafts');
        await p.bringToFront();
        await p.locator('#draft-list .resume-draft').click();await show(p,'english-input');
        await isText(p,'progress','第 2 / 2 题');
        assert.equal(await word(),second);
        assert.equal(await p.locator('#english-input').inputValue(),second[0]);
        await q.bringToFront();await q.locator('#draft-list .resume-draft').click();
        await closeMessage(q,/其他标签页/);
        await q.close();await p.bringToFront();
        await answer(p,'wrong');await show(p,'correction-guide-box');
        await fill(p,'english-input',second.slice(0,2));
        await resume(p,'correction-guide-box');
        assert.equal(await p.locator('#english-input').inputValue(),second.slice(0,2));
        await fill(p,'english-input',second);
        await show(p,'next-button');
        await resume(p,'next-button');
        assert.equal(await p.locator('#english-input').isDisabled(),true);
        await click(p,'next-button');await show(p,'score-display');
        const result=await history(store,uid);
        for(const [k,v] of prior)assert.deepEqual(result.get(k),v);
        assert.equal(result.size,2);
        const row=result.get(id);
        assert.deepEqual([row.userId,row.profileId,row.score,row.totalWords],[uid,ref.id,1,2]);
        assert.deepEqual(row.sessionWords.map(w=>[w.english,w.wasCorrect]),[[first,true],[second,false]]);
        await empty(p);
        await p.reload();await isText(p,'current-user-display','进度甲');
        await empty(p);assert.deepEqual(await history(store,uid),result);
        await p.context().close();
        console.log('PASS 已有成绩后刷新继续第二题，保留输入、跟拼和原题序，跨页互斥，按开场编号计分一次');
    }
    {
        const {p,uid,ref,profiles}=await person('隔离甲');
        await profiles.doc('second').create({name:'隔离乙',legacyNames:[]});
        await begin(p,'tea#私有释义');
        await answer(p,'tea');await show(p,'next-button');
        const [{id}]=(await summary(p)).items;
        await p.reload();await show(p,'practice-drafts');
        const switchTo=async(id,label)=>{
            await click(p,'user-switcher-trigger');
            await p.locator('#user-switcher-list [data-id="'+id+'"]').click();
            await isText(p,'current-user-display',label);
        };
        await switchTo('second','隔离乙');
        await p.reload();await isText(p,'current-user-display','隔离乙');
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        assert.doesNotMatch(await p.locator('body').textContent(),/私有释义/);
        await switchTo(ref.id,'隔离甲');await show(p,'practice-drafts');
        const space='draftGroup';
        await click(p,'settings-gear-button');await fill(p,'sync-code-input',space);
        await click(p,'set-sync-button');await click(p,'create-space');
        await closeMessage(p,/同步已连接/);await click(p,'settings-close-button');
        await isText(p,'current-user-display','隔离甲');
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        assert.deepEqual((await summary(p)).items.map(d=>[d.id,d.owner.path]),[[id,root+'/users/'+uid]]);
        assert.equal((await history(store,space)).size,0);
        await click(p,'settings-gear-button');await click(p,'clear-sync-button');await click(p,'confirm-clear-sync');
        await show(p,'practice-drafts');await click(p,'settings-close-button');
        await p.locator('#draft-list .resume-draft').click();await show(p,'next-button');
        await p.evaluate(()=>window.failPractice='before');
        await click(p,'next-button');await closeMessage(p,/本机保留/);
        await show(p,'retry-practice');
        assert.deepEqual(await summary(p),{items:[],papers:0,steps:0,queued:[id]});
        assert.equal((await history(store,uid)).size,0);
        await p.reload();await show(p,'retry-practice');
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        await click(p,'retry-practice');await p.locator('#pending-practice').waitFor({state:'hidden'});
        const restored=await history(store,uid);
        assert.deepEqual([...restored].map(([key,r])=>[key,r.profileId,r.score,r.sessionWords[0].english]),[[id,ref.id,1,'tea']]);
        assert.equal((await history(store,space)).size,0);
        await empty(p);await p.context().close();
        console.log('PASS 草稿隔离不同档案及同编号共享空间，结算失败刷新仅剩待存，原编号只补存一次');
    }
    {
        const {p,uid}=await person('多场练习');
        await p.setViewportSize({width:320,height:640});
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);
        await begin(p,'owl#猫头鹰');await fill(p,'english-input','o');
        await p.reload();await show(p,'practice-drafts');
        const [{id}]=(await summary(p)).items;
        await choose(p,'typing-words','tea#茶',3);
        await show(p,'english-input');
        await followWord(p,'tea');
        await isText(p,'progress','第 1 / 1 词 · 第 2/3 遍 (总计 2/3 题)');
        await p.reload();await show(p,'practice-drafts');
        await until(async()=>await p.locator('#draft-list > div').count()===2,'两份独立草稿');
        assert.ok(await p.locator('#draft-list').evaluate(el=>el.scrollWidth<=el.clientWidth));
        const old=p.locator('#draft-list > div').filter({hasText:'看中文拼写'});
        await old.locator('.discard-draft').click();await closeMessage(p,/放弃这份/);
        assert.equal((await summary(p)).items.length,2);
        await old.locator('.discard-draft').click();await click(p,'confirm-discard-draft');
        await until(async()=>(await summary(p)).items.length===1,'只放弃一份');
        const kept=(await summary(p)).items[0];
        assert.notEqual(kept.id,id);assert.equal(kept.index,1);
        assert.deepEqual(await history(store,uid),prior);
        await resume(p,'english-input');
        for(const i of [2,3]){
            await isText(p,'progress','第 1 / 1 词 · 第 '+i+'/3 遍 (总计 '+i+'/3 题)');
            await followWord(p,'tea');
        }
        await show(p,'score-display');
        const after=await history(store,uid);
        for(const [k,v] of prior)assert.deepEqual(after.get(k),v);
        assert.equal(after.size,2);
        const typed=after.get(kept.id);
        assert.deepEqual([typed.mode,typed.totalWords,typed.score],['typing-words',3,3]);
        await empty(p);await p.context().close();
        console.log('PASS 窄屏多份草稿互不覆盖，取消与确认放弃不改历史，多遍跟打从原遍次继续');
    }
    {
        const {p,uid}=await person('原题恢复');
        const base=store.doc(root+'/privateData/'+uid);
        const lib=base.collection('wordLibraries').doc('draftbook');
        const unit=base.collection('wordSubsets').doc('draftunit');
        const word=base.collection('libraryWords').doc('draftword');
        await lib.create({name:'单词本',userId:uid});
        await unit.create({name:'第一组',libraryId:lib.id,userId:uid});
        await word.create({english:'owl',chinese:'猫头鹰',libraryId:lib.id,subsetId:unit.id,userId:uid});
        const before=(await word.get()).data(),calls=[];
        const api=new URL('/api',p.url());
        assert.equal(api.hostname,'127.0.0.1');
        await p.route(api.href,route=>{
            const {action}=route.request().postDataJSON();
            if(action==='generateSentences'){
                calls.push(action);
                return route.fulfill({json:{success:true,data:[{word:'owl',sentence:'An __ flies.',chinese:'猫头鹰',
                    distractors:['garden','winter','river']}]}});
            }
            if(action==='mcqOptions'){
                calls.push(action);
                return route.fulfill({json:{success:true,data:[{original_word:'owl',distractors:['garden','winter','river']}]}});
            }
            return route.fallback();
        });
        await click(p,'hub-tab-library');await p.locator('#library-scope').selectOption('private');
        const launch=async mode=>{
            await click(p,'hub-tab-library');
            await p.locator('#hub-library-modes-grid [data-mode="'+mode+'"]').click();
            await click(p,'hub-library-launch-btn');
        };
        for(const mode of ['mcq','sentence-blank']){
            const mc=mode==='mcq',box=mc?'mc-options-container':'sb-options-container',next=mc?'mc-next-button':'sb-next-button';
            await launch(mode);await show(p,box);
            const options=p.locator('#'+box+' button');
            const labels=await options.allTextContents();
            assert.equal(labels.length,4);
            await resume(p,box);
            assert.deepEqual(await options.allTextContents(),labels);
            if(mc)await click(p,'mc-speak-button');
            await options.filter({hasText:mc?'river':'owl'}).click();await show(p,next);
            const chosen=await options.evaluateAll(rows=>rows.map(b=>[b.textContent,b.className,b.disabled]));
            const [{id}]=(await summary(p)).items;
            await resume(p,next);
            assert.deepEqual(await options.evaluateAll(rows=>rows.map(b=>[b.textContent,b.className,b.disabled])),chosen);
            assert.ok(chosen.every(r=>r[2]));
            assert.equal(chosen.filter(r=>r[1].includes('wrong-answer')).length,mc?1:0);
            await click(p,next);await show(p,mc?'score-display':'sb-completion');
            const row=(await history(store,uid)).get(id);
            assert.deepEqual([row.mode,row.score,row.totalWords,row.sessionWords[0].english],[mode,mc?0:1,1,'owl']);
            await click(p,mc?'restart-button':'sb-restart-btn');
            await empty(p);
        }
        assert.deepEqual(calls,['mcqOptions','generateSentences']);
        assert.equal((await history(store,uid)).size,2);
        assert.deepEqual((await word.get()).data(),before);
        await p.context().close();
        console.log('PASS 随机选择和句子填空在作答前后刷新，原选项、锁定状态和分数一致，恢复不重新出题');
    }
    {
        const {p,uid}=await person('卡片进度');
        await choose(p,'flashcard','cat#猫\ntea#茶');await show(p,'flashcard-content');
        await click(p,'flashcard-next-button');await isText(p,'flashcard-progress','单词卡 2 / 2');
        await show(p,'flashcard-content');
        await resume(p,'flashcard-content');
        await isText(p,'flashcard-progress','单词卡 2 / 2');
        await isText(p,'flashcard-chinese','茶');
        await click(p,'flashcard-next-button');await show(p,'flashcard-finish-menu-button');
        await click(p,'flashcard-finish-menu-button');await empty(p);
        assert.equal((await history(store,uid)).size,0);
        await choose(p,'dictation','tea#茶');await show(p,'english-input');
        await fill(p,'english-input','te');await resume(p,'english-input');
        assert.equal(await p.locator('#english-input').inputValue(),'te');
        await show(p,'dictation-card-speak-btn');
        await answer(p,'oops');await click(p,'correction-skip-link');
        await click(p,'next-button');await show(p,'score-display');
        const prior=await history(store,uid);
        assert.deepEqual([...prior.values()].map(r=>[r.mode,r.score]),[['dictation',0]]);
        await click(p,'restart-button');await click(p,'review-expand');
        await p.locator('#review-card [data-mode="flashcard"]').click();
        await click(p,'start-review-main-btn');await show(p,'flashcard-content');
        await resume(p,'flashcard-content');
        await click(p,'flashcard-next-button');await show(p,'flashcard-finish-menu-button');
        await until(async()=>(await history(store,uid)).size===2,'恢复复习卡后写入');
        // 模拟库可先看到成绩，等待保存流程解除页面锁定后再核对 IndexedDB 待存副本。
        await p.waitForFunction(()=>!document.getElementById('flashcard-section').inert);
        const final=await history(store,uid);
        for(const [key,value] of prior)assert.deepEqual(final.get(key),value);
        assert.deepEqual([...final.values()].filter(r=>r.mode==='flashcard').map(r=>[r.totalWords,r.countsForAccuracy]),[[1,false]]);
        await empty(p);
        await p.context().close();
        console.log('PASS 听写保留未提交输入，预习卡按原页继续且不计分，复习卡仅在翻完后保存进度');
    }
    {
        const {p,uid}=await person('时间校准');
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);
        await choose(p,'typing-words','cat#猫',2);
        await show(p,'typing-meter');
        await p.setViewportSize({width:320,height:680});
        const [{id}]=(await summary(p)).items;
        await p.keyboard.type('cat');
        // 仅回拨本页的练习时钟，不改全局 Date，避免污染 SDK 对并发到达的快照的校验。
        await p.evaluate(()=>{
            window.setPracticeClock(class extends Date{
                constructor(...args){if(args.length)super(...args);else super(Date.now()-60000)}
                static now(){return Date.now()-60000}
            });
        });
        await p.keyboard.type('cat');await show(p,'clock-retry');await show(p,'clock-later');
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await click(p,'clock-retry');await show(p,'clock-warning');
        assert.match(await p.locator('#clock-detail').innerText(),/仍早于/);
        const state=await summary(p);
        assert.deepEqual(state.items.map(d=>[d.id,d.answered,d.total]),[[id,2,2]]);
        assert.deepEqual(state.queued,[]);
        assert.deepEqual(await history(store,uid),prior);
        await p.evaluate(()=>window.setPracticeClock(Date));
        await p.locator('#clock-retry').press('Enter');await show(p,'score-display');
        assert.equal(await p.locator('#clock-warning').isVisible(),false);
        await empty(p);
        const final=await history(store,uid);
        for(const [k,row] of prior)assert.deepEqual(final.get(k),row);
        assert.deepEqual([...final].filter(([k])=>!prior.has(k)).map(([k,r])=>[k,r.score,r.totalWords]),[[id,2,2]]);
        assert.ok(timeMs(final.get(id).endTime)>=timeMs(final.get(id).startTime));
        await p.context().close();
        console.log('PASS 回拨时间后保留两遍草稿，窄屏重试不产生待存，校准后回车只按原号结算一次');
    }
}

async function checkInlineTyping(open,store,auth){
    const capture=async(p,tag)=>{
        if (process.env.VOCAB_TYPING_DIR) await p.screenshot({
            path:process.env.VOCAB_TYPING_DIR+'/'+process.env.VOCAB_CHANNEL+'-typing-'+tag+'.png',animations:'disabled'
        });
    };
    const start=async(p,source='custom',count=1,progressive=false)=>{
        const card=p.locator('#hub-'+source+'-modes-grid [data-mode="typing-words"]');
        if(await card.getAttribute('aria-pressed')!=='true')await card.click();
        const box=p.locator('#hub-'+source+'-repetition-box');
        await box.locator('[data-count="'+count+'"]').click();
        const toggle=box.locator('.hub-typing-mask input');
        assert.equal(await toggle.isDisabled(),count===1);
        if(progressive){
            await toggle.check();
            assert.equal(await p.locator('.hub-typing-mask input:checked').count(),3);
            await box.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
            await capture(p,'settings');
        }
        await click(p,'hub-'+source+'-launch-btn');
        await p.locator('.inline-typing .typing-letter.current').waitFor();
    };
    const word=p=>p.locator('.typing-english-target');
    const noOverflow=async p=>{
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        assert.ok(await word(p).evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        const [profile,progress,speak,panel]=await p.evaluate(()=>
            ['#persistent-profile-display','#progress','#speak-again-button','.container'].map(sel=>{
                const {top,bottom}=document.querySelector(sel).getBoundingClientRect();
                return {top,bottom};
            }));
        assert.ok(profile.bottom<=progress.top && speak.bottom<panel.bottom);
    };
    const current=async(p,ch)=>until(async()=>await p.locator('.typing-letter.current').first().textContent()===ch,'当前字母 '+ch);
    {
        const {person,begin}=releaseHelpers(open,store,auth);
        const {p,uid,ref}=await person('跟打测试');
        await begin(p,'beautiful#美丽的');
        await answer(p,'wrong');await show(p,'correction-guide-box');
        await fill(p,'english-input','beautiful');await click(p,'next-button');
        await show(p,'score-display');await click(p,'restart-button');
        await isText(p,'wrong-words-count-display','1');
        const prior=await history(store,uid);
        assert.equal(prior.size,1);
        await click(p,'hub-tab-wrong');await start(p,'wrong');
        const input=p.locator('#english-input');
        assert.equal(await input.evaluate(el=>getComputedStyle(el).opacity),'0');
        assert.equal(await p.locator('#dictation-mode-toggle-btn').isVisible(),false);
        await p.keyboard.type('beau');
        await current(p,'t');
        await noOverflow(p);
        await capture(p,'desktop');
        await p.keyboard.press('Enter');
        await p.keyboard.press('Backspace');await current(p,'u');
        await p.keyboard.type('u');
        for(const wrong of ['z','x']){
            await p.keyboard.type(wrong);
            assert.equal(await p.locator('.typing-letter.missed').textContent(),'t');
            assert.equal(await input.inputValue(),'');
            await current(p,'b');
            assert.equal(await p.locator('.typing-letter.done').count(),0);
            assert.equal(await p.locator('#correction-guide-container').isVisible(),false);
            await p.keyboard.type('beau');
        }
        assert.deepEqual(await history(store,uid),prior);
        await p.keyboard.type('tiful');
        await show(p,'score-display');
        assert.equal(await p.locator('#retest-session-wrong-btn').count(),0);
        const after=await history(store,uid);
        for(const [k,v] of prior)assert.deepEqual(after.get(k),v);
        const added=[...after].filter(([id])=>!prior.has(id)).map(([,row])=>row);
        assert.equal(added.length,1);
        const [typed]=added;
        assert.deepEqual([typed.profileId,typed.source,typed.mode,typed.totalWords,typed.score,typed.accuracy],
            [ref.id,'wrong','typing-words',1,1,1]);
        assert.deepEqual(typed.sessionWords.map(w=>[w.english,w.wasCorrect]),[['beautiful',true]]);
        await click(p,'restart-button');await p.reload();await isText(p,'wrong-words-count-display','1');
        await click(p,'hub-tab-wrong');
        assert.deepEqual(await p.locator('.wrong-session-checkbox').evaluateAll(els=>els.map(el=>el.value)),[...prior.keys()]);
        assert.deepEqual(await history(store,uid),after);
        await begin(p,'cat#猫');
        assert.equal(await input.evaluate(el=>getComputedStyle(el).opacity),'1');
        await answer(p,'cat');await show(p,'next-button');
        await click(p,'next-button');await show(p,'score-display');
        await p.context().close();
        console.log('PASS 原拼写错误保留，错题跟打两次手误后只保存一次正确，刷新不增删错题，返回拼写可正常提交');
    }
    {
        const {person}=releaseHelpers(view=>open(view,{hasTouch:true,isMobile:true}),store,auth);
        const {p,uid}=await person('触屏跟打');
        await p.setViewportSize({width:320,height:680});
        await click(p,'hub-tab-custom');
        const terms=["don't stop",'well-known','internationalization'];
        await fill(p,'word-input',"don’t stop#别停\nwell-known#著名的\ninternationalization#国际化");
        await start(p);
        await p.locator('#english-input').blur();
        await word(p).tap();
        await p.keyboard.insertText("DON’T");
        await current(p,' ');
        await noOverflow(p);
        await capture(p,'space');
        await p.keyboard.press('Space');
        await current(p,'s');
        await p.reload();await show(p,'practice-drafts');
        await p.locator('.resume-draft').click();await current(p,'s');
        assert.equal(await p.locator('.typing-letter.done').count(),6);
        assert.equal(await p.locator('#english-input').inputValue(),"DON’T ");
        assert.equal((await history(store,uid)).size,0);
        await word(p).tap();
        await p.keyboard.type('stopwell');
        await current(p,'-');
        await p.keyboard.type('-known');
        await current(p,'i');
        await p.evaluate(()=>document.documentElement.setAttribute('data-theme','dark'));
        await p.keyboard.type('intern');
        await noOverflow(p);
        await capture(p,'narrow-dark');
        await p.keyboard.type('ationalization');
        await show(p,'score-display');
        const historyRows=await history(store,uid);
        assert.equal(historyRows.size,1);
        const [row]=historyRows.values();
        assert.deepEqual(row.sessionWords.map(w=>[w.english,w.wasCorrect]),terms.map(term=>[term,true]));
        assert.deepEqual([row.totalWords,row.score,row.mode],[3,3,'typing-words']);
        await click(p,'restart-button');await p.reload();await isText(p,'current-user-display','触屏跟打');
        assert.deepEqual(await history(store,uid),historyRows);
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        await p.context().close();
        console.log('PASS 320 像素触屏、短语空格后刷新恢复、弯撇号、连字符、快速连打、深色长单词均通过');
    }
    {
        const {person}=releaseHelpers(view=>open(view,{hasTouch:true,isMobile:true}),store,auth);
        const {p,uid,ref}=await person('渐隐跟打');
        await p.setViewportSize({width:375,height:812});
        await click(p,'hub-tab-custom');
        await fill(p,'word-input','tea#茶\ncat#猫');
        await start(p,'custom',3,true);
        const meter=async(section,key)=>p.locator('#'+section+' [data-typing="'+key+'"]').textContent();
        const match=async text=>until(async()=>await word(p).textContent()===text,'跟打题面 '+text);
        await match('tea');
        assert.equal(await meter('typing-meter','accuracy'),'—');
        assert.equal(await p.locator('#typing-reveal').isVisible(),false);
        await p.keyboard.type('tea');await match('t_a');
        await p.locator('#typing-reveal').tap();await match('tea');
        await match('t_a');
        assert.ok(await p.locator('#english-input').evaluate(el=>el===document.activeElement));
        await p.keyboard.type('tx');await current(p,'t');
        await match('t_a');await p.keyboard.type('t');
        await current(p,'_');
        assert.equal(await meter('typing-meter','accuracy'),'83%');
        assert.equal(await meter('typing-meter','clean'),'1/1');
        assert.notEqual(await meter('typing-meter','wpm'),'—');
        await p.reload();await show(p,'practice-drafts');
        assert.equal(await p.locator('.hub-typing-mask input:checked').count(),3);
        await p.locator('.resume-draft').click();await current(p,'_');
        assert.equal(await p.locator('#english-input').inputValue(),'t');
        assert.equal(await meter('typing-meter','accuracy'),'83%');
        await match('t_a');
        await word(p).tap();await p.keyboard.type('ea');await match('t__');
        assert.equal(await meter('typing-meter','clean'),'1/2');
        assert.equal((await history(store,uid)).size,0);
        await noOverflow(p);await capture(p,'progressive');
        await p.keyboard.type('teacatcatcat');await show(p,'score-display');
        assert.equal(await meter('score-display','accuracy'),'95%');
        assert.equal(await meter('score-display','clean'),'5/6');
        assert.match(await p.locator('#score-display').textContent(),/最终正确率 100%.*正确输入 19 个字符，按错 1 次/s);
        assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await capture(p,'completed');
        const prior=await history(store,uid);
        assert.equal(prior.size,1);
        const [record]=prior.values();
        assert.deepEqual([record.mode,record.score,record.totalWords,record.profileId],['typing-words',6,6,ref.id]);
        assert.deepEqual(record.sessionWords.map(w=>w.english),['tea','tea','tea','cat','cat','cat']);
        assert.equal('typingStats' in record,false);
        for(let i=0;i<2;i++){
            await click(p,'typing-sheet');await show(p,'sheet-config');
            assert.equal(await p.locator('#sheet-count').inputValue(),'2');
            assert.deepEqual(await p.locator('#sheet-rows td:nth-child(2)').allTextContents(),['茶','猫']);
            await isText(p,'sheet-back','返回跟打结果');
            if(!i){
                await click(p,'sheet-back');await show(p,'typing-sheet');
                assert.equal(await meter('score-display','accuracy'),'95%');
                assert.deepEqual(await history(store,uid),prior);
            }
        }
        await p.locator('[data-output="online"]').click();await click(p,'sheet-generate');await show(p,'sheet-exam');
        await p.locator('#sheet-rows input').first().fill('tea');
        await p.reload();await show(p,'practice-drafts');await p.locator('.resume-draft').click();
        await show(p,'sheet-exam');
        assert.deepEqual(await p.locator('#sheet-rows input').evaluateAll(rows=>rows.map(el=>el.value)),['tea','']);
        assert.deepEqual(await history(store,uid),prior);
        await p.locator('#sheet-rows input').last().fill('car');
        await click(p,'sheet-submit');await show(p,'sheet-result');
        const rows=await history(store,uid);
        for(const [id,original] of prior)assert.deepEqual(rows.get(id),original);
        const added=[...rows].filter(([id])=>!prior.has(id)).map(([,row])=>row);
        assert.deepEqual(added.map(r=>[r.profileId,r.practiceMode,r.source,r.mode,r.score,r.totalWords]),
            [[ref.id,'看中文写单词试卷','custom','spelling',1,2]]);
        assert.deepEqual(added[0].sessionWords.map(w=>[w.english,w.wasCorrect]),[['tea',true],['cat',false]]);
        await click(p,'sheet-back');await isText(p,'wrong-words-count-display','1');
        await p.context().close();
        console.log('PASS 渐隐跟打提示与手机刷新续打保留统计，6 遍去重出 2 题，预览往返无写入，在线续卷交卷仅新增 1 道错题');
    }
    {
        const {person}=releaseHelpers(open,store,auth);
        const {p,uid}=await person('跟打后默写');
        for(const mode of ['spelling','dictation']){
            const before=await history(store,uid);
            await click(p,'hub-tab-custom');await fill(p,'word-input','owl#猫头鹰');
            await start(p,'custom',2);
            await p.keyboard.type('owlowl');await show(p,'typing-'+mode);
            assert.equal(await p.locator('#typing-meter').isVisible(),false);
            await click(p,'typing-'+mode);await show(p,'check-button');
            await isText(p,'progress','第 1 / 1 题');
            if(mode==='spelling')await isText(p,'chinese-prompt','猫头鹰');
            else await show(p,'dictation-card-speak-btn');
            assert.equal(await p.locator('#typing-meter').isVisible(),false);
            await answer(p,'owl');await show(p,'next-button');await click(p,'next-button');await show(p,'score-display');
            assert.equal(await p.locator('#typing-next').count(),0);
            await click(p,'restart-button');
            const rows=await history(store,uid);
            for(const [id,row] of before)assert.deepEqual(rows.get(id),row);
            assert.deepEqual([...rows].filter(([id])=>!before.has(id)).map(([,r])=>[r.mode,r.totalWords,r.score]).sort(),
                [['typing-words',2,2],[mode,1,1]].sort());
        }
        console.log('PASS 一键看中文默写和听音盲默各自开启独立场次，重复词只考一次，保留上一场逐词成绩');
        await click(p,'hub-tab-custom');await fill(p,'word-input','big#大的\nlarge#大的');
        await start(p);await p.keyboard.type('biglarge');
        await click(p,'typing-spelling');await show(p,'check-button');
        await isText(p,'progress','第 1 / 1 题');
        const before=await history(store,uid);
        await answer(p,'large');await show(p,'next-button');
        await p.reload();await show(p,'practice-drafts');await p.locator('.resume-draft').click();
        await show(p,'next-button');
        assert.deepEqual(await history(store,uid),before);
        await click(p,'next-button');await show(p,'score-display');
        const final=await history(store,uid);
        for(const [id,row] of before)assert.deepEqual(final.get(id),row);
        assert.deepEqual([...final].filter(([id])=>!before.has(id)).map(([,r])=>[r.mode,r.totalWords,r.score,r.sessionWords[0].english]),
            [['spelling',1,1,'large']]);
        await p.context().close();
        console.log('PASS 跟打后同义中文只默写一次，答对第二个候选词刷新续练后保存实际答案');
    }
    {
        const {person}=releaseHelpers(open,store,auth);
        const {p,uid}=await person('同义题重练');
        const assets=await p.evaluate(()=>performance.getEntriesByType('resource').map(r=>new URL(r.name))
            .filter(u=>u.pathname.endsWith('.mjs')).map(u=>u.pathname+u.search));
        assert.deepEqual([...new Set(assets)].sort(),['learning-data','practice-history','practice-store','practice-input',
            'library-picker','office-input','vocabulary-import','pronunciation'].map(n=>'/'+n+'.mjs?v='+(n==='pronunciation'?'quiz8':'quiz7')).sort());
        await click(p,'hub-tab-custom');await fill(p,'word-input','big#大的\nlarge#大的');
        await start(p);await p.keyboard.type('biglarge');
        await click(p,'typing-spelling');await show(p,'check-button');
        await answer(p,'small');await show(p,'correction-guide-box');
        await fill(p,'english-input','big');await click(p,'next-button');await show(p,'score-display');
        const prior=await history(store,uid);
        const misses=[...prior.values()].filter(r=>r.score===0);
        assert.deepEqual(misses.map(r=>r.sessionWords[0].accepted),[['big','large']]);
        await click(p,'retest-session-wrong-btn');await show(p,'check-button');
        await fill(p,'english-input','lar');await p.reload();await show(p,'practice-drafts');
        await p.locator('.resume-draft').click();await show(p,'check-button');
        assert.equal(await p.locator('#english-input').inputValue(),'lar');
        await answer(p,'large');await show(p,'next-button');await p.reload();await show(p,'practice-drafts');
        await p.locator('.resume-draft').click();await show(p,'next-button');
        await p.evaluate(()=>window.failPractice='before');
        await click(p,'next-button');await closeMessage(p,/本机保留/);
        const id=await p.evaluate(()=>window.observedId);
        await p.reload();await show(p,'retry-practice');await click(p,'retry-practice');
        await p.locator('#pending-practice').waitFor({state:'hidden'});
        const saved=await history(store,uid);
        for(const [k,row] of prior)assert.deepEqual(saved.get(k),row);
        assert.deepEqual([...saved].filter(([k])=>!prior.has(k)).map(([k,r])=>[k,r.score,r.totalWords,r.sessionWords[0].english,r.sessionWords[0].accepted]),
            [[id,1,1,'large',['big','large']]]);
        await isText(p,'wrong-words-count-display','1');
        await click(p,'hub-tab-wrong');await click(p,'hub-wrong-sheet');await show(p,'sheet-page');
        await p.locator('[data-output="online"]').click();await click(p,'sheet-generate');await show(p,'sheet-exam');
        await p.locator('#sheet-rows input').fill('large');await click(p,'sheet-submit');await show(p,'sheet-result');
        const final=await history(store,uid);
        assert.deepEqual([...final].filter(([k])=>!saved.has(k)).map(([,r])=>[r.score,r.totalWords,r.sessionWords[0].english]),[[1,1,'large']]);
        for(const [k,row] of saved)assert.deepEqual(final.get(k),row);
        await p.context().close();
        console.log('PASS 入口模块版本一致，同义词错后重练、两次刷新、按原号补存和错题出卷均能接受第二个答案');
    }
    {
        const {person}=releaseHelpers(open,store,auth);
        const {p,uid}=await person('词性与提示');
        const base=store.doc(root+'/privateData/'+uid);
        await base.collection('wordLibraries').doc('legacy').create({name:'旧教材',userId:uid});
        await base.collection('wordSubsets').doc('unit').create({name:'旧词头',libraryId:'legacy',userId:uid});
        const source=base.collection('libraryWords').doc('annotated');
        const original={english:'book（名词）',chinese:'BOOK 书',libraryId:'legacy',subsetId:'unit',userId:uid};
        await source.create(original);
        await click(p,'hub-tab-library');await p.locator('#library-scope').selectOption('private');
        await click(p,'select-library-for-practice-button');await p.locator('.library-header').click();
        await p.locator('.subset-checkbox').first().check();await isText(p,'selected-word-count','1');
        await click(p,'confirm-library-selection-button');await start(p,'library');
        assert.equal(await word(p).textContent(),'book');
        await p.keyboard.type('book');await click(p,'typing-sheet');await show(p,'sheet-page');
        assert.equal(await p.locator('#sheet-rows tr td').nth(1).textContent(),'____ 书');
        await click(p,'sheet-back');await click(p,'typing-dictation');await show(p,'dictation-hint-toggle-btn');
        await click(p,'dictation-hint-toggle-btn');await show(p,'dictation-chinese-revealed');
        assert.equal(await p.locator('.dictation-revealed-text').textContent(),'____ 书');
        await click(p,'dictation-mode-toggle-btn');await isText(p,'chinese-prompt','____ 书');
        await fill(p,'english-input','bo');await p.reload();await show(p,'practice-drafts');
        await p.locator('.resume-draft').click();await show(p,'check-button');
        await isText(p,'chinese-prompt','____ 书');
        assert.equal(await p.locator('#english-input').inputValue(),'bo');
        await answer(p,'book');await show(p,'next-button');await isText(p,'chinese-prompt','BOOK 书');
        await click(p,'next-button');await show(p,'score-display');
        assert.deepEqual([...(await history(store,uid)).values()].map(r=>[r.mode,r.score,r.sessionWords[0].english]).sort(),
            [['spelling',1,'book'],['typing-words',1,'book']]);
        assert.deepEqual((await source.get()).data(),original);
        await p.context().close();
        console.log('PASS 旧词头跟打只输入英文，试卷、听音提示、切换与续练均遮盖答案，判分后显示原义，私有库原件不变');
    }
    {
        const {person}=releaseHelpers(open,store,auth);
        const {p,uid,ref}=await person('多义错题');
        const source=store.collection(root+'/users/'+uid+'/practiceSessions').doc('bank-test');
        await source.create({userId:uid,profileId:ref.id,profileName:'多义错题',practiceMode:'看中文写单词试卷',
            source:'custom',mode:'spelling',score:0,totalWords:3,accuracy:0,endTime:new Date(),
            sessionWords:['银行','河岸','银行'].map(chinese=>({english:'bank',chinese,wasCorrect:false,timeTakenSeconds:1}))});
        const prior=await history(store,uid);
        await click(p,'hub-tab-wrong');await show(p,'hub-wrong-btn-select-all');await click(p,'hub-wrong-btn-select-all');
        const meanings=()=>p.locator('#sheet-rows tr td:nth-child(2)').allTextContents();
        await click(p,'hub-wrong-sheet');await show(p,'sheet-page');
        const direct=await meanings();assert.deepEqual(direct,['银行','河岸']);
        await click(p,'sheet-back');
        await p.locator('#hub-wrong-modes-grid [data-mode="typing-words"]').click();
        await isText(p,'hub-wrong-stat-tag','已选 1/1 组 (共 2 词)');
        await start(p,'wrong',2);
        await p.keyboard.type('bankbankba');await current(p,'n');
        await p.reload();await show(p,'practice-drafts');await p.locator('.resume-draft').click();
        await current(p,'n');await isText(p,'progress','第 2 / 2 词 · 第 1/2 遍 (总计 3/4 题)');
        await p.keyboard.type('nkbank');await click(p,'typing-sheet');await show(p,'sheet-page');
        assert.deepEqual(await meanings(),direct);
        const final=await history(store,uid);
        assert.deepEqual(final.get('bank-test'),prior.get('bank-test'));
        const added=[...final].filter(([id])=>!prior.has(id)).map(([,r])=>r);
        assert.deepEqual(added.map(r=>[r.mode,r.score,r.totalWords]),[['typing-words',4,4]]);
        assert.deepEqual(added[0].sessionWords.map(w=>[w.english,w.chinese]),direct.flatMap(c=>[['bank',c],['bank',c]]));
        await p.context().close();
        console.log('PASS 同词多义错题勾选、跟打、半词刷新和出卷均保留两种释义，重复记录不增加题数');
    }
    {
        const {person}=releaseHelpers(open,store,auth);
        const {p,uid}=await person('例句合并');
        await click(p,'settings-gear-button');await p.locator('#show-example-sentence-checkbox').check();
        await click(p,'settings-close-button');
        const calls=[],gate=Promise.withResolvers();
        await p.route(new URL('/api',p.url()).href,async route=>{
            const body=route.request().postDataJSON();
            if(body.action!=='exampleSentenceDeepSeek')return route.fallback();
            calls.push(body.data.word);
            await gate.promise;
            return route.fulfill({json:{success:true,data:{englishSentence:'A cat.',chineseSentence:'一只猫。'}}});
        });
        await click(p,'hub-tab-custom');await fill(p,'word-input','cat#猫');
        await start(p,'custom',3);
        await until(()=>calls.length>0,'例句预加载');
        await p.keyboard.type('catc');await current(p,'a');
        gate.resolve();await isText(p,'english-example-sentence','A cat.');
        await p.keyboard.type('atc');await current(p,'a');await show(p,'example-sentence-container');
        await isText(p,'chinese-example-sentence','一只猫。');
        await p.keyboard.type('at');await show(p,'score-display');
        assert.deepEqual(calls,['cat']);
        assert.deepEqual([...(await history(store,uid)).values()].map(r=>[r.totalWords,r.score]),[[3,3]]);
        await p.context().close();
        console.log('PASS 例句预加载与三遍跟打共用一次延迟响应，换遍仍显示对应例句，成绩正常');
    }
    {
        const {person}=releaseHelpers(open,store,auth);
        const {p,uid}=await person('按键统计');
        await click(p,'hub-tab-custom');await fill(p,'word-input','apple#苹果');
        await p.locator('#hub-custom-modes-grid [data-mode="typing-words"]').click();
        const box=p.locator('#hub-custom-repetition-box');
        await box.locator('[data-count="custom"]').click();
        await box.locator('.hub-rep-input').fill('40');
        await click(p,'hub-custom-launch-btn');await current(p,'a');
        await p.keyboard.type('x');await current(p,'a');
        await p.keyboard.type('apple'.repeat(39)+'appl');
        const accuracy=id=>p.locator('#'+id+' [data-typing="accuracy"]').textContent();
        assert.equal(await accuracy('typing-meter'),'99.5%');
        await p.keyboard.type('e');await show(p,'score-display');
        assert.equal(await accuracy('score-display'),'99.5%');
        assert.equal(await p.locator('#score-display [data-typing="clean"]').textContent(),'39/40');
        const download=p.waitForEvent('download');
        await click(p,'typing-export');
        const path=await (await download).path();
        const html=(await import('node:fs')).readFileSync(path,'utf8');
        assert.match(html,/最终正确率 100%[\s\S]*按键准确率 99\.5% · 无错遍数 39\/40[\s\S]*正确输入 200 个字符，按错 1 次/);
        const records=[...(await history(store,uid)).values()];
        assert.deepEqual(records.map(r=>[r.score,r.totalWords,r.accuracy]),[[40,40,1]]);
        assert.equal(records[0].sessionWords.filter(w=>w.wasCorrect).length,40);
        await click(p,'restart-button');await isText(p,'wrong-words-count-display','0');
        await p.context().close();
        console.log('PASS 按键准确率实时、结算和下载报告均为 99.5%，40 遍全部拼对且未新增错题');
    }
    {
        const {person}=releaseHelpers(view=>open(view,{hasTouch:true,isMobile:true}),store,auth);
        const {p,uid,ref}=await person('本轮键位分析');
        const fits=async()=>assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        await click(p,'hub-tab-custom');await fill(p,'word-input','cat#猫');
        await start(p,'custom',2,true);
        await p.setViewportSize({width:320,height:720});
        await p.keyboard.type('c');
        await p.keyboard.press('Alt+t');
        assert.equal(await p.locator('.typing-chinese-sub').isVisible(),false);
        await p.keyboard.press('Alt+m');await p.keyboard.press('Alt+m');
        await click(p,'typing-focus');
        await current(p,'a');
        await p.keyboard.press('Escape');await show(p,'typing-break');
        assert.equal(await word(p).isVisible(),false);
        await p.locator('#typing-size').selectOption('xl');
        await p.locator('#typing-read').selectOption('manual');
        await p.locator('#typing-phonetic').uncheck();
        await fits();await capture(p,'preferences');
        await p.locator('#typing-resume').focus();await p.keyboard.press('Enter');
        await current(p,'a');
        await isText(p,'typing-focus','退出沉浸');
        await noOverflow(p);
        await p.keyboard.type('s');await current(p,'c');
        await p.keyboard.type('cat');
        await until(async()=>await word(p).textContent()==='c__','第二遍渐隐');
        await p.keyboard.press('Alt+h');
        assert.equal(await word(p).textContent(),'cat');
        await until(async()=>await word(p).textContent()==='c__','快捷提示收起');
        await p.keyboard.type('cs');await current(p,'c');
        await p.keyboard.type('c');await current(p,'_');
        await p.reload();await show(p,'practice-drafts');await p.locator('.resume-draft').click();
        await current(p,'_');
        await isText(p,'typing-focus','退出沉浸');
        assert.equal(await p.locator('#quiz-section').getAttribute('data-size'),'xl');
        assert.equal(await p.locator('.typing-chinese-sub').isVisible(),false);
        await word(p).tap();await p.keyboard.press('Alt+t');
        await p.locator('.typing-chinese-sub').waitFor();
        await p.setViewportSize({width:390,height:844});
        await noOverflow(p);await capture(p,'focus');
        assert.equal((await history(store,uid)).size,0);
        await p.keyboard.type('at');await show(p,'typing-weak');
        const saved=await history(store,uid);
        assert.equal(saved.size,1);
        const [record]=saved.values();
        assert.deepEqual([record.mode,record.profileId,record.score,record.totalWords],['typing-words',ref.id,2,2]);
        assert.doesNotMatch(JSON.stringify(record),/"(?:pairs|typingStats|typingPreferences|raw|hits)":/);
        assert.deepEqual(await p.locator('#typing-insights tbody tr > *').allTextContents(),['A','S × 2','2','左手小指']);
        assert.equal(await p.locator('#score-display [data-typing="accuracy"]').textContent(),'80%');
        await fits();await capture(p,'insights');
        const download=p.waitForEvent('download');
        await click(p,'typing-export');const result=await download;
        assert.match(result.suggestedFilename(),/^跟打练习报告-\d+\.html$/);
        const html=(await import('node:fs')).readFileSync(await result.path(),'utf8');
        assert.ok(!html.includes(uid) && !html.includes(ref.id) && !html.includes('本轮键位分析'));
        const report=await p.evaluate(text=>{
            const doc=new DOMParser().parseFromString(text,'text/html');
            return [doc.title,doc.querySelectorAll('script,iframe,img,link,form').length,
                Array.from(doc.querySelectorAll('tbody'),el=>el.rows.length),doc.body.textContent];
        },html);
        assert.deepEqual(report.slice(0,3),['跟打练习报告',0,[1,2]]);
        assert.match(report[3],/2 \/ 2 遍.*最终正确率 100%.*按键准确率 80%.*S × 2.*cat猫正确/s);
        if(process.env.VOCAB_TYPING_DIR)await result.saveAs(process.env.VOCAB_TYPING_DIR+'/'+process.env.VOCAB_CHANNEL+'-report.html');
        await click(p,'typing-weak');await show(p,'typing-drill');
        await p.setViewportSize({width:320,height:720});await fits();
        assert.equal(await p.locator('#drill-keys button').count(),26);
        assert.equal(await p.locator('.target-key').textContent(),'A');
        await p.keyboard.type('z');await isText(p,'drill-progress','已完成 0 / 6 键 · 误按 1 次');
        await p.locator('#drill-keys .target-key').tap();
        await capture(p,'drill');
        await p.keyboard.type('sasaa');await show(p,'drill-again');
        await isText(p,'drill-hint','按键准确率 86%');
        await click(p,'drill-again');await isText(p,'drill-progress','已完成 0 / 6 键 · 误按 0 次');
        await p.keyboard.press('Escape');await show(p,'typing-next');
        await click(p,'typing-spelling');await isText(p,'chinese-prompt','猫');
        for(const id of ['typing-pause','typing-focus','typing-insights','typing-drill'])
            assert.equal(await p.locator('#'+id).isVisible(),false);
        await answer(p,'cat');await click(p,'next-button');await show(p,'score-display');
        const final=await history(store,uid);
        for(const [id,row] of saved)assert.deepEqual(final.get(id),row);
        assert.deepEqual([...final].filter(([id])=>!saved.has(id)).map(([,r])=>[r.mode,r.score]),[['spelling',1]]);
        await click(p,'restart-button');await isText(p,'wrong-words-count-display','0');
        await p.context().close();
        console.log('PASS 沉浸偏好、暂停和快捷提示刷新续打后保留易错字母，离线报告与成绩一致，专项支持触屏和键盘，不写错题及额外场次');
    }
}

async function checkWorksheets(open,store,auth){
    const {person,one}=releaseHelpers(open,store,auth);
    const mode=(p,name)=>p.locator('[data-output="'+name+'"]').click();
    const version=(p,name)=>p.locator('#sheet-version [data-key="'+name+'"]').click();
    const prompts=p=>p.locator('#sheet-rows td:nth-child(2)').allTextContents();
    const capture=process.env.VOCAB_SHEET_DIR;
    const file=name=>capture+'/'+process.env.VOCAB_CHANNEL+'-'+name;
    const screenshot=async(p,name)=>{
        if(capture)await p.screenshot({path:file(name+'.png'),animations:'disabled'});
    };
    const custom=async(p,text)=>{
        await click(p,'hub-tab-custom');await fill(p,'word-input',text);
        await click(p,'hub-custom-sheet');await show(p,'sheet-page');
    };
    const docx=async(p,name,prefix='')=>{
        const download=p.waitForEvent('download');
        await click(p,'sheet-generate');
        const result=await download;
        assert.ok(result.suggestedFilename().endsWith(name+'.docx'));
        if(capture)await result.saveAs(file(prefix+name+'.docx'));
        const bytes=(await import('node:fs')).readFileSync(await result.path());
        return p.evaluate(async base64=>{
            const zip=await window.JSZip.loadAsync(base64,{base64:true});
            const xml=await zip.file('word/document.xml').async('string');
            const doc=new DOMParser().parseFromString(xml,'application/xml');
            if(doc.querySelector('parsererror'))throw Error('试卷格式错误');
            const rows=[...doc.getElementsByTagNameNS('*','tr')];
            return {text:doc.documentElement.textContent,rows:rows.slice(1).map(tr=>
                [...tr.getElementsByTagNameNS('*','tc')].map(tc=>tc.textContent))};
        },bytes.toString('base64'));
    };
    {
        const {p,uid}=await person('出卷测试');
        await one(p);await click(p,'restart-button');
        const before=await history(store,uid);
        assert.equal(before.size,1);
        const source=['apple#苹果','pear#梨','orange#橙子','watermelon#西瓜','grape#葡萄','peach#桃子','banana#香蕉',
            'tomato#番茄','potato#土豆','carrot#胡萝卜','tea#茶','milk#牛奶','bread#面包','rice#米饭','egg#鸡蛋',
            'chicken#鸡肉','fish#鱼','soup#汤','butter#黄油','cake#蛋糕','ice cream#冰淇淋','coffee#咖啡',
            'juice#果汁','water#水','salad#沙拉'];
        const list=source.join('\n');
        await screenshot(p,'home');
        await custom(p,list);
        assert.equal((await prompts(p)).length,20);
        await fill(p,'sheet-count','26');await show(p,'sheet-notice');
        assert.ok(await p.locator('#sheet-generate').isDisabled());
        await click(p,'sheet-all');await click(p,'sheet-shuffle');
        const shuffled=await prompts(p);
        assert.deepEqual([...shuffled].sort(),source.map(q=>q.split('#')[1]).sort());
        for(const name of ['word','online','pdf']){
            await mode(p,name);
            assert.deepEqual(await prompts(p),shuffled);
        }
        await click(p,'sheet-reset');await fill(p,'sheet-name','食物与饮料');
        await screenshot(p,'preview');
        for(const width of [390,320]){
            await sizeHome(p,width,800);
            await screenshot(p,'preview-'+width);
            const size=await p.evaluate(()=>[document.documentElement.scrollWidth,innerWidth]);
            assert.equal(size[0],size[1]);
        }
        await sizeHome(p,1366,840);
        await p.evaluate(()=>{window.print=()=>{window.printCount=(window.printCount||0)+1;};});
        for(const [key,name] of [['no','学生卷'],['yes','参考答案']]){
            await mode(p,'pdf');await version(p,key);
            await click(p,'sheet-generate');
            await p.emulateMedia({media:'print'});
            assert.equal(await p.locator('#sheet-config').isVisible(),false);
            assert.equal(await p.locator('#persistent-profile-display').isVisible(),false);
            const visible=await p.locator('body').innerText();
            assert.equal(visible.includes('apple'),key==='yes');
            assert.equal(visible.includes('出卷测试'),false);
            const pdf=await p.pdf({preferCSSPageSize:true,...(capture?{path:file(name+'.pdf')}:{})});
            assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
            await p.emulateMedia({media:'screen'});
            await mode(p,'word');
            const exported=await docx(p,name);
            assert.equal(exported.text.includes('apple'),key==='yes');
            assert.deepEqual(exported.rows,source.map((r,i)=>{
                const [en,zh]=r.split('#');return [String(i+1),zh,key==='yes'?en:''];
            }));
        }
        assert.equal(await p.evaluate(()=>window.printCount),2);
        await click(p,'sheet-back');
        assert.equal(await p.locator('#word-input').inputValue(),list);
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        assert.deepEqual(await history(store,uid),before);
        await p.context().close();
        console.log('PASS 打印和 Word 学生卷与答案分离，原序和抽题共用同一题组，导出未增加学习记录');
    }
    {
        const {p,uid,ref}=await person('在线学员');
        await one(p);await click(p,'restart-button');
        const before=await history(store,uid);
        await custom(p,'big#大的\nlarge#大的\npear#梨\nice cream#冰淇淋\napple#苹果');
        assert.deepEqual(await prompts(p),['大的','梨','冰淇淋','苹果']);
        await version(p,'yes');await mode(p,'online');
        assert.doesNotMatch(await p.locator('#sheet-page').innerText(),/large|pear|apple/);
        await click(p,'sheet-generate');await show(p,'sheet-exam');
        const fields=p.locator('#sheet-rows input');
        await fields.nth(2).fill('ice');
        await fields.first().fill('small');
        await fields.first().fill(' LARGE ');
        await click(p,'sheet-back');await show(p,'practice-drafts');
        assert.match(await p.locator('#draft-list').innerText(),/已填 2 \/ 4/);
        assert.deepEqual(await history(store,uid),before);
        const resume=async()=>{
            await p.locator('.resume-draft').click();await show(p,'sheet-exam');
            assert.deepEqual(await prompts(p),['大的','梨','冰淇淋','苹果']);
        };
        await resume();
        assert.equal(await fields.first().inputValue(),' LARGE ');
        await fields.nth(2).fill('ice   cream');
        await fields.nth(1).fill('bear');
        await fields.nth(1).fill('');
        await p.reload();await show(p,'practice-drafts');await resume();
        assert.deepEqual(await fields.evaluateAll(list=>list.map(n=>n.value)),[' LARGE ','','ice   cream','']);
        await fields.nth(1).fill('bear');
        await click(p,'sheet-blank');
        assert.equal(await fields.nth(3).evaluate(n=>n===document.activeElement),true);
        await sizeHome(p,390,844);await screenshot(p,'online');
        p.once('dialog',dialog=>dialog.dismiss());
        await click(p,'sheet-submit');
        assert.deepEqual(await history(store,uid),before);
        p.once('dialog',dialog=>dialog.accept());
        await click(p,'sheet-submit');await show(p,'sheet-result');
        assert.match(await p.locator('#sheet-result').innerText(),/2 \/ 4 题.*50%.*错题 2 道.*1 道未作答/);
        await screenshot(p,'result');
        const final=await history(store,uid);
        for(const [id,row] of before)assert.deepEqual(final.get(id),row);
        const additions=[...final].filter(([id])=>!before.has(id));
        assert.equal(additions.length,1);
        const record=additions[0][1];
        assert.deepEqual([record.profileId,record.score,record.totalWords,record.mode,record.source],[ref.id,2,4,'spelling','custom']);
        assert.deepEqual(record.sessionWords.map(w=>[w.english,w.wasCorrect,w.timeTakenSeconds]),[
            ['large',true,null],['pear',false,null],['ice cream',true,null],['apple',false,null]]);
        await click(p,'sheet-back');await click(p,'hub-tab-wrong');
        await isText(p,'wrong-words-count-display','2');
        await click(p,'hub-wrong-btn-latest-1');await click(p,'hub-wrong-sheet');await show(p,'sheet-page');
        assert.deepEqual((await prompts(p)).sort(),['梨','苹果'].sort());
        await click(p,'sheet-back');await p.reload();await isText(p,'current-user-display','在线学员');
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        assert.deepEqual(await history(store,uid),final);
        await p.context().close();
        console.log('PASS 在线整卷跳题、清空、暂存及刷新恢复，交卷自动批改保存一场，错题可再次出卷');
    }
    {
        const {p,uid}=await person('错题再出卷');
        const begin=async()=>{
            await mode(p,'online');await click(p,'sheet-generate');await show(p,'sheet-exam');
        };
        const fields=p.locator('#sheet-rows input');
        const home=async()=>{
            await click(p,'sheet-back');await p.reload();await isText(p,'current-user-display','错题再出卷');
        };
        await custom(p,'bank#银行\nbig#大的\nlarge#大的');
        await begin();
        await fields.first().fill('river');await fields.last().fill('small');
        await p.evaluate(()=>window.failPractice='before');
        await click(p,'sheet-submit');await closeMessage(p,/本机保留/);
        await show(p,'sheet-result');await home();await show(p,'retry-practice');
        await click(p,'retry-practice');await p.locator('#pending-practice').waitFor({state:'hidden'});
        const first=await history(store,uid);
        assert.equal(first.size,1);
        assert.deepEqual([...first.values()][0].sessionWords[1].accepted,['big','large']);
        await custom(p,'bank#河岸\negg#鸡蛋');
        await begin();
        await fields.first().fill('river');await fields.last().fill('egg');
        await click(p,'sheet-submit');await show(p,'sheet-result');await home();
        const before=await history(store,uid);
        assert.equal(before.size,2);
        for(const [id,row] of first)assert.deepEqual(before.get(id),row);
        await click(p,'hub-tab-wrong');await isText(p,'wrong-words-count-display','2');
        await click(p,'hub-wrong-btn-select-all');await click(p,'hub-wrong-sheet');await show(p,'sheet-page');
        assert.deepEqual(await prompts(p),['河岸','银行','大的']);
        await version(p,'yes');
        assert.deepEqual(await p.locator('#sheet-rows td:last-child').allTextContents(),['bank','bank','big / large']);
        await mode(p,'word');
        const key=await docx(p,'参考答案','错题-');
        assert.deepEqual(key.rows,[['1','河岸','bank'],['2','银行','bank'],['3','大的','big / large']]);
        await version(p,'no');
        assert.deepEqual((await docx(p,'学生卷','错题-')).rows.map(r=>r[2]),['','','']);
        assert.deepEqual(await history(store,uid),before);
        await begin();
        await fields.first().fill('bank');await fields.nth(1).fill('bank');await fields.last().fill(' LARGE ');
        await click(p,'sheet-back');await p.reload();await show(p,'practice-drafts');
        await p.locator('.resume-draft').click();await show(p,'sheet-exam');
        await click(p,'sheet-submit');await show(p,'sheet-result');
        assert.match(await p.locator('#sheet-result').innerText(),/3 \/ 3 题.*100%.*错题 0 道/);
        await home();
        const after=await history(store,uid);
        assert.equal(after.size,3);
        for(const [id,row] of before)assert.deepEqual(after.get(id),row);
        const [[,retry]]=[...after].filter(([id])=>!before.has(id));
        assert.deepEqual([retry.source,retry.score,retry.totalWords],['wrong',3,3]);
        assert.deepEqual(retry.sessionWords.map(w=>[w.english,w.chinese,w.wasCorrect]),[
            ['bank','河岸',true],['bank','银行',true],['large','大的',true]
        ]);
        await p.context().close();
        console.log('PASS 错题试卷补存、刷新和暂存恢复均保留同义答案及同词不同义，导出与判分一致');
    }
    {
        const {p,uid,ref}=await person('词库试卷');
        const base=store.doc(root+'/privateData/'+uid);
        await base.collection('wordLibraries').doc('private').create({name:'个人教材',userId:uid});
        await base.collection('wordSubsets').doc('unit').create({name:'单元一',libraryId:'private',userId:uid});
        const word=base.collection('libraryWords').doc('owl');
        await word.create({english:'owl',chinese:'旧释义',libraryId:'private',subsetId:'unit',userId:uid});
        await click(p,'hub-tab-library');await p.locator('#library-scope').selectOption('private');
        await click(p,'hub-library-sheet');await p.locator('.library-header').click();
        await p.locator('.subset-checkbox').first().check();
        await isText(p,'selected-word-count','1');await isText(p,'confirm-and-start','确认并出卷');
        await word.update({chinese:'猫头鹰'});
        const original=(await word.get()).data();
        await click(p,'confirm-and-start');await show(p,'sheet-page');
        assert.deepEqual(await prompts(p),['猫头鹰']);
        await mode(p,'online');await click(p,'sheet-generate');await show(p,'sheet-exam');
        await p.locator('#sheet-rows input').fill('owl');
        await p.evaluate(()=>window.failPractice='before');
        await click(p,'sheet-submit');await closeMessage(p,/本机保留/);
        const id=await p.evaluate(()=>window.observedId);
        await show(p,'sheet-result');
        assert.equal((await history(store,uid)).size,0);
        await p.reload();await show(p,'retry-practice');
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        await click(p,'retry-practice');await p.locator('#pending-practice').waitFor({state:'hidden'});
        const saved=await history(store,uid);
        assert.deepEqual([...saved].map(([k,r])=>[k,r.profileId,r.source,r.score,r.totalWords]),[[id,ref.id,'library',1,1]]);
        assert.deepEqual((await word.get()).data(),original);
        await p.context().close();
        console.log('PASS 已选词库出卷核对新释义，断网交卷转入待存并按原号补存一次，词库原件不变');
    }
}

async function checkPracticeRecovery(open,store,auth){
    const {person,begin}=releaseHelpers(open,store,auth);
    const paper=async(p,text)=>{
        await click(p,'hub-tab-custom');await fill(p,'word-input',text);
        await click(p,'hub-custom-sheet');await show(p,'sheet-page');
        await p.locator('[data-output="online"]').click();await click(p,'sheet-generate');await show(p,'sheet-exam');
        return p.locator('#sheet-rows input');
    };
    const resume=async p=>{
        await show(p,'practice-drafts');await p.locator('.resume-draft').click();
    };
    const progress=p=>p.evaluate(async()=>{
        const read=req=>new Promise((resolve,reject)=>{
            req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
        });
        const db=await read(indexedDB.open('vocabulary-practice-drafts'));
        try{
            const tx=db.transaction(['summaries','steps']);
            const [[s],steps]=await Promise.all(['summaries','steps'].map(k=>read(tx.objectStore(k).getAll())));
            return {id:s.id,tail:sessionStorage.getItem('vocab-practice-tail:'+s.id),answered:s.answered,
                input:steps[0].input,answers:steps.slice(1).map(w=>w.response??w.wasCorrect)};
        }finally{db.close()}
    });
    // 只中止本页草稿库的下一次写事务，紧接着发出一个独立的进度更新。
    const interrupt=(p,scenario)=>p.evaluate(async scenario=>{
        const proto=IDBDatabase.prototype,original=proto.transaction;
        const aborted=new Promise(resolve=>{
            proto.transaction=function(...args){
                const tx=original.apply(this,args);
                if(this.name==='vocabulary-practice-drafts' && args[1]==='readwrite'){
                    proto.transaction=original;
                    tx.addEventListener('abort',()=>resolve(true));
                    queueMicrotask(()=>tx.abort());
                }
                return tx;
            };
        });
        const enter=(field,value)=>{
            field.value=value;
            field.dispatchEvent(new InputEvent('input',{bubbles:true}));
        };
        try{
            if(scenario==='typing'){
                const field=document.getElementById('english-input');
                enter(field,'cat');enter(field,'c');
            }else{
                const fields=document.querySelectorAll('#sheet-rows input');
                enter(fields[0],scenario==='discard'?'wrong':'cat');
                if(scenario==='cursor')window.dispatchEvent(new Event('pagehide'));
                if(scenario==='next')enter(fields[1],'pear');
            }
            if(proto.transaction!==original)throw Error('未触发预期的草稿事务');
            return await aborted;
        }finally{proto.transaction=original}
    },scenario);
    for(const scenario of ['cursor','next','discard']){
        const {p,uid}=await person('试卷'+scenario);
        const fields=await paper(p,'cat#猫\npear#梨');
        await fields.first().fill(scenario==='discard'?'cat':'cta');
        if(scenario!=='next')await fields.last().fill('pear');
        await until(async()=>!(await progress(p)).tail,'初始试卷完成保存');
        const before=await progress(p);
        assert.equal(await interrupt(p,scenario),true);
        if(scenario==='discard'){
            await show(p,'draft-warning');
            let prompt=null;
            p.once('dialog',async d=>{prompt=d.message();await d.accept()});
            await click(p,'sheet-back');await show(p,'practice-drafts');
            assert.match(prompt,/放弃本页/);
            assert.deepEqual(await progress(p),before);
        }else{
            await until(async()=>!(await progress(p)).tail,'后续写入确认');
            assert.deepEqual((await progress(p)).answers,['cat','pear']);
            await p.reload();
        }
        await resume(p);await show(p,'sheet-exam');
        assert.deepEqual(await fields.evaluateAll(nodes=>nodes.map(n=>n.value)),['cat','pear']);
        assert.equal((await history(store,uid)).size,0);
        await click(p,'sheet-submit');await show(p,'sheet-result');
        const after=await history(store,uid);
        assert.deepEqual([...after.keys()],[before.id]);
        assert.equal(after.get(before.id).score,2);
        await p.context().close();
    }
    console.log('PASS 试卷更正后中止一次写入，续填和更新游标均保留正确答案，明确放弃更改只恢复原稿');
    {
        const {p,uid}=await person('连续跟打');
        await click(p,'hub-tab-custom');await fill(p,'word-input','cat#猫');
        await p.locator('#hub-custom-modes-grid [data-mode="typing-words"]').click();
        await p.locator('#hub-custom-repetition-box [data-count="2"]').click();await click(p,'hub-custom-launch-btn');
        await p.locator('.inline-typing .typing-letter.current').waitFor();
        const {id}=await progress(p);
        assert.equal(await interrupt(p,'typing'),true);
        await until(async()=>!(await progress(p)).tail,'跟打第二遍保存');
        assert.deepEqual(await progress(p),{id,answered:1,tail:null,input:'c',answers:[true]});
        await p.reload();await resume(p);
        await p.locator('.inline-typing .typing-letter.current').waitFor();
        assert.equal(await p.locator('#english-input').inputValue(),'c');
        assert.equal((await history(store,uid)).size,0);
        await p.keyboard.type('at');await show(p,'score-display');
        const after=await history(store,uid);
        assert.deepEqual([...after.keys()],[id]);assert.equal(after.get(id).score,2);
        await p.context().close();
        console.log('PASS 跟打第一遍写入中断后继续第二遍，刷新保留判分与半词并按原编号保存一次');
    }
    {
        const {p,uid}=await person('待存冲突');
        const pending=()=>p.evaluate(async()=>{
            const read=req=>new Promise((resolve,reject)=>{
                req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
            });
            const db=await read(indexedDB.open('vocabulary-pending-practice'));
            try{
                const entries=await read(db.transaction('pending').objectStore('pending').getAll());
                return entries.map(({id,record})=>({id,record:{...record,startTime:+record.startTime,endTime:+record.endTime}}));
            }finally{db.close()}
        });
        for(const [item,value] of [['cat#猫','cat'],['pear#梨','pear']]){
            await begin(p,item);await answer(p,value);await show(p,'next-button');
            await p.evaluate(()=>window.failPractice='before');
            await click(p,'next-button');await closeMessage(p,/本机保留/);await show(p,'score-display');
            await click(p,'restart-button');await show(p,'retry-practice');
        }
        const entries=await pending();assert.equal(entries.length,2);
        const [first,second]=entries,{startTime,endTime,...fields}=first.record;
        const ref=store.collection(root+'/users/'+uid+'/practiceSessions').doc(first.id);
        await ref.create({...fields,startTime:new Date(startTime),endTime:new Date(endTime),savedAt:new Date(),
            sessionWords:fields.sessionWords.map(w=>({...w,english:'owl',chinese:'猫头鹰'}))});
        const original=(await ref.get()).data();
        for(let i=0;i<2;i++){
            await p.reload();await show(p,'retry-practice');await click(p,'retry-practice');
            await closeMessage(p,/同一编号.*未覆盖/);
            const saved=await history(store,uid);
            assert.deepEqual(await pending(),[first]);assert.equal(saved.size,2);
            assert.deepEqual(saved.get(first.id),original);
            assert.deepEqual(saved.get(second.id).sessionWords,second.record.sessionWords);
        }
        await p.context().close();
        console.log('PASS 两场待存首场冲突仍补存下一场，两次刷新重试均保留冲突双方原件');
    }
    for(const entry of ['review','analysis']){
        const {p,uid}=await person('拼写'+entry);
        const fields=await paper(p,'big#大的\nlarge#大的');
        await fields.fill('small');await click(p,'sheet-submit');await show(p,'sheet-result');
        await click(p,'sheet-back');await isText(p,'wrong-words-count-display','1');
        const [[id,original]]=await history(store,uid);
        assert.deepEqual(original.sessionWords[0].accepted,['big','large']);
        if(entry==='review')await click(p,'review-quick-start');
        else{await click(p,'analysis-quick-btn');await click(p,'analysis-start')}
        await isText(p,'chinese-prompt','大的');
        await answer(p,'large');await show(p,'next-button');await click(p,'next-button');await show(p,'score-display');
        const after=await history(store,uid);
        assert.deepEqual(after.get(id),original);after.delete(id);
        assert.equal(after.size,1);
        const [record]=after.values();
        assert.deepEqual([record.source,record.score,record.totalWords,record.sessionWords[0].english,
            record.sessionWords[0].accepted],['review',1,1,'large',['big','large']]);
        await click(p,'restart-button');await isText(p,'wrong-words-count-display','1');
        await p.context().close();
    }
    console.log('PASS 多答案试卷错题在间隔复习和学习分析中接受第二个答案，原卷逐字段不变且未新增错题');
}

async function checkStudyProgress(open,store,auth){
    const {person,begin}=releaseHelpers(open,store,auth);
    const leave=async p=>{await click(p,'back-to-menu-button');await show(p,'quiz-leave')};
    const keep=async p=>{
        await click(p,'leave-keep');await show(p,'practice-drafts');
        await p.reload();await show(p,'practice-drafts');await p.locator('.resume-draft').click();
    };
    {
        const {p,uid}=await person('主动暂存');
        await begin(p,'cat#猫');await fill(p,'english-input','ca');
        await leave(p);
        assert.ok(await p.locator('#quiz-leave').evaluate(el=>el.matches(':modal')));
        await click(p,'leave-continue');
        assert.equal(await p.locator('#english-input').inputValue(),'ca');
        await leave(p);await keep(p);await show(p,'english-input');
        assert.equal(await p.locator('#english-input').inputValue(),'ca');
        assert.equal((await history(store,uid)).size,0);
        await answer(p,'cat');await click(p,'next-button');await show(p,'score-display');
        assert.deepEqual([...(await history(store,uid)).values()].map(s=>[s.score,s.totalWords]),[[1,1]]);
        await p.context().close();
        console.log('PASS 拼写首题半词可取消返回或暂存，刷新续答后只保存一次成绩');
    }
    {
        const {p,uid}=await person('小屏跟打');
        await click(p,'hub-tab-custom');await fill(p,'word-input','cat#猫');
        await p.locator('#hub-custom-modes-grid [data-mode="typing-words"]').click();
        await p.locator('#hub-custom-repetition-box [data-count="2"]').click();await click(p,'hub-custom-launch-btn');
        await p.locator('.inline-typing .typing-letter.current').waitFor();
        await p.setViewportSize({width:320,height:650});
        await p.keyboard.type('catca');await leave(p);
        assert.ok(await p.locator('#quiz-leave').evaluate(el=>el.scrollWidth<=el.clientWidth &&
            el.getBoundingClientRect().left>=0 && el.getBoundingClientRect().right<=innerWidth));
        await p.keyboard.press('Escape');await p.locator('#quiz-leave').waitFor({state:'hidden'});
        assert.equal(await p.locator('#english-input').inputValue(),'ca');
        await leave(p);await keep(p);await p.locator('.inline-typing .typing-letter.current').waitFor();
        assert.equal(await p.locator('#english-input').inputValue(),'ca');
        assert.equal((await history(store,uid)).size,0);
        await p.keyboard.type('t');await show(p,'score-display');
        assert.deepEqual([...(await history(store,uid)).values()].map(s=>[s.score,s.totalWords]),[[2,2]]);
        await p.context().close();
        console.log('PASS 320 像素宽跟打返回提示可见，Esc 取消和暂存恢复均保留第二遍半词');
    }
    {
        const profileName='新旧词头';
        const {p,uid,ref}=await person(profileName);
        const original=store.collection(root+'/users/'+uid+'/practiceSessions').doc('original');
        await original.create({userId:uid,profileId:ref.id,profileName,mode:'spelling',practiceMode:'看中文写单词试卷',
            source:'custom',score:0,totalWords:4,accuracy:0,endTime:new Date(),
            sessionWords:[['bank','银行'],['bank','河岸'],['book（名词）','书'],['book','书']]
                .map(([english,chinese])=>({english,chinese,wasCorrect:false,timeTakenSeconds:1}))});
        const before=(await original.get()).data();
        await isText(p,'wrong-words-count-display','2');await isText(p,'review-summary-title','今日复习 3 题');
        await click(p,'review-quick-start');
        for(const retest of [false,true]){
            const got=[];
            for(let i=1;i<=3;i++){
                await isText(p,'progress','第 '+i+' / 3 题');
                const chinese=await p.locator('#chinese-prompt').innerText();
                got.push(chinese);
                const english=chinese==='书'?'book':'bank';
                await answer(p,retest?english:'bad');
                if(!retest){await show(p,'correction-guide-box');await fill(p,'english-input',english)}
                await click(p,'next-button');
            }
            assert.deepEqual(got.sort(),['书','河岸','银行']);
            await show(p,'score-display');
            if(!retest){
                assert.equal(await p.locator('#wrong-words-list li').count(),3);
                await click(p,'retest-session-wrong-btn');
            }
        }
        const after=await history(store,uid);
        assert.deepEqual(after.get('original'),before);
        after.delete('original');
        assert.deepEqual([...after.values()].map(s=>[s.score,s.totalWords]).sort(),[[0,3],[3,3]]);
        await p.context().close();
        console.log('PASS 历史四次作答归为两词三题，复习和立即攻坚分别保存三题，旧记录逐字段不变');
    }
}

async function checkDraftAndReview(open,store,auth){
    assert.equal(store.projectId,'demo-vocab-local');
    assert.match(process.env.FIRESTORE_EMULATOR_HOST,/^127\.0\.0\.1:\d+$/);
    const {person}=releaseHelpers(open,store,auth);
    {
        const {p,uid,ref}=await person('暂存换身份');
        await click(p,'hub-tab-custom');await fill(p,'word-input','cat#猫');
        await p.locator('#hub-custom-modes-grid [data-mode="typing-words"]').click();
        await p.locator('#hub-custom-repetition-box [data-count="2"]').click();await click(p,'hub-custom-launch-btn');
        await p.locator('.inline-typing .typing-letter.current').waitFor();await p.keyboard.type('catca');
        await click(p,'back-to-menu-button');await show(p,'quiz-leave');
        const readDraft=()=>p.evaluate(async()=>{
            const read=req=>new Promise((resolve,reject)=>{req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)});
            const db=await read(indexedDB.open('vocabulary-practice-drafts'));
            try{
                const tx=db.transaction(['summaries','steps']);
                const [meta,steps]=await Promise.all(['summaries','steps'].map(name=>read(tx.objectStore(name).getAll())));
                return {meta,steps};
            }finally{db.close()}
        });
        await until(async()=>{const {meta,steps}=await readDraft();return meta[0]?.answered===1 && steps[0]?.input==='ca'},'第一遍已判分，第二遍已输入');
        const {meta:[original]}=await readDraft();
        // 只推迟原生事务的完成通知，实际提交仍由浏览器处理。
        await p.evaluate(()=>{
            const proto=IDBDatabase.prototype,start=proto.transaction;
            proto.transaction=function(...args){
                const tx=start.apply(this,args);
                if(this.name==='vocabulary-practice-drafts' && args[1]==='readwrite'){
                    proto.transaction=start;
                    queueMicrotask(()=>{
                        const done=tx.oncomplete;
                        tx.oncomplete=event=>{window.finishLocalSave=()=>done.call(tx,event)};
                    });
                }
                return tx;
            };
        });
        await click(p,'leave-keep');
        await until(()=>p.evaluate(()=>typeof window.finishLocalSave==='function'),'本机保存应答暂缓');
        await p.evaluate(async()=>{
            const sdk=await import('/firebase-auth.js'),a=sdk.getAuth();
            if(a.emulatorConfig?.host!=='127.0.0.1')throw Error('local auth emulator required');
            await sdk.signOut(a);
        });
        await show(p,'welcome-user-input');
        await p.evaluate(()=>window.finishLocalSave());
        await until(()=>p.evaluate(async id=>!(await navigator.locks.query()).held.some(lock=>lock.name==='vocab-practice:'+id),original.id),'草稿已释放');
        const {meta,steps}=await readDraft();
        assert.deepEqual(meta.map(m=>[m.id,m.owner.userId,m.owner.profileId,m.answered]),[[original.id,uid,ref.id,1]]);
        assert.deepEqual([steps[0].input,steps[1].wasCorrect],['ca',true]);
        assert.equal(await p.locator('#practice-drafts').isVisible(),false);
        assert.equal(await p.locator('#pending-practice').isVisible(),false);
        assert.equal(await p.locator('#english-input').inputValue(),'');
        assert.equal((await history(store,uid)).size,0);
        await p.context().close();
        console.log('PASS 保留第二遍半词的完成通知延迟，切换模拟身份仍保留原编号、已判分和当前输入');
    }
    {
        const label='词头核对';
        const {p,uid,ref}=await person(label);
        const original=store.collection(root+'/users/'+uid+'/practiceSessions').doc('old-record');
        await original.create({userId:uid,profileId:ref.id,profileName:label,mode:'spelling',practiceMode:'单词拼写',
            source:'custom',score:0,totalWords:3,accuracy:0,endTime:new Date(),
            sessionWords:[['test（待核对）','测验'],['book（名词）','书'],['cat','猫']]
                .map(([english,chinese])=>({english,chinese,wasCorrect:false,timeTakenSeconds:1}))});
        const prior=await history(store,uid);
        await isText(p,'wrong-words-count-display','3');await isText(p,'review-summary-title','今日复习 2 词');
        await p.setViewportSize({width:320,height:650});
        await p.locator('#review-check summary').click();
        assert.match(await p.locator('#review-check').innerText(),/test（待核对）/);
        assert.ok(await p.locator('#review-check').evaluate(el=>el.scrollWidth<=el.clientWidth));
        for(const mode of ['spelling','typing']){
            if(mode==='typing'){
                await click(p,'review-expand');
                await p.locator('#review-details [data-mode="typing"]').click();
            }
            await click(p,'review-quick-start');await show(p,'quiz-section');
            if(mode==='spelling')await isText(p,'progress','第 1 / 2 题');
            else await p.locator('.inline-typing .typing-letter.current').waitFor();
            await click(p,'back-to-menu-button');await closeMessage(p,/未答题/);
            assert.deepEqual(await history(store,uid),prior);
        }
        await click(p,'analysis-quick-btn');
        await p.locator('#analysis-content .review-check-list summary').click();
        assert.match(await p.locator('#analysis-content .review-check-list').innerText(),/test（待核对）/);
        await click(p,'analysis-start');
        const prompts=[];
        for(let i=1;i<=2;i++){
            await isText(p,'progress','第 '+i+' / 2 题');
            const meaning=await p.locator('#chinese-prompt').innerText();
            prompts.push(meaning);
            await answer(p,meaning==='书'?'book':'cat');await click(p,'next-button');
        }
        await show(p,'score-display');
        assert.deepEqual(prompts.sort(),['书','猫']);
        const after=await history(store,uid);
        assert.deepEqual(after.get(original.id),prior.get(original.id));after.delete(original.id);
        assert.deepEqual([...after.values()].map(r=>[r.score,r.totalWords]),[[2,2]]);
        await p.context().close();
        console.log('PASS 窄屏复习拼写、跟打和学习分析均列出待核对词，正常题可练且原记录逐字段不变');
    }
}

async function checkReviewMeanings(open,store,auth){
    assert.equal(store.projectId,'demo-vocab-local');
    assert.match(process.env.FIRESTORE_EMULATOR_HOST,/^127\.0\.0\.1:\d+$/);
    const {person}=releaseHelpers(open,store,auth);
    const seed=async(label,items)=>{
        const {p,uid,ref}=await person(label);
        const docs=store.collection(root+'/users/'+uid+'/practiceSessions'),write=store.batch();
        for(const [i,[english,chinese,correct,days,accepted]] of items.entries()){
            const endTime=new Date(Date.now()-86400000*days);
            write.create(docs.doc('origin'+i),{userId:uid,profileId:ref.id,profileName:label,mode:'spelling',
                practiceMode:'看中文写单词试卷',source:'custom',score:Number(correct),totalWords:1,accuracy:Number(correct),
                startTime:new Date(+endTime-2400),endTime,totalDurationSeconds:2.4,countsForAccuracy:true,
                sessionWords:[{english,chinese,...(accepted?{accepted}:{}),wasCorrect:correct,answerMode:'spelling',timeTakenSeconds:null}]});
        }
        await write.commit();
        await isText(p,'wrong-words-count-display',String(new Set(items.filter(row=>!row[2]).map(row=>row[0])).size));
        return {p,uid,before:await history(store,uid)};
    };
    const onlyNew=async(uid,before)=>{
        const after=await history(store,uid);
        for(const [id,value] of before){assert.deepEqual(after.get(id),value);after.delete(id)}
        assert.equal(after.size,1);
        return [...after.values()][0];
    };
    {
        const {p,uid,before}=await seed('选词核对',[['bank','银行',true,6],['bank','河岸',false,1]]);
        const base=store.doc(root+'/public/data'),add=store.batch();
        add.create(base.collection('wordLibraries').doc('p2-finance'),{name:'金融词汇'});
        add.create(base.collection('wordSubsets').doc('p2-unit'),{libraryId:'p2-finance',name:'单元 1'});
        const bank=base.collection('libraryWords').doc('p2-bank');
        const original={libraryId:'p2-finance',subsetId:'p2-unit',english:'bank',chinese:'银行'};
        add.create(bank,original);await add.commit();
        await click(p,'hub-tab-library');await click(p,'hub-library-launch-btn');
        const lib=p.locator('#library-selection-tree .library-node').filter({hasText:'金融词汇'});
        await lib.locator('.library-header').click();await lib.locator('.subset-checkbox').check();
        await isText(p,'selected-word-count','1');await click(p,'confirm-library-selection-button');
        await click(p,'review-expand');await p.locator('#review-details [data-scope="library"]').click();
        await isText(p,'review-summary-title','已选词 1 词');
        await click(p,'review-quick-start');await isText(p,'chinese-prompt','银行');
        assert.deepEqual((await bank.get()).data(),original);
        assert.deepEqual(await history(store,uid),before);
        await p.context().close();
        console.log('PASS 已选词范围只复习金融词库的银行，其他错义不混入，原词条和两条历史不变');
    }
    {
        const label='多义速验';
        const {p,uid,before}=await seed(label,[['bank','银行',false,4],['bank','河岸',false,2]]);
        await isText(p,'review-summary-title','今日复习 2 题');await click(p,'review-expand');await click(p,'open-review-list-btn');
        await p.locator('.review-modal-master-btn[data-chinese="河岸"]').click();
        await fill(p,'verify-spelling-input','bank');await click(p,'verify-submit-btn');
        await until(async()=>(await history(store,uid)).size===3,'熟记标记已写入');
        await p.reload();await isText(p,'current-user-display',label);await isText(p,'wrong-words-count-display','1');
        await isText(p,'review-summary-title','今日复习 1 词');
        const saved=await onlyNew(uid,before);
        assert.deepEqual([saved.mode,saved.sessionWords[0].chinese,saved.countsForAccuracy],['mastery-meaning','河岸',false]);
        await click(p,'review-quick-start');await isText(p,'chinese-prompt','银行');
        await p.context().close();
        console.log('PASS 速验仅保护河岸，刷新后银行仍能复习，保留两条原错题，标记不计分');
    }
    {
        const label='同义复习';
        const {p,uid,before}=await seed(label,[['big','大的',false,8,['big','large']],['large','大的',true,6,['large','big']]]);
        await isText(p,'review-summary-title','今日复习 1 词');
        await click(p,'analysis-quick-btn');await show(p,'analysis-start');
        assert.match(await p.locator('#analysis-start').textContent(),/1 词/);
        await click(p,'analysis-close-button');await click(p,'review-quick-start');
        await isText(p,'progress','第 1 / 1 题');await isText(p,'chinese-prompt','大的');
        await fill(p,'english-input','lar');await click(p,'back-to-menu-button');await click(p,'leave-keep');
        await p.locator('.resume-draft').waitFor();await p.reload();await isText(p,'current-user-display',label);
        await p.locator('.resume-draft').click();await show(p,'english-input');
        assert.equal(await p.locator('#english-input').inputValue(),'lar');
        await answer(p,'large');await click(p,'next-button');await show(p,'score-display');
        await click(p,'restart-button');await p.reload();await isText(p,'current-user-display',label);
        await isText(p,'wrong-words-count-display','1');await isText(p,'review-summary-text','今天暂时没有到期词');
        assert.equal(await p.locator('#review-quick-start').isVisible(),false);
        const saved=await onlyNew(uid,before);
        assert.deepEqual([saved.totalWords,saved.score,saved.sessionWords[0].english,saved.sessionWords[0].accepted],[1,1,'large',['big','large']]);
        await click(p,'analysis-quick-btn');await show(p,'analysis-content');
        assert.equal(await p.locator('#analysis-start').count(),0);
        await p.context().close();
        console.log('PASS 反序候选只出一题，半词刷新续答保存实际命中 large，错题原件不变，当天不重复推荐');
    }
}

// 真实 HTMLAudioElement，测试页将在线发音地址指向本机静音文件。
async function checkPronunciation(open,store,auth) {
    const {person}=releaseHelpers(open,store,auth);
    const {p,uid}=await person('发音练习');
    const before=await history(store,uid);
    await click(p,'settings-gear-button');
    await p.locator('#auto-speak-checkbox').check();
    await p.locator('#browser-voice-checkbox').uncheck();
    await click(p,'settings-close-button');
    await p.reload();
    await isText(p,'current-user-display','发音练习');
    await click(p,'settings-gear-button');
    assert.equal(await p.locator('#browser-voice-checkbox').isChecked(),false);
    assert.equal(await p.locator('#youdao-voice-checkbox').isChecked(),true);
    await p.locator('#auto-speak-checkbox').check();
    await click(p,'settings-close-button');
    await p.evaluate(()=>{
        const play=HTMLMediaElement.prototype.play, ids=new Map();
        window.audioPlays=[];
        HTMLMediaElement.prototype.play=function() {
            if (!this.src.includes('/audio/youdao?')) return play.call(this);
            if (!ids.has(this)) ids.set(this,ids.size);
            const row={word:new URL(this.src).searchParams.get('audio'),id:ids.get(this),ready:this.readyState,ended:false};
            window.audioPlays.push(row);
            this.addEventListener('ended',()=>{row.ended=true;},{once:true});
            return play.call(this);
        };
    });
    const requested=[];
    p.on('request',r=>{
        const u=new URL(r.url());
        if (u.pathname==='/audio/youdao') requested.push(u.searchParams.get('audio'));
    });
    await click(p,'hub-tab-custom');
    await fill(p,'word-input','cat#猫\ndog#狗');
    const mode=p.locator('#hub-custom-modes-grid [data-mode="typing-words"]');
    if (await mode.getAttribute('aria-pressed')!=='true') await mode.click();
    await p.locator('#hub-custom-repetition-box [data-count="2"]').click();
    await click(p,'hub-custom-launch-btn');
    const finished=n=>p.waitForFunction(i=>window.audioPlays[i]?.ended,n);
    await finished(0);
    await until(()=>requested.includes('dog'),'预取下一词');
    await click(p,'speak-again-button');await finished(1);
    await followWord(p,'cat');await finished(3);
    await followWord(p,'cat');await finished(5);
    await followWord(p,'dog');await finished(7);
    await followWord(p,'dog');await show(p,'score-display');
    const plays=await p.evaluate(()=>window.audioPlays);
    assert.deepEqual(plays.map(v=>[v.word,v.id,v.ended]),[
        ['cat',0,true],['cat',0,true],['cat',0,true],['cat',0,true],['cat',0,true],
        ['dog',1,true],['dog',1,true],['dog',1,true],['dog',1,true]
    ]);
    assert(plays[5].ready>=2);
    assert.deepEqual([...new Set(requested)].sort(),['cat','dog']);
    const after=await history(store,uid);
    for(const [id,data] of before)assert.deepEqual(after.get(id),data);
    const saved=[...after].filter(([id])=>!before.has(id)).map(([,row])=>[row.score,row.totalWords]);
    assert.deepEqual(saved,[[4,4]]);
    await p.context().close();
    console.log('PASS 真实音频事件核对，跟打预载下一词、重听和重复遍次复用播放器，浏览器语音开关刷新保留，原记录不变');
}

async function checkVoiceChoices(open,store,auth) {
    const {person,one}=releaseHelpers(open,store,auth);
    const {p,uid:original}=await person('口音测试');
    await one(p);await click(p,'restart-button');
    const before=await history(store,original);
    assert.equal(before.size,1);
    const uid='demo-accent', settings=store.doc(root+'/users/'+uid+'/settings/preferences');
    await click(p,'settings-gear-button');
    await fill(p,'sync-code-input',uid);await click(p,'set-sync-button');await click(p,'create-space');
    await closeMessage(p,/同步已连接/);await isText(p,'settings-sync-status','已同步');
    await p.locator('#auto-speak-checkbox').uncheck();
    await p.locator('#auto-speak-checkbox').check();
    await until(async()=>(await settings.get()).data()?.autoSpeak===true,'原同步设置已保存');
    const synced=(await settings.get()).data();
    assert(await p.locator('#voice-us').isChecked());
    const rates=p.locator('input[name="voice-rate"]');
    assert(await rates.nth(1).isChecked());
    await click(p,'voice-uk');await rates.first().check();
    assert.equal(await p.locator('#google-tts-checkbox,#merriam-webster-tts-checkbox').count(),0);
    await click(p,'voice-preview');
    await isText(p,'voice-preview','试听 water');
    assert.match(await p.locator('#voice-result').innerText(),/英式 · 有道词典 · 起播 \d+ ms/);
    assert.deepEqual(await history(store,uid),before);
    const panel=p.locator('.voice-controls');
    const capture=async name=>{
        if(process.env.VOCAB_TYPING_DIR)await panel.screenshot({
            path:process.env.VOCAB_TYPING_DIR+'/'+process.env.VOCAB_CHANNEL+'-voice-'+name+'.png',animations:'disabled'
        });
    };
    await capture('desktop');
    await p.setViewportSize({width:320,height:640});await p.locator('#dark-mode-toggle').check();
    await panel.scrollIntoViewIfNeeded();
    assert(await panel.evaluate(box=>box.scrollWidth<=box.clientWidth &&
        box.getBoundingClientRect().left>=0 && box.getBoundingClientRect().right<=innerWidth));
    await capture('narrow');
    await click(p,'settings-close-button');
    await p.addInitScript(()=>{
        const play=HTMLMediaElement.prototype.play;
        window.testVoice=[];
        HTMLMediaElement.prototype.play=function(){
            if(this.src.includes('/audio/youdao?')){
                const search=new URL(this.src).searchParams;
                const entry={word:search.get('audio'),type:search.get('type'),rate:this.playbackRate,ended:false};
                window.testVoice.push(entry);
                this.addEventListener('ended',()=>{entry.ended=true;},{once:true});
            }
            return play.call(this);
        };
    });
    await p.reload();await isText(p,'current-user-display','口音测试');
    assert(await p.locator('#voice-uk').isChecked());assert(await rates.first().isChecked());
    await click(p,'hub-tab-custom');
    await fill(p,'word-input','water#水\ntomato#西红柿');
    const mode=p.locator('#hub-custom-modes-grid [data-mode="typing-words"]');
    if(await mode.getAttribute('aria-pressed')!=='true')await mode.click();
    await p.locator('#hub-custom-repetition-box [data-count="1"]').click();
    await click(p,'hub-custom-launch-btn');
    const checkSound=async (index,word,type,rate)=>{
        await p.waitForFunction(i=>window.testVoice[i]?.ended,index);
        const e=await p.evaluate(i=>window.testVoice[i],index);
        assert.equal(e.word,word);assert.equal(e.type,type);assert(Math.abs(e.rate-rate)<0.001);
    };
    await checkSound(0,'water','1',0.8);
    await p.keyboard.type('wa');await click(p,'typing-pause');
    assert.equal(await p.locator('#typing-accent').inputValue(),'uk');
    await p.locator('#typing-accent').selectOption('us');
    await p.locator('#typing-rate').selectOption('1.2');
    await p.locator('#typing-browser').uncheck();
    await p.locator('#typing-answer-replay').uncheck();
    assert(await p.locator('#typing-break').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await click(p,'typing-resume');
    assert.equal(await p.locator('#english-input').inputValue(),'wa');
    await p.keyboard.press('Control');await checkSound(1,'water','2',1.2);
    await p.reload();await show(p,'practice-drafts');
    await p.locator('.resume-draft').click();await checkSound(0,'water','2',1.2);
    assert.equal(await p.locator('#english-input').inputValue(),'wa');
    await click(p,'typing-pause');
    assert.equal(await p.locator('#typing-browser').isChecked(),false);
    assert.equal(await p.locator('#typing-answer-replay').isChecked(),false);
    assert.equal(await p.locator('#answer-replay-checkbox').isChecked(),false);
    await p.locator('#typing-answer-replay').check();
    await click(p,'typing-resume');await p.keyboard.type('ter');
    await checkSound(1,'water','2',1.2);await checkSound(2,'tomato','2',1.2);
    await followWord(p,'tomato');await show(p,'score-display');
    await checkSound(3,'tomato','2',1.2);
    const after=await history(store,uid);
    for (const [id,data] of before)assert.deepEqual(after.get(id),data);
    const saved=[...after].filter(([id])=>!before.has(id)).map(([,row])=>row);
    assert.deepEqual(saved.map(r=>[r.score,r.totalWords]),[[2,2]]);
    assert.doesNotMatch(JSON.stringify(saved),/voice\.|voicePrefs|typingPreferences/);
    assert.deepEqual((await settings.get()).data(),synced);
    assert.deepEqual(await history(store,original),before);
    await p.context().close();
    console.log('PASS 英音试听、宽窄屏、跟打半词换美音和变速、重听与刷新续答均生效，原同步偏好不变，整场只结算一次');
}

// 发音与续练、判分、设备同步联测。使用本机短音频，麦克风由测试替身记录调用。
async function checkVoiceSafety(open,store,auth) {
    const {person:openPerson,one}=releaseHelpers(open,store,auth);
    // 原有出题音频、自检与重听用例单独核对关闭答后重读时的次数和时序。
    const person=label=>openPerson(label,{answerReplay:false});
    const start=async(p,text,mode='dictation')=>{
        await click(p,'hub-tab-custom');await fill(p,'word-input',text);
        const button=p.locator('#hub-custom-modes-grid [data-mode="'+mode+'"]');
        if(await button.getAttribute('aria-pressed')!=='true')await button.click();
        if(mode==='typing-words')await p.locator('#hub-custom-repetition-box [data-count="1"]').click();
        await click(p,'hub-custom-launch-btn');await show(p,'english-input');
    };
    const listen=async p=>p.evaluate(()=>{
        const play=HTMLMediaElement.prototype.play;
        window.plays=[];
        HTMLMediaElement.prototype.play=function(){
            if (!this.src.includes('/audio/youdao?')) return play.call(this);
            const url=new URL(this.src);
            const row={audio:url.searchParams.get('audio'),accent:url.searchParams.get('type'),hidden:document.hidden,
                locked:document.getElementById('check-button').disabled,ended:false};
            window.plays.push(row);
            if(window.rejectAudio || window.missingClips?.includes(row.audio))return Promise.reject(new DOMException('模拟音源失败','NotSupportedError'));
            this.addEventListener('ended',()=>{row.ended=true},{once:true});
            return play.call(this);
        };
    });
    const heard=async(p,i)=>{
        await p.waitForFunction(n=>window.plays[n]?.ended,i);
        return p.evaluate(n=>window.plays[n].audio,i);
    };
    const useMic=async p=>p.addInitScript(()=>{
        window.mic=[];window.voiceRecords=[];
        window.SpeechRecognition=class{
            start(){window.voiceRecords.push(this);window.mic.push(['start',document.hidden])}
            abort(){window.mic.push(['abort',document.hidden])}
            stop(){window.mic.push(['stop',document.hidden])}
        };
    });
    const onlyYoudao=async p=>{
        await click(p,'settings-gear-button');
        for(const id of ['browser-voice-checkbox','auto-speak-checkbox'])
            await p.locator('#'+id).uncheck();
        await click(p,'settings-close-button');
    };

    {
        const {p,uid}=await openPerson('答对自动继续');
        await p.setViewportSize({width:390,height:844});
        await onlyYoudao(p);
        assert(await p.locator('#answer-replay-checkbox').isChecked());
        await listen(p);
        await start(p,'cat#猫\nowl#猫头鹰','spelling');
        const [{id}]=(await readPracticeDrafts(p)).items;
        await p.evaluate(()=>{
            window.feedbackTimes=[];
            const feedback=document.getElementById('feedback');
            const observer=new MutationObserver(()=>{
                const visible=feedback.classList.contains('correct') && !!feedback.textContent && !!feedback.getClientRects().length;
                const samples=window.feedbackTimes;
                if(visible!==(samples.length%2===1))samples.push(performance.now());
            });
            observer.observe(document.getElementById('quiz-section'),{attributes:true,childList:true,subtree:true});
        });
        const order=[];
        for(let i=0;i<2;i++){
            const prompt=await p.locator('#chinese-prompt').textContent();
            assert(['猫','猫头鹰'].includes(prompt));
            const word=prompt==='猫'?'cat':'owl';
            order.push(word);
            await answer(p,word);
            await p.locator('#feedback.correct').filter({hasText:'正确'}).waitFor();
            if(!i)await isText(p,'progress','第 2 / 2 题');
            else await show(p,'score-display');
        }
        const samples=await p.evaluate(()=>window.feedbackTimes);
        assert.equal(samples.length,4);
        const durations=[1,3].map(i=>Math.round(samples[i]-samples[i-1]));
        for(const ms of durations)assert(ms>=900 && ms<3000,'正确反馈停留 '+ms+'ms');
        assert.deepEqual(order.slice().sort(),['cat','owl']);
        assert.deepEqual(await p.evaluate(()=>window.plays.map(e=>[e.audio,e.ended])),order.map(w=>[w,true]));
        const records=await history(store,uid);
        assert.deepEqual([...records].map(([key,row])=>[key,row.score,row.totalWords,row.sessionWords.map(w=>w.english)]),[[id,2,2,order]]);
        await until(async()=>(await readPracticeDrafts(p)).items.length===0,'自动完成后清除对应草稿');
        await p.context().close();
        console.log('PASS 窄屏拼写两题无需下一题按钮，原编号只结算一次，反馈毫秒 '+durations.join('/'));
    }
    {
        const {p,uid}=await openPerson('答后重读');
        await useMic(p);await p.reload();await isText(p,'current-user-display','答后重读');
        await onlyYoudao(p);await listen(p);await click(p,'settings-gear-button');
        await p.locator('#pronunciation-check-checkbox').check();
        await click(p,'settings-close-button');
        await start(p,'cat#猫','dictation');
        const [{id}]=(await readPracticeDrafts(p)).items;
        assert.equal(await heard(p,0),'cat');
        await p.waitForFunction(()=>window.mic.length===1);
        await answer(p,'car');assert.equal(await heard(p,1),'cat');
        await show(p,'correction-skip-link');
        assert.equal((await history(store,uid)).size,0);
        await fill(p,'english-input','cat');assert.equal(await heard(p,2),'cat');
        await show(p,'score-display');
        assert.deepEqual(await p.evaluate(()=>[window.plays.length,window.mic]),[3,[['start',false],['abort',false]]]);
        const rows=await history(store,uid);
        assert.deepEqual([...rows].map(([key,r])=>[key,r.score,r.totalWords,r.sessionWords[0].wasCorrect]),[[id,0,1,false]]);
        await click(p,'restart-button');await start(p,'owl#猫头鹰','typing-words');
        await p.keyboard.type('x');assert.equal(await heard(p,3),'owl');
        await p.locator('#feedback.incorrect').waitFor({state:'hidden'});
        await click(p,'typing-pause');await p.locator('#typing-answer-replay').uncheck();await click(p,'typing-resume');
        await p.keyboard.type('owl');await show(p,'score-display');
        assert.equal(await p.evaluate(()=>window.plays.length),4);
        await p.reload();await isText(p,'current-user-display','答后重读');
        await click(p,'settings-gear-button');assert(!await p.locator('#answer-replay-checkbox').isChecked());
        await click(p,'settings-close-button');await listen(p);
        await start(p,'tea#茶','spelling');await answer(p,'tee');await show(p,'correction-skip-link');
        assert.equal(await p.evaluate(()=>window.plays.length),0);
        await click(p,'correction-guide-speak-btn');assert.equal(await heard(p,0),'tea');
        await fill(p,'english-input','tea');await show(p,'score-display');
        assert.equal(await p.evaluate(()=>window.plays.length),1);
        assert.deepEqual((await history(store,uid)).get(id),rows.get(id));
        await p.context().close();
        console.log('PASS 答后重读默认开启，听写错词及纠正各播一次且不重开麦，跟打暂停页关闭后刷新仍能手动重听');
    }
    // 发音复查 P1，实际点击并核对本机草稿和模拟库的原件
    const prepareVoiceReview=async name=>{
        const {p,uid,ref,profiles}=await person(name);
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);
        assert.equal(prior.size,1);
        await onlyYoudao(p);await listen(p);
        const reload=async()=>{
            await p.reload();await show(p,'practice-drafts');
            await onlyYoudao(p);await listen(p);
        };
        const checkDraft=async(id,index)=>{
            const {items,papers,queued}=await readPracticeDrafts(p);
            assert.deepEqual(items.map(d=>[d.id,d.index,d.answered,d.total]),[[id,index,index,2]]);
            assert.equal(papers,1);assert.deepEqual(queued,[]);
            assert.deepEqual(await history(store,uid),prior);
        };
        const checkResult=async(id,mode,words)=>{
            await show(p,'score-display');await p.reload();await isText(p,'current-user-display',name);
            await isText(p,'wrong-words-count-display','0');
            const rows=await history(store,uid);
            for(const [key,row] of prior)assert.deepEqual(rows.get(key),row);
            const added=[...rows].filter(([key])=>!prior.has(key));
            assert.deepEqual(added.map(([key,s])=>[key,s.mode,s.score,s.totalWords,...s.sessionWords.map(w=>w.english)]),
                [[id,mode,2,2,...words]]);
            assert.deepEqual(await readPracticeDrafts(p),{items:[],papers:0,steps:0,queued:[]});
        };
        return {p,uid,ref,profiles,reload,checkDraft,checkResult};
    };
    {
        const {p,uid,reload}=await prepareVoiceReview('短语连播');
        const old=await history(store,uid),text='be no worse off';
        const missing=()=>p.evaluate(s=>window.missingClips=[s,'be no'],text);
        await missing();await start(p,text+'#情况不会更糟');
        const [{id}]=(await readPracticeDrafts(p)).items;
        const verify=async()=>{
            assert.equal(await heard(p,4),'worse off');
            assert.deepEqual(await p.evaluate(()=>window.plays.map(x=>[x.audio,x.locked,x.ended])),
                [[text,true,false],['be no',true,false],['be',true,true],['no',true,true],['worse off',true,true]]);
            assert(await p.locator('#check-button').isEnabled());
        };
        await verify();
        await fill(p,'english-input','be no');
        await click(p,'speak-again-button');assert.equal(await heard(p,7),'worse off');
        assert.deepEqual(await p.evaluate(()=>window.plays.slice(5).map(x=>x.audio)),['be','no','worse off']);
        assert.equal(await p.locator('#english-input').inputValue(),'be no');
        await click(p,'back-to-menu-button');await show(p,'quiz-leave');
        await click(p,'leave-keep');await show(p,'practice-drafts');await reload();
        assert.deepEqual(await history(store,uid),old);await missing();
        await p.locator('.resume-draft').click();await verify();
        assert.equal(await p.locator('#english-input').inputValue(),'be no');
        await answer(p,text);await click(p,'next-button');await show(p,'score-display');
        const rows=await history(store,uid);
        for(const [key,value] of old)assert.deepEqual(rows.get(key),value);
        const added=[...rows].filter(([key])=>!old.has(key));
        assert.deepEqual(added.map(([key,s])=>[key,s.mode,s.score,s.totalWords,...s.sessionWords.map(w=>w.english)]),
            [[id,'dictation',1,1,text]]);
        await until(async()=>(await readPracticeDrafts(p)).items.length===0,'短语原编号结算');
        await p.context().close();
        console.log('PASS 短语连播仅在全段播完后允许判分，手动重听、暂存和刷新不丢输入，按完整原题记录一次');
    }
    {
        const {p,reload,checkDraft,checkResult}=await prepareVoiceReview('切换后暂存');
        await start(p,'cat#猫\nowl#猫头鹰');
        const [{id}]=(await readPracticeDrafts(p)).items;
        const first=await heard(p,0);await answer(p,first);
        const second=await heard(p,1);
        await reload();await p.evaluate(()=>window.rejectAudio=true);
        await p.locator('.resume-draft').click();await show(p,'dictation-help');
        await click(p,'dictation-spell');assert.equal(await p.locator('#english-input').inputValue(),'');
        await click(p,'back-to-menu-button');await show(p,'quiz-leave');
        await click(p,'leave-keep');await show(p,'practice-drafts');
        await reload();await checkDraft(id,1);
        await p.locator('.resume-draft').click();
        await isText(p,'chinese-prompt',second==='cat'?'猫':'猫头鹰');
        await answer(p,second);await click(p,'next-button');
        await checkResult(id,'mixed',[first,second]);await p.context().close();
        console.log('PASS 听写失败切到中文，空白返回保留进度，刷新按原编号保存一份完整混合练习');
    }
    const startVoiceChoices=async(p,uid)=>{
        const base=store.doc(root+'/privateData/'+uid);
        const lib=base.collection('wordLibraries').doc('book'),unit=base.collection('wordSubsets').doc('unit');
        await lib.create({name:'听音词库',userId:uid});await unit.create({name:'听音单元',libraryId:lib.id,userId:uid});
        const original=[];
        for(const [english,chinese] of [['owl','猫头鹰'],['cat','猫']]){
            const doc=base.collection('libraryWords').doc(english);
            await doc.create({english,chinese,libraryId:lib.id,subsetId:unit.id,userId:uid});
            original.push([doc,(await doc.get()).data()]);
        }
        await p.route(new URL('/api',p.url()).href,route=>{
            if(route.request().postDataJSON().action!=='mcqOptions')return route.fallback();
            const data=original.map(([,w])=>({original_word:w.english,distractors:['river','garden','winter']}));
            return route.fulfill({json:{success:true,data}});
        });
        await click(p,'hub-tab-library');await p.locator('#library-scope').selectOption('private');
        await p.locator('#hub-library-modes-grid [data-mode="mcq"]').click();
        await click(p,'hub-library-launch-btn');await show(p,'mc-options-container');
        return original;
    };
    {
        const {p,uid,reload,checkDraft,checkResult}=await prepareVoiceReview('四选一续练');
        const original=await startVoiceChoices(p,uid);
        const [{id}]=(await readPracticeDrafts(p)).items;
        const options=p.locator('#mc-options-container button');
        const failed=async()=>{
            await p.evaluate(()=>window.rejectAudio=true);await click(p,'mc-speak-button');
            await p.locator('#mc-audio-notice').filter({hasText:'暂未判分'}).waitFor();
            assert.equal(await p.locator('#mc-options-container button:disabled').count(),4);
            await options.filter({hasText:'river'}).dispatchEvent('click');
            assert.equal(await p.locator('#mc-next-button').isVisible(),false);
        };
        const pick=async n=>{
            await p.evaluate(()=>window.rejectAudio=false);await click(p,'mc-speak-button');
            const word=await heard(p,n);
            assert.equal(await p.locator('#mc-options-container button:enabled').count(),4);
            await options.filter({hasText:word}).click();
            await show(p,'mc-feedback');
            return word;
        };
        await failed();await checkDraft(id,0);
        const first=await pick(1);await isText(p,'mc-progress','第 2 / 2 题');
        await reload();await p.locator('.resume-draft').click();await show(p,'mc-options-container');
        await p.setViewportSize({width:320,height:640});await failed();await checkDraft(id,1);
        assert.ok(await p.locator('#mc-quiz-prompt').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await checkReturnKey(p,'mc-back-to-menu-button');
        await click(p,'mc-back-to-menu-button');await click(p,'leave-keep');await show(p,'practice-drafts');
        await reload();await checkDraft(id,1);
        await p.locator('.resume-draft').click();await show(p,'mc-options-container');
        assert.equal(await p.locator('#mc-options-container button:enabled').count(),0);
        const second=await pick(0);assert.notEqual(first,second);
        await checkResult(id,'mcq',[first,second]);
        for(const [ref,row] of original)assert.deepEqual((await ref.get()).data(),row);
        await p.context().close();
        console.log('PASS 四选一无声时拒绝选项事件，第二题失败可暂存，刷新听完再答，词库、旧成绩和错题数不变');
    }
    {
        const {p,reload,checkDraft,checkResult}=await prepareVoiceReview('符号提示');
        const targets=new Map([['cats','cat(s)'],['rock and roll','rock & roll']]);
        await start(p,'cat(s)#猫\nrock & roll#摇滚乐');
        const [{id}]=(await readPracticeDrafts(p)).items,words=[];
        for(let i=0;i<2;i++){
            const spoken=await heard(p,i),raw=targets.get(spoken);assert.ok(raw);targets.delete(spoken);
            words.push(raw);
            await p.setViewportSize({width:320,height:640});
            assert.doesNotMatch(await p.locator('.dictation-format').innerText(),/[a-z]/i);
            assert.ok(await p.locator('#dictation-prompt-card').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
            await answer(p,spoken);assert.match(await p.locator('#feedback').textContent(),/暂未判分/);
            assert.equal(await p.locator('#correction-skip-link').isVisible(),false);
            await checkDraft(id,i);
            if(i===0){
                await click(p,'back-to-menu-button');await click(p,'leave-keep');await show(p,'practice-drafts');
                await reload();await p.locator('.resume-draft').click();await show(p,'english-input');
                assert.equal(await heard(p,0),spoken);assert.equal(await p.locator('#english-input').inputValue(),spoken);
            }
            await answer(p,raw);await click(p,'next-button');
        }
        await checkResult(id,'dictation',words);await p.context().close();
        console.log('PASS 特殊符号词按朗读文本输入不会误判，补全格式后按原词保存，刷新后成绩与错题数一致');
    }
    // 模拟语音事件，浏览器实际负责键盘、播放、刷新和本机草稿。
    const prepareSelfCheck=async(name,browser)=>{
        const {p,uid}=await person(name);
        await useMic(p);await p.reload();await isText(p,'current-user-display',name);
        await onlyYoudao(p);await click(p,'settings-gear-button');
        if(browser){
            await p.locator('#browser-voice-checkbox').check();
            await p.locator('#youdao-voice-checkbox').uncheck();
        }
        await p.locator('#auto-speak-checkbox').check();
        await p.locator('#pronunciation-check-checkbox').check();
        await click(p,'settings-close-button');
        return {p,uid};
    };
    {
        const {p,uid}=await prepareSelfCheck('朗读事件',true);
        await p.evaluate(()=>{
            window.utterances=[];
            window.SpeechSynthesisUtterance=class {constructor(text){this.text=text}};
            Object.defineProperty(window,'speechSynthesis',{value:{
                getVoices:()=>[],cancel(){},speak:u=>window.utterances.push(u)
            }});
        });
        await start(p,'cat#猫','typing-words');
        await p.keyboard.type('c');
        assert.deepEqual(await p.evaluate(()=>{
            const [u]=window.utterances;
            u.onend();u.onstart();u.onend();
            return [u.text,window.mic];
        }),['cat',[]]);
        await click(p,'speak-again-button');
        assert.deepEqual(await p.evaluate(()=>{
            const [old,retry]=window.utterances;
            retry.onstart();old.onend();retry.onend();retry.onend();
            return window.mic;
        }),[['start',false]]);
        assert.equal(await p.locator('#english-input').inputValue(),'c');
        assert.equal((await history(store,uid)).size,0);
        await p.keyboard.type('at');await show(p,'score-display');
        assert.deepEqual([...(await history(store,uid)).values()].map(w=>[w.score,w.totalWords]),[[1,1]]);
        await p.context().close();
        console.log('PASS 跟打时浏览器朗读只回报结束不会开麦，主动重听完整播完后只自检一次，输入和成绩正常');
    }
    {
        const {p,uid}=await prepareSelfCheck('弹窗自检',false);
        await listen(p);await start(p,'cat');
        await closeMessage(p,/本次保留原词练习/);
        assert.deepEqual(await p.evaluate(()=>[window.plays.length,window.mic]),[0,[]]);
        await fill(p,'english-input','ca');
        await p.keyboard.down('Control');await p.keyboard.down('Control');await p.keyboard.up('Control');
        assert.equal(await heard(p,0),'cat');
        assert.deepEqual(await p.evaluate(()=>window.mic),[['start',false]]);
        await click(p,'dictation-mode-toggle-btn');await show(p,'message-dialog');
        await p.keyboard.down('Control');await p.keyboard.down('Control');await p.keyboard.up('Control');
        await closeMessage(p,/没有中文释义/);
        assert.deepEqual(await p.evaluate(()=>[window.plays.length,window.mic]),[1,[['start',false],['abort',false]]]);
        assert.equal(await p.locator('#english-input').inputValue(),'ca');
        assert.equal((await history(store,uid)).size,0);
        await answer(p,'cat');await click(p,'next-button');await show(p,'score-display');
        assert.deepEqual([...(await history(store,uid)).values()].map(w=>[w.score,w.totalWords]),[[1,1]]);
        await p.context().close();
        console.log('PASS 缺释义弹窗阻止自动朗读并中止自检，长按 Ctrl 不重复播放，保留半词和已听完状态');
    }
    {
        const {p,uid,reload}=await prepareVoiceReview('斜线跟拼');
        const before=await history(store,uid);
        await start(p,'and / or#和或');
        const [{id}]=(await readPracticeDrafts(p)).items;
        for(const [i,part] of ['and','slash','or'].entries())assert.equal(await heard(p,i),part);
        await answer(p,'and/x');await show(p,'correction-skip-link');
        await fill(p,'english-input','and/');await click(p,'back-to-menu-button');
        await click(p,'leave-keep');await show(p,'practice-drafts');
        await reload();assert.deepEqual(await history(store,uid),before);
        await p.locator('.resume-draft').click();await show(p,'correction-skip-link');
        assert.equal(await p.locator('#english-input').inputValue(),'and/');
        await fill(p,'english-input','and／or');await click(p,'next-button');await show(p,'score-display');
        await p.reload();await isText(p,'wrong-words-count-display','1');
        const after=await history(store,uid);
        for(const [key,row] of before)assert.deepEqual(after.get(key),row);
        const added=[...after].filter(([key])=>!before.has(key));
        assert.deepEqual(added.map(([key,s])=>[key,s.score,s.totalWords,...s.sessionWords.map(w=>[w.english,w.wasCorrect,w.answerMode])]),
            [[id,0,1,['and / or',false,'dictation']]]);
        assert.deepEqual(await readPracticeDrafts(p),{items:[],papers:0,steps:0,queued:[]});
        await p.context().close();
        console.log('PASS 斜线跟拼暂存后恢复半词，全角斜线可解锁，只按原场次和原词记一次错题，既有成绩不变');
    }
    // 上线前复查，退出选择、弹窗和输入法必须保留原题、原编号和旧成绩。
    for(const [mode,stage] of [['dictation','反馈'],['dictation','跟拼'],['spelling','空白'],['typing-words','续练']]){
        const {p,uid,reload,checkResult}=await prepareVoiceReview('暂离'+stage);
        const prior=await history(store,uid);
        await start(p,'cat#猫\nowl#猫头鹰',mode);
        const [{id}]=(await readPracticeDrafts(p)).items;
        let first;
        if(mode==='dictation'){
            first=await heard(p,0);
            await answer(p,stage==='跟拼'?'xxx':first);
            await show(p,stage==='跟拼'?'correction-skip-link':'next-button');
            if(stage==='反馈'){await checkReturnKey(p);await show(p,'next-button');}
        }else if(mode==='spelling'){
            first=(await p.locator('#chinese-prompt').innerText())==='猫'?'cat':'owl';
            await answer(p,first);await checkReturnKey(p);await click(p,'next-button');
        }else{
            first=(await p.locator('.typing-english-target').innerText()).trim();
            await followWord(p,first);
            await until(async()=>(await readPracticeDrafts(p)).items[0]?.index===1,'跟打进入第二题');
            await reload();await p.locator('.resume-draft').click();await show(p,'english-input');
        }
        const second=first==='cat'?'owl':'cat';
        await click(p,'back-to-menu-button');await show(p,'quiz-leave');
        await click(p,'leave-keep');await show(p,'practice-drafts');await reload();
        const {items,papers,queued}=await readPracticeDrafts(p);
        assert.deepEqual(items.map(d=>[d.id,d.index,d.answered,d.total]),[[id,mode==='dictation'?0:1,1,2]]);
        assert.equal(papers,1);assert.deepEqual(queued,[]);
        assert.deepEqual(await history(store,uid),prior);
        await p.locator('.resume-draft').click();await show(p,'english-input');
        if(mode==='dictation'){
            if(stage==='跟拼'){
                await show(p,'correction-skip-link');
                assert.equal(await p.locator('#english-input').inputValue(),'');
                await p.keyboard.type(first);
            }
            const played=await p.evaluate(()=>window.plays.length);
            await click(p,'next-button');assert.equal(await heard(p,played),second);
        }
        if(mode==='typing-words')await followWord(p,second);
        else {await answer(p,second);await click(p,'next-button');}
        if(stage!=='跟拼')await checkResult(id,mode,[first,second]);
        else{
            await show(p,'score-display');await p.reload();await isText(p,'wrong-words-count-display','1');
            const rows=await history(store,uid);
            for(const [key,record] of prior)assert.deepEqual(rows.get(key),record);
            assert.deepEqual([...rows].filter(([key])=>!prior.has(key)).map(([key,r])=>
                [key,r.score,r.totalWords,r.sessionWords.map(w=>[w.english,w.wasCorrect])]),[[id,1,2,[[first,false],[second,true]]]]);
            assert.deepEqual(await readPracticeDrafts(p),{items:[],papers:0,steps:0,queued:[]});
        }
        await p.context().close();
    }
    console.log('PASS 判分反馈、空白跟拼、拼写下一题和跟打续练均可暂离，原场次仅在完成后入账一次');
    {
        const {p,uid}=await prepareSelfCheck('弹窗跟打',false);
        await listen(p);await start(p,'cat','typing-words');await show(p,'message-dialog');
        const [{id}]=(await readPracticeDrafts(p)).items;
        assert.equal(await p.evaluate(()=>document.activeElement.id),'message-dialog-close-button');
        assert(await p.locator('#quiz-section').evaluate(e=>e.inert));
        await p.keyboard.type('cat');await pause(300);
        assert.deepEqual(await p.evaluate(()=>[window.plays.length,window.mic]),[0,[]]);
        assert.equal((await history(store,uid)).size,0);
        assert.deepEqual((await readPracticeDrafts(p)).items.map(d=>[d.id,d.answered]),[[id,0]]);
        await p.keyboard.press('Enter');await p.locator('#message-dialog').waitFor({state:'hidden'});
        assert.equal(await p.locator('#english-input').inputValue(),'');
        await followWord(p,'cat');await show(p,'score-display');
        assert.deepEqual([...(await history(store,uid))].map(([key,r])=>[key,r.score,r.totalWords]),[[id,1,1]]);
        await p.context().close();
        console.log('PASS 缺释义提示接管焦点，遮挡时打完整词不计分、不开麦，回车关闭后可正常跟打');
    }
    for(const mode of ['dictation','spelling']){
        const {p,uid,reload}=await prepareVoiceReview('选词'+mode);
        const prior=await history(store,uid);
        await start(p,'cat#猫',mode);if(mode==='dictation')await heard(p,0);
        const [{id}]=(await readPracticeDrafts(p)).items;
        const input=p.locator('#english-input');
        await input.evaluate((e,finishFirst)=>{
            e.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
            e.value='ca';
            e.dispatchEvent(new InputEvent('input',{isComposing:true,bubbles:true,data:'ca'}));
            const enter=(type,composing)=>e.dispatchEvent(new KeyboardEvent(type,
                {key:'Enter',bubbles:true,isComposing:composing,keyCode:composing?229:13}));
            const end=()=>e.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true,data:'ca'}));
            enter('keydown',true);
            if(finishFirst)end();
            enter('keyup',!finishFirst);
            if(!finishFirst)end();
        },mode==='spelling');
        assert.equal(await input.inputValue(),'ca');
        assert.equal(await p.locator('#correction-skip-link').isVisible(),false);
        await click(p,'back-to-menu-button');await click(p,'leave-keep');await show(p,'practice-drafts');
        await reload();assert.deepEqual(await history(store,uid),prior);
        assert.deepEqual((await readPracticeDrafts(p)).items.map(d=>[d.id,d.answered]),[[id,0]]);
        await p.locator('.resume-draft').click();await show(p,'english-input');
        if(mode==='dictation')await heard(p,0);
        assert.equal(await input.inputValue(),'ca');
        await p.keyboard.press('End');await p.keyboard.type('t');await p.keyboard.press('Enter');
        await click(p,'next-button');await show(p,'score-display');await p.reload();await isText(p,'wrong-words-count-display','0');
        const rows=await history(store,uid);
        for(const [key,record] of prior)assert.deepEqual(rows.get(key),record);
        assert.deepEqual([...rows].filter(([key])=>!prior.has(key)).map(([key,r])=>[key,r.score,r.totalWords]),[[id,1,1]]);
        await p.context().close();
    }
    console.log('PASS 听写和拼写兼容两种选词回车顺序，刷新保留半词，补全后只记正确一次');
    {
        const {p,uid}=await person('听写续练');
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);assert.equal(prior.size,1);
        await onlyYoudao(p);await listen(p);
        await start(p,'cat#猫\nowl#猫头鹰');
        const first=await heard(p,0);
        await answer(p,first);await click(p,'next-button');
        const second=await heard(p,1);
        await p.reload();await show(p,'practice-drafts');
        await onlyYoudao(p);await listen(p);
        await p.evaluate(()=>window.rejectAudio=true);
        await p.locator('.resume-draft').click();await show(p,'dictation-help');
        assert.equal(await p.locator('#check-button').isDisabled(),true);
        await fill(p,'english-input','guess');await p.locator('#english-input').press('Enter');
        assert.equal(await p.locator('#english-input').inputValue(),'guess');
        assert.equal(await p.locator('#correction-skip-link').isVisible(),false);
        await fill(p,'english-input','');
        await p.setViewportSize({width:320,height:640});
        assert.ok(await p.locator('#dictation-help').evaluate(e=>e.scrollWidth<=e.clientWidth+1));
        assert.ok(await p.evaluate(()=>document.getElementById('persistent-profile-display').getBoundingClientRect().bottom<=
            document.getElementById('progress').getBoundingClientRect().top));
        await click(p,'back-to-menu-button');await show(p,'leave-keep');
        await click(p,'leave-keep');await show(p,'practice-drafts');
        await p.reload();await show(p,'practice-drafts');
        assert.match(await p.locator('#draft-list').innerText(),/第 2 \/ 2 题/);
        assert.deepEqual(await history(store,uid),prior);
        await p.setViewportSize({width:1366,height:810});
        await onlyYoudao(p);await listen(p);await p.evaluate(()=>window.rejectAudio=true);
        await p.locator('.resume-draft').click();await show(p,'dictation-help');
        await fill(p,'english-input',second.slice(0,1));
        await p.evaluate(()=>window.rejectAudio=false);await click(p,'dictation-youdao');
        assert.equal(await heard(p,1),second);
        assert.equal(await p.locator('#english-input').inputValue(),second.slice(0,1));
        await p.evaluate(()=>window.rejectAudio=true);await click(p,'speak-again-button');
        await show(p,'dictation-help');
        await answer(p,second);await click(p,'next-button');await show(p,'score-display');
        await p.reload();await isText(p,'current-user-display','听写续练');
        const saved=await history(store,uid);
        for (const [id,s] of prior) assert.deepEqual(saved.get(id),s);
        assert.deepEqual([...saved].filter(([id])=>!prior.has(id)).map(([,s])=>[s.totalWords,s.score,...s.sessionWords.map(w=>w.english)]),[[2,2,first,second]]);
        assert.equal(await p.locator('.resume-draft').count(),0);
        console.log('PASS 听写续练音源失败时回车不判分，空输入暂存后原题可重试，重复播放失败仍可交卷，旧记录不变');
        await listen(p);await start(p,'and/or#和（或）');
        assert.equal(await heard(p,0),'and');
        assert.equal(await heard(p,1),'slash');
        assert.equal(await heard(p,2),'or');
        assert.deepEqual(await p.evaluate(()=>window.plays.map(p=>p.locked)),[true,true,true]);
        await answer(p,'and');await show(p,'feedback');assert.match(await p.locator('#feedback').textContent(),/斜线/);
        assert.deepEqual(await history(store,uid),saved);
        await answer(p,'and/or');await click(p,'next-button');await show(p,'score-display');
        const rows=await history(store,uid);
        assert.deepEqual([...rows].filter(([id])=>!saved.has(id)).map(([,s])=>[s.totalWords,s.score,s.sessionWords[0].english]),[[1,1,'and/or']]);
        await click(p,'restart-button');await isText(p,'wrong-words-count-display','0');
        console.log('PASS 斜线听写完整朗读，半个词提示补全，按原词入账且错题数不变');
        await p.context().close();
    }
    {
        const {p,uid}=await person('自检甲');
        const space='demo-voice-safety',preferences=store.doc(root+'/users/'+space+'/settings/preferences');
        const mic='pronunciation-check-checkbox',auto='auto-speak-checkbox';
        await click(p,'settings-gear-button');await fill(p,'sync-code-input',space);
        await click(p,'set-sync-button');await click(p,'create-space');await closeMessage(p,/同步已连接/);
        await click(p,'invite-device');const invite=await p.locator('#message-dialog-text strong').innerText();
        await closeMessage(p,/配对码/);
        await p.locator('#'+auto).check();await p.locator('#'+auto).uncheck();
        await until(async()=>(await preferences.get()).data()?.autoSpeak===false,'共享自动朗读关闭');
        await p.locator('#'+mic).check();await click(p,'settings-close-button');
        const b=await open({width:1366,height:820});await useMic(b);await b.reload();await ready(b);
        await fill(b,'welcome-sync-input',space);await click(b,'welcome-sync-btn');await show(b,'pair-code');
        await fill(b,'pair-code',invite);await click(b,'pair-confirm');await closeMessage(b,/同步已连接/);
        await isText(b,'current-user-display','自检甲');
        await until(async()=>!(await b.locator('#'+auto).isChecked()),'另一台设备收到自动朗读设置');
        await click(b,'settings-gear-button');
        assert(await b.locator('#answer-replay-checkbox').isChecked());
        await b.locator('#answer-replay-checkbox').uncheck();await click(b,'settings-close-button');
        assert.equal((await preferences.get()).data().pronunciationCheck,undefined);
        await preferences.set({pronunciationCheck:true,soundEffects:true},{merge:true});
        await until(()=>b.locator('#sound-effects-checkbox').isChecked(),'旧版设置已到达另一台设备');
        assert.equal(await b.locator('#'+mic).isChecked(),false);
        await listen(b);await start(b,'cat#猫\nowl#猫头鹰');
        const first=await heard(b,0);assert.deepEqual(await b.evaluate(()=>window.mic),[]);
        await click(b,'dictation-mode-toggle-btn');await answer(b,first);await click(b,'next-button');await show(b,'check-button');
        await pause(350);assert.equal(await b.evaluate(()=>window.plays.length),1);
        await answer(b,first==='cat'?'owl':'cat');await click(b,'next-button');await show(b,'score-display');
        const before=await history(store,space);
        assert.deepEqual([...before.values()].map(r=>[r.mode,r.score,...r.sessionWords.map(w=>w.answerMode)]),[['spelling',2,'spelling','spelling']]);
        await click(b,'restart-button');await start(b,'tea#茶');await heard(b,1);
        await click(b,'back-to-menu-button');await closeMessage(b,/未答题/);
        await click(b,'settings-gear-button');await b.locator('#sound-effects-checkbox').uncheck();
        await until(async()=>(await preferences.get()).data()?.soundEffects===false,'只保存音效设置');
        const stored=(await preferences.get()).data();
        assert.equal(stored.autoSpeak,false);assert.equal(stored.pronunciationCheck,true);
        assert.equal(await p.locator('#'+auto).isChecked(),false);
        console.log('PASS 关闭盲默后停止强制读题，只改音效不覆盖共享自动朗读，逐题保存拼写模式');
        await b.locator('#'+mic).check();await click(b,'settings-close-button');
        await start(b,'tea#茶');await heard(b,2);await until(async()=>await b.evaluate(()=>window.mic.length===1),'本机主动自检');
        await click(b,'back-to-menu-button');await closeMessage(b,/未答题/);
        assert.deepEqual(await b.evaluate(()=>window.mic),[['start',false],['abort',false]]);
        await click(b,'settings-gear-button');await click(b,'clear-sync-button');await click(b,'confirm-clear-sync');
        await isText(b,'settings-sync-status','未设置');assert.equal(await b.locator('#'+mic).isChecked(),false);
        assert.deepEqual(await history(store,space),before);assert.equal((await history(store,uid)).size,0);
        await b.context().close();await p.context().close();
        console.log('PASS 本机开启自检不写入同步，旧共享开关不启动另一台麦克风，退出同步后重新关闭');
    }
    {
        const {p,uid}=await person('后台跟打');
        await useMic(p);await p.reload();await isText(p,'current-user-display','后台跟打');
        await click(p,'settings-gear-button');await p.locator('#pronunciation-check-checkbox').check();
        await p.locator('#auto-speak-checkbox').check();await click(p,'settings-close-button');
        await listen(p);await start(p,'cat#猫\nowl#猫头鹰','typing-words');await heard(p,0);
        await p.evaluate(()=>{
            const input=document.getElementById('english-input');
            input.value='cat';input.dispatchEvent(new InputEvent('input',{bubbles:true}));
            Object.defineProperty(document,'hidden',{value:true,configurable:true});
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await pause(1200);
        assert.deepEqual(await p.evaluate(()=>[window.plays.length,window.mic]),[1,[['start',false],['abort',false]]]);
        assert.equal((await history(store,uid)).size,0);
        await p.evaluate(()=>{
            delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));
            document.dispatchEvent(new Event('visibilitychange'));
        });
        assert.equal(await heard(p,1),'owl');
        assert.deepEqual(await p.evaluate(()=>window.plays.map(e=>e.hidden)),[false,false]);
        await followWord(p,'owl');await show(p,'score-display');
        assert.deepEqual([...(await history(store,uid)).values()].map(s=>[s.score,s.totalWords]),[[2,2]]);
        await p.context().close();
        console.log('PASS 跟打切到后台期间无新播放或自检，重复前台通知只进一题，整场只保存一次');
    }
    // 自检与音标的跨页面回归。仅替换识别器与本机词典的响应，不接触设备麦克风。
    {
        const {p,uid}=await person('单词自检');
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);
        assert.equal(prior.size,1);
        await useMic(p);
        await p.evaluate(()=>localStorage.setItem('typingPreferences',JSON.stringify({read:'first'})));
        await p.reload();await isText(p,'current-user-display','单词自检');
        await click(p,'settings-gear-button');
        for (const id of ['pronunciation-check-checkbox','auto-speak-checkbox']) await p.locator('#'+id).check();
        await click(p,'settings-close-button');await listen(p);

        const delayed=Promise.withResolvers();
        await p.route('**/api',async route=>{
            if (route.request().postDataJSON()?.action==='flashcardData') await delayed.promise;
            await route.fallback();
        });
        await p.route('**/dictionary/test',route=>route.fulfill({json:[{word:'test',phonetic:'/UK-only/',
            phonetics:[{audio:'https://api.dictionaryapi.dev/test-uk.mp3',text:'/UK-only/'}]}]}));
        await click(p,'hub-tab-custom');await fill(p,'word-input','test#测验');
        await p.locator('#hub-custom-modes-grid [data-mode="flashcard"]').click();
        await click(p,'hub-custom-launch-btn');
        try {
            assert.equal(await heard(p,0),'test');
            assert.equal(await p.locator('#flashcard-content').isVisible(),false);
            assert.deepEqual(await p.evaluate(()=>window.mic),[]);
        } finally { delayed.resolve(); }
        await show(p,'flashcard-stop-listening');
        await isText(p,'flashcard-pronunciation-feedback','正在听，请跟读');
        assert.equal(await p.locator('#flashcard-phonetic').isVisible(),false);
        assert.equal(await p.locator('#pronunciation-feedback').textContent(),'');
        for(const width of [1366,320]){
            await p.setViewportSize({width,height:820});
            assert.ok(await p.locator('#flashcard-stop-listening').evaluate(b=>{
                const rect=b.getBoundingClientRect();
                return rect.left>=0 && rect.right<=innerWidth && rect.height>=40 &&
                    document.documentElement.scrollWidth<=innerWidth;
            }));
            if (process.env.VOCAB_TYPING_DIR) await p.screenshot({animations:'disabled',
                path:process.env.VOCAB_TYPING_DIR+'/'+process.env.VOCAB_CHANNEL+'-card-'+width+'.png'});
        }
        await click(p,'flashcard-stop-listening');
        await isText(p,'flashcard-pronunciation-feedback','已停止监听');
        assert.deepEqual(await p.evaluate(()=>window.mic),[['start',false],['abort',false]]);
        await click(p,'flashcard-speak-button');await heard(p,1);await show(p,'flashcard-stop-listening');
        await p.evaluate(()=>{
            const [old,current]=window.voiceRecords;
            old.onresult({results:[[{transcript:'late'}]]});old.onend();
            current.onresult({results:[[{transcript:'test',confidence:1}]]});current.onend();
        });
        await isText(p,'flashcard-pronunciation-feedback','发音正确: test');
        assert.equal(await p.locator('#flashcard-stop-listening').isVisible(),false);
        await click(p,'flashcard-next-button');await show(p,'flashcard-finish-menu-button');
        await click(p,'flashcard-finish-menu-button');
        assert.deepEqual(await history(store,uid),prior);
        console.log('PASS 慢单词卡播完仍等内容显示，宽窄屏可停止和重听，自检只在本卡反馈，预习未写成绩');

        await p.setViewportSize({width:1366,height:820});
        await click(p,'hub-tab-custom');await fill(p,'word-input','test#测验');
        await p.locator('#hub-custom-modes-grid [data-mode="typing-words"]').click();
        await p.locator('#hub-custom-repetition-box [data-count="2"]').click();
        await click(p,'hub-custom-launch-btn');await heard(p,2);await show(p,'pronunciation-feedback');
        const badge=p.locator('.typing-phonetic-badge');
        assert.equal(await badge.count(),0);
        await p.keyboard.type('te');await click(p,'typing-pause');
        await p.locator('#typing-accent').selectOption('uk');
        await until(async()=>await badge.count()===1 && await badge.textContent()==='/UK-only/','切换到英式音标');
        await p.locator('#typing-accent').selectOption('us');
        assert.equal(await badge.count(),0);await click(p,'typing-resume');
        assert.equal(await p.locator('#english-input').inputValue(),'te');
        assert.deepEqual(await p.evaluate(()=>window.plays.map(v=>v.accent)),['2','2','2']);
        assert.deepEqual(await history(store,uid),prior);
        console.log('PASS 仅有英式音标时美式题面留空，来回切换保留半词、发音偏好与旧记录');

        await click(p,'speak-again-button');await heard(p,3);await show(p,'pronunciation-feedback');
        await p.evaluate(()=>{
            const [old,current]=window.voiceRecords.slice(2);
            old.onerror({error:'not-allowed'});old.onend();
            current.onresult({results:[[{transcript:'test',confidence:1}]]});current.onend();
        });
        await isText(p,'pronunciation-feedback','发音正确');
        await p.keyboard.type('st');
        await until(async()=>(await p.locator('#progress').textContent()).includes('第 2/2 遍'),'未朗读的第二遍');
        await p.evaluate(()=>{
            for(const mic of window.voiceRecords) {
                mic.onresult({results:[[{transcript:'late'}]]});
                mic.onerror({error:'no-speech'});mic.onend();
            }
        });
        assert.equal(await p.locator('#pronunciation-feedback').textContent(),'');
        assert.deepEqual(await p.evaluate(()=>[window.plays.length,window.voiceRecords.length]),[4,4]);
        await followWord(p,'test');await show(p,'score-display');
        const text=await p.locator('#wrong-words-list').textContent();
        assert.match(text,/1个有朗读 · 匹配1个 · 不匹配0个/);assert.doesNotMatch(text,/late|发音薄弱/);
        const rows=await history(store,uid);
        for (const [id,row] of prior) assert.deepEqual(rows.get(id),row);
        const saved=[...rows].filter(([id])=>!prior.has(id)).map(([,row])=>row);
        assert.deepEqual(saved.map(row=>[row.score,row.totalWords,...row.sessionWords.map(w=>w.english)]),[[2,2,'test','test']]);
        assert.doesNotMatch(JSON.stringify(saved),/pronunciation|spoken|late/);
        await click(p,'restart-button');await isText(p,'wrong-words-count-display','0');
        await p.context().close();
        console.log('PASS 同词只读首遍，旧识别和错误事件不串题，完成页只计有效自检，保存一次满分且无错题');
    }
    // 发音复查 P2。实际完成本地音频播放，识别结果和拒权事件来自页面内的测试替身。
    {
        const {p,uid}=await prepareSelfCheck('自检标点',false);
        await listen(p);
        const targets=new Map([['rock and roll','rock & roll'],['cats','cat(s)'],['R and D','R&D'],['water','water']]);
        await start(p,'rock & roll#摇滚乐\ncat(s)#猫\nR&D#研发\nwater#水');
        const [{id}]=(await readPracticeDrafts(p)).items,expected=[];
        for(let index=0;index<4;index++){
            const spoken=await heard(p,index),word=targets.get(spoken);assert.ok(word);targets.delete(spoken);
            await p.evaluate(text=>{
                const mic=window.voiceRecords.at(-1);
                mic.onresult({results:[[{transcript:text,confidence:1}]]});mic.onend();
            },spoken);
            await isText(p,'pronunciation-feedback','发音正确');
            expected.push([word,true]);await answer(p,word);await click(p,'next-button');
        }
        await show(p,'score-display');
        assert.match(await p.locator('#wrong-words-list').innerText(),/4个有朗读 · 匹配4个 · 不匹配0个/);
        await p.reload();await isText(p,'current-user-display','自检标点');await isText(p,'wrong-words-count-display','0');
        const saved=await history(store,uid);assert.equal(saved.size,1);
        const record=saved.get(id);assert.equal(record.score,4);
        assert.deepEqual(record.sessionWords.map(w=>[w.english,w.wasCorrect]),expected);
        assert.doesNotMatch(JSON.stringify(record),/"(pronunciation|spoken|reading)"/);
        await p.context().close();
        console.log('PASS 自检按四题播放请求全部匹配，听写保留原词，刷新后满分、零错题且不存识别文本');
    }
    {
        const {p,uid}=await prepareSelfCheck('自检权限',false);
        await listen(p);await start(p,'tea#茶');await heard(p,0);
        const box=p.locator('#pronunciation-check-checkbox');
        await p.evaluate(()=>{
            const mic=window.voiceRecords[0];mic.onerror({error:'not-allowed'});mic.onend();
        });
        assert(!await box.isChecked());assert.match(await p.locator('#voice-status-bar').innerText(),/麦克风权限/);
        await click(p,'speak-again-button');await heard(p,1);
        assert.equal(await p.evaluate(()=>window.voiceRecords.length),1);
        await answer(p,'tea');await click(p,'next-button');await show(p,'score-display');await click(p,'restart-button');
        await click(p,'settings-gear-button');await show(p,'pronunciation-check-status');
        assert.match(await p.locator('#pronunciation-check-status').innerText(),/重新勾选/);
        await box.check();await click(p,'settings-close-button');
        await start(p,'cat#猫');await heard(p,2);
        await click(p,'speak-again-button');await heard(p,3);
        assert.equal(await p.evaluate(()=>window.voiceRecords.length),3);
        await p.evaluate(()=>window.voiceRecords[0].onerror({error:'service-not-allowed'}));
        assert(await box.isChecked());await isText(p,'pronunciation-feedback','正在听...');
        await answer(p,'cat');await click(p,'next-button');await show(p,'score-display');
        const rows=await history(store,uid);
        assert.deepEqual([...rows.values()].map(row=>[row.sessionWords[0].english,row.score]).sort(),[['cat',1],['tea',1]]);
        await p.context().close();
        console.log('PASS 麦克风拒权有解释且不自动重试，设置中重新开启后下一场和重听各监听一次');
    }
    for(const mode of ['dictation','mcq']){
        const mc=mode==='mcq',name=mc?'选择甲':'听写甲';
        const {p,uid,ref,profiles,checkDraft,checkResult}=await prepareVoiceReview(name);
        await profiles.doc('second').create({name:'学员乙',legacyNames:[]});
        const q=await p.context().newPage();q.setDefaultTimeout(7500);
        q.on('pageerror',e=>{throw e});await q.goto(p.url());await isText(q,'current-user-display',name);
        await p.bringToFront();
        if(mc)await startVoiceChoices(p,uid);
        else await start(p,'cat#猫\nowl#猫头鹰');
        const [{id}]=(await readPracticeDrafts(p)).items;
        const play=async index=>{
            if(mc)await click(p,'mc-speak-button');
            return heard(p,index);
        };
        const submit=async word=>{
            if(mc)await p.locator('#mc-options-container [data-word="'+word+'"]').click();
            else await answer(p,word);
            await click(p,mc?'mc-next-button':'next-button');
        };
        const first=await play(0);await submit(first);const second=await play(1);
        assert.notEqual(first,second);
        if(!mc)await fill(p,'english-input',second.slice(0,2));
        await q.bringToFront();await click(q,'settings-gear-button');
        const row='#settings-user-list [data-id="'+ref.id+'"]',archive=q.locator(row+' .archive-user-btn');
        await archive.click();await click(q,'confirm-profile-archive');await isText(q,'current-user-display','学员乙');
        await p.bringToFront();await show(p,'quiz-leave');
        assert.match(await p.locator('#leave-title').innerText(),/已归档.*暂停/);
        assert.match(await p.locator('#leave-status').innerText(),/恢复.*原档案/);
        await p.keyboard.press('Escape');await p.keyboard.press('Control');
        await p.locator(mc?'#mc-speak-button':'#speak-again-button').dispatchEvent('click');
        if(mc)await p.locator('#mc-options-container button').first().dispatchEvent('click');
        else assert.equal(await p.locator('#english-input').inputValue(),second.slice(0,2));
        assert.equal(await p.evaluate(()=>window.plays.length),2);await checkDraft(id,1);
        await click(p,'leave-keep');await show(p,'setup-section');await isText(p,'current-user-display','学员乙');
        assert.equal(await p.locator('.resume-draft').count(),0);
        await q.bringToFront();await archive.filter({hasText:'恢复'}).click();await click(q,'confirm-profile-archive');
        await archive.filter({hasText:'归档'}).waitFor();
        await p.bringToFront();await click(p,'settings-gear-button');
        await p.locator(row+' .user-name').click();await closeMessage(p,/已切换/);await click(p,'settings-close-button');
        await show(p,'practice-drafts');await p.locator('.resume-draft').click();
        await show(p,mc?'mc-options-container':'english-input');assert.equal(await play(2),second);
        if(!mc)assert.equal(await p.locator('#english-input').inputValue(),second.slice(0,2));
        await submit(second);await show(p,'score-display');
        assert.equal((await history(store,uid)).get(id).profileId,ref.id);
        await checkResult(id,mode,[first,second]);
        await isText(q,'current-user-display','学员乙');
        assert.equal((await history(store,uid)).get(id).profileId,ref.id);
        await p.context().close();
        console.log('PASS '+(mc?'四选一':'听写')+'跨页归档暂停重听，原档案恢复后续练，按原编号保存一次满分且不串档');
    }

    for(const archive of [false,true]){
        const name=archive?'归档复习':'慢卡复习';
        const {p,uid,ref,profiles}=await person(name);
        await onlyYoudao(p);await listen(p);
        await start(p,'cat#猫');await heard(p,0);await answer(p,'cot');
        await click(p,'correction-skip-link');await click(p,'next-button');
        await show(p,'score-display');await click(p,'restart-button');
        const prior=await history(store,uid);assert.equal(prior.size,1);
        let q;
        if(archive){
            await profiles.doc('second').create({name:'学员乙',legacyNames:[]});
            q=await p.context().newPage();q.setDefaultTimeout(7500);
            q.on('pageerror',e=>{throw e});await q.goto(p.url());await isText(q,'current-user-display',name);
            await p.bringToFront();
        }
        const delayed=Promise.withResolvers();
        await p.route('**/api',async route=>{
            if(route.request().postDataJSON()?.action==='flashcardData')await delayed.promise;
            await route.fallback();
        });
        await click(p,'review-expand');await p.locator('#review-card [data-mode="flashcard"]').click();
        await click(p,'start-review-main-btn');await show(p,'flashcard-next-button');
        const [{id}]=(await readPracticeDrafts(p)).items;
        try{
            const next=p.locator('#flashcard-next-button');
            assert(await next.isDisabled());assert(!await p.locator('#flashcard-content').isVisible());
            await next.dispatchEvent('click');
            assert.deepEqual(await history(store,uid),prior);
            if(archive){
                const row='#settings-user-list [data-id="'+ref.id+'"]',button=q.locator(row+' .archive-user-btn');
                await q.bringToFront();await click(q,'settings-gear-button');await button.click();
                await click(q,'confirm-profile-archive');await isText(q,'current-user-display','学员乙');
                await p.bringToFront();await show(p,'quiz-leave');delayed.resolve();
                assert.match(await p.locator('#leave-title').innerText(),/已归档.*暂停/);
                await p.keyboard.press('Escape');await next.dispatchEvent('click');
                await p.locator('#flashcard-speak-button').dispatchEvent('click');
                assert.equal(await p.evaluate(()=>window.plays.length),1);
                assert(!await p.locator('.flashcard .spinner-container').isVisible());
                await click(p,'leave-keep');await show(p,'setup-section');
                const {items,queued}=await readPracticeDrafts(p);
                assert.deepEqual(items.map(d=>[d.id,d.owner.profileId,d.index]),[[id,ref.id,0]]);
                assert.deepEqual(queued,[]);assert.deepEqual(await history(store,uid),prior);
                await q.bringToFront();await button.filter({hasText:'恢复'}).click();await click(q,'confirm-profile-archive');
                await button.filter({hasText:'归档'}).waitFor();await p.bringToFront();
                await click(p,'settings-gear-button');await p.locator(row+' .user-name').click();
                await closeMessage(p,/已切换/);await click(p,'settings-close-button');
                await show(p,'practice-drafts');await p.locator('.resume-draft').click();
            }
            await show(p,'flashcard-content');await isText(p,'flashcard-chinese','猫');
            assert(await next.isEnabled());assert.deepEqual(await history(store,uid),prior);
            await next.click();await show(p,'flashcard-finish-menu-button');
        }finally{delayed.resolve()}
        await until(async()=>(await history(store,uid)).size===2,'翻卡保存');
        await p.waitForFunction(()=>!document.getElementById('flashcard-section').inert);
        const final=await history(store,uid);
        for(const [key,value] of prior)assert.deepEqual(final.get(key),value);
        const record=final.get(id);
        assert.deepEqual([record.profileId,record.mode,record.score,record.totalWords,record.countsForAccuracy],[ref.id,'flashcard',1,1,false]);
        assert.deepEqual(await readPracticeDrafts(p),{items:[],steps:0,papers:0,queued:[]});
        await p.context().close();
        console.log(archive?'PASS 慢卡加载中跨页归档，拦截播放和结算，原档案恢复后同编号仅记一次复习':
            'PASS 慢卡不能提前完成，先展示本机词义再结算，原错题不变且不计入拼写正确率');
    }
    // 判分后核对键盘焦点、识别候选与保存边界。
    {
        const name='键盘重听';
        const {p,uid}=await person(name);
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);assert.equal(prior.size,1);
        await useMic(p);await p.reload();await isText(p,'current-user-display',name);await onlyYoudao(p);
        await click(p,'settings-gear-button');await p.locator('#pronunciation-check-checkbox').check();
        await click(p,'settings-close-button');await listen(p);await start(p,'cat#猫\nowl#猫头鹰');
        const [{id}]=(await readPracticeDrafts(p)).items;
        const answers=[];
        for(const i of [0,1]){
            const word=await heard(p,3*i);answers.push(word);
            await p.waitForFunction(i=>window.voiceRecords.length===i+1,i);
            await p.evaluate(({i,word})=>{
                const mic=window.voiceRecords[i];
                mic.onresult({results:[[{transcript:'dog',confidence:.98},{transcript:word,confidence:.5}]]});
                mic.onend();
            },{i,word});
            await isText(p,'pronunciation-feedback','发音正确');
            await answer(p,word);await show(p,'next-button');
            await isText(p,'pronunciation-feedback','发音正确: '+word);
            const replay=p.locator('#speak-again-button');
            await replay.focus();await p.keyboard.press('Space');assert.equal(await heard(p,3*i+1),word);
            await replay.focus();await p.keyboard.down('Enter');
            try{
                assert.equal(await heard(p,3*i+2),word);
                await p.keyboard.down('Enter');
            }finally{await p.keyboard.up('Enter')}
            assert.deepEqual(await p.evaluate(()=>[window.plays.length,window.voiceRecords.length]),[3*i+3,i+1]);
            assert(!await p.locator('#score-display').isVisible());
            const {items,queued}=await readPracticeDrafts(p);
            assert.deepEqual(items.map(s=>[s.id,s.index,s.answered]),[[id,i,i+1]]);
            assert.deepEqual(queued,[]);assert.deepEqual(await history(store,uid),prior);
            await p.locator('#next-button').focus();await p.keyboard.press('Enter');
        }
        await show(p,'score-display');
        const final=await history(store,uid);
        for(const [key,row] of prior)assert.deepEqual(final.get(key),row);
        assert.equal(final.size,2);const saved=final.get(id);
        assert.deepEqual([saved.score,saved.totalWords,saved.sessionWords.map(w=>w.english)],[2,2,answers]);
        assert.doesNotMatch(JSON.stringify(saved),/dog|"(spoken|confidence|pronunciation)"/);
        await until(async()=>(await readPracticeDrafts(p)).items.length===0,'重听练习已结算');
        assert.deepEqual(await readPracticeDrafts(p),{items:[],steps:0,papers:0,queued:[]});
        console.log('PASS 焦点重听支持空格与回车，长按不推进或交卷，明确结束后同编号只保存一次');
        console.log('PASS 听写自检第二候选命中，答前遮盖、答后显示实际命中词，成绩不含识别文本');
        await p.context().close();
    }
    {
        const name='本机偏好',space='demo-voice-local-options';
        const {p,uid}=await person(name);
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);assert.equal(prior.size,1);
        const local=store.doc(root+'/users/'+uid+'/settings/preferences');
        const shared=store.doc(root+'/users/'+space+'/settings/preferences');
        const settings=()=>p.evaluate(()=>['auto-speak-checkbox','youdao-voice-checkbox','browser-voice-checkbox',
            'pronunciation-check-checkbox'].map(id=>document.getElementById(id).checked));
        const personal=[false,true,false,false];
        await onlyYoudao(p);
        await listen(p);await click(p,'hub-tab-custom');await fill(p,'word-input','cat#猫');
        await p.locator('#hub-custom-modes-grid [data-mode="flashcard"]').click();
        await click(p,'hub-custom-launch-btn');await show(p,'flashcard-content');
        const [{id}]=(await readPracticeDrafts(p)).items;
        await p.reload();await isText(p,'current-user-display',name);await show(p,'practice-drafts');
        assert.deepEqual(await settings(),personal);
        await listen(p);await p.locator('.resume-draft').click();await show(p,'flashcard-content');
        assert.deepEqual(await p.evaluate(()=>window.plays),[]);
        assert.deepEqual((await readPracticeDrafts(p)).items.map(d=>[d.id,d.index]),[[id,0]]);
        await click(p,'flashcard-next-button');await show(p,'flashcard-finish-menu-button');
        await click(p,'flashcard-finish-menu-button');await show(p,'setup-section');
        assert.deepEqual(await history(store,uid),prior);assert(!(await local.get()).exists);
        await click(p,'settings-gear-button');await fill(p,'sync-code-input',space);
        await click(p,'set-sync-button');await click(p,'create-space');await closeMessage(p,/同步已连接/);
        assert.deepEqual(await settings(),[true,true,false,false]);
        await shared.set({autoSpeak:false,googleTts:true,merriamWebsterTts:true,pronunciationCheck:true});
        await until(async()=>!(await settings())[0],'共享自动朗读生效');
        await p.locator('#auto-speak-checkbox').check();
        await until(async()=>(await shared.get()).data()?.autoSpeak===true,'共享自动朗读已保存');
        const synced=(await shared.get()).data();
        assert.deepEqual([synced.autoSpeak,synced.googleTts,synced.merriamWebsterTts,synced.pronunciationCheck],[true,true,true,true]);
        await p.reload();await isText(p,'current-user-display',name);await isText(p,'settings-sync-status','已同步');
        assert.deepEqual(await settings(),[true,true,false,false]);
        await click(p,'settings-gear-button');await click(p,'clear-sync-button');await click(p,'confirm-clear-sync');
        await isText(p,'settings-sync-status','未设置');await isText(p,'current-user-display',name);
        assert.deepEqual(await settings(),personal);
        assert.deepEqual((await shared.get()).data(),synced);assert(!(await local.get()).exists);
        assert.deepEqual(await history(store,uid),prior);assert.deepEqual(await history(store,space),prior);
        console.log('PASS 本机朗读设置刷新续卡不自动播放，切换共享空间保留旧字段和原成绩');
        await p.context().close();
    }
    await checkLeaveAndSharedSettings({open,store,person,one,start,listen,heard,onlyYoudao});
    await checkVoiceSettingsAndResume({store,person,one,start,listen,heard,onlyYoudao,useMic});
}

async function checkReturnKey(p,button='back-to-menu-button'){
    await p.locator('#'+button).focus();
    await p.keyboard.down('Enter');
    try{
        await show(p,'quiz-leave');
        assert.equal(await p.evaluate(()=>document.activeElement.id),'leave-keep');
        await p.keyboard.down('Enter'); // 同一次长按，不能自动点击暂存。
    }finally{await p.keyboard.up('Enter');}
    assert(await p.locator('#quiz-leave').isVisible());
    assert(await p.locator('#leave-keep').isEnabled());
    await p.keyboard.press('Escape');
    await p.locator('#quiz-leave').waitFor({state:'hidden'});
}

async function checkLeaveAndSharedSettings({open,store,person,one,start,listen,heard,onlyYoudao}){
    const resume=async(p,view)=>{
        await p.reload();await show(p,'practice-drafts');
        await p.locator('#draft-list .resume-draft').click();await show(p,view);
    };
    const keep=async(p,button,uid,before,kind)=>{
        const current=await readPracticeDrafts(p),[draft]=current.items;
        assert.equal(current.items.length,1);
        assert.deepEqual([draft.kind,draft.index],[kind,1]);
        await checkReturnKey(p,button);
        await click(p,button);await click(p,'leave-keep');await show(p,'setup-section');
        assert.deepEqual(await history(store,uid),before);
        const saved=await readPracticeDrafts(p);
        assert.deepEqual(saved.items.map(d=>[d.id,d.index,d.answered]),[[draft.id,1,draft.answered]]);
        assert.deepEqual([saved.papers,saved.queued],[1,[]]);
        return draft.id;
    };
    const completed=async(p,uid,before,id)=>{
        const after=await history(store,uid);
        assert.equal(after.size,before.size+1);
        for(const [key,row] of before)assert.deepEqual(after.get(key),row);
        assert.deepEqual(await readPracticeDrafts(p),{items:[],papers:0,steps:0,queued:[]});
        return after.get(id);
    };
    {
        const {p,uid}=await person('填空暂存');await one(p);await click(p,'restart-button');
        const before=await history(store,uid);
        const base=store.doc(root+'/privateData/'+uid);
        await base.collection('wordLibraries').doc('lib').create({name:'单词本',userId:uid});
        await base.collection('wordSubsets').doc('unit').create({name:'第一组',libraryId:'lib',userId:uid});
        for(const [english,chinese] of [['cat','猫'],['owl','猫头鹰']]){
            await base.collection('libraryWords').doc(english).create({english,chinese,libraryId:'lib',subsetId:'unit',userId:uid});
        }
        const api=new URL('/api',p.url()),calls=[];assert.equal(api.hostname,'127.0.0.1');
        await p.route(api.href,route=>{
            const {action,data}=route.request().postDataJSON();
            if(action!=='generateSentences')return route.fallback();
            calls.push(data.words.map(w=>w.english));
            return route.fulfill({json:{success:true,data:data.words.map(w=>({word:w.english,
                sentence:'The __ jumps.',chinese:w.chinese,distractors:['garden','winter','river']}))}});
        });
        await click(p,'hub-tab-library');await p.locator('#library-scope').selectOption('private');
        await p.locator('#hub-library-modes-grid [data-mode="sentence-blank"]').click();
        await click(p,'hub-library-launch-btn');await show(p,'sb-options-container');
        const options=p.locator('#sb-options-container button');
        await options.filter({hasText:'river'}).click();await click(p,'sb-next-button');
        await isText(p,'sb-progress','第 2 / 2 题');
        const order=await options.allTextContents();
        await until(async()=>(await readPracticeDrafts(p)).items[0]?.index===1,'填空第二题');
        await resume(p,'sb-options-container');
        const id=await keep(p,'sb-back-to-menu-button',uid,before,'sentence');
        await resume(p,'sb-options-container');await isText(p,'sb-progress','第 2 / 2 题');
        assert.deepEqual(await options.allTextContents(),order);assert.equal(calls.length,1);
        await options.filter({hasText:calls[0][1]}).click();await show(p,'sb-completion');
        const row=await completed(p,uid,before,id);
        assert.deepEqual([row.mode,row.score,row.totalWords],['sentence-blank',1,2]);
        assert.deepEqual(row.sessionWords.map(w=>w.wasCorrect),[false,true]);
        await p.context().close();
        console.log('PASS 填空中途返回与两次刷新保留原题选项，不重复生成，原场次只结算一次');
    }
    {
        const {p,uid}=await person('翻卡暂存');await onlyYoudao(p);await listen(p);
        await start(p,'cat#猫\nowl#猫头鹰\ntea#茶');
        for(const i of [0,1,2]){
            await heard(p,i);await answer(p,'nope');await click(p,'correction-skip-link');await click(p,'next-button');
        }
        await show(p,'score-display');await click(p,'restart-button');
        const before=await history(store,uid);assert.equal(before.size,1);
        await click(p,'review-expand');await p.locator('#review-card [data-mode="flashcard"]').click();
        await click(p,'start-review-main-btn');await show(p,'flashcard-content');
        await click(p,'flashcard-next-button');await isText(p,'flashcard-progress','单词卡 2 / 3');
        await show(p,'flashcard-content');const word=await p.locator('#flashcard-word').textContent();
        await until(async()=>(await readPracticeDrafts(p)).steps===3,'前两张卡片已保存');
        await resume(p,'flashcard-content');
        const id=await keep(p,'flashcard-back-to-menu-button',uid,before,'cards');
        await resume(p,'flashcard-content');await isText(p,'flashcard-progress','单词卡 2 / 3');
        assert.equal(await p.locator('#flashcard-word').textContent(),word);
        await click(p,'flashcard-next-button');await show(p,'flashcard-content');
        await click(p,'flashcard-next-button');await show(p,'flashcard-finish-menu-button');
        await click(p,'flashcard-finish-menu-button');await show(p,'setup-section');
        const row=await completed(p,uid,before,id);
        assert.deepEqual([row.mode,row.totalWords,row.countsForAccuracy],['flashcard',3,false]);
        await p.context().close();
        console.log('PASS 单词卡返回暂存，刷新续看同一张卡，完成后原编号仅记一次复习且不计入正确率');
    }
    {
        const name='共享设置延迟',space='demo-late-settings',{p,uid}=await person(name);
        await one(p);await click(p,'restart-button');const personal=await history(store,uid);
        const ref=store.doc(root+'/users/'+space+'/settings/preferences');
        await click(p,'settings-gear-button');await fill(p,'sync-code-input',space);
        await click(p,'set-sync-button');await click(p,'create-space');await closeMessage(p,/同步已连接/);
        const before=await history(store,space);assert.equal(before.size,1);
        const snapshot={autoSpeak:true,googleTts:true,merriamWebsterTts:false,
            showExampleSentence:true,soundEffects:true,listeningDictationDefault:true};
        await ref.set(snapshot,{merge:true});
        const state=tab=>tab.evaluate(()=>['auto-speak','show-example-sentence','sound-effects',
            'listening-dictation-default'].map(k=>document.getElementById(k+'-checkbox').checked));
        const visible=data=>[data.autoSpeak,data.showExampleSentence,data.soundEffects,data.listeningDictationDefault];
        await until(async()=>(await state(p))[1],'原设备已加载偏好');
        assert.deepEqual(await state(p),visible(snapshot));
        await click(p,'invite-device');await show(p,'message-dialog');
        const invite=await p.locator('#message-dialog-text strong:visible').innerText();await closeMessage(p,/配对码/);
        const b=await open({width:1280,height:800});
        // 仅延迟本地 SDK 的设置通知，保留档案、设备授权、历史记录和实际模拟库写入。
        const sdk=new URL('/firebase-firestore.js',b.url());assert.equal(sdk.hostname,'127.0.0.1');
        await b.route(sdk.href,route=>route.fulfill({contentType:'text/javascript',body:`
            import {onSnapshot as subscribe} from '/firebase-firestore.js?actual';
            export * from '/firebase-firestore.js?actual';
            export function onSnapshot(ref,...args){
                if(!ref.path?.endsWith('/settings/preferences'))return subscribe(ref,...args);
                const i=args.findIndex(arg=>typeof arg==='function'),send=args[i],queue=[];
                let paused=true;
                window.releaseSettings=()=>{paused=false;queue.splice(0).forEach(send)};
                args[i]=snap=>{
                    if(paused)queue.push(snap);else send(snap);
                    if(!snap.metadata.fromCache && !snap.metadata.hasPendingWrites)window.receivedSettings=true;
                };
                return subscribe(ref,...args);
            }
        `}));
        await b.reload();await ready(b);
        await fill(b,'welcome-sync-input',space);await click(b,'welcome-sync-btn');await show(b,'pair-code');
        await fill(b,'pair-code',invite);await click(b,'pair-confirm');await closeMessage(b,/同步已连接/);
        await isText(b,'current-user-display',name);await b.waitForFunction(()=>window.receivedSettings);
        await click(b,'settings-gear-button');await b.locator('#auto-speak-checkbox').uncheck();
        await until(async()=>!(await state(p))[0],'原设备收到发音选择');
        const changed={...snapshot,autoSpeak:false};
        assert.deepEqual(await state(p),visible(changed));
        const saved=(await ref.get()).data();assert(saved.updatedAt);delete saved.updatedAt;assert.deepEqual(saved,changed);
        await click(b,'settings-close-button');await listen(b);await start(b,'cat#猫\nowl#猫头鹰','spelling');
        assert.deepEqual(await b.evaluate(()=>window.plays),[]);
        assert.equal(await b.evaluate(()=>performance.getEntriesByType('resource').filter(r=>r.name.includes('/audio/youdao?')).length),0);
        await click(b,'speak-again-button');await heard(b,0);
        await b.evaluate(()=>window.releaseSettings());
        assert.deepEqual(await state(b),visible(changed));
        assert.equal(await b.evaluate(()=>window.plays.length),1);
        assert.deepEqual(await history(store,space),before);assert.deepEqual(await history(store,uid),personal);
        await b.context().close();await p.context().close();
        console.log('PASS 共享偏好延迟不误读、不预载，手动重听有效，只改发音不覆盖原设备其他设置');
    }
}

async function checkVoiceSettingsAndResume({store,person,one,start,listen,heard,onlyYoudao,useMic}) {
    const unchanged=(after,before)=>{
        for(const [id,row] of before)assert.deepEqual(after.get(id),row);
    };
    {
        const name='共享设置刷新',space='demo-fast-settings',{p,uid}=await person(name);
        await one(p);await click(p,'restart-button');
        const local=await history(store,uid),ref=store.doc(root+'/users/'+space+'/settings/preferences');
        await click(p,'settings-gear-button');await fill(p,'sync-code-input',space);
        await click(p,'set-sync-button');await click(p,'create-space');await closeMessage(p,/同步已连接/);
        const before=await history(store,space);assert.equal(before.size,1);
        const prefs={autoSpeak:true,googleTts:false,showExampleSentence:true,soundEffects:false};
        await ref.set(prefs);
        const readySettings=()=>p.waitForFunction(()=>document.getElementById('show-example-sentence-checkbox').checked);
        await readySettings();
        // 第一次直接刷新。第二次让 SDK 的提交停在本页，强制覆盖重载恢复路径。
        for(const value of [false,true]){
            if(value){
                const sdk=new URL('/firebase-firestore.js',p.url());assert.equal(sdk.hostname,'127.0.0.1');
                await p.route(sdk.href,route=>route.fulfill({contentType:'text/javascript',body:`
                    import {setDoc as write} from '/firebase-firestore.js?real';
                    export * from '/firebase-firestore.js?real';
                    export function setDoc(ref,...args){
                        if(!ref.path?.endsWith('/settings/preferences'))return write(ref,...args);
                        window.holdingSettings=true;
                        return new Promise(()=>{});
                    }
                `}),{times:1});
                await p.setViewportSize({width:320,height:568});
                await p.reload();await readySettings();await click(p,'settings-gear-button');
                assert(await p.locator('#clear-sync-button').isVisible());
                assert(await p.locator('#settings-modal .modal-content').evaluate(el=>el.scrollWidth===el.clientWidth));
            }
            assert.equal(await p.locator('#auto-speak-checkbox').isChecked(),!value);
            await p.locator('#auto-speak-checkbox').click();
            if(value){
                await p.waitForFunction(()=>window.holdingSettings);
                await show(p,'settings-save-notice');
                assert(await p.locator('#settings-modal .modal-content').evaluate(el=>el.scrollWidth===el.clientWidth));
                assert.equal((await ref.get()).data().autoSpeak,false);
            }
            await p.reload();await isText(p,'current-user-display',name);await readySettings();
            await until(async()=>(await ref.get()).data().autoSpeak===value,'重载后共享选择已保存');
            await p.waitForFunction(()=>document.getElementById('settings-save-notice').hidden &&
                !sessionStorage.getItem('vocab.pendingSettings.v1'));
            assert.equal(await p.locator('#auto-speak-checkbox').isChecked(),value);
            const saved=(await ref.get()).data();assert(saved.updatedAt);delete saved.updatedAt;
            assert.deepEqual(saved,{...prefs,autoSpeak:value});
        }
        assert.deepEqual(await history(store,space),before);assert.deepEqual(await history(store,uid),local);
        await p.context().close();
        console.log('PASS 共享发音设置立即刷新和写入中断后均能恢复，未编辑字段和两端历史保持原样');
    }
    {
        const name='续练重新核对', {p,uid}=await person(name);
        await one(p);await click(p,'restart-button');
        const prior=await history(store,uid);
        await onlyYoudao(p);await start(p,'water#水','spelling');
        await fill(p,'english-input','wa');await click(p,'back-to-menu-button');await click(p,'leave-keep');
        await show(p,'practice-drafts');
        // 只挂起第一次查重。第二次使用真实模拟库，在恢复输入后再释放旧响应。
        const sdk=new URL('/firebase-firestore.js',p.url());assert.equal(sdk.hostname,'127.0.0.1');
        await p.route(sdk.href,route=>route.fulfill({contentType:'text/javascript',body:`
            import {getDocFromServer as read} from '/firebase-firestore.js?real';
            export * from '/firebase-firestore.js?real';
            export async function getDocFromServer(ref){
                if(!window.holdDraftCheck || !ref.path.includes('/practiceSessions/'))return read(ref);
                window.holdDraftCheck=false;
                const original=await read(ref);
                return new Promise(resolve=>{window.releaseDraftCheck=()=>resolve(original)});
            }
        `}));
        await p.reload();await show(p,'practice-drafts');
        const before=await readPracticeDrafts(p),[{id}]=before.items;
        await p.evaluate(()=>window.holdDraftCheck=true);
        await p.locator('.resume-draft').click();
        await p.waitForFunction(()=>typeof window.releaseDraftCheck==='function');
        await p.locator('#retry-draft-check').waitFor({state:'visible',timeout:18000});
        assert.match(await p.locator('#message-dialog-text').innerText(),/超时.*保留/);
        assert(!await p.locator('#loader').isVisible());
        assert.deepEqual(await readPracticeDrafts(p),before);assert.deepEqual(await history(store,uid),prior);
        await click(p,'retry-draft-check');await show(p,'english-input');
        assert.equal(await p.locator('#english-input').inputValue(),'wa');
        await fill(p,'english-input','wat');await p.evaluate(()=>window.releaseDraftCheck());
        assert.equal(await p.locator('#english-input').inputValue(),'wat');
        await answer(p,'water');await click(p,'next-button');await show(p,'score-display');
        await p.reload();await isText(p,'current-user-display',name);
        const saved=await history(store,uid);
        for(const [key,row] of prior)assert.deepEqual(saved.get(key),row);
        assert.deepEqual([...saved].filter(([key])=>!prior.has(key)).map(([k,s])=>[k,s.score,s.totalWords]),[[id,1,1]]);
        assert.deepEqual(await readPracticeDrafts(p),{items:[],papers:0,steps:0,queued:[]});
        await p.context().close();
        console.log('PASS 续练查重超时后释放遮罩和锁，重试恢复半词，迟到响应不回退输入且同编号只保存一次');
    }
    {
        const {p,uid}=await person('喇叭长按');await one(p);await click(p,'restart-button');
        const before=await history(store,uid);
        await onlyYoudao(p);await listen(p);await start(p,'cat#猫');
        const [{id}]=(await readPracticeDrafts(p)).items;
        assert.equal(await heard(p,0),'cat');
        const speaker=p.locator('#dictation-card-speak-btn');
        for(const [i,key] of ['Enter','Space'].entries()){
            await speaker.focus();await p.keyboard.down(key);
            try{
                assert.equal(await heard(p,i+1),'cat');
                await p.keyboard.down(key);await p.keyboard.down(key);
            }finally{await p.keyboard.up(key)}
            await speaker.evaluate((el,key)=>el.dispatchEvent(new KeyboardEvent('keydown',{
                key,isComposing:true,bubbles:true,cancelable:true
            })),key==='Space'?' ':key);
            assert.equal(await p.evaluate(()=>window.plays.length),i+2);
            assert(await p.locator('#check-button').isVisible());
            assert.equal(await p.locator('#english-input').inputValue(),'');
            assert.deepEqual(await history(store,uid),before);
        }
        await speaker.click();assert.equal(await heard(p,3),'cat');
        await answer(p,'cat');await click(p,'next-button');await show(p,'score-display');
        const saved=await history(store,uid);unchanged(saved,before);
        assert.deepEqual([saved.size,saved.get(id).score,saved.get(id).totalWords],[2,1,1]);
        await p.context().close();
        console.log('PASS 听写喇叭长按回车和空格各重听一次，输入法确认不播放，不误提交或跳题');
    }
    {
        const name='续练发音统计',{p,uid}=await person(name);
        await one(p);await click(p,'restart-button');const before=await history(store,uid);
        await useMic(p);
        const enable=async()=>{
            await p.reload();await isText(p,'current-user-display',name);await onlyYoudao(p);
            await click(p,'settings-gear-button');
            const box=p.locator('#pronunciation-check-checkbox');assert(!await box.isChecked());
            await box.check();await click(p,'settings-close-button');await listen(p);
        };
        const respond=async correct=>{
            const word=await heard(p,0);
            await p.waitForFunction(()=>window.voiceRecords.length===1);
            await p.evaluate(transcript=>{
                const mic=window.voiceRecords[0];
                mic.onresult({results:[[{transcript,confidence:.9}]]});mic.onend();
            },correct?word:'unmatched');
            await answer(p,word);await show(p,'next-button');
            return word;
        };
        await enable();await start(p,'cat#猫\nowl#猫头鹰');
        const [{id}]=(await readPracticeDrafts(p)).items;
        const first=await respond(false);
        assert.match(await p.locator('#pronunciation-feedback').textContent(),/unmatched/);
        await click(p,'next-button');await show(p,'check-button');
        await click(p,'back-to-menu-button');await click(p,'leave-keep');await show(p,'practice-drafts');
        const saved=await readPracticeDrafts(p);
        assert.deepEqual(saved.items.map(row=>[row.id,row.index,row.answered]),[[id,1,1]]);
        assert.deepEqual(await history(store,uid),before);
        await enable();await p.locator('.resume-draft').click();await show(p,'english-input');
        const second=await respond(true);await click(p,'next-button');await show(p,'score-display');
        const summary=await p.locator('#wrong-words-list').textContent();
        assert.match(summary,/本次续练后的发音自检.*仅统计最近一次恢复练习后.*1个有朗读.*匹配率100%/s);
        const result=await history(store,uid);unchanged(result,before);const row=result.get(id);
        assert.deepEqual([result.size,row.score,row.totalWords,row.sessionWords.map(w=>w.english)],[2,2,2,[first,second]]);
        assert.doesNotMatch(JSON.stringify([row,saved]),/unmatched|"(spoken|confidence|pronunciation)"/);
        await until(async()=>(await readPracticeDrafts(p)).items.length===0,'原练习已结算');
        assert.deepEqual(await readPracticeDrafts(p),{items:[],papers:0,steps:0,queued:[]});
        await p.context().close();
        console.log('PASS 暂存刷新后自检限定本次续练，听写合并两题按原编号结算一次，历史没有识别文本');
    }
}
