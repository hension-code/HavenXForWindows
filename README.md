<p align="center">
  <img src="build/icon.png" width="76" alt="HavenX for Windows icon" />
</p>

<h1 align="center">HavenX for Windows</h1>

<p align="center">
  免费开源的 Windows 终端、文件与远程桌面客户端 — 支持 SSH、Mosh、ET、SFTP/SMB、VNC 与 RDP
</p>

<p align="center">
  <a href="https://github.com/hension-code/HavenXForWindows/releases/latest"><img src="https://img.shields.io/github/v/release/hension-code/HavenXForWindows?style=flat-square&label=Windows" alt="Release" /></a>
  <a href="https://github.com/hension-code/HavenXForWindows/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/hension-code/HavenXForWindows/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/hension-code/HavenXForWindows?style=flat-square" alt="License" /></a>
  <a href="https://github.com/hension-code/HavenX"><img src="https://img.shields.io/badge/Android%20移动端-HavenX-10b981?style=flat-square" alt="HavenX for Android" /></a>
</p>

> [!TIP]
> **配套移动端**：本项目复刻自 Android 客户端 👉 **[HavenX for Android](https://github.com/hension-code/HavenX)**（派生自 [GlassOnTin/Haven](https://github.com/GlassOnTin/Haven)，GPLv3 协议），两端共享 `HAVEN_BACKUP_V1` 加密备份格式，支持手机与电脑配置、密钥无缝双向互导。

## 核心特性

- **连接管理（Connections）**：支持 SSH、Mosh、Eternal Terminal (ET)、SMB、VNC、RDP 连接配置、颜色标签、ProxyJump 多跳跳板机（`-J`）树状视图、拖拽排序、**一键导入本机 `~/.ssh/config`**、局域网设备扫描发现（SSH / SMB / VNC / RDP）、本地/远程端口转发（`-L`/`-R`）、主机密钥 TOFU 指纹校验与变更警告、一键部署公钥（Deploy Key）。
- **多标签终端（Terminal）**：基于 `xterm.js` + WebGL 加速的 VT100/xterm 仿真器，支持 **标准 SSH（TCP_NODELAY）**、纯 TypeScript **Mosh** 与 **Eternal Terminal (ET)**，内置**高延迟智能本地预测回显与实时 RTT 监测**、左右并排分屏对比、右键上下文菜单、自动指数退避重连、预设指令（Snippets）、终端日志导出、搜索与 OSC 52 / 8 / 9 / 777 扩展。
- **远程桌面（Desktop）**：
  - **VNC**：内置 `@novnc/novnc` 画布渲染（支持直连及 SSH 自动隧道转发、缩放/原始比例、全屏、发送 `Ctrl+Alt+Del`、剪贴板同步）。
  - **RDP**：内置基于 IronRDP (WASM) + 本地 RDCleanPath 代理的应用内嵌多标签渲染（支持 H.264 硬件解码、动态分辨率自适应、远程音频播放、**类原生 `mstsc` 双向剪贴板文字/图片/文件及文件夹直接 `Ctrl+C`/`Ctrl+V` 复制粘贴**（支持自定义自动同步大小阈值与拖拽上传）、**Windows 独占键盘系统快捷键捕获**（`Win+*`、`Alt+Tab` 等）、SSH 自动隧道转发、凭据自动加密记住与多级 TLS 兼容回退）；同时保留一键切出 Windows 原生 `mstsc.exe` 免密全屏，并在关闭外部窗口后自动无缝重连回应用内嵌画布。
- **统一文件管理与独立桌面预览（Files：SFTP & SMB）**：支持 SFTP 与 SMB（含 SMB over SSH 隧道）多服务器浏览、路径直达输入框、当前目录文件名实时过滤、面包屑与目录收藏夹、拖拽上传、实时传输队列与历史记录；内置**远程文本编辑器**，图片与音视频支持**脱离主程序的独立桌面预览窗口**（支持窗口置顶、原生全屏、倍速下拉、画中画、滚轮缩放拖拽旋转与同目录列表切换）。
- **SSH 密钥管理（Keys）**：本地生成 Ed25519 / RSA (2048/4096) / ECDSA (P-256/P-384) 密钥对，导入 PEM/OpenSSH 私钥，一键复制公钥与部署到主机。
- **桌面常驻、安全与跨端备份（Tray & Settings）**：支持系统托盘常驻、严格单实例秒唤醒、连接审计日志、Windows DPAPI 本地加密存储、**自动锁定（支持 Windows Hello 生物识别 / PIN / 开机密码与独立主密码双模式，覆盖启动锁定、空闲超时、电脑锁屏/休眠及手动上锁）**、零遥测，并与 **[HavenX for Android](https://github.com/hension-code/HavenX)** 字节级兼容 `HAVEN_BACKUP_V1` 加密备份互导。

## 下载与构建

- **直接安装**：前往 [GitHub Releases](https://github.com/hension-code/HavenXForWindows/releases/latest) 下载 Windows 安装包（`.exe`）。
- **Android 移动端**：前往 [HavenX](https://github.com/hension-code/HavenX/releases/latest) 获取签名 APK。

```powershell
# 安装依赖
pnpm install

# 启动开发环境
pnpm dev

# 类型检查与单元测试
pnpm typecheck
pnpm test

# 构建生产代码
pnpm build

# 打包 Windows 安装包 (.exe)
pnpm package:win
```

## 开源协议

[GPL-3.0](LICENSE)
