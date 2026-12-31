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
    var listener: NWListener?
    var conns: [NWConnection] = []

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
        case "probe":
            let ip = d["ip"] as? String ?? ""; let port = UInt16(d["port"] as? Int ?? 1004)
            probe(ip: ip, port: port)
        case "listen":
            listen(port: UInt16(d["port"] as? Int ?? 1004))
        case "stopListen":
            listener?.cancel(); listener = nil; conns.forEach { $0.cancel() }; conns = []
            emit("listenState", ["state": "stopped"])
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
    func probe(ip: String, port: UInt16) {
        guard let p = NWEndpoint.Port(rawValue: port) else { emit("probeResult", ["ok": false, "error": "bad port"]); return }
        let c = NWConnection(host: NWEndpoint.Host(ip), port: p, using: .tcp)
        c.stateUpdateHandler = { [weak self] s in
            switch s {
            case .ready: self?.emit("probeResult", ["ok": true, "ip": ip, "port": Int(port)]); c.cancel()
            case .failed(let e): self?.emit("probeResult", ["ok": false, "ip": ip, "port": Int(port), "error": "\(e)"])
            case .waiting(let e): self?.emit("probeResult", ["ok": false, "ip": ip, "port": Int(port), "error": "waiting \(e)"])
            default: break
            }
        }
        c.start(queue: .global())
        DispatchQueue.global().asyncAfter(deadline: .now() + 4) { c.cancel() }
    }
    func listen(port: UInt16) {
        do {
            let l = try NWListener(using: .tcp, on: NWEndpoint.Port(rawValue: port)!)
            listener = l
            l.newConnectionHandler = { [weak self] c in
                guard let self else { return }
                self.conns.append(c)
                self.emit("listenState", ["state": "connected", "port": Int(port)])
                c.start(queue: .global())
                self.receive(c)
            }
            l.stateUpdateHandler = { [weak self] s in
                if case .ready = s { self?.emit("listenState", ["state": "waiting", "port": Int(port)]) }
                if case .failed(let e) = s { self?.emit("listenState", ["state": "failed", "error": "\(e)"]) }
            }
            l.start(queue: .global())
        } catch { emit("listenState", ["state": "failed", "error": "\(error)"]) }
    }
    func receive(_ c: NWConnection) {
        c.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, done, err in
            if let data, !data.isEmpty {
                self?.emit("listenData", ["bytes": data.count, "data": data.base64EncodedString()])
            }
            if done || err != nil { self?.emit("listenState", ["state": "closed"]); return }
            self?.receive(c)
        }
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
