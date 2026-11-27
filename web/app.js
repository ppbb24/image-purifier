import {
  MAX_FILE_SIZE_MB,
  MAX_QUEUE_SIZE,
  hasWebCodecsSupport,
  inspectImageBlob,
  cleanImageInBrowser,
  encodeLiveVideoInBrowser,
  createAndroidMotionPhotoBytes,
  createZipBlob,
} from "./engine-browser.js";
import { renderQRCodeSVG } from "./qrcode.js";

const state = {
  runtime: "browser", // "browser" (Vercel/Cloudflare static) | "local" (Mac server.py)
  lanIp: null,
  serverPort: null,
  items: [], // { id, filename, stem, file, previewUrl, inspect, status, statusText, result, error, objectUrls[] }
  activeId: null,
  mode: "clean_and_live",
  strength: "standard",
  simulateCamera: true,
  cameraProfile: "iphone16pro",
  liveFormat: "apple",
  motion: "subtle_breath",
  duration: 2.5,
  previewTab: "live",
  animFrame: null,
  isAnimating: false,
  theme: localStorage.getItem("ui-theme") || "dark",
};

const STRENGTH_DESC = {
  light: "剥离全部元数据 + 0.4% 微裁切 + 极轻感光噪点，几乎无画质损失。",
  standard: "微几何旋转裁切 + 感光噪点 + 二次 DCT 重编码，肉眼几乎无损且有效打散暗水印。",
  strong: "加大微裁切/旋转 + 重采样 + 强效频域打散，适合强暗水印或高风控平台。",
  realistic: "模拟真实手机物理成像：Bayer RGGB 传感器重建 + 镜头微色差/暗角 + 亮度相关 CMOS 噪点 + iPhone ISP 锐化，专为对抗 AI 视觉检测器优化（带轻微实拍质感）。",
};

const FORMAT_DESC = {
  apple: "无 Mac 只下 .MOV 用 intoLive / 剪映 5 秒转实况；有 Mac 点「一键下载」后，把 .JPG 和 .MOV 一起拖进 Mac「照片」App 自动合成实况。",
  android: "生成单文件动态照片 _Motion.jpg（含 Google MotionPhoto + MicroVideo XMP 与 MP4），适配小米/华为/OPPO/vivo/三星。",
  both: "同时导出苹果配对 (.JPG + .MOV) 与安卓/鸿蒙单文件 (_Motion.jpg)，一键打包下载。",
};

const $ = (id) => document.getElementById(id);

// Elements
const runtimeBadge = $("runtimeBadge");
const dropzone = $("dropzone");
const fileInput = $("fileInput");
const queueList = $("queueList");
const queueCount = $("queueCount");
const btnAddMore = $("btnAddMore");
const btnClearAll = $("btnClearAll");
const btnBatchProcess = $("btnBatchProcess");
const btnBatchZip = $("btnBatchZip");
const btnProcessCurrent = $("btnProcessCurrent");
const studioGrid = $("studioGrid");
const stagePanel = $("stagePanel");
const activeStage = $("activeStage");
const previewImg = $("previewImg");
const previewVideo = $("previewVideo");
const livePill = $("livePill");
const btnPlayPreview = $("btnPlayPreview");
const tabLivePreview = $("tabLivePreview");
const tabVideoPreview = $("tabVideoPreview");
const stageToolbar = $("stageToolbar");
const stageDimensions = $("stageDimensions");
const aiScoreStrip = $("aiScoreStrip");
const riskBadgeWrap = $("riskBadgeWrap");
const findingsList = $("findingsList");
const metaGrid = $("metaGrid");
const outputCard = $("outputCard");
const outputStatus = $("outputStatus");
const outputEmpty = $("outputEmpty");
const outputReady = $("outputReady");
const cleanedSteps = $("cleanedSteps");
const downloadButtons = $("downloadButtons");
const liveSaveTip = $("liveSaveTip");
const btnImportPhotos = $("btnImportPhotos");
const btnRevealFinder = $("btnRevealFinder");
const btnQRTransfer = $("btnQRTransfer");
const cleanSection = $("cleanSection");
const liveSection = $("liveSection");
const btnSimulateCamera = $("btnSimulateCamera");
const selCameraProfile = $("selCameraProfile");
const rngDuration = $("rngDuration");
const durationVal = $("durationVal");
const guideModal = $("guideModal");
const qrModal = $("qrModal");
const qrBox = $("qrBox");
const qrHint = $("qrHint");
const qrUrlText = $("qrUrlText");
const btnCopyQRUrl = $("btnCopyQRUrl");
const toastEl = $("toast");
const btnTheme = $("btnTheme");
const iconSun = $("iconSun");
const iconMoon = $("iconMoon");

// =========================================================================
// Detect Runtime (Static Pure-Browser vs Local Native Server)
// =========================================================================
async function detectRuntime() {
  const forceBrowser = new URLSearchParams(location.search).get("mode") === "browser";
  if (forceBrowser) {
    setBrowserMode();
    return;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    const resp = await fetch("/api/health", { signal: ctrl.signal });
    clearTimeout(timer);
    if (resp.ok) {
      const data = await resp.json();
      if (data.ok && data.engine) {
        state.runtime = "local";
        state.lanIp = data.lanIp || null;
        state.serverPort = data.port || location.port || "8789";
        if (runtimeBadge) runtimeBadge.textContent = "LOCAL ENGINE";
        const isLocalhost = ["127.0.0.1", "localhost"].includes(location.hostname);
        btnImportPhotos.style.display = isLocalhost ? "inline-flex" : "none";
        btnRevealFinder.style.display = isLocalhost ? "inline-flex" : "none";
        return;
      }
    }
  } catch {
    // Expected on static hosts (Vercel / Cloudflare Pages)
  }
  setBrowserMode();
}

function setBrowserMode() {
  state.runtime = "browser";
  if (runtimeBadge) runtimeBadge.textContent = hasWebCodecsSupport() ? "BROWSER · WEBCODECS" : "BROWSER · WASM";
  btnImportPhotos.style.display = "none";
  btnRevealFinder.style.display = "none";
  const pNote = document.querySelector(".privacy-note");
  if (pNote) pNote.textContent = "100% 本地浏览器计算 · 图片不上传云端";
}

// =========================================================================
// UI SDK Style Behavior Primitives (roving focus, data-state, WAI-ARIA)
// =========================================================================
function createRovingGroup(containerId, onChange) {
  const el = $(containerId);
  const getItems = () => Array.from(el.querySelectorAll("[data-value]"));

  const selectItem = (target) => {
    const items = getItems();
    items.forEach((b) => {
      const active = b === target;
      b.dataset.state = active ? "active" : "inactive";
      b.setAttribute("aria-checked", active ? "true" : "false");
      b.setAttribute("tabindex", active ? "0" : "-1");
    });
    onChange(target.dataset.value);
  };

  getItems().forEach((b) => {
    b.setAttribute("tabindex", b.dataset.state === "active" ? "0" : "-1");
  });

  el.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-value]");
    if (btn) selectItem(btn);
  });

  el.addEventListener("keydown", (e) => {
    const items = getItems();
    const idx = items.indexOf(document.activeElement);
    if (idx === -1) return;
    let next = idx;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % items.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else return;
    e.preventDefault();
    items[next].focus();
    selectItem(items[next]);
  });
}

// Theme Toggle
function applyTheme(theme) {
  state.theme = theme;
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("ui-theme", theme);
  iconSun.style.display = theme === "dark" ? "block" : "none";
  iconMoon.style.display = theme === "light" ? "block" : "none";
}
applyTheme(state.theme);
btnTheme.addEventListener("click", () => {
  applyTheme(state.theme === "dark" ? "light" : "dark");
});

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.dataset.state = "open";
  clearTimeout(toastEl._timer);
  toastEl._timer = setTimeout(() => {
    toastEl.dataset.state = "closed";
  }, 3000);
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeStem(filename) {
  const stem = filename.replace(/\.[^.]+$/, "");
  return stem.replace(/[^\w\u4e00-\u9fff-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "image";
}

function generateUUID() {
  if (crypto?.randomUUID) return crypto.randomUUID().toUpperCase();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx"
    .replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    })
    .toUpperCase();
}

function riskBadgeHTML(inspect, prefix = "") {
  if (!inspect) return "";
  const lvl = inspect.riskLevel;
  const score = inspect.riskScore;
  const label = lvl === "high" ? "高风险" : lvl === "medium" ? "中风险" : "安全";
  return `<span class="mini-badge badge-${lvl} mono">${prefix}${label} ${score}</span>`;
}

function getActiveItem() {
  return state.items.find((x) => x.id === state.activeId) || null;
}

function revokeItemUrls(item, includePreview = true) {
  if (!item) return;
  if (includePreview && item.previewUrl?.startsWith("blob:")) {
    URL.revokeObjectURL(item.previewUrl);
  }
  if (item.objectUrls?.length) {
    for (const u of item.objectUrls) URL.revokeObjectURL(u);
    item.objectUrls = [];
  }
}

// Upload handlers
dropzone.addEventListener("click", () => fileInput.click());
if (btnAddMore) btnAddMore.addEventListener("click", () => fileInput.click());
dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});
dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.dataset.state = "dragover";
});
dropzone.addEventListener("dragleave", () => delete dropzone.dataset.state);
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  delete dropzone.dataset.state;
  if (e.dataTransfer.files?.length) handleFiles(e.dataTransfer.files);
});
fileInput.addEventListener("change", (e) => {
  if (e.target.files?.length) handleFiles(e.target.files);
  fileInput.value = "";
});

async function handleFiles(fileList) {
  const files = Array.from(fileList).filter(
    (f) => f.type.startsWith("image/") || /\.(heic|heif|png|jpe?g|webp)$/i.test(f.name)
  );
  if (!files.length) {
    showToast("请上传有效的图片文件");
    return;
  }
  if (state.items.length + files.length > MAX_QUEUE_SIZE) {
    showToast(`单次队列最多支持 ${MAX_QUEUE_SIZE} 张图片`);
  }
  const allowed = files.slice(0, Math.max(0, MAX_QUEUE_SIZE - state.items.length));
  if (!allowed.length) return;

  showToast(`正在检测 ${allowed.length} 张图片...`);
  for (const file of allowed) {
    if (file.size > MAX_FILE_SIZE_MB * 1024 * 1024) {
      showToast(`${file.name} 超过 ${MAX_FILE_SIZE_MB} MB 限制，已跳过`);
      continue;
    }
    try {
      if (state.runtime === "local") {
        const res = await fetch(`/api/upload?filename=${encodeURIComponent(file.name)}`, {
          method: "POST",
          headers: { "Content-Type": file.type || "application/octet-stream" },
          body: file,
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || file.name);
        const item = {
          id: data.id,
          filename: data.filename,
          stem: sanitizeStem(data.filename),
          file,
          previewUrl: data.previewUrl,
          inspect: data.inspect,
          status: "idle",
          statusText: "",
          result: null,
          error: null,
          objectUrls: [],
        };
        state.items.push(item);
        if (!state.activeId) state.activeId = item.id;
      } else {
        const inspect = await inspectImageBlob(file, file.name);
        const previewUrl = URL.createObjectURL(file);
        const item = {
          id: generateUUID().slice(0, 12),
          filename: file.name,
          stem: sanitizeStem(file.name),
          file,
          previewUrl,
          inspect,
          status: "idle",
          statusText: "",
          result: null,
          error: null,
          objectUrls: [],
        };
        state.items.push(item);
        if (!state.activeId) state.activeId = item.id;
      }
    } catch (err) {
      showToast(`读取失败: ${err.message}`);
    }
  }
  renderAll();
}

// Bind Roving Groups
createRovingGroup("modeGroup", (val) => {
  state.mode = val;
  cleanSection.style.display = val === "live_only" ? "none" : "";
  liveSection.style.display = val === "clean_only" ? "none" : "";
  livePill.style.display = val === "clean_only" ? "none" : "inline-flex";
  btnPlayPreview.style.display = val === "clean_only" ? "none" : "inline-flex";
  renderAll();
});

createRovingGroup("strengthGroup", (val) => {
  state.strength = val;
  $("strengthDesc").textContent = STRENGTH_DESC[val];
});

createRovingGroup("liveFormatGroup", (val) => {
  state.liveFormat = val;
  const fd = $("formatDesc");
  if (fd) fd.textContent = FORMAT_DESC[val];
});

createRovingGroup("motionGroup", (val) => {
  state.motion = val;
  if (getActiveItem() && state.previewTab === "live") {
    playLiveSimulation();
  }
});

btnSimulateCamera.addEventListener("click", () => {
  state.simulateCamera = !state.simulateCamera;
  btnSimulateCamera.dataset.state = state.simulateCamera ? "checked" : "unchecked";
  btnSimulateCamera.setAttribute("aria-checked", state.simulateCamera ? "true" : "false");
  selCameraProfile.disabled = !state.simulateCamera;
});

selCameraProfile.addEventListener("change", () => {
  state.cameraProfile = selCameraProfile.value;
});

rngDuration.addEventListener("input", () => {
  state.duration = parseFloat(rngDuration.value);
  durationVal.textContent = `${state.duration.toFixed(1)}s`;
});

// Live Preview Simulation
const PLAY_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg><span>预览动效</span>`;
const STOP_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="1"></rect></svg><span>停止预览</span>`;

function stopLiveSimulation() {
  if (state.animFrame) {
    cancelAnimationFrame(state.animFrame);
    state.animFrame = null;
  }
  state.isAnimating = false;
  previewImg.style.transform = "none";
  btnPlayPreview.innerHTML = PLAY_SVG;
}

function playLiveSimulation() {
  stopLiveSimulation();
  if (state.mode === "clean_only") return;
  state.isAnimating = true;
  btnPlayPreview.innerHTML = STOP_SVG;
  const start = performance.now();
  const durMs = state.duration * 1000;

  function tick(now) {
    if (!state.isAnimating) return;
    const elapsed = now - start;
    const t = Math.min(1, elapsed / durMs);
    const ease = 0.5 - 0.5 * Math.cos(t * Math.PI);

    let zoom = 1.0;
    let ox = 0;
    let oy = 0;

    switch (state.motion) {
      case "zoom_in":
        zoom = 1.0 + 0.065 * ease;
        break;
      case "zoom_out":
        zoom = 1.065 - 0.065 * ease;
        break;
      case "pan_lr":
        zoom = 1.06;
        ox = (ease - 0.5) * 4.5;
        break;
      case "handheld":
        zoom = 1.028 + 0.006 * Math.sin(t * Math.PI * 2);
        ox = Math.sin(t * Math.PI * 2) * 0.7 + Math.cos(t * Math.PI * 3) * 0.3;
        oy = Math.cos(t * Math.PI * 2) * 0.6 + Math.sin(t * Math.PI * 4) * 0.2;
        break;
      case "static":
        zoom = 1.0;
        break;
      default:
        zoom = 1.0 + 0.018 * Math.sin(t * Math.PI);
        break;
    }

    previewImg.style.transform = `translate(${ox}%, ${oy}%) scale(${zoom})`;
    if (t < 1) {
      state.animFrame = requestAnimationFrame(tick);
    } else {
      stopLiveSimulation();
    }
  }
  state.animFrame = requestAnimationFrame(tick);
}

btnPlayPreview.addEventListener("click", () => {
  if (state.isAnimating) stopLiveSimulation();
  else playLiveSimulation();
});

if (tabLivePreview) {
  tabLivePreview.addEventListener("click", () => {
    state.previewTab = "live";
    renderStage();
  });
}

if (tabVideoPreview) {
  tabVideoPreview.addEventListener("click", () => {
    state.previewTab = "video";
    stopLiveSimulation();
    renderStage();
  });
}

// =========================================================================
// Processing (Pure-Browser WASM or Local Native Server)
// =========================================================================
async function processInBrowser(item) {
  revokeItemUrls(item, false);
  const updateProgress = (msg) => {
    item.statusText = msg;
    if (item.id === state.activeId) renderStage();
  };

  const wantLive = state.mode !== "clean_only";
  const wantApple = wantLive && (state.liveFormat === "apple" || state.liveFormat === "both");
  const wantAndroid = wantLive && (state.liveFormat === "android" || state.liveFormat === "both");
  const assetUUID = wantApple ? generateUUID() : null;

  updateProgress("正在执行去暗水印与真机 EXIF 重构...");
  const cleanRes = await cleanImageInBrowser(item.file, {
    strength: state.mode === "live_only" ? "light" : state.strength,
    simulateCamera: state.simulateCamera,
    cameraProfile: state.simulateCamera ? state.cameraProfile : "none",
    jpegQuality: 0.93,
    contentIdentifier: assetUUID,
  });

  const outFiles = [];
  const rawEntries = [];
  const makeOutputFile = (kind, filename, bytes, mime) => {
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    item.objectUrls.push(url);
    let playUrl = url;
    if (kind === "live_mov") {
      playUrl = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
      item.objectUrls.push(playUrl);
    }
    rawEntries.push({ filename, bytes });
    outFiles.push({
      kind,
      filename,
      size: bytes.length,
      url: playUrl,
      downloadUrl: url,
      bytes,
    });
  };

  const forceWasm = new URLSearchParams(location.search).get("encoder") === "wasm";
  const targetFps = !forceWasm && hasWebCodecsSupport() ? 30 : 24;

  if (!wantLive) {
    makeOutputFile("clean_jpg", `${item.stem}_clean.jpg`, cleanRes.bytes, "image/jpeg");
  } else {
    if (wantApple) {
      makeOutputFile("live_jpg", `${item.stem}_Live.JPG`, cleanRes.bytes, "image/jpeg");
      const movBytes = await encodeLiveVideoInBrowser(
        cleanRes.blob,
        {
          fileType: "mov",
          motion: state.motion,
          duration: state.duration,
          fps: targetFps,
          contentIdentifier: assetUUID,
          forceWasm,
        },
        updateProgress
      );
      makeOutputFile("live_mov", `${item.stem}_Live.MOV`, movBytes, "video/quicktime");
    }
    if (wantAndroid) {
      const mp4Bytes = await encodeLiveVideoInBrowser(
        cleanRes.blob,
        {
          fileType: "mp4",
          motion: state.motion,
          duration: state.duration,
          fps: targetFps,
          contentIdentifier: null,
          forceWasm,
        },
        updateProgress
      );
      const motionBytes = createAndroidMotionPhotoBytes(cleanRes.bytes, mp4Bytes);
      makeOutputFile("motion_jpg", `${item.stem}_Motion.jpg`, motionBytes, "image/jpeg");
    }
  }

  let zipUrl = null;
  if (rawEntries.length > 1) {
    const zipBlob = createZipBlob(rawEntries);
    zipUrl = URL.createObjectURL(zipBlob);
    item.objectUrls.push(zipUrl);
  }

  const afterInspect = await inspectImageBlob(cleanRes.blob, `${item.stem}.jpg`);

  return {
    success: true,
    jobId: generateUUID().slice(0, 12),
    mode: state.mode,
    width: cleanRes.width,
    height: cleanRes.height,
    contentIdentifier: assetUUID,
    cleanedSummary: cleanRes.summary,
    afterInspect,
    files: outFiles,
    zipUrl,
    zipFilename: `${item.stem}_LivePhoto.zip`,
  };
}

async function processItem(item) {
  if (!item) return;
  item.status = "processing";
  item.statusText = "正在处理...";
  item.error = null;
  renderQueue();
  if (item.id === state.activeId) renderStage();

  try {
    if (state.runtime === "local") {
      const res = await fetch("/api/process", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: item.id,
          mode: state.mode,
          cleanOptions: {
            strength: state.strength,
            simulateCamera: state.simulateCamera,
            cameraProfile: state.simulateCamera ? state.cameraProfile : "none",
            jpegQuality: 0.93,
          },
          liveOptions: {
            format: state.liveFormat,
            motion: state.motion,
            duration: state.duration,
            fps: 30,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "处理失败");
      item.result = data;
    } else {
      item.result = await processInBrowser(item);
    }
    item.status = "done";
    item.statusText = "";
    showToast(`处理完成: ${item.filename}`);
  } catch (err) {
    item.status = "error";
    item.statusText = "";
    item.error = err.message;
    showToast(`处理失败: ${err.message}`);
  }
  renderAll();
}

btnProcessCurrent.addEventListener("click", async () => {
  const item = getActiveItem();
  if (!item || item.status === "processing") return;
  await processItem(item);
});

btnBatchProcess.addEventListener("click", async () => {
  if (!state.items.length) return;
  btnBatchProcess.disabled = true;
  for (const item of state.items) {
    await processItem(item);
  }
  btnBatchProcess.disabled = false;
  showToast(`全部 ${state.items.length} 张图片处理完成`);
});

if (btnBatchZip) btnBatchZip.addEventListener("click", async () => {
  const doneItems = state.items.filter((x) => x.status === "done" && x.result);
  if (!doneItems.length) return;

  if (state.runtime === "local") {
    try {
      const res = await fetch("/api/batch_zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jobIds: doneItems.map((x) => x.result.jobId) }),
      });
      const data = await res.json();
      if (data.downloadUrl) window.location.href = data.downloadUrl;
    } catch (err) {
      showToast(`打包失败: ${err.message}`);
    }
  } else {
    const entries = [];
    const used = new Set();
    for (const item of doneItems) {
      for (const f of item.result.files) {
        if (!f.bytes) continue;
        let name = f.filename;
        if (used.has(name)) name = `${item.id}_${name}`;
        used.add(name);
        entries.push({ filename: name, bytes: f.bytes });
      }
    }
    const zipBlob = createZipBlob(entries);
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "去水印_Live图批量导出.zip";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
});

btnImportPhotos.addEventListener("click", async () => {
  const item = getActiveItem();
  if (!item?.result?.jobId) return;
  btnImportPhotos.disabled = true;
  const label = btnImportPhotos.querySelector("span");
  const prevText = label ? label.textContent : "";
  if (label) label.textContent = "正在写入 Mac 照片 App...";
  try {
    const res = await fetch("/api/import_photos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId: item.result.jobId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || "导入失败");
    showToast("已写入 Mac 照片 App（自动合成实况，开 iCloud 将自动同步到 iPhone）");
  } catch (err) {
    showToast(err.message);
  } finally {
    btnImportPhotos.disabled = false;
    if (label) label.textContent = prevText || "一键写入 Mac 照片 App";
  }
});

btnRevealFinder.addEventListener("click", async () => {
  const item = getActiveItem();
  if (!item?.result?.jobId) return;
  await fetch("/api/reveal", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId: item.result.jobId }),
  });
  showToast("已在访达中打开输出目录，选中 JPG + MOV 即可隔空投送到 iPhone");
});

// QR Transfer Dialog
function openDialog(el) {
  el.style.display = "flex";
  el.dataset.state = "open";
}
function closeDialog(el) {
  el.style.display = "none";
  el.dataset.state = "closed";
}

if (btnQRTransfer) btnQRTransfer.addEventListener("click", () => {
  const item = getActiveItem();
  if (!item?.result) return;

  let targetUrl = location.href;
  let hintText = "";

  if (state.runtime === "local" && state.lanIp) {
    const rel = item.result.zipUrl || item.result.files[0]?.downloadUrl || "/";
    targetUrl = `http://${state.lanIp}:${state.serverPort}${rel}`;
    hintText = "手机与电脑连接同一 Wi-Fi，扫码即可直接下载处理后的文件到手机。";
  } else {
    targetUrl = location.origin + location.pathname;
    hintText = "当前为纯前端隐私模式（文件不上传服务器）。手机扫码可直接打开本工具页面，在手机上处理并直接保存！";
  }

  qrBox.innerHTML = renderQRCodeSVG(targetUrl, 196);
  qrHint.textContent = hintText;
  qrUrlText.textContent = targetUrl;
  openDialog(qrModal);
});

btnCopyQRUrl.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(qrUrlText.textContent);
    showToast("链接已复制");
  } catch {
    showToast("复制失败，请手动复制");
  }
});

$("btnCloseQR").addEventListener("click", () => closeDialog(qrModal));
qrModal.addEventListener("click", (e) => {
  if (e.target === qrModal) closeDialog(qrModal);
});

btnClearAll.addEventListener("click", () => {
  stopLiveSimulation();
  for (const item of state.items) revokeItemUrls(item, true);
  state.items = [];
  state.activeId = null;
  renderAll();
});

$("btnGuide").addEventListener("click", () => openDialog(guideModal));
$("btnCloseGuide").addEventListener("click", () => closeDialog(guideModal));
guideModal.addEventListener("click", (e) => {
  if (e.target === guideModal) closeDialog(guideModal);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (guideModal.dataset.state === "open") closeDialog(guideModal);
    if (qrModal.dataset.state === "open") closeDialog(qrModal);
  }
});

// Render functions
function renderQueue() {
  if (queueCount) queueCount.textContent = String(state.items.length);
  const hasItems = state.items.length > 0;
  dropzone.style.display = hasItems ? "none" : "flex";
  if (btnAddMore) btnAddMore.style.display = hasItems ? "inline-flex" : "none";
  if (btnBatchProcess) {
    btnBatchProcess.style.display = state.items.length > 1 ? "inline-flex" : "none";
    btnBatchProcess.disabled = state.items.length <= 1;
  }
  btnClearAll.style.display = hasItems ? "inline-flex" : "none";
  const doneCount = state.items.filter((x) => x.status === "done").length;
  if (btnBatchZip) btnBatchZip.disabled = doneCount === 0;

  queueList.innerHTML = "";
  for (const item of state.items) {
    const div = document.createElement("div");
    const isActive = item.id === state.activeId;
    div.className = "queue-item";
    div.dataset.slot = "listbox-item";
    div.dataset.state = isActive ? "active" : "inactive";
    div.setAttribute("role", "option");
    div.setAttribute("aria-selected", isActive ? "true" : "false");

    div.onclick = (e) => {
      if (e.target.closest(".queue-remove")) return;
      stopLiveSimulation();
      state.activeId = item.id;
      state.previewTab = "live";
      renderAll();
    };

    let statusBadge = "";
    if (item.status === "processing") {
      statusBadge = `<span class="mini-badge badge-working">处理中</span>`;
    } else if (item.status === "done") {
      statusBadge = `<span class="mini-badge badge-done">已完成</span>`;
    } else if (item.status === "error") {
      statusBadge = `<span class="mini-badge badge-high">失败</span>`;
    }

    div.innerHTML = `
      <img class="queue-thumb" src="${item.previewUrl}" alt="" />
      <div class="queue-info">
        <div class="queue-name" title="${item.filename}">${item.filename}</div>
        <div class="queue-tags">
          ${state.mode === "live_only" ? "" : riskBadgeHTML(item.inspect)}
          ${statusBadge}
        </div>
      </div>
      <button class="queue-remove" title="移除" aria-label="移除">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"></path></svg>
      </button>
    `;

    div.querySelector(".queue-remove").onclick = () => {
      revokeItemUrls(item, true);
      state.items = state.items.filter((x) => x.id !== item.id);
      if (state.activeId === item.id) {
        state.activeId = state.items[0]?.id || null;
      }
      renderAll();
    };
    queueList.appendChild(div);
  }
}

function renderStage() {
  const item = getActiveItem();
  if (!item) {
    studioGrid.classList.add("no-selection");
    stagePanel.style.display = "none";
    stageDimensions.textContent = "";
    if (outputCard) outputCard.style.display = "none";
    btnProcessCurrent.disabled = true;
    return;
  }

  studioGrid.classList.remove("no-selection");
  stagePanel.style.display = "block";
  activeStage.style.display = "block";
  if (outputCard) {
    outputCard.style.display = item.status === "idle" ? "none" : "block";
  }
  btnProcessCurrent.disabled = item.status === "processing";
  btnProcessCurrent.textContent =
    item.status === "processing"
      ? item.statusText || "正在渲染处理中..."
      : item.status === "done"
      ? "按当前参数重新处理"
      : "开始处理当前图片";

  const movFile = item.result?.files?.find((f) => f.kind === "live_mov");
  if (tabVideoPreview) {
    if (movFile) {
      tabVideoPreview.style.display = "inline-block";
    } else {
      tabVideoPreview.style.display = "none";
      state.previewTab = "live";
    }
    tabVideoPreview.dataset.state = state.previewTab === "video" ? "active" : "inactive";
    tabVideoPreview.setAttribute("aria-selected", state.previewTab === "video" ? "true" : "false");
  } else {
    state.previewTab = "live";
  }

  if (tabLivePreview) {
    tabLivePreview.dataset.state = state.previewTab === "live" ? "active" : "inactive";
    tabLivePreview.setAttribute("aria-selected", state.previewTab === "live" ? "true" : "false");
  }

  if (state.previewTab === "video" && movFile) {
    previewImg.style.display = "none";
    btnPlayPreview.style.display = "none";
    previewVideo.style.display = "block";
    if (previewVideo.src !== movFile.url && previewVideo.src !== location.origin + movFile.url) {
      previewVideo.src = movFile.url;
    }
    previewVideo.play().catch(() => {});
  } else {
    previewVideo.pause();
    previewVideo.style.display = "none";
    previewImg.style.display = "block";
    previewImg.src = item.previewUrl;
    btnPlayPreview.style.display = state.mode === "clean_only" ? "none" : "inline-flex";
  }

  stageDimensions.textContent = `${item.inspect.width} × ${item.inspect.height} · ${formatBytes(item.inspect.fileSize)}`;

  if (stageToolbar) {
    stageToolbar.style.display = state.mode === "live_only" ? "none" : "flex";
  }
  if (aiScoreStrip) {
    aiScoreStrip.style.display = state.mode === "live_only" ? "none" : "flex";
  }
  if (state.mode === "live_only") {
    riskBadgeWrap.innerHTML = "";
  } else if (item.result?.afterInspect) {
    riskBadgeWrap.innerHTML =
      riskBadgeHTML(item.inspect, "原图 ") +
      `<span style="color:var(--fg-subtle);font-size:11px;">→</span>` +
      riskBadgeHTML(item.result.afterInspect, "处理后 ");
  } else {
    riskBadgeWrap.innerHTML = riskBadgeHTML(item.inspect, "原图 ");
  }

  if (findingsList) {
    const findings = item.inspect.aiFindings || [];
    if (findings.length === 0) {
      findingsList.innerHTML = `<div class="finding-item clean">未在原图元数据中发现明显 AI 标记</div>`;
    } else {
      findingsList.innerHTML = findings.map((f) => `<div class="finding-item">${f}</div>`).join("");
    }
  }

  if (metaGrid) {
    const metaSource = item.result?.afterInspect?.metadataSummary || item.inspect.metadataSummary || {};
    metaGrid.innerHTML = Object.entries(metaSource)
      .slice(0, 6)
      .map(
        ([k, v]) => `
      <div class="meta-cell">
        <span class="k">${k}</span>
        <span class="v mono">${v}</span>
      </div>`
      )
      .join("");
  }

  if (item.status === "done" && item.result) {
    outputStatus.textContent = "已完成";
    outputStatus.dataset.variant = "success";
    outputEmpty.style.display = "none";
    outputReady.style.display = "block";

    if (cleanedSteps) {
      cleanedSteps.innerHTML = (item.result.cleanedSummary || [])
        .map((s) => `<div class="cleaned-step"><span class="check">✓</span><span>${s}</span></div>`)
        .join("");
    }

    const kindLabel = {
      clean_jpg: "净化高清图 (.JPG)",
      live_jpg: "苹果实况静态图 (.JPG)",
      live_mov: "苹果实况视频 (.MOV)",
      motion_jpg: "安卓/鸿蒙动态照片 (.JPG)",
    };

    const files = item.result.files || [];
    let btnsHTML = "";
    if (files.length > 1) {
      const totalSize = files.reduce((acc, f) => acc + (f.size || 0), 0);
      btnsHTML += `
        <button type="button" id="btnOneClickDl" class="dl-link primary-dl" style="width:100%;cursor:pointer;font-family:inherit;">
          <span>一键下载全部 (${files.length} 个文件，免解压)</span>
          <span class="dl-size">${formatBytes(totalSize)}</span>
        </button>`;
    }
    for (let idx = 0; idx < files.length; idx++) {
      const f = files[idx];
      const cls = files.length === 1 ? "dl-link primary-dl" : "dl-link";
      const labelText = files.length === 1 ? `一键下载 · ${kindLabel[f.kind] || f.filename}` : kindLabel[f.kind] || f.filename;
      btnsHTML += `
        <a class="${cls}" href="${f.downloadUrl}" download="${f.filename}">
          <span>${labelText}</span>
          <span class="dl-size">${formatBytes(f.size)}</span>
        </a>`;
    }
    if (item.result.zipUrl) {
      const zipAttr = item.result.zipFilename ? `download="${item.result.zipFilename}"` : "";
      btnsHTML += `
        <a class="dl-link" href="${item.result.zipUrl}" ${zipAttr}>
          <span>打包下载 (.ZIP)</span>
          <span class="dl-size">ZIP</span>
        </a>`;
    }
    downloadButtons.innerHTML = btnsHTML;
    const oneClickBtn = $("btnOneClickDl");
    if (oneClickBtn) {
      oneClickBtn.onclick = () => {
        files.forEach((f, i) => {
          setTimeout(() => {
            const a = document.createElement("a");
            a.href = f.downloadUrl;
            a.download = f.filename;
            document.body.appendChild(a);
            a.click();
            a.remove();
          }, i * 220);
        });
        showToast(`已开始一键下载 ${files.length} 个文件`);
      };
    }
    if (liveSaveTip) {
      const hasMov = files.some((f) => f.kind === "live_mov");
      liveSaveTip.style.display = hasMov && state.runtime === "browser" ? "block" : "none";
    }
  } else if (item.status === "error") {
    outputStatus.textContent = "处理失败";
    outputStatus.dataset.variant = "subtle";
    outputEmpty.style.display = "block";
    outputEmpty.textContent = item.error || "处理出错，请重试";
    outputReady.style.display = "none";
  } else {
    outputStatus.textContent = item.status === "processing" ? "处理中" : "待处理";
    outputStatus.dataset.variant = "subtle";
    outputEmpty.style.display = "block";
    outputEmpty.textContent =
      item.status === "processing"
        ? item.statusText || "正在执行去暗水印与实况视频编码，请稍候..."
        : "在右侧配置参数后，点击「开始处理当前图片」即可生成。";
    outputReady.style.display = "none";
  }
}

function renderAll() {
  renderQueue();
  renderStage();
}

window.__uiAgent = {
  snapshot: () => ({
    runtime: state.runtime,
    theme: state.theme,
    mode: state.mode,
    strength: state.strength,
    simulateCamera: state.simulateCamera,
    cameraProfile: state.cameraProfile,
    liveFormat: state.liveFormat,
    motion: state.motion,
    duration: state.duration,
    queueCount: state.items.length,
    activeId: state.activeId,
  }),
};

detectRuntime();
