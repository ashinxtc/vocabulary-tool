import {timeMs} from './learning-data.mjs';
import {normalizeWordText} from './practice-input.mjs';

// 预留逐词字段和拼写、听写的实际作答模式。每项包含字段名、类型和映射开销，
// 每份文档另留路径、汇总、时间戳和分段元数据的空间。
const utf8 = new TextEncoder();
const partLimit = 480 * 1024, writeLimit = 5 * 1024 * 1024, overhead = 8192;
function sizeOf(w) {
    let english = utf8.encode(w?.english ?? '').length;
    let choices = 0;
    if (Array.isArray(w?.accepted) && w.accepted.length > 1) {
        // 答对时 english 会换成实际命中的候选词。开场按最长答案预留，分段时沿用同一预算。
        choices = 32;
        for (const answer of w.accepted) {
            const bytes = utf8.encode(answer).length;
            choices += 16 + bytes;
            english = Math.max(english, bytes);
        }
    }
    return 160 + english + utf8.encode(w?.chinese ?? '').length + choices;
}
const tooLarge = '本次练习内容过长，请减少每词遍数或分组选词后开始。原词表已保留。';

// 预检与保存使用相同预算。超出一次原子提交的范围时在开练前提示，绝不截断。
export function checkPracticeSize(words, repetitions = 1) {
    if (!Number.isSafeInteger(repetitions) || repetitions < 1) throw Error(tooLarge);
    let bytes = 0;
    for (const w of words) {
        const size = sizeOf(w);
        if (size + overhead > partLimit) throw Error(tooLarge);
        bytes += repetitions * size;
        if (bytes > writeLimit) throw Error(tooLarge);
    }
}

const partId = (id,n) => n === 0 ? id : id + '_part_' + n;
export function splitPractice(id,record) {
    const {sessionWords,...fields} = record;
    checkPracticeSize(sessionWords);
    const groups = [[]];
    let bytes = overhead;
    for (const answer of sessionWords) {
        const size = sizeOf(answer);
        if (bytes + size > partLimit) {
            groups.push([]);
            bytes = overhead;
        }
        groups.at(-1).push(answer);
        bytes += size;
    }
    if (groups.length === 1) return [{id,data:record}];
    return groups.map((rows,index)=>({
        id:partId(id,index),
        data:{...fields, sessionWords:rows, sessionPart:{id,index,count:groups.length}}
    }));
}

// 只读转换。旧文档保持原样。缓存不完整时整场暂缓统计，调用方须提示或暂停合并。
export function joinPractice(rows) {
    const sessions = [], byId = new Map(), incomplete = [];
    for (const row of rows) {
        if (!row.sessionPart) { sessions.push(row); continue; }
        const {id} = row.sessionPart;
        if (!byId.has(id)) byId.set(id,[]);
        byId.get(id).push(row);
    }
    for (const [id,group] of byId) {
        group.sort((a,b)=>a.sessionPart.index-b.sessionPart.index);
        const {sessionPart,...first} = group[0];
        const ok = typeof id==='string' && group.length===sessionPart.count &&
            group.every((s,i)=>s.sessionPart.index===i && s.sessionPart.count===group.length &&
                s.id===partId(id,i) && Array.isArray(s.sessionWords) && sameHeader(first,s));
        const answers = ok ? group.flatMap(s=>s.sessionWords) : [];
        if (!ok || answers.length!==first.totalWords ||
            answers.filter(w=>w?.wasCorrect===true).length!==first.score) {
            incomplete.push(id ?? null);
            continue;
        }
        sessions.push({...first,sessionWords:answers});
    }
    return {sessions,incomplete};
}

function sameHeader(a,b) {
    return ['userId','profileId','profileName','practiceMode','source','mode','totalWords','score',
        'accuracy','countsForAccuracy','totalDurationSeconds'].every(k=>a[k]===b[k]) &&
        ['startTime','endTime'].every(k=>timeMs(a[k])===timeMs(b[k]));
}

// 丢失写入回执时，只有同一 ID、同一归属、逐项内容全部匹配才算已保存。
export function samePractice(a,b) {
    return !!a && !!b && sameHeader(a,b) && Array.isArray(b.sessionWords) &&
        a.sessionWords.length===b.sessionWords.length &&
        a.sessionWords.every((w,i)=>{
            const other=b.sessionWords[i];
            if (!other || !['english','chinese','wasCorrect','timeTakenSeconds','answerMode']
                .every(k=>w[k]===other[k])) return false;
            if (w.accepted===undefined && other.accepted===undefined) return true;
            return Array.isArray(w.accepted) && Array.isArray(other.accepted) &&
                w.accepted.length===other.accepted.length && w.accepted.every((v,j)=>v===other.accepted[j]);
        });
}

// 独立的待存区，不修改 Firestore 缓存。只按当前身份、空间和档案读取。
// 等事务完成再报告成功，存储不可用时调用者保留本页副本并明确提示。
export async function pendingStorage(factory,operation,owner,entry) {
    if (!factory) throw Error('本机存储不可用');
    const db = await new Promise((resolve,reject)=>{
        const req = factory.open('vocabulary-pending-practice',1);
        req.onupgradeneeded = ()=>{
            const store = req.result.createObjectStore('pending',{keyPath:'id'});
            store.createIndex('owner',['owner.userId','owner.path','owner.profileId']);
        };
        req.onsuccess = ()=>resolve(req.result);
        req.onerror = ()=>reject(req.error);
    });
    try {
        return await new Promise((resolve,reject)=>{
            const tx = db.transaction('pending',['list','count','owners'].includes(operation)?'readonly':'readwrite');
            const store = tx.objectStore('pending');
            let req;
            const owners=[];
            if (operation==='owners') {
                // 只遍历当前身份的索引键。切回原档案之前不加载其他档案的题目或答案。
                const prefix=[owner.userId];
                req=store.index('owner').openKeyCursor(IDBKeyRange.bound(prefix,[...prefix,[]]));
                req.onsuccess=()=>{
                    const cursor=req.result;
                    if(!cursor)return;
                    const [userId,path,profileId]=cursor.key;
                    owners.push({id:cursor.primaryKey,userId,path,profileId});
                    cursor.continue();
                };
            } else if (operation==='count') {
                const prefix = [owner.userId,owner.path];
                req = store.index('owner').count(IDBKeyRange.bound(prefix,[...prefix,[]]));
            } else if (operation==='list') {
                req = store.index('owner').getAll([owner.userId,owner.path,owner.profileId]);
            } else if (operation==='put') req = store.put(entry);
            else if (operation==='delete') req = store.delete(entry.id);
            else throw Error('无效的待存操作');
            tx.oncomplete = ()=>resolve(operation==='owners'?owners:req.result);
            tx.onabort = ()=>reject(tx.error);
        });
    } finally { db.close(); }
}

// 未结算的草稿独立于待存队列。旧页面仍可使用原版本的 pending 库。
// 题面只在开场写一次。逐题写入答案或翻过的卡片，键入时只更新游标与进度摘要。
export function openDraftStore(factory) {
    return new Promise((resolve,reject)=>{
        if(!factory)throw Error('本机存储不可用');
        const req=factory.open('vocabulary-practice-drafts',1);
        req.onupgradeneeded=()=>{
            const meta=req.result.createObjectStore('summaries',{keyPath:'id'});
            meta.createIndex('owner',['owner.userId','owner.path','owner.profileId']);
            req.result.createObjectStore('papers');
            req.result.createObjectStore('steps');
        };
        req.onerror=()=>reject(req.error);
        req.onsuccess=()=>resolve(draftStore(req.result));
    });
}

function draftStore(db){
    const range=id=>IDBKeyRange.bound([id],[id,[]]);
    function transaction(mode,stores,run){
        return new Promise((resolve,reject)=>{
            const tx=db.transaction(stores,mode);
            tx.onabort=()=>reject(tx.error || Error('草稿事务未完成'));
            try{
                const result=run(...stores.map(name=>tx.objectStore(name)));
                tx.oncomplete=()=>resolve(result?.());
            }catch(e){tx.abort();reject(e);}
        });
    }
    const all=['summaries','papers','steps'];
    return {
        list:owner=>transaction('readonly',['summaries'],meta=>{
            const query=meta.index('owner').getAll([owner.userId,owner.path,owner.profileId]);
            return ()=>query.result;
        }),
        read:id=>transaction('readonly',all,(meta,papers,steps)=>{
            const m=meta.get(id),p=papers.get(id),s=steps.getAll(range(id));
            return ()=>({summary:m.result??null,paper:p.result??null,steps:s.result});
        }),
        save:(summary,cursor,updates=[],paper=null)=>transaction('readwrite',all,(meta,papers,steps)=>{
            const {id}=summary;
            if(paper)papers.add(paper,id);
            meta.put(summary);
            steps.put(cursor,[id,-1]);
            for(const step of updates)steps.put(step,[id,step.index]);
        }),
        remove:id=>transaction('readwrite',all,(meta,papers,steps)=>{
            meta.delete(id);
            papers.delete(id);
            steps.delete(range(id));
        }),
        close:()=>db.close()
    };
}

// 跨标签页互斥。只有持有该场次锁的页面才能继续、结算或放弃。浏览器关闭页面时会释放锁。
export function claimPracticeDraft(locks,id){
    return new Promise((resolve,reject)=>{
        locks.request('vocab-practice:'+id,{ifAvailable:true},lock=>{
            if(!lock){resolve(null);return;}
            return new Promise(release=>resolve(release));
        }).catch(reject);
    });
}

const draftWord=text=>normalizeWordText(text).toLowerCase();
const validText=value=>typeof value==='string' && !!value.trim();
const duration=value=>Number.isFinite(value) && value>=0;
export const sameDraftOwner=(a,b)=>['userId','path','profileId'].every(k=>validText(a?.[k]) && a[k]===b?.[k]);
export const validDraftId=id=>typeof id==='string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);

// 不根据昵称猜测档案。题面、游标或作答缺失时停止恢复，原件留在本机。
export function decodePracticeDraft({summary:s,paper:p,steps},owner,id){
    const check=ok=>{if(!ok)throw Error('未能核对练习进度，已保留本机草稿。');};
    check(validDraftId(id) && s?.id===id && p?.id===id && sameDraftOwner(s.owner,owner) &&
        sameDraftOwner(p.owner,owner) && validText(p.owner.profileName) && s.kind===p.kind);
    const {kind,questions,details}=p;
    const cards=kind==='cards', sheet=kind==='worksheet', choice=kind==='mcq' || kind==='sentence';
    check((cards || sheet || choice || kind==='quiz') && validText(details?.practiceMode));
    check(details.source==null || typeof details.source==='string');
    const mode=details.mode;
    if(sheet)check(mode==='spelling' && details.practiceMode==='看中文写单词试卷' &&
        ['library','custom','wrong'].includes(details.source) && validText(p.title) && p.title.length<=40);
    else if(kind==='sentence')check(mode==='sentence-blank');
    else if(kind==='mcq')check(mode==null || mode==='mcq');
    else if(cards)check((mode==null || mode==='flashcard') && ['单词卡预习','单词卡复习'].includes(details.practiceMode));
    else check(mode==null || (p.typing?mode==='typing-words':['dictation','spelling'].includes(mode)));
    if(!cards)check(!['单词卡预习','单词卡复习','标记熟记'].includes(details.practiceMode));
    if(kind!=='quiz')check(p.typing===false);
    if(!p.typing)check(p.repetitions===1);
    check(Array.isArray(questions) && questions.length===s.total && Number.isSafeInteger(s.index) &&
        s.index>=0 && s.index<s.total && Number.isSafeInteger(s.answered) &&
        (sheet?s.answered>=0 && s.answered<=s.total:cards?s.answered===0:s.answered===s.index || s.answered===s.index+1));
    check(Number.isSafeInteger(p.startedAt) && duration(p.startedAt) && p.startedAt<=Date.now() &&
        Number.isSafeInteger(p.repetitions) && p.repetitions>0 && typeof p.typing==='boolean');
    check(Array.isArray(steps) && steps.length>0);
    const [cursor,...results]=steps;
    check(cursor?.index===s.index && cursor.revision===s.revision && Number.isSafeInteger(s.revision) && s.revision>0 &&
        duration(cursor.elapsed) && duration(cursor.questionMs) && typeof cursor.input==='string' &&
        typeof cursor.listening==='boolean' && typeof cursor.correcting==='boolean');
    const items=questions.map(q=>{
        check(validText(q?.english) && (q.chinese===null || typeof q.chinese==='string'));
        const item={english:q.english,chinese:q.chinese,wasCorrect:null,timeTakenSeconds:null};
        if(sheet){
            check(validText(q.chinese) && Array.isArray(q.accepted) && q.accepted[0]===q.english &&
                q.accepted.every(validText) && new Set(q.accepted.map(draftWord)).size===q.accepted.length);
            item.accepted=[...q.accepted];
            item.response='';
        }
        if(choice){
            if(kind==='mcq'){
                check(Array.isArray(q.mcOptions) && q.mcOptions.every(o=>validText(o?.english) &&
                    (o.chinese==null || typeof o.chinese==='string')));
                item.mcOptions=q.mcOptions;
            }else{
                check(validText(q.sentence) && Array.isArray(q.options) && q.options.every(validText));
                Object.assign(item,{word:q.english,sentence:q.sentence,options:q.options});
            }
            const labels=item.options ?? item.mcOptions.map(o=>o.english);
            check(labels.length===4 && new Set(labels.map(draftWord)).size===4 && labels.map(draftWord).includes(draftWord(item.english)));
        }
        return item;
    });
    checkPracticeSize(items);
    let score=0,combo=0,best=0;
    // 试卷可以跳题、清空和重填。只恢复输入，交卷前所有题目均未判分。
    if(sheet){
        const touched=new Set();
        for(const step of results){
            check(Number.isSafeInteger(step?.index) && step.index>=0 && step.index<s.total &&
                !touched.has(step.index) && typeof step.response==='string' && step.wasCorrect==null);
            touched.add(step.index);
            items[step.index].response=step.response;
        }
        check(!cursor.correcting && items.filter(w=>w.response.trim()).length===s.answered);
        return {summary:s,paper:p,items,cursor,score,combo,best};
    }
    if(!cards)check(results.length===s.answered);
    for(const [i,step] of results.entries()){
        check(Number.isSafeInteger(step?.index) && step.index>=0 && step.index<items.length);
        const item=items[step.index];
        if(cards){
            check(step.card?.word===item.english && !item.flashcardData);
            item.flashcardData=step.card;
            continue;
        }
        check(step.index===i && typeof step.wasCorrect==='boolean' && duration(step.timeTakenSeconds));
        if(choice){
            const labels=item.options ?? item.mcOptions.map(o=>o.english);
            check(labels.includes(step.selected) && (draftWord(step.selected)===draftWord(item.english))===step.wasCorrect);
            item.selected=step.selected;
        }else if(!p.typing){
            check(['spelling','dictation'].includes(step.answerMode));
            item.answerMode=step.answerMode;
        }
        item.wasCorrect=step.wasCorrect;
        item.timeTakenSeconds=step.timeTakenSeconds;
        if(item.wasCorrect){score++;best=Math.max(best,++combo);}else combo=0;
    }
    if(cursor.correcting)check(kind==='quiz' && items[s.index].wasCorrect===false);
    return {summary:s,paper:p,items,cursor,score,combo,best};
}
