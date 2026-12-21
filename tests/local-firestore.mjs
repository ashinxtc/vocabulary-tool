import {readFileSync,existsSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {setTimeout as pause} from 'node:timers/promises';
import assert from 'node:assert/strict';

export const projectId='demo-vocab-local';
export const host='127.0.0.1';

export async function startFirestore(){
    const jar=process.env.VOCAB_TEST_JAR || 'node_modules/.cache/firestore/cloud-firestore-emulator-v1.19.8.jar';
    if (!existsSync(jar)) throw Error('请按 tests/README.md 下载本地 Firestore 模拟器。');
    assert.equal(createHash('sha256').update(readFileSync(jar)).digest('hex'),'9d43599ed6151199e8d604dc87fac51218e49e5f3a48519b1ae560bbe5e3382d');
    const probe=createServer().listen(0,host);
    await once(probe,'listening');
    const {port}=probe.address();
    await new Promise(resolve=>probe.close(resolve));
    process.env.FIRESTORE_EMULATOR_HOST=host+':'+port;
    process.env.GCLOUD_PROJECT=projectId;
    process.env.FIREBASE_CONFIG=JSON.stringify({projectId});
    // 未显式启动本地身份模拟器时也禁止使用真实身份服务。
    process.env.FIREBASE_AUTH_EMULATOR_HOST=host+':'+port;
    for(const key of ['MW_LEARNERS_KEY','DEEPSEEK_API_KEY','GEMINI_API_KEY','VOCAB_GEMINI_MODEL','VOCAB_DEEPSEEK_MODEL','GOOGLE_APPLICATION_CREDENTIALS']) delete process.env[key];
    const server=spawn('java',['-jar',jar,'--host',host,'--port',String(port),'--project_id',projectId,'--single_project_mode','--rules','firestore.rules'],{windowsHide:true});
    let log='';
    for (const stream of [server.stderr,server.stdout]) stream.on('data',chunk=>{log=(log+chunk).slice(-4000)});
    const done=once(server,'exit');
    const stop=async()=>{
        if (server.exitCode===null && server.signalCode===null) server.kill();
        await done;
    };
    try {
        for(let i=0;i<120;i++){
            if(server.exitCode!==null) throw Error(log);
            if(await fetch('http://'+host+':'+port+'/').then(()=>true,()=>false))return {port,stop};
            await pause(250);
        }
        throw Error('Firestore 模拟器启动超时 '+log);
    } catch (error) {
        await stop();
        throw error;
    }
}
