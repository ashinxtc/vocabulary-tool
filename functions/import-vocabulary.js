const {createHash} = require('node:crypto');
const {FieldValue} = require('firebase-admin/firestore');
const {AccessError} = require('./access');

const root = 'artifacts/vocabulary-29bb0';
const key = value => typeof value==='string' ? value.trim().replace(/[‘’‚‛′‵´\x60]/g,"'")
  .replace(/[“”„‟″‶〃]/g,'"').replace(/[‐‑‒–—―−﹘﹣－]/g,'-').replace(/…/g,'...')
  .replace(/[\u200b\u200c\u200d\ufeff]/g,'').replace(/\s+/g,' ').trim().toLowerCase() : '';

function reject(reason,status=400) { throw new AccessError(status,reason); }
function text(value,max,label) {
  if (typeof value!=='string' || !value.trim() || value.length>max || /[\u0000-\u001f]/.test(value))
    reject(label+'为空、过长或含换行，请核对后重试。');
  return value.trim();
}
function documentId(value) {
  if (typeof value!=='string' || !value || /[/\x00]/.test(value) || ['.','..'].includes(value)) reject('请选择有效的导入目标。');
  return value;
}

function libraryBase(uid,scope='public') {
  if(typeof uid!=='string' || !uid.trim() || /[/\x00]/.test(uid) || ['.','..'].includes(uid))
    reject('请重新登录。',401);
  if(scope==='private')return root+'/privateData/'+uid;
  if(scope==='public')return root+'/public/data';
  reject('词库范围无效。');
}

// 旧单元可能有同词不同义。优先认回未改的原行，防止改动一条时覆盖另一条的 ID。
function matchUnitRows(words,groups) {
  const counts=new Map();
  const rows=words.map(row=>{
    const english=text(row?.english,300,'英文'),chinese=text(row?.chinese,1000,'释义');
    const k=key(english), originals=groups.get(k)||[];
    const count=(counts.get(k)||0)+1;
    if(!k || count>Math.max(1,originals.length))reject('同一单元不能新增重名词，请核对。');
    counts.set(k,count);
    return {word:{english,chinese},originals,old:null};
  });
  const used=new Set();
  for(const matches of [
    (a,b)=>a.english===b.english && a.chinese===b.chinese,
    (a,b)=>a.english===b.english,
    (a,b)=>a.chinese===b.chinese,
    ()=>true
  ]){
    for(const row of rows){
      if(row.old)continue;
      const old=row.originals.find(o=>!used.has(o.ref.id) && matches(o,row.word));
      if(old){row.old=old;used.add(old.ref.id);}
    }
  }
  for(const {word:{english},old} of rows){
    // 已存的混合语言词条可保留原文或修正释义，新写入的英文仍按正常规则校验。
    if(english!==old?.english && (!/[a-z]/i.test(english)||english.includes('#')||/\p{Script=Han}/u.test(english)))
      reject('英文列格式异常，请核对。');
  }
  return {rows,used};
}

// 整库和单元只切换归档状态。整单元编辑读写在同一事务中，删除的词保留原文。
async function manageVocabulary({db,uid,data}) {
  const {kind,scope}=data || {};
  const base=libraryBase(uid,scope);
  const lib=db.doc(base+'/wordLibraries/'+documentId(data?.libraryId));
  const unit=kind==='library' ? null : db.doc(base+'/wordSubsets/'+documentId(data.subsetId));
  const words=db.collection(base+'/libraryWords');
  return db.runTransaction(async tx=>{
    const library=(await tx.get(lib)).data(), subset=unit?(await tx.get(unit)).data():null;
    if(!library || (unit && (!subset || subset.libraryId!==lib.id || library.archivedAt)))
      reject('目标词库或单元已变化，请重新打开。',409);
    if(scope==='private' && library.userId!==uid)
      reject('没有此私有词库的管理权限。',403);
    if(kind==='library'||kind==='subset'){
      const target=subset || library;
      if(typeof data.archive!=='boolean'||data.name!==target.name)reject('名称或状态已变化，请刷新。',409);
      if(Boolean(target.archivedAt)!==data.archive)
        tx.update(unit||lib,{archivedAt:data.archive?FieldValue.serverTimestamp():null});
      return {archived:data.archive};
    }
    if(!['replace','restoreWords'].includes(kind)||subset.archivedAt)reject('该操作不可用。',409);
    const all=await tx.get(words.where('subsetId','==',unit.id));
    const active=new Map(), groups=new Map(), removed=[];
    for(const d of all.docs){
      const row=d.data(), english=row.english??row.English??null, chinese=row.chinese??row.Chinese??null;
      if(row.libraryId && row.libraryId!==lib.id)reject('词条归属有冲突，请核对。',409);
      if(row.removedAt){removed.push(d);continue;}
      const k=key(english);
      if(!k)reject('原单元存在空词，已保留原文。',409);
      const old={english,chinese,ref:d.ref};
      active.set(d.id,old);
      if(!groups.has(k))groups.set(k,[]);
      groups.get(k).push(old);
    }
    let added=0,updated=0,deleted=0,skipped=0;
    if(kind==='restoreWords'){
      // 只允许与移除前已有的同名词共存，后来新增的同名词仍须人工核对。
      const peers=d=>d.data().restorePeers??[];
      removed.sort((a,b)=>peers(a).length-peers(b).length);
      for(const d of removed){
        const k=key(d.data().english??d.data().English);
        const present=groups.get(k)||[];
        if(!k || present.some(o=>!peers(d).includes(o.ref.id))){skipped++;continue;}
        tx.update(d.ref,{removedAt:null,restorePeers:FieldValue.delete()});
        added++;present.push({ref:d.ref});groups.set(k,present);
      }
      tx.update(unit,{removedCount:skipped});
      return {added,updated,deleted,skipped};
    }
    const baseline=data.baseline;
    if(!Array.isArray(baseline) || !Array.isArray(data.words) ||
       Buffer.byteLength(JSON.stringify(data))>6*1024*1024)reject('缺少编辑前的词表或内容过长，请分单元核对。');
    if(active.size!==baseline.length || baseline.some(row=>{
      if(!Array.isArray(row)||row.length!==3)return true;
      const saved=active.get(row[0]);
      return !saved||saved.english!==row[1]||saved.chinese!==row[2];
    }) || new Set(baseline.map(row=>row[0])).size!==active.size)
      reject('单元已被其他操作修改。已保留本次草稿，请复制后重新打开核对。',409);
    const {rows,used}=matchUnitRows(data.words,groups);
    const after=[];
    for(const {word:w,old} of rows){
      if(old){
        if(old.english!==w.english || old.chinese!==w.chinese){tx.update(old.ref,w);updated++;}
        else skipped++;
        after.push({id:old.ref.id,...w});
      }else{
        const ref=words.doc();
        tx.create(ref,{...w,userId:uid,libraryId:lib.id,subsetId:unit.id,createdAt:FieldValue.serverTimestamp()});
        after.push({id:ref.id,...w});added++;
      }
    }
    for(const [id,old] of active)if(!used.has(id)){
      const peers=groups.get(key(old.english)).map(o=>o.ref.id).filter(other=>other!==id);
      tx.update(old.ref,{removedAt:FieldValue.serverTimestamp(),...(peers.length?{restorePeers:peers}:{})});
      deleted++;
    }
    if(deleted!==data.confirmedCount)reject('移除数量有变化，请重新确认。',409);
    if(deleted)tx.update(unit,{removedCount:removed.length+deleted});
    return {added,updated,deleted,skipped,after};
  });
}

// 只向已核对的目标追加，回执和内容在同一事务中。
async function importVocabulary({db,uid,data}) {
  const {requestId,kind}=data||{};
  if (typeof requestId!=='string' || !/^[\da-f-]{36}$/i.test(requestId))reject('导入标识无效。');
  if (!['create','append'].includes(kind))reject('导入操作无效。');
  const create=kind==='create';
  const source=create ? data.subsets : [{words:data.words}];
  const libraryName=create ? text(data.libraryName,120,'词库名称') : null;
  if(!Array.isArray(source) || !source.length || source.length>150)reject('请每次提交 1 至 150 个单元。');
  const names=new Set();
  let count=0;
  const groups=source.map(group=>{
    const name=create ? text(group?.name,120,'单元名称') : null;
    if(names.has(key(name))) reject('单元名称重复。');
    names.add(key(name));
    if(!Array.isArray(group?.words) || !group.words.length)reject('单元未包含有效词条。');
    const keys=new Set();
    const words=group.words.map(item=>{
      const english=text(item?.english,300,'英文'), chinese=text(item?.chinese,1000,'释义');
      if(!/[a-z]/i.test(english) || /\p{Script=Han}/u.test(english) || english.includes('#') || /\[未识别\]|【未识别】/.test(chinese))reject('英文列格式异常，请先核对。');
      if(keys.has(key(english)))reject('同一单元包含重复单词，请重新预览。');
      keys.add(key(english));
      if(++count>2000)reject('单次导入请控制在 2000 个单词以内，超出部分请拆分后再导入。');
      return {english,chinese};
    });
    return {name,words};
  });
  const base=libraryBase(uid,data.scope);
  const collection=name=>db.collection(base+'/'+name);
  const libraries=collection('wordLibraries'), units=collection('wordSubsets'), vocabulary=collection('libraryWords');
  const lib=create ? libraries.doc() : libraries.doc(documentId(data.libraryId));
  const unit=create ? null : units.doc(documentId(data.subsetId));
  const receipt=db.collection(root+'/importReceipts').doc(uid+'-'+requestId);
  const payload=JSON.stringify([...(data.scope==='private'?['private']:[]),kind,libraryName,create?null:lib.id,unit?.id??null,groups]);
  if(Buffer.byteLength(payload)>2*1024*1024)reject('词表内容过长，请拆分导入。');
  const digest=createHash('sha256').update(payload).digest('hex');
  const createdAt=FieldValue.serverTimestamp();
  const owner={userId:uid,createdAt};
  return db.runTransaction(async tx=>{
    const prior=await tx.get(receipt);
    if(prior.exists){
      if(prior.data().digest!==digest)reject('导入内容已变更，请重新预览。',409);
      return prior.data().result;
    }
    const existing=new Map();
    if(create){
      const sameName=await tx.get(libraries.where('name','==',libraryName));
      if(sameName.docs.some(d=>d.data().userId===uid))reject('已存在同名词库，请更改名称或导入已存在的单元。',409);
      tx.create(lib,{name:libraryName,...owner});
    }else{
      const library=await tx.get(lib), target=await tx.get(unit);
      if(!library.exists || !target.exists || library.data().archivedAt || target.data().archivedAt || target.data().libraryId!==lib.id)
        reject('目标单元已变更，请重新选择。',409);
      if(data.scope==='private' && library.data().userId!==uid)
        reject('没有此私有词库的管理权限。',403);
      const snapshot=await tx.get(vocabulary.where('subsetId','==',unit.id));
      for(const doc of snapshot.docs){
        const word=doc.data();
        if(word.removedAt)continue;
        if(word.libraryId && word.libraryId!==lib.id)reject('现有单词归属有冲突，暂停导入。',409);
        const k=key(word.english ?? word.English);
        if(!existing.has(k))existing.set(k,new Set());
        existing.get(k).add(word.chinese ?? word.Chinese ?? null);
      }
    }
    let added=0, skipped=0;
    const conflicts=[];
    for(const group of groups){
      const destination=unit || units.doc();
      if(create)tx.create(destination,{name:group.name,libraryId:lib.id,...owner});
      for(const w of group.words){
        const old=existing.get(key(w.english));
        if(old){
          if(!old.has(w.chinese))conflicts.push(w.english);
          skipped++;
        }else{
          tx.create(vocabulary.doc(),{...w,libraryId:lib.id,subsetId:destination.id,...owner});
          added++;
        }
      }
    }
    const result={libraryId:lib.id,added,skipped,conflicts,subsets:groups.length};
    tx.create(receipt,{digest,result,createdAt});
    return result;
  });
}

module.exports={importVocabulary,manageVocabulary};
