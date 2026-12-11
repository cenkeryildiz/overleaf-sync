// SPDX-License-Identifier: MIT
import AppKit
import CoreServices
import UniformTypeIdentifiers

let bundleID = "org.latexlocal.desktop"
let extensionID = "oekjjadnainlmdbgbdjokegaikafafke"

func destination(_ path: String) throws -> URL {
    let file = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
    guard file.pathExtension.lowercased() == "tex",
          (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
        throw NSError(domain: bundleID, code: 1, userInfo: [NSLocalizedDescriptionKey: "Choose an existing .tex source file."])
    }
    var url = URLComponents()
    url.scheme = "chrome-extension"
    url.host = extensionID
    url.path = "/recovery/project-workspace.html"
    url.queryItems = [URLQueryItem(name: "open", value: file.path)]
    return url.url!
}

func texType() -> String {
    let type = UTType(filenameExtension: "tex")?.identifier ?? "org.latexlocal.tex"
    if ["public.text", "public.plain-text", "public.source-code"].contains(type) { exit(1) }
    return type
}

func handler(_ type: String) -> String? {
    LSCopyDefaultRoleHandlerForContentType(type as CFString, .all)?.takeRetainedValue() as String?
}

func launch(_ path: String) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = ["-a", "Google Chrome", try destination(path).absoluteString]
    try process.run()
    process.waitUntilExit()
    guard process.terminationStatus == 0 else {
        throw NSError(domain: bundleID, code: 2, userInfo: [NSLocalizedDescriptionKey: "Chrome could not be opened."])
    }
}

@MainActor
final class Launcher: NSObject, NSApplicationDelegate {
    var opened = false
    func applicationDidFinishLaunching(_ notification: Notification) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) {
            if self.opened { return }
            let picker = NSOpenPanel()
            picker.allowedContentTypes = [UTType(filenameExtension: "tex") ?? .plainText]
            picker.canChooseDirectories = false
            picker.allowsMultipleSelection = false
            if picker.runModal() == .OK, let file = picker.url { self.open([file.path]) }
            else { NSApplication.shared.terminate(nil) }
        }
    }
    func application(_ sender: NSApplication, openFiles filenames: [String]) {
        opened = true
        open(filenames)
    }
    func open(_ files: [String]) {
        do {
            for path in files { try launch(path) }
            NSApplication.shared.reply(toOpenOrPrint: .success)
        } catch {
            let alert = NSAlert(error: error)
            alert.runModal()
            NSApplication.shared.reply(toOpenOrPrint: .failure)
        }
        NSApplication.shared.terminate(nil)
    }
}

let args = Array(CommandLine.arguments.dropFirst())
if args.first == "--print-url", args.count == 2 {
    do { print(try destination(args[1]).absoluteString) }
    catch { fputs("Invalid .tex source file\n", stderr); exit(1) }
} else if args.first == "--current-default" {
    // Read-only: run before anything changes so the recorded handler is the user's own.
    let type = texType(), old = handler(type)
    if old?.lowercased() == bundleID.lowercased() { fputs("LaTeX Local is already the .tex default\n", stderr); exit(1) }
    let record: [String: String] = ["type": type, "previous": old ?? "", "application": bundleID]
    if let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]), let text = String(data: data, encoding: .utf8) { print(text) }
} else if args.first == "--set-default" {
    guard let application = Bundle.main.bundleURL as URL?, application.pathExtension == "app" else { exit(1) }
    let type = texType() // before LSRegisterURL, which can change how "tex" resolves
    guard LSRegisterURL(application as CFURL, true) == noErr else { exit(1) }
    guard LSSetDefaultRoleHandlerForContentType(type as CFString, .all, bundleID as CFString) == noErr else { fputs("macOS did not accept the .tex default\n", stderr); exit(1) }
} else if args.first == "--restore-default", args.count == 3 {
    // Only undo our own change; a handler the user chose since then stays.
    guard handler(args[1])?.lowercased() == bundleID.lowercased() else { exit(0) }
    if args[2].isEmpty { fputs("No earlier .tex handler was recorded; choose one in Finder (Get Info > Open with > Change All).\n", stderr) }
    else if LSSetDefaultRoleHandlerForContentType(args[1] as CFString, .all, args[2] as CFString) != noErr { fputs("macOS did not restore the .tex handler\n", stderr); exit(1) }
} else {
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        let delegate = Launcher()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
