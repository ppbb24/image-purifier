/**
 * Pure-Browser Media Engine for Vercel / Cloudflare Pages static deployment.
 * Zero backend required:
 *  - Image inspection (C2PA, AI keywords, EXIF/PNG metadata, AI resolution heuristics)
 *  - AI watermark disruption (micro-rotate, crop, resample, pixel tone jitter + organic grain, double-pass DCT)
 *  - Binary JPEG EXIF + iPhone Camera + Apple MakerNote (Tag 0x0011 ContentIdentifier UUID) writer
 *  - Android / HarmonyOS Motion Photo (GCamera MotionPhoto + MicroVideo XMP + appended MP4)
 *  - Pure-JS PKZIP (STORE) archive builder for single & batch downloads
 *  - Lazy-loaded single-threaded FFmpeg.wasm encoder for .MOV (Apple Live) & .MP4 (Android Motion)
 */

export const MAX_FILE_SIZE_MB = 20;
export const MAX_QUEUE_SIZE = 20;

// ============================================================================
// 1. CRC32 & Pure-JS PKZIP (STORE) Builder
// ============================================================================
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function createZipBlob(entries) {
  // entries: [{ filename: string, bytes: Uint8Array }]
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.filename);
    const data = entry.bytes;
    const crc = crc32(data);
    const size = data.length;

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version
    lv.setUint16(6, 0x0800, true); // UTF-8 flag
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  let centralSize = 0;
  for (const p of centralParts) centralSize += p.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: "application/zip" });
}

// ============================================================================
// 2. Pure-JS Image Inspector (C2PA + AI Keywords + EXIF + Dimensions)
// ============================================================================
function bytesToLatin1(bytes) {
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize)));
  }
  return parts.join("");
}

function getImageDimensions(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("无法解码该图片格式（建议使用 JPG / PNG / WebP）"));
    };
    img.src = url;
  });
}

export async function inspectImageBlob(blob, filename = "image.png") {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const { width, height } = await getImageDimensions(blob);

  // Scan head + tail for metadata/C2PA/AI tags
  let scanBytes = bytes;
  if (bytes.length > 2_000_000) {
    const head = bytes.subarray(0, 600_000);
    const tail = bytes.subarray(bytes.length - 300_000);
    scanBytes = new Uint8Array(head.length + tail.length);
    scanBytes.set(head, 0);
    scanBytes.set(tail, head.length);
  }
  const rawStr = bytesToLatin1(scanBytes);
  const lower = rawStr.toLowerCase();

  const findings = [];
  const summary = {};
  let riskScore = 0;
  let hasC2PA = false;
  let hasCameraExif = false;
  let isLivePhoto = false;

  // C2PA check
  const c2paMarkers = [
    "c2pa",
    "jumb",
    "c2ma",
    "content credentials",
    "trainedalgorithmicmedia",
    "compositewithtrainedalgorithmicmedia",
  ];
  if (c2paMarkers.some((m) => lower.includes(m))) {
    hasC2PA = true;
    findings.push("检测到 C2PA / AIGC 数字内容凭证（平台可直接识别为 AI 生图）");
    riskScore += 55;
  }

  // AI Keywords
  const aiKeywords = [
    ["midjourney", "Midjourney"],
    ["dall-e", "DALL-E"],
    ["stable diffusion", "Stable Diffusion"],
    ["comfyui", "ComfyUI"],
    ["novelai", "NovelAI"],
    ["adobe firefly", "Adobe Firefly"],
    ["jimeng", "即梦 AI"],
    ["dreamina", "即梦 / Dreamina"],
    ["seedream", "Seedream / 豆包"],
    ["doubao", "豆包 AI"],
    ["kling", "可灵 AI"],
    ["synthid", "Google SynthID"],
    ["imagen", "Google Imagen"],
    ["flux", "Flux"],
    ["civitai", "Civitai"],
    ["aigc", "AIGC 标识"],
    ["ai_generated", "AI_Generated 标记"],
    ["digitalsourcetype", "IPTC DigitalSourceType"],
    ["negative prompt:", "SD Negative Prompt 参数"],
    ["cfg scale:", "SD CFG Scale 参数"],
  ];
  const matched = [];
  for (const [needle, label] of aiKeywords) {
    if (lower.includes(needle)) matched.push(label);
  }
  if (matched.length) {
    findings.push(`检测到 AI 生成特征标签: ${Array.from(new Set(matched)).join(", ")}`);
    riskScore += 45;
  }

  // Simple camera EXIF heuristics in raw header
  if (lower.includes("apple\0") || lower.includes("iphone") || lower.includes("canon") || lower.includes("sony") || lower.includes("nikon") || lower.includes("fujifilm") || lower.includes("leica") || lower.includes("xiaomi") || lower.includes("huawei")) {
    hasCameraExif = true;
    if (lower.includes("iphone 16 pro")) summary["拍摄设备"] = "iPhone 16 Pro";
    else if (lower.includes("iphone 15 pro")) summary["拍摄设备"] = "iPhone 15 Pro";
    else if (lower.includes("iphone 14 pro")) summary["拍摄设备"] = "iPhone 14 Pro";
    else if (lower.includes("iphone")) summary["拍摄设备"] = "iPhone";
    else summary["拍摄设备"] = "检测到相机 EXIF";
  }

  if (rawStr.includes("Apple iOS")) {
    isLivePhoto = true;
    summary["实况标识"] = "已包含 Apple Live Photo UUID";
  }

  // PNG text chunks check
  const isPNG = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (isPNG && (rawStr.includes("tEXt") || rawStr.includes("iTXt"))) {
    findings.push("PNG 文本块包含嵌入元信息（常见于 AI 参数写入）");
    riskScore += 20;
  }

  if (!hasCameraExif) {
    findings.push("缺少真实手机/相机 EXIF 拍摄信息（纯导出图易触发平台风控）");
    riskScore += 25;
  }

  const aiDims = new Set([
    "1024x1024", "1024x1536", "1536x1024", "768x1024", "1024x768",
    "896x1152", "1152x896", "2048x2048", "1024x1792", "1792x1024", "512x512", "512x768",
  ]);
  if (aiDims.has(`${width}x${height}`)) {
    findings.push(`图片尺寸 (${width}×${height}) 为典型 AI 模型默认输出分辨率`);
    riskScore += 15;
  }

  if (isPNG) {
    findings.push("PNG 格式常被 AI 工具直接导出，建议转为带真机 EXIF 的 JPG");
    riskScore += 10;
  }

  riskScore = Math.min(100, riskScore);
  const riskLevel = riskScore >= 50 ? "high" : riskScore >= 20 ? "medium" : "low";

  const ext = (filename.split(".").pop() || "IMG").toUpperCase();
  summary["分辨率"] = `${width} × ${height}`;
  summary["文件大小"] = `${(bytes.length / 1024).toFixed(1)} KB`;
  summary["格式"] = isPNG ? "PNG" : bytes[0] === 0xff && bytes[1] === 0xd8 ? "JPEG" : ext;

  return {
    width,
    height,
    fileSize: bytes.length,
    format: summary["格式"],
    riskLevel,
    riskScore,
    aiFindings: findings,
    metadataSummary: summary,
    hasC2PA,
    hasCameraExif,
    isLivePhoto,
  };
}

// ============================================================================
// 3. Binary JPEG EXIF + iPhone Camera + Apple MakerNote (Tag 17) Writer
// ============================================================================
function buildAppleMakerNote(uuid) {
  // Apple iOS MakerNote format: "Apple iOS\0\0\x01MM" + big-endian IFD with tag 0x0011 (17)
  const enc = new TextEncoder();
  const header = new Uint8Array([
    0x41, 0x70, 0x70, 0x6c, 0x65, 0x20, 0x69, 0x4f, 0x53, 0x00, // "Apple iOS\0"
    0x00, 0x01, // version
    0x4d, 0x4d, // Big-endian "MM"
  ]);
  const uuidBytes = enc.encode(uuid + "\0");
  // IFD starts at offset 14 (header.length).
  // 2 bytes count (1) + 12 bytes entry + 4 bytes nextIFD (0) = 18 bytes -> value offset = 14 + 18 = 32
  const totalLen = 14 + 2 + 12 + 4 + uuidBytes.length;
  const buf = new Uint8Array(totalLen);
  const dv = new DataView(buf.buffer);
  buf.set(header, 0);
  dv.setUint16(14, 1, false); // 1 entry
  dv.setUint16(16, 0x0011, false); // Tag 17 = ContentIdentifier
  dv.setUint16(18, 2, false); // Type 2 = ASCII
  dv.setUint32(20, uuidBytes.length, false); // Count
  dv.setUint32(24, 32, false); // Value offset relative to start of MakerNote
  dv.setUint32(28, 0, false); // Next IFD = 0
  buf.set(uuidBytes, 32);
  return buf;
}

function buildExifAPP1(width, height, simulateCamera, cameraProfile, contentIdentifier) {
  if (!simulateCamera && !contentIdentifier) return null;

  const enc = new TextEncoder();
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const dateStr = `${now.getFullYear()}:${pad(now.getMonth() + 1)}:${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;

  const profiles = {
    iphone16pro: {
      model: "iPhone 16 Pro",
      lens: "iPhone 16 Pro back triple camera 6.765mm f/1.78",
      focal: [6765, 1000],
      fnum: [178, 100],
      sw: "18.1.1",
    },
    iphone15pro: {
      model: "iPhone 15 Pro",
      lens: "iPhone 15 Pro back triple camera 6.765mm f/1.78",
      focal: [6765, 1000],
      fnum: [178, 100],
      sw: "17.6.1",
    },
    iphone14pro: {
      model: "iPhone 14 Pro",
      lens: "iPhone 14 Pro back triple camera 6.86mm f/1.78",
      focal: [6860, 1000],
      fnum: [178, 100],
      sw: "17.5.1",
    },
  };
  const prof = profiles[cameraProfile] || profiles.iphone16pro;

  // Build Big-Endian TIFF ("MM\0\x2a")
  // Helper to serialize an IFD
  const ifd0Entries = [];
  const exifEntries = [];

  if (simulateCamera && cameraProfile !== "none") {
    ifd0Entries.push({ tag: 0x010f, type: 2, data: enc.encode("Apple\0") });
    ifd0Entries.push({ tag: 0x0110, type: 2, data: enc.encode(prof.model + "\0") });
    ifd0Entries.push({ tag: 0x0112, type: 3, value: 1 }); // Orientation
    ifd0Entries.push({ tag: 0x011a, type: 5, rational: [72, 1] });
    ifd0Entries.push({ tag: 0x011b, type: 5, rational: [72, 1] });
    ifd0Entries.push({ tag: 0x0128, type: 3, value: 2 }); // ResolutionUnit
    ifd0Entries.push({ tag: 0x0131, type: 2, data: enc.encode(prof.sw + "\0") });
    ifd0Entries.push({ tag: 0x0132, type: 2, data: enc.encode(dateStr + "\0") });

    exifEntries.push({ tag: 0x829a, type: 5, rational: [1, 120] }); // ExposureTime
    exifEntries.push({ tag: 0x829d, type: 5, rational: prof.fnum }); // FNumber
    exifEntries.push({ tag: 0x8827, type: 3, value: 64 }); // ISO
    exifEntries.push({ tag: 0x9000, type: 7, data: enc.encode("0232") }); // ExifVersion
    exifEntries.push({ tag: 0x9003, type: 2, data: enc.encode(dateStr + "\0") });
    exifEntries.push({ tag: 0x9004, type: 2, data: enc.encode(dateStr + "\0") });
    exifEntries.push({ tag: 0x920a, type: 5, rational: prof.focal }); // FocalLength
    exifEntries.push({ tag: 0xa001, type: 3, value: 1 }); // ColorSpace sRGB
    exifEntries.push({ tag: 0xa002, type: 4, value: width });
    exifEntries.push({ tag: 0xa003, type: 4, value: height });
    exifEntries.push({ tag: 0xa405, type: 3, value: 24 }); // FocalLenIn35mm
    exifEntries.push({ tag: 0xa433, type: 2, data: enc.encode("Apple\0") });
    exifEntries.push({ tag: 0xa434, type: 2, data: enc.encode(prof.lens + "\0") });
  }

  if (contentIdentifier) {
    const makerNote = buildAppleMakerNote(contentIdentifier);
    exifEntries.push({ tag: 0x927c, type: 7, data: makerNote });
  }

  // Sort entries by tag ID (EXIF spec requirement)
  exifEntries.sort((a, b) => a.tag - b.tag);
  ifd0Entries.push({ tag: 0x8769, type: 4, value: 0, isExifPtr: true });
  ifd0Entries.sort((a, b) => a.tag - b.tag);

  // Measure sizes
  const tiffHeaderSize = 8;
  const ifd0Size = 2 + ifd0Entries.length * 12 + 4;
  let ifd0DataSize = 0;
  for (const e of ifd0Entries) {
    if (e.type === 5) ifd0DataSize += 8;
    else if (e.data && e.data.length > 4) ifd0DataSize += e.data.length + (e.data.length % 2);
  }
  const exifOffset = tiffHeaderSize + ifd0Size + ifd0DataSize;
  const exifIfdSize = 2 + exifEntries.length * 12 + 4;
  let exifDataSize = 0;
  for (const e of exifEntries) {
    if (e.type === 5) exifDataSize += 8;
    else if (e.data && e.data.length > 4) exifDataSize += e.data.length + (e.data.length % 2);
  }

  const tiffSize = exifOffset + exifIfdSize + exifDataSize;
  const tiff = new Uint8Array(tiffSize);
  const dv = new DataView(tiff.buffer);

  // TIFF Header: MM + 42 + offset to IFD0 (8)
  tiff[0] = 0x4d;
  tiff[1] = 0x4d;
  dv.setUint16(2, 42, false);
  dv.setUint32(4, 8, false);

  function writeIFD(entries, startOffset, dataStart) {
    dv.setUint16(startOffset, entries.length, false);
    let pos = startOffset + 2;
    let dpos = dataStart;
    for (const e of entries) {
      dv.setUint16(pos, e.tag, false);
      dv.setUint16(pos + 2, e.type, false);
      if (e.isExifPtr) {
        dv.setUint32(pos + 4, 1, false);
        dv.setUint32(pos + 8, exifOffset, false);
      } else if (e.type === 3) {
        dv.setUint32(pos + 4, 1, false);
        dv.setUint16(pos + 8, e.value, false);
      } else if (e.type === 4) {
        dv.setUint32(pos + 4, 1, false);
        dv.setUint32(pos + 8, e.value, false);
      } else if (e.type === 5) {
        dv.setUint32(pos + 4, 1, false);
        dv.setUint32(pos + 8, dpos, false);
        dv.setUint32(dpos, e.rational[0], false);
        dv.setUint32(dpos + 4, e.rational[1], false);
        dpos += 8;
      } else if (e.data) {
        dv.setUint32(pos + 4, e.data.length, false);
        if (e.data.length <= 4) {
          tiff.set(e.data, pos + 8);
        } else {
          dv.setUint32(pos + 8, dpos, false);
          tiff.set(e.data, dpos);
          dpos += e.data.length + (e.data.length % 2);
        }
      }
      pos += 12;
    }
    dv.setUint32(pos, 0, false); // next IFD = 0
  }

  writeIFD(ifd0Entries, tiffHeaderSize, tiffHeaderSize + ifd0Size);
  writeIFD(exifEntries, exifOffset, exifOffset + exifIfdSize);

  // Wrap in JPEG APP1 segment: FF E1 <len> "Exif\0\0" <tiff>
  const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const payloadLen = exifPrefix.length + tiff.length + 2;
  const app1 = new Uint8Array(2 + payloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (payloadLen >> 8) & 0xff;
  app1[3] = payloadLen & 0xff;
  app1.set(exifPrefix, 4);
  app1.set(tiff, 4 + exifPrefix.length);
  return app1;
}

function injectSegmentAfterSOI(jpegBytes, segment) {
  if (!segment || jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return jpegBytes;
  }
  const out = new Uint8Array(jpegBytes.length + segment.length);
  out.set(jpegBytes.subarray(0, 2), 0);
  out.set(segment, 2);
  out.set(jpegBytes.subarray(2), 2 + segment.length);
  return out;
}

// ============================================================================
// 4. Pure-Browser AI Watermark Cleaner (Canvas + Pixel Grain + Double DCT)
// ============================================================================
function clampU8(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Canvas 导出失败"))), type, quality);
  });
}

function loadBitmapFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("图片解码失败"));
    };
    img.src = url;
  });
}

export async function cleanImageInBrowser(fileBlob, options = {}) {
  const {
    strength = "standard",
    simulateCamera = true,
    cameraProfile = "iphone16pro",
    jpegQuality = 0.93,
    contentIdentifier = null,
  } = options;

  const img = await loadBitmapFromBlob(fileBlob);
  const origW = img.naturalWidth;
  const origH = img.naturalHeight;
  const summary = [];

  let cropRatio, rotateDeg, grainAmp, toneJitter, doublePass, resampleScale;
  if (strength === "light") {
    cropRatio = 0.004;
    rotateDeg = 0;
    grainAmp = 1.6;
    toneJitter = 0.005;
    doublePass = false;
    resampleScale = 1.0;
    summary.push("轻度无损去水印模式：保留最高画质");
  } else if (strength === "strong") {
    cropRatio = 0.02;
    rotateDeg = (0.22 + Math.random() * 0.16) * (Math.random() < 0.5 ? 1 : -1);
    grainAmp = 4.2;
    toneJitter = 0.018;
    doublePass = true;
    resampleScale = 0.985;
    summary.push("强力去暗水印模式：深度打散频域与像素指纹");
  } else {
    cropRatio = 0.01;
    rotateDeg = (0.1 + Math.random() * 0.1) * (Math.random() < 0.5 ? 1 : -1);
    grainAmp = 2.6;
    toneJitter = 0.011;
    doublePass = true;
    resampleScale = 0.992;
    summary.push("标准去暗水印模式：平衡画质与抗检测能力");
  }

  const extraForRot = Math.abs(rotateDeg) > 0.001 ? 0.008 : 0;
  const totalCrop = cropRatio + extraForRot;
  const zoomFactor = 1 / (1 - 2 * totalCrop);
  const randDW = 1 + Math.floor(Math.random() * 5);
  const randDH = 1 + Math.floor(Math.random() * 5);
  const outW = Math.max(64, Math.round(origW * (1 - 2 * totalCrop) * resampleScale) - randDW);
  const outH = Math.max(64, Math.round(origH * (1 - 2 * totalCrop) * resampleScale) - randDH);

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  ctx.save();
  ctx.translate(outW / 2, outH / 2);
  if (Math.abs(rotateDeg) > 0.001) {
    ctx.rotate((rotateDeg * Math.PI) / 180);
  }
  const drawW = outW * zoomFactor;
  const drawH = outH * zoomFactor;
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  // Pixel-level tone jitter + organic sensor grain
  const imgData = ctx.getImageData(0, 0, outW, outH);
  const d = imgData.data;
  const contrast = 1 + (Math.random() * 2 - 1) * toneJitter;
  const bright = (Math.random() * 2 - 1) * toneJitter * 140;
  const rScale = 1 + (Math.random() * 2 - 1) * toneJitter * 0.5;
  const gScale = 1 + (Math.random() * 2 - 1) * toneJitter * 0.3;
  const bScale = 1 + (Math.random() * 2 - 1) * toneJitter * 0.5;

  let seed = (Date.now() ^ (Math.random() * 0xffffffff)) >>> 0 || 0x12345678;
  const nextTri = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    const a = (seed & 0xffff) / 65535;
    const b = ((seed >>> 16) & 0xffff) / 65535;
    return a - b;
  };

  for (let i = 0; i < d.length; i += 4) {
    const lum = nextTri() * grainAmp;
    d[i] = clampU8((d[i] - 128) * contrast * rScale + 128 + bright + lum + nextTri() * grainAmp * 0.25);
    d[i + 1] = clampU8((d[i + 1] - 128) * contrast * gScale + 128 + bright + lum + nextTri() * grainAmp * 0.2);
    d[i + 2] = clampU8((d[i + 2] - 128) * contrast * bScale + 128 + bright + lum + nextTri() * grainAmp * 0.25);
  }
  ctx.putImageData(imgData, 0, 0);

  if (Math.abs(rotateDeg) > 0.001) {
    summary.push(`微几何扰动：旋转 ${rotateDeg.toFixed(2)}° 并裁切重构分辨率 (${outW}×${outH})`);
  } else {
    summary.push(`微裁切重构分辨率 (${outW}×${outH})：消除 AI 默认尺寸特征`);
  }
  summary.push("像素级微影调扰动 + 自然感光噪点：打散 LSB 隐写与高频暗水印");

  // Optional double-pass DCT re-encoding
  let finalBlob;
  if (doublePass) {
    const midBlob = await canvasToBlob(canvas, "image/jpeg", strength === "strong" ? 0.9 : 0.93);
    const midImg = await loadBitmapFromBlob(midBlob);
    ctx.drawImage(midImg, 0, 0, outW, outH);
    finalBlob = await canvasToBlob(canvas, "image/jpeg", jpegQuality);
    summary.push("二次 DCT 重编码：有效打散频域暗水印");
  } else {
    finalBlob = await canvasToBlob(canvas, "image/jpeg", jpegQuality);
  }

  let jpegBytes = new Uint8Array(await finalBlob.arrayBuffer());
  const exifAPP1 = buildExifAPP1(outW, outH, simulateCamera, cameraProfile, contentIdentifier);
  if (exifAPP1) {
    jpegBytes = injectSegmentAfterSOI(jpegBytes, exifAPP1);
  }

  summary.push("已彻底剥离原始 C2PA / XMP / PNG 文本块 / AI 元数据");
  if (simulateCamera && cameraProfile !== "none") {
    summary.push(`已写入真机拍摄 EXIF 信息 (${cameraProfile.toUpperCase()})`);
  }

  return {
    bytes: jpegBytes,
    blob: new Blob([jpegBytes], { type: "image/jpeg" }),
    width: outW,
    height: outH,
    summary,
  };
}

// ============================================================================
// 5. Android / HarmonyOS Motion Photo (Pure JS XMP + Appended MP4)
// ============================================================================
export function createAndroidMotionPhotoBytes(stillJpegBytes, mp4Bytes) {
  const mp4Len = mp4Bytes.length;
  const xmpXML = `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:GCamera="http://ns.google.com/photos/1.0/camera/"
      xmlns:Container="http://ns.google.com/photos/1.0/container/"
      xmlns:Item="http://ns.google.com/photos/1.0/container/item/"
      GCamera:MotionPhoto="1"
      GCamera:MotionPhotoVersion="1"
      GCamera:MotionPhotoPresentationTimestampUs="0"
      GCamera:MicroVideo="1"
      GCamera:MicroVideoVersion="1"
      GCamera:MicroVideoOffset="${mp4Len}"
      GCamera:MicroVideoPresentationTimestampUs="0">
      <Container:Directory>
        <rdf:Seq>
          <rdf:li rdf:parseType="Resource">
            <Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/>
          </rdf:li>
          <rdf:li rdf:parseType="Resource">
            <Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${mp4Len}" Item:Padding="0"/>
          </rdf:li>
        </rdf:Seq>
      </Container:Directory>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>`;

  const enc = new TextEncoder();
  const header = enc.encode("http://ns.adobe.com/xap/1.0/\0");
  const body = enc.encode(xmpXML);
  const payloadLen = header.length + body.length + 2;

  const app1 = new Uint8Array(2 + payloadLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (payloadLen >> 8) & 0xff;
  app1[3] = payloadLen & 0xff;
  app1.set(header, 4);
  app1.set(body, 4 + header.length);

  const jpgWithXmp = injectSegmentAfterSOI(stillJpegBytes, app1);
  const combined = new Uint8Array(jpgWithXmp.length + mp4Bytes.length);
  combined.set(jpgWithXmp, 0);
  combined.set(mp4Bytes, jpgWithXmp.length);
  return combined;
}

// ============================================================================
// 6. Lazy-Loaded FFmpeg.wasm Video Encoder (Same-Origin Inline Blob Worker)
// ============================================================================
let ffmpegWorker = null;
let ffmpegLoadingPromise = null;
let msgSeq = 0;

async function toBlobURLWithFallback(urls, mimeType) {
  let lastErr;
  for (const url of urls) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = await resp.arrayBuffer();
      return URL.createObjectURL(new Blob([buf], { type: mimeType }));
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`加载视频编码内核失败: ${lastErr?.message || "网络错误"}`);
}

function createFFmpegWorker() {
  const workerCode = `
    let core = null;
    self.onmessage = async (e) => {
      const { id, type, payload } = e.data;
      try {
        if (type === "load") {
          const mod = await import(payload.coreURL);
          const createFFmpegCore = mod.default || mod.createFFmpegCore;
          core = await createFFmpegCore({
            mainScriptUrlOrBlob: payload.coreURL,
            locateFile: (p) => (p.endsWith(".wasm") ? payload.wasmURL : p),
          });
          self.postMessage({ id, ok: true });
        } else if (type === "encode") {
          const { frames, args, outName } = payload;
          for (const f of frames) {
            core.FS.writeFile(f.name, f.bytes);
          }
          const ret = core.exec(...args);
          if (ret !== 0) {
            throw new Error("FFmpeg 编码失败 (code " + ret + ")");
          }
          const data = core.FS.readFile(outName);
          const outBytes = new Uint8Array(data);
          for (const f of frames) {
            try { core.FS.unlink(f.name); } catch {}
          }
          try { core.FS.unlink(outName); } catch {}
          self.postMessage({ id, ok: true, outBytes }, [outBytes.buffer]);
        }
      } catch (err) {
        self.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
      }
    };
  `;
  const blobUrl = URL.createObjectURL(new Blob([workerCode], { type: "text/javascript" }));
  return new Worker(blobUrl, { type: "module" });
}

function callWorker(worker, type, payload, transfer = []) {
  return new Promise((resolve, reject) => {
    const id = ++msgSeq;
    const onMsg = (e) => {
      if (e.data?.id !== id) return;
      worker.removeEventListener("message", onMsg);
      worker.removeEventListener("error", onErr);
      if (e.data.ok) resolve(e.data);
      else reject(new Error(e.data.error || "Worker 执行失败"));
    };
    const onErr = (err) => {
      worker.removeEventListener("message", onMsg);
      worker.removeEventListener("error", onErr);
      reject(new Error(err?.message || "Worker 崩溃"));
    };
    worker.addEventListener("message", onMsg);
    worker.addEventListener("error", onErr);
    worker.postMessage({ id, type, payload }, transfer);
  });
}

async function getFFmpegWorker(onProgress) {
  if (ffmpegWorker) return ffmpegWorker;
  if (ffmpegLoadingPromise) return ffmpegLoadingPromise;

  ffmpegLoadingPromise = (async () => {
    onProgress?.("首次使用正加载浏览器视频编码内核 (~28MB)...");
    const coreURL = await toBlobURLWithFallback(
      [
        "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.js",
        "https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.js",
      ],
      "text/javascript"
    );
    const wasmURL = await toBlobURLWithFallback(
      [
        "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.wasm",
        "https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.wasm",
      ],
      "application/wasm"
    );
    const worker = createFFmpegWorker();
    await callWorker(worker, "load", { coreURL, wasmURL });
    ffmpegWorker = worker;
    return worker;
  })().catch((err) => {
    ffmpegLoadingPromise = null;
    throw err;
  });

  return ffmpegLoadingPromise;
}

export async function encodeLiveVideoInBrowser(stillBlob, options = {}, onProgress) {
  const {
    fileType = "mov", // "mov" | "mp4"
    motion = "subtle_breath",
    duration = 2.5,
    fps = 24,
    contentIdentifier = null,
  } = options;

  const worker = await getFFmpegWorker(onProgress);
  const img = await loadBitmapFromBlob(stillBlob);
  const srcW = img.naturalWidth;
  const srcH = img.naturalHeight;

  // Cap max edge to 1080px in browser WASM for crisp quality + fast 2-4s encoding
  const maxEdge = 1080;
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const vidW = Math.max(2, Math.round(srcW * scale) & ~1);
  const vidH = Math.max(2, Math.round(srcH * scale) & ~1);
  const totalFrames = Math.max(18, Math.round(duration * fps));

  const canvas = document.createElement("canvas");
  canvas.width = vidW;
  canvas.height = vidH;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const baseFitScale = Math.max(vidW / srcW, vidH / srcH);
  onProgress?.(`正在渲染 ${totalFrames} 帧实况画面...`);

  const frames = [];
  const transfers = [];
  for (let i = 0; i < totalFrames; i++) {
    const t = totalFrames > 1 ? i / (totalFrames - 1) : 0;
    const ease = 0.5 - 0.5 * Math.cos(t * Math.PI);
    let zoom = 1.0;
    let ox = 0;
    let oy = 0;

    switch (motion) {
      case "zoom_in":
        zoom = 1.0 + 0.065 * ease;
        break;
      case "zoom_out":
        zoom = 1.065 - 0.065 * ease;
        break;
      case "pan_lr":
        zoom = 1.06;
        ox = (ease - 0.5) * 0.045;
        break;
      case "handheld":
        zoom = 1.028 + 0.006 * Math.sin(t * Math.PI * 2);
        ox = Math.sin(t * Math.PI * 2) * 0.007 + Math.cos(t * Math.PI * 3) * 0.003;
        oy = Math.cos(t * Math.PI * 2) * 0.006 + Math.sin(t * Math.PI * 4) * 0.002;
        break;
      case "static":
        zoom = 1.0;
        break;
      default:
        zoom = 1.0 + 0.018 * Math.sin(t * Math.PI);
        break;
    }

    const totalScale = baseFitScale * zoom;
    const drawW = srcW * totalScale;
    const drawH = srcH * totalScale;
    const dx = (vidW - drawW) / 2 + ox * vidW;
    const dy = (vidH - drawH) / 2 + oy * vidH;

    ctx.clearRect(0, 0, vidW, vidH);
    ctx.drawImage(img, dx, dy, drawW, drawH);

    const frameBlob = await canvasToBlob(canvas, "image/jpeg", 0.9);
    const frameBytes = new Uint8Array(await frameBlob.arrayBuffer());
    frames.push({ name: `f_${String(i).padStart(4, "0")}.jpg`, bytes: frameBytes });
    transfers.push(frameBytes.buffer);
  }

  onProgress?.("正在封装 H.264 实况视频...");
  const outName = fileType === "mov" ? "out.mov" : "out.mp4";
  const args = [
    "-y",
    "-framerate",
    String(fps),
    "-i",
    "f_%04d.jpg",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "veryfast",
    "-crf",
    "20",
  ];
  if (fileType === "mov" && contentIdentifier) {
    args.push("-movflags", "use_metadata_tags+faststart");
    args.push("-metadata", `com.apple.quicktime.content.identifier=${contentIdentifier}`);
  } else {
    args.push("-movflags", "+faststart");
  }
  args.push(outName);

  const res = await callWorker(worker, "encode", { frames, args, outName }, transfers);
  return res.outBytes;
}
