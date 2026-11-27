<div align="center">

# 图片净化 · Image Purifier

**纯前端浏览器运行 · AI 暗水印清理 · 真机 EXIF 伪装 · iPhone / 安卓 Live 实况图转换**

[![在线体验](https://img.shields.io/badge/在线体验-打开网页版-000000?style=for-the-badge&logo=vercel&logoColor=white)](https://image-purifier.vercel.app)
[![License](https://img.shields.io/badge/License-MIT-blue?style=for-the-badge)](LICENSE)

> 100% 本地浏览器计算，图片永不上传服务器，零隐私泄露风险。

</div>

---

## ✨ 在线直接使用

👉 **网页版入口**：**[点击进入「图片净化」在线工作台](https://image-purifier.vercel.app)**

> 首次生成 Live 实况视频时，浏览器会自动按需加载一次 `FFmpeg.wasm` 视频编码内核（约 28 MB），加载后全程离线本地渲染。

---

## 🚀 核心功能

### 1. AI 痕迹体检（处理前后对比）
- 自动扫描图片中的 **C2PA / AIGC 数字内容凭证**。
- 识别 Midjourney、Stable Diffusion、ComfyUI、即梦、豆包、Flux、Google SynthID 等常见 AI 元数据与 PNG 文本块。
- 检测缺失真机 EXIF 与典型 AI 模型默认分辨率（如 `1024×1024`），并给出处理前 → 处理后的风险评分变化。

### 2. AI 去暗水印 + 真机 EXIF 伪装
- **彻底剥离原始元数据**：清除 C2PA / XMP / IPTC / PNG `tEXt`、`iTXt` 块。
- **多维度暗水印打散**：微几何旋转与边缘裁切 + 高质量重采样 + 像素级微影调扰动 + 自然感光噪点 + 二次 DCT 重编码。
- **三档强度可选**：轻度无损 / 标准推荐 / 强力抗检。
- **真实手机 EXIF 写入**：支持模拟 **iPhone 16 Pro / 15 Pro / 14 Pro** 完整相机拍摄参数（镜头型号、焦距、光圈、快门、ISO、拍摄时间）。

### 3. 一键转 Live 实况图（双平台兼容）
- **苹果 Live Photo（小红书 / 微博推荐）**：导出标准配对的 `*_Live.JPG`（内嵌 Apple MakerNote `0x0011` 共享 UUID）+ `*_Live.MOV`（H.264 + `com.apple.quicktime.content.identifier`）。
- **安卓 / 鸿蒙动态照片（Motion Photo）**：导出单文件 `*_Motion.jpg`（内嵌 Google `GCamera:MotionPhoto` + `MicroVideo` XMP 与 MP4 视频流）。
- **6 种实况运镜 + 自定义时长**：微呼吸、手持微晃、缓慢推镜、缓慢拉远、微平移、纯静态（1.5s–4.0s 可调），支持实时预览与批量 ZIP 打包下载。

---

## 📱 如何导入手机并发布为实况封面？

### iPhone（推荐）
1. 在网页处理完成后，下载配对的 `xxx_Live.JPG` 和 `xxx_Live.MOV`（或下载 `.ZIP` 解压）。
2. 在 Mac 上同时选中这两个文件，右键 → **共享 → 隔空投送 (AirDrop)** 到 iPhone。
3. iPhone 会自动在「照片」App 中将两者合成为一张带 **`LIVE`** 标识的实况照片，发布小红书/微博时直接选用即可。

> ⚠️ 请勿通过微信发送给手机（微信会压缩并破坏实况关联），请使用 **AirDrop** 或 **Mac 照片 App（iCloud 同步）**。

### 安卓 / 鸿蒙
1. 目标格式选择 **安卓 / 鸿蒙** 或 **两者都要**。
2. 将单文件 `xxx_Motion.jpg` 原图传至手机相册即可识别为动态照片。

---

## 🛠️ 本地运行 & 自行部署

### 一键部署到 Vercel（免费、零后端）
本项目已内置 [vercel.json](vercel.json)（`outputDirectory: "web"`），Fork 本仓库后在 Vercel 导入并直接点击 **Deploy** 即可上线。

### macOS 本地原生高速版
macOS 用户可直接双击运行 [start.command](start.command)（使用 macOS 原生 Swift `CoreGraphics` + `AVFoundation` 硬件加速引擎，导出实况视频仅需 1 秒）：

```bash
chmod +x start.command
./start.command
```

默认访问地址：`http://127.0.0.1:8789`

---

## 📄 开源协议

MIT License
