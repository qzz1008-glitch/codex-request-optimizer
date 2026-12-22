# ⚡ Codex Request Optimizer

[简体中文](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/README.md) · **English**

A local request analysis and optimization tool for Codex on Windows x64 (64-bit). Reduce upload sizes through compression and fit more conversation context within the same request size limit.

**[⬇️ Download](https://github.com/qzz1008-glitch/codex-request-optimizer/releases)** · **[📖 Usage guide](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/docs/usage.md)**

## ✨ Features

- **🗜️ Lossless compression**: reduce upload sizes for conversations, image generation, and image editing while retaining their content. Choose automatic compression or a manual level.
- **🛡️ Size protection**: control request size with a configurable limit. Predictive protection triggers context compaction early; overflow protection condenses history before forwarding.
- **🧠 Context settings**: adjust the context window and automatic compaction threshold, or restore model defaults.
- **🖼️ Direct image uploads** send chat attachments and native `view_image` results as WebP by default, targeting 50 KB per image. You can choose the WebP level, adjust the per-image size limit, use lossless compression only, or turn off image compression. With both image compression and size protection enabled, if images still take up too much space after context compaction, the optimizer saves older images on the device running the session so `view_image` can open them on demand.
- **🔁 Capacity retries**: let Codex wait and retry automatically when a model is at capacity. Set the retry count and delay.
- **🔁 Request error retries**: the relay can retry a generic 400 containing only `Bad Request`. Set the limit from one to nine additional attempts, with a default of three on new installations. Field and parameter errors pass through unchanged.
- **🔎 Analysis and trends** Inspect request sizes, token usage, and errors by session. Read conversations, expand tool calls, preview images, browse redacted JSON, and see trends and protection events.
- **🤝 LAN sharing**: lend or borrow Codex quota and network exits independently. Manage credentials, expiry, reference spending limits, and weekly resets.
- **🖥️ SSH connections** In **Settings → SSH connections**, select the refresh icon in the table header to check the SSH servers configured in ChatGPT. Connect, disconnect, reconnect, or set the data folder for each server independently. To use WSL, configure it as an SSH connection in ChatGPT.

Capacity retries handle: `Selected model is at capacity. Please try a different model.`

## 🖼️ Interface previews

These previews use the real frontend with fictional sample data.

![Request analysis: sessions, request records, and size breakdown](images/records.en.webp)

<details>
<summary>📈 Trend analysis</summary>

![Trend analysis: token usage and request size over time](images/trends.en.webp)

</details>

<details>
<summary>🤝 Quota and network sharing</summary>

![Sharing management: independent quota and network credentials](images/sharing.en.webp)

</details>

<details>
<summary>⚙️ Context, protection, and compression settings</summary>

![Settings: context, request size protection, and transfer compression](images/settings.en.webp)

</details>

## 🚀 Usage

1. Download `CodexPacketInspector.exe` from [Releases](https://github.com/qzz1008-glitch/codex-request-optimizer/releases) and run it to install. No Python setup is needed.
2. Request protection is enabled on new installations. Confirm the Codex connection and adjust compression, protection, and image options in Settings.
3. Restart your Codex client when prompted. Later, check for updates in Settings or run a newer EXE to upgrade.

Includes Chinese/English language switching, tray operation, and start on login. Upgrades preserve records and settings, automatically synchronize existing connections, and clearly prompt when a restart or attention is needed.

Automatically detect an outbound proxy or configure an HTTP/HTTPS address in Settings, and test connectivity before saving. See the [usage guide](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/docs/usage.md) for local, SSH server, and sharing instructions.

## 🐧 Linux server build (under validation)

The Linux server build is under validation on EulerOS 3.0 x86_64. It supports forwarding, compression, size protection, and request analysis, with management access through an SSH tunnel. Public downloads in this release remain Windows EXEs. Build Linux packages on the target system; see the [build and usage instructions](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/docs/usage.md#linux-服务器版).

## ⚙️ Implementation overview

- **Connection and forwarding**: Codex's standard provider configuration routes requests through a local Python relay. Processed requests continue to the original upstream service. The optimizer backs up settings when connecting and syncs active connections in the background after an upgrade.
- **Compression and protection**: zstd provides lossless transport compression. Actual upload size determines whether predictive or overflow protection is triggered to control request size.
- **Image processing** applies only to the forwarded copy. Local originals stay intact. When image compression is on, the relay tries lossless WebP first. If the result exceeds the per-image limit and lossy compression is enabled, it reduces the palette with libimagequant, resizing only when needed, and saves the result as lossless WebP.
- **Interface and records**: WebView2 provides the desktop interface, while SQLite stores request records locally. Captured records omit authentication values. JSON views and downloads use redacted copies. When capture is on, the app saves full before-and-after images separately on this device and removes them after the last linked record is deleted.

## 📄 License

This is an independent third-party tool. Its own source code is released under the **[MIT License](https://github.com/qzz1008-glitch/codex-request-optimizer/blob/main/LICENSE)**. Distribution of the combined executable under libimagequant’s open-source license requires compliance with GPLv3 or later. Third-party component licenses are included in `THIRD_PARTY_NOTICES.txt` with the release.
