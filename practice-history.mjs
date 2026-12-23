import {asHistory, resolveProfile, timeMs, visibleWrong} from './learning-data.mjs?v=quiz7';
import {joinPractice} from './practice-store.mjs?v=quiz7';

// 每次订阅独享一个只读索引。合并、重试仍使用服务端原件，不能用这里的显示副本写回。
export function createPracticeHistory() {
    const singles=new Map(), groups=new Map(), partOwners=new Map();
    let started=false, order=[], sessions=[], profiles=null, selected=null;
    let incomplete=0, unresolved=0, undated=0, noDetails=0;

    function assign(entry) {
        entry.owner=resolveProfile(entry.session,profiles)?.id ?? null;
        if(entry.owner===null)unresolved++;
    }

    function remove(entry) {
        if(!entry)return;
        if(entry.owner===null)unresolved--;
        if(entry.time===null)undated--;
        if(entry.missing)noDetails--;
        if(selected?.id===entry.owner)selected=null;
    }

    function project(raw) {
        const session=asHistory(raw);
        const entry={session,time:timeMs(raw.endTime),missing:!session.sessionWords.length && !session.summaryOnly};
        if(profiles)assign(entry);
        if(entry.time===null)undated++;
        if(entry.missing)noDetails++;
        if(selected?.id===entry.owner)selected=null;
        return entry;
    }

    function update(doc,removed,dirty) {
        const id=doc.id;
        if(!removed && doc.metadata?.hasPendingWrites)return false;
        if(partOwners.has(id)){
            const group=partOwners.get(id);
            group.parts.delete(id);
            dirty.add(group);
            partOwners.delete(id);
        }else if(singles.has(id)){
            remove(singles.get(id));
            singles.delete(id);
        }else if(removed)return false;

        if(!removed){
            const row={...doc.data(),id};
            if(!row.sessionPart)singles.set(id,project(row));
            else{
                const key=row.sessionPart.id;
                if(!groups.has(key))groups.set(key,{key,parts:new Map(),entry:null,incomplete:false});
                const group=groups.get(key);
                group.parts.set(id,row);
                partOwners.set(id,group);
                dirty.add(group);
            }
        }
        return true;
    }

    function apply(snapshot) {
        const dirty=new Set();
        let changed=false;
        if(!started || typeof snapshot.docChanges!=='function'){
            // 首批或缺少变更信息时才读整份快照。
            singles.clear();groups.clear();partOwners.clear();
            incomplete=unresolved=undated=noDetails=0;
            selected=null;
            order=[];
            for(const doc of snapshot.docs){
                order.push(doc.id);
                update(doc,false,dirty);
            }
            started=changed=true;
        }else{
            // 包含写入确认事件，不能把本机暂存的分段提前计入成绩。
            for(const {type,doc,oldIndex,newIndex} of snapshot.docChanges({includeMetadataChanges:true})){
                if(type!=='added' && (type==='removed'||oldIndex!==newIndex)){
                    const i=order[oldIndex]===doc.id ? oldIndex : order.indexOf(doc.id);
                    if(i>=0)order.splice(i,1);
                }
                if(type!=='removed' && (type==='added'||oldIndex!==newIndex)){
                    if(newIndex>=0)order.splice(newIndex,0,doc.id);
                    else order.push(doc.id);
                }
                if(update(doc,type==='removed',dirty))changed=true;
            }
        }
        if(!changed)return false;
        for(const group of dirty){
            remove(group.entry);
            if(group.incomplete)incomplete--;
            if(!group.parts.size){
                groups.delete(group.key);
                continue;
            }
            const result=joinPractice([...group.parts.values()]);
            group.incomplete=result.incomplete.length!==0;
            if(group.incomplete)incomplete++;
            group.entry=group.incomplete?null:project(result.sessions[0]);
        }
        // 保留全量 joinPractice 的同时间排序，单文档在前，分段场次按首次出现次序。
        const entries=[], parts=new Set();
        for(const id of order){
            const entry=singles.get(id);
            if(entry)entries.push(entry);
            else if(partOwners.has(id))parts.add(partOwners.get(id));
        }
        for(const group of parts)if(group.entry)entries.push(group.entry);
        entries.sort((a,b)=>(b.time??-Infinity)-(a.time??-Infinity));
        sessions=entries.map(e=>e.session);
        ordered=entries;
        return true;
    }

    let ordered=[];
    function view(roster,profile) {
        // 改名、旧名重用及归档会影响旧场次归属，整份档案变化时重新解析。
        if(profiles!==roster){
            profiles=roster;
            unresolved=0;
            for(const entry of ordered)assign(entry);
            selected=null;
        }
        const id=profile?.archivedAt?null:profile?.id??null;
        const cutoff=timeMs(profile?.wrongArchivedAt);
        if(!selected || selected.id!==id || selected.cutoff!==cutoff){
            const rows=id?ordered.filter(e=>e.owner===id).map(e=>e.session):[];
            selected={id,cutoff,rows,wrong:rows.filter(s=>visibleWrong(s,cutoff))};
        }
        return selected;
    }

    return {apply,view,get sessions(){return sessions},
        get counts(){return {incomplete,unresolved,undated,noDetails}}};
}
