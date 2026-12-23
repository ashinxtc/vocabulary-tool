// 这里的转换只生成供界面使用的副本。不要将修正后的旧记录写回数据库。
import {validAnswerList,practiceEnglish,spellingGroup,uniqueSpellingQuestions,learningWordKey as wordKey,learningMeaning,learningQuestionKey} from './practice-input.mjs?v=quiz7';

export function timeMs(value) {
    if (value == null || value === '') return null;
    // 离线副本中的 Firestore 时间戳没有 SDK 方法。保留原值，仅解析显示和匹配需要的毫秒数。
    if (typeof value === 'object' && typeof value.toMillis !== 'function') {
        const seconds = value.seconds ?? value._seconds;
        const nanos = value.nanoseconds ?? value._nanoseconds;
        if (seconds != null || nanos != null) {
            if (!Number.isSafeInteger(seconds) || !Number.isInteger(nanos) || nanos < 0 || nanos >= 1e9) return null;
            const time = seconds * 1000 + nanos / 1e6;
            return Math.abs(time) <= 8.64e15 ? time : null;
        }
    }
    const n = typeof value.toMillis === 'function' ? value.toMillis() :
        (typeof value.toDate === 'function' ? value.toDate() : new Date(value)).getTime();
    return Number.isFinite(n) ? n : null;
}

export const legacyNames = profile => Array.isArray(profile.legacyNames)
    ? profile.legacyNames : [profile.name];

// 页面、历史索引、合并和只读核对清单共用同一归属判断。出现矛盾时保留原件。
export function profileAttribution(session, profiles) {
    const unknown = reason => ({profile:null,reason});
    if (session.profileId) {
        const profile = profiles.find(p => p.id === session.profileId);
        return profile ? {profile,reason:null} : unknown('未找到记录指定的档案');
    }
    if (!session.profileName) return unknown('缺少档案编号和历史姓名');
    const matches = profiles.filter(p => legacyNames(p).includes(session.profileName));
    // 先排除重名。时间只能排除不可能的归属，不能用来在多人之间挑选。
    if (!matches.length) return unknown('没有可对应的历史姓名');
    if (matches.length !== 1) return unknown('有多个档案使用过这个姓名');
    const [profile] = matches;
    const created = timeMs(profile.createdAt);
    if (created != null) {
        const start = timeMs(session.startTime), end = timeMs(session.endTime);
        // savedAt 可能是后来补存或迁移的时间，不能替代实际练习时间。
        if (start == null && end == null) return unknown('缺少练习时间，无法核对档案创建时间');
        if ((start != null && start < created) || (end != null && end < created)) {
            return unknown('练习早于同名档案的创建时间');
        }
    }
    return {profile,reason:null};
}

export function resolveProfile(session, profiles) {
    return profileAttribution(session,profiles).profile;
}

export function unresolvedSessions(sessions, profiles) {
    return sessions.filter(s => !resolveProfile(s, profiles)).map(s => s.id ?? null);
}

export function sessionsFor(sessions, profile, profiles) {
    if (!profile?.id || profile.archivedAt) return [];
    return sessions.filter(s => resolveProfile(s, profiles)?.id === profile.id).map(asHistory);
}

export const isDrill = session => session.source === 'wrong' ||
    /^(错题练习|错题攻坚|错题当场攻坚)/.test(session.practiceMode || '');

export function asHistory(session) {
    const card = session.practiceMode === '单词卡复习';
    const start = timeMs(session.startTime), end = timeMs(session.endTime);
    const raw = Array.isArray(session.sessionWords) ? session.sessionWords : [];
    // 旧卡片的总分和逐词标记可能自相矛盾。没有证据时不推断学习者答对或答错。
    const inconsistent = card && (session.score !== raw.filter(w => w?.wasCorrect === true).length ||
        raw.some(w => typeof w?.wasCorrect !== 'boolean'));
    const sessionWords = raw.map(w => ({
        ...w, english: typeof w?.english === 'string' ? w.english : null,
        chinese: typeof w?.chinese === 'string' ? w.chinese : null,
        wasCorrect: !inconsistent && typeof w?.wasCorrect === 'boolean' ? w.wasCorrect : null,
        timeTakenSeconds: Number.isFinite(w?.timeTakenSeconds) && w.timeTakenSeconds >= 0 ? w.timeTakenSeconds : null
    }));
    const graded = sessionWords.filter(w => w.english && w.wasCorrect !== null);
    // 早期看词打字明确写入空逐词数组，只在已有汇总相互印证时采用它。
    const summaryOnly = session.practiceMode === '看词打字练习' &&
        Array.isArray(session.sessionWords) && !raw.length &&
        Number.isSafeInteger(session.totalWords) && session.totalWords > 0 &&
        Number.isSafeInteger(session.score) && session.score >= 0 && session.score <= session.totalWords &&
        (session.accuracy == null || (Number.isFinite(session.accuracy) &&
            Math.abs(session.accuracy - session.score / session.totalWords) < 1e-9));
    const score = summaryOnly ? session.score : graded.filter(w => w.wasCorrect).length;
    const totalWords = summaryOnly ? session.totalWords : graded.length;
    const duration = session.totalDurationSeconds;
    return {
        ...session, sessionWords, summaryOnly, totalWords, score: totalWords ? score : null,
        countsForAccuracy: session.countsForAccuracy !== false && !card && session.practiceMode !== '标记熟记',
        accuracy: totalWords ? score / totalWords : null,
        totalDurationSeconds: Number.isFinite(duration) && duration >= 0 &&
            (!card || (start != null && end != null && start <= end && duration <= (end-start)/1000 + 1))
            ? duration : null
    };
}

export function visibleWrong(s, cutoff) {
    const saved = timeMs(s.savedAt) ?? timeMs(s.endTime);
    return (cutoff == null || saved == null || saved > cutoff) &&
        s.sessionWords.some(w => w.wasCorrect === false && w.english);
}

export function wrongSessions(sessions, profile, profiles) {
    const cutoff = timeMs(profile?.wrongArchivedAt);
    return sessionsFor(sessions, profile, profiles).filter(s=>visibleWrong(s,cutoff));
}

export function buildSession({owner, details, start, end, words}) {
    const from = timeMs(start), to = timeMs(end);
    if (!owner?.userId || !owner.profileId || !owner.profileName || from == null || to == null || to < from) return null;
    const worksheet = details.practiceMode === '看中文写单词试卷';
    const sessionWords = words.filter(w => typeof w?.wasCorrect === 'boolean' && w.english).map(w => ({
        english: w.english, chinese: w.chinese ?? null, wasCorrect: w.wasCorrect,
        // 单答案仍由 english 完整表示。多答案只增加题目元数据，不增加作答次数。
        ...((worksheet || w.answerMode==='spelling' || w.answerMode==='dictation') && w.accepted?.length>1 &&
            validAnswerList(w.wasCorrect?w.accepted[0]:w.english,w.accepted) && w.accepted.includes(w.english)
            ? {accepted:[...w.accepted]} : {}),
        ...(['dictation','spelling'].includes(w.answerMode)?{answerMode:w.answerMode}:{}),
        timeTakenSeconds: Number.isFinite(w.timeTakenSeconds) && w.timeTakenSeconds >= 0 ? w.timeTakenSeconds : null
    }));
    if (!sessionWords.length) return null;
    const score = sessionWords.filter(w => w.wasCorrect).length;
    const modes=new Set(sessionWords.map(w=>w.answerMode));
    if(!modes.has(undefined)){
        const mode=modes.size>1?'mixed':sessionWords[0].answerMode;
        if(details.mode!==mode){
            const hint={dictation:'听音盲默',spelling:'看中文拼写',mixed:'混合拼写与听写'}[mode];
            const name=details.practiceMode || '';
            const practiceMode=/看中文拼写|听音盲默|单词拼写|复习拼写/.test(name) ?
                name.replace(/看中文拼写|听音盲默|单词拼写|复习拼写/,value=>value==='复习拼写'?'复习'+hint:hint) :
                (name?name+' ('+hint+')':hint);
            details={...details,mode,practiceMode};
        }
    }
    return {
        ...details, profileId: owner.profileId, profileName: owner.profileName, userId: owner.userId,
        countsForAccuracy: !['单词卡复习','标记熟记'].includes(details.practiceMode),
        startTime:start, endTime:end, totalDurationSeconds:(to-from)/1000,
        score, totalWords:sessionWords.length, accuracy:score/sessionWords.length, sessionWords
    };
}

// 熟记记录随档案同步，不读以前按浏览器全局或单独按昵称存储的标记。
// 旧事件即使带中文也属于整词。只有新版明确标记的事件才按英文和释义匹配。
export function masteryDates(sessions, byMeaning=false) {
    const marked = new Map(), mistakes = new Map();
    if(!sessions.some(s=>s.practiceMode==='标记熟记'))return marked;
    for (const session of sessions) {
        const at = timeMs(session.endTime);
        if (at == null) continue;
        for (const w of session.sessionWords || []) {
            const english=wordKey(w?.english);
            if (!english) continue;
            const key=byMeaning ? learningQuestionKey(w) : english;
            if (session.practiceMode === '标记熟记' && (session.mode==='mastery-meaning')===byMeaning && w.wasCorrect === true)
                marked.set(key, Math.max(marked.get(key) ?? 0, at));
            if (w.wasCorrect === false) mistakes.set(key, Math.max(mistakes.get(key) ?? 0, at));
        }
    }
    for (const [key, at] of marked) if (mistakes.get(key) >= at) marked.delete(key);
    return marked;
}

// 按当前日期过滤仍在保护期的释义。只重算受影响词的排程，历史统计、原题和缓存都不修改。
export function reviewWithMastery(stats, sessions, marks, meaningMarks, now) {
    const recent=at=>now.getTime()-at<30*86400000;
    const protectedDates=new Map([...marks].filter(([,at])=>recent(at)));
    const active=new Map([...meaningMarks].filter(([,at])=>recent(at)));
    if (!active.size) return {stats,protectedDates};
    const affected=new Map();
    for (const [key,at] of active) {
        const [english]=JSON.parse(key);
        if (stats.has(english) && !protectedDates.has(english))
            affected.set(english,Math.max(affected.get(english) ?? 0,at));
    }
    if (!affected.size) return {stats,protectedDates};
    const remaining=[];
    for (const session of sessions) {
        const sessionWords=(session.sessionWords || []).filter(w=>
            affected.has(wordKey(w?.english)) && !active.has(learningQuestionKey(w)));
        if (sessionWords.length) remaining.push({...session,sessionWords});
    }
    const unmarked=memoryHistory(remaining), visible=new Map(stats);
    for (const [key,at] of affected) {
        if (unmarked.has(key)) visible.set(key,unmarked.get(key));
        else protectedDates.set(key,at);
    }
    return {stats:visible,protectedDates};
}

// 旧版复制场次会换文档 ID。只用带时间且内容一致的副本辅助归属，
// 没有可靠日期时只认相同 ID。合并计划只包含新增内容。
function evidence(s) {
    if (!Array.isArray(s.sessionWords)) throw new Error('旧记录的逐词字段缺失或格式异常，已暂停合并。');
    const start = timeMs(s.startTime), end = timeMs(s.endTime);
    return JSON.stringify([start,end,start == null && end == null ? s.id : null,
        s.practiceMode ?? null, s.source ?? null, s.mode ?? null, s.score ?? null, s.totalWords ?? null,
        s.accuracy ?? null, s.totalDurationSeconds ?? null,
        s.sessionWords.map(w => [w?.english,w?.chinese,w?.wasCorrect,w?.timeTakenSeconds,w?.answerMode??null,w?.accepted??null])]);
}

export const profileNameKey = name => typeof name==='string' ? name.normalize('NFKC').trim().toLowerCase() : '';

export function planMerge(sourceProfiles, sourceSessions, destProfiles, destSessions, uid, links = []) {
    for(const roster of [sourceProfiles,destProfiles]){
        const names=roster.map(p=>profileNameKey(p.name));
        if(names.includes('') || names.length!==new Set(names).size)
            throw new Error('存在重名或缺少姓名的档案，已暂停合并，请先核对。');
    }
    const profiles = [], sessions = [], bindings = [], idMap = new Map();
    const byId = new Map(destProfiles.map(p=>[p.id,p]));
    const linked = new Map(links.map(b=>[b.id,b.targetId]));
    const copies = new Map(), existing = new Map(), previous = new Map();
    const conflict = () => { throw new Error('同步时发现记录冲突，已保留原数据。请核对档案归属。'); };
    for (const s of destSessions) {
        const key = evidence(s);
        const copy = {key, row:s, target:resolveProfile(s,destProfiles)?.id};
        existing.set(s.id,copy);
        if (!copies.has(key)) copies.set(key,[]);
        copies.get(key).push(copy);
    }
    const sources = sourceSessions.map(s=>{
        const owner = resolveProfile(s,sourceProfiles);
        if (!owner) throw new Error('有历史记录无法确定所属档案，已暂停合并并保留原数据。');
        const key = evidence(s), exact = existing.get(s.id);
        if (exact && (exact.key !== key || !exact.target ||
            (exact.row.userId && exact.row.userId!==uid && exact.row.userId!==s.userId))) conflict();
        // 同一来源、同一场次才可用来找回旧映射。其他用户的相同成绩不构成凭据。
        const candidates = (copies.get(key) || []).filter(c => c===exact ||
            (c.row.userId === uid && c.row.profileName === s.profileName));
        for (const {target} of candidates) {
            if (!target || (previous.has(owner.id) && previous.get(owner.id)!==target)) conflict();
            previous.set(owner.id,target);
        }
        return {s,key,owner,exact};
    });
    const claimed = new Set();
    for (const p of sourceProfiles) {
        const known = new Set([linked.get(p.id),previous.get(p.id),byId.get(p.id)?.id].filter(Boolean));
        if (known.size > 1 || (linked.has(p.id) && !byId.has(linked.get(p.id)))) conflict();
        let target = byId.get([...known][0]);
        if (!target && !p.archivedAt) {
            const name = p.name.toLowerCase();
            const matches = destProfiles.filter(d => d.name.toLowerCase() === name && !d.archivedAt);
            // 只有格式归一化后相同，或与已归档档案同名时，不自动建立对应关系。
            if (!matches.length && destProfiles.some(d=>profileNameKey(d.name)===profileNameKey(p.name))) conflict();
            // 当前显示名与别人的旧名重合，不能把新场次自动交给任一方。
            if (destProfiles.some(d=>d.id!==matches[0]?.id &&
                legacyNames(d).some(n=>n.toLowerCase()===name))) conflict();
            target = matches[0];
        }
        const targetId = target?.id ?? p.id;
        if (claimed.has(targetId)) conflict();
        claimed.add(targetId);
        if (!target) profiles.push({...p,legacyNames:[]});
        if (!linked.has(p.id)) bindings.push({id:p.id,targetId});
        idMap.set(p.id,targetId);
    }
    // 先保留同 ID 的匹配，防止内容相同的两场练习抢用同一副本。
    const used = new Set(sources.filter(x=>x.exact).map(x=>x.s.id));
    for (const {s,key,owner,exact} of sources) {
        const profileId = idMap.get(owner.id);
        if (exact) {
            if (profileId!==exact.target) conflict();
            continue;
        }
        const copy = copies.get(key)?.find(c=>c.target===profileId && !used.has(c.row.id) &&
            (c.row.userId===uid || (!c.row.userId && !s.userId)));
        if (copy) used.add(copy.row.id);
        else sessions.push({...s,userId:uid,profileId});
    }
    return {profiles,sessions,bindings};
}

// 有选项、看到原词或仅翻卡的场次仍保留练习量。缺少题型时只识别已知的旧名称。
export function isIndependentRecall(session) {
    if (session.countsForAccuracy === false) return false;
    if (session.mode) return ['dictation','spelling','mixed'].includes(session.mode);
    return /^(听音盲默|单词拼写|单词库拼写|间隔复习拼写|错题练习)$/.test(session.practiceMode) ||
        /^(系统词库|新词录入|错题攻坚|错题练习) [(（](听音盲默|看中文拼写)[)）]$/.test(session.practiceMode);
}

export function localDay(date) {
    return date.getFullYear() + '-' + (date.getMonth()+1) + '-' + date.getDate();
}

// 已选词只限定新组题。英文相同的多行取明确释义的并集，旧的纯英文选词仍按词筛选。
export function reviewSelection(words) {
    const selection=new Map();
    for (const row of words) {
        const key=wordKey(row.english || row.English);
        if (!key) continue;
        if (!selection.has(key)) selection.set(key,new Set());
        const meaning=learningMeaning(row.chinese ?? row.Chinese);
        if (meaning) selection.get(key).add(meaning);
    }
    return selection;
}

// 在挑选优先错义、计算记忆阶段之前划定范围，避免别的词义抢占题面或影响到期时间。
export function scopeReview(sessions, selection) {
    if (!selection) return {sessions,missingMeanings:[],unmatched:false};
    const scoped=[], missing=new Map();
    let unmatched=false;
    for (const session of sessions) {
        const sessionWords=(session.sessionWords || []).filter(word=>{
            if (typeof word?.wasCorrect!=='boolean') return false;
            const key=wordKey(word.english);
            if (!selection.has(key)) return false;
            const meanings=selection.get?.(key);
            if (!meanings?.size) return true;
            const meaning=learningMeaning(word.chinese);
            if (meanings.has(meaning)) return true;
            unmatched=true;
            if (!meaning) missing.set(key,{english:word.english,chinese:null});
            return false;
        });
        if (sessionWords.length) scoped.push({...session,sessionWords});
    }
    return {sessions:scoped,missingMeanings:[...missing.values()],unmatched};
}

// 记忆阶段仍按词计算。分开记录中文题面，避免用另一个词义的正确作答或候选覆盖错题。
function rememberPrompt(prompts, word, stat, recall, at, day) {
    const chinese=learningMeaning(word.chinese);
    if (!chinese) return;
    if (!prompts.has(stat)) prompts.set(stat,new Map());
    const senses=prompts.get(stat);
    if (!senses.has(chinese)) senses.set(chinese,new Map());
    const groups=senses.get(chinese);
    // 相同词头和释义也可能有几组不同的明确答案。只有唯一已知组时才沿用旧记录的题面。
    const group=recall ? spellingGroup(word) : null;
    const id=group?.key ?? (groups.size===1 ? groups.keys().next().value : null);
    if (group && groups.size===1 && groups.has(null)) {
        groups.set(id,groups.get(null));
        groups.delete(null);
    }
    if (!groups.has(id)) groups.set(id,{chinese,accepted:null,missedAt:null,recall:false});
    const cue=groups.get(id);
    if (!word.wasCorrect) cue.missedAt=at;
    if (!recall) return;
    cue.recall=true;
    if (word.wasCorrect && cue.missedAt!==null && localDay(new Date(cue.missedAt))!==day) cue.missedAt=null;

    if (group) {
        const key=wordKey(stat.english);
        cue.accepted=[stat.english,...group.answers.filter(answer=>wordKey(answer)!==key)];
    }
}

function choosePrompts(stat, senses) {
    const rows=[...senses.values()].flatMap(groups=>[...groups.values()]);
    const missed=rows.filter(r=>r.missedAt!==null).sort((a,b)=>b.missedAt-a.missedAt);
    const recall=rows.filter(r=>r.recall);
    const chosen=missed.length ? missed : recall.length ? recall : rows;
    const questions=chosen.map(({chinese,accepted})=>({chinese,accepted}));
    if (missed.length) stat.lastWasCorrect=false;
    Object.assign(stat,questions[0]);
    if (questions.length>1) stat.prompts=questions;
}

// 仅在读历史时计算。练习次数按实际作答计，晋级按独立回忆的本地日期计。
export function memoryHistory(sessions) {
    const stats = new Map(), prompts = new Map();
    const ordered = sessions.map(session => ({session, at:timeMs(session.endTime)}))
        .filter(row => row.at != null).sort((a,b) => a.at-b.at);
    for (const {session,at} of ordered) {
        const date = new Date(at), day = localDay(date);
        const recall = isIndependentRecall(session);
        const mark = session.practiceMode === '标记熟记';
        for (const word of session.sessionWords || []) {
            const raw = word?.english?.trim(), english = practiceEnglish(raw) ?? raw, correct = word?.wasCorrect;
            if (!english || typeof correct !== 'boolean') continue;
            const key = wordKey(english);
            if (!stats.has(key)) stats.set(key, {
                english, chinese:null, accepted:null, totalCount:0, errorCount:0, stage:0, recallDays:0, missedDays:0,
                lastRecallDay:null, lastMissedDay:null, lastPracticeDate:date, lastWasCorrect:true
            });
            const stat = stats.get(key);
            if (mark) { // 熟记只提供缺失的题面，保护期由 masteryDates 单独处理。
                stat.chinese ??= learningMeaning(word.chinese);
                continue;
            }
            rememberPrompt(prompts,word,stat,recall,at,day);
            stat.totalCount++;
            if (!correct) stat.errorCount++;
            // 第一次辅助练习后留出次日自测。后续跟打、辨析和翻卡不延后原有自测日期。
            if (!recall) {
                if (!correct) stat.lastWasCorrect = false;
                continue;
            }
            if (stat.lastRecallDay !== day) {
                stat.recallDays++;
                stat.lastRecallDay = day;
                if (correct) stat.stage = Math.min(5, stat.stage+1);
            }
            // 同日错后跟拼或当场重测不能抵消原错。下一天再次独立答对才晋级。
            if (!correct) {
                if (stat.lastMissedDay !== day) stat.missedDays++;
                stat.lastMissedDay = day;
                stat.stage = 0;
            }
            stat.lastPracticeDate = date;
            stat.lastWasCorrect = stat.lastMissedDay !== day;
        }
    }
    for (const [stat,senses] of prompts) choosePrompts(stat,senses);
    return stats;
}

const dueForReview = w => w.isOverdue || w.decayedScore < 0.85;

// 按完整档案核对同一拼写题的最近作答。今天拼对或命中词仍未到期时，不用另一个词头重复推荐。
// 同日有错仍保留复习机会。其他题、听写、辅助练习和熟记标记不提供这道拼写题的正确证据。
function answeredSpellingGroups(sessions,now,stats) {
    const latest=new Map();
    for (const session of sessions) {
        const at=timeMs(session.endTime);
        if (at==null || !isIndependentRecall(session)) continue;
        for (const word of session.sessionWords || []) {
            if (!word?.accepted || typeof word.wasCorrect!=='boolean') continue;
            const mode=word.answerMode ?? session.mode;
            if (mode ? mode!=='spelling' : !/拼写|试卷/.test(session.practiceMode)) continue;
            const group=spellingGroup(word);
            if (!group) continue;
            const row=latest.get(group.key) ?? {correct:null,missed:null,hit:null};
            if (!word.wasCorrect) row.missed=Math.max(row.missed ?? at,at);
            else if (row.correct==null || at>row.correct) {
                row.correct=at;
                row.hit=wordKey(word.english);
            }
            latest.set(group.key,row);
        }
    }
    const answered=new Set();
    for (const [key,{correct,missed,hit}] of latest) {
        if (correct==null || correct>now.getTime()) continue;
        const day=localDay(new Date(correct));
        if (missed!=null && (missed>=correct || localDay(new Date(missed))===day)) continue;
        const stat=stats.get(hit);
        const fresh=stat && !stat.protectedByMark && stat.lastPracticeDate?.getTime()===correct && !dueForReview(stat);
        if (day===localDay(now) || fresh) answered.add(key);
    }
    return answered;
}

// 先按本次实际配额选词，再把其余候选接在后面，词单和练习使用相同顺序。
export function reviewPlan(stats, sessions, count, now, filterWordSet = null, mode = 'spelling') {
    const allStats = [...stats.values()].filter(w => !filterWordSet || filterWordSet.has(wordKey(w.english)));
    // 只在自动拼写、跟打组题时筛选。统计仍读全量，在配额和断练分组前分开，避免异常词占用名额。
    const checkHeads = mode==='spelling' || mode==='typing';
    const available=[], unchecked=[];
    for (const word of allStats) {
        if (word.protectedByMark) continue;
        if (checkHeads && !practiceEnglish(word.english)) unchecked.push(word);
        else available.push(word);
    }
    const byPriority = (a,b) => b.priority-a.priority || a.english.localeCompare(b.english,'en');
    const spelling=mode==='spelling';
    const hasGroups=spelling && available.some(w=>w.accepted || w.prompts?.some(p=>p.accepted));
    const answeredGroups=hasGroups ? answeredSpellingGroups(sessions,now,stats) : new Set();
    const eligible=hasGroups ? uniqueSpellingQuestions(available) : available;
    const questions=available.filter(dueForReview).flatMap(w=>{
        if (!w.prompts) return [w];
        // 相同英文和释义的不同拼写候选组，转为跟打、卡片或辨析时只需要练一次。
        const prompts=spelling ? w.prompts : [...new Map(w.prompts.map(p=>[p.chinese,p])).values()];
        return prompts.map(prompt=>({...w,...prompt,prompts}));
    });
    // 先取优先级最高的那道题，再按实际题数分配名额。其他模式需要保留不同的目标英文。
    const candidates=hasGroups ? uniqueSpellingQuestions(questions.sort(byPriority),answeredGroups) : questions;
    // 没有到期题时，随机加练的候选来自同一选词范围。
    const needsCheck = candidates.length ? unchecked.filter(dueForReview) : unchecked;
    const quota = typeof count === 'number' ? Math.max(0,Math.min(count,candidates.length)) : candidates.length;
    const latest = sessions.reduce((last,s) => {
        if (!s.summaryOnly && !s.sessionWords?.some(w => typeof w.wasCorrect === 'boolean')) return last;
        return Math.max(last, timeMs(s.endTime) ?? timeMs(s.startTime) ?? 0);
    },0);
    const gapDays = latest ? Math.max(0,Math.floor((now.getTime()-latest)/86400000)) : 0;
    const familiar = w => w.errorCount <= 1 && w.stage >= 2;
    let pool;
    if (gapDays >= 7 && candidates.length > 10) {
        const easy = candidates.filter(familiar).sort((a,b) => b.retentionRate-a.retentionRate || byPriority(a,b));
        const hard = candidates.filter(w => !familiar(w)).sort(byPriority);
        const target = Math.min(easy.length, Math.round(quota * 0.65));
        const hardCount = Math.min(hard.length, quota-target);
        const easyCount = quota-hardCount;
        pool = [...easy.slice(0,easyCount), ...hard.slice(0,hardCount),
            ...hard.slice(hardCount), ...easy.slice(easyCount)];
    } else {
        pool = candidates.sort(byPriority);
    }
    const selected = pool.slice(0,quota);
    return {
        allStats, eligible, needsCheck, answeredGroups, pool, selected, gapDays,
        familiarCount: selected.filter(familiar).length,
        focusCount: selected.filter(w => !familiar(w)).length,
        totalPracticedWords:allStats.length,
        masteredCount:allStats.filter(w=>w.stage>=4).length,
        averageRetention:allStats.length ? Math.round(allStats.reduce((sum,w)=>sum+w.retentionRate,0)*100/allStats.length) : 100
    };
}

// 已按日期升序聚合，每个练习日只占一行。正确率以作答为单位，样本不足时保留未知。
export function comparePracticeDays(dailyStats) {
    const active=dailyStats.filter(day=>day.words>0).slice(-6);
    if(active.length<6)return null;
    const aggregate=days=>{
        const attempts=days.reduce((n,d)=>n+d.words,0);
        const correct=days.reduce((n,d)=>n+d.correct,0);
        return {attempts,correct,accuracy:correct/attempts};
    };
    const recent=aggregate(active.slice(3)),previous=aggregate(active.slice(0,3));
    return {recent,previous,difference:recent.accuracy-previous.accuracy};
}

// 从本档案的复习计划中取词，沿用熟记保护期。没有中文提示的词不能直接用于看中文拼写。
export function analysisPractice(weak,pending,plan) {
    const available=new Map(plan.allStats.filter(w=>!w.protectedByMark).map(w=>[wordKey(w.english),w]));
    const seen=new Set(), missing=[], selected=[];
    const needsCheck=new Map();
    const overdue=[...plan.pool,...(plan.needsCheck ?? [])].filter(w=>w.isOverdue);
    for(const [reason,rows] of [['薄弱词',weak],['待自测',pending],['到期复习',overdue]]) {
        for(const row of rows) {
            const stat=available.get(wordKey(row.english));
            if(!stat)continue;
            // 薄弱词和待自测词不一定来自到期列表，三个来源在加入推荐前统一核对。
            if(!practiceEnglish(stat.english)){
                needsCheck.set(wordKey(stat.english),{english:stat.english,chinese:stat.chinese ?? null});
                continue;
            }
            const prompt=rows===overdue ? row : stat;
            // 薄弱词统计包括已熟记的其他释义。题面必须来自当前允许的复习范围。
            const english=stat.english, chinese=learningMeaning(prompt.chinese);
            const group=spellingGroup(prompt);
            const key=group?.key ?? learningQuestionKey({english,chinese});
            if(seen.has(key) || (group && plan.answeredGroups?.has(key)))continue;
            seen.add(key);
            if(!chinese)missing.push(english);
            else if(selected.length<10)selected.push({english,chinese,reason,
                accepted:prompt.accepted?.length>1?[english,...prompt.accepted.slice(1)]:null});
        }
    }
    return {selected,missing,needsCheck:[...needsCheck.values()]};
}
