# HavenX for Windows

Windows 桌面版复刻，源自 Android 项目 [HavenX](https://github.com/hension-code/HavenX)（派生自 [GlassOnTin/Haven](https://github.com/GlassOnTin/Haven)，GPLv3 协议）。

## 核心特性

- **连接管理（Connections）**：支持 SSH、Mosh、Eternal Terminal (ET)、SMB、VNC、RDP 连接配置、颜色标签、ProxyJump 多跳跳板机（`-J`）树状视图、连接排序、**一键导入本机 `~/.ssh/config`**、局域网设备扫描发现（SSH / SMB / VNC / RDP）、本地/远程端口转发（`-L`/`-R`）、主机密钥 TOFU 指纹校验与变更警告、一键部署公钥（Deploy Key）。
- **多标签终端（Terminal）**：基于 `xterm.js` 的 VT100/xterm 仿真器，支持 **标准 SSH**、纯 TypeScript **Mosh** 与 **Eternal Terminal (ET)**，支持**左右并排分屏对比**、右键上下文菜单、自动指数退避重连、预设指令（Snippets）、终端日志导出、搜索与 OSC 52 / 8 / 9 / 777 扩展支持。
- **远程桌面（Desktop）**：
  - **VNC**：内置 `@novnc/novnc` 画布渲染（支持直连及 SSH 自动隧道转发、缩放/原始比例、全屏、发送 `Ctrl+Alt+Del`、剪贴板同步）。
  - **RDP**：内置基于 IronRDP (WASM) + 本地 RDCleanPath 代理的应用内嵌多标签渲染（支持 H.264 硬件解码、动态分辨率自适应、远程音频播放、**类原生 `mstsc` 双向剪贴板文字/图片/文件及文件夹直接 `Ctrl+C`/`Ctrl+V` 复制粘贴**（支持自定义自动同步大小阈值与拖拽上传）、**Windows 独占键盘系统快捷键捕获**（`Win+*`、`Alt+Tab` 等）、SSH 自动隧道转发、凭据自动加密记住与多级 TLS 兼容回退）；同时保留一键切出 Windows 原生 `mstsc.exe` 免密全屏，并在关闭外部窗口后自动无缝重连回应用内嵌画布。
- **统一文件管理与独立桌面预览（Files：SFTP & SMB）**：支持 SFTP 与 SMB（含 SMB over SSH 隧道）多服务器浏览、路径直达输入框、当前目录文件名实时过滤、面包屑与目录收藏夹、拖拽上传、实时传输队列与历史记录；内置**远程文本编辑器**，图片与音视频支持**脱离主程序的独立桌面预览窗口**（支持窗口置顶、原生全屏、倍速下拉、画中画、滚轮缩放拖拽旋转与同目录列表切换）。
- **桌面常驻与安全审计（Tray & Settings）**：支持 **Windows 系统托盘常驻**、**严格单实例秒唤醒**、连接审计日志、DPAPI 本地加密存储、主密码应用锁及与 Android 版 HavenX 字节级兼容的 `HAVEN_BACKUP_V1` 加密备份互导。
- **SSH 密钥管理（Keys）**：本地生成 Ed25519 / RSA (2048/4096) / ECDSA (P-256/P-384) 密钥对，导入 PEM/OpenSSH 私钥，一键复制公钥与部署到主机。
- **安全与跨端备份（Settings）**：敏感凭据采用 Windows DPAPI（`safeStorage`）本地加密存储、可选主密码应用锁、零遥测；**字节级兼容 Android 版 HavenX 的 `HAVEN_BACKUP_V1` 加密备份格式**，支持手机 ↔ 电脑配置与密钥双向互导。

## 开发与构建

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

# 打包 Windows 安装包与便携版 (.exe)
pnpm package:win
```

## 开源协议

[GPL-3.0](LICENSE)
