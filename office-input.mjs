// 只在选择 Office 文档时加载本机 ZIP 库。只读单元格文本，不执行公式或访问文档外部链接。
const elements = (root,name) => [...root.getElementsByTagNameNS('*',name)];
const textRuns = root => elements(root,'t').map(t=>t.textContent).join('');
const cellText = s => s.replace(/\s+/g,' ').trim();

async function xmlReader(file) {
    await import('./vendor/jszip-3.10.1.min.js');
    const zip = await globalThis.JSZip.loadAsync(await file.arrayBuffer());
    let remaining = 16 * 1024 * 1024;
    return async (path,optional=false) => {
        const entry = zip.file(path);
        if (!entry && optional) return null;
        if (!entry) throw Error('缺少工作簿或文档内容');
        const text = await new Promise((resolve,reject)=>{
            const reader = entry.internalStream('uint8array');
            const decoder = new TextDecoder('utf-8',{fatal:true});
            let value = '';
            reader.on('data',chunk=>{
                remaining -= chunk.length;
                try {
                    if (remaining<0) throw Error('解压后的文档过大，请拆分文件');
                    value += decoder.decode(chunk,{stream:true});
                } catch(error) { reader.pause(); reject(error); }
            }).on('error',reject).on('end',()=>{
                try { resolve(value+decoder.decode()); } catch(error) { reject(error); }
            }).resume();
        });
        if (/<!DOCTYPE/i.test(text)) throw Error('不支持此文档结构');
        const xml = new DOMParser().parseFromString(text,'application/xml');
        if (elements(xml,'parsererror').length) throw Error('文档结构异常');
        return xml;
    };
}

function wordText(xml) {
    const rows=[];
    for(const node of elements(xml,'body')[0].children) {
        if(node.localName==='p') {
            const line=elements(node,'r').flatMap(run=>[...run.children]).map(part=>
                part.localName==='t' ? part.textContent : part.localName==='tab' ? '\t' :
                    ['br','cr'].includes(part.localName) ? '\n' : '').join('');
            if(line.trim())rows.push(line);
        } else if(node.localName==='tbl') {
            for(const tr of elements(node,'tr')) {
                const cells=[...tr.children].filter(c=>c.localName==='tc').map(c=>
                    cellText(elements(c,'p').map(textRuns).join(' ')));
                if(cells.some(Boolean))rows.push(cells.join('\t'));
            }
        } else if (textRuns(node).trim()) throw Error('有特殊文本区域，请先另存为纯文本');
    }
    if(!rows.length)throw Error('未获取文字。扫描件请改用图片或 PDF');
    return rows.join('\n');
}

async function excelText(read) {
    const book=await read('xl/workbook.xml');
    const rels=elements(await read('xl/_rels/workbook.xml.rels'),'Relationship');
    const shared=await read('xl/sharedStrings.xml',true);
    const strings=shared ? elements(shared,'si').map(textRuns) : [];
    const groups=[];
    for(const sheet of elements(book,'sheet')) {
        const name=sheet.getAttribute('name');
        const ref=[...sheet.attributes].find(a=>a.localName==='id')?.value;
        const rel=rels.find(r=>r.getAttribute('Id')===ref);
        const target=rel?.getAttribute('Target') || '';
        if(!name || !/^((\/?xl\/)?worksheets\/[^/]+\.xml)$/i.test(target) || rel.hasAttribute('TargetMode'))
            throw Error('工作表引用异常');
        if(['hidden','veryHidden'].includes(sheet.getAttribute('state')))
            throw Error('含隐藏工作表，请先将要导入的表单独保存');
        const doc=await read('xl/'+target.replace(/^\/?xl\//i,''));
        const rows=[];
        for(const row of elements(doc,'row')) {
            const values=['',''];
            const location=name+' 第 '+(row.getAttribute('r') || '?')+' 行';
            if(['1','true'].includes(row.getAttribute('hidden')))throw Error(location+' 已隐藏，请先核对可见内容');
            for(const c of elements(row,'c')) {
                const col=c.getAttribute('r')?.match(/^[A-Z]+/)?.[0];
                const type=c.getAttribute('t');
                if(elements(c,'f').length || type==='e')throw Error(location+' 含公式或错误值，请先粘贴为值');
                const raw=elements(c,'v')[0]?.textContent ?? '';
                const value=type==='inlineStr' ? textRuns(c) : type==='s' ?
                    (/^\d+$/.test(raw) ? strings[Number(raw)] : null) : raw;
                if(value==null)throw Error(location+' 的文字未获取');
                if(!value.trim())continue;
                if(col!=='A' && col!=='B')throw Error(location+' 请只保留 A 列英文和 B 列中文');
                const index=col==='A'?0:1;
                if(values[index])throw Error(location+' 同一位置含多个值');
                values[index]=cellText(value);
            }
            if(!values.some(Boolean))continue;
            if(!values[0])throw Error(location+' 缺少英文');
            rows.push(values[1] ? values.join('\t') : values[0]);
        }
        if(rows.length)groups.push({name,rows});
    }
    if(!groups.length)throw Error('没有可读取的单元格');
    return groups.map(g=>(groups.length>1?'## '+g.name+'\n':'')+g.rows.join('\n')).join('\n');
}

export async function readOfficeText(file) {
    const excel=/\.xlsx$/i.test(file.name);
    try {
        const read=await xmlReader(file);
        return excel ? await excelText(read) : wordText(await read('word/document.xml'));
    } catch(err) {
        const reason=/[\u4e00-\u9fff]/.test(err?.message) ? err.message : '文件损坏、已加密或格式不符';
        throw Error((excel?'Excel 工作簿':'Word 文档')+'读取失败，'+reason+'。可复制两列或另存为 CSV。');
    }
}

// 复用本地 ZIP 库生成可编辑的 A4 Word 表格。学生卷只序列化题号和题面。
export async function worksheetDocx(title,items,key=false){
    await import('./vendor/jszip-3.10.1.min.js');
    const zip=new globalThis.JSZip();
    const mime='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    zip.file('[Content_Types].xml',xml+
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'+
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'+
        '<Default Extension="xml" ContentType="application/xml"/>'+
        '<Override PartName="/word/document.xml" ContentType="'+mime+'.main+xml"/></Types>');
    zip.file('_rels/.rels',xml+
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'+
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
    const escape=text=>String(text).replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,'')
        .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
    const paragraph=(text,size,bold=false,align='left',after=0)=>
        '<w:p><w:pPr><w:spacing w:before="0" w:after="'+after+'"/><w:jc w:val="'+align+'"/></w:pPr>'+
        '<w:r><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="宋体"/>'+
        (bold?'<w:b/>':'')+'<w:sz w:val="'+size+'"/></w:rPr><w:t xml:space="preserve">'+escape(text)+'</w:t></w:r></w:p>';
    const widths=[740,4280,5086];
    const row=(texts,header=false)=>{
        const cells=texts.map((text,i)=>{
            const line=header?'36454B':i===2?'747F87':'D4D9DD';
            return '<w:tc><w:tcPr><w:tcW w:w="'+widths[i]+'" w:type="dxa"/>'+
                '<w:tcBorders><w:bottom w:val="single" w:sz="'+(header?10:4)+'" w:color="'+line+'"/></w:tcBorders>'+
                '<w:vAlign w:val="center"/></w:tcPr>'+paragraph(text,header?21:24,header,i?'left':'center')+'</w:tc>';
        }).join('');
        return '<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="'+(header?490:630)+'" w:hRule="atLeast"/>'+
            (header?'<w:tblHeader/>':'')+'</w:trPr>'+cells+'</w:tr>';
    };
    const label=key?'参考答案':'学生卷';
    const meta=key?'共 '+items.length+' 题    同一题列出多个答案时，写对任一个即可。':
        '姓名 ______________          日期 ______________          得分 ______ / '+items.length;
    const body=paragraph(title+' · '+label,36,true,'center',160)+paragraph(meta,22,false,'center',180)+
        '<w:tbl><w:tblPr><w:tblW w:w="10106" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>'+
        '<w:tblGrid>'+widths.map(n=>'<w:gridCol w:w="'+n+'"/>').join('')+'</w:tblGrid>'+
        row(['题号','中文释义',key?'参考答案':'请写出英文'],true)+
        items.map((q,i)=>row([i+1,q.chinese,key?q.accepted.join(' / '):''])).join('')+'</w:tbl>';
    zip.file('word/document.xml',xml+
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+body+
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'+
        '<w:pgMar w:top="850" w:right="900" w:bottom="850" w:left="900" w:header="350" w:footer="350" w:gutter="0"/>'+
        '</w:sectPr></w:body></w:document>');
    return zip.generateAsync({type:'blob',mimeType:mime,compression:'DEFLATE'});
}
