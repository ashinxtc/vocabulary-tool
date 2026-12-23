// 字符归一化：把从 Word/网页复制粘贴时常混入的"智能标点"统一为键盘标准字符。
// 解决 that's enough（弯引号 U+2019）等单词判错的问题。存储和比较统一走这里。
const normalizeWordCharacters = (str) => {
    if (str == null) return '';
    return String(str)
        // 各种单引号/撇号变体 → 直引号 '
        .replace(/[‘’‚‛′‵´`]/g, "'")
        // 各种双引号变体 → 直双引号 "
        .replace(/[“”„‟″‶〃]/g, '"')
        // 各种连字符/破折号变体 → 标准连字符 -
        .replace(/[‐‑‒–—―−﹘﹣－]/g, '-')
        // 省略号 → 三个点
        .replace(/…/g, '...')
        // 全角空格 / 不间断空格 → 普通空格
        .replace(/[ 　  ]/g, ' ')
        // 零宽字符（复制时常见的隐形字符）→ 删除
        .replace(/[​‌‍﻿]/g, '');
};

export const normalizeWordText = str => normalizeWordCharacters(str).replace(/\s+/g,' ').trim();

// 题面和错题里的候选列表以原词开头。旧记录没有候选时，不从别的题目猜答案。
export function validAnswerList(english, answers) {
    if (!Array.isArray(answers) || !answers.length || answers[0]!==english) return false;
    const keys=new Set();
    for (const answer of answers) {
        const key=typeof answer==='string' && normalizeWordText(answer).toLowerCase();
        if (!key || keys.has(key)) return false;
        keys.add(key);
    }
    return true;
}

// 只在练习副本中拆掉词尾明确的中文词性，保留英文括号和原词库文本。
const posLabel=/^(?:名词|动词|及物动词|不及物动词|助动词|情态动词|系动词|形容词|副词|代词|介词|连词|冠词|数词|感叹词|叹词|可数名词|不可数名词|专有名词)$/;
export function practiceEnglish(value) {
    if (typeof value!=='string' || !value.trim()) return null;
    if (!han.test(value)) return value;
    const match=value.trim().match(/^(.+?)\s*(?:（([^（）]+)）|\(([^()]+)\)|【([^【】]+)】)$/u);
    if (!match || han.test(match[1]) || !/[a-z]/i.test(match[1])) return null;
    const labels=(match[2]??match[3]??match[4]).split(/[、,，/／;；]/);
    return labels.every(label=>posLabel.test(label.trim())) ? match[1].trim() : null;
}

// 只用于学习视图和组题。词库、历史原件和草稿仍按原字段保存与比对。
export const learningWordKey = value => normalizeWordText(practiceEnglish(value) ?? value).toLowerCase();
export const learningMeaning = value => typeof value==='string' ? value.trim().replace(/\s+/g,' ') || null : null;
export const learningQuestionKey = word => JSON.stringify([learningWordKey(word.english),learningMeaning(word.chinese)]);

export function practiceQuestion(word) {
    const english=practiceEnglish(word.english);
    if (!english) return null;
    if (!word.accepted) return {...word,english};
    if (!validAnswerList(word.english,word.accepted)) return null;
    const unique=new Map();
    for (const raw of word.accepted) {
        const answer=practiceEnglish(raw);
        if (!answer) return null;
        const key=normalizeWordText(answer).toLowerCase();
        if (!unique.has(key)) unique.set(key,answer);
    }
    return {...word,english,accepted:[...unique.values()]};
}

// 只接受题目明确给出的完整候选。正确记录的 english 可能是实际命中的第二个答案。
export function spellingGroup(word) {
    const answers=word.accepted, chinese=learningMeaning(word.chinese);
    if (!chinese || !Array.isArray(answers) || answers.length<2 || !answers.includes(word.english)) return null;
    const question=practiceQuestion({english:word.wasCorrect===true ? answers[0] : word.english,accepted:answers});
    if (!question || question.accepted.length<2) return null;
    const key=JSON.stringify([normalizeWordText(chinese),question.accepted.map(learningWordKey).sort()]);
    return {key,answers:question.accepted};
}

// 只用于组建新的拼写练习。保留首题的词头、候选顺序和原始题面。
export function uniqueSpellingQuestions(words, answered=null) {
    const seen=new Set();
    return words.filter(word=>{
        const group=spellingGroup(word);
        if (!group) return true;
        if (seen.has(group.key) || answered?.has(group.key)) return false;
        seen.add(group.key);
        return true;
    });
}

// 只用于判分前的题面。按完整英文词或短语遮盖，避免把 cat 当成 catalog 的一部分。
export function questionMeaning(word) {
    let prompt=normalizeWordText(word.chinese);
    const answers=validAnswerList(word.english,word.accepted) ? [...word.accepted] : [word.english];
    for (const answer of answers.map(normalizeWordText).filter(Boolean).sort((a,b)=>b.length-a.length)) {
        const escaped=answer.replace(/[.*+?^$()|[\]\\]/g,'\\$&');
        prompt=prompt.replace(new RegExp('(?<![a-z])'+escaped+'(?![a-z])','gi'),'____');
    }
    return prompt;
}

// 跟打时单独保留刚打出的空格，否则短语无法逐字对齐。所有位置按字符计，不含音节点。
export function typingProgress(target, raw) {
    const input = Array.from(normalizeWordCharacters(raw).replace(/\s/g,' '));
    const mismatch = input.findIndex((ch,i)=>ch.toLowerCase() !== target[i]?.toLowerCase());
    if (mismatch !== -1) {
        const ime = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3001-\u303f\uff01-\uff60]/u.test(input[mismatch]);
        return {count:mismatch, state:ime?'ime':'wrong'};
    }
    return {count:input.length, state:target.length && input.length===target.length?'complete':'partial'};
}

// 同一个词每遍只增加遮挡，重试、刷新不改变位置。保留各段首字母、空格和标点。
export function typingMask(target, pass, repetitions) {
    if (pass<=1 || repetitions<=1) return new Set();
    const vowels=[], others=[];
    let initial=true;
    target.forEach((ch,i)=>{
        if (/\p{L}/u.test(ch)) {
            if (!initial) (/[aeiou]/i.test(ch)?vowels:others).push(i);
            initial=false;
        } else if (ch===' ' || ch==='-') initial=true;
    });
    const order=vowels.concat(others.reverse());
    const size=Math.ceil(order.length*(pass-1)/(repetitions-1));
    return new Set(order.slice(0,size));
}

// 只计“目标字母 + 误按字母”的次数，不存输入顺序。非字母按键只保留类别。
function restoreMistakes(saved,bad) {
    const missing={pairs:{},other:0,unknown:bad};
    if (!saved?.pairs || typeof saved.pairs!=='object' || Array.isArray(saved.pairs) ||
        ![saved.other,saved.unknown].every(n=>Number.isSafeInteger(n) && n>=0)) return missing;
    let total=saved.other+saved.unknown;
    const pairs={};
    for (const [key,n] of Object.entries(saved.pairs)) {
        if (!/^[a-z][a-z-]$/.test(key) || key[0]===key[1] || !Number.isSafeInteger(n) || n<=0) return missing;
        pairs[key]=n;
        total+=n;
    }
    return total===bad ? {pairs,other:saved.other,unknown:saved.unknown} : missing;
}

// 只在本机草稿里存汇总量。旧草稿没有击键数据，继续时单独注明统计起点。
export function typingCounters(progressive, saved, answered=0) {
    const resumed=saved!==undefined;
    if (saved && ['good','bad','clean','finished'].every(k=>Number.isSafeInteger(saved[k]) && saved[k]>=0) &&
        saved.clean<=saved.finished && saved.finished<=answered &&
        Number.isFinite(saved.elapsed) && saved.elapsed>=0 &&
        ['progressive','partial','missed'].every(k=>typeof saved[k]==='boolean')) {
        const {good,bad,clean,finished,elapsed,progressive,partial,missed}=saved;
        return {good,bad,clean,finished,elapsed,progressive,partial,missed,...restoreMistakes(saved,bad)};
    }
    return {good:0,bad:0,clean:0,finished:0,elapsed:0,progressive:!resumed && progressive,
        partial:resumed,missed:false,pairs:{},other:0,unknown:0};
}

// 按本次提交新增的有效字符计，退格和重复的输入事件不重复计算前缀。
export function countTyping(stats, previousCount, {count,state}, target, raw) {
    if (state==='ime') return;
    stats.good+=Math.max(0,count-previousCount);
    if (state==='wrong') {
        stats.bad++;
        stats.missed=true;
        if (!target || typeof raw!=='string') stats.unknown++;
        else if (!/^[A-Za-z]$/.test(target[count]??'')) stats.other++;
        else {
            const actual=Array.from(normalizeWordCharacters(raw))[count];
            const pair=target[count].toLowerCase()+(/^[A-Za-z]$/.test(actual??'') ? actual.toLowerCase() : '-');
            stats.pairs[pair]=(stats.pairs[pair]??0)+1;
        }
    } else if (state==='complete') {
        stats.finished++;
        if (!stats.missed) stats.clean++;
        stats.missed=false;
    }
}

export function typingMistakes(stats) {
    const grouped=new Map();
    for (const [pair,n] of Object.entries(stats.pairs)) {
        const [key,actual]=pair;
        if (!grouped.has(key)) grouped.set(key,{key,count:0,hits:[]});
        const row=grouped.get(key);
        row.count+=n;
        row.hits.push({key:actual,count:n});
    }
    const byFrequency=(a,b)=>b.count-a.count || a.key.localeCompare(b.key);
    for (const row of grouped.values()) row.hits.sort(byFrequency);
    return [...grouped.values()].sort(byFrequency);
}

// 先对比最常混淆的两键，再换序巩固。没有误按字母时只练目标键。
export function typingDrill(rows) {
    const first=[], second=[];
    for (const {key,hits} of rows) {
        const other=hits.find(hit=>hit.key!=='-')?.key;
        if (other) {
            first.push(key,other,key);
            second.push(other,key,key);
        } else {
            first.push(key,key);
            second.push(key,key);
        }
    }
    return first.concat(second);
}

export function typingMetrics({elapsed,good,bad,clean,finished}) {
    const seconds=Math.floor(elapsed/1000);
    return {
        clock:[Math.floor(seconds/60),seconds%60].map(n=>String(n).padStart(2,'0')).join(':'),
        wpm:elapsed>=1000 && good+bad ? Math.round(good*60000/(5*elapsed)) : null,
        accuracy:good+bad ? 100*good/(good+bad) : null,
        clean:finished ? clean+'/'+finished : null
    };
}

// 通常显示整数。接近满分时保留一位小数，极少的失误也不能显示为满分。
export function typingAccuracyText(accuracy,bad) {
    if (accuracy===null) return null;
    if (bad>0 && accuracy>=99.5) return accuracy>=99.95 ? '<100%' : accuracy.toFixed(1)+'%';
    return Math.round(accuracy)+'%';
}

// 只传递结算过的词义对，去掉遍次、耗时、得分和上一场的其他状态。
export function typingFollowupWords(answers) {
    return uniqueTypingWords(answers.filter(word=>typeof word.wasCorrect==='boolean'));
}

// 错题选词与跟打后的默写、出卷采用相同的英文和释义组合，保留首次出现的顺序。
export function uniqueTypingWords(rows) {
    const unique=new Map();
    for (const word of rows) {
        const english=normalizeWordText(practiceEnglish(word.english)??word.english);
        if (!english) continue;
        const chinese=learningMeaning(word.chinese);
        const key=learningQuestionKey({english,chinese});
        if (!unique.has(key)) unique.set(key,{english,chinese});
    }
    return [...unique.values()];
}

// 仅在音节与原词逐字相符时标示分界。原词中的真实连字符和空格仍占一个键位。
export function typingSyllableStarts(target, syllables) {
    const starts = [];
    let i = 0;
    for (const ch of normalizeWordText(syllables)) {
        if (ch.toLowerCase() === target[i]?.toLowerCase()) {
            i++;
        } else if (/[-*·•]/.test(ch)) {
            if (target[i] === ' ' || target[i] === '-') i++;
            else if (i && i < target.length) starts.push(i);
        } else return [];
    }
    return i === target.length ? starts : [];
}

// 保留英语短语内的空格。普通逗号仅在词义为中文或明确标注了列头时分隔。
const han = /\p{Script=Han}/u;
const isHeader = (left,right) => /^(?:英文|英语|单词|英文单词|word|english|term)$/i.test(left) &&
    /^(?:中文|释义|中文释义|意思|翻译|chinese|meaning|translation|definition)$/i.test(right);

function splitRow(line) {
    if (line.includes('\t')) return line.split('\t').map(cell=>cell.trim());
    const hash = line.indexOf('#');
    if (hash >= 0) return [line.slice(0,hash).trim(),line.slice(hash+1).trim()];
    const csv = line.match(/^(?:"((?:[^"]|"")*)"|([^,，"]+))\s*[,，]\s*(.*)$/);
    if (csv) {
        const left = (csv[1] ?? csv[2]).replaceAll('""','"').trim();
        const right = csv[3].trim();
        const quoted = right.match(/^"((?:[^"]|"")*)"$/);
        if (!quoted && (right.startsWith('"') || right.includes(',') ||
            (right.includes('，') && isHeader(left,right.split('，')[0].trim())))) return [];
        const meaning = (quoted ? quoted[1].replaceAll('""','"') : right).trim();
        if (isHeader(left,meaning) || (!han.test(left) && (han.test(meaning) || meaning===''))) return [left,meaning];
    }
    const pos = line.match(/^(.+?)\s+(?:n|v|adj|adv|pron|prep|art|vt|vi|conj|interj|num|abbr|modal)\.\s*(.*\p{Script=Han}.*)$/iu);
    if (pos) return [pos[1].trim(),pos[2].trim()];
    const pair = line.match(/^(.+?) +(?=[（(【「“]?\p{Script=Han})(.+)$/u);
    return pair ? [pair[1].trim(),pair[2].trim()] : [line,null];
}

export function parseVocabularyText(text, existingEnglish = null) {
    const words = [], issues = [], sections = [], headings = [];
    let headerLine = null, section = null, firstInSection = true;
    const rows = String(text ?? '').replace(/^\uFEFF/,'').split(/\r\n?|\n/);
    rows.forEach((raw,i)=>{
        if (!raw.trim()) return;
        // 管理页的原有词头可能带中文注释或特殊标点。只为本单元已存的原文保留旧格式。
        const separator=raw.indexOf('#');
        if(existingEnglish && separator>0 && existingEnglish.has(raw.slice(0,separator)) && raw.slice(separator+1).trim()){
            words.push({english:raw.slice(0,separator),chinese:raw.slice(separator+1).trim()});
            sections.push(section);
            firstInSection=false;
            return;
        }
        let line = raw.replace(/[　 ]/g,' ').replace(/^ +| +$/g,'');
        if (/^\x60\x60\x60(?:text|txt|csv|tsv|markdown)?$/i.test(line)) return;
        if (line.startsWith('|') && line.endsWith('|')) {
            const cols=line.slice(1,-1).split('|').map(x=>x.trim());
            if(cols.length===2 && cols.every(x=>/^:?-{2,}:?$/.test(x)))return;
            line=cols.join('\t');
        }
        const issue = reason => issues.push({line:i+1,text:raw,reason});
        if (line.includes('\uFFFD')) return issue('编码异常，请保存为 UTF-8');
        if (/\[未识别\]|【未识别】/.test(line))return issue('有未识别的文字，请对照原文补全');
        const title = line.match(/^##\s+(.+)$/)?.[1] ??
            (/^(?:(?:unit|lesson|module|chapter)\s*\d+[a-z]?|第[一二三四五六七八九十百\d]+(?:单元|课|章))(?:[ ：:.-]+[^#\t]*)?$/i.test(line) ? line : null);
        if (title) {
            section=title.trim();
            headings.push({line:i+1,name:section});
            firstInSection=true;
            return;
        }
        line=line.replace(/^(?:[-*•]|\d{1,4}[.)、])\s+(?=[a-z])/i,'');
        const cells = splitRow(line);
        const english = normalizeWordText(cells[0]);
        const chinese = cells[1] ?? null;
        if (cells.length !== 2) return issue('请使用英文、中文两列');
        if (firstInSection && isHeader(english,chinese)) {
            headerLine ??= i+1;
            firstInSection = false;
            return;
        }
        if (!english || han.test(english)) return issue('请先写英文，用空格、制表符或 # 分隔中文');
        if (chinese === '') return issue('请补全释义，或仅保留英文');
        if (!/[a-z]/i.test(english)) return issue('英文列未识别出字母');
        firstInSection = false;
        words.push({english,chinese});
        sections.push(section);
    });
    return {words,issues,headerLine,sections,headings};
}

export function unsupportedFileReason(file) {
    if (!file) return null;
    if (file.size > 10*1024*1024) return '文件超过 10 MB，请拆分后读取。';
    if (/\.(?:xls|xlsm|xlsb)$/i.test(file.name)) {
        return '旧版或含宏的 Excel 请另存为 XLSX，也可复制英文和中文两列或另存为 CSV。';
    }
    if (/\.doc$/i.test(file.name)) return '旧版 Word 请先另存为 DOCX 或 PDF。';
    if (/^image\/(?:jpeg|png|webp|gif|heic|heif)$/i.test(file.type) || /\.(?:txt|csv|tsv|docx|xlsx|pdf|png|jpe?g|gif|webp|heic|heif)$/i.test(file.name)) return null;
    return '请选择 JPG、PNG、WebP、GIF、HEIC、HEIF、PDF、DOCX、XLSX、TXT、CSV 或 TSV 文件。';
}

// 同一提示只出一题，依照词表顺序保留所有可接受的英文答案。原词表不变。
export function prepareWorksheet(source){
    const prompts=new Map(), missing=[], duplicates=[];
    for(const [i,row] of source.entries()){
        const original=normalizeWordText(row?.english);
        const english=practiceEnglish(original);
        const chinese=typeof row?.chinese==='string'?row.chinese.trim().replace(/\s+/g,' '):'';
        if (original && !english) {
            missing.push({index:i,english:original,chinese:chinese||null,reason:'词头含未识别的中文注释'});
            continue;
        }
        if(!english || !han.test(chinese) || /未获取|未识别|缺少释义|无法翻译/.test(chinese)){
            missing.push({index:i,english:english||null,chinese:chinese||null});
            continue;
        }
        // 从双语释义中去掉直接写出的本题英文，避免学生卷带出答案。
        const prompt=questionMeaning({english,chinese});
        if(!prompts.has(prompt))prompts.set(prompt,new Map());
        const accepted=prompts.get(prompt), key=english.toLowerCase();
        if(accepted.has(key))duplicates.push(i);
        else accepted.set(key,english);
    }
    const questions=Array.from(prompts,([chinese,values])=>{
        const accepted=[...values.values()];
        return {english:accepted[0],chinese,accepted};
    });
    return {questions,missing,duplicates};
}

export function gradeWorksheet(items,{originalFormat=false}={}){
    return items.map(item=>{
        const answer=normalizeWordText(item.response).toLowerCase();
        // 旧卷已经填写的完整词头和拆分后的英文都可命中。仅核对旧待存原件时沿用旧格式。
        const question=originalFormat ? item : practiceQuestion(item) ?? item;
        const matches=word=>normalizeWordText(word).toLowerCase()===answer;
        const matched=question.accepted.find(matches) ?? (originalFormat ? null : practiceEnglish(item.accepted.find(matches)));
        // 整卷作答允许来回修改，单题用时无法可靠分摊。
        return {...question,english:matched??question.english,wasCorrect:!!matched,answerMode:'spelling',timeTakenSeconds:null};
    });
}
