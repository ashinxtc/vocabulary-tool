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

// 有道对整句 "and slash or" 可能返回空音频。各段是同一题的顺序录音，不能当作备选地址。
function youdaoParts(word,accent) {
    if (!/[/／]/.test(word)) return [youdaoUrl(word,accent)].filter(Boolean);
    if (word.length>120) return [];
    const parts=word.split(/([/／])/).map(part=>part.trim()).filter(Boolean);
    const urls=parts.map(part=>youdaoUrl(/[/／]/.test(part)?'slash':part,accent));
    return urls.every(Boolean)?urls:[];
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
    function rejectClip(clip) {
        if (clips.get(clip.url)!==clip) return;
        failed.set(clip.url,now());
        if (failed.size>MAX_CLIPS) failed.delete(failed.keys().next().value);
        release(clip);
    }
    function getClip(url,retry) {
        if (!url) return null;
        if (failed.has(url)) {
            if (!retry && now()-failed.get(url)<RETRY_MS) return null;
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
            const audio=new view.Audio();
            clip={audio,url};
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

    function preload(words,source,accent='us') {
        if (source!=='youdao') return;
        const seen=new Set();
        for (const raw of words) {
            const word=spokenHeadword(raw);
            if (!word || seen.has(word)) continue;
            seen.add(word);
            getClip(youdaoParts(word,accent)[0],false);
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
        // 有道只在起播前允许回退。分段发音中断时不能切到另一种声音重复读题。
        function play([url,...remaining]) {
            const id=++attempt;
            const clip=getClip(url,manual);
            if (!clip) return job.started?stalled():systemVoice();
            job.clip=clip;
            const {audio}=clip;
            const failedPlay=error=>{
                if (!active(id)) return;
                if (error?.name==='NotAllowedError') return blocked();
                job.clip=null;
                rejectClip(clip);
                // 媒体错误和 play() 拒绝可能同时到达，仅当前尝试可以切到浏览器。
                if (job.started) return stalled();
                systemVoice();
            };
            let segmentStarted=false;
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
                play(remaining);
            };
            if (remaining.length) getClip(remaining[0],false);
            later(START_MS,failedPlay);
            try {
                audio.playbackRate=speed;
                audio.play()?.then(playing,failedPlay);
            }
            catch (error) { failedPlay(error); }
        }
        if (sources.includes('youdao')) play(youdaoParts(word,accent));
        else systemVoice();
    }
    return {preload,speak,stop,clear};
}
