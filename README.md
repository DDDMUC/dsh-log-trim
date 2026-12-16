# dsh-log-trim

启动时自动裁掉空闲会话的历史窗口：只保留最后 2 个窗口，把前面的窗口**每 2 窗切成一份历史切片**留在同目录（宿主永不读取、永不删除），**裁剪结果先过宿主自己的三层校验器，验不过就不落盘**。

## 为什么需要它

DSH 的会话日志是只增不减的，而宿主的压缩是**累积**的：每个检查点覆盖前一个，所以更早的窗口对模型早已不可见——它们还压在日志里、还占着对话区的长度。实测一个长会话：

```
裁剪前   13.2 MB   29,497 事件   10 个窗口
裁剪后    4.8 MB    9,302 事件    3 个窗口
模型视图  1000 → 1000（完全不变）
```

**模型看到的内容一条都没少**，少掉的只是"已经折叠进摘要里的旧窗口"。

## 为什么要在"启动时"做

宿主只要打开过某个会话（侧栏点开、标签页恢复），就会持有它的 `session.lock`，**直到进程退出**——切换对话、关掉标签页都不会释放。此时改文件会被随后的写入覆盖。

于是"宿主刚启动、会话还没被打开"是唯一稳定可用的窗口。本插件就在这个窗口里扫一遍。

## 它做什么

1. 列出会话根目录下的所有 `session.v*.jsonl.zstd`；
2. **跳过被持有的**（`session.lock` 被打开）——正在用的会话永远不碰；
3. 试算：裁到 `keepWindows` 会丢多少条、**模型视图会不会变**；
4. 过阈值才动手（条数、占比、模型视图不变）；
5. **对切**：当前日志的窗口不少于 4 才动——偶数留 2 窗、奇数留 3 窗，被切掉的那些窗口每 2 窗写一份历史切片（见下）；
6. **先验后写**：裁剪结果写到暂存文件，用宿主自己的校验器验六项——格式层（`dsh-session-format-v3-to-v4`）、会话层（`dsh-session` 的 `adoptSessionEvent` + `foldSurface`）、交叉引用、inbox 投影、结构、标题。任何一项不过就删掉暂存文件，原文件一个字节都不动；
   - 如果旧路径切不动（checkpoint 层层嵌套、删一个就会让它压住的历史露出来），会走**结构重建**：在一条 turn/start 处切，补回必需的 replace 端点 / 继承标记 / 工具生命周期 / 压缩组，把多余的旧 checkpoint 只去掉「窗口身份」（`source.kind` 改回 user，replace 原样保留），再保序重编号并逐条比对话内容；视图有差异就换下一个候选切点。见 `lib/window-reshape.js`；
7. 通过才把原文件改名成 `<日志>.precompact-<时间戳>`，暂存文件上位；
8. 按 `backupKeep` 清理旧备份（只动自己命名的那批）。


## 历史切片：`<日志>.h-001`、`<日志>.h-002` …

宿主只读固定文件名 `session.v4.jsonl.zstd`，所以同目录里带后缀的文件它永远看不到。
裁剪时被切掉的窗口按**每 2 窗一份**写成切片，编号从最老开始递增：

```
session.v4.jsonl.zstd.h-001   窗口 1–2   （最老，附带会话开头的设置窗）
session.v4.jsonl.zstd.h-002   窗口 3–4
...
session.v4.jsonl.zstd        最后 2 窗（总数偶数）或最后 3 窗（总数奇数）
```

- **永久保留**：切片不参与 `backupKeep` 的清理，不轮转、不删除；
- **顺序可辨**：编号定宽三位，字典序就是时间序；每份切片的第一行是一条元信息
  （`type: "trim-history"`、`slice`、`windows`、`fromSeq`/`toSeq`、`createdAt`），
  不看会话也知道它是哪两窗；
- **续写不重排**：下一次裁剪接着上一个切片的编号与窗口号往下写，已写好的切片不动。
- **还原能力在库里，暂不提供入口**：`lib/window-restore.js` 能把「当前日志 + 全部切片」
  拼回一份 1…2n 窗的完整日志（产物写 `<日志>.restored`，不覆盖原文件，默认过宿主校验器）。
  插件**只自动拆分**，还原要由你来调，现在没有路由也没有按钮。


## 关于 `data.stream`（流式回放记录）

`assistant/message.data.stream` 是模型输出的**原始增量**（block-start、reasoning-chunks、
tool-call-chunks、block-end、usage、finish，带 `dt` 与 `time0`）。它与
`data.message.content` **逐块重复**——删掉不丢正文、不丢思考文本，只丢“逐字回放的动画与时序”。

实测（86 份日志）：这部分占**原始 JSON 的 48.3%、压缩后的 43.4%**。
所以裁剪时只保留最近 `streamKeepTurns`（默认 3）轮，更早的删掉；行数、`seq`、表面都不动，
因此不触发重编号，也不影响「模型视图不变」的闸门。


## 折叠（已移出）

把编辑插件（`dsh-edit-turn` / `dsh-rerun-turn` / `dsh-delete-turn`）留下的载体就地落实、
再按表面重建日志 —— 那件事曾经在这里（`mode: 'flatten'`），现在已经独立成
[dsh-log-flatten](https://github.com/DDDMUC/dsh-log-flatten)。

分手的理由：**它处理的是兄弟插件的记账残留，而本插件处理的是宿主自己的压缩残留**。
两件事的触发条件、安全边界、校验口径都不同，混在一个包里只能让两边都拧着。
装不装那个包与这里无关。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `scanOnBoot` | `true` | 启动时自动扫一遍 |
| `trimOnBoot` | `true` | 启动扫描做窗口裁剪（关掉后启动扫描只清流式回放就继续） |
| `watchCompaction` | `true` | 监听日志变化，压缩一发生就算窗口、够了就立刻切 |
| `watchDebounceMs` | `1500` | 监听防抖（毫秒） |
| `keepWindows` | `2` | 保留窗口数（保留但不再影响裁剪量：窗口不少于 4 就切，偶数留 2 窗、奇数留 3 窗） |
| `minDroppableEvents` | `500` | 可丢弃事件数低于它就跳过 |
| `streamKeepTurns` | `3` | 保留最近几轮的 `assistant/message.data.stream`（流式回放记录）；更早的删掉 |
| `minRatio` | `0.2` | 可丢弃占比低于它就跳过 |
| `requireModelUnchanged` | `true` | 模型视图会变就保守跳过 |
| `dryRun` | `false` | 只报告不落盘 |
| `backupKeep` | `1` | 每个日志保留几份备份（`0` = 全留） |
| `sessionsRoot` | `~/.dsh/sessions` | 会话根目录 |

## 路由（仅本机）

```
GET  /api/dsh-log-trim/status   上次扫描结果 + 生效配置
POST /api/dsh-log-trim/run      立刻再扫一遍
```

想手动裁一次又不想等重启：关掉那个会话的标签页（若宿主仍未释放，就退出宿主后在终端跑 `dsh-edit-turn` 的 `tools/compact-session.mjs --apply`）。

## 出问题怎么回退

裁剪前的原文件都在旁边：

```sh
cd ~/.dsh/sessions/<工作区目录>/<会话目录>/
mv session.v4.jsonl.zstd.precompact-<时间戳> session.v4.jsonl.zstd
```

备份是本插件**改名**出来的，不是复制，所以恢复就是改回名字。

## 裁剪内核的来源

`lib/vendor/` 里的三个文件由 `scripts/sync-vendor.mjs` 从
[dsh-edit-turn](https://github.com/DDDMUC/dsh-edit-turn) 的 `tools/` 复制而来（那份 `tools/`
不随 npm 包发布，所以必须复制进来）：

- `compact-session.mjs` —— 窗口裁剪与引用重编（切点退到 `turn/start`、轮次步骤重编号、所有 `*Seq`/`*Seqs`/`*Range` 交叉引用统一重编、compaction 记账按表面现算……）
- `verify-session-log.mjs` —— 六项校验
- `host-libs.mjs` —— 从 `app.asar` 按需取出宿主的校验器（数据段起点是 `8 + headerSize`）

源改了就跑一次 `npm run sync:vendor`。

## 已知边界

- 裁剪**只改日志**：对话区里更早的窗口就看不到了（这是裁剪的语义）。模型侧无损失。
- 被宿主持有的会话一律跳过，所以"启动时没被打开的会话"才会被裁；宿主若恢复了标签页，那些会话要等下一次启动。
- 每次扫描要读全部日志（实测上百份会话要二十秒上下，在启动后台跑）。

### 更新日志

**未发布 · 重写模式（擦痕迹 / 无切点时的兜底）**

- 新增 `mode: 'rebuild'`：整份日志按**模型看到的表面**重写——轮次/步骤重排、工具调用与结果成对、压缩记录与所有 `replace` 记录一条不留。`edit`/`delete`/`rerun` 的替换痕迹随之消失，日志变成“历史本来如此”。
- 产出的日志会过宿主的严格校验器（`verify-session-log.mjs`，九项：格式层 / 会话层 / 交叉引用 / inbox / 结构 / 标题 / 装载 / 表面头 / 解码器）才落盘；不通过就一个字节都不动。
- **窗口模式找不到无损切点时，默认不再自动重写**（`rebuildFallback: false`）。重写是唯一"凭空造行"的路径，宿主对行的隐式要求漏一个就是整份日志打不开——`time`、assistant 的 `stream`、表面第一个节点必须是受保护的 `system/message`，三个都实测踩过，毁了三个会话，而且症状事后才出现（能跑一阵子，等 App 重发系统提示词那一刻才炸）。要这个兜底就在设置里打开，或者显式 `mode: 'rebuild'`。
- 会话在 GUI 里开着时改不了（宿主持有单写者锁）：标签页关闭的瞬间插件会接管（`session/disposed`），或下次启动扫描处理。
- 实测：窗数减半，体积缩到十分之一以下，模型可见条数不变。

**未发布 · 窗口切点对齐 `dsh-session-pages`** —— `keepWindows: 1` 不再丢上下文。

- **窗口的定义对齐窗口插件**：一窗 = 检查点开头的区间；每窗的页首 = 系统提示词 + 工具声明 + 本窗检查点摘要 + **检查点保留的尾巴**（`surfaceOp.endSeq + 1` → `checkpoint.seq - 1`）。尾巴在事件区间上属于上一窗，却每次请求都跟着走。
- 所以 `keepLastWindows` 的切点从「检查点自己的 seq」退到「尾巴起点」，再退到那一轮的 `turn/start`；退多不退少，多留的只是已被替换覆盖的事件。
- **每个候选切点都实测**：只有裁前裁后的模型可见集合**逐条相同**才接受，否则往前退到上一轮再试；退到没有无损切点就整份不动（不为省字节换上下文）。
- 顺带修好三处只有"切得早"才会暴露的记账：seeded 会话的 `end-seed` 标记被切走时把头部降级（`seededHeaderFor`）、指向被删消息的自动标题整条丢掉、切点不再落进压缩记录内部。
- 实测（真实日志、走宿主三层校验器）：多份日志裁掉大半事件，可见消息裁剪前后逐条一致。另有一类日志仍被宿主的「turn/end crosses an open compaction」挡住，按设计保持原样不动。
- 0.3.0 那条「保留 1 窗会丢 426 条可见消息」是切点选错造成的，不是窗口语义的必然；那条结论作废。


**0.3.0** —— 默认保留 2 窗；新增「无损」裁剪方式（实验性）。

- **`keepWindows` 默认 2、最少 1**。为什么不是 1：一个窗口 = 摘要载体 + **没被替换过的尾巴**，那条尾巴模型还在读。实测某个会话保留 1 窗会丢掉 426 条模型可见的消息；保留 2 窗则不用裁。

- **`mode`**：`window`（默认，按窗口切）、`rebuild`（直接按表面重建）、`lossless`（实验性）。`flatten` 已移出到 dsh-log-flatten。

- **无损模式的现状，说清楚**：算法已验证可行 —— 只保留表面节点、被替换区间的端点、`sourceEventSeqs`/`headerSeq` 指向的事件，以及被引用到的 turn/step 起点；实测一个几兆的会话从八千多条缩到四千多条，**模型可见的消息序列逐条相同**。但它还过不了宿主的格式层：裁剪后 turn/step 编号不再连续，而宿主要求「打开中的 turn 内 step 必须逐个递增」。所以这条路径目前会被校验器整体拒绝（等于不裁）—— 拒绝是正确行为，不写坏文件。

- 因此**默认仍是 `window`**，`lossless` 需要显式选。

**0.2.0** —— 改名 **dsh-log-trim**（中文：日志裁剪）。

- **为什么改名**：原名 `dsh-session-compact` 会被读成"压缩会话上下文"——那是宿主自己的压缩（把旧消息总结成一条摘要）。本插件做的是**另一件事**：把模型早已看不到的旧窗口从**日志文件**里切掉，让文件变小。名字必须自己说明这一点。

- 旧名 **`dsh-session-compact` 已弃用**，功能等价；设置与扫描记忆会从旧目录 `~/.dsh/dsh-session-compact/` **只读迁移**一次，之后的写入只走新目录 `~/.dsh/dsh-log-trim/`。

- 接口前缀随之变为 `/api/dsh-log-trim/*`；设置页仍在「设置 → 插件 → 日志裁剪」那一行的配置箭头里。

**0.1.5** —— 设置卡上架；两个根都能扫了；旧格式日志可以清掉。

- **设置卡（和 dsh-free-search 并排）**：注册在 `plugins.row.config`（键 `dsh-log-trim#dsh-log-trim`）与 `plugins.bundle.config`（键 = 包名），所以「设置 → 插件」里本插件那一行右侧有配置箭头。卡里是 5 个数值 + 4 个开关 + 「保存」「现在扫一遍」「填回默认值」，外加**备份列表**（会话 id / 大小 / 时间 / 目录）和每行一个「打开目录」。

- **配置怎么存**：`cordis.patch.yml` 里那一行的 `config:` 只是**初始值**；卡片保存的值写到 `~/.dsh/dsh-log-trim/config.json` 并优先于它。保存即时生效，不必重启。

- **三个新接口**：`GET/POST /config`（读/存设置）、`POST /trim`（裁**指定**一个会话）、`GET/POST /legacy`（旧格式日志清单；`{"confirm":true}` 才删）。

- **先释放再裁**：被宿主打开的会话以前一律跳过（重启会恢复标签页，于是它永远"正被打开"）。现在 `POST /trim` 会用 `sessions.store.get(id).detach()`（`dsh-session-relocate`、`dsh-delete-session` 生产环境同款缝）请宿主放手，再用**写租约探针**确认真的释放，然后才裁。只有显式请求时这么做，自动扫描仍然跳过被打开的会话。

- **多根自动发现**：`~/.dsh/sessions` 之外的第二套 DSH home（实测第二套 DSH home，里面有一个几十兆的会话）以前根本没被扫过。现在根目录是**发现**出来的：默认家目录 + `DSH_HOME` + `~/*/.dsh/sessions`，不写死任何人的路径。

- **旧格式日志**：一个会话目录可能同时留着 `session.v3.jsonl.zstd`（升级前的）和宿主真正读的 `session.v4`。前者永远不会再被读，裁剪也动不了它 —— 实测一份这样的残留压缩后近十兆、解压后三十多兆，单机上就有好几份。现在它们不再被当会话扫，而是单独统计，并由卡片上的「清理旧格式日志」按钮（需要确认）回收。

- **文案与样式**：「最少可丢事件」改成「至少要能省下 500 条」并写清含义；`保留备份数 0` 明确为**一份都不留**（之前文案写反了）；输入框收窄成 96px、自适应网格。

**0.1.2** —— 校验器在宿主里能跑起来了；扫描 68 秒 → 5 秒。

- **一个会话都没裁掉的原因**：`app.asar` 在**运行中的宿主里**被 asar 文件系统接管，按文件去读它会报 `ENOENT ... app.asar`，于是"先验后写"的闸门每次都拒绝写入（这是对的 —— 宁可不动，也不能写一份没验过的日志）。而在宿主里根本不需要解包 asar：平台包本来就 `import` 得到。现在先直接 `import`，取不到才回落到解包（后者是给独立 CLI 用的）。

- **扫描提速**：初次扫描上百份会话要一分多钟，因为每个日志都被解开过。加一道大小预筛（默认 1 MB —— 不到这个体积不可能有 4 个窗口），实测降到几秒。

- 实测（干跑）：扫上百份会话，判定要裁的只有个别几份，失败 0。

**0.1.1** —— 声明 `dsh.bundle`，profile 才能把它当插件管理。

- 首版只装了依赖（pnpm 把包装进了 profile 的 `node_modules`），但插件管理器报 `not-bundle`：包必须声明 `dsh.bundle`（指向 `cordis.patch.yml`）才会被当作可管理的插件。现在按本仓库其它插件的写法补上 `dsh.bundle` 与 `dsh.engines`。

**0.1.0** —— 第一版：启动时自动裁掉空闲会话的历史窗口。

- **为什么**：DSH 的会话日志只增不减，而宿主的压缩是累积的（每个检查点覆盖前一个），于是更早的窗口对模型早已不可见、却还压在日志里。实测一份长会话从几十兆、近三万事件裁到三分之一左右，而**模型视图一条不少**。

- **为什么在启动时**：宿主只要打开过某个会话就会持有它的 `session.lock` 直到进程退出（切换对话、关标签页都不释放），此时改文件会被随后的写入覆盖。"宿主刚启动、会话还没被打开"是唯一稳定可用的窗口。

- **安全措施**：被持有的会话一律跳过；过了阈值（条数 / 占比 / 模型视图必须不变）才动手；**先验后写**——裁剪结果要过宿主自己的六项校验（格式层 `dsh-session-format-v3-to-v4`、会话层 `adoptSessionEvent` + `foldSurface`、交叉引用、inbox 投影、结构、标题），任何一项不过就删掉暂存文件、原文件一个字节都不动；原文件改名成 `<日志>.precompact-<时间戳>` 保留，恢复就是改回名字；`dryRun` 只报告不落盘。

- **裁剪内核**来自 [dsh-edit-turn](https://github.com/DDDMUC/dsh-edit-turn) 的 `tools/`（那份不随 npm 包发布），由 `scripts/sync-vendor.mjs` 同步进 `lib/vendor/`。它做的事远不止截断：切点退到 `turn/start`、轮次与步骤从 1 重编号、系统提示词放进第一对 `turn/start`+`step/start` 之后、所有 `*Seq`/`*Seqs`/`*Range` 交叉引用统一重编（`throughSeq` 除外——它指向别的会话）、compaction 记账按模拟出的表面现算、summary 没了就整组丢、inbox 拼接先重放拿到最终状态。

## English

Compacts idle DSH session logs at startup: keeps the last N windows and drops the ones the model can no longer see. Every result is validated with the host's own format, session and projection validators before it is written; a failed validation leaves the original file untouched. Sessions held by the host (`session.lock`) are always skipped, and the original is kept as `<log>.precompact-<stamp>`.
