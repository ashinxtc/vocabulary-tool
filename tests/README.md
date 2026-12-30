# 学习记录、设备同步与导入复习的本地验收

适用于本地分支 `codex/p0-learning-data`，基于 `410f81d`。测试构造虚拟档案、词库、练习和身份，结束时关闭临时 Firestore 进程。无需登录 Firebase，测试不会读取或修改正式学习记录。

**不要用普通静态服务器直接打开首页来代替隔离测试。** 首页仍保留原项目连接配置，见 `index.html:6590`、`index.html:6972`。测试在执行页面脚本前替换了网络和初始化入口，见 `tests/page.mjs:24`、`tests/local-firestore.mjs:12`。

## 本地复现

本次使用 Windows PowerShell、Node.js 24.13.0 和 Java 17.0.19，并用 Node.js 20.20.2 对照旧版行为。以下命令在仓库根目录运行。首次准备依赖和模拟器需要联网，依赖和模拟器已就绪时，可以直接运行下面的测试命令。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix functions --engine-strict --ignore-scripts --no-audit --no-fund
$cache = 'node_modules/.cache/firestore'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$jar = Join-Path $cache 'cloud-firestore-emulator-v1.19.8.jar'
Invoke-WebRequest -Uri 'https://storage.googleapis.com/firebase-preview-drop/emulator/cloud-firestore-emulator-v1.19.8.jar' -OutFile $jar
npm test
npm run test:rules
npm run test:browser
```

浏览器测试使用 `playwright-core` 和本机 Chrome，在临时配置中创建两个独立浏览器会话。测 Edge 时先设置 `$env:VOCAB_CHANNEL='msedge'`，再运行 `npm run test:browser`。身份模拟器来自本机的 `firebase-tools`，本次版本为 15.19.0。默认检查 Windows 当前用户的 npm 全局目录，其他位置可设置 `VOCAB_FIREBASE_TOOLS` 指向含 `lib/emulator/auth/server.js` 的包目录。该入口属于内部实现，升级后需核对路径。见 `tests/browser.mjs:13`。

浏览器测试在内存中替换站点配置，用本地 Firebase SDK、Chart.js、Auth 和 Firestore 模拟器加载页面。页面访问站外网络会被拦截并记为测试失败。词典和 AI 使用固定响应。见 `tests/browser.mjs:27`、`tests/browser-flows.mjs:261`。

模拟器启动前校验文件 SHA-256。已有同版本文件可以用环境变量 `VOCAB_TEST_JAR` 指向它。`npm ci` 会重新创建根目录的依赖目录，模拟器应在这一步之后准备。测试仅绑定 `127.0.0.1` 的临时端口，项目 ID 为 `demo-vocab-local`。配置见 `tests/local-firestore.mjs:12`。参考 [Firebase 本地模拟器说明](https://firebase.google.com/docs/emulator-suite/connect_firestore)和 [Firebase 身份令牌校验说明](https://firebase.google.com/docs/auth/admin/verify-id-tokens)。

## 云函数与模型兼容性

云函数使用第二代 HTTP 入口 `geminiProxy` 和 Node.js 24。Firebase 配置、包声明和锁文件需要匹配，见 `firebase.json:5`、`functions/package.json:6`、`tests/check-project.mjs:57`。安装依赖和准备发布时请使用 Node.js 24。Node.js 20 仅用于对照旧版行为，已过[官方列出的停用日期](https://docs.cloud.google.com/functions/docs/runtime-support)。[Firebase 的运行时说明](https://firebase.google.com/docs/functions/manage-functions)指出，配置文件中的 runtime 优先于包声明。

| 服务 | 现有服务端密钥名 | 可选的服务端模型参数 | 默认值与核对依据 |
| --- | --- | --- | --- |
| Gemini | `GEMINI_API_KEY` | `VOCAB_GEMINI_MODEL` | `gemini-3.5-flash-lite`，备用 `gemini-3.1-flash-lite`，见[模型迁移表](https://aistudio.google.com/docs/deprecations#gemini-2.5-flash-models)和[结构化输出说明](https://aistudio.google.com/docs/structured-output) |
| DeepSeek | `DEEPSEEK_API_KEY` | `VOCAB_DEEPSEEK_MODEL` | `deepseek-flash`，见[模型列表](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)和 [JSON 输出说明](https://api-docs.deepseek.com/zh-cn/guides/json_mode/) |

默认值和参数定义见 `functions/index.js:22`。切换模型时只填写同一服务商的模型名，需先核对目标模型支持的输入格式和请求参数。请勿将密钥放进页面、测试数据、日志或版本库。正式环境的权限和额度需单独核对。客户端传入的地址和模型名不会改变服务端路由。

`npm run test:rules` 使用本机模拟器和虚拟密钥，覆盖两家接口的响应格式、缺字段、截断、限流、网络异常和服务端模型切换。脚本还会比对模拟档案、错题记录以及文档更新时间，见 `tests/local-firestore.mjs:25`、`tests/firestore-emulator.mjs:806`。上游调用限时 90 秒，早于页面的 110 秒。默认主模型明确返回 HTTP 503 时，使用相同请求向 Gemini 3.1 Flash-Lite 尝试一次。两次调用共享 90 秒。鉴权失败、限流、超时、响应不完整和自选模型均不触发此切换，见 `functions/index.js:71`。选择题仍按原有流程只为缺失或无效的题目请求备选模型，见 `functions/index.js:43`、`index.html:10416`、`vocabulary-import.mjs:133`。

## 验收内容

| 范围 | 验收方式 | 主要代码 |
| --- | --- | --- |
| 错题、档案 | A、B 各有全对与答错场次。归档 A 后，A 的历史、分析和 B 的记录保持原样。A 可见新错题，恢复后重新看到全部旧错题。归档档案也可恢复。 | `learning-data.mjs:106`、`index.html:13041`、`index.html:14664` |
| 身份与旧资料 | 新场次固定使用开始时的档案 ID。改名保留旧名映射，重用旧名不继承记录。无法唯一匹配、缺失结束时间的资料在设置里显示数量，两者可能重叠。 | `learning-data.mjs:22`、`index.html:8055`、`index.html:9285`、`index.html:14642` |
| 作答与时长 | 核对逐词对错、总分、分母、用时，覆盖听写、拼写、跟拼、重测、跟打、选择、卡片及句子填空。未答不计错，零作答不写入，重复完成只保存一次。 | `learning-data.mjs:111`、`index.html:10104`、`index.html:11291`、`index.html:12247` |
| 答对自动继续 | 拼写、听写、跟打、四选一和句子填空答对后展示约 1 秒反馈，末题沿用原场次结算。手动提前切题、连续跟打、重听、暂停和离开不会触发重复推进。跟打反馈不计入 WPM。答错保留解析，完成跟拼自动继续，首次判错不变。恢复已判分的草稿仍由本人确认继续。 | `index.html:10141`、`tests/app.test.mjs:5768`、`tests/browser-flows.mjs:3072` |
| 卡片和熟记 | 预习不写入，复习翻完用完成数记录进度，供复习排程使用。翻卡和手动熟记均不计入测试正确率。旧卡片对错矛盾时只在读取副本中标为未知。熟记按档案生效，30 天到期或后续答错解除保护。 | `learning-data.mjs:66`、`learning-data.mjs:142`、`index.html:8184`、`index.html:11234` |
| 分析 | 逐词取最近的有效练习时间。新旧错题名称与立即重测都归为错题训练，保留练习量，排除在正式作答的掌握度分母之外。 | `learning-data.mjs:63`、`index.html:14118` |
| 同步与权限 | 先验身份和设备，再读取共享档案。旧设备恢复连接不自动复制个人数据。首次加入已有空间时，有本机数据可选择仅连接或合并，同名合并需要明确选择。冲突暂停，来源不改写，重复合并不重复计数。 | `functions/access.js:43`、`index.html:7653`、`index.html:7859`、`learning-data.mjs:173` |
| 服务端 | 测试拒绝跨空间访问、改写或删除旧场次、自行授权、跨账号访问私有词库和客户端覆盖排行榜。验证云函数 HTTP 请求的身份检查、词典未配置回退和排行榜事务。 | `firestore.rules:8`、`firestore.rules:57`、`firestore.rules:79`、`functions/index.js:170` |
| 老版汇总 | 两个历史页面的看词打字模式曾写入空逐词列表。只在总词数、得分及已有正确率一致时计入汇总，不推断单词错对。 | `index-old.html:1733`、`index20260605.html:2071`、`learning-data.mjs:81`、`index.html:14169` |
| 导入 | 支持中英空格、短语、#、两列粘贴和常见两列 CSV。无效行显示行号并暂停。TXT、CSV、TSV、DOCX、XLSX 均在本机读取。图片和 PDF 需要上传识别，缺少释义时提交对应英文，选择 AI 分组时提交预览中的词义对。旧版 XLS 与 DOC 需先转换。 | `practice-input.mjs:48`、`practice-input.mjs:92`、`index.html:10044`、`index.html:13115` |
| 精选复习 | 沿用 65% 熟悉词目标，断练满 7 天且候选超过 10 词才混排。按实际配额取整，某一组不足用另一组补齐。首页、词单和练习共享本次选择。 | `learning-data.mjs:302`、`index.html:8856`、`tests/browser-flows.mjs:465` |

`npm run test:rules` 使用 JSDOM 和模拟身份验证器，覆盖从旧记录到新增场次的模拟器联测。见 `tests/firestore-emulator.mjs:499`。`npm run test:browser` 另行验证桌面和窄屏、跨设备监听、改名刷新、档案和错题归档与恢复、分析图表、卡片、输入保护及完整 15 词练习。

### P1 记忆和首页

| 范围 | 验收方式 | 主要代码 |
| --- | --- | --- |
| 记忆阶段 | 按档案、英文和本地日期统计独立听写或拼写。同日跨场最多晋级一次。当日有独立回忆错误就重置，当场重测不消除这次错误。仍沿用 1、2、4、7、15、30 天的间隔阶梯以及手动速验保护。 | `learning-data.mjs:245`、`learning-data.mjs:257`、`index.html:8243` |
| 跟打与辨析 | 跟打五遍仍计五次作答。翻卡、跟打、选择和带选项填空不直接晋级。只有辅助练习的新词次日可自测，继续跟打不会推迟。题型不明时保留成绩，不推断独立回忆。 | `tests/app.test.mjs:709`、`learning-data.mjs:248` |
| 掌握度 | 只有正式听写、拼写进入单词掌握度。至少连续两个不同练习日独立通过，还要满足原正确率、衰减和新近程度条件。辅助题仍有原始成绩，翻卡和熟记仍不计正确率。旧数据不回写，重算后分组与复习顺序可能变化。 | `index.html:14138`、`index.html:14238` |
| 跟打加载 | 同词复用音标查询。延迟返回时所输入的字母仍然高亮，保留原分节标注。切换题目后上一题不能触发新题的发音检测。 | `index.html:11031`、`tests/app.test.mjs:882` |
| 原位跟打 | 当前字母有下划线，输错后标红并在 300 毫秒后清空本遍。重打耗时保留，整词拼对才计一次正确并自动继续。快速连打的下一词首字母不会丢失。提前结束只结算完成遍次。 | `index.html:11665`、`tests/app.test.mjs:307`、`tests/app.test.mjs:333` |
| 输入与续练 | 空格、撇号、连字符按原词匹配，音节点不占键位。输入法组合期间只保存上次确认的进度。旧版已判分草稿保留得分，未提交的完整输入需主动确认。 | `practice-input.mjs:23`、`index.html:11633`、`tests/app.test.mjs:396`、`tests/app.test.mjs:429` |
| 渐进隐藏 | 系统词库、新词录入和错题攻坚共用本机偏好，默认关闭。至少两遍才启用，先看完整单词，逐步隐藏元音及其余字母，保留各段首字母、空格和标点。遮挡时隐藏例句，点“看一眼”短暂显示原词。刷新和重试保持原遮挡位置。 | `index.html:13238`、`practice-input.mjs:34`、`tests/learning.test.mjs:44`、`tests/browser-flows.mjs:1765` |
| 实时跟打统计 | 首次有效输入开始计时，后台暂停。每 5 个正确字符折算 1 词，未满一秒的速度显示横线。按键准确率包含重试前的按键，无错遍数只计算已完成遍次。退格、提示、误触中文输入法不计失误。汇总量只随本机草稿保存，旧稿标明统计起点。 | `practice-input.mjs:79`、`index.html:9739`、`index.html:11405`、`tests/app.test.mjs:452`、`tests/app.test.mjs:489` |
| 跟打后默写与出卷 | 按已结算的英中词义对去重。看中文默写和试卷合并同义题，听音按播放的单词判分。预览往返不写成绩，开练前重新核对档案，默写与交卷单独保存，保留跟打原件。 | `index.html:11239`、`index.html:13645`、`practice-store.mjs:257`、`tests/app.test.mjs:531`、`tests/app.test.mjs:558`、`tests/learning.test.mjs:758`、`tests/browser-flows.mjs:1842` |
| 跨模式回归 | 实际从错题本进入跟打，两次重试后完成，刷新逐字段比对旧成绩及错题。320 像素触屏模拟下点词聚焦，短语空格后刷新续打，深色模式检查长词换行。 | `tests/browser-flows.mjs:1633` |
| 易错字母 | 跟打只在本机本轮草稿里保存字母对的累计次数。非字母位置和未获取的旧数据分开标明。失配的统计不覆盖作答或改变最终正确率。 | `practice-input.mjs:50`、`practice-input.mjs:99`、`tests/learning.test.mjs:90` |
| 键盘专项 | 从结算页进入，按目标键与常误按的键进行对比练习，复用 A–Z 指法。键盘和触屏均可操作，不上传分数或改变错题。档案变化时清除专项和导出入口。 | `index.html:12565`、`index.html:12578`、`tests/app.test.mjs:658`、`tests/browser-flows.mjs:1878` |
| 沉浸与暂停 | 设置仅影响本机跟打。字号、音标、中文、例句、音效与朗读方式可恢复默认。暂停保留输入并停止跟读，暂停时长不计入本遍用时或本场时长。 | `index.html:11445`、`index.html:11464`、`tests/app.test.mjs:577`、`tests/app.test.mjs:621` |
| 快捷键 | 在跟打页用 Esc 暂停，Enter 继续，Ctrl 重读，Alt + H 提示隐藏字母，Alt + T 切换中文，Alt + M 切换跟打音效。Tab 保留焦点导航，组合输入不触发快捷键。 | `index.html:11972`、`tests/app.test.mjs:577`、`tests/browser-flows.mjs:1878` |
| 导出报告 | 查看下载的 HTML，核对完成遍次、判分、易错键与每遍用时。报告无脚本及外部资源，可离线打印或另存 PDF。模拟含 HTML 标记的词条，核对文字安全显示且不含账号和原始输入。 | `index.html:11144`、`tests/app.test.mjs:685`、`tests/browser-flows.mjs:1878` |
| 首屏 | 默认收拢复习详情，可直接开始，也能切范围、换模式、查全部词单和验证熟记。以 30 个待复习词、未选系统词库、默认题型为样本，等字体和窗口过渡结束，在七种视口核对首屏按钮、导航和题型行列。另测深色模式与窄屏切换四个分区。 | `index.html:5364`、`index.html:8825`、`tests/browser-flows.mjs:115` |
| 选词 | 先读词库，展开才按词库查单元，展开或快选才按单元查单词。按需读取聚合计数，有已移除词条时核对实际可见词数。用查询参数和调用次数检查折叠、重复点击、失败重试、空单元、关闭重开。未选词时的随机出题和管理操作仍有各自的读取流程。 | `library-picker.mjs:28`、`library-picker.mjs:63`、`library-picker.mjs:165`、`index.html:14081`、`tests/app.test.mjs:351`、`tests/app.test.mjs:405` |
| 选词与复习范围 | 确认后才替换选词，可直接开始或确认后返回。管理页变更会更新相关选词。已选词复习及随机保鲜只看确认过的单词，排除取消勾选、词库管理和临时练习的干扰。浏览器核对前后 N、整单元、跨单元、刷新恢复、五遍跟打和原始数据。 | `index.html:8299`、`index.html:12736`、`tests/browser-flows.mjs:175` |

### P2 识别、导入与学习分析

| 范围 | 校验方式 | 主要代码 |
| --- | --- | --- |
| 文档读取 | 用 ZIP 构造有正文、表格的 DOCX 和含共享字符串、内联文字的 XLSX，核对两张表中的 1 个词和 3 个词。公式和损坏文档均暂停，保留草稿。XLSX 使用 A 列英文、B 列中文，含隐藏表、隐藏行或公式的表需先核对。 | `office-input.mjs:35`、`office-input.mjs:55`、`tests/browser-flows.mjs:500` |
| 识别与翻译 | 云函数通过模拟响应核对图片与 PDF 分发、分段、空结果和截断。只翻译缺义英文，每批 40 个，乱序时按英文对齐。重复答复、缺失、无效释义标为未知。无可靠中文提示时，听写和跟打仍可保留英文，快速导入暂停。 | `functions/index.js:217`、`vocabulary-import.mjs:31`、`tests/firestore-emulator.mjs:66` |
| 逐词校对 | 校对时可直接修改原文。优先使用已有单元标题，否则由用户选择提交词表给 AI。每批最多 120 词，返回编号逐个核对，跨批次汇总同名单元。编辑后旧预览失效，关闭后迟到的结果不覆盖新稿。 | `index.html:14958`、`index.html:15046`、`vocabulary-import.mjs:64`、`tests/app.test.mjs:577`、`tests/app.test.mjs:679` |
| 追加与新建 | 采用身份校验、目标检查和事务。追加只新增词条，遇到同词保留原义。按单元创建时在同一事务建立库、单元和单词。请求号对应的回执保存在独立路径，不写入学习记录。管理页整单元保存前重新读取，比对打开时的词条快照。 | `functions/import-vocabulary.js:111`、`functions/import-vocabulary.js:148`、`index.html:15085`、`index.html:14001` |
| 失败恢复 | 同一预览保存时双击和丢失回执后重试，校验返回总数。测试未授权、目标变更、提交前中断、505 词、上限及超限。浏览器逐字段比较追加前后的旧词和模拟学习记录。 | `tests/firestore-emulator.mjs:320`、`tests/firestore-emulator.mjs:373`、`tests/browser-flows.mjs:531`、`tests/app.test.mjs:650` |
| 题目质量 | 仅为漏题或不合格题目调用备用模型，四项去重并保留唯一英文答案。译文有缺失时四个选项统一只显示英文。填空题按原词和原提示匹配，缺题、重复、空格或选项异常不开始。 | `vocabulary-import.mjs:113`、`vocabulary-import.mjs:133`、`functions/index.js:297`、`tests/app.test.mjs:705` |
| 分析与练习 | 总题次、不同词数与正式听写拼写分开。计时不全展示覆盖量。趋势取最近 6 个有成绩的练习日，比较两组各 3 天的答对题数占比，差值用百分点表示。建议优先薄弱词，再选待自测和到期词，排除熟记保护期及缺中文提示的词。点击后最多练 10 个。 | `learning-data.mjs:337`、`learning-data.mjs:350`、`index.html:14118`、`index.html:14551`、`tests/app.test.mjs:509` |

本轮快速导入单文件限制为 10 MiB，本地 Office 文档读取的 XML 累计上限为 16 MiB。一次快速入库最多 150 个单元、2000 个词，服务端核对后的内容上限为 2 MiB。达到限制时提示拆分，不会自动截取前一部分。见 `practice-input.mjs:92`、`office-input.mjs:6`、`functions/import-vocabulary.js:111`、`functions/import-vocabulary.js:144`。

仓库自动测试使用模拟响应，不产生 AI 费用。本次单独获准使用自造词表、PNG 和 PDF 做了官方接口抽测，覆盖识别、翻译、释义核对、例句、单词卡、选择题、填空和分组。这些样例只能验证接口与典型输出，无法衡量准确率、长期稳定性或生产时延。文档测试用本地构造的 OOXML 样本。浏览器用浅色与深色视口检查快速导入、学习分析与直接开始拼写。

### 模拟备份和恢复

`tests/browser-flows.mjs:33` 只接受 `demo-vocab-local` 回环地址模拟器。对练习、档案和偏好做内存 JSON 序列化，将测试记录恢复到另一个空目录，再比较文档 ID、字段、时间戳和来源。配对和权限文档不在此演练范围。测试结束后不保存用户数据，不提供正式库还原命令。

上述自动测试没有访问生产环境，没有使用真实身份、真实学习记录、付费模型、在线发音或麦克风。窄屏是本机浏览器视口测试，未在实体手机上运行。


## 复查后的六项 P0 回归

以下用例包含在上面的三条测试命令中。浏览器临时页面在单场提交处注入延迟、提交前失败和回执丢失。成功路径仍调用本机 SDK 和模拟器，测试注入只存在于 `tests/browser.mjs:43`。

| 情形 | 通过标准与定位 |
| --- | --- |
| 旧档案改名、原名复用与再次合并 | 先核对稳定 ID、来源映射和已存在的场次，归属矛盾则暂停。映射为目标空间下 `mergeOwners/{uid}/profiles/{sourceId}` 的只增文档。原场次、原副本和原档案均不回写。见 `learning-data.mjs:173`、`firestore.rules:41`、`tests/learning.test.mjs:287` |
| 档案切换与归档 | 另一设备归档学员后撤掉旧重测入口，已绑定的原场次保持归属。卡片转练习也要核对身份和空间。见 `index.html:10792`、`tests/browser-flows.mjs:656` |
| 保存中追加答案 | 结算立即冻结逐词答题数据。模拟写入等待时按键或点击不会追加答案，页面与数据库按同一份明细计分。见 `index.html:9998`、`index.html:11033`、`tests/app.test.mjs:724` |
| 写入失败与回执丢失 | 先将待存场次写入浏览器 IndexedDB，保留原编号和原档案。重试前核对服务端原件，冲突不覆盖，确认后清除待存副本。浏览器存储不可用时只保留本页副本并提示。见 `practice-store.mjs:78`、`index.html:9867`、`index.html:9920` |
| 离线缓存与分批中断 | 合并前后读取服务端快照，缓存、待提交写入及不完整场次不能报告合并成功。401 场第二批中断，重试只补缺项。见 `index.html:7859`、`tests/firestore-emulator.mjs:600`、`tests/firestore-emulator.mjs:718` |
| 超长练习 | 2,000 个长释义词实际导入，页面展开五遍，模拟注入 10,000 次作答，核对每个字段和分数。分段使用同一批原子写入，缺段暂缓统计，旧单文档仍按原格式读取。见 `practice-store.mjs:12`、`practice-store.mjs:24`、`practice-store.mjs:46`、`tests/firestore-emulator.mjs:628` |

新场次以约 480 KiB 的保守估算值分段，开练前的作答明细预算为 5 MiB。预算基于每题的 UTF-8 字节数和预留开销，供本应用预检。超出预算时提示减少遍数或分组选词，保留原词表。每段的 `sessionPart` 标明整场 ID、从零开始的序号和分段总数。统计、错题、复习与合并必须先按整场读取。旧客户端不了解分段，后续发布前需协调缓存升级、前端模块和规则。

除原有备份演练，还在本地独立空目录恢复了包含新映射和长场次的模拟样本，按路径、字段、时间戳及逐题内容复核。见 `tests/firestore-emulator.mjs:688`。本机未确认的记录只存在原浏览器，正式备份前应核对是否仍有待存项。正式数据库及真实身份均未使用。

## 复查后的 P1 回归

| 场景 | 本地核对方法和限制 |
| --- | --- |
| 公共词库管理 | 用两个匿名账号核对改名、新建子集、直接编辑、快速追加、移除和恢复。验证同词不同义保留原 ID，旧词头可保留中文注释，过期编辑不能覆盖新内容，私有库和成绩不变。见 `index.html:13623`、`functions/import-vocabulary.js:30`、`tests/browser-flows.mjs:501` |
| 词库和单元归档 | 在管理页归档后验证选词、快速导入和随机题库不使用已归档内容。模拟器核对 2,000 词单元和整库归档、恢复前后的原始文档。归档只隐藏内容，公共词库的原有读取范围不变。见 `index.html:13642`、`functions/import-vocabulary.js:62`、`tests/firestore-emulator.mjs:682` |
| 单词编辑 | 同时提交两份不同释义，核对只有一份生效，另一端保留草稿并提示差异。确认移除才保存，恢复优先保留当前同名词，原件仍在归档。词库练习开场前按所选单元和词条 ID 核对缓存。见 `index.html:13981`、`index.html:12433`、`tests/firestore-emulator.mjs:447`、`tests/app.test.mjs:1026` |
| 私有词库 | 旧公共库与选词保持可用，首页可选择私有范围。验证其他匿名身份和公共词库管理员不能读取私有数据，切换身份不会自动带入别人的私有选词。私有库绑定登录身份，清除匿名身份可能无法找回。同步空间中保存的练习内容仍对该空间成员可见，调用 AI 时仍会发送所需资料。见 `firestore.rules:71`、`index.html:7040`、`tests/browser-flows.mjs:776` |
| 设备撤销 | 新建空间的创建者管理其他设备，成员可以撤销本机。无法核实创建者的旧空间保留原邀请能力，只能撤销本机并需留有另一台设备。撤销使未使用的配对码失效，旧历史不能绕过撤销，重新配对需要新码。在线测试核对答题中断、刷新、配对、补存。撤销不能远程清除设备先前已下载的内容。见 `functions/access.js:43`、`index.html:7755`、`tests/browser-flows.mjs:747`、`tests/browser-flows.mjs:827` |
| 档案与授权 | 归档、恢复统一通过服务端事务，两个设备分别归档最后两个档案时必须保留至少一个。拒绝通过客户端直接改归档状态。见 `functions/access.js:228`、`firestore.rules:37`、`tests/firestore-emulator.mjs:263` |
| 来源、提示和成绩 | 错题出题失败不改变系统选词，填空按实际批次轮换。拼写和听写按作答时的提示记录，混合场次可识别。缺释义时本题提示改听写。翻卡迟到的请求不能覆盖当前卡。见 `tests/app.test.mjs:894`、`tests/app.test.mjs:912`、`tests/app.test.mjs:930`、`tests/app.test.mjs:939`、`tests/app.test.mjs:960` |
| 旧记录和输入 | 旧页面入口转往新版，保留原记录的只读兼容。日期未知错题仍显示，缺失逐词明细说明原因，合法旧汇总照常计分。直弯撇号统一统计。三列 CSV 暂停并提示，带引号的逗号保留。见 `tests/app.test.mjs:996`、`tests/app.test.mjs:1011`、`tests/app.test.mjs:1058`、`tests/learning.test.mjs:337` |
| 排行榜 | 按 A 启动同时计入首字母。只在用户填入公开昵称并同意后才提交本轮成绩，服务端拒绝缺少确认的请求。已发布的旧榜单没有改写。见 `index.html:11549`、`functions/index.js:192`、`tests/app.test.mjs:980` |

新增恢复演练在同一模拟器下使用独立根目录，逐路径核对 6 份成员和配对资料、4 份档案和学习偏好及练习、4 份公共词库资料、5 份私有词库资料、2 份导入回执，共 21 份。验证保留已撤销状态，副本没有激活授权。见 `tests/firestore-emulator.mjs:456`。仅验证模拟数据，未访问正式环境。

## 复查后的 P2 回归

| 范围 | 可核对的结果 |
| --- | --- |
| 历史读取和保存 | 打开空间后，首次快照加载该空间完整历史。后续仅解析变动文档，待确认写入不提前计分。保存成功或返回首页复用订阅。连接中断时提示状态并保留已有显示，恢复后重新核对。切换空间先验证权限，旧回调不能覆盖新空间。见 `practice-history.mjs:61`、`index.html:9197`、`tests/app.test.mjs:1071`、`tests/app.test.mjs:1105` |
| 计算与隔离 | 用全量重组、错题、掌握和记忆计算逐项核对增量结果。测试旧名冲突、改名、切换、归档、恢复、缺段补回和写入回滚。复习只复用历史统计，按当前时间重算熟记期限和复习优先级。见 `practice-history.mjs:117`、`index.html:8243`、`tests/learning.test.mjs:350`、`tests/learning.test.mjs:412`、`tests/app.test.mjs:1186` |
| 错题列表 | 每次显示 50 组，展开时才创建逐词明细。全选、反选、最新几组和启动练习都按完整错题范围处理。逐个比对 113 组虚拟场次。窄屏测试模拟其他客户端写入 101 场，显示 50 组时对最近 3 组反选后可启动 98 词，未答退出后逐条核对原件。见 `index.html:12870`、`index.html:12936`、`tests/app.test.mjs:1140`、`tests/browser-flows.mjs:845` |
| 数据保留 | 索引仅用于页面显示和计算，没有迁移或重写历史。跨空间合并前后仍用服务端全量原件核对，保存重试仍按原始场次编号检查。缓存不完整时有提示，不能用缓存代替合并核验。见 `index.html:7859`、`index.html:9867` |

`npm run test:history` 用固定的 100、1,000、3,000 场样本，每场 12 道题，两个档案各半。每种规模在独立进程运行三次，输出各阶段耗时、强制回收后的进程堆用量、集合主动查询次数、订阅数及文档解析次数。逐轮校验读取、计分、渲染数及原件一致性。耗时只用作本地对照，堆用量包含模拟页面和样本。未测正式网络、服务商账单或真实用户设备。首批仍要读取完整历史，主动选择全部展开会加载全部明细。见 `tests/history-benchmark.mjs:17`、`tests/history-benchmark.mjs:94`。

`npm run test:bundle` 从清单复制源码到独立空目录，核对相对导入、依赖锁、许可文件、规则及云函数入口，逐个检查语法并在副本运行单元和页面测试。复用已安装的 npm 包，排除本机环境变量文件、身份配置、数据库及 Git 历史。发布准备时用 `node tests/check-project.mjs --require-tracked` 核对清单中每个文件均在 Git 索引内。这样可避免 PowerShell 和 npm 转发参数时遗漏跟踪检查。缺项时会给出路径并失败。该命令不暂存、不提交、不部署。见 `tests/check-project.mjs:9`、`tests/check-project.mjs:31`、`tests/check-project.mjs:76`。

## 上线前复查的三项 P0 回归

| 问题 | 本机核对方法 |
| --- | --- |
| 空间切换 | 模拟同步码写入超出配额、存储拒绝读写、目标监听注册失败。分别核对同 ID 与不同 ID 档案的页面名称、活动路径、旧监听和实际写入目标。仅个人偏好保存失败时，当前档案仍可正常使用，设置页提示下次打开时核对。见 `index.html:7653`、`index.html:7959`、`index.html:9285`、`tests/app.test.mjs:1204`、`tests/browser-flows.mjs:922` |
| 旧名复用 | 有档案 ID 时以 ID 为准。旧姓名不能唯一对应、练习早于同名档案建立，或档案有创建时间而场次起止时间均缺失时，设置里的用户管理显示只读核对清单。原文保留，待核实项不进个人统计，来源仍有待核实记录时暂停合并。无创建时间的旧档案继续兼容已有的唯一名称匹配，时间不会用于挑选同名者。见 `learning-data.mjs:26`、`learning-data.mjs:193`、`index.html:8060`、`tests/learning.test.mjs:439`、`tests/app.test.mjs:1397` |
| 身份变化 | 退出登录、切换身份或共享设备授权失效时清空旧题面并停止语音。已建立草稿的未完成练习保留在原身份、空间和档案。全部判完的场次或未能建立草稿时的已判分题目沿用原待存流程。新身份看不到原题和答案。原匿名身份失效后无法保证找回，浏览器拒绝持久化时不要关闭或刷新。见 `index.html:7474`、`index.html:8344`、`index.html:10670`、`tests/app.test.mjs:5309`、`tests/browser-flows.mjs:962` |

## 上线前复查的四项 P1 回归

| 场景 | 本机核对方法 |
| --- | --- |
| A2 个人档案跨标签页 | 在甲答题时用第二页归档甲。第一页仍将已开始的练习保存到甲，下一场归乙，刷新后逐字段核对。另模拟监听延迟和仅有缓存的快照。新练习和手动熟记需要联网核对当前档案，未能确认时暂停。见 `index.html:7404`、`index.html:9297`、`tests/app.test.mjs:1468`、`tests/browser-flows.mjs:1110` |
| A4 并发重名 | 在空名册中并发新建，另让两份档案同时改为同名。两种情况下都只有一笔成功。同一服务实例内按空间顺序写入，另用两个互不共享队列的服务端连接核对事务冲突和设备撤销。读档案时事务已关闭可重试一次，重新核对授权和名册。提交后回执不明时不自动重放。新建、改名与复制由服务端按空间校验，含已归档档案，比较时统一全半角、首尾空白和大小写。写后按回执编号确认。既有重名按编号提示，保留原件，同一名册有重名时暂停跨空间合并。见 `functions/access.js:130`、`functions/access.js:166`、`firestore.rules:34`、`learning-data.mjs:173`、`tests/firestore-emulator.mjs:154`、`tests/firestore-emulator.mjs:769`、`tests/learning.test.mjs:490`、`tests/app.test.mjs:1577`、`tests/browser-flows.mjs:1137` |
| B2 归档后的待存记录 | 模拟归档后提交失败，刷新仍显示当前登录身份的待存总数。概览按原有索引键计数，其他档案不展示题目、答案或同步码。恢复并切回原档案后单独重试，原编号只存一次。另一页待存副本消失后，只在服务端核对原场次和每道题完全一致时撤去提醒。未确认的原件仍需保留。见 `practice-store.mjs:104`、`index.html:9739`、`index.html:9790`、`index.html:9858`、`tests/app.test.mjs:1618`、`tests/browser-flows.mjs:1160` |
| C1 随机题池 | 未手选词时，选择题和句子填空每次都从服务端读取当前范围的词库、单元和词条，增加了读取量。改释义后核对新题，归档单元或整库时不得从中出题，恢复后重新可用。另测词条移除、切换词库范围和未确认快照。见 `index.html:7090`、`index.html:11894`、`index.html:12764`、`index.html:13314`、`tests/app.test.mjs:1537`、`tests/app.test.mjs:1598`、`tests/browser-flows.mjs:1210` |

待存记录仍依赖原浏览器和登录身份。备份正式数据前，还需核对各设备的待存提示，避免清除本机存储。未来发布要协调带 `manageProfile` 的云函数、规则与页面。新规则会拒绝旧页面直接新建或改名，旧标签页应先结算练习并确认保存后再刷新。见 `functions/index.js:179`、`firestore.rules:34`。这些回归用例只在本地使用模拟数据和模拟服务。

## 上线前复查的 P2 回归

### A3 刷新后继续未结算的练习

首页的「未完成的练习」按登录身份、空间和档案列出本浏览器的草稿。每场可以继续或单独确认放弃。草稿不计入成绩、错题、复习计划和学习分析。已判分的题在结算时沿用开场编号，继续沿用原有的待存和重试流程。登录身份切换时，仍按 P0 规则把已判分的内容转入原身份待存。见 `index.html:5357`、`index.html:9511`、`index.html:9982`。

| 场景 | 本机核对方法 |
| --- | --- |
| 原复现与多次恢复 | 先保存一场，再练两题。第二题输入一半、答错后跟拼、跟拼完成后分别刷新。核对题序、输入、按题判分和原成绩，第二页不能接管。隔日继续保留开场时间，排除中断时长。见 `index.html:9627`、`index.html:9973`、`tests/browser-flows.mjs:1304`、`tests/app.test.mjs:1680` |
| 不同模式与多场草稿 | 320 像素宽度下验证多份进度、取消和确认放弃、跟打原遍次。核对选择题和句子填空的原题、选项、反馈，听写保留输入。预习卡不写成绩，复习卡翻完才记录，单独计入复习进度。见 `tests/browser-flows.mjs:1400`、`tests/browser-flows.mjs:1437`、`tests/browser-flows.mjs:1495` |
| 隔离与冲突 | 更换身份、学员或空间后核对不可见。恢复前核对授权、编号、题面、作答顺序、待存和服务端记录。离线或内容矛盾时保留原件。待存与草稿并存时，补存成功后只清理逐题吻合的副本。见 `practice-store.mjs:185`、`practice-store.mjs:201`、`index.html:9569`、`index.html:9888`、`tests/learning.test.mjs:566`、`tests/app.test.mjs:1708`、`tests/app.test.mjs:1734`、`tests/browser-flows.mjs:1358` |
| 刷新和存储故障 | 在独立的 IndexedDB 数据库中保存题面，后续增量更新。当前标签页用 sessionStorage 暂存未完成写入的进度，刷新后校验再补写。禁用存储或配额不足时核对风险提示和正常结算。见 `practice-store.mjs:131`、`index.html:9393`、`index.html:9431`、`index.html:9504`、`tests/app.test.mjs:1765` |

恢复需要同一浏览器保留站点数据、同一登录身份、原空间和档案，以及联网核对。草稿不会同步到新设备。IndexedDB 或 Web Locks 不可用时，请在当前页结算并确认保存。清除站点数据、原匿名身份丢失或浏览器在写盘前被强制终止，都可能影响恢复。A-Z 和进阶打字计时挑战沿用原流程。

## 看中文写单词试卷

在「系统词库」「新词录入 / 拍照」或「错题攻坚」选好词，点「生成试卷」。还没选词时，可以从系统词库的出卷入口选单元，点「确认并出卷」。默认按当前词序取前 20 题，少于 20 题则全选。可以改卷名和题量、选择全部、随机抽题或恢复原序。切换输出方式保留本次题序。见 `index.html:12593`、`index.html:14106`。

| 功能 | 本机核对方法 |
| --- | --- |
| 组题 | 核对重复条目、缺失释义和含答案的提示。相同中文提示合成一题，接受词表中对应的任一英文。缺失中英文的条目在预览中提示。新词录入沿用原有文件解析、缺义翻译和错误提示。见 `practice-input.mjs:305`、`tests/learning.test.mjs:839` |
| 打印与 Word | 选择「学生卷」或「参考答案」分别打印或下载。浏览器的打印窗口可以另存 PDF。用 25 道题检查纸张、题号、题序、答案隔离、输入保留和历史记录。Word 使用原有本地 ZIP 库生成可编辑的 A4 表格。见 `office-input.mjs:112`、`index.html:12532`、`tests/browser-flows.mjs:1528` |
| 在线交卷 | 可以跳题、清空、修改、定位空题和暂存退出。交卷前未答题需要二次确认，确认后按错误计。交卷自动保存到开场学员的拼写记录，更新错题本、复习计划与学习分析。答对同义词记录实际匹配的词，答错或空题按题面对应的第一个词记错。保存整卷用时，单题用时为 `null`，未上传学生输入原文。见 `practice-input.mjs:333`、`index.html:13785`、`tests/learning.test.mjs:856` |
| 草稿与故障 | 未交卷草稿留在本浏览器。切换身份后核对隔离，原身份返回后核对逐题内容与同一场次编号。模拟重复交卷、异常草稿、回执中断和提交失败，确认只增加一场。见 `practice-store.mjs:255`、`tests/app.test.mjs:1829`、`tests/app.test.mjs:1850`、`tests/app.test.mjs:1868`、`tests/browser-flows.mjs:1692` |

运行 `npm run test:browser` 时可指定已存在的 `VOCAB_SHEET_DIR` 本地目录，保存模拟试卷、答案和界面截图。设置 `VOCAB_CHANNEL` 为 `chrome` 或 `msedge` 可分别测试两个浏览器。输出只含模拟词表，测试不会连接正式站点。

## 看词打字上线前的四项 P1 回归

| 场景 | 核对方法和预期结果 |
| --- | --- |
| 同义词重练 | 跟打 big、large，中文均为「大的」。默写答错后立即攻坚，输入部分内容和判分后分别刷新。用 large 答对后模拟断网补存，核对原场次编号、候选列表及实际答对的词。错题复练、再出卷均接受第二个答案。切到听音时只按播放的词判分。旧记录没有候选时只沿用原词。见 `index.html:11351`、`index.html:11397`、`learning-data.mjs:118`、`tests/app.test.mjs:2542`、`tests/app.test.mjs:2610`、`tests/browser-flows.mjs:1955`。 |
| 旧词库注释 | 以 `book（名词）` 练习，跟打、拼写、出卷和交卷使用 book。原词库、选词及已判分旧题保留原值。英文括号不拆分，含义不明确的中文注释提示核对。升级前已填完整词头的旧卷可以原样续答。见 `practice-input.mjs:36`、`practice-input.mjs:345`、`tests/learning.test.mjs:57`、`tests/app.test.mjs:2629`、`tests/app.test.mjs:2692`。 |
| 判分前遮盖 | 检查听音的中文提示、切换拼写、刷新续练和试卷无障碍标签。完整单词及短语需要遮盖，保留无关英文和原释义。见 `practice-input.mjs:61`、`index.html:10953`、`index.html:11028`、`index.html:13665`、`tests/app.test.mjs:2652`、`tests/browser-flows.mjs:1987`。 |
| 跨版本保护 | 入口和本地模块的依赖使用统一的 `?v=quiz6`。独立目录检查同时验证模块版本及实际导出。新开的跟打、听写、拼写使用 `quiz-v2` 草稿，旧页面无法按旧题型还原。新版仍可读旧稿。新草稿与待存候选不一致时保留本机原件。见 `index.html:6699`、`index.html:9808`、`practice-store.mjs:220`、`tests/check-project.mjs:95`、`tests/learning.test.mjs:814`、`tests/app.test.mjs:2577`。 |

切换版本时一起更新入口和依赖。遇到旧页面提示无法恢复时，保留浏览器数据和草稿，重新加载同站新版页面，再从原账号和档案继续。测试使用本地合成数据，无需连接真实账号。

## 看词打字上线前的四项 P2 回归

| 场景 | 核对方法和预期结果 |
| --- | --- |
| 同词多义 | 错题本选入 bank 的「银行」和「河岸」，重复词义只取一次。跟打展开原题明确记录的同义候选，按英文与释义组合计数。直接出卷与跟打、刷新续练后出卷逐题一致。切换到其他练习仍按原规则计数。见 `practice-input.mjs:201`、`index.html:13995`、`tests/app.test.mjs:2085`、`tests/browser-flows.mjs:2016`。 |
| 例句请求 | 同一场 cat 跟打三遍，延迟返回第一条模拟响应。检查预加载和实时显示合计一次，关闭时零次。词典请求单列。失败后可重试，切换身份后旧响应不能回填，也不能删除新请求。见 `index.html:11468`、`index.html:11488`、`tests/app.test.mjs:2153`、`tests/app.test.mjs:2173`、`tests/browser-flows.mjs:2042`。 |
| 设备时间回拨 | 在测试页面将时钟回拨一分钟。结束时间早于开始时间时保留原场次，禁止写入或排队。校准后重试。仅在草稿写入确认后可暂存离开。本机写入失败时留在当前页。测试部分输入、未写完的最后一次更新、双击、身份变化、补存及复习卡和填空。见 `index.html:5543`、`index.html:9912`、`index.html:10378`、`index.html:10384`、`tests/app.test.mjs:2215`、`tests/app.test.mjs:2365`、`tests/app.test.mjs:2396`、`tests/browser-flows.mjs:1670`。 |
| 按键准确率 | apple 跟打 40 遍，误按一次，正确输入 200 个字符。实时、结算和离线报告应显示 99.5%，无错 39/40 遍，最终正确率 100%，不新增错题。只要有误按，保留一位小数后仍会进位到满分时显示 `<100%`。见 `practice-input.mjs:178`、`practice-input.mjs:189`、`index.html:11242`、`index.html:11515`、`tests/learning.test.mjs:29`、`tests/app.test.mjs:2341`、`tests/browser-flows.mjs:2070`。 |

该轮将前端模块的缓存版本更新为 `?v=quiz3`，沿用 `quiz-v2` 和此前的草稿读取方式。禁止用校准后的时间替换开练时间。若提示设备时间异常，请先校准，再点「重试结算」。如选择「保留草稿，返回主页」，在原设备、原浏览器、原账号和档案下继续练习。

## 续练、补存与多答案复习的四项 P1 回归

在仓库根目录运行 `npm run test:bundle` 和 `npm run test:browser`。浏览器场景只使用本机模拟账号和本地数据库。`tests/browser-flows.mjs:2418` 只在对应的测试页面中中止下一次草稿写入，随后恢复原来的浏览器方法。

| 场景 | 操作及预期 |
| --- | --- |
| 进度与答案一起保存 | 把试卷首题从 cta 改成 cat 时中止写入，紧接着填写第二题或触发离开事件。刷新后恢复 cat 和 pear，交卷只保存原编号的 2/2。跟打第一遍写入中断后立刻输入第二遍首字母，续练保留正确遍次和首字母。另测同题清空、连续失败、旧版本游标同号但明细缺失及跨标签页冲突。见 `index.html:9765`、`practice-store.mjs:325`、`tests/app.test.mjs:2873`、`tests/app.test.mjs:2928`、`tests/app.test.mjs:3083`。 |
| 放弃未暂存的试卷修改 | 最后一次写入失败，取消离开应留在原卷。确认放弃只清除本场未保存修改，重新打开显示上次成功保存的答案。清除暂存失败时保留当前页并提示，不改变其他草稿或成绩。见 `index.html:13879`、`tests/app.test.mjs:2967`、`tests/app.test.mjs:3127`。 |
| 逐场核对待存 | 首场同编号但内容不同，保留本机及服务端原件，后续可核对的正常场次仍按原编号补存。两次刷新重试后只剩冲突项，重复点击不重复计分。断网或档案变化时停止本批。见 `index.html:10353`、`tests/app.test.mjs:2997`、`tests/browser-flows.mjs:2532`。 |
| 复习保留多答案 | 在线卷“大的”允许 big 与 large。先答错，分别从间隔复习与学习分析发起拼写，输入 large 均应得分，保存实际命中词，旧卷和错题数不变。另测输入一半刷新、补存、听音仅按播放词判分、不同义和无候选的旧题。见 `learning-data.mjs:285`、`learning-data.mjs:373`、`index.html:8543`、`tests/app.test.mjs:3044`、`tests/learning.test.mjs:928`。 |

该轮入口及其本地模块使用 `?v=quiz4`。沿用原有数据库和草稿格式，已保存的历史无需迁移。新草稿摘要和标签页暂存带有写入来源标记。旧版本同一进度编号的暂存需要核对游标、时间及逐题内容后才能补回。若两个标签页的修改无法自动核对，保留两份进度并提示，避免用旧页面覆盖较新的作答。

## 上线前复查第二轮 P2 回归

| 场景 | 本地验收要求 |
| --- | --- |
| 拼写、听写、纠错和看词打字中途返回 | 在第一题或后续题输入半个词，分别点继续、保留进度、明确放弃。保留后刷新，按原编号续答，结算前不新增成绩。取消不计等待时间，主动结束只计已判分题。首写不可用时说明限制，后续保存失败保留输入，换档不带走原档草稿。见 `index.html:12265`、`tests/app.test.mjs:3150`、`tests/app.test.mjs:3336`。 |
| 分清单词和题目 | 跟打 bank 的“银行”和“河岸”后转默写，两题都错时结算、立即攻坚和间隔复习应保留两题。只错一义时优先该义，多义都错时最近错义优先。同日重测、辅助练习或跨日答对另一义都不能抵消原错。每义只使用自身明确的候选，复习配额按题，记忆阶段和不同英文数仍按词。见 `index.html:12020`、`learning-data.mjs:261`、`learning-data.mjs:348`、`tests/app.test.mjs:3247`、`tests/learning.test.mjs:952`。 |
| 新旧词头兼容 | book（名词）和 book 的“书”共计一个词、一题，两次作答都应计入。明确的词性仅在组题和统计副本中拆掉，未知注释与英文括号保持独立。核对熟记、错题本、已选词范围、学习分析和原始记录。见 `practice-input.mjs:36`、`practice-input.mjs:46`、`index.html:15493`、`tests/app.test.mjs:3310`、`tests/learning.test.mjs:974`。 |

该轮入口和本地模块统一使用 `?v=quiz5`。草稿格式、历史记录和数据库规则沿用原版。浏览器端用独立模拟账号检查真实弹窗、两次跟打间的半词续练，以及四条历史明细产生两词三题的复习与当场攻坚。见 `tests/browser-flows.mjs:2558`。

## 上线前复查第三轮 P1 回归

| 场景 | 本地验收要求 |
| --- | --- |
| 保留进度和身份切换同时发生 | 跟打第一遍已判对，第二遍输入 ca 后点保留。延迟本机事务完成通知，切换登录身份或撤销共享空间授权，新身份看不到上场内容。原档案保留同一场已判题和当前输入，不转入待存。恢复输入 t 后按原编号仅保存一次 2/2。覆盖拼写、听写、纠错、暂存失败后原标签页恢复。另测继续练习后直接切换身份、明确结束，仍按原有已判题规则处理。见 `index.html:8125`、`index.html:10406`、`index.html:12272`、`index.html:12309`、`tests/app.test.mjs:3357`、`tests/app.test.mjs:3401`、`tests/app.test.mjs:3433`。 |
| 历史词头含无法识别的中文备注 | 在同一档案加入 test（待核对）、cat、book（名词）。复习拼写、键入打字、随机加练和学习分析推荐在分配题数前筛选，列出原词和释义。只练 cat 和 book，保留三条原始记录。全组待核对时不启动空场，切换档案和范围后重新核对。卡片、辨析、手动词表和已开练草稿沿用原行为。见 `learning-data.mjs:349`、`learning-data.mjs:415`、`index.html:9193`、`index.html:9301`、`tests/learning.test.mjs:991`、`tests/app.test.mjs:3452`、`tests/app.test.mjs:3497`。 |

本轮前端入口和本地模块使用 `?v=quiz6`。继续读取原草稿与待存记录，保持数据库结构及已有作答不变。使用本地模拟身份和真实浏览器存储验证保存通知延迟、切换身份、320 像素宽的待核对清单和三种组题入口。见 `tests/browser-flows.mjs:2639`。

## 上线前复查第三轮 P2 回归

| 场景 | 本地验收要求 |
| --- | --- |
| 复习已选词 | 只选 bank 的“银行”时，在拼写、跟打、卡片、辨析和随机加练中均不出现“河岸”。先匹配规范化英文和明确释义，再计算复习优先级。历史释义未获取时列出未匹配词。旧版仅含英文的选词继续按英文筛选。见 `learning-data.mjs:290`、`learning-data.mjs:303`、`index.html:8671`、`index.html:9222`、`tests/app.test.mjs:3557`、`tests/app.test.mjs:3585`。 |
| 速验熟记 | 新记录在已有的 mode 字段中标明 `mastery-meaning`，同一英文的其他释义继续复习。各义分别在 30 天后或该义再次答错时解除保护。旧标记仍按整词和完整档案判断。标记不计准确率，学习分析不补回已保护的释义。见 `index.html:8538`、`learning-data.mjs:147`、`learning-data.mjs:167`、`tests/app.test.mjs:3605`、`tests/app.test.mjs:3635`、`tests/app.test.mjs:3715`。 |
| 同义拼写 | 只有中文提示和明确、有效的完整候选集合都一致才合并，候选顺序不影响匹配。先去重再分配题数。答中 large 只记录实际答案，不给 big 增加作答。当天有错仍保留复习机会，未到期时不会因另一词头的旧错重复推荐。听写仍按播放词判分，跟打、卡片、辨析保留各自目标。见 `practice-input.mjs:66`、`learning-data.mjs:417`、`learning-data.mjs:450`、`learning-data.mjs:519`、`index.html:12035`、`index.html:14150`、`tests/learning.test.mjs:1016`、`tests/learning.test.mjs:1040`。 |

用两个独立浏览器在本地模拟器重放选词、速验、输入 lar 后保留进度、刷新续答、提交和再次刷新。逐字段核对旧记录。已开始的旧卷即使有同义重复题，也按原题目、原输入、原场次编号结算。见 `tests/browser-flows.mjs:2743`、`tests/app.test.mjs:3661`、`tests/app.test.mjs:3696`、`tests/app.test.mjs:3725`、`tests/app.test.mjs:3745`。

前端入口和本地模块使用 `?v=quiz7`，保留历史、待存和练习草稿的存储格式。旧页面无法区分新标记的保护范围。将来发布时，已打开的旧页面应先保留进度，再刷新加载新版。

## 单词发音与预加载

- 跟打、拼写、盲默、单词卡和选择题共用播放器。唯一在线音源为有道，自动朗读时最多预取后续 3 个不同词。单词起播失败或等待 1,250 毫秒仍未起播时，按本机设置决定是否使用浏览器。音标查询独立。见 `index.html:11087`、`pronunciation.mjs:185`、`tests/app.test.mjs:3853`。
- 短语优先整段播放，起播失败时从句尾配成两词组合，按原顺序朗读。没有录音的组合再拆成单词，连播时预载下一段。整段和首段的拆分共用 1,250 毫秒等待时间。缺音的组合按口音在页面内记忆 5 分钟，超时仅短暂记忆。超过 120 字符的英文在导入长度限制内直接分段，不能完整拆解时保留浏览器整句方案。见 `pronunciation.mjs:38`、`pronunciation.mjs:116`、`pronunciation.mjs:281`。
- 整题尚未出声时允许按设置切换到浏览器。中途缺词会提示重听，已经播过的内容不会自动从头重读。整题播完才允许首次判分和发音自检。练习、草稿、错题和成绩始终使用原题。测试还覆盖了新元素播放被拦截、口音隔离、重听、半词暂存和刷新续答。见 `tests/app.test.mjs:6125`、`tests/browser-flows.mjs:3102`。
- 故障测试使用可控时钟模拟超时、播放被拦截及多种错误同时到达，核对切题、暂停、切换身份和发音自检。常规浏览器回归使用本机短静音文件，要求出现真实的播放结束事件。见 `tests/app.test.mjs:3769`、`tests/browser.mjs:79`、`tests/browser-flows.mjs:2834`。
- 线上音源可用性另行用自造英语词核对，不能以词条接口返回 200 判定录音可用。检查音频地址、响应类型、解码、起播和播完事件，避免把个人词库、档案或练习记录发给测试服务。

### 口音、语速与试听

- 在「设置 → 朗读与显示」选择美式或英式、0.8×、1.0× 或 1.2×。默认美式原速。试听只读固定的 water，显示实际音源及从请求到起播事件的用时，关闭设置会停止试听。试听不触发自检、不产生练习。见 `index.html:6618`、`index.html:14759`。
- 跟打可在「暂停与设置」更换口音和语速，恢复时保留输入和计时，按 Ctrl 重听。关闭「跟打时允许浏览器备用朗读」只对跟打生效，主页总开关仍控制全部模式。偏好只保存在本机，不写入同步设置和草稿。见 `index.html:6368`、`index.html:10963`、`index.html:11849`。
- 英式使用有道 type=1，美式 type=2。英式浏览器朗读请求 en-GB。设备已列出语音且没有英音时给出提示，未返回清单时实际声音取决于设备。英美试听均使用 water，不生成练习或触发自检。见 `pronunciation.mjs:30`、`tests/app.test.mjs:4061`。
- 自动化检查包含不支持英音的设备、切换后旧回调、双口音预取、重听变速、听写、自检、暂存单词卡和半词恢复。启用同步的浏览器流程还验证两种屏宽、深色模式和切换偏好前后的完整设置文档。见 `tests/app.test.mjs:3984`、`tests/browser-flows.mjs:2894`。

### 听写、自动朗读与自检保护

- 听写只在本题确认起播且正常播完后才判分。首次播放失败、被打断或切到后台时保留输入，允许原地重试。可单次选择有道或本机支持的浏览器朗读，有中文释义时也可以切换拼写。单次选择不会改默认设置。已经成功播完过的题即使重听失败也能继续交卷。见 `index.html:10938`、`index.html:11007`、`index.html:11667`。
- 无声听写、恢复的听写或已答过前题的听写在输入为空时返回也会提示保留进度。本机存储不可用时明确提示。沿用原草稿编号、写入确认、暂存和待存流程，不记录播放状态。恢复未判分的听写时重新读题，原有输入和已判分题不变。见 `index.html:12567`、`tests/app.test.mjs:4187`。
- 词头里的半角或全角斜线读作 slash。有道依次播放各段和分隔符，浏览器按完整短语朗读，中途失败不判分。听写允许斜线两侧有空格，缺一段时提示补齐。保留原词头、原题和已存记录。见 `pronunciation.mjs:37`、`pronunciation.mjs:306`、`index.html:11667`。
- 盲默强制读题不改自动朗读偏好。关闭盲默时取消旧播放和自检。自检需要当前页面和档案主动开启，刷新、切换档案或同步空间后关闭。旧同步字段保留，当前页面不读写它。见 `index.html:8578`、`index.html:11276`、`index.html:7015`。
- 跟打完成一遍后切到后台，延迟切题等前台恢复后再执行一次。后台不启动新的播放或自检。见 `index.html:10388`、`index.html:12126`。页面测试模拟成功播放和可见性，浏览器测试使用本地音频和模拟识别器，在本机身份及数据库模拟器检查暂存、判分、配对与隐私。见 `tests/browser-flows.mjs:2986`。

### 单词卡、同词跟读与音标选择

- 开启本机自检后，单词卡可以先读音。等本次音频起播并正常结束、当前卡片内容已显示，才启动自检。卡片内可查看状态和结果，点「停止监听」取消本次，点「读出单词」重新开始。等待期间翻卡、离开、切到后台或关闭自检后不补开麦。见 `index.html:6228`、`index.html:11044`、`index.html:12733`、`tests/app.test.mjs:4419`。
- 连续跟打同一词两遍，分别测试只读首遍和每遍都读。上遍迟到的识别结果、错误和结束事件不能触发下一遍的提示。重听和暂停会作废当前未确认的自检，已经判分的题和当前输入保留。有效自检只在本场反馈，不写进练习草稿、成绩和错题本。见 `index.html:6971`、`index.html:10995`、`index.html:11655`、`learning-data.mjs:114`、`tests/app.test.mjs:4501`。
- 词典接口只提供文字音标。仅从可信地址文件名判断音标地区，禁止播放、预取或保存该地址。只有其他地区的音标、顶层字段重复英音或链接不可信时，不将该音标回填到美式题面。保留原卡音节及已有音标，无法确认口音时标明来源。见 `pronunciation.mjs:53`、`index.html:11021`、`tests/app.test.mjs:4600`。

### 四选一与听写故障恢复

- 四选一还有未答题时，返回主页先确认继续、保留进度或明确结束。听写切到中文拼写后和恢复未答的拼写时，即使没有输入也能暂存。写入失败留在当前页面，本机存储不可用时不提供虚假的暂存选项。见 `index.html:11282`、`index.html:12554`、`tests/app.test.mjs:4649`。
- 四选一仅在本题确认起播且正常播完后允许选择。关闭自动朗读时先按喇叭。首次失败可重听或暂存，成功过再重听失败仍可答。新题与恢复的未答题重新验证，已判分题只恢复反馈。句子填空仍按文字题干作答。见 `index.html:10971`、`index.html:12815`、`index.html:12866`、`tests/app.test.mjs:4690`。
- 听写遇到音源会改写的符号，题面用圆点隐藏字母并标明格式。例如 `cat(s)` 提示 `•••(•)`。只输入 `cats` 时保留输入并提示补全，填入 `cat(s)` 才算正确，`cot(s)` 仍判为拼错。词库、历史、候选答案与试卷评分保持原样。见 `pronunciation.mjs:20`、`index.html:11217`、`index.html:11693`、`tests/app.test.mjs:4743`。
- 浏览器联测使用独立测试档案、私有词库、可拒绝播放的本地音频和模拟数据库。在窄屏及刷新前后核对草稿编号、未答题、原词、成绩和错题数。复现步骤见 `tests/browser-flows.mjs:3028`。

### 朗读事件、提示框与听写纠错

- 主动开启自检后，在跟打和看中文拼写中模拟浏览器只发出结束事件。此时提示重听，麦克风启动次数应为 0。重听收到开始及结束事件后只启动一次。见 `pronunciation.mjs:251`、`tests/app.test.mjs:4799`。
- 分别在读题前、朗读中、自检时打开缺释义提示。关闭后应保留输入和已播完状态，未听完时可主动重听。长按 Ctrl、输入法组合事件和旧回调不得触发额外播放或监听。见 `index.html:7675`、`index.html:12467`、`tests/app.test.mjs:4823`、`tests/app.test.mjs:4850`。
- 听写 `and / or` 首次答错后，在跟拼中输入 `and/` 并保留进度。刷新续练时 `and/or`、`and／or`、`and / or` 均能解锁，缺段、错序和多余分隔符仍需订正。按原词保留首次错误，原本按看中文拼写判分的题沿用原格式。见 `index.html:11371`、`tests/app.test.mjs:4875`、`tests/app.test.mjs:4912`。
- 浏览器联测以模拟对象记录合成事件与麦克风调用，在独立测试档案中核对输入、草稿、原成绩和错题数。见 `tests/browser-flows.mjs:3151`。

## 发音练习上线前复查，退出、提示和输入法

- 退出练习时，判分后还有题、正在跟拼、跟打自动清空重试或恢复到空白题都应显示退出选择。判分后用回车激活“返回主页”应打开退出选择，长按不能自动暂存。按 Esc 继续后，回车仍能进入下一题。等待时跟打切题计时器不能推进题目。保留后刷新，用原编号继续。明确结束只计已判分题。开练档案有效时，全新空场与已完成的末题仍可直接返回。见 `index.html:12520`、`index.html:12711`、`tests/app.test.mjs:4932`、`tests/app.test.mjs:4961`、`tests/app.test.mjs:5065`、`tests/browser-flows.mjs:3246`。
- 在自定义看词打字中只输入 `cat`，模拟翻译未返回释义。提示打开时按键、迟到的输入和组合输入不改变进度，不启动朗读或麦克风。按确定或 Esc 后恢复原题和焦点，等待时间不计入答题和跟打用时。见 `index.html:12244`、`index.html:12587`、`tests/app.test.mjs:4989`、`tests/browser-flows.mjs:3297`。
- 听写和看中文拼写分别模拟选词时抬起回车、选完词后才抬起回车，以及只带键码 229 的事件。半词可暂存续答，补全后再次按回车才判分。跟拼在组词结束前保持锁定，完成后沿用首次判分，长按选词回车不能跳到下一题。见 `index.html:12457`、`tests/app.test.mjs:5023`、`tests/app.test.mjs:5047`、`tests/browser-flows.mjs:3314`。

## 发音练习上线前复查，自检与跨页归档

- 用本地音频播放 `rock & roll`、`cat(s)`、`R&D` 和 `water`，让模拟识别器返回播放器请求的文本。四题自检都应匹配，只有按题面完整输入才能得到听写满分。切到浏览器朗读后重新核对读法。识别文本只用于当次反馈，检查草稿与成绩均无识别文本。见 `pronunciation.mjs:216`、`index.html:7053`、`tests/app.test.mjs:5093`、`tests/browser-flows.mjs:3581`。
- 分别模拟麦克风拒权、识别服务受限、接口不存在及启动失败。自检应关闭并说明原因，重听不再请求权限。用户允许权限并重新勾选后，从下一次完整朗读开始监听。没听清时仍可重听。见 `index.html:7042`、`index.html:14952`、`tests/app.test.mjs:5151`、`tests/browser-flows.mjs:3606`。
- 听写和四选一答完首题后，在另一标签页归档开练档案。验证计时、重听和判分暂停，半词和首题反馈可保留，暂存失败时留在原页重试。恢复并切回原档案，按原编号续练，刷新后应只有一份完整成绩，原有记录逐字段一致。后台页重新接收档案列表，不能覆盖前台页主动选择的有效档案。见 `index.html:7977`、`index.html:12610`、`index.html:12688`、`tests/app.test.mjs:5203`、`tests/app.test.mjs:5289`、`tests/browser-flows.mjs:3631`。

## 身份中断和单词卡复习

- 两题练习答完第一题，在第二题输入半词。分别在输入中、已打开返回确认框但未选择、等待草稿写入时切换登录身份或撤销设备。核对原题、顺序、首题判分、半词和场次编号。新身份没有旧待存或续练入口，重新取得权限后可在原档案完成整场。另测明确提前结算、已答完末题、末题仍在跟拼和首次写入失败。见 `tests/app.test.mjs:5318`、`tests/browser-flows.mjs:966`。
- 复习或预习第二张卡加载中、显示后或跟读时，在另一页归档原学员。此时翻卡、播放、跟读和提交应暂停，保存失败可以重试。恢复并切回原档案应从同一张卡继续。预习不写成绩，复习只计一次练习量。见 `index.html:12661`、`tests/app.test.mjs:5382`、`tests/browser-flows.mjs:3721`。
- 延迟卡片详情响应。复习卡和最后一张预习卡在内容显示前保持下一步按钮禁用，音频仍可提前播放。超过 4 秒先显示本地内容，迟到的响应只能补全同一张卡。如果旧复习草稿缺少曾跳过的卡片内容，恢复时先回到原页，完成前再补看。见 `index.html:12843`、`index.html:12915`、`tests/app.test.mjs:5452`、`tests/app.test.mjs:5481`。

## 重听键盘操作、识别候选与发音选择

- 听写和拼写判分后，分别在第一题、最后一题聚焦“再读一次”，用空格和回车重听。长按回车不能连续播放、跳题或提交。切到“下一题”后按回车应正常推进，原场次最终只保存一次。另测返回弹窗、切换盲默和输入法选词。见 `index.html:12567`、`tests/app.test.mjs:5507`、`tests/browser-flows.mjs:3784`。
- 用识别替身依次提供空结果、错误首选和正确次选。检查反馈使用同一候选的文本与置信度，缺少置信度时为 `null`。答前遮盖单词，答后及单词卡可显示命中的实际读法。重听后忽略上一次的迟到回调，草稿和成绩不存识别文本。见 `index.html:7051`、`tests/app.test.mjs:5539`、`tests/app.test.mjs:5566`。
- 本机关闭自动朗读，刷新续卡不应自动播放。切换身份、进入共享空间、更改偏好或撤权时保留原成绩和本机选择。旧词典的发音字段不再参与播放、回写或待存恢复，同一份设置中仍有效的改动单独补存。检查云端旧字段不变，旧设备无需清理缓存。见 `index.html:8609`、`index.html:8636`、`tests/app.test.mjs:6022`、`tests/browser-flows.mjs:3871`。

## 句子填空与单词卡的中途返回、共享偏好延迟

- 句子填空在首题、判分反馈、空白下一题和末题返回主页时都要确认。继续或按 Esc 不切题。保留后刷新，核对题面、选项顺序、已选答案和场次编号，不能再次生成题目或新增成绩。明确提前结束只提交已答题，未作答直接放弃不计分。另测存储失败、断网补存和跨页归档。见 `index.html:12880`、`index.html:13884`、`tests/app.test.mjs:5666`。
- 预习和复习均从第二张卡返回。在加载中、听音或跟读时打开确认框，核对停止播放与监听，不能切卡或结算。暂存失败留在原页，确认成功后才能返回。恢复后仍为同一张卡，完成预习不记分，复习只记录一次。见 `index.html:13098`、`tests/app.test.mjs:5739`。
- 让第二台设备只收到缓存或尚未确认的写入。服务端确认前，拼写、听写、跟打、四选一和单词卡不自动朗读或预载，可以手动重听。确认没有偏好文档后才使用默认值。只改一个字段时，原设备的其他偏好不变。切换空间或撤权后旧监听无效。见 `index.html:8619`、`index.html:8713`、`tests/app.test.mjs:5821`。
- 上述浏览器流程使用本地模拟器、独立账号和合成词表。对比返回前后和刷新后的本机草稿及数据库原件，逐条核对既有成绩。见 `tests/browser-flows.mjs:3893`。

## 共享设置保存、听写卡片重听和续练自检

- 修改自动朗读后立即刷新，再模拟一次写入尚未送达就刷新。只在恢复同一账号和同步空间、收到服务端确认后核对待存选择。已同步的字段跳过写入，未改的字段保留云端值。拒写或云端版本变化时提示用户核对后重试。另测连续切换、撤权、旧请求迟到及浏览器禁止暂存。在 320 像素宽的设置弹窗中，核对同步操作和保存提示无需横向滚动。见 `index.html:2190`、`index.html:8656`、`index.html:10251`、`tests/app.test.mjs:5883`、`tests/browser-flows.mjs:4039`。
- 在听写卡片上分别按住回车和空格，每次只重听一次。输入法确认和已拦截的按键不重播，原输入、判分和题号不变。单击仍可重听。见 `index.html:11410`、`index.html:12659`、`tests/app.test.mjs:5971`、`tests/browser-flows.mjs:4088`。
- 两题都拼对，第一题发音不匹配、第二题匹配。连续完成显示两次自检、匹配率 50%。首题后暂存刷新并重新开启自检，只展示本次续练的一次自检、匹配率 100%。未再自检时不显示匹配率。三种情况都只按原编号保存一次 2/2，草稿和成绩不含识别文本。见 `index.html:12403`、`index.html:12463`、`tests/app.test.mjs:5999`、`tests/browser-flows.mjs:4116`。

## 续练超时、迟到回执和重复结算

- 依次挂起首次档案确认、云端查重及第二次档案确认，验证它们共用 10 秒等待时间。超时后释放草稿锁，原题、输入、题号和待存状态不变。若是放弃草稿，必须回到列表重新确认。
- 选择“重新核对并继续”，重新获取锁并核对身份、本机版本、待存和服务端记录。旧响应在重试后才返回时，继续练习中的输入和原编号不能变化。已提交、另页接管、档案变更时不进入练习。见 `index.html:9985`、`index.html:10315`、`tests/app.test.mjs:4664`、`tests/browser-flows.mjs:4126`。


## 后续发布前需核对

- 本轮未读取正式数据，未作生产备份或迁移。先取得授权，再备份正式数据并在隔离副本中核对档案映射和可恢复性。只有浏览器全局或昵称缓存的熟记标记保留原值，无法确认归属时不会自动套用，部分词可能重新出现。
- 旧空间中，未被撤销的原身份可以凭该身份在相同同步码下的历史场次恢复资格。新设备需要有邀请权限的设备生成的 10 分钟一次性配对码。旧身份全丢失、从未练习或归属有争议的旧空间需人工核实。断开只切回本机，保留该设备的成员资格。配对是按空间授权，成员可访问同一空间的全部档案。
- 所有已登录账号（包括自动创建的匿名账号）都能管理公共词库，改动对所有人可见。归档和移除可恢复。私有词库按登录身份隔离，学习空间的同步码不授予私有词库权限。设置中的批量标点修复仍限原权限范围。服务端按身份限流，无法单凭匿名身份限制不同设备的累计费用。
- 旧入口会转至新版。已打开的旧标签页可先暂存并刷新。新版没有词典发音配置，不需要额外词典密钥。旧客户端的词典接口和旧数据字段继续兼容。服务凭据只保留在服务端。
- 新前端依赖 `learning-data.mjs`、`practice-history.mjs`、`practice-store.mjs`、`practice-input.mjs`、`pronunciation.mjs`、`library-picker.mjs`、`vocabulary-import.mjs`、`office-input.mjs`、`vendor/` 下的 JSZip 脚本及许可文件，以及带身份令牌的云函数，旧前端不具备这些权限逻辑。发布需协调页面、模块、云函数和规则，先在隔离环境验证兼容性。
