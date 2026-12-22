# ⚡ Codex 请求优化器

**简体中文** · [English](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/docs/README.en.md)

Codex 的本地请求分析与优化工具，运行于 Windows x64（64 位）。通过压缩减少上传体积，在相同的请求大小限制下容纳更多上下文。

**[⬇️ 下载](https://github.com/qzz1008-glitch/codex-request-optimizer/releases)** · **[📖 使用指南](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/docs/usage.md)**

## ✨ 主要功能

- **🗜️ 无损压缩**：减小对话、图片生成和编辑请求的上传体积。默认开启 zstd 16 级，可关闭或指定 1–22 级。
- **🛡️ 大小保护**：按设定上限控制请求大小；预测保护提前触发上下文压缩，超限保护精简历史后再转发。
- **🧠 上下文配置**：调整上下文窗口和自动压缩阈值，也可恢复模型默认值。
- **🖼️ 图片直发**　对话附件和原生 `view_image` 返回的图片默认以 WebP 直发，每张以 50 KB 为压缩目标。可选择 WebP 等级、调整单张图片的大小上限、仅用无损压缩或关闭图片压缩。图片压缩和大小保护都开启时，如果上下文压缩后仍有过多图片，优化器会将较早的图片保存到会话所在设备，供 `view_image` 按需读取。
- **🔁 容量重试**：遇到模型容量不足时，让 Codex 自动等待重试，次数和间隔可设置。
- **🔁 请求异常重试**：中转可对仅含 `Bad Request` 的通用 400 自动重试，额外重试次数可设为 1～9 次，新安装默认 3 次。字段或参数错误保持原样。
- **🔎 分析与趋势** 按会话查看请求大小、Token 用量和错误。可阅读对话、展开工具调用、预览图片、浏览脱敏 JSON，并查看趋势和保护触发情况。
- **🤝 局域网共享**：额度与网络出口独立借入或借出，支持凭据管理、有效期、参考费用上限及每周刷新。
- **🖥️ SSH 连接** 在“设置 → SSH 连接”中点击表头的刷新图标，检测 ChatGPT 中配置的 SSH 服务器。每台服务器可独立接入、断开、重连和设置数据目录。WSL 通过 ChatGPT 的 SSH 连接使用。

容量重试针对报错：`Selected model is at capacity. Please try a different model.`

## 🖼️ 界面预览

界面图由真实前端和虚构示例数据生成。

![请求分析：会话列表、请求记录与大小构成](docs/images/records.zh.webp)

<details>
<summary>📈 趋势分析</summary>

![趋势分析：Token 用量与请求大小变化](docs/images/trends.zh.webp)

</details>

<details>
<summary>🤝 额度与网络共享</summary>

![共享管理：独立管理额度与网络凭据](docs/images/sharing.zh.webp)

</details>

<details>
<summary>⚙️ 上下文、保护与压缩设置</summary>

![设置：上下文、请求大小保护与传输压缩选项](docs/images/settings.zh.webp)

</details>

## 🚀 使用

1. 从 [Releases](https://github.com/qzz1008-glitch/codex-request-optimizer/releases) 下载 `CodexPacketInspector.exe`，双击安装运行，无需 Python。
2. 新安装默认开启请求保护。确认接入 Codex 后，可在设置中调整压缩、保护和图片选项。
3. 按提示重启 Codex 客户端；后续可在设置中检查更新，或运行新版 EXE 升级。

支持中英文切换、托盘驻留和登录后启动，升级保留已有记录与设置。已接入的配置会自动同步，需要重启或处理问题时明确提示。

可在设置中自动检测或手动配置 HTTP/HTTPS 出口代理，并在保存前测试连接。本机、SSH 服务器和共享的详细操作见[使用指南](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/docs/usage.md)。

## 🐧 Linux 服务器版（验证中）

Linux 服务器版正在 EulerOS 3.0 x86_64 上验证，支持中转、压缩、大小保护和请求分析，通过 SSH 隧道访问管理界面。本次公开下载仍提供 Windows EXE；Linux 包需在目标系统构建，详见[构建与使用说明](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/docs/usage.md#linux-服务器版)。

## ⚙️ 实现概览

- **接入与转发**：通过 Codex 标准 provider 配置接入本地 Python 中转，处理后的请求继续发往原有上游。接入时备份相关配置，升级后在后台同步已接入的连接。
- **压缩与保护**：使用 zstd 进行无损传输压缩，按实际上传大小判断是否触发预测保护或超限保护，控制请求体积。
- **图片处理**　中转只处理转发副本，保留本地原图。开启图片压缩后，先使用无损 WebP。若单张图片仍超出上限且已开启有损压缩，再用 libimagequant 减少色数，必要时降低分辨率，最后以无损 WebP 保存。
- **界面与记录**：WebView2 提供桌面界面，SQLite 在本机保存请求记录。认证值不写入采集记录，JSON 浏览与下载使用脱敏副本。开启采集时，处理前后的完整对比图在本机单独保存，随关联记录清理。

## 📄 许可证

本项目是独立第三方工具，项目自身代码采用 **[MIT License](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/LICENSE)**。按 libimagequant 开源许可分发含该库的完整程序时，须遵守 GPLv3 或更高版本。第三方组件许可证见发布文件中的 `THIRD_PARTY_NOTICES.txt`。
