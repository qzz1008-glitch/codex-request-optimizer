## 简体中文

适用于 Windows x64（64 位）。

- **压缩进度** 请求列表区分压缩、等待响应和接收响应。展开请求概况，可查看每轮超限压缩前后的大小、耗时和进行中的进度。
- **对话查看** 请求结束后，聊天视图会在末尾显示本次模型的可见回复，方便对照请求与结果。
- **大小保护** 自动无损压缩和预测保护的触发阈值随请求大小上限调整。自动模式下，先尝试高等级压缩，再判断是否需要提前压缩上下文。
- **设置与更新** 检查到新版本后，点击版本号即可查看更新说明。优化了设置项对齐，并修复远程桌面下窗口动画偏好未生效的问题。

运行 **CodexPacketInspector.exe** 或在设置中检查更新即可升级，已有记录和设置会保留。旧版默认目录中的请求记录和诊断日志将在下次完全退出并重新启动后迁入 `cache/` 和 `logs/`。自定义路径和历史图片保持原样。

## English

For Windows x64 (64-bit).

- **Compression progress** The request list distinguishes compression, waiting for a response, and receiving a response. Request details show the size before and after each overflow compression round, elapsed time, and live progress.
- **Chat view** When a request finishes, its visible model reply appears at the end of the conversation so you can compare it with the input.
- **Size protection** Automatic lossless compression and predictive protection thresholds now adjust to the request size limit. Automatic mode tries high-level compression before deciding whether to trigger early context compaction.
- **Settings and updates** When an update is available, click the version number to read the release notes. Settings controls are better aligned, and Remote Desktop sessions now respect the saved window animation preference.

Run **CodexPacketInspector.exe** or check for updates in Settings. Your records and settings are preserved. The next time you fully quit and restart the app, request records and diagnostic logs in the legacy default location move to `cache/` and `logs/`, respectively. Custom paths and existing images stay in place.
