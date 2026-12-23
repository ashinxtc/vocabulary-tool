import {normalizeWordText} from './practice-input.mjs?v=quiz7';

export const wordKey = text => typeof text==='string' ? normalizeWordText(text).toLowerCase() : '';
const meaning = text => typeof text==='string' && text.trim() ? text.trim() : null;

// 首次出现决定顺序。只在同一个单元合并同词，用户给出的释义始终优先。
export function uniqueVocabulary(words, sections=[]) {
    const rows=[], seen=new Map(), duplicates=[], conflicts=new Set();
    for(const [i,word] of words.entries()) {
        const key=wordKey(word?.english);
        if (!key) throw Error('第 '+(i+1)+' 个词缺少英文，请核对。');
        const section=sections[i] ?? null;
        const id=JSON.stringify([wordKey(section),key]);
        const chinese=meaning(word.chinese);
        if (!seen.has(id)) {
            const row={english:normalizeWordText(word.english),chinese,section};
            seen.set(id,row);
            rows.push(row);
        } else {
            const row=seen.get(id);
            duplicates.push(row.english);
            if(!row.chinese) row.chinese=chinese;
            else if(chinese && row.chinese!==chinese) conflicts.add(row.english);
        }
    }
    if(conflicts.size) throw Error('同词有不同释义，请先核对或合并释义。涉及 '+[...conflicts].slice(0,8).join('、'));
    return {rows,duplicates};
}

// 不依赖模型输出的顺序或数量。重复、缺失、无中文、非本次请求的词均不能自动入库。
export async function completeMeanings(rows,translate) {
    const waiting=new Map();
    for(const w of rows)if(!w.chinese)waiting.set(wordKey(w.english),w.english);
    const requests=[...waiting.values()], found=new Map();
    let failure=null;
    for(let i=0;i<requests.length;i+=40){
        const names=requests.slice(i,i+40);
        const expected=new Set(names.map(wordKey));
        let reply;
        try {
            reply=await translate(names);
            if(!Array.isArray(reply))throw Error('翻译结果格式异常');
        } catch(error) {
            failure=error?.message || '翻译服务未响应';
            break;
        }
        for(const item of reply) {
            const key=wordKey(item?.english), value=meaning(item?.chinese);
            if(!expected.has(key))continue;
            const valid=value && /\p{Script=Han}/u.test(value) && value.length<=1000 &&
                !/[\r\n\t]|未识别|未获取|无法翻译|缺少释义/.test(value);
            found.set(key,valid && !found.has(key) ? value : null);
        }
    }
    const words=rows.map(w=>({...w,chinese:w.chinese || found.get(wordKey(w.english)) || null}));
    return {words,missing:words.filter(w=>!w.chinese).map(w=>w.english),failure};
}

export function missingNotice(result) {
    return (result.failure ? result.failure+'。' : '')+result.missing.length+' 个词缺少可靠释义，请补全或重新翻译。涉及 '+result.missing.slice(0,8).join('、');
}

// 编号从 1 开始。生成的分组只能引用已经预览的词，不接受模型改写词义或按数量均分。
export function resolveGroups(rows,proposal) {
    const libraryName=meaning(proposal?.libraryName);
    if (!libraryName || !Array.isArray(proposal.subsets) || !proposal.subsets.length)
        throw Error('未获取有效分组，请重试或手动导入。');
    const names=new Set(), taken=new Set();
    const subsets=proposal.subsets.map(group=>{
        const name=meaning(group?.name);
        if(!name || names.has(wordKey(name)) || !Array.isArray(group.indices) || !group.indices.length)
            throw Error('分组名称重复、为空或缺少单词编号，请重新分组。');
        names.add(wordKey(name));
        const words=group.indices.map(index=>{
            if(!Number.isInteger(index) || index<1 || index>rows.length || taken.has(index))
                throw Error('分组中有重复或越界的单词编号，已暂停创建。');
            taken.add(index);
            const {english,chinese}=rows[index-1];
            if(!chinese)throw Error('词义未补全，已暂停创建。');
            return {english,chinese};
        });
        return {name,words};
    });
    const missing=rows.flatMap((w,i)=>taken.has(i+1) ? [] : [w.english]);
    if(missing.length)throw Error('分组缺少 '+missing.length+' 个词，已暂停创建。涉及 '+missing.slice(0,8).join('、'));
    return {libraryName,subsets};
}

export function sourceGroups(rows,headings,libraryName) {
    if(!headings.length)return null;
    const groups=new Map();
    for (const {name} of headings)groups.set(name,[]);
    rows.forEach((row,i)=>{
        if(!groups.has(row.section))throw Error('有单词位于第一个单元标题之前，请补上标题。');
        groups.get(row.section).push(i+1);
    });
    return resolveGroups(rows,{libraryName,subsets:[...groups].map(([name,indices])=>({name,indices}))});
}

export function optionWords(items,answer) {
    const seen=new Set([wordKey(answer)]);
    const options=[];
    for(const item of Array.isArray(items)?items:[]) {
        const key=wordKey(item);
        if(!key || key.length>300 || !/[a-z]/.test(key) || /[\r\n\t<>]|\p{Script=Han}/u.test(item) || seen.has(key))continue;
        seen.add(key);
        options.push(item.trim());
        if(options.length===3)break;
    }
    return options;
}

export function checkedSentences(source,reply) {
    const pending=new Map();
    const invalid=()=>{throw Error('返回的填空题缺词、重复或选项异常，请重新生成。');};
    if(!Array.isArray(reply) || source.length!==reply.length)invalid();
    for(const row of reply) {
        const key=wordKey(row?.word);
        if(!key || pending.has(key))invalid();
        pending.set(key,row);
    }
    return source.map(w=>{
        const key=wordKey(w.english), row=pending.get(key);
        pending.delete(key);
        const sentence=meaning(row?.sentence);
        const distractors=optionWords(row?.distractors,w.english);
        if(!sentence || sentence.match(/_{2,}/g)?.length!==1 || distractors.length!==3)invalid();
        return {word:w.english,chinese:w.chinese||meaning(row.chinese),sentence,distractors};
    });
}

// 只为缺失或不可信的选项调用备用模型。最后用已知双语词兜底，保证每题只有一个正确答案。
export async function prepareOptions(words,primary,backup,translate) {
    const known=new Map(words.map(w=>[wordKey(w.english),w.chinese || null]));
    const targets=words.map(w=>w.english);
    const generated=new Map();
    const needed=words.filter(w=>{
        const cached=w.mcOptions;
        return !Array.isArray(cached) || cached.length!==4 ||
            !cached.some(o=>wordKey(o?.english)===wordKey(w.english)) ||
            optionWords(cached.map(o=>o?.english),w.english).length!==3;
    });
    for(let i=0;i<needed.length;i+=20) {
        const batch=needed.slice(i,i+20);
        for(const provider of [primary,backup]) {
            const pending=batch.filter(w=>!generated.has(wordKey(w.english)));
            if(!pending.length)break;
            let reply;
            try {reply=await provider(pending,targets);}
            catch {continue;}
            if(!Array.isArray(reply))continue;
            const results=new Map();
            for(const row of reply) {
                const key=wordKey(row?.original_word ?? row?.originalWord ?? row?.word);
                results.set(key,results.has(key)?null:row?.distractors);
            }
            for(const w of pending) {
                const key=wordKey(w.english);
                const options=optionWords(results.get(key),key);
                if(options.length===3)generated.set(key,options);
            }
        }
    }
    const local=[['garden','花园'],['river','河流'],['winter','冬天'],['cloud','云'],['pencil','铅笔'],['light','光']];
    for(const [en,zh] of local)if(!known.has(en))known.set(en,zh);
    const unknown=[...generated.values()].flat().filter(en=>!known.has(wordKey(en)));
    const translations=await completeMeanings(unknown.map(english=>({english,chinese:null})),translate);
    for(const w of translations.words)known.set(wordKey(w.english),w.chinese);
    for(const w of needed) {
        const options=generated.get(wordKey(w.english)) ||
            optionWords([...targets,...local.map(([en])=>en)],w.english);
        w.mcOptions=[{english:w.english,chinese:w.chinese||null},...options.map(english=>({
            english,chinese:known.get(wordKey(english))??null
        }))];
    }
}
