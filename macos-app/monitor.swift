// 后台行情监控：轮询本地代理 → 云端行情，到价检测 → macOS 原生通知 + Dock 徽章 + 菜单栏数据
// 这是 app 区别于网页的核心能力：关掉窗口也在监控，到价即弹系统通知。
import Foundation
import UserNotifications
import AppKit
import ServiceManagement

final class Monitor {
    static let shared = Monitor()

    struct StockLine { let name: String; let code: String; let price: Double; let bp: Double }
    struct EventLine { let date: String; let name: String; let code: String; let kind: String; let title: String; let url: String? }
    struct Stats {
        var ok = false
        var totalAssets: Double = 0
        var dayPL: Double = 0
        var dayPct: Double = 0
        var holdingsMV: Double = 0
        var cash: Double = 0
        var crossed: [StockLine] = []
        var near: [StockLine] = []
        var events: [EventLine] = []
        var stale = false  // 链路失败，数据为上次缓存
    }
    var onUpdate: ((Stats) -> Void)?

    private var session: URLSession!
    private var port = ""
    private var universe: [[String: Any]] = []
    private var holdings: [[String: Any]] = []
    private var cash: Double = 0
    private var lastStats = Stats()
    private var timer: Timer?

    private init() {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 12
        c.httpShouldSetCookies = true   // cookie 存进 HTTPCookieStorage，302 认证后自动带上
        session = URLSession(configuration: c, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }

    func start(port: String) {
        self.port = port
        poll()
        timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            self?.poll()
        }
    }

    private func get(_ path: String) -> (Data, HTTPURLResponse)? {
        guard let url = URL(string: "http://127.0.0.1:\(port)\(path)") else { return nil }
        let sem = DispatchSemaphore(value: 0)
        var out: (Data, HTTPURLResponse)?
        let t = session.dataTask(with: URLRequest(url: url)) { d, r, _ in
            if let h = r as? HTTPURLResponse, let d { out = (d, h) }
            sem.signal()
        }
        t.resume()
        _ = sem.wait(timeout: .now() + 20)
        return out
    }

    private func poll() {
        let q = DispatchQueue(label: "monitor.poll", qos: .utility)
        q.async { [weak self] in self?.doPoll() }
    }

    private func doPoll() {
        // 1) 认证：302 Set-Cookie 后重试（cookie 已入 jar）
        var body: Data?
        for _ in 0..<2 {
            guard let (d, h) = get("/api/config?key=lg2026") else { return finish(ok: false) }
            if h.statusCode == 200 { body = d; break }
            if h.statusCode != 302 { return finish(ok: false) }
        }
        guard let cfgData = body,
              let cfg = try? JSONSerialization.jsonObject(with: cfgData) as? [String: Any],
              let u = cfg["universe"] as? [[String: Any]],
              let hs = cfg["holdings"] as? [[String: Any]] else { return finish(ok: false) }
        universe = u
        holdings = hs
        cash = cfg["cash"] as? Double ?? 0

        // 2) 行情：全部 universe + 汇率
        let symbols = u.compactMap { $0["qt"] as? String } + ["whHKDCNY"]
        guard let (qd, qs) = get("/api/quotes?symbols=\(symbols.joined(separator: ","))"),
              qs.statusCode == 200,
              let qj = try? JSONSerialization.jsonObject(with: qd) as? [String: Any],
              let quotes = qj["quotes"] as? [String: [String: Any]] else { return finish(ok: false) }

        let fxN = (quotes["whHKDCNY"]?["price"] as? Double) ?? 0.85
        let fxP = (quotes["whHKDCNY"]?["prevClose"] as? Double) ?? fxN

        // 3) 持仓市值与当日盈亏（港股按汇率折 CNY）
        var mvNow = 0.0, mvPrev = 0.0
        for h in holdings {
            let sh = h["shares"] as? Double ?? 0
            let isHK = (h["market"] as? String) == "HK"
            guard let qt = h["qt"] as? String, let q = quotes[qt] else { continue }
            let price = q["price"] as? Double ?? 0
            let prev = q["prevClose"] as? Double ?? price
            mvNow += sh * price * (isHK ? fxN : 1)
            mvPrev += sh * prev * (isHK ? fxP : 1)
        }
        let dayPL = mvNow - mvPrev
        let total = mvNow + cash

        // 4) 到价检测（本地币种：HK 档位为 HKD、A 股为 CNY）
        var crossed: [StockLine] = [], near: [StockLine] = []
        let defaults = UserDefaults.standard
        var state = defaults.dictionary(forKey: "crossedState") as? [String: Bool] ?? [:]
        var firstRun = defaults.object(forKey: "crossedFirstRun") == nil
        for s in u {
            let name = s["name"] as? String ?? "?"
            let code = s["code"] as? String ?? "?"
            let market = s["market"] as? String ?? "A股"
            guard let qt = s["qt"] as? String, let q = quotes[qt],
                  let price = q["price"] as? Double,
                  let bp = s["buyPrice"] as? Double, bp > 0 else { continue }
            if price <= bp {
                crossed.append(StockLine(name: name, code: code, price: price, bp: bp))
                if state[code] != true, !firstRun {
                    notify(name: name, price: price, bp: bp, market: market)
                }
                state[code] = true
            } else {
                if (price - bp) / bp < 0.05 { near.append(StockLine(name: name, code: code, price: price, bp: bp)) }
                state[code] = false
            }
        }
        firstRun = false
        defaults.set(state, forKey: "crossedState")
        defaults.set(false, forKey: "crossedFirstRun")

        // 5) 大事记（服务端聚合缓存6h；本轮取不到沿用上次，不影响行情状态）
        var events = lastStats.events
        if let (ed, er) = get("/api/events"), er.statusCode == 200,
           let ej = try? JSONSerialization.jsonObject(with: ed) as? [String: Any],
           (ej["ok"] as? Bool) == true,
           let arr = ej["events"] as? [[String: Any]] {
            let parsed: [EventLine] = arr.compactMap { e in
                guard let date = e["date"] as? String, let name = e["name"] as? String,
                      let code = e["code"] as? String,
                      let kind = e["kind"] as? String, let title = e["title"] as? String else { return nil }
                return EventLine(date: date, name: name, code: code, kind: kind, title: title, url: e["url"] as? String)
            }
            if !parsed.isEmpty || (ej["at"] as? String) != nil {
                events = parsed
                notifyNewBad(parsed)
            }
        }

        let st = Stats(ok: true, totalAssets: total, dayPL: dayPL,
                       dayPct: total - dayPL > 0 ? dayPL / (total - dayPL) : 0,
                       holdingsMV: mvNow, cash: cash,
                       crossed: crossed, near: near, events: events, stale: false)
        lastStats = st
        DispatchQueue.main.async { [weak self] in
            NSApp.dockTile.badgeLabel = st.crossed.isEmpty ? nil : String(st.crossed.count)
            self?.onUpdate?(st)
        }
    }

    private func finish(ok: Bool) {
        var st = lastStats
        st.ok = ok
        st.stale = !ok
        DispatchQueue.main.async { [weak self] in self?.onUpdate?(st) }
    }

    private func notify(name: String, price: Double, bp: Double, market: String) {
        let content = UNMutableNotificationContent()
        content.title = "到价提醒 · \(name)"
        content.body = String(format: "现价 %.2f ≤ 买入线 %.2f（%@）\n到价=第四步审查线，非建仓确认", price, bp, market)
        content.sound = .default
        let req = UNNotificationRequest(identifier: "\(name)-\(Date().timeIntervalSince1970)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }

    // 新利空公告 → 系统通知（首次运行只建基线不轰炸；跨线才提醒）
    private func notifyNewBad(_ evs: [EventLine]) {
        let defaults = UserDefaults.standard
        var seen = defaults.dictionary(forKey: "badEventSeen") as? [String: Bool] ?? [:]
        let firstRun = defaults.object(forKey: "badEventFirstRun") == nil
        for e in evs where e.kind == "bad" {
            let id = e.date + "|" + e.name + "|" + e.title
            if seen[id] != true {
                if !firstRun {
                    let c = UNMutableNotificationContent()
                    c.title = "利空公告 · \(e.name)"
                    c.body = e.title
                    c.sound = .default
                    c.userInfo["code"] = e.code  // 点通知 → 大事记卡片窗口锚定该股
                    let req = UNNotificationRequest(identifier: "bad-\(abs(id.hashValue))", content: c, trigger: nil)
                    UNUserNotificationCenter.current().add(req)
                }
                seen[id] = true
            }
        }
        defaults.set(seen, forKey: "badEventSeen")
        defaults.set(false, forKey: "badEventFirstRun")
    }

    // MARK: - 菜单栏

    func buildMenu(_ target: AppDelegate) -> NSMenu {
        let m = NSMenu()
        let st = lastStats
        let y = { (v: Double) -> String in
            (v < 0 ? "-" : "") + "¥" + Self.thou(abs(v))
        }
        if st.ok {
            let total = NSMenuItem(title: "总资产 \(y(st.totalAssets))", action: nil, keyEquivalent: "")
            total.attributedTitle = Self.attr("总资产  \(y(st.totalAssets))", size: 14, bold: true)
            m.addItem(total)
            let sign = st.dayPL >= 0 ? "▲ +" : "▼ "
            let pl = NSMenuItem(title: "当日盈亏 \(sign)\(y(st.dayPL))（\(String(format: "%+.2f%%", st.dayPct * 100))）",
                                action: nil, keyEquivalent: "")
            pl.attributedTitle = Self.attr("\(sign)\(y(st.dayPL))  \(String(format: "%+.2f%%", st.dayPct * 100))",
                                           size: 13, color: st.dayPL >= 0 ? Self.redUp : Self.greenDown)
            m.addItem(pl)
            m.addItem(NSMenuItem(title: "持仓 \(y(st.holdingsMV)) · 现金 \(y(st.cash))", action: nil, keyEquivalent: ""))
        } else {
            m.addItem(NSMenuItem(title: st.stale && st.totalAssets > 0 ? "链路重试中…（显示上次数据）" : "连接云端中…",
                                 action: nil, keyEquivalent: ""))
        }

        m.addItem(.separator())
        if !st.crossed.isEmpty {
            let head = NSMenuItem(title: "已到价 \(st.crossed.count) 只", action: nil, keyEquivalent: "")
            head.attributedTitle = Self.attr("已到价 \(st.crossed.count) 只", size: 12, bold: true, color: Self.redUp)
            m.addItem(head)
            for s in st.crossed {
                let it = NSMenuItem(title: String(format: "  %@  %.2f ≤ %.2f", s.name, s.price, s.bp),
                                    action: #selector(AppDelegate.showWindowFromMenu), keyEquivalent: "")
                it.target = target
                m.addItem(it)
            }
        }
        if !st.near.isEmpty {
            let head = NSMenuItem(title: "接近买点(5%%) \(st.near.count) 只", action: nil, keyEquivalent: "")
            head.attributedTitle = Self.attr("接近买点(5%) \(st.near.count) 只", size: 12, color: Self.yellow)
            m.addItem(head)
            for s in st.near {
                let it = NSMenuItem(title: String(format: "  %@  %.2f（+%.1f%%）", s.name, s.price, (s.price - s.bp) / s.bp * 100),
                                    action: #selector(AppDelegate.showWindowFromMenu), keyEquivalent: "")
                it.target = target
                m.addItem(it)
            }
        }
        if st.crossed.isEmpty && st.near.isEmpty {
            m.addItem(NSMenuItem(title: "无到价 · 无接近买点标的", action: nil, keyEquivalent: ""))
        }

        // 大事记：关注池公告/分红除息/重大利空（服务端 6h 缓存聚合）
        if !st.events.isEmpty {
            m.addItem(.separator())
            let head = NSMenuItem(title: "大事记", action: nil, keyEquivalent: "")
            head.attributedTitle = Self.attr("大事记 · 近14天 \(st.events.count) 条", size: 12, bold: true)
            m.addItem(head)
            for e in st.events.prefix(10) {
                let tag: String, color: NSColor?
                switch e.kind {
                case "bad":    tag = "利空"; color = Self.greenDown   // 跌绿口径：利空=绿
                case "good":   tag = "利好"; color = Self.redUp      // 涨红口径：利好=红
                case "div":    tag = "分红"; color = Self.redUp
                case "report": tag = "财报"; color = Self.yellow
                default:       tag = "公告"; color = nil
                }
                let d = String(e.date.suffix(5))  // MM-DD
                let t = e.title.count > 26 ? String(e.title.prefix(26)) + "…" : e.title
                let line = NSMutableAttributedString()
                line.append(Self.attr("\(d) ", size: 11, color: .secondaryLabelColor))
                line.append(Self.attr("\(tag) ", size: 11, bold: true, color: color))
                line.append(Self.attr("\(e.name) \(t)", size: 11))
                let it = NSMenuItem(title: "  \(d) \(tag) \(e.name) \(t)",
                                    action: #selector(AppDelegate.jumpToEvent(_:)), keyEquivalent: "")
                it.attributedTitle = line
                it.target = target
                it.representedObject = e.code + "|||" + (e.url ?? "")  // 点击 → 打开公告原文（无原文的div事件→跳该股研究行）
                m.addItem(it)
            }
            if st.events.count > 10 {
                let more = NSMenuItem(title: "  …共 \(st.events.count) 条，打开平台查看", action: nil, keyEquivalent: "")
                more.attributedTitle = Self.attr("  …共 \(st.events.count) 条", size: 11, color: .secondaryLabelColor)
                m.addItem(more)
            }
        }

        m.addItem(.separator())
        let cards = NSMenuItem(title: "大事记 · 个股卡片", action: #selector(AppDelegate.showEventCards), keyEquivalent: "2")
        cards.target = target
        m.addItem(cards)
        let open = NSMenuItem(title: "打开郎刚投资", action: #selector(AppDelegate.showWindowFromMenu), keyEquivalent: "1")
        open.target = target
        m.addItem(open)
        let autostart = NSMenuItem(title: "开机自启动", action: #selector(AppDelegate.toggleLaunchAtLogin), keyEquivalent: "")
        autostart.target = target
        if #available(macOS 13.0, *) { autostart.state = SMAppService.mainApp.status == .enabled ? .on : .off }
        m.addItem(autostart)
        m.addItem(NSMenuItem(title: "退出", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        return m
    }

    static func thou(_ v: Double) -> String {
        let i = Int(v.rounded())
        let s = String(i)
        var out = ""
        var c = 0
        for ch in s.reversed() {
            out.insert(ch, at: out.startIndex)
            c += 1
            if c % 3 == 0, c < s.count { out.insert(",", at: out.startIndex) }
        }
        return out
    }

    static let redUp = NSColor(red: 1.0, green: 0.35, blue: 0.35, alpha: 1)      // 涨=红（中国习惯）
    static let greenDown = NSColor(red: 0.3, green: 0.85, blue: 0.5, alpha: 1)
    static let yellow = NSColor.systemYellow

    static func attr(_ s: String, size: CGFloat, bold: Bool = false, color: NSColor? = nil) -> NSAttributedString {
        var attrs: [NSAttributedString.Key: Any] = [.font: bold ? NSFont.boldSystemFont(ofSize: size) : NSFont.systemFont(ofSize: size)]
        if let color { attrs[.foregroundColor] = color }
        return NSAttributedString(string: s, attributes: attrs)
    }
}
