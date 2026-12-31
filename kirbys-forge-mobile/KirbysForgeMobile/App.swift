import SwiftUI
import WebKit
import Network
import UniformTypeIdentifiers

@main
struct KirbysForgeMobileApp: App {
    var body: some Scene { WindowGroup { ContentView().ignoresSafeArea() } }
}

final class Bridge: NSObject, WKScriptMessageHandler, UIDocumentPickerDelegate {
    weak var web: WKWebView?
    var pickKind = "base"
    var listeners: [UInt16: NWListener] = []
    var conns: [NWConnection] = []
    var readyPorts: Set<UInt16> = []
    var seenDiscovery: Set<String> = []

    func userContentController(_ u: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let d = m.body as? [String: Any], let cmd = d["cmd"] as? String else { return }
        switch cmd {
        case "pick":
            pickKind = d["kind"] as? String ?? "base"
            let p = UIDocumentPickerViewController(forOpeningContentTypes: [.data, .zip, .item], asCopy: true)
            p.delegate = self; p.allowsMultipleSelection = false
            root()?.present(p, animated: true)
        case "save":
            let name = (d["name"] as? String ?? "save.bin").replacingOccurrences(of: "/", with: "_")
            guard let b64 = d["data"] as? String, let data = Data(base64Encoded: b64) else { emit("saveResult", ["ok": false, "error": "bad data"]); return }
            let url = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent(name)
            do { try data.write(to: url, options: .atomic)
                 let vc = UIActivityViewController(activityItems: [url], applicationActivities: nil)
                 root()?.present(vc, animated: true)
                 emit("saveResult", ["ok": true, "path": name, "bytes": data.count])
            } catch { emit("saveResult", ["ok": false, "error": "\(error)"]) }
        case "listen":
            startWaiting()
        case "stopListen":
            listeners.values.forEach { $0.cancel() }; listeners = [:]
            conns.forEach { $0.cancel() }; conns = []
            readyPorts = []; seenDiscovery = []
            emit("listenState", ["state": "stopped", "detail": "listener stopped"])
        case "awake":
            UIApplication.shared.isIdleTimerDisabled = (d["on"] as? Bool) ?? true
        default: break
        }
    }
    func root() -> UIViewController? {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first?.windows.first?.rootViewController
    }
    func emit(_ event: String, _ obj: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: obj),
              let json = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async { self.web?.evaluateJavaScript("window.__native&&window.__native('\(event)',\(json))") }
    }
    func documentPicker(_ c: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let url = urls.first, let data = try? Data(contentsOf: url) else {
            emit("picked", ["kind": pickKind, "ok": false, "error": "read failed"]); return }
        emit("picked", ["kind": pickKind, "ok": true, "name": url.lastPathComponent,
                        "bytes": data.count, "data": data.base64EncodedString()])
    }
    // Transfer direction (Garlic/ViceCustom parity): the app WAITS and
    // advertises; the PS5 discovers it and connects in. The app never
    // dials the PS5. TCP 1004 = control, TCP 1005 = data,
    // UDP 1006 = discovery (DDP SRCH).
    func startWaiting() {
        guard listeners.isEmpty else {
            emit("listenState", ["state": "waiting", "ip": localIP(),
                                 "detail": "already WAITING on 1004/1005/1006"]); return }
        readyPorts = []; seenDiscovery = []
        listenTCP(port: 1004); listenTCP(port: 1005); listenUDP(port: 1006)
    }
    func markReady(_ port: UInt16) {
        readyPorts.insert(port)
        if readyPorts.count == 3 {
            emit("listenState", ["state": "waiting", "ip": localIP(),
                                 "detail": "WAITING — PS5: Data Transfer, pick Kirby's Forge"])
        }
    }
    func listenTCP(port: UInt16) {
        do {
            let l = try NWListener(using: .tcp, on: NWEndpoint.Port(rawValue: port)!)
            listeners[port] = l
            l.newConnectionHandler = { [weak self] c in
                guard let self else { return }
                self.conns.append(c)
                self.emit("listenState", ["state": "connected",
                                          "detail": "PS5 connected on TCP \(port)"])
                c.start(queue: .global())
                self.receive(c, port: port)
            }
            l.stateUpdateHandler = { [weak self] st in
                if case .ready = st { self?.markReady(port) }
                if case .failed(let e) = st {
                    self?.emit("listenState", ["state": "failed",
                                               "detail": "TCP \(port): \(e)"]) }
            }
            l.start(queue: .global())
        } catch {
            emit("listenState", ["state": "failed", "detail": "TCP \(port): \(error)"])
        }
    }
    func listenUDP(port: UInt16) {
        do {
            let l = try NWListener(using: .udp, on: NWEndpoint.Port(rawValue: port)!)
            listeners[port] = l
            l.newConnectionHandler = { [weak self] c in
                guard let self else { return }
                self.conns.append(c)
                c.start(queue: .global())
                self.receiveDiscovery(c)
            }
            l.stateUpdateHandler = { [weak self] st in
                if case .ready = st { self?.markReady(port) }
                if case .failed(let e) = st {
                    // UDP discovery can be entitlement-limited on iOS;
                    // TCP WAITING still stands, say so once, no spam.
                    self?.readyPorts.insert(port)
                    self?.emit("listenState", ["state": "waiting", "ip": self?.localIP() ?? "",
                                               "detail": "UDP 1006 limited (\(e)); TCP WAITING stands"])
                }
            }
            l.start(queue: .global())
        } catch {
            readyPorts.insert(port)
            emit("listenState", ["state": "waiting", "ip": localIP(),
                                 "detail": "UDP 1006 unavailable; TCP WAITING stands"])
        }
    }
    func receiveDiscovery(_ c: NWConnection) {
        c.receiveMessage { [weak self] data, _, _, err in
            guard let self else { return }
            if let data, !data.isEmpty {
                let from = "\(c.endpoint)"
                if !self.seenDiscovery.contains(from) {
                    self.seenDiscovery.insert(from)
                    self.emit("listenState", ["state": "discovered",
                                              "detail": "PS5 discovery heard (\(data.count) B) — waiting for its TCP connect"])
                }
            }
            if err == nil { self.receiveDiscovery(c) }
        }
    }
    func receive(_ c: NWConnection, port: UInt16) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, err in
            if let data, !data.isEmpty {
                self?.emit("listenData", ["bytes": data.count, "port": Int(port),
                                          "data": data.base64EncodedString()])
            }
            if done || err != nil {
                self?.emit("listenState", ["state": "closed",
                                           "detail": "TCP \(port) closed"]); return }
            self?.receive(c, port: port)
        }
    }
    func localIP() -> String {
        var addr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&addr) == 0, let first = addr else { return "" }
        defer { freeifaddrs(addr) }
        var ip = ""
        for ptr in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let flags = Int32(ptr.pointee.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
                  let sa = ptr.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET),
                  String(cString: ptr.pointee.ifa_name) == "en0" else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count),
                           nil, 0, NI_NUMERICHOST) == 0 { ip = String(cString: host) }
        }
        return ip
    }
}

struct ContentView: UIViewRepresentable {
    func makeCoordinator() -> Bridge { Bridge() }
    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.userContentController.add(context.coordinator, name: "forge")
        let web = WKWebView(frame: .zero, configuration: cfg)
        context.coordinator.web = web
        web.isOpaque = false
        web.backgroundColor = UIColor(red: 0.02, green: 0.03, blue: 0.05, alpha: 1)
        web.underPageBackgroundColor = web.backgroundColor
        web.scrollView.backgroundColor = web.backgroundColor
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        if let url = Bundle.main.url(forResource: "index", withExtension: "html") {
            web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        }
        return web
    }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}
