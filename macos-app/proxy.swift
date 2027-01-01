// 本地反向代理：WKWebView → 127.0.0.1:动态端口 → (直连 | socks5) 自动交替重试 → VPS
// 背景：跨境裸 IP 明文 HTTP 链路抖动严重（时通时断），系统代理上游也不稳。
// 每个请求最多重试 3 次（直连→代理→直连），任一成功即返回；全部失败回 502 自动重连页。
import Network
import Foundation

final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    // 302 的 Set-Cookie 必须原样透传给 WKWebView，不能被 URLSession 吞掉
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class ReverseProxy {
    static let shared = ReverseProxy()
    let upstreamHost = "149.28.89.105"
    let upstreamPort: UInt16 = 8307
    var localPort: UInt16 = 0
    private var listener: NWListener?
    private let directSession: URLSession
    private let socksSession: URLSession
    private let respSkip = ["transfer-encoding", "connection", "keep-alive", "content-length", "content-encoding"]

    private init() {
        let delegate = NoRedirectDelegate()

        let dc = URLSessionConfiguration.ephemeral
        dc.timeoutIntervalForRequest = 6
        dc.timeoutIntervalForResource = 8
        dc.httpShouldSetCookies = false
        dc.requestCachePolicy = .reloadIgnoringLocalCacheData
        dc.connectionProxyDictionary = [:]          // 强制直连，不吃系统代理
        directSession = URLSession(configuration: dc, delegate: delegate, delegateQueue: nil)

        let sc = URLSessionConfiguration.ephemeral
        sc.timeoutIntervalForRequest = 6
        sc.timeoutIntervalForResource = 8
        sc.httpShouldSetCookies = false
        sc.requestCachePolicy = .reloadIgnoringLocalCacheData
        sc.proxyConfigurations = [ProxyConfiguration(socksv5Proxy: NWEndpoint.hostPort(host: "127.0.0.1", port: 10808))]
        socksSession = URLSession(configuration: sc, delegate: delegate, delegateQueue: nil)
    }

    func start() -> Bool {
        guard let l = try? NWListener(using: .tcp, on: .any) else { return false }
        listener = l
        let sem = DispatchSemaphore(value: 0)
        l.newConnectionHandler = { [weak self] conn in
            // 只接受本机回环来源（外网/局域网直接断开）
            if case let .hostPort(host, _) = conn.endpoint,
               host == .ipv4(.loopback) || host == .ipv6(.loopback) || host == .name("localhost", nil) {
                self?.handle(conn)
            } else {
                conn.cancel()
            }
        }
        l.stateUpdateHandler = { state in
            if case .ready = state { sem.signal() }
            if case .failed = state { sem.signal() }
        }
        l.start(queue: DispatchQueue(label: "proxy.listener"))
        _ = sem.wait(timeout: .now() + 5)
        guard case .ready = l.state, let p = l.port else { return false }
        localPort = p.rawValue
        return true
    }

    // MARK: - 连接处理

    private final class ConnBuf { var data = Data() }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: DispatchQueue(label: "proxy.conn", qos: .userInitiated))
        recvLoop(conn, ConnBuf())
    }

    private func recvLoop(_ conn: NWConnection, _ box: ConnBuf) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isComplete, err in
            guard let self else { return }
            guard !isComplete, err == nil else { conn.cancel(); return }
            if let d = data { box.data.append(d) }
            if let req = Self.parseRequest(box.data) {
                self.serve(conn, req)
            } else if box.data.count > 16_000_000 {
                conn.cancel()
            } else {
                self.recvLoop(conn, box)
            }
        }
    }

    struct Req {
        let method: String, path: String, headers: [String], body: Data
    }

    static func parseRequest(_ buf: Data) -> Req? {
        guard let term = buf.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: buf[..<term.lowerBound], as: UTF8.self)
        let lines = head.components(separatedBy: "\r\n")
        guard let first = lines.first?.split(separator: " "), first.count >= 2 else { return nil }
        let method = String(first[0]), path = String(first[1])
        var contentLength = 0
        var headerLines = [String]()
        for l in lines.dropFirst() {
            headerLines.append(l)
            let kv = l.split(separator: ":", maxSplits: 1)
            if kv.count == 2, kv[0].trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "content-length" {
                contentLength = Int(kv[1].trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
            }
        }
        let bodyStart = term.upperBound
        guard buf.count >= bodyStart + contentLength else { return nil }
        let body = contentLength > 0 ? Data(buf[bodyStart..<bodyStart+contentLength]) : Data()
        return Req(method: method, path: path, headers: headerLines, body: body)
    }

    // MARK: - 转发

    private func serve(_ conn: NWConnection, _ req: Req) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self else { return }
            let result = self.forwardWithRetry(req)
            let out: Data
            if let (resp, body) = result {
                out = self.buildResponse(resp, body)
            } else {
                out = Self.retryPage
            }
            conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
        }
    }

    private func forwardWithRetry(_ req: Req) -> (HTTPURLResponse, Data)? {
        // 直连 → socks5 → 直连 交替重试；拿到任何 HTTP 响应（含 4xx/5xx）即算成功
        for attempt in 0..<3 {
            let session = attempt % 2 == 0 ? directSession : socksSession
            if let r = forward(session, req) { return r }
        }
        return nil
    }

    private func forward(_ session: URLSession, _ req: Req) -> (HTTPURLResponse, Data)? {
        guard let url = URL(string: "http://\(upstreamHost):\(upstreamPort)\(req.path)") else { return nil }
        var r = URLRequest(url: url)
        r.httpMethod = req.method
        for line in req.headers {
            let kv = line.split(separator: ":", maxSplits: 1)
            guard kv.count == 2 else { continue }
            let name = kv[0].trimmingCharacters(in: .whitespacesAndNewlines)
            let key = name.lowercased()
            if key == "host" || key == "connection" || key == "content-length" || key == "accept-encoding" { continue }
            r.setValue(kv[1].trimmingCharacters(in: .whitespacesAndNewlines), forHTTPHeaderField: name)
        }
        r.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        if !req.body.isEmpty { r.httpBody = req.body }

        let sem = DispatchSemaphore(value: 0)
        var got: (HTTPURLResponse, Data)?
        let task = session.dataTask(with: r) { data, resp, _ in
            if let http = resp as? HTTPURLResponse, let data = data {
                got = (http, data)
            } else if let http = resp as? HTTPURLResponse, data == nil {
                got = (http, Data())
            }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + 9)
        return got
    }

    private func buildResponse(_ resp: HTTPURLResponse, _ body: Data) -> Data {
        var out = Data("HTTP/1.1 \(resp.statusCode) \(HTTPURLResponse.localizedString(forStatusCode: resp.statusCode))\r\n".utf8)
        for (k, v) in resp.allHeaderFields {
            let name = String(describing: k).lowercased()
            if respSkip.contains(name) { continue }
            out.append(Data("\(k): \(v)\r\n".utf8))
        }
        out.append(Data("Content-Length: \(body.count)\r\nConnection: close\r\n\r\n".utf8))
        out.append(body)
        return out
    }

    // 全部重试失败：3 秒后自动重连的自愈页
    static let retryPage = Data("""
    HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/html; charset=utf-8\r\n\
    Refresh: 3; url=/\r\nConnection: close\r\n\
    Content-Length: \(String(decoding: htmlBody.utf8, as: UTF8.self).count)\r\n\r\n\(htmlBody)
    """.utf8)

    private static let htmlBody = """
    <html><body style="font-family:-apple-system,'PingFang SC';display:flex;align-items:center;\
    justify-content:center;height:100vh;margin:0;background:#16181d;color:#e8e8ea">
    <div style="text-align:center">
      <div style="font-size:20px;margin-bottom:10px">云端连接重试中…</div>
      <div style="opacity:.55;font-size:13px">跨境链路抖动，3 秒后自动重连</div>
    </div></body></html>
    """
}
