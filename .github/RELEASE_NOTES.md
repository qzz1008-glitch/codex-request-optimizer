## 简体中文

适用于 Windows x64（64 位）。

0.9.6 改进了请求正文的阅读体验，支持在请求详情中预览图片，并在首次安装时启用自动压缩。

- **聊天视图** 在请求正文中按顺序查看消息和工具调用。点击调用摘要可展开参数和返回结果，有记录时显示时间。切换到数据视图可查看和导出脱敏 JSON。
- **图片预览** 在请求详情中查看可访问的本机、WSL 或 SSH 图片，支持滚轮缩放、拖动和双击复位。较短的图片缓存文件名可减少路径过长的问题。
- **自动压缩** 首次安装时，对话请求和图片请求默认分别使用自动 zstd 无损压缩。
- **容量重试** 请求详情显示建议的重试等待时间，悬停可查看本地设置和上游的 `Retry-After`。
- **趋势图** 横轴按本地日期和分钟显示，图表随窗口大小同步调整。

运行正式版 **CodexPacketInspector.exe** 安装或升级，也可在设置中检查更新。支持无缝交接的安装可在升级时继续处理在途请求。

## English

For Windows x64 (64-bit).

Version 0.9.6 makes request bodies easier to read, adds in-app image previews, and enables automatic compression on first installation.

- **Chat view** Read messages and tool calls in request order. Expand a call to inspect its arguments and results, with timestamps where available. Switch to Data view to inspect or export redacted JSON.
- **Image previews** Preview accessible images from the local machine, WSL, or SSH in request details. Scroll to zoom, drag to pan, and double-click to reset. Shorter image cache filenames help avoid overly long paths.
- **Automatic compression** First installations use automatic lossless zstd compression for conversation and image requests, with separate settings.
- **Capacity retries** Request details show the suggested retry wait. Hover to see the local setting and the upstream `Retry-After` value.
- **Trend charts** The time axis shows local dates and times to the minute. Charts resize with the window.

Run the release **CodexPacketInspector.exe** to install or upgrade, or check for updates in Settings. Installations that support seamless handover can continue processing in-flight requests during the upgrade.
