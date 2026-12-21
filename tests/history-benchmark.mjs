// 本地固定样本。统计应用层的全量查询、订阅和 doc.data() 调用次数，不换算为服务商账单。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {app,turn} from './page.mjs';

const heap=()=>{global.gc?.();return global.gc?process.memoryUsage().heapUsed:null};
const elapsed=start=>Number((performance.now()-start).toFixed(2));
const row=(i,profile='a')=>{
    const sessionWords=Array.from({length:12},(_,j)=>({
        english:'vocab'+((i*12+j)%300),chinese:'词义'+j,wasCorrect:j%4!==0,timeTakenSeconds:1
    }));
    return {id:'run'+String(i).padStart(6,'0'),profileId:profile,profileName:profile.toUpperCase(),
        endTime:new Date(Date.UTC(2025,4,10)-i*60000),sessionWords,mode:'spelling',source:'library',
        practiceMode:'单词拼写',totalWords:12,score:9,accuracy:0.75};
};
async function measure(size){
    const dispose=[];
    const {run,init,el,win,sessions,profiles}=app({after:f=>dispose.push(f)});
    const source=Array.from({length:size},(_,i)=>row(i,i%2===0?'a':'b'));
    sessions.splice(0,sessions.length,...source);
    const listeners=new Map();
    const counts={queries:0,subscriptions:0,decoded:0};
    const snapshot=(rows,changes=rows)=>{
        const doc=({id,...data})=>({id,metadata:{hasPendingWrites:false},data:()=>{counts.decoded++;return structuredClone(data)}});
        return {get docs(){return rows.map(doc)},metadata:{fromCache:false,hasPendingWrites:false},size:rows.length,
            docChanges:()=>changes.map(w=>({type:'added',doc:doc(w)}))};
    };
    const select=path=>path.endsWith('/practiceSessions');
    win.getDocs=async path=>{
        if(select(path)){counts.queries++;return snapshot(sessions);}
        assert.ok(path.endsWith('/profiles'));
        return {docs:profiles.map(({id,...data})=>({id,data:()=>data}))};
    };
    win.onSnapshot=(path,...args)=>{
        const cb=typeof args[0]==='function'?args[0]:args[1];
        listeners.set(path,cb);
        if(select(path)){
            counts.subscriptions++;
            queueMicrotask(()=>{if(listeners.get(path)===cb)cb(snapshot(sessions))});
        }
        return ()=>{if(listeners.get(path)===cb)listeners.delete(path)};
    };
    const put=win.setDoc;
    win.setDoc=async(path,data)=>{
        await put(path,data);
        listeners.get(path.slice(0,path.lastIndexOf('/')))?.(snapshot(sessions,[sessions[0]]));
    };
    win.fetch=async(_,opt)=>{
        assert.equal(JSON.parse(opt.body).action,'syncAccess');
        return {ok:true,json:async()=>({success:true,data:{status:'ok'}})};
    };
    try{
        const startHeap=heap(),start=performance.now();
        await init();await turn();
        const loadMs=elapsed(start),initial={...counts},loadedHeap=heap();
        assert.equal(run('allPracticeSessions.length'),size);
        assert.equal(run('currentWrongSessions().length'),size/2);
        await run("words=[{english:'owl',chinese:'猫头鹰'}];launchHubExercise('library','spelling')");
        await run("englishInput.value='owl';checkAnswer()");
        const save=performance.now();
        await run('showCompletionScreen()');await turn();
        const saveMs=elapsed(save),saved={...counts};
        assert.equal(run('allPracticeSessions.length'),size+1);
        const back=performance.now();
        run('goBackToMainMenu()');await turn();
        const homeMs=elapsed(back),returned={...counts};
        assert.equal(run('analyzeLearningData().totalWords'),size/2*12+1);
        const panel=performance.now();
        run("switchHubSegment('wrong')");
        const wrongMs=elapsed(panel),mounted=win.document.querySelectorAll('.wrong-session-checkbox').length;
        assert.match(el('hub-wrong-stat-tag').textContent,new RegExp((size/2)+'/'+(size/2)+' '));
        const panelHeap=heap();
        run("switchHubSegment('library')");
        await run("connectSpace('benchmark',{resume:true})");await turn();
        const synced={...counts};
        const remote=listeners.get('artifacts/vocabulary-29bb0/users/benchmark/practiceSessions');
        assert.ok(remote);
        const other=row(size,'b');sessions.push(other);
        let tick=performance.now();
        remote(snapshot(sessions,[other]));await turn();
        const otherMs=elapsed(tick),otherProfile={...counts};
        const own=row(size+1);sessions.push(own);
        tick=performance.now();
        remote(snapshot(sessions,[own]));await turn();
        const changeMs=elapsed(tick),changed={...counts};
        remote(snapshot(sessions,[]));await turn();
        const metadata={...counts};
        assert.equal(run('currentWrongSessions().length'),size/2+1);
        assert.equal(run('allPracticeSessions.length'),size+3);
        assert.equal(run('analyzeLearningData().totalWords'),(size/2+1)*12+1);
        assert.deepEqual(sessions.slice(1,size+1),Array.from({length:size},(_,i)=>row(i,i%2===0?'a':'b')));
        // 时间和堆占用受机器状态影响。订阅、解码、显示行数和计分可作为确定性的回归条件。
        const countsFor=(subscriptions,decoded)=>({queries:0,subscriptions,decoded});
        assert.deepEqual(initial,countsFor(1,size));
        assert.deepEqual(saved,countsFor(1,size+1));
        assert.deepEqual(returned,saved);
        assert.equal(mounted,Math.min(size/2,50));
        assert.deepEqual(synced,countsFor(2,2*size+2));
        assert.deepEqual(otherProfile,countsFor(2,2*size+3));
        assert.deepEqual(changed,countsFor(2,2*size+4));
        assert.deepEqual(metadata,changed);
        const memory=bytes=>bytes===null?null:Number((bytes/1048576).toFixed(2));
        return {size,loadMs,saveMs,homeMs,wrongMs,mounted,otherMs,changeMs,baseMiB:memory(startHeap),loadMiB:memory(loadedHeap),
            panelMiB:memory(panelHeap),initial,saved,returned,synced,otherProfile,changed,metadata};
    }finally{
        run('detachSyncListeners();leaderboardUnsubscribe?.();clearTimeout(saveSettingsDebounce)');
        for(const close of dispose)close();
    }
}

const sizes=[100,1000,3000];
if(process.argv[2]==='sample'){
    const size=Number(process.argv[3]);
    assert.ok(sizes.includes(size));
    await measure(20);await new Promise(resolve=>setTimeout(resolve,50));heap();await turn();
    const result=await measure(size);
    console.log('BENCH '+JSON.stringify({round:Number(process.argv[4]),...result}));
}else{
    // 每次独立运行，避免上一个 DOM 的垃圾回收影响本次内存读数。
    for(const size of sizes)for(let round=1;round<=3;round++){
        execFileSync(process.execPath,['--expose-gc',process.argv[1],'sample',String(size),String(round)],{stdio:'inherit'});
    }
}
