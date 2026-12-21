import test from 'node:test';
import {checkPracticeSize,splitPractice,joinPractice,samePractice} from '../practice-store.mjs';
import assert from 'node:assert/strict';
import {uniqueVocabulary,completeMeanings,sourceGroups,resolveGroups,prepareOptions,checkedSentences} from '../vocabulary-import.mjs';
import {reviewPlan, memoryHistory, isIndependentRecall,comparePracticeDays,analysisPractice} from '../learning-data.mjs';
import {parseVocabularyText,unsupportedFileReason,prepareWorksheet,gradeWorksheet} from '../practice-input.mjs';
import {createPracticeHistory} from '../practice-history.mjs';
import { unresolvedSessions, sessionsFor, wrongSessions, buildSession, legacyNames, asHistory, masteryDates, timeMs, planMerge } from '../learning-data.mjs';

const now = new Date('2026-03-09T10:00:00Z');
const date = offset => new Date(+now + offset);
const a = {id:'pa',name:'A'};
const b = {id:'pb',name:'B'};
const word = (english, wasCorrect) => ({english, chinese:'义', wasCorrect, timeTakenSeconds:1});
const row = (id, profileName, correct = false) => ({id,profileName, startTime:date(-1000),endTime:now, sessionWords:[word('cat',correct)]});
const ids = rows => rows.map(r=>r.id);

test('输入示例、短语、制表符和带引号的中英文两列保留原义',()=>{
  const data=parseVocabularyText('\uFEFF英文,中文\r\napple 苹果\nice cream 冰淇淋\nget up\t起床\nThat’s enough#够了\n"hello, world","你好，世界"\nrock and roll\n');
  assert.equal(data.headerLine,1);
  assert.deepEqual(data.issues,[]);
  assert.deepEqual(data.words.map(w=>[w.english,w.chinese]),[
    ['apple','苹果'],['ice cream','冰淇淋'],['get up','起床'],["That's enough",'够了'],['hello, world','你好，世界'],['rock and roll',null]
  ]);
  assert.equal(parseVocabularyText('"English","Chinese"\napple,苹果').words.length,1);
  assert.equal(parseVocabularyText('take off　起飞').words[0].english,'take off');
});

test('不完整行列出原行号，旧版 Excel 明确提示转存，文本格式可选',()=>{
  const data=parseVocabularyText('English\tChinese\r\ncat\t猫\r\n\n#鸟\ndog#\n三\na\tb\tc\n�');
  assert.deepEqual(data.issues.map(i=>i.line),[4,5,6,7,8]);
  assert.deepEqual(data.words,[{english:'cat',chinese:'猫'}]);
  assert.equal(unsupportedFileReason({name:'a.xlsx'}),null);
  for (const name of ['a.XLS','a.xlsm']) assert.match(unsupportedFileReason({name}),/复制.*CSV/);
  for (const name of ['a.csv','a.tsv','a.txt','a.jpg','a.docx','a.pdf']) assert.equal(unsupportedFileReason({name}),null);
});

test('断练后按实际配额混合，任一分组不足自动补齐，切换到全部或过滤不丢词',()=>{
  const make=(prefix,n)=>Array.from({length:n},(_,i)=>({english:prefix+i,isOverdue:true,errorCount:prefix==='easy'?0:2,
    stage:prefix==='easy'?3:0,retentionRate:0.6-i/100,priority:(prefix==='hard'?200:100)+i}));
  const plan=(e,h,n,gap,filter)=>reviewPlan(new Map([...make('easy',e),...make('hard',h)].map(w=>[w.english,w])),
    [{...row('s','A'),endTime:date(-86400000*gap)}],n,now,filter);
  for(const [e,h,n,wantE,wantH] of [[20,10,15,10,5],[3,20,15,3,12],[20,2,15,13,2],[20,10,'all',20,10],[1,2,15,1,2]]){
    const p=plan(e,h,n,10);
    assert.deepEqual([p.familiarCount,p.focusCount],[wantE,wantH]);
    assert.equal(p.selected.length,wantE+wantH);
    assert.deepEqual(p.selected,p.pool.slice(0,wantE+wantH));
    assert.deepEqual(new Set(p.pool.map(w=>w.english)),new Set([...make('easy',e),...make('hard',h)].map(w=>w.english)));
    assert.equal(p.pool.length,e+h);
  }
  assert.equal(plan(20,10,15,1).selected[0].english,'hard9');
  assert.deepEqual(plan(20,10,15,7,new Set(['easy4','hard1'])).selected.map(w=>w.english),['hard1','easy4']);
});

test('归档对当前档案生效，可恢复；历史、全对场次和其他档案保持原样',()=>{
  const rows=[row('a1','A'),row('a2','A',true),row('b1','B'),row('b2','B',true)];
  const copy=structuredClone(rows);
  const profile={...a, wrongArchivedAt:now};
  assert.deepEqual(ids(sessionsFor(rows,profile,[profile,b])),['a1','a2']);
  assert.deepEqual(ids(wrongSessions(rows,profile,[profile,b])),[]);
  assert.deepEqual(ids(wrongSessions(rows,b,[profile,b])),['b1']);
  assert.deepEqual(ids(wrongSessions(rows,a,[a,b])),['a1']);
  assert.deepEqual(rows,copy);
  assert.deepEqual(ids(wrongSessions([...rows,{...row('a3','A'),savedAt:date(1)}],profile,[profile,b])),['a3']);
});

test('改名沿用文档 ID 和原始别名，重用旧名不继承他人的记录',()=>{
  const renamed={...a,name:'A2',legacyNames:legacyNames(a)};
  const other={id:'new',name:'A',legacyNames:[]};
  const rows=[row('r1','A'),{...row('r2','A'),profileId:'pa'},{...row('r3','A'),profileId:'new'},row('unassigned','A2')];
  assert.deepEqual(ids(sessionsFor(rows,renamed,[renamed,other])),['r1','r2']);
  assert.deepEqual(ids(sessionsFor(rows,other,[renamed,other])),['r3']);
  assert.deepEqual(ids(sessionsFor(rows,other,[{...renamed,archivedAt:now},other])),['r3']);
  assert.deepEqual(ids(sessionsFor(rows,null,[])),[]);
  assert.deepEqual(ids(sessionsFor(rows,a,[a,{id:'collision',name:'A'}])),['r2']);
});

test('逐词汇总只接受布尔判定，未作答、缺失、空场次不计错',()=>{
  const params={owner:{userId:'uid',profileId:a.id,profileName:a.name},details:{practiceMode:'听音盲默'},start:date(-3000),end:now};
  const saved=buildSession({...params,words:[word('cat',true),word('dog',false),word('bird',null),word('tea',undefined)]});
  assert.deepEqual(saved.sessionWords.map(x=>x.english),['cat','dog']);
  assert.equal(saved.profileId,'pa');
  assert.deepEqual([saved.score,saved.totalWords,saved.accuracy,saved.totalDurationSeconds],[1,2,0.5,3]);
  assert.equal(buildSession({...params,words:[word('cat',null)]}),null);
  assert.equal(buildSession({...params,words:[word('cat',true)],start:null}),null);
});

test('异常旧卡片保留原文，显示为未评分，排除异常时长和假错题',()=>{
  const old={...row('card','A'),practiceMode:'单词卡复习',score:1,accuracy:1,startTime:null,totalDurationSeconds:1797768000};
  const original=structuredClone(old);
  const shown=asHistory(old);
  assert.equal(shown.sessionWords[0].wasCorrect,null);
  assert.equal(shown.totalDurationSeconds,null);
  assert.equal(shown.accuracy,null);
  assert.equal(wrongSessions([old],a,[a]).length,0);
  assert.deepEqual(old,original);
  assert.equal(timeMs(null),null);
});

test('熟记只使用当前档案的记录，后续错误解除保护',()=>{
  const rows=[{...row('m','A',true),practiceMode:'标记熟记'},row('b','B')];
  assert.equal(masteryDates(sessionsFor(rows,a,[a,b])).get('cat'),+now);
  assert.equal(masteryDates(sessionsFor(rows,b,[a,b])).has('cat'),false);
  const wrong={...row('wrong','A'),endTime:date(10)};
  for(const history of [[wrong,rows[0]],[rows[0],wrong]])assert.equal(masteryDates(history).has('cat'),false);
});

test('同步合并映射新档案 ID，保留同一时刻不同练习，重复合并不重复写入',()=>{
  const src=[{...row('1','A'),profileId:'pa'}, {...row('2','A',true),profileId:'pa'}];
  const destProfile={name:'A',id:'another'};
  const dest=[{...row('orig','A'),profileId:'another'}];
  const merge=planMerge([a],src,[destProfile],dest,'uid');
  assert.equal(merge.sessions.length,1);
  assert.equal(merge.sessions[0].profileId,'another');
  assert.equal(merge.sessions[0].sessionWords[0].wasCorrect,true);
  assert.equal(planMerge([a],src,[destProfile],[...dest,...merge.sessions],'uid').sessions.length,0);
  assert.equal(planMerge([a],src,[],[],'uid').profiles[0].id,'pa');
  assert.equal(src[0].profileId,'pa');
});

test('同步遇到相同文档 ID 的不同练习、旧名归属不明或重名冲突时暂停',()=>{
  const original=[row('one','A')];
  const copy=structuredClone(original);
  assert.throws(()=>planMerge([a],original,[a],[row('one','A',true)],'uid'),/记录冲突/);
  assert.throws(()=>planMerge([b],original,[],[],'uid'),/无法确定/);
  assert.throws(()=>planMerge([a],original,[{name:'A',id:'aa'},{name:'A',id:'ab'}],[],'uid'),/重名/);
  assert.deepEqual(original,copy);
});

test('旧版只存汇总的看词打字保留已知分数，无法核对的分数保持未知',()=>{
  const legacy={...row('t','A'),practiceMode:'看词打字练习',sessionWords:[],score:3,totalWords:4,accuracy:0.75};
  const shown=asHistory(legacy);
  assert.deepEqual([shown.summaryOnly,shown.accuracy,shown.totalWords,shown.score],[true,0.75,4,3]);
  assert.deepEqual(shown.sessionWords,[]);
  assert.equal(wrongSessions([legacy],a,[a]).length,0);
  for(const bad of [{score:7},{score:-1},{accuracy:0},{totalWords:0},{totalWords:null},{sessionWords:null},{practiceMode:'单词卡复习'}]){
    assert.equal(asHistory({...legacy,...bad}).score,null);
  }
  const other={...legacy,id:'t2',score:2,accuracy:0.5};
  assert.deepEqual(ids(planMerge([a],[legacy],[a],[other],'uid').sessions),['t']);
  assert.throws(()=>planMerge([a],[{...legacy,sessionWords:null}],[],[],'uid'),/暂停合并/);
});

test('离线副本时间兼容两类时间戳格式，未知日期不能用来跨文档去重',()=>{
  const sec=Math.floor(+now/1000);
  for(const t of [{seconds:sec,nanoseconds:5000000},{_seconds:sec,_nanoseconds:5000000}]) {
    assert.equal(timeMs(t),+now+5);
  }
  assert.equal(timeMs({seconds:sec}),null);
  const missing={...row('old','A'),startTime:null,endTime:null};
  assert.equal(planMerge([a],[missing],[a],[{...missing,id:'another'}],'uid').sessions.length,1);
  assert.equal(planMerge([a],[missing],[a],[missing],'uid').sessions.length,0);
});

test('跟打、选项题和卡片只记录练习，旧名称可识别，未知题型不假定为独立回忆',()=>{
    const base={endTime:now,sessionWords:[{english:' Tea ',wasCorrect:true}]};
    for(const practiceMode of ['看词打字练习','看词打字复习','系统词库 (看词打字·每词5遍)','错题攻坚 (看词打字)','单词卡复习','选择题复习','单词选择题','AI 句子填空','错题当场攻坚',null]){
        const history=[{...base,practiceMode,sessionWords:Array(5).fill(base.sessionWords[0])}];
        const original=structuredClone(history);
        const stat=memoryHistory(history).get('tea');
        assert.deepEqual([stat.totalCount,stat.stage,stat.recallDays,stat.chinese],[5,0,0,null]);
        assert.deepEqual(history,original);
    }
    for(const practiceMode of ['单词库拼写','单词拼写','听音盲默','间隔复习拼写','新词录入 (看中文拼写)','错题攻坚 (听音盲默)']){
        assert.ok(isIndependentRecall({practiceMode}));
        assert.equal(isIndependentRecall({practiceMode,mode:'typing-words'}),false);
    }
});

test('同一词跨场每天最多晋级一次，错后重测不跳级，跨日连续回忆最多第五阶段',()=>{
    const sample=(day,ok=true,mode='dictation')=>({mode,endTime:new Date(2026,1,day,12),
        sessionWords:Array(3).fill({english:'CAT',wasCorrect:ok})});
    const stat=rows=>memoryHistory(rows).get('cat');
    const start=[sample(1),sample(1,true,'spelling'),sample(2),sample(2,true,'typing-words')];
    const results=stat(start);
    assert.deepEqual([results.stage,results.totalCount,results.recallDays],[2,12,2]);
    const missed=[...start,sample(3,false),sample(3),sample(3,false),sample(3,true,'mcq')];
    for(const rows of [missed,missed.slice().reverse()]){
        const s=stat(rows);
        assert.deepEqual([s.stage,s.missedDays,s.recallDays,s.errorCount,s.lastWasCorrect],[0,1,3,6,false]);
    }
    const next=sample(4);
    assert.equal(stat([...missed,next]).stage,1);
    const many=[...missed,next,...Array.from({length:6},(_,i)=>sample(5+i))];
    assert.equal(stat(many).stage,5);
    assert.deepEqual(stat([...many,{...sample(11,false),endTime:null}]),stat(many));
});

test('保留文档标题、编号、词性与表格里的短语，输出逐行缺失和不等长分组',()=>{
    const text='Unit 1 School\n1. take off v. 起飞\n## 出行\n|English|Chinese|\n|---|---|\n|go home|回家|\n• read a book 读书\n[未识别]\napple#苹果';
    const parsed=parseVocabularyText(text);
    assert.deepEqual(parsed.issues.map(i=>i.line),[8]);
    assert.deepEqual(parsed.words.map(w=>[w.english,w.chinese]),[['take off','起飞'],['go home','回家'],['read a book','读书'],['apple','苹果']]);
    const {rows}=uniqueVocabulary(parsed.words,parsed.sections);
    const groups=sourceGroups(rows,parsed.headings,'课本').subsets;
    assert.deepEqual(groups.map(g=>[g.name,g.words.map(w=>w.english)]),[['Unit 1 School',['take off']],['出行',['go home','read a book','apple']]]);
    assert.equal(groups.reduce((n,g)=>n+g.words.length,0),4);
    assert.throws(()=>sourceGroups([...rows,{english:'odd',section:null}],parsed.headings,'课本'),/标题之前/);
    assert.throws(()=>sourceGroups(rows,[...parsed.headings,{name:'空单元'}],'课本'),/缺少/);
    assert.match(unsupportedFileReason({name:'x.jpg',size:10*1024*1024+1}),/10 MB/);
    assert.match(unsupportedFileReason({name:'x.doc'}),/DOCX/);
});

test('同一单元合并重复词并保留原义，跨单元不丢词，冲突须显式修订',()=>{
    const words=[{english:'ice  cream'},{english:'ICE CREAM',chinese:'冰淇淋'},{english:'ice cream',chinese:'冰激凌'}];
    const got=uniqueVocabulary(words,['A','A','B']);
    assert.deepEqual(got.rows,[{english:'ice cream',chinese:'冰淇淋',section:'A'},{english:'ice cream',chinese:'冰激凌',section:'B'}]);
    assert.deepEqual(got.duplicates,['ice cream']);
    assert.throws(()=>uniqueVocabulary(words),/不同释义/);
    assert.throws(()=>uniqueVocabulary([{chinese:'缺失'}]),/缺少英文/);
    assert.deepEqual(uniqueVocabulary([{english:'Test'}]).rows,[{english:'Test',chinese:null,section:null}]);
});

test('翻译分批逐词对齐，拒绝重复、无中文、漏词及多余结果，失败仍保留原文',async()=>{
    const rows=Array.from({length:84},(_,i)=>({english:'word'+i,chinese:i===0?'原义':null}));
    const before=structuredClone(rows), batches=[];
    const result=await completeMeanings(rows,async names=>{
        batches.push(names);
        if(batches.length===3)throw Error('超时');
        return [...names.filter(w=>w!=='word2').reverse().map(english=>({english,chinese:english==='word3'?'word':'译'+english})),
            {english:'WORD1',chinese:'重复'},{english:'foreign',chinese:'额外'}];
    });
    assert.deepEqual(batches.map(g=>g.length),[40,40,3]);
    assert.deepEqual(batches.flat(),rows.slice(1).map(w=>w.english));
    assert.equal(result.failure,'超时');
    assert.deepEqual(result.missing,['word1','word2','word3','word81','word82','word83']);
    assert.deepEqual(result.words,rows.map((w,i)=>({...w,chinese:i===0?'原义':i>=4&&i<=80?'译word'+i:null})));
    assert.deepEqual(rows,before);
});

test('AI 分组按编号逐词还原，拒绝重复、越界、遗漏、空单元与重名',()=>{
    const rows=['a','b','c','d'].map(english=>({english,chinese:'原义'+english}));
    const check=(indices)=>resolveGroups(rows,{libraryName:'分组',subsets:indices.map((list,i)=>({name:'类'+i,indices:list}))});
    const plan=check([[4],[2,3,1]]);
    assert.deepEqual(plan.subsets.flatMap(g=>g.words),[rows[3],rows[1],rows[2],rows[0]]);
    for(const invalid of [[[1,1,2,3]],[[1,2,3,5]],[[1,2],[3]],[[1,2,3,4],[]],[['1',2,3,4]]])
        assert.throws(()=>check(invalid),/分组/);
    assert.throws(()=>resolveGroups(rows,{libraryName:'fn',subsets:[{name:'unit',indices:[1]},{name:'UNIT',indices:[2,3,4]}]}),/重复/);
});

test('主模型漏题或提供中文干扰项时只补缺题，两次失败也保证每题四个英文选项且答案唯一',async()=>{
    const rows=['cat','dog','garden'].map(english=>({english,chinese:'原义'}));
    let backup;
    await prepareOptions(rows,async()=>[{original_word:'CAT',distractors:['cap','cut','cot']},{original_word:'dog',distractors:['鸭','牛','羊']}],
        async pending=>{
            backup=pending.map(w=>w.english);
            return [{original_word:'Dog',distractors:['dog','fog','frog','log']}];
        },async ()=>{throw Error('超时');});
    assert.deepEqual(backup,['dog','garden']);
    for(const w of rows){
        assert.equal(w.mcOptions.length,4);
        const keys=w.mcOptions.map(o=>o.english.toLowerCase());
        assert.equal(new Set(keys).size,4);
        assert.ok(keys.every(k=>/^[a-z]+$/.test(k)));
        assert.deepEqual(w.mcOptions.filter(o=>o.english===w.english),[{english:w.english,chinese:'原义'}]);
    }
    assert.deepEqual(rows[0].mcOptions.slice(1).map(o=>[o.english,o.chinese]),[['cap',null],['cut',null],['cot',null]]);
    assert.deepEqual(rows[1].mcOptions.map(o=>o.english),['dog','fog','frog','log']);
});

test('填空题按原词还原顺序和提示，拒绝重复、缺词、多个空格及选项不足',()=>{
    const rows=['one','two'].map(english=>({english,chinese:'原义'}));
    const reply=rows.map(w=>({word:w.english,sentence:'Try ___ now.',distractors:['dog','cat','bear'],chinese:'错义'}));
    assert.deepEqual(checkedSentences(rows,[reply[1],reply[0]]).map(r=>[r.word,r.chinese]),[['one','原义'],['two','原义']]);
    for(const invalid of [[reply[0]],[reply[1],reply[1]],[reply[0],{...reply[1],sentence:'__ and __'}],[reply[0],{...reply[1],distractors:['cat','CAT','two']}]]){
        assert.throws(()=>checkedSentences(rows,invalid),/填空题/);
    }
});

test('趋势需要两组完整练习日，按答对题次加权，遗漏日不补零',()=>{
    const days=[[10,0],[1,1],[1,1],[1,1],[1,1],[10,10]].map(([words,correct])=>({words,correct}));
    for(let n=0;n<6;n++)assert.equal(comparePracticeDays(days.slice(0,n)),null);
    const trend=comparePracticeDays([{words:10,correct:7},...days,{words:0,correct:0}]);
    assert.deepEqual(trend.previous,{attempts:12,correct:2,accuracy:2/12});
    assert.deepEqual(trend.recent,{attempts:12,correct:12,accuracy:1});
    assert.equal(trend.difference,1-2/12);
});

test('拼写建议排除保护期和缺少提示的词，逐词去重且最多十个',()=>{
    const allStats=Array.from({length:15},(_,i)=>({english:'e'+i,chinese:i===1?null:'义',protectedByMark:i===2,isOverdue:true}));
    const plan=analysisPractice(allStats.slice(0,4),[allStats[3],allStats[14]],{allStats,pool:allStats});
    assert.deepEqual(plan.missing,['e1']);
    assert.deepEqual(plan.selected.map(w=>w.english),['e0','e3','e14','e4','e5','e6','e7','e8','e9','e10']);
    assert.deepEqual(plan.selected.slice(0,4).map(w=>w.reason),['薄弱词','薄弱词','待自测','到期复习']);
});

test('旧随机副本改名后重用原名，只复用已证实的档案，不移交给同名新人',()=>{
  const src={...row('src','A'),userId:'uid'};
  const profiles=[{id:'renamed',name:'新名',legacyNames:['A']},{id:'new',name:'A',legacyNames:[]}];
  const old={...src,id:'random'};
  const origin=structuredClone([src,old,profiles]);
  const plan=planMerge([a],[src,{...src,id:'extra',startTime:date(2000)}],profiles,[old],'uid');
  assert.deepEqual(plan.bindings,[{id:'pa',targetId:'renamed'}]);
  assert.deepEqual(plan.sessions.map(x=>[x.id,x.profileId]),[['extra','renamed']]);
  assert.deepEqual([src,old,profiles],origin);
  assert.throws(()=>planMerge([a],[src],profiles,[],'uid'),/冲突/);
  assert.throws(()=>planMerge([a],[src],profiles,[old,{...old,id:'other',profileId:'new'}],'uid'),/冲突/);
  assert.throws(()=>planMerge([a],[src],profiles,[old],'uid',[{id:'pa',targetId:'new'}]),/冲突/);
});

test('改名后重新合并凭原 ID 或固定映射，新旧场次不会抢用同一个副本',()=>{
  const src={...row('1','A'),profileId:a.id,userId:'uid'};
  const target={id:'target',name:'A',legacyNames:[]};
  const first=planMerge([a],[src],[target],[],'uid');
  const renamed=[{...target,name:'另一个名字'},{id:'new',name:'A',legacyNames:[]}];
  const next={...src,id:'2'};
  assert.deepEqual(planMerge([a],[next,src],renamed,first.sessions,'uid').sessions.map(s=>[s.id,s.profileId]),[['2','target']]);
  assert.deepEqual(planMerge([a],[next],renamed,[],'uid',first.bindings).sessions.map(s=>s.profileId),['target']);
  assert.equal(planMerge([a],[src],renamed,first.sessions,'uid',first.bindings).sessions.length,0);
  assert.throws(()=>planMerge([a],[src],[],[],'uid',first.bindings),/冲突/);
});

test('长释义跟打分段按原顺序合成一次练习，异常或缺段时整场暂缓计分',()=>{
  const words=Array.from({length:2000},(_,i)=>({english:'term'+String(i).padStart(4,'0'),chinese:'这是一个用于英语词汇释义长度测试的示例。'.repeat(2)+i}));
  const answers=words.flatMap((w,i)=>Array.from({length:5},(_,j)=>({...w,wasCorrect:(i+j)%3!==0,timeTakenSeconds:j/10})));
  const record=buildSession({owner:{userId:'uid',profileId:a.id,profileName:a.name},start:date(-1000),end:now,
    details:{mode:'typing-words',practiceMode:'系统词库 (看词打字)'},words:answers});
  assert.equal(answers.reduce((sum,w)=>sum+Buffer.byteLength(w.english)+Buffer.byteLength(w.chinese),0),1314450);
  const parts=splitPractice('original',record);
  assert.ok(parts.length>1);
  for(const p of parts)assert.ok(Buffer.byteLength(JSON.stringify(p.data))<1048576);
  const docs=parts.map(({id,data})=>({id,...data})).reverse();
  const legacy=row('before','A');
  const result=joinPractice([legacy,...docs]);
  assert.deepEqual(result,{sessions:[legacy,{id:'original',...record}],incomplete:[]});
  assert.deepEqual(result.sessions[1].sessionWords,answers);
  assert.equal(result.sessions[1].score,answers.reduce((n,w)=>n+Number(w.wasCorrect),0));
  assert.equal(sessionsFor(result.sessions,a,[a]).length,2);
  assert.ok(samePractice(record,result.sessions[1]));
  for(const partial of [docs.slice(1),docs.concat([docs[0]]),[{...docs[0],profileId:'another'},...docs.slice(1)]]){
    assert.deepEqual(joinPractice([legacy,...partial]),{sessions:[legacy],incomplete:['original']});
  }
  assert.throws(()=>checkPracticeSize(words,50),/减少/);
  assert.throws(()=>checkPracticeSize([{english:'A',chinese:'中文'.repeat(100000)}]),/分组/);
});

test('直弯撇号在判题、掌握、复习和分析中只算一个词，显示保留原拼写',()=>{
    const source=['don’t',"don't"].map((english,i)=>({practiceMode:'单词拼写',mode:'spelling',
        endTime:date(-1000+i),sessionWords:[{english,chinese:'不要',wasCorrect:!!i}]}));
    const stats=memoryHistory(source);
    assert.equal(stats.size,1);
    const entry=stats.get("don't");
    assert.deepEqual([entry.english,entry.totalCount,entry.errorCount],['don’t',2,1]);
    const planned=reviewPlan(stats,source,15,now,new Set(["don't"]));
    assert.equal(planned.allStats.length,1);
    assert.equal(planned.allStats[0].totalCount,2);
    assert.equal(masteryDates([{...source[1],practiceMode:'标记熟记',sessionWords:[{english:'don’t',wasCorrect:true}]}]).has("don't"),true);
});

test('增量历史与全量核对一致，覆盖旧档案、冲突旧名、改名、切换、归档和缺段补回',()=>{
    const index=createPracticeHistory();
    const split=[0,1].map(i=>({
        ...row(i?'part_part_1':'part','A',i===1),profileId:a.id,
        totalWords:2,score:1,accuracy:0.5,sessionPart:{id:'part',index:i,count:2}
    }));
    const source=[row('legacy','A'),{...row('unassigned','Z'),endTime:null},row('another','B'),
        {...row('missing','B'),sessionWords:null},{...row('alias','A'),profileId:b.id},
        {...row('summary','A'),sessionWords:[],practiceMode:'看词打字练习',totalWords:3,score:1},
        {...row('card','A'),practiceMode:'单词卡复习',score:1},split[1]];
    const originals=structuredClone(source);
    const doc=({id,...data})=>({id,data:()=>data});
    index.apply({docs:source.map(doc)});
    let records=[...source];
    const compare=(profiles=[a,b])=>{
        const {sessions,incomplete}=joinPractice(records);
        sessions.sort((x,y)=>(timeMs(y.endTime)??-Infinity)-(timeMs(x.endTime)??-Infinity));
        const full=sessions.map(asHistory);
        assert.deepEqual(index.sessions,full);
        for(const profile of [...profiles,null]){
            const {rows,wrong}=index.view(profiles,profile);
            const expected=sessionsFor(sessions,profile,profiles);
            assert.deepEqual(rows,expected);
            assert.deepEqual(wrong,wrongSessions(sessions,profile,profiles));
            assert.deepEqual(memoryHistory(rows),memoryHistory(expected));
            assert.deepEqual(masteryDates(rows),masteryDates(expected));
            assert.deepEqual(index.counts,{
                incomplete:incomplete.length,unresolved:unresolvedSessions(sessions,profiles).length,
                noDetails:full.filter(s=>!s.sessionWords.length && !s.summaryOnly).length,
                undated:full.filter(s=>timeMs(s.endTime)===null).length
            });
        }
    };
    const update=(type,item,newIndex)=>{
        const oldIndex=records.findIndex(s=>s.id===item.id);
        if(oldIndex>=0)records.splice(oldIndex,1);
        if(newIndex>=0)records.splice(newIndex,0,item);
        const change={type,doc:doc(item),oldIndex,newIndex};
        assert.ok(index.apply({docChanges:()=>[change],get docs(){assert.fail('不应解码未变文档')}}));
        compare();
    };
    compare();
    assert.equal(index.counts.incomplete,1);
    update('added',split[0],3);
    assert.equal(index.counts.incomplete,0);
    compare([{...a,wrongArchivedAt:now},b]);
    compare([{...a,archivedAt:now},b]);
    compare([{...a,name:'C',legacyNames:['A','C']},{...b,legacyNames:['B','A']}]);
    compare([{...a,name:'C',legacyNames:['A','C']},b]);
    compare();
    update('modified',{...source[0],profileId:b.id,endTime:date(100)},records.length-1);
    update('removed',split[1],-1);
    update('added',{...split[1],score:0},0);
    assert.equal(index.counts.incomplete,1);
    update('modified',split[1],0);
    update('removed',split[0],-1);
    update('removed',split[1],-1);
    assert.equal(index.counts.incomplete,0);
    update('removed',source[1],-1);
    assert.deepEqual(source,originals);
});

test('只读取变化的文档，忽略待确认、回滚与空通知，其他档案更新不重算当前档案',()=>{
    const history=createPracticeHistory(), profiles=[a,b], reads=[];
    const doc=(id,profileName,pending=false)=>({id,metadata:{hasPendingWrites:pending},data(){
        reads.push(id);return row(id,profileName);
    }});
    const apply=(...changes)=>history.apply({docChanges:opts=>{
        assert.equal(opts.includeMetadataChanges,true);
        return changes.map(([type,doc,oldIndex,newIndex])=>({type,doc,oldIndex,newIndex}));
    }});
    history.apply({docs:[doc('a','A'),doc('x','B',true)]});
    const initial=history.view(profiles,a);
    assert.deepEqual(ids(history.sessions),['a']);
    assert.equal(apply(['removed',doc('x','B'),1,-1]),false);
    assert.equal(apply(['added',doc('b','B'),-1,0],['added',doc('c','A',true),-1,1]),true);
    assert.equal(history.view(profiles,a),initial);
    assert.deepEqual(reads,['a','b']);
    assert.deepEqual(ids(history.sessions),['b','a']);
    assert.equal(apply(['modified',doc('c','A'),1,1]),true);
    assert.deepEqual(ids(history.view(profiles,a).rows),['c','a']);
    assert.equal(apply(),false);
    assert.deepEqual(reads,['a','b','c']);
    assert.deepEqual(ids(history.sessions),['b','c','a']);
    history.apply({docs:[doc('old','B')]});
    assert.deepEqual(ids(history.sessions),['old']);
    assert.deepEqual(history.view(profiles,a).rows,[]);
});

test('旧版改名后复用姓名，练习早于新档案时只列为待核实，不能写入合并副本',()=>{
  const roster=[{id:'original',name:'新名',createdAt:date(-86400000)},{id:'new',name:'旧名',createdAt:date(86400000)}];
  const old={...row('old','旧名'),userId:'device',savedAt:date(172800000)};
  const owned={...old,id:'stable',profileId:'original'};
  const source=[old,owned], before=structuredClone({source,roster});
  assert.deepEqual(unresolvedSessions(source,roster),['old']);
  assert.deepEqual(roster.map(p=>ids(sessionsFor(source,p,roster))),[['stable'],[]]);
  assert.throws(()=>planMerge(roster,source,[],[],'device'),/无法确定所属档案/);
  const index=createPracticeHistory();
  index.apply({docs:source.map(({id,...fields})=>({id,data:()=>fields}))});
  assert.deepEqual(roster.map(p=>ids(index.view(roster,p).rows)),[['stable'],[]]);
  assert.equal(index.counts.unresolved,1);
  const verified=[{...roster[0],legacyNames:['旧名']},{...roster[1],legacyNames:[]}];
  assert.deepEqual(verified.map(p=>ids(index.view(verified,p).rows)),[['old','stable'],[]]);
  assert.equal(index.counts.unresolved,0);
  assert.deepEqual(planMerge(verified,source,[],[],'device').sessions.map(s=>[s.id,s.profileId]),
      [['old','original'],['stable','original']]);
  assert.deepEqual({source,roster},before);
});

test('旧记录的创建时间检查兼容时间戳和缺失字段，时间不用于筛选重名，明确 ID 优先',()=>{
  const profile={...a,createdAt:{seconds:100,nanoseconds:500000000}};
  const source=[
    {id:'before',startTime:100499,endTime:100500},
    {id:'onlyEnd',endTime:{_seconds:100,_nanoseconds:499000000}},
    {id:'onlyStart',startTime:new Date(100499)},
    {id:'unknown',startTime:'invalid',endTime:null,savedAt:200000},
    {id:'equal',startTime:100500,endTime:new Date(100500)},
    {id:'after',endTime:new Date(100501).toISOString()},
    {id:'explicit',profileId:a.id,endTime:100000},
    {id:'wrongId',profileId:b.id,endTime:110000}
  ].map(fields=>({profileName:'A',...fields}));
  assert.deepEqual(unresolvedSessions(source,[profile]),['before','onlyEnd','onlyStart','unknown','wrongId']);
  assert.deepEqual(ids(sessionsFor(source,profile,[profile])),['equal','after','explicit']);
  assert.deepEqual(unresolvedSessions(source,[a]),['wrongId']);
  const ambiguous=[profile,{...b,name:'A',createdAt:120000}];
  assert.deepEqual(unresolvedSessions([source[5]],ambiguous),['after']);
  assert.throws(()=>planMerge([a],[{...row('copy','A'),startTime:500,endTime:1000}],[profile],
    [{...row('copy','A'),startTime:500,endTime:1000}],'device'),/记录冲突/);
});

test('源或目标中已存在重名时暂停整批合并，归档重名和仅格式相近的姓名不自动关联',()=>{
  const source=[a,{...b,name:' Ａ '}],target=[{id:'x',name:'A'},{id:'y',name:'a',archivedAt:now}];
  const original=structuredClone({source,target});
  assert.throws(()=>planMerge(source,[],[],[],'uid'),/重名/);
  assert.throws(()=>planMerge([a],[],target,[],'uid'),/重名/);
  assert.throws(()=>planMerge([a],[],[target[1]],[],'uid'),/冲突/);
  assert.throws(()=>planMerge([a],[],[{id:'x',name:'Ａ'}],[],'uid'),/冲突/);
  assert.deepEqual({source,target},original);
});

test('读档案时事务关闭只重试一次，重查授权和名册，提交结果不明时不重放',async()=>{
  const {default:{manageProfile}}=await import('../functions/access.js');
  const closed=()=>Object.assign(Error('读事务中断'),{code:3,details:'Transaction is invalid or closed.'});
  const prepare=mode=>{
    const log=[],profiles={doc:()=>({id:'student'})};
    let attempt=0;
    const db={
      collection:()=>profiles,doc:path=>path,
      async runTransaction(callback){
        attempt++;
        const value=await callback({
          async get(ref){
            if(ref===profiles){
              log.push('名册');
              if(mode==='bad')throw Object.assign(Error('参数无效'),{code:3,details:'Bad parameter'});
              if(mode==='busy')throw Object.assign(Error('事务冲突'),{code:10});
              if(mode==='always' || (mode!=='ack' && attempt===1))throw closed();
              return {docs:mode==='duplicate'?[{id:'other',data:()=>({name:'学员'})}]:[]};
            }
            if(ref.includes('/members/')){
              log.push('授权');
              return {exists:true,data:()=>({revokedAt:mode==='revoke' && attempt===2?new Date():null})};
            }
            log.push('版本');
          },
          create(){log.push('新建')},set(){log.push('更新版本')}
        });
        log.push('提交');
        if(mode==='ack')throw closed();
        return value;
      }
    };
    return {log,run:()=>manageProfile({db,uid:'user',data:{kind:'create',space:'team',name:'学员'}})};
  };
  const reads=['授权','版本','名册'],writes=['新建','更新版本','提交'];
  const okay=prepare('recover');
  assert.deepEqual(await okay.run(),{id:'student',name:'学员'});
  assert.deepEqual(okay.log,[...reads,...reads,...writes]);
  for(const [mode,reason,expected] of [
    ['always',{status:409},[...reads,...reads]],['duplicate',{status:409},[...reads,...reads]],
    ['revoke',{status:403},[...reads,'授权']],['busy',{status:409},reads],
    ['bad',{code:3,details:'Bad parameter'},reads],['ack',{code:3},[...reads,...writes]]
  ]){
    const attempt=prepare(mode);
    await assert.rejects(attempt.run(),reason);
    assert.deepEqual(attempt.log,expected,mode);
  }
});

function sampleDraft(){
  const owner={userId:'one',path:'local/users/one',profileId:'a',profileName:'学员'};
  const id='00112233-1000-4000-9000-112233445566';
  const summary={id,owner:{...owner},kind:'quiz',total:4,index:3,answered:3,revision:7,updatedAt:Date.now()};
  const paper={id,owner:{...owner},kind:'quiz',details:{mode:'spelling',source:'library',practiceMode:'单词拼写'},
    startedAt:Date.now()-20000,typing:false,repetitions:1,
    questions:['tea','pear','apple','cat'].map(english=>({english,chinese:null}))};
  const steps=[{index:3,revision:7,elapsed:11000,questionMs:400,input:'ca',correcting:false,listening:true},
    ...[true,true,false].map((wasCorrect,index)=>({index,wasCorrect,timeTakenSeconds:index+1,answerMode:index?'dictation':'spelling'}))];
  return {id,owner,saved:{summary,paper,steps}};
}

test('草稿从逐题原件重建成绩、连击、提示与输入，不改写题面，不把未答题计入结算',async()=>{
  const {decodePracticeDraft}=await import('../practice-store.mjs');
  const {id,owner,saved}=sampleDraft();
  saved.summary.score=999;
  const before=structuredClone(saved);
  const result=decodePracticeDraft(saved,owner,id);
  assert.deepEqual([result.score,result.combo,result.best,result.cursor.input],[2,0,2,'ca']);
  assert.deepEqual(result.items.map(w=>[w.english,w.chinese,w.wasCorrect,w.timeTakenSeconds]),[
    ['tea',null,true,1],['pear',null,true,2],['apple',null,false,3],['cat',null,null,null]
  ]);
  const record=buildSession({owner,details:saved.paper.details,start:new Date(saved.paper.startedAt),end:new Date(),words:result.items});
  assert.deepEqual([record.mode,record.totalWords,record.score],['mixed',3,2]);
  assert.deepEqual(saved,before);
});

test('拒绝跨身份、跨路径、跨档案、编号错配、题面丢失及作答断档的草稿，保留原件',async()=>{
  const {decodePracticeDraft}=await import('../practice-store.mjs');
  const {id,owner,saved}=sampleDraft();
  const changes=[
    s=>s.paper.owner.userId='other',s=>s.summary.owner.path='other',s=>s.paper.owner.profileId='b',
    s=>s.summary.id='other',s=>s.paper.id='other',s=>s.steps[0].revision--,s=>s.steps[0].index++,
    s=>s.paper.questions.pop(),s=>s.steps.splice(1,1),s=>s.steps[1].index=1,s=>s.steps[1].wasCorrect=null,
    s=>s.steps[2].timeTakenSeconds=-1,s=>s.summary.index=-1,s=>s.steps[0].correcting=true,
    s=>s.paper.kind='cards',s=>s.paper.questions[0].english=null,s=>s.steps[0].input=undefined,
    s=>s.paper.details.mode='flashcard',s=>s.paper.details.practiceMode='标记熟记',s=>s.paper.repetitions=4
  ];
  for(const change of changes){
    const copy=structuredClone(saved);change(copy);
    const before=structuredClone(copy);
    assert.throws(()=>decodePracticeDraft(copy,owner,id),/核对/);
    assert.deepEqual(copy,before);
  }
  for(const field of ['userId','path','profileId'])
    assert.throws(()=>decodePracticeDraft(saved,{...owner,[field]:'other'},id),/核对/);
});

test('草稿使用权按场次隔离，第二页不能同时接管，释放后可继续',async()=>{
  const {claimPracticeDraft}=await import('../practice-store.mjs');
  const keys=new Set();
  const locks={async request(name,{ifAvailable},callback){
    assert.equal(ifAvailable,true);
    if(keys.has(name))return callback(null);
    keys.add(name);
    try{await callback({name});}finally{keys.delete(name);}
  }};
  const a=await claimPracticeDraft(locks,'a'),b=await claimPracticeDraft(locks,'b');
  assert.equal(await claimPracticeDraft(locks,'a'),null);
  assert.equal(keys.size,2);
  a();await Promise.resolve();
  const c=await claimPracticeDraft(locks,'a');
  assert.equal(typeof c,'function');
  b();c();await Promise.resolve();
  assert.equal(keys.size,0);
});

test('生成试卷保留词序和所有同义答案，明确列出重复和缺失，题面不抄出英文',()=>{
    const entries=[
        {english:'large',chinese:'大的'},{english:'Big',chinese:'大的'},{english:' BIG ',chinese:'大的'},
        {english:'apple',chinese:'苹果 Apple'},{english:'a+b',chinese:'求和 a+b'},
        {english:'other',chinese:null},{english:'mango',chinese:'未获取'},{chinese:'遗漏英文'}
    ];
    const original=structuredClone(entries);
    const {questions,duplicates,missing}=prepareWorksheet(entries);
    assert.deepEqual(questions.map(q=>[q.chinese,q.accepted]),[
        ['大的',['large','Big']],['苹果 ____',['apple']],['求和 ____',['a+b']]
    ]);
    assert.deepEqual(duplicates,[2]);
    assert.deepEqual(missing,[{index:5,english:'other',chinese:null},{index:6,english:'mango',chinese:'未获取'},
        {index:7,english:null,chinese:'遗漏英文'}]);
    assert.deepEqual(entries,original);
});

test('在线交卷沿用拼写归一化，词组和可接受答案通过，空题和答错进入记忆统计，原有草稿不改写',()=>{
    const {questions}=prepareWorksheet(parseVocabularyText("large#大的\nbig#大的\nthat's enough#够了\ncat#猫\ndog#狗").words);
    const draft=questions.map((q,i)=>({...q,response:['BIG',' That’s   enough ','   ','cat'][i],wasCorrect:null}));
    const before=structuredClone(draft);
    const marked=gradeWorksheet(draft);
    assert.deepEqual(draft,before);
    assert.deepEqual(marked.map(w=>[w.english,w.wasCorrect]),[['big',true],["that's enough",true],['cat',false],['dog',false]]);
    const record=buildSession({owner:{profileName:'甲',profileId:'a',userId:'device'},
        details:{mode:'spelling',source:'library',practiceMode:'看中文写单词试卷'},start:date(0),end:date(30000),words:marked});
    assert.equal(isIndependentRecall(record),true);
    assert.deepEqual([record.totalWords,record.score,record.accuracy],[4,2,0.5]);
    assert.ok(record.sessionWords.every(w=>w.timeTakenSeconds===null && w.answerMode==='spelling' && !('response' in w)));
    assert.deepEqual(record.sessionWords[0].accepted,['large','big']);
    assert.notEqual(record.sessionWords[0].accepted,marked[0].accepted);
    assert.ok(record.sessionWords.slice(1).every(w=>!('accepted' in w)));
    assert.deepEqual([...memoryHistory([record])].map(([k,v])=>[k,v.errorCount]),[['big',0],["that's enough",0],['cat',1],['dog',1]]);
});

test('多答案试卷分段、回执和合并核对全部候选词，不把同分不同题误认作同一场',()=>{
    const answers=Array.from({length:1200},(_,i)=>({
        english:'big',chinese:'大的'+i,accepted:['big','large','a'.repeat(240)+i],
        wasCorrect:false,answerMode:'spelling',response:'small',timeTakenSeconds:null
    }));
    const record=buildSession({owner:{profileName:a.name,profileId:a.id,userId:'uid'},
        details:{mode:'spelling',source:'wrong',practiceMode:'看中文写单词试卷'},start:date(0),end:date(1000),words:answers});
    checkPracticeSize(answers);
    const pieces=splitPractice('synonyms',record);
    assert.ok(pieces.length>1);
    const {sessions,incomplete}=joinPractice(pieces.map(({id,data})=>({id,...structuredClone(data)})).reverse());
    const source={id:'synonyms',...record};
    assert.deepEqual(incomplete,[]);
    assert.deepEqual(sessions,[source]);
    assert.ok(samePractice(source,sessions[0]));
    assert.equal(planMerge([a],[source],[a],sessions,'uid').sessions.length,0);
    const altered=structuredClone(source);
    altered.sessionWords.at(-1).accepted[1]='great';
    assert.equal(samePractice(source,altered),false);
    assert.throws(()=>planMerge([a],[source],[a],[altered],'uid'),/冲突/);
    delete altered.sessionWords.at(-1).accepted;
    assert.equal(samePractice(source,altered),false);
    assert.equal(samePractice(altered,structuredClone(altered)),true);
    const long='long'.repeat(65000);
    assert.throws(()=>checkPracticeSize([{english:'a',chinese:'题面',accepted:['a',long]}]),/分组/);
    assert.throws(()=>checkPracticeSize([{english:'a',chinese:'题面',accepted:['a','b'.repeat(90000)]}],35),/减少/);
});
