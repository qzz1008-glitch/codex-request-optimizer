## 简体中文

适用于 Windows x64（64 位）。

1.0.0 重新设计了设置和连接管理，支持从趋势图直达具体请求，并改进了长对话的超限保护。

- **超限保护** 多轮压缩会保存进度。中断后再次提交时，如果历史内容仍匹配，可以从已验证的断点继续，减少重复处理。
- **连接管理** 在“设置 → SSH 连接”中刷新 ChatGPT 的服务器列表，按服务器管理接入、重连和数据目录。保存后可看到哪些服务器需要重连。
- **请求分析** 点击趋势图上的数据点可直接定位对应请求，并浏览前后记录。新请求到达时，列表会尽量保留当前阅读位置。
- **桌面体验** 更新应用图标、顶栏和共享界面。设置按类别排列，分别标记未保存的改动和待重启的设置。双击托盘可恢复窗口，窗口无响应时可选择只重开界面。
- **安装与升级** 缩小安装包，改进 Windows 文件占用时的升级交接，并将连接配置同步放到后台处理。

运行正式版 **CodexPacketInspector.exe** 安装或升级，也可在设置中检查更新。升级会保留已有记录与设置。**使用 WSL 的用户**请先在 ChatGPT 中将发行版配置为 SSH 连接，再到优化器中刷新并接入。

## English

For Windows x64 (64-bit).

Version 1.0.0 reorganizes settings and connection management, adds direct navigation from charts to requests, and improves size protection for long conversations.

- **Overflow protection** Multi-step compression saves progress. If processing stops, resubmitting a request with matching history can resume work from a verified checkpoint.
- **Connection management** Refresh the server list from ChatGPT under Settings → SSH connections. Connect, reconnect, or choose a data folder for each server. After saving, you can see which servers need to reconnect.
- **Request analysis** Select a chart point to open the corresponding request and browse nearby records. As new requests arrive, the list keeps your reading position where possible.
- **Desktop experience** The app has a new icon, title bar, and sharing layout. Settings are grouped by category, with distinct markers for unsaved edits and changes requiring a restart. Double-click the tray icon to restore the window. If it stops responding, you can reopen just the interface.
- **Installation and upgrades** The installer is smaller, upgrades handle files in use on Windows more reliably, and connection settings sync in the background.

Run the release **CodexPacketInspector.exe** to install or upgrade, or check for updates in Settings. Upgrades preserve records and settings. **WSL users** should first configure their distribution as an SSH connection in ChatGPT, then refresh the list and connect in the optimizer.
