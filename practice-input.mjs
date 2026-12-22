// 字符归一化：把从 Word/网页复制粘贴时常混入的"智能标点"统一为键盘标准字符。
// 解决 that's enough（弯引号 U+2019）等单词判错的问题。存储和比较统一走这里。
export const normalizeWordText = (str) => {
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
        .replace(/[​‌‍﻿]/g, '')
        // 合并多余空格并去首尾
        .replace(/\s+/g, ' ')
        .trim();
};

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
        const english=normalizeWordText(row?.english);
        const chinese=typeof row?.chinese==='string'?row.chinese.trim().replace(/\s+/g,' '):'';
        if(!english || !han.test(chinese) || /未获取|未识别|缺少释义|无法翻译/.test(chinese)){
            missing.push({index:i,english:english||null,chinese:chinese||null});
            continue;
        }
        // 从双语释义中去掉直接写出的本题英文，避免学生卷带出答案。
        const escaped=english.replace(/[.*+?^$()|[\]\\]/g,'\\$&');
        const prompt=normalizeWordText(chinese).replace(new RegExp('(?<![a-z])'+escaped+'(?![a-z])','gi'),'____');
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

export function gradeWorksheet(items){
    return items.map(item=>{
        const answer=normalizeWordText(item.response).toLowerCase();
        const matched=item.accepted.find(word=>normalizeWordText(word).toLowerCase()===answer);
        // 整卷作答允许来回修改，单题用时无法可靠分摊。
        return {...item,english:matched??item.english,wasCorrect:!!matched,answerMode:'spelling',timeTakenSeconds:null};
    });
}
