import Foundation
import ImageIO
import CoreGraphics
import CryptoKit
import Vision
import Darwin
import CoreML

struct Box: Encodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}
struct Observation: Encodable {
    let text: String
    let confidence: Float
    let bbox: Box
}
struct Result: Encodable {
    let schema = 1
    let engine = "apple-vision"
    let engine_revision: Int
    let cpu_only: Bool?
    let source_sha256: String
    let languages: [String]
    let observations: [Observation]
}
struct Failure: Encodable {
    let schema = 1
    let error: String
}
func emit<T: Encodable>(_ item: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    if let data = try? encoder.encode(item) {
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([10]))
    }
}
func fail(_ reason: String, code: Int32 = 2) -> Never {
    emit(Failure(error: reason))
    exit(code)
}
guard CommandLine.arguments.count == 1 else { fail("arguments_not_supported") }
// The original manual CLI keeps its default device choice and output shape.
// The worker invokes the binary directly and owns its lifetime. A killed
// parent cannot leave Vision running after the next database lease starts.
let parent = ProcessInfo.processInfo.environment["PHARMACY_OCR_WORKER_PID"]
var parentExit: DispatchSourceProcess?
if let parent {
    guard let pid = pid_t(parent), pid > 1, getppid() == pid else { exit(4) }
    let watch = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .global())
    watch.setEventHandler { exit(4) }
    watch.resume()
    parentExit = watch
    guard getppid() == pid else { exit(4) }
}
let limit = 10 * 1_024 * 1_024
var raw = Data()
do {
    while raw.count <= limit {
        guard let chunk = try FileHandle.standardInput.read(upToCount: min(65_536, limit + 1 - raw.count)), !chunk.isEmpty else { break }
        raw.append(chunk)
    }
} catch { fail("input_read_failed") }
guard !raw.isEmpty else { fail("empty_image") }
guard raw.count <= limit else { fail("image_too_large") }
let magic = Array(raw.prefix(8))
let png = magic == [137, 80, 78, 71, 13, 10, 26, 10]
let jpg = Array(magic.prefix(3)) == [255, 216, 255]
guard png || jpg else { fail("unsupported_image_format") }
let noCache = [kCGImageSourceShouldCache: false] as CFDictionary
guard let source = CGImageSourceCreateWithData(raw as CFData, noCache),
      CGImageSourceGetCount(source) == 1,
      let sourceType = CGImageSourceGetType(source),
      (sourceType as String) == (png ? "public.png" : "public.jpeg"),
      let props = CGImageSourceCopyPropertiesAtIndex(source, 0, noCache) as? [CFString: Any],
      let w = props[kCGImagePropertyPixelWidth] as? Int,
      let h = props[kCGImagePropertyPixelHeight] as? Int, w > 0, h > 0
else { fail("invalid_image") }
guard w <= 10_000, h <= 10_000, w * h <= 32_000_000 else { fail("image_dimensions_exceeded") }

let options = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceShouldCacheImmediately: true,
    kCGImageSourceThumbnailMaxPixelSize: 2500
] as CFDictionary
guard let oriented = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { fail("image_decode_failed") }
guard CGImageSourceGetStatus(source) == .statusComplete else { fail("incomplete_image") }
let req = VNRecognizeTextRequest()
req.revision = VNRecognizeTextRequestRevision3
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false
do {
    let supported = try req.supportedRecognitionLanguages()
    let languages = ["zh-Hant", "en-US"].filter { supported.contains($0) }
    guard languages.contains("zh-Hant"), languages.contains("en-US") else {
        fail("required_languages_unavailable", code: 3)
    }
    req.recognitionLanguages = languages
    if parent != nil {
        req.preferBackgroundProcessing = true
        if #available(macOS 14.0, *) {
            let stages = try req.supportedComputeStageDevices
            guard !stages.isEmpty else { fail("no_cpu_stage") }
            for (stage, devices) in stages {
                guard let cpu = devices.first(where: { if case .cpu = $0 { return true }; return false })
                else { fail("cpu_unavailable") }
                req.setComputeDevice(cpu, for: stage)
                guard case .cpu? = req.computeDevice(for: stage) else { fail("cpu_unavailable") }
            }
        } else {
            req.usesCPUOnly = true
        }
    }
    try VNImageRequestHandler(cgImage: oriented, options: [:]).perform([req])
    let lines: [Observation] = (req.results ?? []).prefix(120).compactMap { record in
        guard let c = record.topCandidates(1).first, c.confidence.isFinite else { return nil }
        let rawText = c.string.trimmingCharacters(in: .whitespacesAndNewlines)
        let text = String(rawText.prefix(512))
        guard !text.isEmpty else { return nil }
        let r = record.boundingBox.standardized.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
        guard !r.isNull, !r.isEmpty, r.origin.x.isFinite, r.origin.y.isFinite,
              r.width.isFinite, r.height.isFinite else { return nil }
        // Vision uses a bottom-left origin. Return top-left normalized coordinates in oriented image.
        let y = max(0, 1.0 - Double(r.maxY))
        return Observation(text: text, confidence: c.confidence, bbox: Box(x: Double(r.minX), y: y, width: Double(r.width), height: Double(r.height)))
    }
    let hash = SHA256.hash(data: raw).map { String(format: "%02x", $0) }.joined()
    emit(Result(engine_revision: req.revision, cpu_only: parent == nil ? nil : true,
                source_sha256: hash, languages: languages, observations: lines))
} catch { fail("vision_recognition_failed", code: 3) }
