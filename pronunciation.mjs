// 发音资源只在本页面内复用。播放请求与题目同寿命，缓存与身份/空间同寿命。
import {normalizeWordText,practiceEnglish} from './practice-input.mjs?v=quiz7';

export function spokenHeadword(text) {
    const word=normalizeWordText(practiceEnglish(text));
    return word && /[a-z]/i.test(word) ? word : '';
}

export const speechLocale=accent=>accent==='uk'?'en-GB':'en-US';
export const voiceRate=value=>[0.8,1,1.2].includes(Number(value))?Number(value):1;

// 斜线属于原题。显式读出分隔符，避免只朗读前半个词或把各段连在一起。
const readSeparators=word=>word.replace(/[/／]/g,' slash ').replace(/\s+/g,' ').trim();

const youdaoText=word=>word.replace(/[()（）"]/g,'')
    .replace(/&/g,' and ').replace(/\s+/g,' ').replace(/ ([!?])/g,'$1').trim();

// 录音请求会改变这些符号。只提示题面格式，不从朗读文本推断可接受答案。
// 只比较符号和各段是否填写，段内拼错仍交给正常判分。
export function dictationFormatHint(text,answer=null) {
    const word=normalizeWordText(text);
    if (youdaoText(word)===word) return null;
    const mask=value=>value.replace(/[^()（）"&!?/／\s]/gu,'•');
    const pattern=mask(word);
    const shape=value=>value.replace(/•+/g,'•');
    if (answer!==null && shape(mask(normalizeWordText(answer)))===shape(pattern)) return null;
    return pattern;
}

export function youdaoUrl(text,accent='us') {
    const word=youdaoText(spokenHeadword(text));
    if (!word || word.length>120 || /[/／]/.test(word) || /[\uD800-\uDFFF]/u.test(word)) return null;
    return 'https://dict.youdao.com/dictvoice?audio='+encodeURIComponent(word)+'&type='+(accent==='uk'?1:2);
}

// 先请求原文。只有含空格的英文才准备分词方案，不把 R&D 这样的单个词头拆开。
// 保留撇号、连字符和缩写。若有无法单独朗读的内容（如数字），不能漏读后放行判分。
function phraseParts(text,accent) {
    if (!text.includes(' ')) return [];
    const initialism=/^(?:[a-z]\.){2,}$/i;
    const tokens=youdaoText(text).split(' ').map(s=>initialism.test(s)?s:s.replace(/[.,!?;:]+$/g,''));
    if (tokens.length<2 || !tokens.every(s=>s.length<=120 && (initialism.test(s) || /^[a-z]+(?:[.'-][a-z]+)*'?$/i.test(s)))) return [];
    const single=s=>({url:youdaoUrl(s,accent)});
    if (tokens.length===2) return tokens.map(single);
    const parts=[];
    // 从末尾配对，尽可能保留句尾的连读。两词原文已经试过，直接拆开。
    if (tokens.length%2) parts.push(single(tokens[0]));
    for (let i=tokens.length%2;i<tokens.length;i+=2) {
        const pair=tokens.slice(i,i+2);
        const url=youdaoUrl(pair.join(' '),accent),split=pair.map(single);
        if (url) parts.push({url,split});
        else parts.push(...split);
    }
    return parts;
}

// 斜线和各段都属于同一题。分词只替换当前尚未起播的段，不改变其他段的顺序。
function youdaoParts(word,accent) {
    // 英文导入上限 300 字符。超过单次请求上限时，只发送可完整拆解的英文小段。
    if (word.length>300) return [];
    if (word.length>120) return phraseParts(word,accent);
    const parts=word.split(/([/／])/).map(part=>part.trim()).filter(Boolean);
    const plan=parts.map(part=>{
        const text=/[/／]/.test(part)?'slash':part;
        return {url:youdaoUrl(text,accent),split:phraseParts(text,accent)};
    });
    return plan.every(part=>part.url)?plan:[];
}

// 词典只用于标注音标。只读取文件名的地区标记，不下载、返回或缓存词典录音。
function recordingAccent(url) {
    const file=url.pathname.split('/').pop().toLowerCase();
    const tag=file.match(/[-_](us|uk|gb|au|ca|nz|in)\.(?:mp3|ogg|oga|wav)$/)?.[1] ??
        file.match(/^en[-_](us|uk|gb|au|ca|nz|in)[-_]/)?.[1];
    return tag==='gb'?'uk':tag;
}

export function phoneticForAccent(phonetics,accent,entryText='') {
    let phonetic='',untagged='',allowFallback=true;
    for (const p of Array.isArray(phonetics)?phonetics:[]) {
        const text=typeof p?.text==='string'?p.text.trim():'';
        if (!p?.audio) {
            untagged ||= text;
            continue;
        }
        try {
            if (typeof p.audio!=='string' || !/^(https:)?\/\//i.test(p.audio.trim())) {
                allowFallback=false;
                continue;
            }
            const url=new URL(p.audio,'https://api.dictionaryapi.dev/');
            if (url.protocol!=='https:' || url.username || url.password || url.port ||
                !['api.dictionaryapi.dev','ssl.gstatic.com','upload.wikimedia.org'].includes(url.hostname)) {
                allowFallback=false;
                continue;
            }
            const region=recordingAccent(url);
            if (region===accent) {
                phonetic ||= text;
            } else {
                if (region) allowFallback=false;
                else untagged ||= text;
            }
        } catch { allowFallback=false; }
    }
    // 顶层 phonetic 经常重复第一条读音。存在其他地区或来源不明时不借用它。
    if (!phonetic && accent==='us' && allowFallback) {
        phonetic=(typeof entryText==='string'?entryText.trim():'') || untagged;
    }
    return phonetic && !phonetic.startsWith('/') && !phonetic.startsWith('[')?'/'+phonetic+'/':phonetic;
}

const MAX_CLIPS=16;
const START_MS=1250;
const RETRY_MS=12000;
const PHRASE_RETRY_MS=300000;

export function createPronunciationPlayer({view,notify}) {
    const clips=new Map(), failed=new Map();
    let current=null;
    const now=()=>view.performance.now();
    const detach=audio=>{ audio.onplaying=audio.onended=audio.onerror=null; };
    const rewind=audio=>{
        try { audio.pause(); if (audio.readyState>0) audio.currentTime=0; } catch { /* 音频设备已关闭 */ }
    };
    function release(clip) {
        if (clips.get(clip.url)!==clip) return;
        clips.delete(clip.url);
        detach(clip.audio);
        rewind(clip.audio);
        try {
            clip.audio.removeAttribute('src');
            clip.audio.load();
        } catch { /* 设备不可用时仍然释放引用。 */ }
    }
    function rejectClip(clip,timeout=false) {
        if (clips.get(clip.url)!==clip) return;
        // 不把网络慢当成长期缺音。口音已包含在 URL 中，清理身份缓存时一同失效。
        const split=clip.canSplit && !timeout;
        failed.set(clip.url,{until:now()+(split?PHRASE_RETRY_MS:RETRY_MS),split});
        if (failed.size>MAX_CLIPS*3) failed.delete(failed.keys().next().value);
        release(clip);
    }
    function getClip(part,retry,reuse) {
        const url=part?.url;
        if (!url) return null;
        const miss=failed.get(url);
        if (miss) {
            if (now()<miss.until && (!retry || (miss.split && part.split?.length))) return null;
            failed.delete(url);
        }
        let clip=clips.get(url);
        if (clip) {
            clips.delete(url);
            clips.set(url,clip);
            return clip;
        }
        if (clips.size>=MAX_CLIPS) {
            const victim=Array.from(clips.values()).find(c=>c!==current?.clip);
            release(victim);
        }
        try {
            const audio=reuse ?? new view.Audio();
            clip={audio,url,canSplit:!!part.split?.length};
            clips.set(url,clip);
            audio.onerror=()=>rejectClip(clip);
            audio.preload='auto';
            audio.src=url;
            audio.load();
        } catch {
            if (clip) rejectClip(clip);
            return null;
        }
        return clips.get(url)===clip ? clip : null;
    }

    function warm(part) {
        if (part && !getClip(part,false) && part.split?.length) warm(part.split[0]);
    }
    function missingPart(part) {
        const miss=failed.get(part.url);
        if (!miss || now()>=miss.until) return false;
        return part.split?.length?part.split.some(missingPart):true;
    }
    function preload(words,source,accent='us') {
        if (source!=='youdao') return;
        const seen=new Set();
        for (const raw of words) {
            const word=spokenHeadword(raw);
            if (!word || seen.has(word)) continue;
            seen.add(word);
            warm(youdaoParts(word,accent)[0]);
            if (seen.size===3) break;
        }
    }
    function stop() {
        const job=current;
        current=null;
        if (!job) return;
        view.clearTimeout(job.timer);
        if (job.clip) {
            const clip=job.clip;
            detach(clip.audio);
            rewind(clip.audio);
            if (!job.started && !clip.audio.readyState) release(clip);
            else clip.audio.onerror=()=>rejectClip(clip);
        }
        if (job.speech) view.speechSynthesis?.cancel?.();
        job.stopped?.();
    }
    function clear() {
        stop();
        for (const clip of clips.values()) release(clip);
        failed.clear();
    }

    function speak(text,{sources,browser,manual=false,accent='us',rate=1,started,stopped,failed,ended}) {
        stop();
        const word=spokenHeadword(text);
        if (!word) return;
        const job={clip:null,speech:null,timer:null,started:false,stopped};
        current=job;
        const startTime=now(),speed=voiceRate(rate);
        let attempt=0;
        const active=id=>current===job && id===attempt;
        const later=(ms,fn)=>{
            view.clearTimeout(job.timer);
            job.timer=view.setTimeout(fn,ms);
        };
        // 只回传真正播完的这一遍所用的文本。
        const complete=reading=>{
            if (current!==job) return;
            stop();
            ended?.(reading);
        };
        const failure=message=>{
            stop();
            if (failed) failed(message);
            else notify(message,'warn');
        };
        const markPlaying=source=>{
            if (job.started) return;
            job.started=true;
            started?.({source,ms:Math.round(now()-startTime)});
        };
        const stalled=()=>failure('播放中断，请点喇叭重听。');
        const blocked=()=>failure('浏览器限制自动播放，请点喇叭重听。');
        function systemVoice() {
            if (!browser || !view.speechSynthesis?.speak || !view.SpeechSynthesisUtterance) {
                failure('暂时无法播放，请点喇叭重试或检查发音设置。');
                return;
            }
            const id=++attempt;
            let speech;
            const reading=readSeparators(word);
            try {
                speech=new view.SpeechSynthesisUtterance(reading);
                speech.lang=speechLocale(accent);
                speech.rate=0.9*speed;
                const voices=view.speechSynthesis.getVoices?.() ?? [];
                const matching=voices.filter(v=>v.lang?.replace('_','-').toLowerCase()===speech.lang.toLowerCase());
                const voice=matching.find(v=>v.localService)??matching[0];
                if (voice) speech.voice=voice;
                else if (accent==='uk' && voices.length) return failure('本机没有英式语音，请启用有道发音或稍后重试。');
            } catch { return failure('浏览器语音暂时不可用，请检查发音设置。'); }
            job.speech=speech;
            speech.onstart=()=>{if(active(id))markPlaying('browser');};
            speech.onend=()=>{
                if (!active(id)) return;
                job.speech=null;
                // 合成引擎可能只发结束事件，不能据此启动自检或允许判分。
                if (!job.started) return failure('未确认发音开始，请重听。');
                complete(reading);
            };
            speech.onerror=e=>{ if (active(id)) e?.error==='not-allowed'?blocked():stalled(); };
            later(15000,()=>{if(active(id))stalled();});
            try { view.speechSynthesis.speak(speech); }
            catch { if (active(id)) stalled(); }
        }
        // 整题还没发声才允许改用浏览器。分段中断时不能从头叠读或跳过缺失的词。
        function play([part,...remaining],deadline=now()+START_MS,previous=null,reuse=null) {
            const id=++attempt;
            const fallback=()=>{
                if (view.document?.hidden) return stalled();
                if (part?.split?.length && now()<deadline) {
                    // 同一段的组合和单词共用等待预算，避免慢网下每一层都等一次超时。
                    return play([...part.split,...remaining],deadline,previous);
                }
                return job.started?stalled():systemVoice();
            };
            const clip=getClip(part,manual,reuse);
            if (!clip) return fallback();
            job.clip=clip;
            const {audio}=clip;
            let segmentStarted=false;
            const failedPlay=(error,timeout=false)=>{
                if (!active(id)) return;
                if (error?.name==='NotAllowedError') {
                    // 部分移动浏览器只允许刚刚播放过的元素继续播。沿用它换源一次。
                    if (!previous || segmentStarted || reuse || previous===clip || view.document?.hidden) return blocked();
                    release(clip);
                    release(previous);
                    job.clip=null;
                    return play([part,...remaining],deadline,null,previous.audio);
                }
                job.clip=null;
                rejectClip(clip,timeout);
                // 媒体错误和 play() 拒绝可能同时到达。换段会使前一段的回调立即失效。
                if (segmentStarted) return stalled();
                previous ??= clip;
                fallback();
            };
            const playing=()=>{
                if (!active(id) || segmentStarted) return;
                segmentStarted=true;
                // 超时只能停止，不能把超时误判为播完而打开麦克风。
                later(30000,()=>{if(active(id))stalled();});
                markPlaying('youdao');
            };
            audio.onerror=failedPlay;
            audio.onplaying=playing;
            audio.onended=()=>{
                if (!active(id)) return;
                if (!segmentStarted) return stalled();
                if (!remaining.length) return complete(readSeparators(youdaoText(word)));
                // 只有最后一段真正播完才能进入自检或判分。中断、失焦或切题不补播。
                if (view.document?.hidden) return stalled();
                detach(audio);
                rewind(audio);
                audio.onerror=()=>rejectClip(clip);
                job.clip=null;
                play(remaining,now()+START_MS,clip);
            };
            if (remaining.length) warm(remaining[0]);
            const budget=Math.max(0,deadline-now());
            later(part.split?.length?Math.ceil(budget*0.6):budget,()=>failedPlay(null,true));
            try {
                audio.playbackRate=speed;
                audio.play()?.then(playing,failedPlay);
            }
            catch (error) { failedPlay(error); }
        }
        if (!sources.includes('youdao')) return systemVoice();
        const plan=youdaoParts(word,accent);
        // 某个单词也缺音时，下一遍从头用获准的浏览器语音，避免每次都只听到前半句。
        if (browser && view.speechSynthesis?.speak && view.SpeechSynthesisUtterance &&
            plan.some(part=>part.split?.length) && plan.some(missingPart)) return systemVoice();
        play(plan);
    }
    return {preload,speak,stop,clear};
}
