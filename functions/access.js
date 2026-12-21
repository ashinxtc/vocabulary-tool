const { randomBytes } = require('node:crypto');

const root = 'artifacts/vocabulary-29bb0';
const codePattern = /^[a-zA-Z0-9一-鿿_-]{4,32}$/u;
const pairWindow = 10 * 60 * 1000;

class AccessError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function verifiedUid(header, auth) {
  const match = /^Bearer ([^\s]+)$/.exec(header || '');
  if (match) {
    try {
      const identity = await auth.verifyIdToken(match[1]);
      if (identity?.uid) return identity.uid;
    } catch { /* 不把令牌或验证器错误返回给客户端 */ }
  }
  throw new AccessError(401, '请重新连接学习账号。');
}

async function checkQuota(db, uid, action) {
  const category = ['syncAccess','syncInvite','syncDevices','syncRevoke','syncLabel'].includes(action) ? 'sync'
    : action === 'dictionary' ? 'dictionary' : 'requests';
  const limit = { sync: 15, dictionary: 240, requests: 90 }[category];
  const ref = db.doc(root + '/limits/' + uid + '-' + category);
  await db.runTransaction(async tx => {
    const bucket = Math.floor(Date.now() / 60000);
    const row = (await tx.get(ref)).data();
    const count = row?.bucket === bucket ? row.count : 0;
    if (count >= limit) throw new AccessError(429, '操作过于频繁，请稍后再试。');
    tx.set(ref, { bucket, count: count + 1 });
  });
}

// 同步成员对应一个登录身份。撤销后保留成员记录，禁止通过历史场次自动恢复。
const active = snapshot => snapshot.exists && !snapshot.data().revokedAt;
const validId = id => typeof id==='string' && id.length>0 && id.length<=1500 && !/[\/\x00]/.test(id) && id!=='.' && id!=='..';

async function syncAccess({db, auth, uid, action, data, now = Date.now()}) {
  const {code,invite,create} = data || {};
  if (typeof code!=='string' || !codePattern.test(code) || code===uid) throw new AccessError(400,'同步码无效。');
  const group=db.doc(root+'/syncGroups/'+code), members=group.collection('members');
  const self=members.doc(uid), space=db.doc(root+'/users/'+code);
  if(action==='syncAccess' && !(await self.get()).exists) {
    try {
      await auth.getUser(code);
      throw new AccessError(403,'此同步码不可用。');
    } catch (e) { if(e.code!=='auth/user-not-found')throw e; }
  }
  return db.runTransaction(async tx=>{
    const current=await tx.get(group), member=await tx.get(self);
    const state=current.data() || {};
    if(active(member)){
      const owner=state.ownerUid===uid;
      if(action==='syncAccess')return {status:'ok',owner,canInvite:owner || !state.ownerUid};
      if(action==='syncDevices'){
        const rows=owner ? (await tx.get(members)).docs : [member];
        return {owner,devices:rows.filter(active).map(d=>({
          id:d.id,self:d.id===uid,owner:d.id===state.ownerUid,
          joinedAt:d.data().joinedAt?.toMillis?.() ?? null,
          label:d.data().label ?? null
        }))};
      }
      if(action==='syncLabel'){
        if(typeof data.label!=='string'|| !data.label.trim() || data.label.length>24)throw new AccessError(400,'请输入 1 至 24 字的设备名。');
        tx.update(self,{label:data.label.trim()});
        return {status:'ok'};
      }
      if(action==='syncRevoke'){
        if(!validId(data.deviceId) || (!owner && data.deviceId!==uid) || data.deviceId===state.ownerUid)
          throw new AccessError(403,'无权撤销此设备的授权。');
        const target=members.doc(data.deviceId);
        const device=await tx.get(target);
        if(!active(device))throw new AccessError(409,'授权已变化，请刷新列表。');
        if(!state.ownerUid && (await tx.get(members)).docs.filter(active).length<=1)
          throw new AccessError(409,'需先保留另一台已授权设备。');
        tx.update(target,{revokedAt:new Date(now)});
        tx.set(group,{invite:null,expiresAt:null},{merge:true});
        return {status:'revoked'};
      }
      if(action==='syncInvite'){
        if(state.ownerUid && !owner)throw new AccessError(403,'请由空间创建者生成配对码。');
        const token=randomBytes(15).toString('base64url');
        tx.set(group,{invite:token,expiresAt:now+pairWindow},{merge:true});
        return {invite:token};
      }
      throw new AccessError(400,'未知的设备操作。');
    }
    if(action!=='syncAccess') throw new AccessError(403,'需要已授权设备。');
    if(invite){
      if(typeof invite!=='string'|| !state.invite || state.invite!==invite || !Number.isFinite(state.expiresAt) || state.expiresAt<=now)
        throw new AccessError(403,'配对码无效或已过期，请重新生成。');
      tx.update(group,{invite:null,expiresAt:null});
      tx.set(self,{joinedAt:new Date(now),revokedAt:null},{merge:true});
      return {status:'ok',owner:false,canInvite:!state.ownerUid};
    }
    if(member.exists)return {status:'pair',revoked:true};
    const prior=await tx.get(space.collection('practiceSessions').where('userId','==',uid).limit(1));
    if(!prior.empty){
      // 历史可证明设备曾参与练习，不能证明它是空间创建者。
      if(!current.exists)tx.create(group,{createdAt:new Date(now)});
      tx.create(self,{joinedAt:new Date(now),legacy:true});
      return {status:'ok',owner:false,canInvite:!state.ownerUid};
    }
    if(current.exists)return {status:'pair'};
    for(const name of ['profiles','practiceSessions','settings']){
      if(!(await tx.get(space.collection(name).limit(1))).empty)return {status:'pair'};
    }
    if(create!==true)return {status:'new'};
    tx.create(group,{createdAt:new Date(now),ownerUid:uid});
    tx.create(self,{joinedAt:new Date(now)});
    return {status:'ok',owner:true,canInvite:true};
  });
}

// 与前端 profileNameKey 保持相同的重名判断，原有名称和编号不作批量改写。
const profileKey = name => typeof name==='string' ? name.normalize('NFKC').trim().toLowerCase() : '';
async function checkSpace(tx,db,space,uid) {
  if(uid!==space && !active(await tx.get(db.doc(root+'/syncGroups/'+space+'/members/'+uid))))
    throw new AccessError(403,'请重新核对同步授权。');
}

// 同一实例内，对同一空间的请求依次开启事务，避免相互持有读锁再争写锁。
// 不同实例仍由事务内的版本文档和档案查询保证一致性。排队期间授权也可能变化，须在事务中核对。
const profileQueues=new WeakMap();
async function profileTransaction(db,space,change) {
  if(!profileQueues.has(db))profileQueues.set(db,new Map());
  const queue=profileQueues.get(db);
  const conflict=()=>new AccessError(409,'档案更新发生冲突，请刷新核对后重试。');
  const run=async()=>{
    // 仅重试在事务回调内读档案时已关闭的事务。提交后回执不明时绝不重放。
    for(let attempt=0;attempt<2;attempt++){
      let interrupted;
      try {
        return await db.runTransaction(async tx=>{
          try {return await change(tx);}
          catch(error){
            if(error.code===3 && error.details==='Transaction is invalid or closed.')interrupted=error;
            throw error;
          }
        });
      } catch(error) {
        if(error!==interrupted)throw error;
      }
    }
    throw conflict();
  };
  const current=(queue.get(space) ?? Promise.resolve()).then(run,run);
  queue.set(space,current);
  try {
    return await current;
  } catch(error) {
    // SDK 已重试仍报告 ABORTED 时，提示重新核对，不猜测具体是哪一个名称冲突。
    if(error.code===10)throw conflict();
    throw error;
  } finally {
    if(queue.get(space)===current)queue.delete(space);
  }
}

// 多个设备可能同时读到空档案集合。锁文档只存一次性版本号，令并发写入重新读取整份名册。
async function manageProfile({db,uid,data}) {
  const {space,kind,profileId,previousName}=data||{};
  if(!validId(space) || !['create','rename','copy'].includes(kind))
    throw new AccessError(400,'档案参数不完整。');
  const copying=kind==='copy', renaming=kind==='rename';
  const name=typeof data.name==='string'?data.name.trim():'';
  if(!copying && (!profileKey(name) || name.length>20 || /<[^>]+>/.test(name)))
    throw new AccessError(400,'请填写有效的档案名称。');
  if(renaming && (!validId(profileId) || typeof previousName!=='string'))
    throw new AccessError(400,'缺少待改名的原档案。');
  const copyingRows=data.profiles;
  if(copying && (space===uid || !Array.isArray(copyingRows) || !copyingRows.length || copyingRows.length>100 ||
    copyingRows.some(p=>!validId(p?.id) || typeof p.archived!=='boolean' || !profileKey(p.name))))
    throw new AccessError(400,'请核对需要复制的档案。');
  const dest=db.collection(root+'/users/'+space+'/profiles');
  const lock=db.doc(root+'/profileLocks/'+space);
  const created=kind==='create'?dest.doc():null;
  const conflict=()=>{throw new AccessError(409,'档案已变化，请核对后重试。');};
  const duplicate=()=>{throw new AccessError(409,'已有同名档案，请先核对使用中和已归档的档案。');};
  return profileTransaction(db,space,async tx=>{
    await checkSpace(tx,db,space,uid);
    await tx.get(lock);
    const rows=await tx.get(dest);
    const byId=new Map(rows.docs.map(d=>[d.id,d]));
    const names=new Set(rows.docs.filter(d=>!renaming || d.id!==profileId).map(d=>profileKey(d.data().name)));
    let result;
    if(copying) {
      // 复制只从本人原件取值，客户端不能注入档案字段或覆盖已有文档。
      const source=await tx.get(db.collection(root+'/users/'+uid+'/profiles'));
      const originals=new Map(source.docs.map(d=>[d.id,d.data()]));
      const keys=source.docs.map(d=>profileKey(d.data().name));
      if(new Set(keys).size!==keys.length || names.size!==rows.size)duplicate();
      const ids=[];
      for(const item of copyingRows){
        const original=originals.get(item.id);
        if(!original || original.name!==item.name || !!original.archivedAt!==item.archived || byId.has(item.id))conflict();
        const key=profileKey(original.name);
        if(names.has(key))duplicate();
        names.add(key);
        tx.create(dest.doc(item.id),{...original,legacyNames:[]});
        ids.push(item.id);
      }
      result={ids};
    } else {
      if(names.has(profileKey(name)))duplicate();
      if(renaming) {
        const current=byId.get(profileId), prior=current?.data();
        if(!prior || prior.archivedAt || prior.name!==previousName)conflict();
        const legacyNames=prior.legacyNames ?? [prior.name];
        if(!Array.isArray(legacyNames))conflict();
        tx.update(current.ref,{name,legacyNames});
        result={id:profileId,name};
      } else {
        tx.create(created,{name,legacyNames:[],createdAt:new Date()});
        result={id:created.id,name};
      }
    }
    tx.set(lock,{revision:randomBytes(12).toString('hex')});
    return result;
  });
}
// 在同一事务内确认档案归属和剩余有效档案，避免双端同时归档最后两人。
async function archiveProfile({db,uid,data}) {
  const {space,profileId,restore}=data||{};
  if(!validId(space)||!validId(profileId)||typeof restore!=='boolean')throw new AccessError(400,'档案参数不完整。');
  const profiles=db.collection(root+'/users/'+space+'/profiles');
  return profileTransaction(db,space,async tx=>{
    await checkSpace(tx,db,space,uid);
    const rows=await tx.get(profiles);
    const profile=rows.docs.find(d=>d.id===profileId);
    if(!profile)throw new AccessError(409,'档案已变化，请刷新。');
    if(Boolean(profile.data().archivedAt)===restore){
      if(!restore && !rows.docs.some(d=>d.id!==profileId && !d.data().archivedAt))
        throw new AccessError(409,'至少需要保留一个使用中的档案。');
      tx.update(profile.ref,{archivedAt:restore?null:new Date()});
    }
    return {archived:!restore};
  });
}

async function recordTypingScore(db, data) {
  const { score, user } = data || {};
  if (!Number.isFinite(score) || score <= 0 || typeof user !== 'string' || !user.trim() || user.length > 20) {
    throw new AccessError(400,'成绩无效。');
  }
  const ref = db.doc(root+'/public/data/typingScores/top10');
  const entry = {score,user,date:new Date().toISOString().slice(0,10)};
  await db.runTransaction(async tx => {
    const scores = (await tx.get(ref)).data()?.scores ?? [];
    if (!Array.isArray(scores)) throw new AccessError(409,'排行榜数据需要核实。');
    tx.set(ref,{scores:[...scores,entry].sort((a,b)=>a.score-b.score).slice(0,10)},{merge:true});
  });
}

module.exports = {AccessError, verifiedUid, syncAccess, checkQuota, recordTypingScore, archiveProfile, manageProfile};
