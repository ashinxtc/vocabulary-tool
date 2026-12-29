import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {JSDOM} from 'jsdom';
import {createPracticeHistory} from '../practice-history.mjs';
import * as practiceStore from '../practice-store.mjs';
import * as learning from '../learning-data.mjs';
import {mountLibraryPicker} from '../library-picker.mjs';
import * as importData from '../vocabulary-import.mjs';
import {readOfficeText,worksheetDocx} from '../office-input.mjs';
import * as inputs from '../practice-input.mjs';
import * as voices from '../pronunciation.mjs';

export const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
export const main=html.split('<script type="module">')[1].split('</script>')[0];
const ago=d=>new Date(Date.now()-86400000*d);
const word=(english,wasCorrect)=>({english,chinese:'示例',wasCorrect,timeTakenSeconds:2});
export const session=(id,profileName,wasCorrect,days=1)=>({
    id,profileName,practiceMode:'系统词库 (听音盲默)',sessionWords:[word('cat',wasCorrect)],
    score:Number(wasCorrect),totalWords:1,totalDurationSeconds:2,accuracy:Number(wasCorrect),
    startTime:new Date(+ago(days)-2000),endTime:ago(days)
});
export const turn=()=>new Promise(resolve=>setImmediate(resolve));

export function app(t, savedCode=null, overrides={}) {
    const dom=new JSDOM(html,{runScripts:'outside-only',url:'http://localhost/'});
    t.after(()=>dom.window.close());
    const win=dom.window, document=win.document;
    const profiles=[{id:'a',name:'A'},{id:'b',name:'B'}];
    const sessions=[session('a1','A',false),session('a2','A',true),session('b1','B',false),session('b2','B',true)];
    const writes=[],events=[],listeners=new Map();
    const base='artifacts/vocabulary-29bb0/users/device';
    const snapshot=rows=>({docs:rows.map(({id,...row})=>({id,data:()=>row}))});
    const noop=()=>{};
    const network=async () => {throw Error('unexpected external call')};
    const fire={
        ...learning,...practiceStore,createPracticeHistory,...inputs,...voices,...importData,readOfficeText,worksheetDocx,mountLibraryPicker,db:null,initializeApp:()=>({}),initializeFirestore:()=>({}),getAuth:()=>({currentUser:{getIdToken:async()=>'mock'}}),
        persistentLocalCache:noop,persistentMultipleTabManager:noop,onAuthStateChanged:(_,cb)=>events.push(cb),
        onSnapshot:(path,...args)=>{
            const cb=typeof args[0]==='function'?args[0]:args[1];
            listeners.set(path,cb);
            if(path.endsWith('/practiceSessions'))queueMicrotask(()=>{
                if(listeners.get(path)===cb)cb(snapshot(sessions));
            });
            return ()=>{if(listeners.get(path)===cb)listeners.delete(path)};
        },
        collection:(_,p)=>p,doc:(_,p,id)=>id?p+'/'+id:p,query:p=>p,orderBy:noop,serverTimestamp:()=>new Date(),
        getDocs:async path=>snapshot(path.endsWith('/profiles')?profiles:sessions),
        updateDoc:async (path,data)=>{
            assert.ok(path.includes('/profiles/'));
            Object.assign(profiles.find(p=>p.id===path.split('/').pop()),data);
        },
        getDocFromServer:async path=>{
            const id=path.split('/').at(-1);
            if(path.includes('/profiles/')){
                const ref=(await win.getDocs(path.slice(0,path.lastIndexOf('/')))).docs.find(d=>d.id===id);
                return {id,exists:()=>!!ref,data:()=>ref?.data(),metadata:{fromCache:false,hasPendingWrites:false}};
            }
            const row=sessions.find(s=>s.id===id);
            return {id:path.split('/').at(-1),exists:()=>!!row,data:()=>row,metadata:{fromCache:false,hasPendingWrites:false}};
        },
        setDoc:async(path,data)=>{
            assert.ok(path.startsWith(base+'/practiceSessions/'));
            const id=path.split('/').at(-1);
            if(sessions.some(row=>row.id===id))throw Error('记录只读');
            writes.push(data);
            sessions.unshift({id,...data});
            listeners.get(base+'/practiceSessions')?.(snapshot(sessions));
        },
        addDoc:async(path,data)=>{
            assert.equal(path,base+'/practiceSessions');
            writes.push(data);
            const id='test'+writes.length;
            sessions.unshift({id,...data});return {id};
        },
        fetch:network
    };
    // 普通用例模拟前台和成功播放。故障用例独立控制可见性、播完与错误事件。
    Object.defineProperty(document,'hidden',{value:false,configurable:true});
    win.HTMLMediaElement.prototype.play=async function(){this.onplaying?.();this.onended?.()};
    win.HTMLMediaElement.prototype.pause=noop;
    win.HTMLMediaElement.prototype.load=noop;
    win.localStorage.setItem('soundEffectsEnabled','false');
    if(savedCode) {
        win.localStorage.setItem('vocabSyncCode',savedCode);
        win.localStorage.setItem('currentUserProfile','上次使用者');
    }
    const context=dom.getInternalVMContext();
    Object.assign(context,fire,overrides);
    const run=code=>vm.runInContext(code,context,{timeout:5000});
    run('"use strict";\n'+main.replace(/^        import [^;]+;/gm,''));
    win.document.getElementById('auto-speak-checkbox').checked=false;
    const el=id=>document.getElementById(id);
    return {run,el,profiles,sessions,writes,win,events,listeners,base,init:(uid='device')=>events[0]({uid})};
}
