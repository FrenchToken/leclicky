// mac-probe: read-only macOS facts for the E2E specs, printed as one JSON line.
//   mac-probe perms            → {"screen":bool,"accessibility":bool}  (CGPreflightScreenCaptureAccess, AXIsProcessTrusted)
//   mac-probe frontmost        → {"name","bundleId","pid"}            (NSWorkspace, no permission)
//   mac-probe windows <pid>    → [{"id","layer","alpha","onscreen","bounds":{x,y,width,height}}] (CGWindowList; layer needs no permission)
//   mac-probe levels           → {"screenSaver":Int,"floating":Int,"statusBar":Int}
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func emit(_ v: Any) {
  let data = try! JSONSerialization.data(withJSONObject: v, options: [.sortedKeys])
  print(String(data: data, encoding: .utf8)!)
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "perms":
  emit(["screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()])
case "frontmost":
  let app = NSWorkspace.shared.frontmostApplication
  emit(["name": app?.localizedName ?? "", "bundleId": app?.bundleIdentifier ?? "", "pid": Int(app?.processIdentifier ?? -1)])
case "windows":
  let pid = Int(args.count > 2 ? args[2] : "") ?? -1
  let list = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) ?? []
  var out: [[String: Any]] = []
  for w in list {
    guard let owner = w[kCGWindowOwnerPID as String] as? Int, owner == pid else { continue }
    let b = (w[kCGWindowBounds as String] as? [String: Any]) ?? [:]
    out.append([
      "id": w[kCGWindowNumber as String] as? Int ?? -1,
      "layer": w[kCGWindowLayer as String] as? Int ?? 0,
      "alpha": w[kCGWindowAlpha as String] as? Double ?? 1,
      "onscreen": w[kCGWindowIsOnscreen as String] as? Bool ?? false,
      "bounds": ["x": b["X"] ?? 0, "y": b["Y"] ?? 0, "width": b["Width"] ?? 0, "height": b["Height"] ?? 0],
    ])
  }
  emit(out)
case "levels":
  emit([
    "screenSaver": Int(CGWindowLevelForKey(.screenSaverWindow)),
    "floating": Int(CGWindowLevelForKey(.floatingWindow)),
    "statusBar": Int(CGWindowLevelForKey(.statusWindow)),
  ])
default:
  FileHandle.standardError.write("usage: mac-probe perms|frontmost|windows <pid>|levels\n".data(using: .utf8)!)
  exit(2)
}
