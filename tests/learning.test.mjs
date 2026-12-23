import test from 'node:test';
import {checkPracticeSize,splitPractice,joinPractice,samePractice,quizDraftKind,decodePracticeDraft} from '../practice-store.mjs';
import assert from 'node:assert/strict';
import {uniqueVocabulary,completeMeanings,sourceGroups,resolveGroups,prepareOptions,checkedSentences} from '../vocabulary-import.mjs';
import {reviewPlan, memoryHistory, isIndependentRecall,comparePracticeDays,analysisPractice} from '../learning-data.mjs';
import {parseVocabularyText,unsupportedFileReason,prepareWorksheet,gradeWorksheet,normalizeWordText,typingProgress,typingSyllableStarts,
    validAnswerList,practiceEnglish,practiceQuestion,questionMeaning,
    typingMask,typingCounters,countTyping,typingMetrics,typingAccuracyText,typingFollowupWords,uniqueTypingWords,typingMistakes,typingDrill} from '../practice-input.mjs';
import {createPracticeHistory} from '../practice-history.mjs';
import { unresolvedSessions, sessionsFor, wrongSessions, buildSession, legacyNames, asHistory, masteryDates, timeMs, planMerge } from '../learning-data.mjs';

const now = new Date('2026-03-09T10:00:00Z');

test('跟打词义对按归一化英文和释义一起去重，保留缺失值和首次顺序',()=>{
    const rows=[
        {english:'bank（名词）',chinese:' 银行 '},{english:'BANK',chinese:'银行'},
        {english:'bank',chinese:'河岸'},{english:'bank',chinese:'河岸'},
        {english:'bank',chinese:null},{english:'bank'},{english:'flower',chinese:'花'}
    ];
    const before=structuredClone(rows);
    const expected=[{english:'bank',chinese:'银行'},{english:'bank',chinese:'河岸'},
        {english:'bank',chinese:null},{english:'flower',chinese:'花'}];
    assert.deepEqual(uniqueTypingWords(rows),expected);
    assert.deepEqual(typingFollowupWords([...rows.map(w=>({...w,wasCorrect:true})),
        {english:'book',chinese:'书',wasCorrect:null}]),expected);
    assert.deepEqual(rows,before);
});

test('跟打按键有误按绝不显示满分，实际正确率和无错遍数单独计算',()=>{
    for(const [good,bad,text] of [[0,0,null],[0,1,'0%'],[10,2,'83%'],[4,1,'80%'],[198,1,'99%'],
        [199,1,'99.5%'],[200,1,'99.5%'],[999,1,'99.9%'],[1999,1,'<100%'],[20000,1,'<100%'],[20000,0,'100%']]){
        const metrics=typingMetrics({good,bad,elapsed:60000,clean:39,finished:40});
        assert.equal(metrics.accuracy,good+bad ? 100*good/(good+bad) : null);
        assert.equal(typingAccuracyText(metrics.accuracy,bad),text);
        assert.equal(metrics.clean,'39/40');
    }
});


test('多答案判分按题保存候选与命中词，空白、重复和原词错配的列表不沿用',()=>{
    assert.ok(validAnswerList('big',['big','large']));
    for(const invalid of [null,[],['small','big'],['big',' '],['big',' BIG '],['big',null]])
        assert.equal(validAnswerList('big',invalid),false);
    const words=[{english:'large',chinese:'大的',accepted:['big','large'],answerMode:'spelling',wasCorrect:true},
        {english:'big',chinese:'大的',accepted:['big','large'],answerMode:'spelling',wasCorrect:false},
        {english:'big',chinese:'大的',accepted:['different','large'],answerMode:'spelling',wasCorrect:false}];
    const before=structuredClone(words);
    const row=buildSession({owner:{userId:'d',profileId:'a',profileName:'甲'},details:{practiceMode:'错题当场攻坚',mode:'spelling'},
        start:now,end:now,words});
    assert.deepEqual([row.score,row.totalWords],[1,3]);
    assert.deepEqual(row.sessionWords.map(w=>[w.english,w.accepted??null]),
        [['large',['big','large']],['big',['big','large']],['big',null]]);
    assert.notEqual(row.sessionWords[0].accepted,words[0].accepted);
    assert.deepEqual(words,before);
});

test('旧词性只从练习答案拆分，英文括号保留，不能确认的中文注释明确提示核对',()=>{
    const entries=[['book（名词）','书'],['book (动词)','预订'],['look up【动词】','查找'],
        ['take (off)','脱下'],['give up（动词、名词）','放弃'],['test（核对）','测验']].map(([english,chinese])=>({english,chinese}));
    const before=structuredClone(entries);
    assert.deepEqual(entries.map(w=>practiceEnglish(w.english)),['book','book','look up','take (off)','give up',null]);
    assert.equal(practiceEnglish('（名词）'),null);
    assert.equal(practiceEnglish('school（校名）(名词)'),null);
    const {questions,missing}=prepareWorksheet(entries);
    assert.deepEqual(questions.map(q=>[q.chinese,q.english]),[['书','book'],['预订','book'],['查找','look up'],['脱下','take (off)'],['放弃','give up']]);
    assert.deepEqual(missing,[{index:5,...entries[5],reason:'词头含未识别的中文注释'}]);
    assert.ok(gradeWorksheet(questions.map(q=>({...q,response:q.english.toUpperCase()}))).every(w=>w.wasCorrect));
    assert.deepEqual(practiceQuestion({english:'book（名词）',accepted:['book（名词）','BOOK','volume']}),
        {english:'book',accepted:['book','volume']});
    assert.deepEqual(entries,before);
});

test('题前遮盖完整词、同义词、短语、弯撇号和特殊符号，保留其他英文和原文',()=>{
    const word={english:'cat',accepted:['cat','kitty'],chinese:'Cat 猫，KITTY / cat / catalog'};
    const before=structuredClone(word);
    assert.equal(questionMeaning(word),'____ 猫，____ / ____ / catalog');
    assert.equal(questionMeaning({english:"that's enough",chinese:'That’s   enough 够了'}),'____ 够了');
    assert.equal(questionMeaning({english:'a+b',chinese:'求和 A+B'}),'求和 ____');
    assert.equal(questionMeaning({english:'get',accepted:['get','get up'],chinese:'GET UP 起床'}),'____ 起床');
    assert.equal(questionMeaning({english:'tea',chinese:null}),'');
    assert.deepEqual(word,before);
});
const date = offset => new Date(+now + offset);
const a = {id:'pa',name:'A'};
const b = {id:'pb',name:'B'};
const word = (english, wasCorrect) => ({english, chinese:'义', wasCorrect, timeTakenSeconds:1});
const row = (id, profileName, correct = false) => ({id,profileName, startTime:date(-1000),endTime:now, sessionWords:[word('cat',correct)]});
const ids = rows => rows.map(r=>r.id);

test('逐字跟打匹配每个前缀，短语空格、标点、大小写和音节点不混淆',()=>{
    const rows=[
        ["That’s enough","that's enough", "that's e·nough",[8]],
        ['take  off','TAKE OFF','take-off',[]],
        ['well‑known','well-known','well·known',[]],
        ['beautiful','beautiful','beau*ti*ful',[4,6]],
        ['ice cream','ice cream','wrong*term',[]],
        ['𝔸b','𝔸b','𝔸*b',[1]]
    ];
    for(const [source,input,syllables,starts] of rows){
        const target=Array.from(normalizeWordText(source));
        assert.deepEqual(typingSyllableStarts(target,syllables),starts);
        let raw='';
        for(const [i,ch] of Array.from(input).entries()){
            assert.deepEqual(typingProgress(target,raw),{count:i,state:'partial'});
            assert.deepEqual(typingProgress(target,raw+'#'),{count:i,state:'wrong'});
            raw+=ch;
        }
        assert.deepEqual(typingProgress(target,raw),{count:target.length,state:'complete'});
    }
    for(const char of ['错','，','。'])assert.deepEqual(typingProgress([... 'cat'],'ca'+char),{count:2,state:'ime'});
    assert.deepEqual(typingProgress([... 'cat'],'cbt'),{count:1,state:'wrong'});
    assert.deepEqual(typingProgress([],''),{count:0,state:'partial'});
});

test('渐进隐藏随遍次单调增加，短语、首字母、连字符、数字和单字母可见，重复计算位置相同',()=>{
    for(const [word,final] of [['beautiful','b________'],["don't stop","d__'_ s___"],['well-known','w___-k____'],
        ['A','A'],['a 2 B','a 2 B'],['𝔸bc','𝔸__'],['rhythm','r_____']]){
        const letters=Array.from(word);
        const draw=mask=>letters.map((ch,i)=>mask.has(i)?'_':ch).join('');
        for(const repetitions of [1,2,3,5,7,50]){
            let prior=new Set();
            for(let pass=1;pass<=repetitions;pass++){
                const mask=typingMask(letters,pass,repetitions);
                assert.deepEqual(mask,typingMask(letters,pass,repetitions));
                if(pass===1)assert.equal(draw(mask),word);
                for(const i of prior)assert.ok(mask.has(i));
                prior=mask;
            }
            assert.equal(draw(prior),repetitions===1?word:final);
        }
    }
    assert.deepEqual([...typingMask([...'beautiful'],2,3)],[1,2,3,5]);
});

test('按键统计按正确新增字符计速，忽略退格、输入法和重复事件，整遍无错与最后拼对分开',()=>{
    const counters=typingCounters(true);
    assert.deepEqual(typingMetrics(counters),{clock:'00:00',wpm:null,accuracy:null,clean:null});
    const target=[...'cat'];
    for(const [prior,raw] of [[0,'ca'],[2,'ca'],[2,'c'],[1,'c拼'],[1,'ca'],[2,'cax'],[0,'cat'],[0,'cat']])
        countTyping(counters,prior,typingProgress(target,raw));
    assert.deepEqual([counters.good,counters.bad,counters.clean,counters.finished,counters.missed],[9,1,1,2,false]);
    assert.deepEqual(typingMetrics({...counters,elapsed:999}),{clock:'00:00',wpm:null,accuracy:90,clean:'1/2'});
    assert.deepEqual(typingMetrics({...counters,elapsed:6000}),{clock:'00:06',wpm:18,accuracy:90,clean:'1/2'});
    assert.equal(typingMetrics({...counters,elapsed:75000}).clock,'01:15');
});

test('跟打计数只恢复已核对的汇总，旧草稿、字段缺失或越界都标出缺失且不改原件',()=>{
    const valid={...typingCounters(true),elapsed:2500,good:4,bad:1,pairs:{ae:1},finished:1,clean:1,missed:true};
    const extra={...valid,extra:'临时值'};
    const restored=typingCounters(false,extra,1);
    assert.deepEqual(restored,valid);
    countTyping(restored,0,typingProgress([...'cat'],'cat'));
    assert.deepEqual([restored.clean,restored.finished,restored.missed],[1,2,false]);
    assert.deepEqual(extra,{...valid,extra:'临时值'});
    for(const saved of [null,{},...Object.entries({clean:2,finished:2,bad:-1,good:null,elapsed:NaN,missed:'1',progressive:1,partial:null})
        .map(([k,v])=>({...valid,[k]:v}))]){
        assert.deepEqual(typingCounters(true,saved,1),{...typingCounters(false),partial:true});
    }
});

test('跟打误按按目标和实际字母汇总，输入法、退格、标点和超长输入不虚构字母',()=>{
    const stats=typingCounters(true);
    for (const [word,raw] of [['cat','cS'],['CAT','cs'],['cat','cd'],['cat','ca!'],['cat','cab'],
        ['cat','c拼'],['cat','c'],["don't",'donx'],['tea cup','teab'],['tea','teax']]) {
        const target=Array.from(word);
        countTyping(stats,0,typingProgress(target,raw),target,raw);
    }
    assert.deepEqual(typingMistakes(stats),[
        {key:'a',count:3,hits:[{key:'s',count:2},{key:'d',count:1}]},
        {key:'t',count:2,hits:[{key:'-',count:1},{key:'b',count:1}]}
    ]);
    assert.deepEqual([stats.bad,stats.other,stats.unknown],[8,3,0]);
    assert.equal(Object.values(stats.pairs).reduce((a,b)=>a+b,0)+stats.other+stats.unknown,stats.bad);
    assert.doesNotMatch(JSON.stringify(stats),/cat|c拼|teax|donx/i);
    assert.equal(typingDrill(typingMistakes(stats)).join(''),'asatbtsaabtt');
});

test('易错键专项覆盖全部目标，不接收非字母为练习键，不改写原始汇总',()=>{
    const stats=typingCounters(false);
    const alphabet=Array.from('abcdefghijklmnopqrstuvwxyz');
    for (const key of alphabet)countTyping(stats,0,typingProgress([key],'#'),[key],'#');
    const before=structuredClone(stats);
    const keys=typingDrill(typingMistakes(stats));
    assert.deepEqual([...new Set(keys)].sort(),alphabet);
    for (const key of alphabet) assert.equal(keys.filter(x=>x===key).length,4);
    assert.deepEqual(stats,before);
    assert.deepEqual(typingDrill([]),[]);
});

test('易错键草稿兼容旧版，拒绝计数不符、越界和伪造键名，保留原按键和得分统计',()=>{
    const prev={good:5,bad:2,clean:0,finished:1,elapsed:4200,progressive:true,partial:false,missed:true};
    for(const pairs of [undefined,[],{aa:2},{as:1},{as:-1,ad:3},{as:1.5,ad:0.5},{'<b>':2},{'aa\n':2}]){
        const saved=pairs===undefined?prev:{...prev,pairs,unknown:0,other:0};
        const next=typingCounters(false,saved,1);
        assert.deepEqual(next,{...prev,pairs:{},unknown:2,other:0});
        assert.deepEqual(typingMistakes(next),[]);
        countTyping(next,0,typingProgress(['i'],'E'),['i'],'E');
        assert.deepEqual(typingMistakes(next),[{key:'i',count:1,hits:[{key:'e',count:1}]}]);
        assert.deepEqual(typingCounters(false,next,1),next);
    }
});

test('跟打的后续练习只使用已评分的英中词义对，去除重复遍次，保留多义、同义和缺失',()=>{
    const words=[['  Don’t','不要'],["don't",' 不要 '],['bank','银行'],['bank','河岸'],['large','大的'],['big','大的'],
        ['owl',null],['tea','茶']].map(([english,chinese])=>({english,chinese,wasCorrect:english==='tea'?null:true,timeTakenSeconds:1}));
    const prior=structuredClone(words);
    const list=typingFollowupWords(words);
    assert.deepEqual(list.map(w=>[w.english,w.chinese]),[["Don't",'不要'],['bank','银行'],['bank','河岸'],['large','大的'],['big','大的'],['owl',null]]);
    const {questions,missing}=prepareWorksheet(list);
    assert.deepEqual(questions.map(q=>q.accepted),[["Don't"],['bank'],['bank'],['large','big']]);
    assert.deepEqual(missing,[{index:5,english:'owl',chinese:null}]);
    assert.deepEqual(words,prior);
});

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

test('跟打后默写的同义答案必须属于原题，复习与旧跟打入口生成的在线试卷能安全续答',async()=>{
    const {decodePracticeDraft}=await import('../practice-store.mjs');
    const {id,owner,saved}=sampleDraft();
    saved.paper.details.practiceMode='跟打后看中文拼写';
    saved.paper.questions[0]={english:'big',chinese:'大的',accepted:['big','large']};
    saved.steps[1].selected='large';
    const before=structuredClone(saved);
    const decoded=decodePracticeDraft(saved,owner,id);
    assert.equal(decoded.items[0].english,'large');
    assert.deepEqual(saved,before);
    for(const selected of [null,'small','']){
        const invalid=structuredClone(saved);
        invalid.steps[1].selected=selected;
        assert.throws(()=>decodePracticeDraft(invalid,owner,id),/已保留本机草稿/);
    }
    saved.summary.kind=saved.paper.kind='worksheet';
    saved.paper.title='跟打试卷';
    saved.paper.details.practiceMode='看中文写单词试卷';
    saved.paper.questions=[saved.paper.questions[0]];
    Object.assign(saved.summary,{total:1,answered:1,index:0});
    saved.steps=[{...saved.steps[0],index:0,input:'',listening:false},{index:0,response:'larg'}];
    for(const source of ['review','typing-words']){
        saved.paper.details.source=source;
        const result=decodePracticeDraft(saved,owner,id);
        assert.deepEqual([result.items[0].response,result.items[0].wasCorrect,result.score],['larg',null,0]);
    }
    saved.paper.details.source='unknown';
    assert.throws(()=>decodePracticeDraft(saved,owner,id),/已保留本机草稿/);
});

test('新版练习草稿要求入口显式支持，旧格式和未识别的未来格式均保留原件',()=>{
    const {id,owner,saved}=sampleDraft();
    saved.summary.kind=saved.paper.kind=quizDraftKind;
    saved.paper.details.practiceMode='错题当场攻坚';
    saved.paper.questions[0]={english:'big',chinese:'大的',accepted:['big','large']};
    saved.steps[1].selected='large';
    const before=structuredClone(saved);
    assert.throws(()=>decodePracticeDraft(saved,owner,id),/已保留本机草稿/);
    const copy=decodePracticeDraft(saved,owner,id,quizDraftKind);
    assert.deepEqual([copy.summary.kind,copy.paper.kind,copy.items[0].english,copy.cursor.input],['quiz','quiz','large','ca']);
    assert.deepEqual(saved,before);
    for(const bad of [s=>s.steps[1].selected='small',s=>s.paper.questions[0].accepted=['big',' BIG '],
        s=>s.summary.kind='quiz',s=>s.summary.kind=s.paper.kind='future']){
        const input=structuredClone(saved);bad(input);
        const raw=structuredClone(input);
        assert.throws(()=>decodePracticeDraft(input,owner,id,quizDraftKind),/已保留本机草稿/);
        assert.deepEqual(input,raw);
    }
});

test('续练旧词头不重算已判分题，恢复后新答的题和未答题使用英文副本',()=>{
    const {id,owner,saved}=sampleDraft();
    for(const q of saved.paper.questions)q.english+='（名词）';
    saved.steps[2].answerFormat=2;
    const before=structuredClone(saved);
    const result=decodePracticeDraft(saved,owner,id,quizDraftKind);
    assert.deepEqual(result.items.map(w=>[w.english,w.wasCorrect]),
        [['tea（名词）',true],['pear',true],['apple（名词）',false],['cat',null]]);
    assert.deepEqual([result.score,result.cursor.input],[2,'ca']);
    assert.deepEqual(saved,before);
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

test('复习候选仅取同一词义明确有效的列表，实际命中的第二答案也能进入复习',()=>{
    const record=(english,chinese,accepted,wasCorrect=false,mode='spelling')=>({
        mode,endTime:now,sessionWords:[{english,chinese,wasCorrect,...(accepted?{accepted}:{})}]
    });
    const list=['big','large'];
    const original=[
        record('big','大的',null,true,'typing-words'),record('big','大的',list),
        record('large','大的',list,true),record('big','重大的',['big','major']),
        record('small','小的',null),record('little','小的',null),
        record('owl','猫头鹰',['owl','OWL']),record('pear','梨',['pair','pear']),
        record('cat','猫',['cat','猫']),record('dog',null,['dog','hound'])
    ];
    const before=structuredClone(original),stats=memoryHistory(original);
    assert.deepEqual(stats.get('big').accepted,list);
    assert.deepEqual(stats.get('large').accepted,['large','big']);
    for(const key of ['small','little','owl','pear','cat','dog'])assert.equal(stats.get(key).accepted??null,null);
    const plan={allStats:[...stats.values()],pool:[]};
    const {selected}=analysisPractice(plan.allStats,[],plan);
    assert.deepEqual(selected.filter(w=>w.chinese==='大的').map(w=>w.accepted),[list]);
    assert.deepEqual(selected.filter(w=>w.chinese==='小的').map(w=>w.english),['small','little']);
    assert.deepEqual(analysisPractice([stats.get('large')],[],plan).selected[0].accepted,['large','big']);
    selected[0].accepted.pop();
    assert.deepEqual(stats.get('big').accepted,list);
    assert.deepEqual(original,before);
});

test('复习题按词义匹配候选，跨日答对才解除该义，辅助练习、缺失提示和同日重测不能代替',()=>{
    const row=(d,chinese,wasCorrect,mode='spelling')=>({mode,endTime:new Date(2026,1,d,12),
        sessionWords:[{english:'bank',chinese,wasCorrect}]});
    const records=[row(1,'银行',false),row(2,'河岸',false),row(2,' 河岸 ',true),row(3,'河岸',true,'typing-words'),
        row(3,null,true),row(4,'银行',true)];
    const before=structuredClone(records);
    const questions=rows=>{
        const stats=memoryHistory(rows);
        assert.equal(stats.size,1);
        const item=stats.get('bank');
        item.isOverdue=true;
        const plan=reviewPlan(stats,rows,null,now);
        assert.equal(plan.totalPracticedWords,1);
        assert.equal(item.totalCount,rows.length);
        return plan.selected.map(w=>w.chinese);
    };
    assert.deepEqual(questions(records.slice(0,5)),['河岸','银行']);
    assert.deepEqual(questions(records.slice().reverse()),['河岸']);
    assert.deepEqual(questions(records.concat(row(5,'河岸',true))),['银行','河岸']);
    assert.deepEqual(records,before);
});

test('学习视图归并明确旧词性与重复候选，熟记保护同样匹配，未知注释和英文括号独立保留',()=>{
    const row=(day,english,chinese,accepted=null,mark=false)=>({
        mode:mark?null:'spelling',practiceMode:mark?'标记熟记':'单词拼写',endTime:new Date(2026,1,day,12),
        sessionWords:[{english,chinese,accepted,wasCorrect:mark}]});
    const old=row(1,'book（名词）','书',['book（名词）','BOOK','volume【名词】']);
    const current=row(2,'book',' 书 '), mark=row(3,'book (名词)','书',null,true);
    const sessions=[old,current,mark,row(4,'book（待核对）','书'),row(4,'book (UK)','书'),row(5,'book【动词】','预订',['book【动词】','reserve'])];
    const before=structuredClone(sessions);
    const stats=memoryHistory(sessions),word=stats.get('book');
    assert.deepEqual([...stats.keys()],['book','book（待核对）','book (uk)']);
    assert.deepEqual([word.totalCount,word.errorCount,word.recallDays],[3,3,3]);
    assert.deepEqual(word.prompts,[{chinese:'预订',accepted:['book','reserve']},{chinese:'书',accepted:['book','volume']}]);
    assert.deepEqual([...masteryDates([old,current,mark])],[['book',+mark.endTime]]);
    assert.equal(masteryDates(sessions).size,0);
    assert.deepEqual(sessions,before);
});

test('未知词头不占自动复习和学习分析配额，统计、熟记保护、缺失清单与原始记录保持一致',()=>{
    const entries=['aaa（难度一）','aaa（难度二）','book（名词）','take (off)',...Array.from({length:15},(_,i)=>'word'+i)];
    const raw=[{mode:'spelling',endTime:now,sessionWords:entries.map(english=>({english,chinese:'测试',wasCorrect:false}))}];
    const prior=structuredClone(raw),stats=memoryHistory(raw);
    for(const stat of stats.values())Object.assign(stat,{isOverdue:true,priority:1,retentionRate:.5,decayedScore:0});
    const before=structuredClone(stats);
    const plan=reviewPlan(stats,raw,15,now);
    assert.equal(plan.totalPracticedWords,entries.length);
    assert.equal(plan.selected.length,15);
    assert.deepEqual(plan.pool.map(w=>w.english).sort(),['book','take (off)',...entries.slice(4)].sort());
    assert.deepEqual(plan.needsCheck.map(w=>w.english),entries.slice(0,2));
    assert.deepEqual(plan.selected,plan.pool.slice(0,15));
    const result=analysisPractice(plan.allStats,plan.allStats,plan);
    assert.equal(result.selected.length,10);
    assert.deepEqual(result.selected.map(w=>w.english),['book','take (off)',...entries.slice(4,12)]);
    assert.deepEqual(result.needsCheck.map(w=>w.english),entries.slice(0,2));
    assert.deepEqual(result.missing,[]);
    assert.deepEqual(stats,before);assert.deepEqual(raw,prior);
    stats.get(entries[0]).protectedByMark=true;
    const filtered=analysisPractice(plan.allStats,[],plan);
    assert.deepEqual(filtered.needsCheck.map(w=>w.english),[entries[1]]);
});

test('同义组在配额前归并，仅合并同提示和完全相同的有效候选，非拼写按原目标练习',()=>{
    const example=(english,chinese,accepted,i)=>({english,chinese,accepted,priority:100-i,isOverdue:true,retentionRate:0.5,stage:0,errorCount:1});
    const items=[
        example('big',' 大的 ',['big','large','huge'],0),
        example('large','大的',['large','HUGE','Big'],1),
        example('huge','大的',['huge','big'],2),
        example('great','重大的',['great','big'],3),
        example('massive','大的',null,4),example('giant','大的',null,5),
        ...Array.from({length:15},(_,i)=>example('term'+i,'词'+i,null,6+i))
    ];
    const before=structuredClone(items);
    const stats=new Map(items.map(w=>[w.english,w]));
    for(const mode of ['spelling','typing','flashcard','mcq']){
        const plan=reviewPlan(stats,[],15,now,null,mode);
        const expected=items.filter(w=>mode!=='spelling'||w.english!=='large');
        assert.deepEqual(plan.pool.map(w=>w.english),expected.map(w=>w.english));
        assert.deepEqual(plan.eligible.map(w=>w.english),expected.map(w=>w.english));
        assert.deepEqual(plan.selected.map(w=>w.english),expected.slice(0,15).map(w=>w.english));
        if(mode==='spelling')assert.deepEqual(analysisPractice(items,[],plan).selected.map(w=>w.english),expected.slice(0,10).map(w=>w.english));
        assert.equal(plan.totalPracticedWords,items.length);
    }
    assert.deepEqual(items,before);
});

test('不同候选组合和中文提示互不抵消，同日有错仍待复习，听写或辅助练习不能当作拼写命中',()=>{
    const entry=(english,chinese,accepted,ok,ago,mode='spelling')=>({mode,endTime:new Date(+now-ago*86400000),
        sessionWords:[{english,chinese,accepted,wasCorrect:ok,answerMode:mode}]});
    const older=entry('big','大的',['big','large'],false,3);
    const answer=entry('large','大的',['big','large'],true,0);
    const verify=(rows)=>{
        const stats=memoryHistory(rows);
        for(const stat of stats.values())Object.assign(stat,{isOverdue:true,decayedScore:0,priority:1});
        const plan=reviewPlan(stats,rows,null,now);
        return [plan.selected,analysisPractice(plan.allStats,[],plan).selected].map(result=>
            result.map(w=>[w.chinese,...(w.accepted??[w.english]).slice().sort()]).sort());
    };
    const one=[['大的','big','large']];
    for(const mode of ['dictation','typing-words']) {
        const result=verify([older,entry('big','大的',['big','large'],true,0,mode)]);
        assert.deepEqual(result,[one,one]);
    }
    const sameDay=entry('big','大的',['big','large'],false,0);
    for(const rows of [[sameDay,answer],[answer,sameDay]])assert.deepEqual(verify(rows),[one,one]);
    assert.deepEqual(verify([older,answer]),[[],[]]);
    for(const row of [entry('big','很大的',['big','large'],false,4),entry('big','大的',['big','huge'],false,4)]){
        const target=[[row.sessionWords[0].chinese,...row.sessionWords[0].accepted]];
        assert.deepEqual(verify([row,older,answer]),[target,target]);
    }
});
