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
} else if args.first == "--set-default" {
    guard let application = Bundle.main.bundleURL as URL?, application.pathExtension == "app" else { exit(1) }
    guard LSRegisterURL(application as CFURL, true) == noErr else { exit(1) }
    let type = UTType(filenameExtension: "tex")?.identifier ?? "org.latexlocal.tex"
    guard type != "public.text", type != "public.plain-text", type != "public.source-code" else { exit(1) }
    let old = LSCopyDefaultRoleHandlerForContentType(type as CFString, .all)?.takeRetainedValue() as String?
    let status = LSSetDefaultRoleHandlerForContentType(type as CFString, .all, bundleID as CFString)
    guard status == noErr else { fputs("macOS did not accept the .tex default\n", stderr); exit(1) }
    let record: [String: String] = ["type": type, "previous": old ?? "", "application": bundleID]
    if let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]), let text = String(data: data, encoding: .utf8) { print(text) }
} else {
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        let delegate = Launcher()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
