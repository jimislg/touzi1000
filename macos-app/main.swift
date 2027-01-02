// 投资平台 Mac 原生 app
// 架构：原生窗口 + WKWebView → 本地反向代理(proxy.swift) → 云端 VPS（唯一数据源，实时同步）。
// 原生定制：菜单栏常驻（总资产/当日盈亏/到价清单）、后台到价监控+系统通知、Dock 徽章、开机自启动。
import Cocoa
import WebKit
import UserNotifications
import ServiceManagement

let BASE = "http://149.28.89.105:8307"
let KEY = "lg2026"
var LOCAL = ""

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, UNUserNotificationCenterDelegate {
    var window: NSWindow!
    var web: WKWebView!
    var statusItem: NSStatusItem!
    var cardWindow: NSWindow?
    var cardWeb: WKWebView?
    var lastTrigger = Date.distantPast
    var progressObs: NSKeyValueObservation?

    func applicationDidFinishLaunching(_ note: Notification) {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()  // 持久化 cookie / localStorage（页面草稿）
        web = WKWebView(frame: .zero, configuration: cfg)
        web.navigationDelegate = self
        web.autoresizingMask = [.width, .height]

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1380, height: 920),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "郎刚投资"
        window.isReleasedWhenClosed = false  // 关窗=仅隐藏。AppKit 默认 close 即释放窗口，之后 Dock 重开会向僵尸窗口发消息 → SIGSEGV（2027-01-02 崩溃报告定位）
        window.contentView = web
        window.minSize = NSSize(width: 980, height: 640)
        window.center()
        window.setFrameAutosaveName("InvestPlatformMain")

        buildMenu()

        progressObs = web.observe(\.estimatedProgress, options: [.new]) { [weak self] wv, _ in
            guard let self else { return }
            self.window.title = wv.estimatedProgress < 0.999 ? "郎刚投资 — 加载中…" : "郎刚投资"
        }

        // 窗口获得焦点 / app 激活 → 调页面自身的 refresh(true)，等价于手动点刷新，
        // 不整页重载、不丢草稿（页面 refresh 内部有 pendingRefresh 去重）
        NotificationCenter.default.addObserver(
            forName: NSWindow.didBecomeKeyNotification, object: window, queue: .main
        ) { [weak self] _ in self?.softRefresh(force: false) }

        // 通知权限 + 点通知唤起窗口
        UNUserNotificationCenter.current().delegate = self
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }

        // 菜单栏常驻 + 后台监控（关窗也在跑，到价弹系统通知）
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "…"
        Monitor.shared.onUpdate = { [weak self] st in self?.updateStatusTitle(st) }
        Monitor.shared.start(port: LOCAL)

        load()
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    // 关窗只隐藏，app 留在菜单栏继续监控
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag, window != nil, window.isVisible == false { showWindow() }
        return true
    }

    func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // MARK: - 菜单栏标题：当日盈亏，涨红跌绿

    func updateStatusTitle(_ st: Monitor.Stats) {
        guard let btn = statusItem.button else { return }
        if st.ok {
            let sign = st.dayPL >= 0 ? "▲" : "▼"
            let pct = String(format: "%+.2f%%", st.dayPct * 100)
            btn.attributedTitle = Monitor.attr("\(sign)\(pct)", size: 12, bold: true,
                                               color: st.dayPL >= 0 ? Monitor.redUp : Monitor.greenDown)
        } else if st.totalAssets > 0 {
            btn.attributedTitle = Monitor.attr("…", size: 12)
        } else {
            btn.attributedTitle = Monitor.attr("⋯", size: 12)
        }
        statusItem.menu = Monitor.shared.buildMenu(self)
    }

    // MARK: - 刷新

    func softRefresh(force: Bool) {
        if !force, Date().timeIntervalSince(lastTrigger) < 20 { return }
        lastTrigger = Date()
        web.evaluateJavaScript(
            "typeof refresh==='function' ? refresh(true) : null", completionHandler: nil)
    }

    @objc func refreshData() { softRefresh(force: true) }      // Cmd+R：页面内刷新
    @objc func reloadPage() { load() }                          // Cmd+Shift+R：整页重载
    @objc func showWindowFromMenu() { showWindow() }
    @objc func monitorNow() { Monitor.shared.start(port: LOCAL) }  // 保留入口（重复 start 幂等）

    // 大事记：打开个股卡片窗口（可选锚定某只股票）
    @objc func showEventCards() { openCards(code: nil) }

    func openCards(code: String?) {
        if cardWindow == nil {
            let cfg = WKWebViewConfiguration()
            cardWeb = WKWebView(frame: .zero, configuration: cfg)
            cardWeb!.navigationDelegate = self
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 780),
                             styleMask: [.titled, .closable, .resizable],
                             backing: .buffered, defer: false)
            w.title = "大事记 · 个股卡片"
            w.contentView = cardWeb
            w.center()
            w.isReleasedWhenClosed = false
            cardWindow = w
        }
        guard let cardWindow, let cardWeb else { return }
        var anchor = ""
        if let code, code.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "." }) { anchor = "#" + code }
        if let u = URL(string: "http://127.0.0.1:\(LOCAL)/events.html?key=\(KEY)\(anchor)") {
            cardWeb.load(URLRequest(url: u, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 40))
        }
        cardWindow.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // 大事记菜单项：打开个股卡片窗口并锚定该股（卡片内含摘要，原文链接按需点）
    @objc func jumpToEvent(_ sender: NSMenuItem) {
        guard let payload = sender.representedObject as? String else { return }
        let parts = payload.components(separatedBy: "|||")
        guard let code = parts.first, code.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "." }) else { return }
        openCards(code: code)
    }

    @objc func toggleLaunchAtLogin() {
        guard #available(macOS 13.0, *) else { return }
        if SMAppService.mainApp.status == .enabled {
            try? SMAppService.mainApp.unregister()
        } else {
            try? SMAppService.mainApp.register()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self, let st = self.statusItem?.menu else { return }
            // 刷新菜单勾选状态
            for item in st.items where item.title == "开机自启动" {
                item.state = SMAppService.mainApp.status == .enabled ? .on : .off
            }
        }
    }

    func load() {
        if LOCAL.isEmpty {
            showOffline("本地代理启动失败")
            return
        }
        guard let u = URL(string: "http://127.0.0.1:\(LOCAL)/?key=\(KEY)") else { return }
        web.load(URLRequest(url: u, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 40))
    }

    // MARK: - 菜单

    func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem(); main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "隐藏窗口（监控继续）", action: #selector(NSWindow.orderOut(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出郎刚投资", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu

        let viewItem = NSMenuItem(); main.addItem(viewItem)
        let viewMenu = NSMenu(title: "视图")
        viewMenu.addItem(withTitle: "刷新数据", action: #selector(refreshData), keyEquivalent: "r")
        let hard = NSMenuItem(title: "整页重载", action: #selector(reloadPage), keyEquivalent: "R")
        hard.keyEquivalentModifierMask = [.command, .shift]
        viewMenu.addItem(hard)
        viewItem.submenu = viewMenu

        NSApp.mainMenu = main
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.evaluateJavaScript(
            "try{if(typeof $!=='function')return 0;var c=$('autoChk');if(c&&!c.checked){c.checked=true;if(typeof autoLoop==='function')autoLoop();}}catch(e){}",
            completionHandler: nil)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        showOffline(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        showOffline(error.localizedDescription)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // 卡片窗口里点「公告原文」(target=_blank)：外部链接交给系统浏览器，不覆盖卡片页
        if webView !== web, let u = navigationAction.request.url, u.host?.contains("127.0.0.1") != true {
            NSWorkspace.shared.open(u)
            return nil
        }
        webView.load(navigationAction.request)
        return nil
    }

    // UNUserNotificationCenterDelegate：点系统通知 → 打开大事记卡片窗口锚定该股
    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let code = response.notification.request.content.userInfo["code"] as? String
        DispatchQueue.main.async { self.openCards(code: code) }
        completionHandler()
    }

    func showOffline(_ msg: String) {
        let html = """
        <html><body style="font-family:-apple-system,'PingFang SC';display:flex;align-items:center;\
        justify-content:center;height:100%;margin:0;background:#16181d;color:#e8e8ea">
        <div style="text-align:center">
          <div style="font-size:20px;margin-bottom:10px">无法连接云端（149.28.89.105）</div>
          <div style="opacity:.55;font-size:13px;margin-bottom:18px">\(msg.isEmpty ? "请检查网络" : msg)</div>
          <a href="http://127.0.0.1:\(LOCAL)/?key=\(KEY)" style="color:#5aa9ff;font-size:15px">重试</a>
        </div></body></html>
        """
        web.loadHTMLString(html, baseURL: URL(string: "http://127.0.0.1:\(LOCAL)"))
    }
}

let app = NSApplication.shared
let proxy = ReverseProxy.shared
LOCAL = proxy.start() ? String(proxy.localPort) : ""
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
