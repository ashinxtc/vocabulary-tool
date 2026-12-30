// 本机隔离验收。只在内存中改写连接地址，浏览器进程使用全新数据目录。
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {readFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {startFirestore,host,projectId} from './local-firestore.mjs';
import {exerciseBrowser} from './browser-flows.mjs';

const require=createRequire(new URL('../functions/index.js',import.meta.url));
const toolDir=process.env.VOCAB_FIREBASE_TOOLS || join(process.env.APPDATA || '', 'npm/node_modules/firebase-tools');
const authPath=resolve(toolDir,'lib/emulator/auth/server.js');
if(!existsSync(authPath))throw Error('请用 VOCAB_FIREBASE_TOOLS 指向本机 firebase-tools 目录。');
const {createApp}=require(authPath);
const servers=[];
const pendingProxy=new Set();
const listen=async app=>{
    const server=createServer(app).listen(0,host);
    await once(server,'listening');
    servers.push(server);
    return host+':'+server.address().port;
};
const sdkSource='https://www.gstatic.com/firebasejs/11.6.1/';
const read=name=>readFileSync(name,'utf8');
const sdk=name=>read('node_modules/firebase/'+name+'.js').replaceAll(sdkSource,'/');
function localPage(port,authHost){
    const html=read('index.html')
        // 仅在测试副本中替换练习模块的时钟。Firestore 和其他模块仍用真实时间校验服务端时间戳。
        .replace('<script type="module">', `$&
            let Date=window.Date;
            window.setPracticeClock=clock=>{Date=clock};
        `)
        .replace(/<link [^>]*fonts\.(googleapis|gstatic)\.com[^>]*>/g,'')
        .replace('https://cdn.jsdelivr.net/npm/chart.js@4','/chart.js')
        .replace(/https:\/\/github.com\/[^"]*KB_United_States[^"]*/g,'/keyboard.png')
        .replaceAll(sdkSource,'/')
        .replace(/const firebaseConfig = \{[\s\S]*?\};/,'const firebaseConfig = '+JSON.stringify({projectId,apiKey:'local-demo-only',appId:'local-browser'})+';')
        .replace(/const CLOUD_FUNCTION_URL = [^;]*;/,"const CLOUD_FUNCTION_URL = '/api';")
        .replace(/const DICTIONARY_API_BASE = [^;]*;/,"const DICTIONARY_API_BASE = '/dictionary';")
        .replace('import { getAuth,','import { connectAuthEmulator, getAuth,')
        .replace('import { initializeFirestore,','import { connectFirestoreEmulator, initializeFirestore,')
        .replace('auth = getAuth(app);', 'connectFirestoreEmulator(db,"'+host+'",'+port+');auth = getAuth(app);connectAuthEmulator(auth,"http://'+authHost+'",{disableWarnings:true});');
    for (const marker of [projectId,'connectAuthEmulator(auth,','connectFirestoreEmulator(db,',"CLOUD_FUNCTION_URL = '/api'"])assert.ok(html.includes(marker),marker);
    assert.doesNotMatch(html,/\.cloudfunctions\.net|\.firebaseapp\.com|\.appspot\.com|\.firebasestorage\.app/);
    // 仅测试副本插入提交前后等待点，正常场景仍使用原 SDK 写入。
    const write='await setDoc(ref(parts[0]),{...record,savedAt:serverTimestamp()});';
    assert.ok(html.includes(write));
    return html.replace(write,`
        if (window.holdPractice) {
            window.holdPractice=false;
            await new Promise(r=>window.resumePractice=r);
        }
        window.observedId=id;
        const fail=window.failPractice;
        window.failPractice=null;
        if (fail==='before') throw Error('模拟拒绝');
        ${write}
        if (fail==='after') throw Error('模拟回执丢失');
    `);
}

const fire=await startFirestore();
let browser,admin;
const errors=[];
try {
    const authHost=await listen(await createApp(projectId));
    process.env.FIREBASE_AUTH_EMULATOR_HOST=authHost;
    const {geminiProxy}=require('./index.js');
    admin=require('firebase-admin/app').getApp();
    assert.equal(admin.options.projectId,projectId);
    const store=require('firebase-admin/firestore').getFirestore(admin);
    const auth=require('firebase-admin/auth').getAuth(admin);
    const routes=new Map([
        ['/',['text/html',localPage(fire.port,authHost)]],
        ['/chart.js',['text/javascript',read('node_modules/chart.js/dist/chart.umd.js')]],
        ['/keyboard.png',['image/png',readFileSync('KB_United_States.svg.png')]]
    ]);
    for(const n of ['firebase-app','firebase-auth','firebase-firestore'])
        routes.set('/'+n+'.js',['text/javascript',sdk(n)]);
    for(const n of ['learning-data.mjs','practice-store.mjs','practice-history.mjs','practice-input.mjs','library-picker.mjs','vocabulary-import.mjs','office-input.mjs','vendor/jszip-3.10.1.min.js'])routes.set('/'+n,['text/javascript',read(n)]);
    // 只替换有道地址，用短静音样本验证浏览器播放、重听和预加载，不向外发送测试词。
    const player=read('pronunciation.mjs').replace('https://dict.youdao.com/dictvoice?', '/audio/youdao?');
    assert(!player.includes('https://dict.youdao.com/'));
    routes.set('/pronunciation.mjs',['text/javascript',player]);
    const wav=Buffer.alloc(4044);
    wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);
    wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);
    wav.writeUInt32LE(8000,24);wav.writeUInt32LE(16000,28);wav.writeUInt16LE(2,32);
    wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
    const appHost=await listen(async(req,res)=>{
        try {
            const path=new URL(req.url,'http://'+host).pathname;
            const asset=routes.get(path);
            if(asset){
                res.setHeader('Content-Type',asset[0]+'; charset=utf-8');
                res.setHeader('Cache-Control','no-store');
                return res.end(asset[1]);
            }
            if(path==='/audio/youdao')return res.writeHead(200,{'Content-Type':'audio/wav','Cache-Control':'no-store','Content-Length':wav.length}).end(wav);
            if(path.startsWith('/dictionary/'))return res.end('[]');
            if (path!=='/api' || req.method!=='POST')return res.writeHead(404).end();
            let body='';
            for await(const chunk of req)body+=chunk;
            req.body=JSON.parse(body);
            req.get=name=>req.headers[name.toLowerCase()];
            res.status=code=>{res.statusCode=code;return res;};
            res.json=obj=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(obj));};
            // 禁止请求付费接口。只有没有第三方调用的分支会进入云函数。
            const {action,data}=req.body;
            if (['syncAccess','syncInvite','syncDevices','syncRevoke','syncLabel','archiveProfile','manageProfile','manageVocabulary','typingScore','dictionary','importVocabulary'].includes(action) ||
                (action==='extractText' && ['text/plain','text/csv'].includes(data.mimeType) && /\.(txt|csv|tsv)$/i.test(data.fileName))) {
                // 词典预取可能在关页后仍执行。云函数的 CORS 回调异步结束，以真实响应为准。
                const {promise,resolve}=Promise.withResolvers();
                pendingProxy.add(promise);
                const done=()=>{pendingProxy.delete(promise);resolve();};
                const send=res.json;
                res.json=obj=>{done();return send(obj);};
                try{return await geminiProxy(req,res);}
                catch(error){done();throw error;}
            }
            await auth.verifyIdToken((req.get('Authorization') || '').replace(/^Bearer /,''));
            if (['exampleSentenceDeepSeek','flashcardData','exampleSentence'].includes(action))return res.json({success:true,data:{word:data.word,englishSentence:'Example',chineseSentence:'例句'}});
            if(action==='extractText' && data.mimeType==='image/png')return res.json({success:true,data:'pear#梨\n[未识别]\nrun'});
            if(action==='translate')return res.json({success:true,data:data.words.filter(w=>w==='run').map(english=>({english,chinese:'跑步'}))});
            if(action==='analyzeStructure')return res.json({success:true,data:{libraryName:'模拟分组',subsets:[
                {name:'动作',indices:[2]}, {name:'物品',indices:[3,1,4]}
            ]}});
            throw Error('未定义的外部服务替身 '+action);
        } catch (e) {
            errors.push(e.message);
            if(!res.headersSent)res.writeHead(500);
            res.end();
        }
    });
    const origin='http://'+appHost;
    const local=new Set([origin,'http://'+authHost,'http://'+host+':'+fire.port]);
    browser=await chromium.launch({channel:process.env.VOCAB_CHANNEL || 'chrome',headless:true});
    console.log('Browser '+browser.version()+' / '+projectId);
    const open=async(viewport,{hasTouch=false,isMobile=false}={})=>{
        const context=await browser.newContext({viewport,hasTouch,isMobile,locale:'zh-CN',serviceWorkers:'block'});
        await context.route('**/*',route=>{
            const url=new URL(route.request().url());
            if (local.has(url.origin))return route.continue();
            errors.push('已阻止非本机请求 '+url.hostname);
            return route.abort();
        });
        const p=await context.newPage();
        p.setDefaultTimeout(7500);
        p.on('pageerror',e=>errors.push(e.message));
        p.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text().slice(0,160))});
        await p.goto(origin);
        return p;
    };
    await exerciseBrowser({open,store,auth});
    assert.deepEqual(errors,[]);
    console.log('PASS 无页面异常，没有站外请求');
} catch(err) {
    if(errors.length) console.error([...new Set(errors)]);
    throw err;
} finally {
    await browser?.close();
    await Promise.all(pendingProxy);
    if(admin)await require('firebase-admin/app').deleteApp(admin);
    for (const server of servers){
        server.closeAllConnections();
        await new Promise(resolve=>server.close(resolve));
    }
    await fire.stop();
}
