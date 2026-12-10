// Tier B tool (SPEC §L.4, D2: CGEvent injection lives only in tests/e2e tier B).
//   click preflight   → {"screen":bool,"accessibility":bool}
//   click at <x> <y>  → posts a real left click at GlobalPt (x, y) (CG global = Electron DIP, top-left of primary)
// Posting needs Accessibility for the process that runs this tool (its responsible app).
import ApplicationServices
import CoreGraphics
import Foundation

func emit(_ v: [String: Any]) {
  let data = try! JSONSerialization.data(withJSONObject: v, options: [.sortedKeys])
  print(String(data: data, encoding: .utf8)!)
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "preflight":
  emit(["screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()])
case "at":
  guard args.count == 4, let x = Double(args[2]), let y = Double(args[3]) else { exit(2) }
  guard AXIsProcessTrusted() else { emit(["posted": false, "reason": "Accessibility not granted"]); exit(3) }
  let p = CGPoint(x: x, y: y)
  let src = CGEventSource(stateID: .hidSystemState)
  for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
    let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: .left)!
    if type != .mouseMoved { e.setIntegerValueField(.mouseEventClickState, value: 1) }
    e.post(tap: .cghidEventTap)
    usleep(60_000)
  }
  emit(["posted": true, "x": x, "y": y])
default:
  FileHandle.standardError.write("usage: click preflight | click at <x> <y>\n".data(using: .utf8)!)
  exit(2)
}
