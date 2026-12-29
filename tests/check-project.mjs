// 在空目录验证源码能独立加载，只复制明确列出的文件。不会调用 Firebase 或更改 Git 索引。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync,constants,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmdirSync,unlinkSync} from 'node:fs';
import {dirname,join,posix} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const files=[
    'index.html','index-old.html','index20260605.html','智能英语单词默写工具0802增加重命名功能.html',
    'KB_United_States.svg.png','CNAME','learning-data.mjs','practice-input.mjs','practice-history.mjs',
    'practice-store.mjs','office-input.mjs','vocabulary-import.mjs','library-picker.mjs','pronunciation.mjs',
    'vendor/jszip-3.10.1.min.js','vendor/jszip-LICENSE.txt','vendor/pako-LICENSE.txt',
    'package.json','package-lock.json','functions/package.json','functions/package-lock.json',
    'functions/index.js','functions/access.js','functions/import-vocabulary.js','firebase.json','firestore.rules',
    'tests/app.test.mjs','tests/learning.test.mjs','tests/page.mjs','tests/local-firestore.mjs',
    'tests/firestore-emulator.mjs','tests/browser.mjs','tests/browser-flows.mjs','tests/history-benchmark.mjs',
    'tests/check-project.mjs','tests/README.md'
];
const required=new Set(files);
assert.equal(files.length,required.size);
const missing=list=>files.filter(name=>!list.has(name));
const list=dir=>new Set(['','functions','tests','vendor'].flatMap(sub=>{
    const path=join(dir,sub);
    let rows;
    try{rows=readdirSync(path);}catch(e){if(e.code==='ENOENT')return [];throw e;}
    return rows.filter(name=>required.has(posix.join(sub,name)) && lstatSync(join(path,name)).isFile())
        .map(name=>posix.join(sub,name));
}));
const read=(dir,name)=>readFileSync(join(dir,name),'utf8');
function inspect(dir){
    const absent=missing(list(dir));
    assert.deepEqual(absent,[],'缺少文件 '+absent.join(', '));
    for(const name of files){
        assert.ok(lstatSync(join(dir,name)).size>0,'空文件 '+name);
        if(!/\.(mjs|js)$/.test(name) && name!=='index.html' || name.startsWith('vendor/'))continue;
        const src=read(dir,name);
        // 含动态加载的 Office 解析器和 CommonJS 云函数。所有相对路径必须来自清单。
        const base=posix.dirname(name);
        const anchor=src.match(/createRequire\(new URL\(['"]([^'"]+)['"]/);
        const requireBase=anchor?posix.dirname(posix.join(base,anchor[1])):base;
        for(const [expr,path] of src.matchAll(/\b(?:from\s*|require\s*\(\s*|import\s*(?:\(\s*)?)['"](\.\.?\/[^'"]+)['"]/g)){
            const module=path.split('?')[0];
            let local=posix.join(expr.startsWith('require')?requireBase:base,module);
            if(!name.startsWith('tests/') && module.endsWith('.mjs')){
                const version=local==='pronunciation.mjs'?'quiz8':'quiz7';
                assert.equal(path,module+'?v='+version,name+' 的本地模块版本不一致');
            }
            if(!posix.extname(local))local+='.js';
            assert.ok(required.has(local),name+' 引用了清单外的文件 '+local);
        }
    }
    const config=JSON.parse(read(dir,'firebase.json'));
    assert.equal(config.firestore.rules,'firestore.rules');
    assert.ok(config.functions.some(f=>f.source==='functions'));
    for(const sub of ['','functions']){
        const spec=JSON.parse(read(dir,join(sub,'package.json')));
        const lock=JSON.parse(read(dir,join(sub,'package-lock.json')));
        if(sub){
            assert.equal(spec.main,'index.js');
            const fn=config.functions.find(f=>f.source==='functions');
            assert.equal(spec.engines?.node,'24','云函数运行时需要 Node.js 24');
            assert.equal(fn.runtime,'nodejs'+spec.engines.node,'Firebase 与 package.json 的运行时不一致');
            assert.deepEqual(lock.packages[''].engines,spec.engines,'云函数锁文件运行时不一致');
        }
        for(const key of ['dependencies','devDependencies']){
            assert.deepEqual(lock.packages[''][key],spec[key]);
            for(const name of Object.keys(spec[key]??{})){
                assert.ok(lock.packages['node_modules/'+name]?.version,'锁文件缺少 '+name);
            }
        }
    }
}

inspect(root);
if(process.argv.includes('--require-tracked')){
    const tracked=new Set(execFileSync('git',['ls-files','-z'],{cwd:root,encoding:'utf8'}).split('\0'));
    const absent=missing(tracked);
    assert.deepEqual(absent,[],'Git 尚未跟踪 '+absent.join(', '));
}
const cache=join(root,'node_modules/.cache');
mkdirSync(cache,{recursive:true});
const copy=mkdtempSync(join(cache,'vocab-check-'));
const created=[],dirs=new Set();
try{
    for(const name of files){
        const dest=join(copy,name),parent=dirname(dest);
        if(parent!==copy && !dirs.has(parent)){mkdirSync(parent);dirs.add(parent);}
        copyFileSync(join(root,name),dest,constants.COPYFILE_EXCL);
        created.push(dest);
        assert.ok(readFileSync(dest).equals(readFileSync(join(root,name))),name);
    }
    inspect(copy);
    // 直接加载副本的模块图，逐个检查页面实际使用的命名导出。单纯语法检查不会链接模块。
    const entry=read(copy,'index.html').split('<script type="module">')[1].split('</script>')[0];
    const imports=[...entry.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"](\.\/[^'"]+\.mjs\?v=quiz[78])['"]/g)];
    assert.deepEqual(imports.map(m=>m[2].slice(2).split('?')[0]).sort(),
        files.filter(name=>name.endsWith('.mjs') && !name.includes('/')).sort());
    for(const [,names,specifier] of imports){
        const exports=await import(new URL(specifier,pathToFileURL(join(copy,'index.html'))));
        for(const name of names.split(',').map(n=>n.trim().split(/\s+as\s+/)[0]).filter(Boolean))
            assert.ok(Object.hasOwn(exports,name),specifier+' 没有提供 '+name);
    }
    for(const name of files){
        const partial=new Set(files);
        partial.delete(name);
        assert.deepEqual(missing(partial),[name]);
    }
    console.log('PASS 独立目录逐字节核对 '+files.length+' 个文件，依赖、许可文件、规则和两份锁文件齐备');
    for(const name of files.filter(name=>name.endsWith('.js')||name.endsWith('.mjs'))){
        execFileSync(process.execPath,['--check',name],{cwd:copy});
    }
    // 仅共享本机已安装的 npm 依赖，页面与本地模块均来自副本。
    execFileSync(process.execPath,['--test','tests/learning.test.mjs','tests/app.test.mjs'],{cwd:copy,stdio:'inherit'});
}finally{
    // 仅清理本次独占创建的副本，目录非空时保留。
    for(const file of created)unlinkSync(file);
    for(const dir of dirs)rmdirSync(dir);
    rmdirSync(copy);
}
