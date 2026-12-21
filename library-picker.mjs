// 只维护本次弹窗的临时勾选。关闭重开会创建新根节点，旧请求不能更新新的选词或按钮。
export async function mountLibraryPicker(tree, {libraries, subsets, words, countWords, changed}) {
    const document = tree.ownerDocument;
    const root = document.createElement('div');
    tree.replaceChildren(root);
    const current = () => tree.contains(root);
    const choices = new WeakMap();
    let selecting = 0;

    function update() {
        if (!current()) return;
        const selected = Array.from(root.querySelectorAll('.word-checkbox:checked'), cb => choices.get(cb));
        changed(selected, selecting > 0);
    }
    function button(text, className) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = className;
        b.textContent = text;
        return b;
    }
    function setExpanded(toggle, list, open) {
        toggle.setAttribute('aria-expanded', String(open));
        toggle.firstElementChild.classList.toggle('expanded', open);
        list.classList.toggle('show', open);
    }
    // 每个节点一次只发起一项读取。读空和读取失败分开处理，失败可在原位置重试。
    function lazy(list, read, render, label) {
        let pending;
        const load = () => {
            if (pending) return pending;
            const status = document.createElement(list.tagName === 'UL' ? 'li' : 'div');
            status.className = 'picker-status';
            status.setAttribute('role','status');
            status.textContent = '正在加载' + label + '…';
            list.replaceChildren(status);
            pending = Promise.resolve().then(read).then(rows => {
                if (!current()) return false;
                const fragment = document.createDocumentFragment();
                render(rows,fragment);
                if (rows.length) list.replaceChildren(fragment);
                else status.textContent = '暂无' + label;
                return true;
            }).catch(() => {
                pending = null;
                status.textContent = label + '加载失败，';
                const retry = button('重试','picker-retry');
                retry.onclick = load;
                status.append(retry);
                return false;
            });
            return pending;
        };
        return load;
    }
    function bindToggle(toggle, list, load) {
        toggle.onclick = () => {
            const open = !list.classList.contains('show');
            setExpanded(toggle,list,open);
            if (open) load();
        };
    }
    function makeUnit(lib, unit, container, reportCount) {
        const node = document.createElement('div');
        node.className = 'subset-node';
        node.innerHTML = `
            <div class="subset-header">
                <input type="checkbox" class="subset-checkbox">
                <button type="button" class="subset-disclosure" aria-expanded="false">
                    <span class="subset-toggle" aria-hidden="true">▶</span><span class="subset-name"></span>
                </button>
                <div class="subset-quick-select">
                    <input type="number" class="subset-count-input" min="1" placeholder="N" inputmode="numeric">
                    <button type="button" class="subset-quick-btn subset-first-btn" title="选择前 N 个">前 N</button>
                    <button type="button" class="subset-quick-btn subset-last-btn" title="选择后 N 个">后 N</button>
                </div>
            </div>
            <ul class="words-list-container"></ul>`;
        const head = node.firstElementChild, list = node.lastElementChild;
        const check = head.querySelector('input'), toggle = head.querySelector('button');
        const name = head.querySelector('.subset-name'), input = head.querySelector('.subset-count-input');
        const title = unit.name || '未命名单元';
        name.textContent = title;
        for (const el of [check,input,list]) el.dataset.subsetId = unit.id;
        check.setAttribute('aria-label','全选 '+title);
        input.setAttribute('aria-label',title+' 快选词数，默认 10');
        const controls = head.querySelectorAll('input, .subset-quick-btn');
        let boxes = null;
        const refresh = () => {
            const n = boxes.filter(cb => cb.checked).length;
            check.checked = n > 0 && n === boxes.length;
            check.indeterminate = n > 0 && n < boxes.length;
            update();
        };
        const setCount = count => { name.textContent = title + ' (' + count + ' 词)'; };
        const load = lazy(list, () => words(unit.id), (rows,fragment) => {
            boxes = [];
            for (const row of rows) {
                const li = document.createElement('li');
                li.className = 'word-item';
                const english = typeof row.english === 'string' ? row.english.trim() : '';
                const chinese = typeof row.chinese === 'string' && row.chinese.trim() ? row.chinese : null;
                if (!english) {
                    li.textContent = '英文缺失，无法选择';
                } else {
                    const label = document.createElement('label');
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.className = 'word-checkbox';
                    cb.dataset.subsetId = unit.id;
                    cb.dataset.english = english;
                    choices.set(cb,{english, chinese, wordId:row.id??null, subsetId:unit.id, subsetName:unit.name ?? null,
                        libraryId:lib.id, libraryName:lib.name ?? null});
                    boxes.push(cb);
                    label.append(cb,english+' — '+(chinese || '暂无释义'));
                    li.append(label);
                }
                fragment.append(li);
            }
            input.max = String(boxes.length);
            for (const el of controls) el.disabled = !boxes.length;
            setCount(rows.length);
            reportCount(rows.length);
        },'单词');
        list.addEventListener('change',refresh);
        bindToggle(toggle,list,load);
        const select = async action => {
            if (check.disabled) return;
            const checked = check.checked;
            const requested = input.value === '' ? 10 : Math.max(1, Math.trunc(Number(input.value)));
            selecting++;
            for (const el of controls) el.disabled = true;
            update();
            try {
                if (!await load() || !boxes.length) {
                    check.checked = false;
                    setExpanded(toggle,list,true);
                    return;
                }
                const count = Math.min(requested, boxes.length);
                if (action !== 'all') input.value = String(count);
                boxes.forEach((cb,i) => {
                    cb.checked = action === 'all' ? checked : action === 'first' ? i < count : i >= boxes.length-count;
                });
            } finally {
                selecting--;
                for (const el of controls) el.disabled = boxes?.length === 0;
                if (boxes) refresh();
                else update();
            }
        };
        check.onchange = () => select('all');
        head.querySelector('.subset-first-btn').onclick = () => select('first');
        head.querySelector('.subset-last-btn').onclick = () => select('last');
        input.onkeydown = event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                select('first');
            }
        };
        container.append(node);
        return setCount;
    }

    function makeLibrary(lib, container) {
        const node = document.createElement('div');
        node.className = 'library-node';
        node.innerHTML = `<button type="button" class="library-header" aria-expanded="false">
            <span class="lib-toggle" aria-hidden="true">▶</span><span class="lib-name"></span><span class="lib-count"></span>
            </button><div class="library-subsets-container"></div>`;
        const head = node.firstElementChild, list = node.lastElementChild;
        head.querySelector('.lib-name').textContent = lib.name || '未命名词库';
        const label = head.querySelector('.lib-count');
        const load = lazy(list, () => subsets(lib.id), (units,fragment) => {
            const counts = new Map(), setters = new Map();
            const countButton = button('查看各单元词数','picker-counts');
            const showCounts = () => {
                const ready = counts.size === units.length;
                const sum = [...counts.values()].reduce((n,count) => n+count,0);
                label.textContent = (ready ? sum+' 词 · ' : '') + units.length + ' 个单元';
                countButton.hidden = ready;
            };
            // 只有用户要求查看数量时才读取其余单元的聚合计数，不下载整库单词。
            countButton.onclick = async () => {
                countButton.disabled = true;
                countButton.textContent = '正在统计…';
                try {
                    for (const unit of units) {
                        if (!current() || !list.classList.contains('show')) break;
                        if (counts.has(unit.id)) continue;
                        const count = await countWords(unit.id,unit.removedCount);
                        if (!counts.has(unit.id)) {
                            setters.get(unit.id)(count);
                            counts.set(unit.id,count);
                            showCounts();
                        }
                    }
                    countButton.textContent = '查看各单元词数';
                } catch {
                    countButton.textContent = '词数未获取，点此重试';
                } finally {
                    countButton.disabled = false;
                }
            };
            fragment.append(countButton);
            units.sort((a,b) => (a.name || '').localeCompare(b.name || '', 'zh-CN', {numeric:true,sensitivity:'base'}));
            for (const unit of units) {
                setters.set(unit.id, makeUnit(lib,unit,fragment,count => {
                    counts.set(unit.id,count);
                    showCounts();
                }));
            }
            showCounts();
        },'单元');
        bindToggle(head,list,load);
        container.append(node);
    }

    update();
    await lazy(root,libraries,(rows,fragment) => {
        rows.sort((a,b) => (a.name || '').localeCompare(b.name || '', 'zh-CN'));
        rows.forEach(lib => makeLibrary(lib,fragment));
    },'词库')();
}
