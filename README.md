# Synology QuickSync for Obsidian (`synology-quicksync`)

[![Version](https://img.shields.io/badge/version-1.4.0-blue.svg)](package.json)
[![Author](https://img.shields.io/badge/author-fang-orange.svg)](https://github.com/fangjing2021)
[![Fork](https://img.shields.io/badge/maintained%20by-nidoto-purple.svg)](https://github.com/nidoto/obsidian-synology-sync)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-114%2F114%20passing-brightgreen.svg)](tests/)

A secure, private, zero-deployment 3-way synchronization plugin connecting your Obsidian vault directly to your Synology NAS. Powered by DSM's native File Station Web API and Synology QuickConnect smart relay routing.

[English](#-overview) | [中文说明](#-中文说明)

---

## 🌟 Overview

**Synology QuickSync** enables seamless, encrypted note synchronization between your local Obsidian vault and your Synology NAS without requiring any server-side dependencies or third-party background services.

> **v1.4.0 (this fork)** is built directly on top of the original author's v1.3.9 with **only one addition: two-factor authentication (TOTP) and Synology trusted-device tokens** — the original sync engine is untouched.

### What's New in v1.4.0

- **TOTP (two-factor authentication) support**: if your DSM account has 2FA enabled, enter the current 6-digit code from your authenticator app in settings; login errors 403/404 now give clear hints instead of a raw error code.
- **Trusted device token**: on the first successful TOTP login the plugin automatically registers this device with DSM (`enable_device_token`) and stores the issued `did` locally. Subsequent logins (including automatic session re-authentication) reuse the device token and **no longer require an OTP code**.

### Key Highlights

1. **Zero Server Modification (Zero-Deployment)**:
   - 100% utilizes native Synology DSM **File Station Web API** (`SYNO.API.Auth`, `SYNO.FileStation.List`, `Upload`, `Download`, `Delete`, `CreateFolder`, `CopyMove`).
   - No Docker containers, WebDAV server packages, Node.js services, or custom daemons required on your NAS.
2. **Cross-Platform Compatibility (Desktop & Mobile)**:
   - Built on top of Obsidian's native `requestUrl` networking API, completely bypassing browser CORS restrictions and running flawlessly across macOS, Windows, Linux, iOS, and Android.
3. **Dual-Mode Network Routing (LAN & QuickConnect WAN)**:
   - **Local Area Network (LAN)**: Automatically detects local network IP (`192.168.x.x:5000`) for high-speed, direct gigabit sync.
   - **QuickConnect Relay (WAN)**: When away from home, intelligently queries `Serv.php`, parses region redirects, and routes through Synology's official secure HTTPS relay tunnel (e.g. `https://my-nas.quickconnect.to`).
4. **Safe 3-Way Differential Sync & One-Click Recovery**:
   - Maintains a persistent local baseline index (`syncIndex`) to accurately compute 3-way diffs (uploads, downloads, deletions).
   - Bidirectional file deletions are safely routed through Obsidian's native trash management (`FileManager.trashFile`), preventing deleted files from unexpectedly re-appearing.
   - True conflict resolution: short-circuits identical-byte false conflicts, prevents nested conflict chains, pushes single-layer conflict copies across devices cleanly, and provides **One-click safe recovery** to deduplicate local/NAS conflicts (archiving remote backups into `.syno-recovery-backups/`) and realign baselines without changing remote folders.
5. **Security & Data Integrity**:
   - All credentials and sessions are strictly stored in local `data.json` inside your private vault.
   - Authentication uses encrypted HTTP POST request bodies—never passing passwords via URL query strings.
   - File uploads preserve native file modification timestamps (`mtime`), preventing endless ping-pong sync cycles.
   - Automatically respects and protects dynamic vault configuration folders (`Vault#configDir`).

---

## 🚀 Getting Started

### Installation

#### From Obsidian Community Plugins
1. Open **Obsidian Settings** > **Community plugins**.
2. Search for **Synology QuickSync**.
3. Click **Install**, then **Enable**.

#### Manual Installation
1. Download the latest `main.js` and `manifest.json` from the [Releases](https://github.com/nidoto/obsidian-synology-sync/releases) page.
2. Place them into your vault's plugin directory: `<Vault>/.obsidian/plugins/synology-quicksync/`.
3. Reload Obsidian and enable **Synology QuickSync** in Settings.

### Configuration

Open **Settings > Synology QuickSync Settings**:

- **QuickConnect ID**: Your Synology QuickConnect ID (e.g. `my-nas`) for WAN remote access.
- **LAN Address** *(Optional)*: Your local NAS URL (e.g. `http://192.168.1.100:5000`) for fast local transfers.
- **DSM Account**: DSM user account with read/write permissions to the target folder.
- **DSM Password**: DSM password (stored securely only on your local device).
- **Two-factor code (TOTP)**: 6-digit code from your authenticator app. Only needed until this device is bound as a trusted device.
- **Trusted device**: shown after the first successful TOTP login; afterwards OTP can stay empty.
- **Remote Vault Path**: Target directory on Synology NAS (e.g. `/homes/username/ObsidianVault` or `/Drive/Notes`).
- **Auto-sync on Startup**: Automatically synchronizes your vault when Obsidian starts.
- **Sync Interval**: Periodic background sync timer (e.g. every 5, 15, or 30 minutes).

---

## 🛠️ Development & Building

```bash
# Clone the repository
git clone https://github.com/nidoto/obsidian-synology-sync.git
cd obsidian-synology-sync

# Install dependencies
npm install

# Run unit tests
npm test

# Build production bundle
npm run build
```

---

## 🇨🇳 中文说明

一套专为 Obsidian 用户量身打造的**私有化、全平台兼容、服务端 0 部署**的群晖 NAS 双向同步插件。通过 DSM 原生 File Station Web API 和 QuickConnect 官方中继穿透技术，实现内网极速直连、外网无公网 IP 自动穿透的无缝同步体验。

> **v1.4.0（本分支）** 完全基于原作者 v1.3.9 构建，**唯一增量是：两步验证（TOTP）与群晖受信任设备令牌**，原有同步引擎一行未改。

### ✨ v1.4.0 新增

- **TOTP 两步验证支持**：DSM 账号开启两步验证后，在插件设置中填写身份验证器的 6 位动态口令即可登录；登录失败 403/404 会给出“需要填写/口令失效”的明确中文提示。
- **受信任设备令牌**：首次使用有效口令登录成功后，插件自动通过 `enable_device_token` 向群晖登记本机并保存下发的设备令牌（`did`）。之后的一切登录（包括会话过期自动重登）都直接复用设备令牌，**无需再填动态口令**；设置页会显示“本机已绑定受信任设备”。

### 🌟 核心特性

1. **群晖服务端零改动（Zero-Deployment）**：
   - 100% 依赖 DSM 原生内置的 **File Station Web API**（`SYNO.API.Auth`, `SYNO.FileStation.List`, `Upload`, `Download`, `Delete`, `CreateFolder`, `CopyMove`）。
   - NAS 无需安装 Docker、WebDAV、Node 或第三方常驻后台，系统额外开销为 0。
2. **全平台原生支持（Mac / Windows / iOS / Android）**：
   - 网络传输层统一采用 Obsidian 原生 `requestUrl` 接口，原生规避浏览器 CORS 跨域限制及移动端环境兼容性问题。
3. **局域网与外网 QuickConnect 双模自适应穿透**：
   - **回家局域网直连**：自动探测内网 IP（如 `192.168.1.100:5000`），享受千兆内网高速秒级同步；
   - **外网 QuickConnect 官方中继**：离开局域网自动静默跳过内网，通过 `Serv.php` 跟随区域重定向，自动唤醒群晖官方 HTTPS 中继隧道。
4. **安全 3-Way 双向增量同步与一键安全恢复**：
   - 引入持久化状态快照基准（`lastSyncIndex`），实现真正的三方增量对比；
   - 支持文件双向删除同步（本地删除移入回收站），彻底杜绝已删文件“复活”；
   - 冲突生成前自动核对字节避免冗余，严禁嵌套叠加，并提供 **「一键安全恢复」**：不改远端目录即可自动完成断网保护、本地 `.trash` 与群晖 `.syno-recovery-backups/` 双端冲突去重归档及跨设备纪元协同。
5. **健壮性与安全防护**：
   - **登录鉴权升级**：账号密码采用 `POST` 请求体传输，杜绝凭证泄漏；
   - **上传 `mtime` 保持**：文件上传携带原始修改时间戳，杜绝群晖覆盖时间引发的“乒乓”反向同步；
   - **受控并发传输**：并发池控制（`CONCURRENCY = 3`），大幅加速外网大批量文件同步；
   - **配置路径隔离**：动态识别并安全跳过用户配置目录（`Vault#configDir`）及 `.git/**`。

---

## 📄 License

[MIT License](LICENSE) © 2026 fang
