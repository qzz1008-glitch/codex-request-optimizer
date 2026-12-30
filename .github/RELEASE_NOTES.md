## 简体中文

### ✨ 更新概览

本次更新重点优化长会话和多图片场景下的请求处理性能，并改善桌面端资源占用、历史记录存储和请求分析体验。

**进一步优化图片压缩、历史图片路径引用和按需回读，使用 Codex 原生图片解析能力时，无需过多考虑图片大小和数量。**

| 更新项目 | 主要变化 |
|---|---|
| ⚡ 增量压缩 | 平均压缩耗时降低 **90.7%** |
| 🚀 请求中转 | 连续请求本地中转耗时降低 **95% 以上** |
| 🖼️ 路径引用 | 转为路径引用的历史图片不再上传图片数据，支持按需回读 |
| 🎨 图片处理 | 多图片请求准备耗时降低 **63%～71%** |
| 📦 图片缓存 | 内存缓存容量扩大 **4 倍**，支持跨重启复用 |
| 💾 记录存储 | 200 条历史请求的存储占用减少 **93.8%** |
| 🖥️ 资源占用 | 空闲 CPU 降低 **75%**，空闲内存降低 **35%** |
| 📊 请求分析 | 优化会话状态、Token 用量、耗时分析和图片详情 |
| 🛠️ 后台运行 | 自动释放托盘驻留期间闲置的界面资源，改善长时间运行稳定性 |

*数据来自本地版本对照、分项测试和历史请求回放。各项测试独立，实际表现因请求内容和运行环境而异。*

### ⚡ 增量压缩与中转性能

连续对话中的大量历史内容通常保持不变。新版本复用已经压缩的历史内容，减少重复计算。压缩结果经过解压和逐字节校验，保持**无损压缩**。校验失败时自动回退至全量压缩。

使用两个真实会话共 221 条请求进行离线回放，其中 21 条使用脱敏记录。

| 指标 | 全量压缩 | 增量压缩 |
|---|---:|---:|
| 平均压缩耗时 | 153.33 ms | **14.24 ms** |
| 压缩耗时降幅 | — | **90.7%** |
| 总上传体积变化 | — | +0.47% |
| 额外触发超限保护 | — | 0 次 |

同时优化上游连接复用、请求解析和数据采集流程，减少请求发送前的等待。

| 本地中转耗时 | 1.0.2 | 1.0.5 |
|---|---:|---:|
| 连续请求中位耗时 | 367～527 ms | **12～17 ms** |
| 压缩缓存未命中 | 247～292 ms | **41～52 ms** |

两轮对照使用约 1.58 MB 的请求、Zstandard 16 级压缩及本地模拟上游，不包含模型推理耗时。增量压缩最多缓存四个会话，闲置三分钟后自动回收。四个会话缓存占满时，测试中的中转进程内存从 38 MiB 增至 81 MiB。

### 🖼️ 历史图片路径引用

图片通常在上传后的几轮对话中完成分析，但后续请求仍会反复携带历史图片，持续占用请求大小和上下文空间。

| 版本 | 处理策略 |
|---|---|
| 1.0.2 | 历史图片累计大小超过请求上限的 50% 后，逐步转换为路径引用 |
| 1.0.5 | 上下文压缩完成后，从使用新上下文的第一条请求起，将此前保留的历史图片转换为路径引用 |

#### 工作流程

1. **上传图片**，使用 WebP 压缩后正常发送，由 Codex 原生能力进行分析。
2. **持续对话**，保留图片内容，支持连续追问。
3. **上下文压缩**，将历史原图保存到运行会话的设备，后续转发仅保留图片路径。
4. **按需回读**，需要核对图片细节时，Codex 可通过原生 `view_image` 工具读取原图。

#### 回读效果验证

实际使用中，历史图片的回读频率很低。即使需要重新查看图片，模型也能自主读取原图，满足后续分析和细节核对的需求。

针对上下文压缩后的图片追问进行了对照实验。

| 测试内容 | 保留原图 | 路径引用 |
|---|---:|---:|
| 追问摘要中已有的信息 | 3/3 | 3/3 |
| 核对全部图片细节 | 18/18 | 18/18 |
| 追问指定图片的细节 | 2/2 | 2/2 |

**本次实验中，两组回答准确性一致。** 模型能够自主调用原生图片工具，无需用户再次上传或额外提示。回读会增加工具调用和等待时间。

#### 优化效果

| 图片示例 | 原始大小 | 转发方式 | 转发图片大小 |
|---|---:|---|---:|
| 历史图片 A | 341.3 KB | 路径引用 | **0 KB** |
| 历史图片 B | 973.8 KB | 路径引用 | **0 KB** |
| 新图片 C | 38.3 KB | WebP 无损压缩 | **15.2 KB** |

采用路径引用的历史图片数据上传量减少 **100%**，路径文字仍计入请求大小。原图完整保留，新上传及重新读取的图片继续正常发送。无法确认原图保存成功时保留内嵌图片。

*同时开启「图片压缩」和「大小保护」后生效。*

### 🎨 图片处理与缓存优化

#### 图片缓存

- 开启采集后，WebP 压缩结果可持久保存。只要仍有请求记录引用，同一图片和压缩参数在重启或升级后仍可复用。
- 减少历史图片的重复扫描、解码和校验。
- 支持提取 GIF、APNG 和动态 WebP 的封面或首帧，保留完整原图。

| 内存缓存上限 | 1.0.2 | 1.0.5 |
|---|---:|---:|
| 图片数量 | 256 张 | **1,024 张** |
| 容量 | 32 MiB | **128 MiB** |

#### 多图片请求性能

| 请求准备耗时 | 优化前 | 优化后 | 耗时降低 |
|---|---:|---:|---:|
| 3 张历史图片 · 3.06 MB | 78 ms | 29 ms | **63%** |
| 4 张历史图片 · 2.96 MB | 204 ms | 59 ms | **71%** |
| 11 张历史图片 · 3.60 MB | 229 ms | 71 ms | **69%** |

#### 图片查看体验

支持查看原图、WebP 压缩结果及路径引用，支持悬停预览、滚轮缩放和原图对比。相同图片的历史记录自动归组。

| 图片预览 | 优化前 | 优化后 | 耗时降低 |
|---|---:|---:|---:|
| 首次悬停预览 | 284 ms | 141 ms | **50%** |
| 同一请求内重复预览 | 280～292 ms | 2～3 ms | **约 99%** |

### 💾 历史记录存储优化

同一会话中重复出现的历史内容仅保存一次，相同存储容量下可以保留更多请求。

| 指标 | 优化前 | 优化后 |
|---|---:|---:|
| 200 条历史请求的存储占用 | 152.75 MB | **9.46 MB** |
| 空间节省 | — | **93.8%** |

取消按记录条数和保存时间清理，仅根据设置的存储容量管理历史记录。达到上限后，优先整条清理最早完成的请求，为保留的记录保存完整详情。

### 🖥️ 桌面端性能优化

在同一台电脑上使用相同数据进行两轮交叉对照，记录页显示 57 个会话、100 条请求，并打开请求详情。

| 指标 | 1.0.2 | 新版本开发阶段 | 变化 |
|---|---:|---:|---:|
| 空闲 CPU | 6.4% | 1.6% | **降低 75%** |
| 空闲内存 | 486 MiB | 314 MiB | **降低 35%** |
| 活跃内存峰值 | 585 MiB | 471 MiB | **降低 19%** |
| 停止刷新后内存 | 538 MiB | 384 MiB | **降低 29%** |

- 连续刷新 30 次的累计渲染 CPU 时间由 11.6 秒降至 1.9 秒，减少 **83.6%**。
- 相同刷新场景下，渲染进程内存增长由 69 MiB 降至 9 MiB，减少 **87%**。
- 早期对照中活跃 CPU 由 6.8% 升至 8.9%。随后优化等待动画，独立测试中等待期间 CPU 占用由 2.20% 降至 1.27%，减少 **42%**。该结果仅覆盖等待场景。
- 修复长时间运行时部分网络响应数据未及时释放的问题。
- 关闭窗口至托盘后，空闲 60 秒自动释放桌面界面资源，中转服务、托盘及共享功能继续运行。
- 改善中转服务短暂断开时的窗口稳定性。

### 📊 界面与请求分析

- **会话与请求列表**　活跃会话自动置顶，显示输入 Token 圆环和请求大小。优化会话名称、请求状态、实时耗时和加载动画。
- **请求详情**　展示压缩和中转处理开销，优化输入缓存命中、输出及推理 Token 展示。请求失败时集中显示错误摘要和诊断详情。
- **请求正文**　支持从聊天视图直接定位至对应的 JSON 内容。
- **托盘与交互**　托盘菜单新增活跃会话及请求统计，支持快速定位正在运行的会话。优化窗口拖动、滚动条和布局细节。

### 📥 升级说明

支持 Windows x64（64 位）。可通过软件内「检查更新」升级，也可直接下载正式版 EXE 安装或升级。升级保留已有设置及历史记录。

---

## English

### ✨ Highlights

This update focuses on long conversations and requests with multiple images. It also improves desktop resource use, history storage, and request analysis.

**Better image compression, path references, and on-demand retrieval make it easier to use Codex’s native image analysis without having to plan around image sizes and counts.**

| Area | What changed |
|---|---|
| ⚡ Incremental compression | **90.7%** less time spent compressing each request on average |
| 🚀 Relay | **Over 95%** less local relay time for consecutive requests |
| 🖼️ Path references | Historical images referenced by path send no image bytes and remain available on demand |
| 🎨 Image processing | **63%–71%** less preparation time for multi-image requests |
| 📦 Image cache | **4×** the in-memory capacity, with reuse across restarts |
| 💾 History storage | **93.8%** less space used by 200 recorded requests |
| 🖥️ Resources | **75%** less idle CPU usage and **35%** less idle memory |
| 📊 Request analysis | Clearer session status, token usage, timings, and image details |
| 🛠️ Background operation | Releases idle UI resources in the system tray and improves long-running stability |

*Figures come from local version comparisons, individual component tests, and recorded request replays. Measurements are independent. Results vary by workload and environment.*

### ⚡ Incremental compression and relay performance

Much of the history stays the same across turns. The relay reuses compressed history to avoid repeating work. It decompresses the result and checks every byte to ensure **lossless compression**. If verification fails, it falls back to full compression.

An offline replay covered 221 requests from two real conversations, including 21 redacted records.

| Metric | Full compression | Incremental compression |
|---|---:|---:|
| Mean compression time | 153.33 ms | **14.24 ms** |
| Time saved | — | **90.7%** |
| Change in total upload size | — | +0.47% |
| Additional over-limit interventions | — | 0 |

Connection reuse, request parsing, and capture improvements also reduce the wait before sending.

| Local relay time | 1.0.2 | 1.0.5 |
|---|---:|---:|
| Median for consecutive requests | 367–527 ms | **12–17 ms** |
| Compression cache miss | 247–292 ms | **41–52 ms** |

Two comparison runs used an approximately 1.58 MB request, Zstandard level 16, and a simulated local upstream. Timings exclude model inference. The compression cache holds up to four sessions and releases idle entries after three minutes. With all four slots in use, relay process memory rose from 38 MiB to 81 MiB in the test.

### 🖼️ Path references for historical images

Most image analysis happens in the first few turns after an upload. Later requests can continue carrying the same images, taking up request and context space.

| Version | When historical images switch to paths |
|---|---|
| 1.0.2 | Starting with the oldest images once their combined size exceeds 50% of the request limit |
| 1.0.5 | Starting with the first request that uses the compacted context, for images retained from before compaction |

#### How it works

1. **Upload.** Images are compressed as WebP and sent for native Codex analysis.
2. **Continue the conversation.** Image content remains available for follow-up questions.
3. **Compact the context.** Originals are saved on the device running the session. Subsequent requests carry their paths.
4. **Retrieve on demand.** Codex can use its native `view_image` tool to check the original again.

#### Retrieval results

In observed everyday use, Codex rarely needed to reopen historical images. When it did need another look, it could retrieve the originals independently for further analysis and detail checks.

A comparison after context compaction measured correct answers to follow-up questions.

| Task | Embedded originals | Path references |
|---|---:|---:|
| Recall information in the summary | 3/3 | 3/3 |
| Check details across all images | 18/18 | 18/18 |
| Check details in a specific image | 2/2 | 2/2 |

**Both groups achieved the same accuracy in this experiment.** Codex used its native tool without prompting or another upload from the user. Retrieval adds tool calls and waiting time.

#### Impact on uploads

| Example | Original size | Forwarded as | Image bytes sent |
|---|---:|---|---:|
| Historical image A | 341.3 KB | Path reference | **0 KB** |
| Historical image B | 973.8 KB | Path reference | **0 KB** |
| New image C | 38.3 KB | Lossless WebP | **15.2 KB** |

Path references cut the referenced image payload by **100%**. The path text still counts toward request size. Original files are preserved. New uploads and retrieved images continue to be sent normally. If saving the original cannot be confirmed, the image stays embedded.

*Requires both image compression and size protection.*

### 🎨 Image processing and caching

#### Image cache

- With capture enabled, WebP results persist across restarts and upgrades while referenced by a stored request. The same image and settings can reuse the result.
- Fewer repeated scans, decodes, and checks for historical images.
- Animated GIF, APNG, and WebP images use a cover or first frame while retaining the complete original.

| In-memory cache limit | 1.0.2 | 1.0.5 |
|---|---:|---:|
| Images | 256 | **1,024** |
| Capacity | 32 MiB | **128 MiB** |

#### Multi-image performance

| Request preparation | Before | After | Time saved |
|---|---:|---:|---:|
| 3 historical images · 3.06 MB | 78 ms | 29 ms | **63%** |
| 4 historical images · 2.96 MB | 204 ms | 59 ms | **71%** |
| 11 historical images · 3.60 MB | 229 ms | 71 ms | **69%** |

#### Image viewing

Inspect originals, WebP results, and path references. Hover for a preview, zoom with the mouse wheel, and compare against the original. Repeated appearances of the same image are grouped.

| Preview | Before | After | Time saved |
|---|---:|---:|---:|
| First hover | 284 ms | 141 ms | **50%** |
| Repeat hover in the same request | 280–292 ms | 2–3 ms | **About 99%** |

### 💾 History storage

Repeated history within a session is stored once, leaving room for more requests within the same storage limit.

| Metric | Before | After |
|---|---:|---:|
| Space for 200 recorded requests | 152.75 MB | **9.46 MB** |
| Space saved | — | **93.8%** |

Retention now depends on the configured storage limit alone. Age and record count limits have been removed. When storage fills up, the oldest completed requests are removed in full first, keeping details intact for retained records.

### 🖥️ Desktop performance

Two alternating comparisons ran on the same PC with identical data, 57 sessions, 100 requests, and the request details panel open.

| Metric | 1.0.2 | Development build | Reduction |
|---|---:|---:|---:|
| Idle CPU | 6.4% | 1.6% | **75%** |
| Idle memory | 486 MiB | 314 MiB | **35%** |
| Peak memory during activity | 585 MiB | 471 MiB | **19%** |
| Memory after refreshes stopped | 538 MiB | 384 MiB | **29%** |

- Across 30 consecutive refreshes, cumulative renderer CPU time fell from 11.6 s to 1.9 s, down **83.6%**.
- Renderer memory growth in the same scenario fell from 69 MiB to 9 MiB, down **87%**.
- In the early comparison, active CPU rose from 6.8% to 8.9%. A subsequent animation change reduced CPU usage while waiting from 2.20% to 1.27% in a separate test, down **42%**. This figure covers the waiting state only.
- Fixed delayed release of network response data during long sessions.
- After the window is closed to the tray and idle for 60 seconds, desktop UI resources are released. The relay, tray, and sharing features keep running.
- Improved window stability during brief relay disconnects.

### 📊 Interface and request analysis

- **Sessions and requests** — Active sessions stay at the top. Input token rings and request sizes are visible alongside improved session names, status, live timings, and loading animations.
- **Request details** — See compression and relay overhead, input cache hits, output tokens, and reasoning tokens. Failed requests show one error summary with diagnostics.
- **Request body** — Jump from a chat message to its location in the JSON view.
- **Tray and navigation** — Check active sessions and request statistics in the tray and jump to a running session. Window dragging, scrollbars, and layout have also been refined.

### 📥 Upgrading

Available for Windows x64 (64-bit). Use **Check for updates** in the app or download the release EXE to install or upgrade. Existing settings and history are preserved.
