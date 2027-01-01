import Cocoa
import WebKit

// LCX 驾驶舱 — the single native app for the LCX system.
//
// Front-end: DeepSeek Harness Web UI (runs on 127.0.0.1:3080), which is an agent
// interface that plans, calls tools and edits files. Back-end: the harness process's
// WorkingDirectory is the LCX repository, so every conversation here drives the
// owner's own system. System WebKit only — no Electron, no bundled Chromium.
//
// The read-only loopback dashboard (8789) is opt-in only:
//   LCX_COCKPIT_URL=1 open   or   open <app> --args cockpit
// It is never the silent default: opening the cockpit used to land on a gauge page
// with nothing to talk to, which is why the app felt unfinished.

let defaultURL = "http://127.0.0.1:3080/"

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        let cockpitOptIn =
          ProcessInfo.processInfo.environment["LCX_COCKPIT_URL"] == "1" ||
          (args.count > 1 && args[1] == "cockpit")
        let cockpitURL = "http://127.0.0.1:8789/"
        var urlString: String
        if args.count > 1 && args[1] != "cockpit" {
          urlString = args[1]
        } else if cockpitOptIn {
          urlString = cockpitURL
        } else {
          urlString = defaultURL
        }
        // Log every launch target — a probe-only log left no evidence that the right
        // front-end had loaded, so a wrong default looked identical to a correct one.
        debugLog("launch target=\(urlString)")
        // dsh prints a fresh launch token on every start. Read the current one
        // from its stdout log so the app opens authenticated without a shell.
        if urlString == defaultURL, let token = readDshLaunchToken() {
            urlString += "?token=" + token
        }
        guard let url = URL(string: urlString) else {
            fatalError("bad url: \(urlString)")
        }

        // Keep the old launcher's job: start the loopback server if it is down.
        // Runs before the webview so the first load never shows "connection refused".
        ensureConsoleServer(url: url)

        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let width = min(1400, screen.width - 80)
        let height = min(900, screen.height - 80)

        window = NSWindow(
            contentRect: NSRect(
                x: screen.midX - width / 2,
                y: screen.midY - height / 2,
                width: width,
                height: height
            ),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "LCX"
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.center()

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        webView = WKWebView(frame: .zero, configuration: config)
        webView.autoresizingMask = [.width, .height]
        webView.frame = window.contentView?.bounds ?? .zero
        window.contentView?.addSubview(webView)

        webView.load(URLRequest(url: url))
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return true
    }

    private func debugLog(_ message: String) {
        let path = NSString(string: "~/.openclaw/workspace/state/dsh/app-debug.log").expandingTildeInPath
        guard let handle = FileHandle(forWritingAtPath: path) else {
            FileManager.default.createFile(atPath: path, contents: nil)
            FileHandle(forWritingAtPath: path)?.write(Data("\(message)\n".utf8))
            return
        }
        handle.seekToEndOfFile()
        handle.write(Data("\(Date().ISO8601Format()) \(message)\n".utf8))
    }

    private func readDeepSeekKey() -> String? {
        let configPath = NSString(string: "~/.openclaw/openclaw.json").expandingTildeInPath
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: configPath)),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let models = obj["models"] as? [String: Any],
              let providers = models["providers"] as? [String: Any],
              let deepseek = providers["custom-api-deepseek-com"] as? [String: Any],
              let key = deepseek["apiKey"] as? String, !key.isEmpty else { return nil }
        return key
    }

    private func readDshLaunchToken() -> String? {
        let log = NSString(string: "~/.openclaw/workspace/state/dsh/web.log").expandingTildeInPath
        guard let text = try? String(contentsOfFile: log, encoding: .utf8) else { return nil }
        // dsh prints: dsh web: http://127.0.0.1:3080/?token=<43 chars>
        let lines = text.split(separator: "\n").reversed()
        for line in lines {
            guard let marker = line.range(of: "?token=") else { continue }
            let tail = line[marker.upperBound...]
            // dsh tokens are base64url: letters, digits, '-' and '_' are all valid.
            let token = tail.prefix(while: {
                $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_"
            })
            if token.count >= 20 { return String(token) }
        }
        return nil
    }

    private func ensureConsoleServer(url: URL) {
        let probe = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1.5)
        let semaphore = DispatchSemaphore(value: 0)
        var reachable = false
        URLSession.shared.dataTask(with: probe) { _, response, _ in
            let code = (response as? HTTPURLResponse)?.statusCode ?? 0
            // 303 from dsh means the server is alive and redirecting to auth.
            reachable = code == 200 || code == 303
            semaphore.signal()
        }.resume()
        _ = semaphore.wait(timeout: .now() + 2)
        if reachable {
            return
        }
        debugLog("probe failed for \(url.absoluteString), port=\(url.port.map(String.init) ?? "nil"), starting server")
        // dsh needs Node >= 24.9; the system launcher uses /usr/local/bin/node.
        let repo = "/Users/liuchengxu/Desktop/lcx-s-openclaw"
        let dshHome = NSString(string: "~/.openclaw/workspace/state/dsh").expandingTildeInPath
        if url.port == 3080 {
            try? FileManager.default.createDirectory(atPath: dshHome, withIntermediateDirectories: true)
            let task = Process()
            // /usr/local/bin/node is an nvm sh SHELL script needing a login PATH;
            // Finder-launched apps must use the real binary directly.
            task.executableURL = URL(fileURLWithPath: NSString(string: "~/.nvm/versions/node/v24.18.0/bin/node").expandingTildeInPath)
            task.arguments = [
                NSString(string: "~/.dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js").expandingTildeInPath,
                "web", "--host", "127.0.0.1", "--port", "3080", "--no-open"
            ]
            task.currentDirectoryURL = URL(fileURLWithPath: repo)
            var env = ProcessInfo.processInfo.environment
            env["DSH_HOME"] = dshHome
            env["PATH"] = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            // Finder-launched apps inherit no shell env. Read the key from the
            // same openclaw.json the rest of the system uses (single source).
            if let key = readDeepSeekKey() {
                env["DEEPSEEK_API_KEY"] = key
            }
            task.environment = env
            let logPath = "\(dshHome)/web.log"
            if !FileManager.default.fileExists(atPath: logPath) {
                FileManager.default.createFile(atPath: logPath, contents: nil)
            }
            let errPath = "\(dshHome)/web.err.log"
            if !FileManager.default.fileExists(atPath: errPath) {
                FileManager.default.createFile(atPath: errPath, contents: nil)
            }
            task.standardOutput = FileHandle(forWritingAtPath: logPath)
            task.standardError = FileHandle(forWritingAtPath: errPath)
            do {
                try task.run()
            } catch {
                // Write the failure where the owner can see it. A silent `try?`
                // made this look like "dsh just did not start".
                let msg = "LCXConsole spawn failed: \(error.localizedDescription)\n"
                FileHandle(forWritingAtPath: errPath)?.write(Data(msg.utf8))
            }
            for _ in 0..<60 {
                usleep(250_000)
                let req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
                let sem = DispatchSemaphore(value: 0)
                var ok = false
                URLSession.shared.dataTask(with: req) { _, response, _ in
                    let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                    ok = code == 200 || code == 303
                    sem.signal()
                }.resume()
                _ = sem.wait(timeout: .now() + 1.2)
                if ok { break }
            }
            return
        }

        let state = NSString(string: "~/.openclaw/workspace/state/lcx-console").expandingTildeInPath
        try? FileManager.default.createDirectory(atPath: state, withIntermediateDirectories: true)
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/usr/bin/nohup")
        task.arguments = [
            "/opt/homebrew/bin/node", "--import",
            "\(repo)/node_modules/tsx/dist/esm/index.mjs",
            "\(repo)/scripts/operator/lcx-console-server.ts",
            "--port", "8789"
        ]
        task.currentDirectoryURL = URL(fileURLWithPath: repo)
        let logPath = "\(state)/server.log"
        if !FileManager.default.fileExists(atPath: logPath) {
            FileManager.default.createFile(atPath: logPath, contents: nil)
        }
        let log = FileHandle(forWritingAtPath: logPath)
        task.standardOutput = log
        task.standardError = log
        try? task.run()

        for _ in 0..<40 {
            usleep(100_000)
            let req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
            let sem = DispatchSemaphore(value: 0)
            var ok = false
            URLSession.shared.dataTask(with: req) { _, response, _ in
                ok = (response as? HTTPURLResponse)?.statusCode == 200
                sem.signal()
            }.resume()
            _ = sem.wait(timeout: .now() + 1.2)
            if ok { break }
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
