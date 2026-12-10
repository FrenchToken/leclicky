// openclicky-helper — optional native bridge for OpenClicky (D2).
// Protocol: one JSON object per line on stdin; one JSON object per line on stdout.
//   request  {"id":1,"cmd":"permissions","args":{}}
//   response {"id":1,"ok":true,"value":{...}}  or  {"id":1,"ok":false,"reason":"..."}
// Commands: permissions, frontmostApp, axWebAreaFrame {pid}, axSummary, captureDisplay {displayId, excludePid}.
// Coordinates: global points, top-left of the primary display, y down (same as Electron DIP).
// The helper never prompts for a permission; it reports it missing.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - Output

let outLock = NSLock()

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    outLock.lock()
    FileHandle.standardOutput.write(line.data(using: .utf8)!)
    outLock.unlock()
}

func ok(_ id: Any, _ value: Any) { emit(["id": id, "ok": true, "value": value]) }
func refuse(_ id: Any, _ reason: String) { emit(["id": id, "ok": false, "reason": reason]) }

func rectJSON(_ r: CGRect) -> [String: Double] {
    ["x": Double(r.origin.x), "y": Double(r.origin.y), "width": Double(r.size.width), "height": Double(r.size.height)]
}

// MARK: - Permissions

func screenGranted() -> Bool { CGPreflightScreenCaptureAccess() }
func axGranted() -> Bool { AXIsProcessTrusted() }

// MARK: - Accessibility helpers

func axAttr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, name as CFString, &v)
    return err == .success ? v : nil
}

func axString(_ el: AXUIElement, _ name: String) -> String? { axAttr(el, name) as? String }

func axFrame(_ el: AXUIElement) -> CGRect? {
    guard let posV = axAttr(el, kAXPositionAttribute as String), let sizeV = axAttr(el, kAXSizeAttribute as String) else { return nil }
    var p = CGPoint.zero, s = CGSize.zero
    guard CFGetTypeID(posV) == AXValueGetTypeID(), CFGetTypeID(sizeV) == AXValueGetTypeID() else { return nil }
    AXValueGetValue(posV as! AXValue, .cgPoint, &p)
    AXValueGetValue(sizeV as! AXValue, .cgSize, &s)
    return CGRect(origin: p, size: s)
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    (axAttr(el, kAXChildrenAttribute as String) as? [AXUIElement]) ?? []
}

/// Breadth-first search for the first element with the given role, bounded in depth and count.
func findRole(_ root: AXUIElement, role: String, maxDepth: Int = 12, maxNodes: Int = 4000) -> AXUIElement? {
    var queue: [(AXUIElement, Int)] = [(root, 0)]
    var visited = 0
    while !queue.isEmpty && visited < maxNodes {
        let (el, depth) = queue.removeFirst()
        visited += 1
        if axString(el, kAXRoleAttribute as String) == role { return el }
        if depth < maxDepth { for c in axChildren(el) { queue.append((c, depth + 1)) } }
    }
    return nil
}

func axWebAreaFrame(pid: pid_t) -> Result<CGRect, String> {
    guard axGranted() else { return .failure("accessibility permission not granted") }
    let app = AXUIElementCreateApplication(pid)
    // Chrome builds its web accessibility tree only when an assistive client asks for it.
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    var window: AnyObject? = axAttr(app, kAXFocusedWindowAttribute as String)
    if window == nil { window = (axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first }
    guard let win = window else { return .failure("no window for pid \(pid)") }
    // The tree may need a moment after AXManualAccessibility is set.
    for _ in 0..<10 {
        if let web = findRole(win as! AXUIElement, role: "AXWebArea"), let f = axFrame(web), f.width > 0, f.height > 0 {
            return .success(f)
        }
        Thread.sleep(forTimeInterval: 0.05)
    }
    return .failure("AXWebArea not found for pid \(pid)")
}

func axSummary(limit: Int = 80) -> Result<[[String: Any]], String> {
    guard axGranted() else { return .failure("accessibility permission not granted") }
    guard let front = NSWorkspace.shared.frontmostApplication else { return .failure("no frontmost application") }
    let app = AXUIElementCreateApplication(front.processIdentifier)
    guard let winV = axAttr(app, kAXFocusedWindowAttribute as String) else { return .failure("frontmost app has no focused window") }
    var out: [[String: Any]] = []
    var queue: [(AXUIElement, Int)] = [(winV as! AXUIElement, 0)]
    while !queue.isEmpty && out.count < limit {
        let (el, depth) = queue.removeFirst()
        let role = axString(el, kAXRoleAttribute as String) ?? "AXUnknown"
        var item: [String: Any] = ["role": role]
        let title = axString(el, kAXTitleAttribute as String) ?? axString(el, kAXDescriptionAttribute as String)
        if let t = title, !t.isEmpty { item["title"] = String(t.prefix(120)) }
        if let f = axFrame(el) { item["globalRect"] = rectJSON(f) }
        if depth > 0 { out.append(item) }
        if depth < 4 { for c in axChildren(el) { queue.append((c, depth + 1)) } }
    }
    return .success(out)
}

// MARK: - Frontmost app

func frontmostApp() -> Result<[String: Any], String> {
    guard let app = NSWorkspace.shared.frontmostApplication else { return .failure("no frontmost application") }
    return .success([
        "name": app.localizedName ?? "unknown",
        "bundleId": app.bundleIdentifier ?? "",
        "pid": Int(app.processIdentifier),
    ])
}

// MARK: - Capture (ScreenCaptureKit, our windows excluded)

func pngData(_ image: CGImage) -> Data? {
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return data as Data
}

func captureDisplay(displayId: String, excludePid: pid_t) -> Result<[String: Any], String> {
    guard screenGranted() else { return .failure("screen recording permission not granted") }
    guard let wanted = UInt32(displayId) else { return .failure("bad displayId \(displayId)") }
    let sem = DispatchSemaphore(value: 0)
    var result: Result<[String: Any], String> = .failure("capture did not run")
    Task {
        defer { sem.signal() }
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == wanted }) else {
                result = .failure("display \(displayId) not found"); return
            }
            let excluded = content.applications.filter { $0.processID == excludePid || $0.processID == getpid() }
            let filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])
            let bounds = CGDisplayBounds(display.displayID)
            let modeWidth = CGDisplayPixelsWide(display.displayID)
            let scale = bounds.width > 0 ? max(1.0, Double(CGDisplayCopyDisplayMode(display.displayID)?.pixelWidth ?? modeWidth) / Double(bounds.width)) : 1.0
            let config = SCStreamConfiguration()
            config.width = Int(Double(bounds.width) * scale)
            config.height = Int(Double(bounds.height) * scale)
            config.showsCursor = false
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            guard let png = pngData(image) else { result = .failure("PNG encoding failed"); return }
            result = .success([
                "pngBase64": png.base64EncodedString(),
                "frame": [
                    "frameId": "frame_native_\(UInt64(Date().timeIntervalSince1970 * 1000))",
                    "displayId": displayId,
                    "captureRectGlobalPt": rectJSON(bounds),
                    "imageSizePx": ["width": image.width, "height": image.height],
                    "scaleFactor": scale,
                ] as [String: Any],
            ])
        } catch {
            result = .failure("ScreenCaptureKit: \(error.localizedDescription)")
        }
    }
    if sem.wait(timeout: .now() + 8) == .timedOut { return .failure("capture timed out") }
    return result
}

// MARK: - Dispatch

func handle(_ line: String) {
    guard let data = line.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let id = obj["id"], let cmd = obj["cmd"] as? String else { return }
    let args = obj["args"] as? [String: Any] ?? [:]
    func reply(_ r: Result<some Any, String>) {
        switch r { case .success(let v): ok(id, v); case .failure(let why): refuse(id, why) }
    }
    switch cmd {
    case "permissions":
        ok(id, ["screen": screenGranted() ? "granted" : "denied", "accessibility": axGranted() ? "granted" : "denied"])
    case "frontmostApp":
        reply(frontmostApp())
    case "axWebAreaFrame":
        guard let pid = (args["pid"] as? NSNumber)?.int32Value else { refuse(id, "missing pid"); return }
        reply(axWebAreaFrame(pid: pid).map { rectJSON($0) })
    case "axSummary":
        reply(axSummary())
    case "captureDisplay":
        let displayId = (args["displayId"] as? String) ?? (args["displayId"] as? NSNumber)?.stringValue ?? ""
        let excludePid = (args["excludePid"] as? NSNumber)?.int32Value ?? 0
        reply(captureDisplay(displayId: displayId, excludePid: excludePid))
    case "ping":
        ok(id, ["pong": true])
    default:
        refuse(id, "unknown command \(cmd)")
    }
}

extension Result where Failure == String {}
extension String: @retroactive Error {}

setvbuf(stdout, nil, _IOLBF, 0)
let queue = DispatchQueue(label: "openclicky.helper", attributes: .concurrent)
while let line = readLine(strippingNewline: true) {
    let l = line
    if l.trimmingCharacters(in: .whitespaces).isEmpty { continue }
    queue.async { handle(l) }
}
// stdin closed: let in-flight requests finish briefly, then exit.
queue.sync(flags: .barrier) {}
exit(0)
