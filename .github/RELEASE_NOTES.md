## 简体中文

### 🖼️ WebP 图片压缩

新增 WebP 图片压缩，支持对话附件和原生图片解析工具返回的图片。与 zstd 通用压缩相比，WebP 对代码截图、数据表格、软件界面等图片具有更高的压缩率。

以下为 60 张模拟 PNG 图片的无损压缩测试结果，百分比表示图片体积相对原始 PNG 的平均降幅。

| 图片类型 | zstd 6 级 | WebP 3 级 |
|---|---:|---:|
| 代码截图 | 6.5% | **83.2%** |
| 数据表格 | 13.4% | **72.5%** |
| 折线图 | 4.4% | **53.6%** |
| 渐变纹理 | 约 0% | **43.3%** |
| 平均体积降幅 | 6.1% | **63.1%** |

- **无损压缩**　保留原始分辨率、颜色和像素信息。
- **有损压缩**　无损压缩后仍超过设定大小时，优先减少颜色数量，尽量保留文字、线条和图表细节，必要时降低分辨率。
- **大小控制**　默认单张图片压缩目标为 50 KB，支持自定义，也可关闭有损压缩。

图片压缩仅处理转发副本，不修改用户原图。

### 👁️ 恢复原生图片解析

移除独立图片解析工具，恢复 Codex 原生 `view_image` 工具，图片经压缩后直接发送至主会话。

- **上下文完整**　主模型结合当前对话和图片内容进行分析，减少独立会话文字转述造成的信息丢失。
- **连续追问**　可直接针对上下文中的图片继续提问，无需重复解析。
- **多图对比**　支持主模型直接对比多张截图，适用于界面开发、设计稿还原、图表分析等场景。
- **减少额外调用**　无需启动独立解析会话，减少额外模型调用和等待时间。
- **简化部署**　本机、WSL 和 SSH 环境均无需额外安装图片解析工具。

### 🛡️ 历史图片大小保护

开启图片压缩和大小保护后，每次上下文压缩完成时，历史图片累计大小预算为请求上限的 50%。

以 1 MB 请求上限为例，历史图片预算为 500 KB。超出预算时优先保留近期图片，较早的图片转为会话所在设备的原图路径，供 Codex 按需重新读取。

### 📊 图片压缩对比

- 支持原图与压缩图片并排查看。
- 展示压缩前后的大小、格式、分辨率和色数。
- 标记实际采用的有损或无损压缩方式。
- 支持多张图片快速切换及重复图片压缩结果复用。

### ⚡ 其他优化

- zstd 请求压缩改为固定等级，默认 16 级，支持手动调整或关闭。
- 预测保护结合实际上传大小和模型新增输出，预测下一次请求大小。
- 超限保护采用 Codex 原生 Responses V2 压缩协议，优先保留近期对话。
- 优化请求转发详情、聊天视图、趋势图及在线升级进度显示。
- 减少重复解析和计算，优化请求转发性能。

### 📦 升级说明

适用于 Windows x64（64 位）。直接运行新版 **CodexPacketInspector.exe** 或通过软件设置检查更新即可升级，保留已有记录和设置。

升级时自动恢复原生图片解析配置，移除旧版管理的独立图片解析工具。如出现重启提醒，请完全退出并重新打开 ChatGPT。

## English

### 🖼️ WebP image compression

WebP compression now covers chat attachments and images returned by the native viewer. In our tests, WebP reduced the size of code screenshots, tables, and other interface images more than general-purpose zstd compression.

We tested lossless compression on 60 simulated PNG images. Percentages show the average reduction in file size relative to the original PNG.

| Image type | zstd level 6 | WebP level 3 |
|---|---:|---:|
| Code screenshots | 6.5% | **83.2%** |
| Data tables | 13.4% | **72.5%** |
| Line charts | 4.4% | **53.6%** |
| Gradient textures | About 0% | **43.3%** |
| Average size reduction | 6.1% | **63.1%** |

- **Lossless compression** preserves the original resolution, colors, and pixel data.
- **Lossy compression** reduces the color palette first if the lossless result exceeds the target. It aims to preserve text, lines, and chart details, lowering resolution only when needed.
- **Size control** defaults to a target of 50 KB per image. You can adjust the target or disable lossy compression.

Only forwarded copies are compressed. Your original files remain unchanged.

### 👁️ Native image viewing restored

The standalone image analysis tool has been removed. Codex now uses its native `view_image` tool and receives compressed images directly in the main conversation.

- **Conversation context** lets the main model interpret images alongside your instructions, reducing detail lost in a separate text description.
- **Follow-up questions** can refer to images still in context without a separate analysis step.
- **Side-by-side comparisons** let the model compare screenshots when building interfaces, reproducing designs, or analyzing charts.
- **Fewer model calls** reduce the time spent waiting for a separate image analysis session.
- **Simpler setup** removes the need to install an extra image tool locally, in WSL, or on SSH servers.

### 🛡️ Historical image size protection

With image compression and size protection enabled, historical images get a budget of 50% of the request size limit after each context compaction.

For a 1 MB request limit, the image budget is 500 KB. If the total exceeds that budget, recent images stay in context. Older images are replaced with paths to their originals on the device running the session so Codex can reopen them as needed.

### 📊 Image compression comparison

- View original and compressed images side by side.
- Compare file size, format, resolution, and color count.
- See whether each image used lossy or lossless compression.
- Switch between images quickly and reuse compression results for identical images.

### ⚡ Other improvements

- Request compression now uses a fixed zstd level. The default is 16. You can change it or turn compression off.
- Predictive protection estimates the next request size from the actual upload size and new model output.
- Overflow protection uses the native Codex Responses V2 compaction protocol and prioritizes recent conversation turns.
- Forwarding details, chat view, trend charts, and update progress are easier to read.
- Less repeated parsing and computation improves forwarding performance.

### 📦 Upgrading

For Windows x64 (64-bit). Run the new **CodexPacketInspector.exe** or check for updates in Settings. Existing records and settings are preserved.

The upgrade restores native image viewing and removes the standalone tool managed by earlier versions. If prompted, fully quit and reopen ChatGPT.
