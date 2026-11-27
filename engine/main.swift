import Foundation
import CoreGraphics
import ImageIO
import AVFoundation
import CoreMedia
import UniformTypeIdentifiers

// MARK: - Data Models

struct InspectResult: Codable {
    let width: Int
    let height: Int
    let fileSize: Int
    let format: String
    let riskLevel: String // "high", "medium", "low"
    let riskScore: Int    // 0-100
    let aiFindings: [String]
    let metadataSummary: [String: String]
    let hasC2PA: Bool
    let hasCameraExif: Bool
    let isLivePhoto: Bool
}

struct CleanOptions: Codable {
    var strength: String = "standard" // "light", "standard", "strong"
    var simulateCamera: Bool = true
    var cameraProfile: String = "iphone16pro" // "iphone16pro", "iphone15pro", "iphone14pro", "none"
    var jpegQuality: Double = 0.93
    var contentIdentifier: String? = nil
}

struct LiveOptions: Codable {
    var cleanFirst: Bool = true
    var cleanOptions: CleanOptions = CleanOptions()
    var format: String = "apple" // "apple", "android", "both"
    var motion: String = "subtle_breath" // "subtle_breath", "zoom_in", "zoom_out", "pan_lr", "handheld", "static"
    var duration: Double = 2.5
    var fps: Int = 30
}

struct ProcessResult: Codable {
    let success: Bool
    let files: [OutputFileInfo]
    let contentIdentifier: String?
    let width: Int
    let height: Int
    let cleanedSummary: [String]
}

struct OutputFileInfo: Codable {
    let kind: String // "clean_jpg", "live_jpg", "live_mov", "motion_jpg"
    let filename: String
    let path: String
    let size: Int
}

// MARK: - Helpers

func printJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    if let data = try? encoder.encode(value), let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

func fail(_ message: String) -> Never {
    let err: [String: Any] = ["success": false, "error": message]
    if let data = try? JSONSerialization.data(withJSONObject: err, options: []),
       let str = String(data: data, encoding: .utf8) {
        fputs(str + "\n", stderr)
    } else {
        fputs("{\"success\":false,\"error\":\"\(message)\"}\n", stderr)
    }
    exit(1)
}

func evenInt(_ v: Int) -> Int {
    let e = v - (v % 2)
    return max(2, e)
}

@inline(__always)
func clampU8(_ v: Double) -> UInt8 {
    if v <= 0.0 { return 0 }
    if v >= 255.0 { return 255 }
    return UInt8(v + 0.5)
}

// Fast Xorshift64 PRNG for organic sensor grain
struct FastRNG {
    var state: UInt64
    init(seed: UInt64 = UInt64.random(in: 1...UInt64.max)) {
        self.state = seed == 0 ? 0x9E3779B97F4A7C15 : seed
    }
    @inline(__always)
    mutating func next() -> UInt64 {
        var x = state
        x ^= x << 13
        x ^= x >> 7
        x ^= x << 17
        state = x
        return x
    }
    /// Returns roughly triangular-distributed value in [-1.0, 1.0]
    @inline(__always)
    mutating func nextTriangular() -> Double {
        let a = Double(next() & 0xFFFF) / 65535.0
        let b = Double(next() & 0xFFFF) / 65535.0
        return a - b
    }
}

// MARK: - 1. Inspect Image Metadata & AI Traces

func inspectImage(path: String) -> InspectResult {
    let url = URL(fileURLWithPath: path)
    guard let data = try? Data(contentsOf: url) else {
        fail("无法读取图片文件: \(path)")
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
        fail("不支持的图片格式")
    }

    let uti = (CGImageSourceGetType(source) as String?) ?? "unknown"
    let props = (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any]) ?? [:]

    let width = (props[kCGImagePropertyPixelWidth as String] as? Int) ?? 0
    let height = (props[kCGImagePropertyPixelHeight as String] as? Int) ?? 0

    var findings: [String] = []
    var summary: [String: String] = [:]
    var riskScore = 0
    var hasC2PA = false
    var hasCameraExif = false
    var isLivePhoto = false

    let scanData: Data
    if data.count <= 4_000_000 {
        scanData = data
    } else {
        var combined = Data()
        combined.append(data.prefix(1_000_000))
        combined.append(data.suffix(500_000))
        scanData = combined
    }
    let latinString = String(data: scanData, encoding: .isoLatin1) ?? ""
    let lowerString = latinString.lowercased()

    // Check C2PA / Content Credentials
    let c2paMarkers = ["c2pa", "jumb", "c2ma", "content credentials", "trainedalgorithmicmedia", "compositewithtrainedalgorithmicmedia"]
    for m in c2paMarkers {
        if lowerString.contains(m) {
            hasC2PA = true
            break
        }
    }
    if hasC2PA {
        findings.append("检测到 C2PA / AIGC 数字内容凭证（平台可直接识别为 AI 生图）")
        riskScore += 55
    }

    // Check AI generator keywords
    let aiKeywords: [(String, String)] = [
        ("midjourney", "Midjourney"),
        ("dall-e", "DALL-E"),
        ("dall·e", "DALL-E"),
        ("stable diffusion", "Stable Diffusion"),
        ("comfyui", "ComfyUI"),
        ("novelai", "NovelAI"),
        ("adobe firefly", "Adobe Firefly"),
        ("jimeng", "即梦 AI"),
        ("dreamina", "即梦 / Dreamina"),
        ("seedream", "Seedream / 豆包"),
        ("doubao", "豆包 AI"),
        ("kling", "可灵 AI"),
        ("synthid", "Google SynthID"),
        ("imagen", "Google Imagen"),
        ("flux", "Flux"),
        ("civitai", "Civitai"),
        ("aigc", "AIGC 标识"),
        ("ai_generated", "AI_Generated 标记"),
        ("digitalsourcetype", "IPTC DigitalSourceType"),
        ("negative prompt:", "SD Negative Prompt 参数"),
        ("cfg scale:", "SD CFG Scale 参数"),
        ("sampler:", "SD Sampler 参数"),
    ]
    var matchedKeywords: [String] = []
    for (needle, label) in aiKeywords {
        if lowerString.contains(needle) {
            matchedKeywords.append(label)
        }
    }
    if !matchedKeywords.isEmpty {
        let unique = Array(Set(matchedKeywords)).sorted()
        findings.append("检测到 AI 生成特征标签: \(unique.joined(separator: ", "))")
        riskScore += 45
    }

    if let tiff = props[kCGImagePropertyTIFFDictionary as String] as? [String: Any] {
        if let make = tiff[kCGImagePropertyTIFFMake as String] as? String {
            summary["设备厂商"] = make
            hasCameraExif = true
        }
        if let model = tiff[kCGImagePropertyTIFFModel as String] as? String {
            summary["拍摄设备"] = model
            hasCameraExif = true
        }
        if let sw = tiff[kCGImagePropertyTIFFSoftware as String] as? String {
            summary["处理软件"] = sw
            let swLower = sw.lowercased()
            if swLower.contains("photoshop") || swLower.contains("midjourney") || swLower.contains("python") || swLower.contains("pil") || swLower.contains("ai") || swLower.contains("gimp") || swLower.contains("stable") {
                findings.append("软件字段包含编辑/生成工具痕迹: \(sw)")
                riskScore += 20
            }
        }
        if let dt = tiff[kCGImagePropertyTIFFDateTime as String] as? String {
            summary["拍摄时间"] = dt
        }
    }

    if let exif = props[kCGImagePropertyExifDictionary as String] as? [String: Any] {
        if let lens = exif[kCGImagePropertyExifLensModel as String] as? String {
            summary["镜头信息"] = lens
            hasCameraExif = true
        }
        if let fnum = exif[kCGImagePropertyExifFNumber as String] as? Double {
            summary["光圈"] = String(format: "f/%.2f", fnum)
        }
        if let focal = exif[kCGImagePropertyExifFocalLength as String] as? Double {
            summary["焦距"] = String(format: "%.1fmm", focal)
        }
        if let userComment = exif[kCGImagePropertyExifUserComment as String] as? String, !userComment.isEmpty {
            summary["EXIF 备注"] = String(userComment.prefix(80))
            findings.append("包含 EXIF UserComment 字段（常见于 AI 参数写入）")
            riskScore += 20
        }
    }

    if let png = props[kCGImagePropertyPNGDictionary as String] as? [String: Any], !png.isEmpty {
        if let desc = png[kCGImagePropertyPNGDescription as String] as? String, !desc.isEmpty {
            findings.append("PNG 文本块包含嵌入描述信息")
            riskScore += 25
        }
        if let sw = png[kCGImagePropertyPNGSoftware as String] as? String, !sw.isEmpty {
            summary["PNG 软件"] = sw
            findings.append("PNG 块包含软件标记: \(sw)")
            riskScore += 15
        }
    }

    if let makerApple = props[kCGImagePropertyMakerAppleDictionary as String] as? [String: Any] {
        if makerApple["17"] != nil {
            isLivePhoto = true
            summary["实况标识"] = "已包含 Apple Live Photo UUID"
        }
    }

    if !hasCameraExif {
        findings.append("缺少真实手机/相机 EXIF 拍摄信息（纯导出图易触发平台风控）")
        riskScore += 25
    }

    let aiDims: Set<String> = ["1024x1024", "1024x1536", "1536x1024", "768x1024", "1024x768", "896x1152", "1152x896", "2048x2048", "1024x1792", "1792x1024", "512x512", "512x768"]
    if aiDims.contains("\(width)x\(height)") {
        findings.append("图片尺寸 (\(width)×\(height)) 为典型 AI 模型默认输出分辨率")
        riskScore += 15
    }

    if uti.lowercased().contains("png") {
        findings.append("PNG 格式常被 AI 工具直接导出，建议转为带真机 EXIF 的 JPG")
        riskScore += 10
    }

    riskScore = min(100, riskScore)
    let riskLevel: String
    if riskScore >= 50 {
        riskLevel = "high"
    } else if riskScore >= 20 {
        riskLevel = "medium"
    } else {
        riskLevel = "low"
    }

    summary["分辨率"] = "\(width) × \(height)"
    summary["文件大小"] = String(format: "%.1f KB", Double(data.count) / 1024.0)
    summary["原始格式"] = uti.components(separatedBy: ".").last?.uppercased() ?? uti

    return InspectResult(
        width: width,
        height: height,
        fileSize: data.count,
        format: uti,
        riskLevel: riskLevel,
        riskScore: riskScore,
        aiFindings: findings,
        metadataSummary: summary,
        hasC2PA: hasC2PA,
        hasCameraExif: hasCameraExif,
        isLivePhoto: isLivePhoto
    )
}

// MARK: - 2. Load CGImage with EXIF Orientation Normalized

func loadOrientedCGImage(from url: URL) -> CGImage {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
        fail("无法读取图片: \(url.path)")
    }
    let props = (CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any]) ?? [:]
    let orientation = (props[kCGImagePropertyOrientation as String] as? Int) ?? 1

    guard let rawImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        fail("无法解码图片像素: \(url.path)")
    }

    if orientation == 1 {
        return rawImage
    }

    let w = rawImage.width
    let h = rawImage.height
    let swapped = (orientation >= 5 && orientation <= 8)
    let outW = swapped ? h : w
    let outH = swapped ? w : h

    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: outW,
        height: outH,
        bitsPerComponent: 8,
        bytesPerRow: outW * 4,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return rawImage
    }

    switch orientation {
    case 2: // Flip horizontal
        ctx.translateBy(x: CGFloat(outW), y: 0)
        ctx.scaleBy(x: -1, y: 1)
    case 3: // Rotate 180
        ctx.translateBy(x: CGFloat(outW), y: CGFloat(outH))
        ctx.rotate(by: .pi)
    case 4: // Flip vertical
        ctx.translateBy(x: 0, y: CGFloat(outH))
        ctx.scaleBy(x: 1, y: -1)
    case 5:
        ctx.translateBy(x: CGFloat(outW), y: CGFloat(outH))
        ctx.rotate(by: .pi / 2)
        ctx.scaleBy(x: -1, y: 1)
    case 6: // Rotate 90 CW
        ctx.translateBy(x: 0, y: CGFloat(outH))
        ctx.rotate(by: -.pi / 2)
    case 7:
        ctx.translateBy(x: CGFloat(outW), y: 0)
        ctx.rotate(by: .pi / 2)
        ctx.scaleBy(x: 1, y: -1)
    case 8: // Rotate 90 CCW
        ctx.translateBy(x: CGFloat(outW), y: 0)
        ctx.rotate(by: .pi / 2)
    default:
        break
    }

    ctx.draw(rawImage, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage() ?? rawImage
}

// MARK: - 3. Build Realistic Camera Metadata

func buildMetadata(width: Int, height: Int, simulateCamera: Bool, cameraProfile: String, contentIdentifier: String?) -> [String: Any] {
    var metadata: [String: Any] = [:]

    if simulateCamera && cameraProfile != "none" {
        let now = Date()
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyy:MM:dd HH:mm:ss"
        formatter.locale = Locale(identifier: "en_US_POSIX")
        let dateStr = formatter.string(from: now)

        let model: String
        let lensModel: String
        let focalLength: Double
        let fNumber: Double
        let software: String

        switch cameraProfile {
        case "iphone15pro":
            model = "iPhone 15 Pro"
            lensModel = "iPhone 15 Pro back triple camera 6.765mm f/1.78"
            focalLength = 6.765
            fNumber = 1.78
            software = "17.6.1"
        case "iphone14pro":
            model = "iPhone 14 Pro"
            lensModel = "iPhone 14 Pro back triple camera 6.86mm f/1.78"
            focalLength = 6.86
            fNumber = 1.78
            software = "17.5.1"
        default: // iphone16pro
            model = "iPhone 16 Pro"
            lensModel = "iPhone 16 Pro back triple camera 6.765mm f/1.78"
            focalLength = 6.765
            fNumber = 1.78
            software = "18.1.1"
        }

        let isoChoices = [50, 64, 80, 100, 125]
        let iso = isoChoices[Int.random(in: 0..<isoChoices.count)]
        let exposureChoices = [1.0/60.0, 1.0/100.0, 1.0/120.0, 1.0/250.0]
        let exposure = exposureChoices[Int.random(in: 0..<exposureChoices.count)]

        metadata[kCGImagePropertyOrientation as String] = 1
        metadata[kCGImagePropertyTIFFDictionary as String] = [
            kCGImagePropertyTIFFMake as String: "Apple",
            kCGImagePropertyTIFFModel as String: model,
            kCGImagePropertyTIFFSoftware as String: software,
            kCGImagePropertyTIFFDateTime as String: dateStr,
            kCGImagePropertyTIFFXResolution as String: 72,
            kCGImagePropertyTIFFYResolution as String: 72,
            kCGImagePropertyTIFFResolutionUnit as String: 2
        ]
        metadata[kCGImagePropertyExifDictionary as String] = [
            kCGImagePropertyExifDateTimeOriginal as String: dateStr,
            kCGImagePropertyExifDateTimeDigitized as String: dateStr,
            kCGImagePropertyExifLensMake as String: "Apple",
            kCGImagePropertyExifLensModel as String: lensModel,
            kCGImagePropertyExifFocalLength as String: focalLength,
            kCGImagePropertyExifFocalLenIn35mmFilm as String: 24,
            kCGImagePropertyExifFNumber as String: fNumber,
            kCGImagePropertyExifExposureTime as String: exposure,
            kCGImagePropertyExifISOSpeedRatings as String: [iso],
            kCGImagePropertyExifColorSpace as String: 1,
            kCGImagePropertyExifPixelXDimension as String: width,
            kCGImagePropertyExifPixelYDimension as String: height,
            kCGImagePropertyExifVersion as String: [2, 3, 2],
            kCGImagePropertyExifWhiteBalance as String: 0,
            kCGImagePropertyExifExposureMode as String: 0,
            kCGImagePropertyExifMeteringMode as String: 5,
            kCGImagePropertyExifFlash as String: 16
        ]
    }

    if let cid = contentIdentifier, !cid.isEmpty {
        metadata[kCGImagePropertyMakerAppleDictionary as String] = [
            "17": cid
        ]
    }

    return metadata
}

// MARK: - 4. Clean AI Watermarks (Pure CoreGraphics + Direct Pixel Processing)

func cleanImage(inputURL: URL, outputURL: URL, options: CleanOptions) -> (width: Int, height: Int, summary: [String]) {
    let srcImage = loadOrientedCGImage(from: inputURL)
    let origW = CGFloat(srcImage.width)
    let origH = CGFloat(srcImage.height)
    var summary: [String] = []

    let cropRatio: CGFloat
    let rotateDeg: CGFloat
    let grainAmplitude: Double // pixel delta in 0..255
    let toneJitter: Double     // contrast/brightness/color jitter
    let doublePassJPEG: Bool
    let resampleScale: CGFloat

    switch options.strength {
    case "light":
        cropRatio = 0.004
        rotateDeg = 0.0
        grainAmplitude = 1.6
        toneJitter = 0.005
        doublePassJPEG = false
        resampleScale = 1.0
        summary.append("轻度无损去水印模式：保留最高画质")
    case "strong":
        cropRatio = 0.020
        rotateDeg = CGFloat.random(in: 0.22...0.38) * (Bool.random() ? 1 : -1)
        grainAmplitude = 4.2
        toneJitter = 0.018
        doublePassJPEG = true
        resampleScale = 0.985
        summary.append("强力去暗水印模式：深度打散频域与像素指纹")
    default: // standard
        cropRatio = 0.010
        rotateDeg = CGFloat.random(in: 0.10...0.20) * (Bool.random() ? 1 : -1)
        grainAmplitude = 2.6
        toneJitter = 0.011
        doublePassJPEG = true
        resampleScale = 0.992
        summary.append("标准去暗水印模式：平衡画质与抗检测能力")
    }

    // Compute clean output dimensions (micro-crop + slight random offset to break AI standard resolutions)
    let extraForRot = abs(rotateDeg) > 0.001 ? 0.008 : 0.0
    let totalCrop = cropRatio + extraForRot
    let zoomFactor = 1.0 / (1.0 - 2.0 * totalCrop)
    let randDeltaW = Int.random(in: 1...5)
    let randDeltaH = Int.random(in: 1...5)
    let outW = max(64, Int(round(origW * (1.0 - 2.0 * totalCrop) * resampleScale)) - randDeltaW)
    let outH = max(64, Int(round(origH * (1.0 - 2.0 * totalCrop) * resampleScale)) - randDeltaH)

    // Allocate RGBA buffer
    let bytesPerRow = outW * 4
    var pixels = [UInt8](repeating: 255, count: outH * bytesPerRow)
    let colorSpace = CGColorSpaceCreateDeviceRGB()

    let rendered: CGImage = pixels.withUnsafeMutableBytes { rawBuf -> CGImage in
        guard let ctx = CGContext(
            data: rawBuf.baseAddress,
            width: outW,
            height: outH,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else {
            fail("创建图像渲染上下文失败")
        }

        ctx.interpolationQuality = .high
        ctx.setShouldAntialias(true)

        // Draw centered with micro-zoom and micro-rotation
        ctx.translateBy(x: CGFloat(outW) * 0.5, y: CGFloat(outH) * 0.5)
        if abs(rotateDeg) > 0.001 {
            ctx.rotate(by: rotateDeg * .pi / 180.0)
        }
        let drawW = CGFloat(outW) * zoomFactor
        let drawH = CGFloat(outH) * zoomFactor
        ctx.draw(srcImage, in: CGRect(x: -drawW * 0.5, y: -drawH * 0.5, width: drawW, height: drawH))

        // Direct pixel-level tone jitter + natural sensor grain (disrupts LSB, statistical & high-freq watermarks)
        let contrast = 1.0 + Double.random(in: -toneJitter...toneJitter)
        let bright = Double.random(in: -toneJitter...toneJitter) * 140.0
        let rScale = 1.0 + Double.random(in: -toneJitter * 0.5...toneJitter * 0.5)
        let gScale = 1.0 + Double.random(in: -toneJitter * 0.3...toneJitter * 0.3)
        let bScale = 1.0 + Double.random(in: -toneJitter * 0.5...toneJitter * 0.5)

        var rng = FastRNG()
        let ptr = rawBuf.bindMemory(to: UInt8.self)
        let totalPixels = outW * outH
        for i in 0..<totalPixels {
            let idx = i * 4
            // Subtle luminance-correlated organic grain + tiny chroma grain
            let lumNoise = rng.nextTriangular() * grainAmplitude
            let r = (Double(ptr[idx]) - 128.0) * contrast * rScale + 128.0 + bright + lumNoise + rng.nextTriangular() * (grainAmplitude * 0.25)
            let g = (Double(ptr[idx + 1]) - 128.0) * contrast * gScale + 128.0 + bright + lumNoise + rng.nextTriangular() * (grainAmplitude * 0.2)
            let b = (Double(ptr[idx + 2]) - 128.0) * contrast * bScale + 128.0 + bright + lumNoise + rng.nextTriangular() * (grainAmplitude * 0.25)
            ptr[idx] = clampU8(r)
            ptr[idx + 1] = clampU8(g)
            ptr[idx + 2] = clampU8(b)
        }

        guard let img = ctx.makeImage() else {
            fail("生成净化图像失败")
        }
        return img
    }

    if abs(rotateDeg) > 0.001 {
        summary.append(String(format: "微几何扰动：旋转 %.2f° 并裁切重构分辨率 (%d×%d)", rotateDeg, outW, outH))
    } else {
        summary.append("微裁切重构分辨率 (\(outW)×\(outH))：消除 AI 默认尺寸特征")
    }
    summary.append("像素级微影调扰动 + 自然感光噪点：打散 LSB 隐写与高频暗水印")

    var cgImage = rendered

    // Intermediate DCT re-compression pass to disrupt DCT-domain watermarks
    if doublePassJPEG {
        let midData = NSMutableData()
        if let midDest = CGImageDestinationCreateWithData(midData, UTType.jpeg.identifier as CFString, 1, nil) {
            let midQuality = options.strength == "strong" ? 0.90 : 0.93
            CGImageDestinationAddImage(midDest, cgImage, [
                kCGImageDestinationLossyCompressionQuality as String: midQuality
            ] as CFDictionary)
            if CGImageDestinationFinalize(midDest),
               let midSrc = CGImageSourceCreateWithData(midData as CFData, nil),
               let redecoded = CGImageSourceCreateImageAtIndex(midSrc, 0, nil) {
                cgImage = redecoded
                summary.append("二次 DCT 重编码：有效打散频域暗水印")
            }
        }
    }

    // Write final clean JPG with zero original chunks + simulated camera EXIF + optional Apple Live Photo UUID
    var destProps = buildMetadata(
        width: outW,
        height: outH,
        simulateCamera: options.simulateCamera,
        cameraProfile: options.cameraProfile,
        contentIdentifier: options.contentIdentifier
    )
    destProps[kCGImageDestinationLossyCompressionQuality as String] = options.jpegQuality

    guard let dest = CGImageDestinationCreateWithURL(outputURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
        fail("无法创建输出 JPG 文件: \(outputURL.path)")
    }
    CGImageDestinationAddImage(dest, cgImage, destProps as CFDictionary)
    guard CGImageDestinationFinalize(dest) else {
        fail("写入输出 JPG 失败")
    }

    summary.append("已彻底剥离原始 C2PA / XMP / PNG 文本块 / AI 元数据")
    if options.simulateCamera && options.cameraProfile != "none" {
        summary.append("已写入真机拍摄 EXIF 信息 (\(options.cameraProfile.uppercased()))")
    }

    return (outW, outH, summary)
}

// MARK: - 5. Video Renderer (Pure CoreGraphics -> CVPixelBuffer -> AVAssetWriter)

func renderMotionVideo(
    stillImageURL: URL,
    outputVideoURL: URL,
    fileType: AVFileType,
    motion: String,
    duration: Double,
    fps: Int,
    contentIdentifier: String?
) throws {
    let cgImage = loadOrientedCGImage(from: stillImageURL)
    let srcW = CGFloat(cgImage.width)
    let srcH = CGFloat(cgImage.height)

    // Cap long edge at 1440px for optimal iOS / Xiaohongshu Live Photo compatibility
    let maxEdge: CGFloat = 1440.0
    let scaleToVideo = min(1.0, maxEdge / max(srcW, srcH))
    let vidW = evenInt(Int(round(srcW * scaleToVideo)))
    let vidH = evenInt(Int(round(srcH * scaleToVideo)))

    if FileManager.default.fileExists(atPath: outputVideoURL.path) {
        try FileManager.default.removeItem(at: outputVideoURL)
    }

    let writer = try AVAssetWriter(outputURL: outputVideoURL, fileType: fileType)

    // Apple Live Photo .MOV top-level content identifier
    if fileType == .mov, let cid = contentIdentifier {
        let item = AVMutableMetadataItem()
        item.keySpace = .quickTimeMetadata
        item.key = "com.apple.quicktime.content.identifier" as NSString
        item.value = cid as NSString
        item.dataType = kCMMetadataBaseDataType_UTF8 as String
        writer.metadata = [item]
    }

    let bitrate = max(3_500_000, vidW * vidH * 4)
    let videoSettings: [String: Any] = [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: vidW,
        AVVideoHeightKey: vidH,
        AVVideoCompressionPropertiesKey: [
            AVVideoAverageBitRateKey: bitrate,
            AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            AVVideoMaxKeyFrameIntervalKey: fps
        ]
    ]

    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    videoInput.expectsMediaDataInRealTime = false

    let pixelBufferAttrs: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: vidW,
        kCVPixelBufferHeightKey as String: vidH,
        kCVPixelBufferCGImageCompatibilityKey as String: true,
        kCVPixelBufferCGBitmapContextCompatibilityKey as String: true
    ]
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
        assetWriterInput: videoInput,
        sourcePixelBufferAttributes: pixelBufferAttrs
    )
    writer.add(videoInput)

    // Timed metadata track for Apple Live Photo (still-image-time)
    var metadataInput: AVAssetWriterInput? = nil
    var metadataAdaptor: AVAssetWriterInputMetadataAdaptor? = nil
    if fileType == .mov && contentIdentifier != nil {
        let spec: [String: Any] = [
            kCMMetadataFormatDescriptionMetadataSpecificationKey_Identifier as String: "mdta/com.apple.quicktime.still-image-time",
            kCMMetadataFormatDescriptionMetadataSpecificationKey_DataType as String: kCMMetadataBaseDataType_SInt8 as String
        ]
        var formatDesc: CMFormatDescription? = nil
        CMMetadataFormatDescriptionCreateWithMetadataSpecifications(
            allocator: kCFAllocatorDefault,
            metadataType: kCMMetadataFormatType_Boxed,
            metadataSpecifications: [spec] as CFArray,
            formatDescriptionOut: &formatDesc
        )
        if let fd = formatDesc {
            let mInput = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: fd)
            mInput.expectsMediaDataInRealTime = false
            let mAdaptor = AVAssetWriterInputMetadataAdaptor(assetWriterInput: mInput)
            writer.add(mInput)
            metadataInput = mInput
            metadataAdaptor = mAdaptor
        }
    }

    guard writer.startWriting() else {
        throw writer.error ?? NSError(domain: "MediaEngine", code: 1, userInfo: [NSLocalizedDescriptionKey: "AVAssetWriter 启动失败"])
    }
    writer.startSession(atSourceTime: .zero)

    let totalFrames = max(15, Int(round(duration * Double(fps))))
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let targetW = CGFloat(vidW)
    let targetH = CGFloat(vidH)
    let baseFitScale = max(targetW / srcW, targetH / srcH)
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

    for frameIdx in 0..<totalFrames {
        while !videoInput.isReadyForMoreMediaData {
            Thread.sleep(forTimeInterval: 0.005)
        }

        let t = totalFrames > 1 ? Double(frameIdx) / Double(totalFrames - 1) : 0.0
        let ease = 0.5 - 0.5 * cos(t * Double.pi)

        var zoom: CGFloat = 1.0
        var offsetX: CGFloat = 0.0
        var offsetY: CGFloat = 0.0

        switch motion {
        case "zoom_in":
            zoom = 1.0 + 0.065 * CGFloat(ease)
        case "zoom_out":
            zoom = 1.065 - 0.065 * CGFloat(ease)
        case "pan_lr":
            zoom = 1.06
            offsetX = CGFloat((ease - 0.5) * 0.045)
        case "handheld":
            zoom = 1.028 + 0.006 * CGFloat(sin(t * Double.pi * 2.0))
            offsetX = CGFloat(sin(t * Double.pi * 2.0) * 0.007 + cos(t * Double.pi * 3.0) * 0.003)
            offsetY = CGFloat(cos(t * Double.pi * 2.0) * 0.006 + sin(t * Double.pi * 4.0) * 0.002)
        case "static":
            zoom = 1.0
        default: // subtle_breath
            let breath = sin(t * Double.pi)
            zoom = 1.0 + 0.018 * CGFloat(breath)
        }

        var pbOut: CVPixelBuffer? = nil
        guard let pool = adaptor.pixelBufferPool,
              CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pbOut) == kCVReturnSuccess,
              let pixelBuffer = pbOut else {
            throw NSError(domain: "MediaEngine", code: 2, userInfo: [NSLocalizedDescriptionKey: "创建视频帧缓冲区失败"])
        }

        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        if let baseAddr = CVPixelBufferGetBaseAddress(pixelBuffer) {
            let bpr = CVPixelBufferGetBytesPerRow(pixelBuffer)
            if let ctx = CGContext(
                data: baseAddr,
                width: vidW,
                height: vidH,
                bitsPerComponent: 8,
                bytesPerRow: bpr,
                space: colorSpace,
                bitmapInfo: bitmapInfo
            ) {
                ctx.interpolationQuality = .high
                let totalScale = baseFitScale * zoom
                let drawW = srcW * totalScale
                let drawH = srcH * totalScale
                let dx = (targetW - drawW) * 0.5 + offsetX * targetW
                let dy = (targetH - drawH) * 0.5 + offsetY * targetH
                ctx.draw(cgImage, in: CGRect(x: dx, y: dy, width: drawW, height: drawH))
            }
        }
        CVPixelBufferUnlockBaseAddress(pixelBuffer, [])

        let pts = CMTime(value: CMTimeValue(frameIdx), timescale: CMTimeScale(fps))
        adaptor.append(pixelBuffer, withPresentationTime: pts)
    }

    videoInput.markAsFinished()

    if let mInput = metadataInput, let mAdaptor = metadataAdaptor {
        while !mInput.isReadyForMoreMediaData {
            Thread.sleep(forTimeInterval: 0.005)
        }
        let stillItem = AVMutableMetadataItem()
        stillItem.keySpace = .quickTimeMetadata
        stillItem.key = "com.apple.quicktime.still-image-time" as NSString
        stillItem.value = NSNumber(value: Int8(0))
        stillItem.dataType = kCMMetadataBaseDataType_SInt8 as String

        let midFrame = totalFrames / 2
        let timeRange = CMTimeRange(
            start: CMTime(value: CMTimeValue(midFrame), timescale: CMTimeScale(fps)),
            duration: CMTime(value: 1, timescale: CMTimeScale(fps))
        )
        let group = AVTimedMetadataGroup(items: [stillItem], timeRange: timeRange)
        mAdaptor.append(group)
        mInput.markAsFinished()
    }

    let sem = DispatchSemaphore(value: 0)
    writer.finishWriting {
        sem.signal()
    }
    sem.wait()

    if writer.status != .completed {
        throw writer.error ?? NSError(domain: "MediaEngine", code: 3, userInfo: [NSLocalizedDescriptionKey: "导出视频失败"])
    }
}

// MARK: - 6. Create Android / HarmonyOS Motion Photo (Single JPG + XMP + Appended MP4)

func createAndroidMotionPhoto(stillJPGURL: URL, mp4URL: URL, outputMotionJPGURL: URL) throws {
    let jpgData = try Data(contentsOf: stillJPGURL)
    let mp4Data = try Data(contentsOf: mp4URL)
    let mp4Length = mp4Data.count

    guard jpgData.count > 4, jpgData[0] == 0xFF, jpgData[1] == 0xD8 else {
        throw NSError(domain: "MediaEngine", code: 10, userInfo: [NSLocalizedDescriptionKey: "无效的 JPG 文件"])
    }

    let xmpXML = """
    <x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 5.1.0-jc003">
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
          GCamera:MicroVideoOffset="\(mp4Length)"
          GCamera:MicroVideoPresentationTimestampUs="0">
          <Container:Directory>
            <rdf:Seq>
              <rdf:li rdf:parseType="Resource">
                <Container:Item
                  Item:Mime="image/jpeg"
                  Item:Semantic="Primary"
                  Item:Length="0"
                  Item:Padding="0"/>
              </rdf:li>
              <rdf:li rdf:parseType="Resource">
                <Container:Item
                  Item:Mime="video/mp4"
                  Item:Semantic="MotionPhoto"
                  Item:Length="\(mp4Length)"
                  Item:Padding="0"/>
              </rdf:li>
            </rdf:Seq>
          </Container:Directory>
        </rdf:Description>
      </rdf:RDF>
    </x:xmpmeta>
    """

    let xmpHeader = Data("http://ns.adobe.com/xap/1.0/\0".utf8)
    let xmpBody = Data(xmpXML.utf8)
    let payloadLength = xmpHeader.count + xmpBody.count + 2

    var app1Segment = Data()
    app1Segment.append(0xFF)
    app1Segment.append(0xE1)
    app1Segment.append(UInt8((payloadLength >> 8) & 0xFF))
    app1Segment.append(UInt8(payloadLength & 0xFF))
    app1Segment.append(xmpHeader)
    app1Segment.append(xmpBody)

    var combined = Data()
    combined.append(jpgData.prefix(2))
    combined.append(app1Segment)
    combined.append(jpgData.dropFirst(2))
    combined.append(mp4Data)

    try combined.write(to: outputMotionJPGURL)
}

// MARK: - CLI Entry Point

let args = CommandLine.arguments
if args.count < 2 {
    fail("用法: media_engine <inspect|clean|live> ...")
}

let cmd = args[1]

switch cmd {
case "inspect":
    guard args.count >= 3 else { fail("缺少图片路径") }
    let res = inspectImage(path: args[2])
    printJSON(res)

case "clean":
    guard args.count >= 4 else { fail("用法: media_engine clean <input> <output_jpg> [options_json]") }
    let inputURL = URL(fileURLWithPath: args[2])
    let outputURL = URL(fileURLWithPath: args[3])
    var opts = CleanOptions()
    if args.count >= 5, let data = args[4].data(using: .utf8),
       let decoded = try? JSONDecoder().decode(CleanOptions.self, from: data) {
        opts = decoded
    }
    let (w, h, summary) = cleanImage(inputURL: inputURL, outputURL: outputURL, options: opts)
    let size = (try? FileManager.default.attributesOfItem(atPath: outputURL.path)[.size] as? Int) ?? 0
    let result = ProcessResult(
        success: true,
        files: [OutputFileInfo(kind: "clean_jpg", filename: outputURL.lastPathComponent, path: outputURL.path, size: size)],
        contentIdentifier: opts.contentIdentifier,
        width: w,
        height: h,
        cleanedSummary: summary
    )
    printJSON(result)

case "live":
    guard args.count >= 5 else { fail("用法: media_engine live <input> <output_dir> <base_name> [options_json]") }
    let inputURL = URL(fileURLWithPath: args[2])
    let outputDir = URL(fileURLWithPath: args[3])
    let baseName = args[4]
    var opts = LiveOptions()
    if args.count >= 6, let data = args[5].data(using: .utf8),
       let decoded = try? JSONDecoder().decode(LiveOptions.self, from: data) {
        opts = decoded
    }

    try? FileManager.default.createDirectory(at: outputDir, withIntermediateDirectories: true)

    let wantApple = (opts.format == "apple" || opts.format == "both")
    let wantAndroid = (opts.format == "android" || opts.format == "both")
    let assetUUID = wantApple ? UUID().uuidString : nil

    var files: [OutputFileInfo] = []
    var cleanSummary: [String] = []
    var outW = 0
    var outH = 0

    let appleJpgURL = outputDir.appendingPathComponent("\(baseName)_Live.JPG")
    let tempStillURL = outputDir.appendingPathComponent("\(baseName)_still_tmp.jpg")
    let targetStillURL = wantApple ? appleJpgURL : tempStillURL

    var cOpts = opts.cleanOptions
    cOpts.contentIdentifier = assetUUID
    if opts.cleanFirst {
        let (w, h, summary) = cleanImage(inputURL: inputURL, outputURL: targetStillURL, options: cOpts)
        outW = w
        outH = h
        cleanSummary = summary
    } else {
        cOpts.strength = "light"
        let (w, h, summary) = cleanImage(inputURL: inputURL, outputURL: targetStillURL, options: cOpts)
        outW = w
        outH = h
        cleanSummary = summary
    }

    if wantApple {
        let movURL = outputDir.appendingPathComponent("\(baseName)_Live.MOV")
        do {
            try renderMotionVideo(
                stillImageURL: appleJpgURL,
                outputVideoURL: movURL,
                fileType: .mov,
                motion: opts.motion,
                duration: max(1.0, min(5.0, opts.duration)),
                fps: max(24, min(60, opts.fps)),
                contentIdentifier: assetUUID
            )
        } catch {
            fail("生成 Apple Live Photo MOV 失败: \(error.localizedDescription)")
        }
        let jpgSize = (try? FileManager.default.attributesOfItem(atPath: appleJpgURL.path)[.size] as? Int) ?? 0
        let movSize = (try? FileManager.default.attributesOfItem(atPath: movURL.path)[.size] as? Int) ?? 0
        files.append(OutputFileInfo(kind: "live_jpg", filename: appleJpgURL.lastPathComponent, path: appleJpgURL.path, size: jpgSize))
        files.append(OutputFileInfo(kind: "live_mov", filename: movURL.lastPathComponent, path: movURL.path, size: movSize))
    }

    if wantAndroid {
        let tmpMP4URL = outputDir.appendingPathComponent("\(baseName)_tmp.mp4")
        let motionJPGURL = outputDir.appendingPathComponent("\(baseName)_Motion.jpg")
        do {
            try renderMotionVideo(
                stillImageURL: targetStillURL,
                outputVideoURL: tmpMP4URL,
                fileType: .mp4,
                motion: opts.motion,
                duration: max(1.0, min(5.0, opts.duration)),
                fps: max(24, min(60, opts.fps)),
                contentIdentifier: nil
            )
            try createAndroidMotionPhoto(stillJPGURL: targetStillURL, mp4URL: tmpMP4URL, outputMotionJPGURL: motionJPGURL)
            try? FileManager.default.removeItem(at: tmpMP4URL)
        } catch {
            fail("生成安卓/鸿蒙动态照片失败: \(error.localizedDescription)")
        }
        let mSize = (try? FileManager.default.attributesOfItem(atPath: motionJPGURL.path)[.size] as? Int) ?? 0
        files.append(OutputFileInfo(kind: "motion_jpg", filename: motionJPGURL.lastPathComponent, path: motionJPGURL.path, size: mSize))
    }

    if !wantApple {
        try? FileManager.default.removeItem(at: tempStillURL)
    }

    let result = ProcessResult(
        success: true,
        files: files,
        contentIdentifier: assetUUID,
        width: outW,
        height: outH,
        cleanedSummary: cleanSummary
    )
    printJSON(result)

default:
    fail("未知子命令: \(cmd)")
}
