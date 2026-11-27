/**
 * Pure-Browser Media Engine for Vercel / Cloudflare Pages static deployment.
 * Zero backend required:
 *  - Image inspection (C2PA, AI keywords, EXIF/PNG metadata, AI resolution heuristics)
 *  - AI watermark disruption (micro-rotate, crop, resample, pixel tone jitter + organic grain, double-pass DCT)
 *  - Binary JPEG EXIF + iPhone Camera + Apple MakerNote (Tag 0x0011 ContentIdentifier UUID) writer
 *  - Android / HarmonyOS Motion Photo (GCamera MotionPhoto + MicroVideo XMP + appended MP4)
 *  - Pure-JS PKZIP (STORE) archive builder for single & batch downloads
 *  - Hardware-accelerated WebCodecs H.264 encoder + Pure-JS QuickTime (.MOV, with mdta + mebx still-image-time) & ISO (.MP4) muxer
 *  - Repaired FFmpeg.wasm inline Blob Worker fallback for browsers without WebCodecs H.264
 */

export const MAX_FILE_SIZE_MB = 20;
export const MAX_QUEUE_SIZE = 20;

export function hasWebCodecsSupport() {
  return typeof VideoEncoder === "function" && typeof VideoFrame === "function";
}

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
    cv.setUint16(14, crc, true);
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
  if (
    lower.includes("iphone") ||
    lower.includes("canon") ||
    lower.includes("sony") ||
    lower.includes("nikon") ||
    lower.includes("fujifilm") ||
    lower.includes("leica") ||
    lower.includes("xiaomi") ||
    lower.includes("huawei") ||
    (lower.includes("apple\0") && lower.includes("lens"))
  ) {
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

  const ifd0Entries = [];
  const exifEntries = [];

  if (simulateCamera && cameraProfile !== "none") {
    const isoPool = [50, 64, 80, 100, 125];
    const expPool = [60, 100, 120, 250];
    const iso = isoPool[Math.floor(Math.random() * isoPool.length)];
    const expDenom = expPool[Math.floor(Math.random() * expPool.length)];

    ifd0Entries.push({ tag: 0x010f, type: 2, data: enc.encode("Apple\0") });
    ifd0Entries.push({ tag: 0x0110, type: 2, data: enc.encode(prof.model + "\0") });
    ifd0Entries.push({ tag: 0x0112, type: 3, value: 1 }); // Orientation
    ifd0Entries.push({ tag: 0x011a, type: 5, rational: [72, 1] });
    ifd0Entries.push({ tag: 0x011b, type: 5, rational: [72, 1] });
    ifd0Entries.push({ tag: 0x0128, type: 3, value: 2 }); // ResolutionUnit
    ifd0Entries.push({ tag: 0x0131, type: 2, data: enc.encode(prof.sw + "\0") });
    ifd0Entries.push({ tag: 0x0132, type: 2, data: enc.encode(dateStr + "\0") });

    exifEntries.push({ tag: 0x829a, type: 5, rational: [1, expDenom] }); // ExposureTime
    exifEntries.push({ tag: 0x829d, type: 5, rational: prof.fnum }); // FNumber
    exifEntries.push({ tag: 0x8827, type: 3, value: iso }); // ISO
    exifEntries.push({ tag: 0x9000, type: 7, data: enc.encode("0232") }); // ExifVersion
    exifEntries.push({ tag: 0x9003, type: 2, data: enc.encode(dateStr + "\0") });
    exifEntries.push({ tag: 0x9004, type: 2, data: enc.encode(dateStr + "\0") });
    exifEntries.push({ tag: 0x9207, type: 3, value: 5 }); // MeteringMode Pattern
    exifEntries.push({ tag: 0x9209, type: 3, value: 16 }); // Flash Off
    exifEntries.push({ tag: 0x920a, type: 5, rational: prof.focal }); // FocalLength
    exifEntries.push({ tag: 0xa001, type: 3, value: 1 }); // ColorSpace sRGB
    exifEntries.push({ tag: 0xa002, type: 4, value: width });
    exifEntries.push({ tag: 0xa003, type: 4, value: height });
    exifEntries.push({ tag: 0xa402, type: 3, value: 0 }); // ExposureMode Auto
    exifEntries.push({ tag: 0xa403, type: 3, value: 0 }); // WhiteBalance Auto
    exifEntries.push({ tag: 0xa405, type: 3, value: 24 }); // FocalLenIn35mm
    exifEntries.push({ tag: 0xa433, type: 2, data: enc.encode("Apple\0") });
    exifEntries.push({ tag: 0xa434, type: 2, data: enc.encode(prof.lens + "\0") });
  } else if (contentIdentifier) {
    // Apple ImageIO requires Make="Apple" in IFD0 to recognize Apple MakerNote (0x927c)
    ifd0Entries.push({ tag: 0x010f, type: 2, data: enc.encode("Apple\0") });
    ifd0Entries.push({ tag: 0x0112, type: 3, value: 1 });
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

function stripApp0AndInjectExif(jpegBytes, exifSegment) {
  if (!exifSegment || jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return jpegBytes;
  }
  let restOffset = 2;
  // Strip browser-default APP0 (JFIF) marker so JPEG header matches genuine camera EXIF structure
  if (jpegBytes.length >= 6 && jpegBytes[2] === 0xff && jpegBytes[3] === 0xe0) {
    const segLen = (jpegBytes[4] << 8) | jpegBytes[5];
    if (segLen >= 2 && 4 + segLen <= jpegBytes.length) {
      restOffset = 4 + segLen;
    }
  }
  const tail = jpegBytes.subarray(restOffset);
  const out = new Uint8Array(2 + exifSegment.length + tail.length);
  out[0] = 0xff;
  out[1] = 0xd8;
  out.set(exifSegment, 2);
  out.set(tail, 2 + exifSegment.length);
  return out;
}

function injectAfterExifOrSOI(jpegBytes, segment) {
  if (!segment || jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return jpegBytes;
  }
  let insertPos = 2;
  if (jpegBytes.length >= 6 && jpegBytes[2] === 0xff && jpegBytes[3] === 0xe1) {
    const segLen = (jpegBytes[4] << 8) | jpegBytes[5];
    if (segLen >= 2 && 4 + segLen <= jpegBytes.length) {
      insertPos = 4 + segLen;
    }
  }
  const out = new Uint8Array(jpegBytes.length + segment.length);
  out.set(jpegBytes.subarray(0, insertPos), 0);
  out.set(segment, insertPos);
  out.set(jpegBytes.subarray(insertPos), insertPos + segment.length);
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

function applyPhysicalCameraISP(ctx, width, height) {
  const imgData = ctx.getImageData(0, 0, width, height);
  const src = imgData.data;
  const totalPixels = width * height;

  // 1. Subtle lateral chromatic aberration (R outward, B inward) + natural lens vignette
  const cx = width * 0.5;
  const cy = height * 0.5;
  const invR2 = 1 / (cx * cx + cy * cy + 1);
  const caData = new Uint8ClampedArray(src.length);

  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const r2 = (dx * dx + dy * dy) * invR2;
      const vig = 1 - 0.065 * r2; // subtle optical corner falloff

      // Radial R/B displacement (~0.65px at corners)
      const shift = 0.65 * Math.sqrt(r2);
      const rx = Math.min(width - 1, Math.max(0, Math.round(x + (dx / (cx + 1)) * shift)));
      const ry = Math.min(height - 1, Math.max(0, Math.round(y + (dy / (cy + 1)) * shift)));
      const bx = Math.min(width - 1, Math.max(0, Math.round(x - (dx / (cx + 1)) * shift)));
      const by = Math.min(height - 1, Math.max(0, Math.round(y - (dy / (cy + 1)) * shift)));

      const idx = (rowOff + x) * 4;
      const rIdx = (ry * width + rx) * 4;
      const bIdx = (by * width + bx) * 4;

      caData[idx] = clampU8(src[rIdx] * vig);
      caData[idx + 1] = clampU8(src[idx + 1] * vig);
      caData[idx + 2] = clampU8(src[bIdx + 2] * vig);
      caData[idx + 3] = 255;
    }
  }

  // 2. Bayer RGGB Color Filter Array (CFA) sampling + bilinear demosaicing
  //    Imprints authentic camera sensor cross-channel spatial correlation
  const cfa = new Float32Array(totalPixels);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    const yOdd = y & 1;
    for (let x = 0; x < width; x++) {
      const xOdd = x & 1;
      const idx = (rowOff + x) * 4;
      if (!yOdd && !xOdd) cfa[rowOff + x] = caData[idx]; // R
      else if (yOdd && xOdd) cfa[rowOff + x] = caData[idx + 2]; // B
      else cfa[rowOff + x] = caData[idx + 1]; // G
    }
  }

  const demosaic = new Uint8ClampedArray(src.length);
  const blend = 0.68; // 68% Bayer reconstructed + 32% original keeps fine fur/hair crisp
  const invBlend = 1 - blend;
  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < height - 1 ? y + 1 : height - 1;
    const rowOff = y * width;
    const rowM = ym * width;
    const rowP = yp * width;
    const yOdd = y & 1;
    for (let x = 0; x < width; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < width - 1 ? x + 1 : width - 1;
      const xOdd = x & 1;
      let r, g, b;
      if (!yOdd && !xOdd) {
        // R site
        r = cfa[rowOff + x];
        g = 0.25 * (cfa[rowOff + xm] + cfa[rowOff + xp] + cfa[rowM + x] + cfa[rowP + x]);
        b = 0.25 * (cfa[rowM + xm] + cfa[rowM + xp] + cfa[rowP + xm] + cfa[rowP + xp]);
      } else if (!yOdd && xOdd) {
        // G site on R row
        r = 0.5 * (cfa[rowOff + xm] + cfa[rowOff + xp]);
        g = cfa[rowOff + x];
        b = 0.5 * (cfa[rowM + x] + cfa[rowP + x]);
      } else if (yOdd && !xOdd) {
        // G site on B row
        r = 0.5 * (cfa[rowM + x] + cfa[rowP + x]);
        g = cfa[rowOff + x];
        b = 0.5 * (cfa[rowOff + xm] + cfa[rowOff + xp]);
      } else {
        // B site
        r = 0.25 * (cfa[rowM + xm] + cfa[rowM + xp] + cfa[rowP + xm] + cfa[rowP + xp]);
        g = 0.25 * (cfa[rowOff + xm] + cfa[rowOff + xp] + cfa[rowM + x] + cfa[rowP + x]);
        b = cfa[rowOff + x];
      }
      const idx = (rowOff + x) * 4;
      demosaic[idx] = clampU8(r * blend + caData[idx] * invBlend);
      demosaic[idx + 1] = clampU8(g * blend + caData[idx + 1] * invBlend);
      demosaic[idx + 2] = clampU8(b * blend + caData[idx + 2] * invBlend);
      demosaic[idx + 3] = 255;
    }
  }

  // 3. iPhone ISP Unsharp Mask (3x3 micro-sharpen) + Signal-dependent CMOS shot/read noise
  let seed = (Date.now() ^ (Math.random() * 0xffffffff)) >>> 0 || 0x9e3779b9;
  const nextTri = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed & 0xffff) / 65535 - ((seed >>> 16) & 0xffff) / 65535;
  };

  // Coarse 2x2 chroma noise grid mimics real smartphone ISP chroma denoising residual
  const cw = (width + 1) >> 1;
  const ch = (height + 1) >> 1;
  const chromaCr = new Float32Array(cw * ch);
  const chromaCb = new Float32Array(cw * ch);
  for (let i = 0; i < chromaCr.length; i++) {
    chromaCr[i] = nextTri() * 2.4;
    chromaCb[i] = nextTri() * 2.4;
  }

  const sharpAmt = 0.32;
  const wbR = 1 + (Math.random() * 2 - 1) * 0.016;
  const wbB = 1 + (Math.random() * 2 - 1) * 0.016;
  const out = imgData.data;

  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < height - 1 ? y + 1 : height - 1;
    const rowOff = y * width;
    const rowM = ym * width;
    const rowP = yp * width;
    const cyIdx = (y >> 1) * cw;

    for (let x = 0; x < width; x++) {
      const xm = x > 0 ? x - 1 : 0;
      const xp = x < width - 1 ? x + 1 : width - 1;
      const idx = (rowOff + x) * 4;
      const cIdx = cyIdx + (x >> 1);

      const iL = (rowOff + xm) * 4;
      const iR = (rowOff + xp) * 4;
      const iU = (rowM + x) * 4;
      const iD = (rowP + x) * 4;

      const r0 = demosaic[idx];
      const g0 = demosaic[idx + 1];
      const b0 = demosaic[idx + 2];

      const blurR = 0.25 * (demosaic[iL] + demosaic[iR] + demosaic[iU] + demosaic[iD]);
      const blurG = 0.25 * (demosaic[iL + 1] + demosaic[iR + 1] + demosaic[iU + 1] + demosaic[iD + 1]);
      const blurB = 0.25 * (demosaic[iL + 2] + demosaic[iR + 2] + demosaic[iU + 2] + demosaic[iD + 2]);

      // Signal-dependent CMOS noise: stronger in shadows/midtones, cleaner in bright highlights
      const lum = (0.299 * r0 + 0.587 * g0 + 0.114 * b0) / 255;
      const shotAmp = 2.6 + (1 - lum) * 4.4;
      const lNoise = nextTri() * shotAmp;
      const cr = chromaCr[cIdx] * (1.15 - 0.5 * lum);
      const cb = chromaCb[cIdx] * (1.15 - 0.5 * lum);

      // Gentle camera S-curve micro-contrast + WB drift
      const sCurve = (v) => {
        const n = Math.min(1, Math.max(0, v / 255));
        const curved = n + 0.025 * Math.sin(n * Math.PI * 2 - Math.PI);
        return curved * 255;
      };

      const rSharp = sCurve((r0 + (r0 - blurR) * sharpAmt) * wbR) + lNoise + cr;
      const gSharp = sCurve(g0 + (g0 - blurG) * sharpAmt) + lNoise;
      const bSharp = sCurve((b0 + (b0 - blurB) * sharpAmt) * wbB) + lNoise + cb;

      out[idx] = clampU8(rSharp);
      out[idx + 1] = clampU8(gSharp);
      out[idx + 2] = clampU8(bSharp);
      out[idx + 3] = 255;
    }
  }

  ctx.putImageData(imgData, 0, 0);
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

  const isRealistic = strength === "realistic";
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
  } else if (isRealistic) {
    cropRatio = 0.032;
    rotateDeg = (0.35 + Math.random() * 0.3) * (Math.random() < 0.5 ? 1 : -1);
    grainAmp = 0; // Handled by physical CMOS ISP pipeline
    toneJitter = 0.02;
    doublePass = true;
    resampleScale = 0.96;
    summary.push("深度拟真模式：模拟真实 iPhone 光学镜头 + Bayer 传感器成像链路");
  } else {
    cropRatio = 0.01;
    rotateDeg = (0.1 + Math.random() * 0.1) * (Math.random() < 0.5 ? 1 : -1);
    grainAmp = 2.6;
    toneJitter = 0.011;
    doublePass = true;
    resampleScale = 0.992;
    summary.push("标准去暗水印模式：平衡画质与抗检测能力");
  }

  const extraForRot = Math.abs(rotateDeg) > 0.001 ? (isRealistic ? 0.014 : 0.008) : 0;
  const totalCrop = cropRatio + extraForRot;
  const zoomFactor = 1 / (1 - 2 * totalCrop);
  const randDW = 1 + Math.floor(Math.random() * 7);
  const randDH = 1 + Math.floor(Math.random() * 7);
  const outW = Math.max(64, Math.round(origW * (1 - 2 * totalCrop) * resampleScale) - randDW);
  const outH = Math.max(64, Math.round(origH * (1 - 2 * totalCrop) * resampleScale) - randDH);

  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  if (isRealistic) {
    // Spectral break: downsample to 0.86x first, then resample to target dimensions
    // Disrupts Diffusion VAE decoder periodic upsampling artifacts
    const midW = Math.max(64, Math.round(outW * 0.86));
    const midH = Math.max(64, Math.round(outH * 0.86));
    const midCanvas = document.createElement("canvas");
    midCanvas.width = midW;
    midCanvas.height = midH;
    const mctx = midCanvas.getContext("2d");
    mctx.imageSmoothingEnabled = true;
    mctx.imageSmoothingQuality = "high";

    const shiftX = (Math.random() * 2 - 1) * midW * 0.008;
    const shiftY = (Math.random() * 2 - 1) * midH * 0.008;
    mctx.save();
    mctx.translate(midW / 2 + shiftX, midH / 2 + shiftY);
    mctx.rotate((rotateDeg * Math.PI) / 180);
    const drawW = midW * zoomFactor;
    const drawH = midH * zoomFactor;
    mctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
    mctx.restore();

    ctx.drawImage(midCanvas, 0, 0, outW, outH);
    applyPhysicalCameraISP(ctx, outW, outH);
    summary.push(`非对称重构 + 频谱打散重采样 (${outW}×${outH})：破坏扩散模型上采样周期特征`);
    summary.push("Bayer RGGB 拜耳阵列重建 + 镜头微色差/暗角 + 亮度相关 CMOS 感光噪点 + ISP 微锐化");
  } else {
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
  }

  // Optional double-pass DCT re-encoding
  let finalBlob;
  if (doublePass) {
    const midQuality = isRealistic ? 0.83 : strength === "strong" ? 0.9 : 0.93;
    const finalQ = isRealistic ? 0.88 : jpegQuality;
    const midBlob = await canvasToBlob(canvas, "image/jpeg", midQuality);
    const midImg = await loadBitmapFromBlob(midBlob);
    ctx.drawImage(midImg, 0, 0, outW, outH);
    finalBlob = await canvasToBlob(canvas, "image/jpeg", finalQ);
    summary.push(
      isRealistic
        ? "真实手机社交压缩链路 (83%→88% 双次 DCT)：进一步抹除高频 AI 频谱"
        : "二次 DCT 重编码：有效打散频域暗水印"
    );
  } else {
    finalBlob = await canvasToBlob(canvas, "image/jpeg", jpegQuality);
  }

  let jpegBytes = new Uint8Array(await finalBlob.arrayBuffer());
  const exifAPP1 = buildExifAPP1(outW, outH, simulateCamera, cameraProfile, contentIdentifier);
  if (exifAPP1) {
    jpegBytes = stripApp0AndInjectExif(jpegBytes, exifAPP1);
  }

  summary.push("已彻底剥离原始 C2PA / XMP / PNG 文本块 / AI 元数据");
  if (simulateCamera && cameraProfile !== "none") {
    summary.push(`已写入真机拍摄 EXIF 信息 (${cameraProfile.toUpperCase()})`);
  }
  if (contentIdentifier) {
    summary.push(`已注入 Apple Live Photo 实况配对标识 (${contentIdentifier.slice(0, 8)}…)`);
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

  const jpgWithXmp = injectAfterExifOrSOI(stillJpegBytes, app1);
  const combined = new Uint8Array(jpgWithXmp.length + mp4Bytes.length);
  combined.set(jpgWithXmp, 0);
  combined.set(mp4Bytes, jpgWithXmp.length);
  return combined;
}

// ============================================================================
// 6. Pure-JS ISO-BMFF / QuickTime (.MOV & .MP4) Muxer + Apple Live Metadata
// ============================================================================
const ASCII_ENC = new TextEncoder();

function u8(...vals) {
  return new Uint8Array(vals);
}

function u16be(v) {
  return new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
}

function u32be(v) {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function ascii(s) {
  return ASCII_ENC.encode(s);
}

function concatBytes(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const a of arrays) {
    out.set(a, pos);
    pos += a.length;
  }
  return out;
}

function mp4Box(type, ...payloads) {
  const typeBytes = typeof type === "string" ? ascii(type) : type;
  let bodyLen = 0;
  for (const p of payloads) bodyLen += p.length;
  const out = new Uint8Array(8 + bodyLen);
  const total = 8 + bodyLen;
  out[0] = (total >>> 24) & 0xff;
  out[1] = (total >>> 16) & 0xff;
  out[2] = (total >>> 8) & 0xff;
  out[3] = total & 0xff;
  out.set(typeBytes.subarray(0, 4), 4);
  let pos = 8;
  for (const p of payloads) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function mp4FullBox(type, version, flags, ...payloads) {
  const vf = u32be(((version & 0xff) << 24) | (flags & 0xffffff));
  return mp4Box(type, vf, ...payloads);
}

function splitAnnexBNalus(bytes) {
  const nalus = [];
  let i = 0;
  const n = bytes.length;
  const findStart = (from) => {
    for (let p = from; p + 3 <= n; p++) {
      if (bytes[p] === 0 && bytes[p + 1] === 0) {
        if (bytes[p + 2] === 1) return { pos: p, len: 3 };
        if (p + 4 <= n && bytes[p + 2] === 0 && bytes[p + 3] === 1) return { pos: p, len: 4 };
      }
    }
    return null;
  };
  let cur = findStart(0);
  while (cur) {
    const dataStart = cur.pos + cur.len;
    const next = findStart(dataStart);
    const dataEnd = next ? next.pos : n;
    if (dataEnd > dataStart) {
      nalus.push(bytes.subarray(dataStart, dataEnd));
    }
    cur = next;
  }
  return nalus;
}

function convertAnnexBToAvcSample(bytes) {
  const nalus = splitAnnexBNalus(bytes);
  let sps = null;
  let pps = null;
  const vclParts = [];
  for (const nalu of nalus) {
    const nalType = nalu[0] & 0x1f;
    if (nalType === 7) sps = nalu;
    else if (nalType === 8) pps = nalu;
    else if (nalType !== 9) {
      vclParts.push(u32be(nalu.length), nalu);
    }
  }
  let avcC = null;
  if (sps && pps && sps.length >= 4) {
    avcC = concatBytes([
      u8(1, sps[1], sps[2], sps[3], 0xff, 0xe1),
      u16be(sps.length),
      sps,
      u8(1),
      u16be(pps.length),
      pps,
    ]);
  }
  return { sampleBytes: concatBytes(vclParts), avcC };
}

function muxH264ToContainer({
  samples, // [{ bytes: Uint8Array, timestamp: number (us), isKeyframe: boolean }]
  avcCBytes,
  width,
  height,
  fps,
  fileType, // "mov" | "mp4"
  contentIdentifier,
}) {
  const isMov = fileType === "mov";
  const hasTimedMeta = Boolean(isMov && contentIdentifier);
  const timescale = fps * 1000;
  const frameDelta = 1000;
  const totalDuration = samples.length * frameDelta;
  const macNow = (Math.floor(Date.now() / 1000) + 2082844800) >>> 0;

  const unityMatrix = concatBytes([
    u32be(0x00010000), u32be(0), u32be(0),
    u32be(0), u32be(0x00010000), u32be(0),
    u32be(0), u32be(0), u32be(0x40000000),
  ]);

  // Check whether encoder produced reordered presentation timestamps (B-frames)
  const ptsTicks = samples.map((s) => Math.round((s.timestamp * timescale) / 1_000_000));
  let needCtts = false;
  let minDiff = 0;
  for (let k = 0; k < samples.length; k++) {
    const diff = ptsTicks[k] - k * frameDelta;
    if (Math.abs(diff) > 2) needCtts = true;
    if (diff < minDiff) minDiff = diff;
  }
  const ctsShift = minDiff < 0 ? -minDiff : 0;

  const keyframeIndices = [];
  let totalVideoBytes = 0;
  for (let k = 0; k < samples.length; k++) {
    if (samples[k].isKeyframe) keyframeIndices.push(k + 1);
    totalVideoBytes += samples[k].bytes.length;
  }
  if (keyframeIndices.length === 0) keyframeIndices.push(1);

  // Timed metadata sample for Apple Live Photo ('still-image-time' = 0 SInt8)
  const metaSampleBytes = hasTimedMeta ? concatBytes([u32be(9), u32be(1), u8(0)]) : null;

  const ftyp = isMov
    ? mp4Box("ftyp", ascii("qt  "), u32be(0x00000200), ascii("qt  "), ascii("isom"), ascii("avc1"), ascii("mp41"))
    : mp4Box(
        "ftyp",
        ascii("mp42"),
        u32be(0x00000200),
        ascii("isom"),
        ascii("iso2"),
        ascii("avc1"),
        ascii("mp41"),
        ascii("mp42")
      );

  const buildMoov = (videoChunkOffset, metaChunkOffset) => {
    const mvhd = mp4FullBox(
      "mvhd",
      0,
      0,
      u32be(macNow),
      u32be(macNow),
      u32be(timescale),
      u32be(totalDuration),
      u32be(0x00010000),
      u16be(0x0100),
      new Uint8Array(10),
      unityMatrix,
      new Uint8Array(24),
      u32be(hasTimedMeta ? 3 : 2)
    );

    const moovChildren = [mvhd];

    if (isMov && contentIdentifier) {
      const cidKey = ascii("com.apple.quicktime.content.identifier");
      const cidVal = ascii(contentIdentifier);
      const metaHdlr = mp4FullBox("hdlr", 0, 0, u32be(0), ascii("mdta"), new Uint8Array(12), u8(0));
      const metaKeys = mp4FullBox("keys", 0, 0, u32be(1), mp4Box("mdta", cidKey));
      const metaIlst = mp4Box("ilst", mp4Box(u32be(1), mp4FullBox("data", 0, 1, u32be(0), cidVal)));
      moovChildren.push(mp4Box("meta", metaHdlr, metaKeys, metaIlst));
    }

    // Track 1: H.264 Video
    const tkhd1 = mp4FullBox(
      "tkhd",
      0,
      isMov ? 0x00000f : 0x000003,
      u32be(macNow),
      u32be(macNow),
      u32be(1),
      u32be(0),
      u32be(totalDuration),
      new Uint8Array(8),
      u16be(0),
      u16be(0),
      u16be(0),
      u16be(0),
      unityMatrix,
      u32be(width << 16),
      u32be(height << 16)
    );

    const mdhd1 = mp4FullBox(
      "mdhd",
      0,
      0,
      u32be(macNow),
      u32be(macNow),
      u32be(timescale),
      u32be(totalDuration),
      u16be(0x55c4),
      u16be(0)
    );

    const hdlr1 = mp4FullBox(
      "hdlr",
      0,
      0,
      isMov ? ascii("mhlr") : u32be(0),
      ascii("vide"),
      new Uint8Array(12),
      ascii("VideoHandler\0")
    );

    const vmhd1 = mp4FullBox("vmhd", 0, 1, u16be(0), u16be(0), u16be(0), u16be(0));
    const dinf1 = mp4Box("dinf", mp4FullBox("dref", 0, 0, u32be(1), mp4FullBox("url ", 0, 1)));

    const avc1Entry = mp4Box(
      "avc1",
      new Uint8Array(6),
      u16be(1),
      new Uint8Array(16),
      u16be(width),
      u16be(height),
      u32be(0x00480000),
      u32be(0x00480000),
      u32be(0),
      u16be(1),
      new Uint8Array(32),
      u16be(0x0018),
      u16be(0xffff),
      mp4Box("avcC", avcCBytes),
      mp4Box("pasp", u32be(1), u32be(1))
    );

    const stsd1 = mp4FullBox("stsd", 0, 0, u32be(1), avc1Entry);
    const stts1 = mp4FullBox("stts", 0, 0, u32be(1), u32be(samples.length), u32be(frameDelta));

    const stblChildren = [stsd1, stts1];
    if (needCtts) {
      const cttsBuf = new Uint8Array(4 + samples.length * 8);
      const cdv = new DataView(cttsBuf.buffer);
      cdv.setUint32(0, samples.length, false);
      for (let k = 0; k < samples.length; k++) {
        const ctsOffset = Math.max(0, ptsTicks[k] + ctsShift - k * frameDelta);
        cdv.setUint32(4 + k * 8, 1, false);
        cdv.setUint32(8 + k * 8, ctsOffset, false);
      }
      stblChildren.push(mp4FullBox("ctts", 0, 0, cttsBuf));
    }

    const stssBuf = new Uint8Array(4 + keyframeIndices.length * 4);
    const sdv = new DataView(stssBuf.buffer);
    sdv.setUint32(0, keyframeIndices.length, false);
    for (let i = 0; i < keyframeIndices.length; i++) {
      sdv.setUint32(4 + i * 4, keyframeIndices[i], false);
    }
    stblChildren.push(mp4FullBox("stss", 0, 0, stssBuf));

    const stsc1 = mp4FullBox("stsc", 0, 0, u32be(1), u32be(1), u32be(samples.length), u32be(1));
    stblChildren.push(stsc1);

    const stszBuf = new Uint8Array(8 + samples.length * 4);
    const zdv = new DataView(stszBuf.buffer);
    zdv.setUint32(0, 0, false);
    zdv.setUint32(4, samples.length, false);
    for (let k = 0; k < samples.length; k++) {
      zdv.setUint32(8 + k * 4, samples[k].bytes.length, false);
    }
    stblChildren.push(mp4FullBox("stsz", 0, 0, stszBuf));

    const stco1 = mp4FullBox("stco", 0, 0, u32be(1), u32be(videoChunkOffset));
    stblChildren.push(stco1);

    const trak1 = mp4Box(
      "trak",
      tkhd1,
      mp4Box("mdia", mdhd1, hdlr1, mp4Box("minf", vmhd1, dinf1, mp4Box("stbl", ...stblChildren)))
    );
    moovChildren.push(trak1);

    // Track 2: QuickTime Boxed Timed Metadata ('mebx' -> still-image-time) for Apple Live Photo
    if (hasTimedMeta && metaSampleBytes) {
      const stillKey = ascii("com.apple.quicktime.still-image-time");
      const keyEntry = mp4Box(
        u32be(1),
        mp4Box("keyd", ascii("mdta"), stillKey),
        mp4Box("dtyp", u32be(0), u32be(0x41)) // 0x41 = SInt8
      );
      const mebxEntry = mp4Box("mebx", new Uint8Array(6), u16be(1), mp4Box("keys", keyEntry));

      const tkhd2 = mp4FullBox(
        "tkhd",
        0,
        0x00000f,
        u32be(macNow),
        u32be(macNow),
        u32be(2),
        u32be(0),
        u32be(totalDuration),
        new Uint8Array(8),
        u16be(0),
        u16be(0),
        u16be(0),
        u16be(0),
        unityMatrix,
        u32be(0),
        u32be(0)
      );
      const tref2 = mp4Box("tref", mp4Box("cdsc", u32be(1)));
      const mdhd2 = mp4FullBox(
        "mdhd",
        0,
        0,
        u32be(macNow),
        u32be(macNow),
        u32be(timescale),
        u32be(totalDuration),
        u16be(0x55c4),
        u16be(0)
      );
      const hdlr2 = mp4FullBox("hdlr", 0, 0, ascii("mhlr"), ascii("meta"), new Uint8Array(12), u8(0));
      const gmhd2 = mp4Box(
        "gmhd",
        mp4FullBox("gmin", 0, 0, u16be(0x0040), u16be(0x8000), u16be(0x8000), u16be(0x8000), u16be(0), u16be(0))
      );
      const dinf2 = mp4Box("dinf", mp4FullBox("dref", 0, 0, u32be(1), mp4FullBox("url ", 0, 1)));
      const stsd2 = mp4FullBox("stsd", 0, 0, u32be(1), mebxEntry);
      const stts2 = mp4FullBox("stts", 0, 0, u32be(1), u32be(1), u32be(totalDuration));
      const stsc2 = mp4FullBox("stsc", 0, 0, u32be(1), u32be(1), u32be(1), u32be(1));
      const stsz2 = mp4FullBox("stsz", 0, 0, u32be(0), u32be(1), u32be(metaSampleBytes.length));
      const stco2 = mp4FullBox("stco", 0, 0, u32be(1), u32be(metaChunkOffset));

      const trak2 = mp4Box(
        "trak",
        tkhd2,
        tref2,
        mp4Box("mdia", mdhd2, hdlr2, mp4Box("minf", gmhd2, dinf2, mp4Box("stbl", stsd2, stts2, stsc2, stsz2, stco2)))
      );
      moovChildren.push(trak2);
    }

    return mp4Box("moov", ...moovChildren);
  };

  // First pass computes exact moov byte length so mdat follows moov (+faststart)
  const dummyMoov = buildMoov(0, 0);
  const mdatHeaderOffset = ftyp.length + dummyMoov.length;
  const videoChunkOffset = mdatHeaderOffset + 8;
  const metaChunkOffset = videoChunkOffset + totalVideoBytes;
  const finalMoov = buildMoov(videoChunkOffset, metaChunkOffset);

  const mdatPayloadLen = totalVideoBytes + (metaSampleBytes ? metaSampleBytes.length : 0);
  const mdatHeader = concatBytes([u32be(8 + mdatPayloadLen), ascii("mdat")]);

  const fileParts = [ftyp, finalMoov, mdatHeader];
  for (const s of samples) fileParts.push(s.bytes);
  if (metaSampleBytes) fileParts.push(metaSampleBytes);

  return concatBytes(fileParts);
}

// ============================================================================
// 7. Motion Curve & Frame Renderer Helper
// ============================================================================
function drawMotionFrame(ctx, img, srcW, srcH, vidW, vidH, baseFitScale, motion, t) {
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
}

// ============================================================================
// 8. Hardware-Accelerated WebCodecs H.264 Encoder (Primary Engine)
// ============================================================================
async function findSupportedWebCodecsConfig(vidW, vidH, fps) {
  if (!hasWebCodecsSupport()) return null;
  const bitrate = Math.max(2_800_000, Math.min(10_000_000, vidW * vidH * 4));
  const codecs = [
    "avc1.640028", // High Profile Level 4.0
    "avc1.4d0028", // Main Profile Level 4.0
    "avc1.420028", // Baseline Profile Level 4.0
    "avc1.42e028", // Constrained Baseline Level 4.0
    "avc1.42001f", // Baseline Profile Level 3.1
  ];

  for (const codec of codecs) {
    for (const latencyMode of ["realtime", undefined]) {
      try {
        const cfg = {
          codec,
          width: vidW,
          height: vidH,
          bitrate,
          framerate: fps,
          avc: { format: "avc" },
        };
        if (latencyMode) cfg.latencyMode = latencyMode;
        const sup = await VideoEncoder.isConfigSupported(cfg);
        if (sup?.supported) return sup.config || cfg;
      } catch {
        // Try next candidate
      }
    }
  }
  return null;
}

async function encodeWithWebCodecs({
  img,
  srcW,
  srcH,
  vidW,
  vidH,
  totalFrames,
  fps,
  motion,
  fileType,
  contentIdentifier,
  onProgress,
}) {
  const encoderConfig = await findSupportedWebCodecsConfig(vidW, vidH, fps);
  if (!encoderConfig) return null;

  const canvas = document.createElement("canvas");
  canvas.width = vidW;
  canvas.height = vidH;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const baseFitScale = Math.max(vidW / srcW, vidH / srcH);
  const rawChunks = [];
  let avcCBytes = null;
  let encoderError = null;

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const desc = meta?.decoderConfig?.description;
      if (desc && !avcCBytes) {
        avcCBytes = desc instanceof ArrayBuffer
          ? new Uint8Array(desc)
          : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
      }
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      rawChunks.push({
        bytes: buf,
        timestamp: chunk.timestamp,
        isKeyframe: chunk.type === "key",
      });
    },
    error: (err) => {
      encoderError = err;
    },
  });

  encoder.configure(encoderConfig);
  onProgress?.(`正在硬件加速编码 ${totalFrames} 帧 H.264 实况视频...`);

  const frameDurationUs = Math.round(1_000_000 / fps);
  const midFrame = Math.floor(totalFrames / 2);

  try {
    for (let i = 0; i < totalFrames; i++) {
      if (encoderError) throw encoderError;

      // Respect hardware encoder queue backpressure on mobile devices
      while (encoder.encodeQueueSize > 8 && !encoderError) {
        await new Promise((r) => setTimeout(r, 6));
      }

      const t = totalFrames > 1 ? i / (totalFrames - 1) : 0;
      drawMotionFrame(ctx, img, srcW, srcH, vidW, vidH, baseFitScale, motion, t);

      const timestampUs = Math.round((i * 1_000_000) / fps);
      const frame = new VideoFrame(canvas, { timestamp: timestampUs, duration: frameDurationUs });
      try {
        encoder.encode(frame, { keyFrame: i === 0 || i === midFrame });
      } finally {
        frame.close();
      }
    }

    await encoder.flush();
  } finally {
    try {
      if (encoder.state !== "closed") encoder.close();
    } catch {}
  }

  if (encoderError) throw encoderError;
  if (!rawChunks.length) throw new Error("WebCodecs 未输出有效视频帧");

  // If encoder returned Annex-B instead of avcC description, convert to length-prefixed AVC
  let samples = rawChunks;
  if (!avcCBytes) {
    samples = [];
    for (const c of rawChunks) {
      const conv = convertAnnexBToAvcSample(c.bytes);
      if (conv.avcC && !avcCBytes) avcCBytes = conv.avcC;
      if (conv.sampleBytes.length > 0) {
        samples.push({
          bytes: conv.sampleBytes,
          timestamp: c.timestamp,
          isKeyframe: c.isKeyframe,
        });
      }
    }
  }
  if (!avcCBytes || !samples.length) {
    throw new Error("无法提取 H.264 解码配置 (avcC)");
  }

  onProgress?.("正在写入实况视频元数据容器...");
  return muxH264ToContainer({
    samples,
    avcCBytes,
    width: vidW,
    height: vidH,
    fps,
    fileType,
    contentIdentifier,
  });
}

// ============================================================================
// 9. Repaired FFmpeg.wasm Video Encoder (Universal Fallback Engine)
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
          // @ffmpeg/core@0.12.x parses #<base64 JSON> from mainScriptUrlOrBlob via atob()
          const cfgHash = btoa(JSON.stringify({ wasmURL: payload.wasmURL, workerURL: "" }));
          core = await createFFmpegCore({
            mainScriptUrlOrBlob: payload.coreURL + "#" + cfgHash,
            locateFile: (p) => (p.endsWith(".wasm") ? payload.wasmURL : p),
          });
          self.postMessage({ id, ok: true });
        } else if (type === "encode") {
          const { frames, args, outName } = payload;
          for (const f of frames) {
            core.FS.writeFile(f.name, f.bytes);
          }
          let ret = 0;
          try {
            const execRet = core.exec(...args);
            ret = typeof execRet === "number" ? execRet : (typeof core.ret === "number" ? core.ret : 0);
          } finally {
            try { core.reset(); } catch {}
            for (const f of frames) {
              try { core.FS.unlink(f.name); } catch {}
            }
          }
          if (ret !== 0) {
            try { core.FS.unlink(outName); } catch {}
            throw new Error("FFmpeg 编码失败 (code " + ret + ")");
          }
          const data = core.FS.readFile(outName);
          const outBytes = data.slice();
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
    onProgress?.("正在加载兼容视频编码内核 (~28MB)...");
    const coreURL = await toBlobURLWithFallback(
      [
        "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.js",
        "https://registry.npmmirror.com/@ffmpeg/core/0.12.6/files/dist/esm/ffmpeg-core.js",
        "https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.js",
      ],
      "text/javascript"
    );
    const wasmURL = await toBlobURLWithFallback(
      [
        "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.wasm",
        "https://registry.npmmirror.com/@ffmpeg/core/0.12.6/files/dist/esm/ffmpeg-core.wasm",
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

async function encodeWithFFmpegFallback({
  img,
  srcW,
  srcH,
  vidW,
  vidH,
  totalFrames,
  fps,
  motion,
  fileType,
  contentIdentifier,
  onProgress,
}) {
  const worker = await getFFmpegWorker(onProgress);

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
    drawMotionFrame(ctx, img, srcW, srcH, vidW, vidH, baseFitScale, motion, t);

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

export async function encodeLiveVideoInBrowser(stillBlob, options = {}, onProgress) {
  const {
    fileType = "mov", // "mov" | "mp4"
    motion = "subtle_breath",
    duration = 2.5,
    fps = 30,
    contentIdentifier = null,
    forceWasm = false,
  } = options;

  const img = await loadBitmapFromBlob(stillBlob);
  const srcW = img.naturalWidth;
  const srcH = img.naturalHeight;

  // Cap max edge to 1280px (fits H.264 Level 4.0 hardware limits on all iOS/Android/Desktop GPUs)
  const maxEdge = 1280;
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const vidW = Math.max(64, Math.round(srcW * scale) & ~1);
  const vidH = Math.max(64, Math.round(srcH * scale) & ~1);
  const totalFrames = Math.max(18, Math.round(duration * fps));

  const sharedParams = {
    img,
    srcW,
    srcH,
    vidW,
    vidH,
    totalFrames,
    fps,
    motion,
    fileType,
    contentIdentifier,
    onProgress,
  };

  if (!forceWasm && hasWebCodecsSupport()) {
    try {
      const webCodecsOut = await encodeWithWebCodecs(sharedParams);
      if (webCodecsOut && webCodecsOut.length > 0) {
        return webCodecsOut;
      }
    } catch (err) {
      console.warn("[ImagePurifier] WebCodecs encoding fell back to WASM:", err);
    }
  }

  return encodeWithFFmpegFallback({
    ...sharedParams,
    fps: Math.min(fps, 24),
    totalFrames: Math.max(18, Math.round(duration * Math.min(fps, 24))),
  });
}
