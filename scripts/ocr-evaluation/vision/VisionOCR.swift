import Foundation
import ImageIO
import CoreGraphics
import CryptoKit
import Vision
import Darwin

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
    emit(Result(engine_revision: req.revision, source_sha256: hash, languages: languages, observations: lines))
} catch { fail("vision_recognition_failed", code: 3) }
