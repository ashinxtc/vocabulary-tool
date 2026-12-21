// 这里的转换只生成供界面使用的副本。不要将修正后的旧记录写回数据库。
import {normalizeWordText} from './practice-input.mjs';
const wordKey = value => normalizeWordText(value).toLowerCase();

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
        ...(worksheet && Array.isArray(w.accepted) && w.accepted.length > 1 ? {accepted:[...w.accepted]} : {}),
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
export function masteryDates(sessions) {
    const marked = new Map(), mistakes = new Map();
    if(!sessions.some(s=>s.practiceMode==='标记熟记'))return marked;
    for (const session of sessions) {
        const at = timeMs(session.endTime);
        if (at == null) continue;
        for (const w of session.sessionWords || []) {
            const key = wordKey(w.english);
            if (!key) continue;
            if (session.practiceMode === '标记熟记' && w.wasCorrect === true)
                marked.set(key, Math.max(marked.get(key) ?? 0, at));
            if (w.wasCorrect === false) mistakes.set(key, Math.max(mistakes.get(key) ?? 0, at));
        }
    }
    for (const [key, at] of marked) if (mistakes.get(key) >= at) marked.delete(key);
    return marked;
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

// 仅在读历史时计算。练习次数按实际作答计，晋级按独立回忆的本地日期计。
export function memoryHistory(sessions) {
    const stats = new Map();
    const ordered = sessions.map(session => ({session, at:timeMs(session.endTime)}))
        .filter(row => row.at != null).sort((a,b) => a.at-b.at);
    for (const {session,at} of ordered) {
        const date = new Date(at), day = localDay(date);
        const recall = isIndependentRecall(session);
        const mark = session.practiceMode === '标记熟记';
        for (const word of session.sessionWords || []) {
            const english = word?.english?.trim(), correct = word?.wasCorrect;
            if (!english || typeof correct !== 'boolean') continue;
            const key = wordKey(english);
            if (!stats.has(key)) stats.set(key, {
                english, chinese:null, totalCount:0, errorCount:0, stage:0, recallDays:0, missedDays:0,
                lastRecallDay:null, lastMissedDay:null, lastPracticeDate:date, lastWasCorrect:true
            });
            const stat = stats.get(key);
            if (word.chinese && !stat.chinese) stat.chinese = word.chinese;
            if (mark) continue; // 手动熟记由 masteryDates 单独处理，过期后不额外赠送一次晋级。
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
    return stats;
}

// 先按本次实际配额选词，再把其余候选接在后面，词单和练习使用相同顺序。
export function reviewPlan(stats, sessions, count, now, filterWordSet = null) {
    const allStats = [...stats.values()].filter(w => !filterWordSet || filterWordSet.has(wordKey(w.english)));
    const candidates = allStats.filter(w => w.isOverdue || w.decayedScore < 0.85);
    const quota = typeof count === 'number' ? Math.max(0,Math.min(count,candidates.length)) : candidates.length;
    const latest = sessions.reduce((last,s) => {
        if (!s.summaryOnly && !s.sessionWords?.some(w => typeof w.wasCorrect === 'boolean')) return last;
        return Math.max(last, timeMs(s.endTime) ?? timeMs(s.startTime) ?? 0);
    },0);
    const gapDays = latest ? Math.max(0,Math.floor((now.getTime()-latest)/86400000)) : 0;
    const byPriority = (a,b) => b.priority-a.priority || a.english.localeCompare(b.english,'en');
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
        allStats, pool, selected, gapDays,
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
    for(const [reason,rows] of [['薄弱词',weak],['待自测',pending],['到期复习',plan.pool.filter(w=>w.isOverdue)]]) {
        for(const row of rows) {
            const key=wordKey(row.english), stat=available.get(key);
            if(!stat || seen.has(key))continue;
            seen.add(key);
            const chinese=(stat.chinese || row.chinese)?.trim() || null;
            if(!chinese)missing.push(row.english);
            else if(selected.length<10)selected.push({english:row.english,chinese,reason});
        }
    }
    return {selected,missing};
}
