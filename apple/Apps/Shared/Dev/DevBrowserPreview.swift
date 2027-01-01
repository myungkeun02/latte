import SwiftUI
import WebKit
import StudioCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - PlatformImage PNG encoding

private extension PlatformImage {
    func encodedPNGData() -> Data? {
        #if os(iOS)
        return pngData()
        #else
        guard let cg = cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            guard let tiff = tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) else { return nil }
            return rep.representation(using: .png, properties: [:])
        }
        return NSBitmapImageRep(cgImage: cg).representation(using: .png, properties: [:])
        #endif
    }
}

// MARK: - Design Mode JS Inspector (runs in isolated WKContentWorld.defaultClient)
// Adapted from stablyai/orca (MIT): element selector, stable class filtering, computed styles, HTML redaction, React Fiber.

private enum DesignModeScripts {
    static let handlerName = "axDesignMode"

    static let bootstrapJS: String = """
    (function(){
    if(window.__axDesignMode)return;
    var SP=['display','position','flexDirection','justifyContent','alignItems','gap','width','height','padding','margin','fontFamily','fontSize','fontWeight','lineHeight','color','backgroundColor','border','borderRadius','boxShadow','opacity','zIndex'];
    var on=false,hov=null,host=null,cStyle=null,box=null,lbl=null,tOrig=null,lastTP=0;
    function ensure(){
      if(host&&host.isConnected)return;
      host=document.createElement('div');host.setAttribute('data-ax-design-overlay','1');
      host.style.cssText='position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
      var r=host.attachShadow?host.attachShadow({mode:'open'}):host;
      box=document.createElement('div');box.style.cssText='position:fixed;display:none;pointer-events:none;border:2px solid #007AFF;background:rgba(0,122,255,0.14);border-radius:4px;box-sizing:border-box;transition:all 40ms ease-out;';
      lbl=document.createElement('div');lbl.style.cssText='position:fixed;display:none;pointer-events:none;background:#007AFF;color:#fff;font:600 11px/1.3 -apple-system,BlinkMacSystemFont,ui-monospace,monospace;padding:3px 7px;border-radius:6px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.22);';
      r.appendChild(box);r.appendChild(lbl);(document.documentElement||document.body).appendChild(host);
    }
    function setCur(v){
      if(v){if(!cStyle||!cStyle.isConnected){cStyle=document.createElement('style');cStyle.setAttribute('data-ax-design-overlay','1');cStyle.textContent='html,body,*{cursor:pointer!important;touch-action:manipulation!important;}';(document.head||document.documentElement).appendChild(cStyle);}}
      else if(cStyle){cStyle.remove();cStyle=null;}
    }
    function hide(){if(box)box.style.display='none';if(lbl)lbl.style.display='none';}
    function clamp(s,m){if(!s)return'';s=String(s);return s.length>m?s.slice(0,m)+'…':s;}
    function hasSec(v){return !!v&&/eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}|\\b(?:(?:sk|pk)[-_]|(?:ghp|gho|ghu|ghs)_|(?:xoxb|xoxp)-|AIza)[-_A-Za-z0-9]{16,}\\b|bearer\\s+[A-Za-z0-9._~+\\/=-]{16,}/i.test(v);}
    function esc(v){return(window.CSS&&typeof window.CSS.escape==='function')?window.CSS.escape(v):String(v).replace(/[^a-zA-Z0-9_-]/g,function(c){return'\\\\'+c;});}
    function hashy(v){return/^[A-Za-z0-9_-]{12,}$/.test(v)&&/\\d/.test(v)&&/[A-Z]/.test(v);}
    function clsOf(el,m){if(!el.classList)return[];var o=[];for(var i=0;i<el.classList.length&&o.length<m;i++){var c=el.classList[i];if(!c||c.length>60||hasSec(c)||/^css-[a-z0-9]+$/i.test(c)||hashy(c))continue;o.push(c);}return o;}
    function part(el){var t=el.tagName.toLowerCase();if(el.id&&!hasSec(el.id))return t+'#'+esc(el.id);var c=clsOf(el,2);return c.length?t+c.map(function(x){return'.'+esc(x);}).join(''):t;}
    function uniq(s){try{return document.querySelectorAll(s).length===1;}catch(e){return false;}}
    function nth(el){var t=el.tagName,i=1,p=el.previousElementSibling;while(p){if(p.tagName===t)i++;p=p.previousElementSibling;}if(i>1)return':nth-of-type('+i+')';var n=el.nextElementSibling;while(n){if(n.tagName===t)return':nth-of-type(1)';n=n.nextElementSibling;}return'';}
    function buildSel(el){var ps=[],c=el;while(c&&c.nodeType===1&&c!==document.body&&ps.length<10){var p=part(c),cand=[p].concat(ps).join(' > ');if(c.parentElement&&!uniq(cand))p+=nth(c);ps.unshift(p);var s=ps.join(' > ');if(uniq(s))return clamp(s,260);c=c.parentElement;}return clamp(ps.join(' > ')||el.tagName.toLowerCase(),260);}
    function buildPath(el){var ps=[],c=el;while(c&&c!==document.documentElement&&ps.length<6){var t=c.tagName.toLowerCase();if(t==='html'||t==='body')break;var l=t,a=c.getAttribute('aria-label'),r=c.getAttribute('role'),cl=clsOf(c,1);if(c.id&&!hasSec(c.id))l='#'+esc(c.id);else if(a&&!hasSec(a))l=t+'[aria-label="'+clamp(a,36).replace(/"/g,'\\\\"')+'"]';else if(r&&!hasSec(r))l=t+'[role="'+clamp(r,24)+'"]';else if(cl.length)l='.'+esc(cl[0]);ps.unshift(l);c=c.parentElement;}return clamp(ps.join(' > '),240);}
    function styles(el){var cs=window.getComputedStyle(el),o={};for(var i=0;i<SP.length;i++){var k=SP[i];o[k]=cs.getPropertyValue(k.replace(/[A-Z]/g,function(m){return'-'+m.toLowerCase();}))||'';}return o;}
    function html(el){var c=el.cloneNode(true),sc=c.querySelectorAll?c.querySelectorAll('script'):[];for(var i=0;i<sc.length;i++)sc[i].remove();function red(x){if(x.hasAttribute&&x.hasAttribute('value'))x.setAttribute('value','[redacted]');if(x.tagName==='TEXTAREA')x.textContent='[redacted]';}if(c.matches&&c.matches('input,textarea'))red(c);var ins=c.querySelectorAll?c.querySelectorAll('input,textarea'):[];for(var j=0;j<ins.length;j++)red(ins[j]);return clamp(c.outerHTML||'',2200);}
    function hi(el){if(!on||!el||el===document.documentElement||el===document.body){hide();return;}if(el.closest&&el.closest('[data-ax-design-overlay="1"]'))return;ensure();var r=el.getBoundingClientRect();if(r.width<=0||r.height<=0){hide();return;}box.style.display='block';box.style.left=r.left+'px';box.style.top=r.top+'px';box.style.width=r.width+'px';box.style.height=r.height+'px';lbl.textContent=part(el)+' · '+Math.round(r.width)+'×'+Math.round(r.height);lbl.style.display='block';lbl.style.top=(r.bottom+30<=window.innerHeight?r.bottom+5:Math.max(4,r.top-26))+'px';lbl.style.left=Math.max(4,Math.min(window.innerWidth-220,r.left))+'px';}
    function at(x,y){var el=document.elementFromPoint(x,y);return(!el||(el.closest&&el.closest('[data-ax-design-overlay="1"]')))?null:el;}
    function pick(el){if(!on||!el)return;var r=el.getBoundingClientRect();hide();try{window.webkit.messageHandlers.\(handlerName).postMessage(JSON.stringify({type:'pick',element:{tagName:el.tagName.toLowerCase(),selector:buildSel(el),readablePath:buildPath(el),outerHTML:html(el),textSnippet:clamp((el.innerText||el.textContent||'').replace(/\\s+/g,' ').trim(),220)||null,computedStyles:styles(el),reactComponents:null,sourceFile:null,rectViewport:{x:Math.round(r.left),y:Math.round(r.top),width:Math.round(r.width),height:Math.round(r.height)},viewportWidth:window.innerWidth,viewportHeight:window.innerHeight,pageURL:window.location.href,pageTitle:document.title||''}}));}catch(e){}}
    function blk(e){if(!on)return;e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();}
    document.addEventListener('mousemove',function(e){if(!on)return;var el=at(e.clientX,e.clientY);if(el&&el!==hov){hov=el;hi(el);}},true);
    document.addEventListener('pointerdown',blk,true);document.addEventListener('mousedown',blk,true);document.addEventListener('mouseup',blk,true);
    document.addEventListener('touchstart',function(e){if(!on||!e.touches||e.touches.length!==1)return;var t=e.touches[0];tOrig={x:t.clientX,y:t.clientY};var el=at(t.clientX,t.clientY);if(el){hov=el;hi(el);}},{capture:true,passive:true});
    document.addEventListener('touchend',function(e){if(!on||!tOrig||!e.changedTouches||e.changedTouches.length!==1)return;var t=e.changedTouches[0];var dx=Math.abs(t.clientX-tOrig.x),dy=Math.abs(t.clientY-tOrig.y);tOrig=null;if(dx>10||dy>10){hide();return;}e.preventDefault();e.stopPropagation();lastTP=Date.now();var el=at(t.clientX,t.clientY)||hov;if(el)pick(el);},{capture:true,passive:false});
    document.addEventListener('touchcancel',function(){tOrig=null;hide();},{capture:true,passive:true});
    document.addEventListener('click',function(e){if(!on)return;blk(e);if(Date.now()-lastTP<400)return;var el=at(e.clientX,e.clientY)||hov;if(el)pick(el);},true);
    document.addEventListener('keydown',function(e){if(on&&e.key==='Escape'){e.preventDefault();e.stopPropagation();window.__axDesignMode.setEnabled(false);try{window.webkit.messageHandlers.\(handlerName).postMessage(JSON.stringify({type:'exit'}));}catch(err){}}},true);
    window.__axDesignMode={setEnabled:function(v){on=Boolean(v);setCur(on);if(on){ensure();}else{hov=null;tOrig=null;hide();}},hideOverlay:hide};
    })();
    """

    static let reactMetaJS: String = """
    try{var el=document.querySelector(sel);if(!el)return null;var keys=Object.keys(el),fiber=null;
    for(var i=0;i<keys.length;i++){if(keys[i].indexOf('__reactFiber$')===0||keys[i].indexOf('__reactInternalInstance$')===0){fiber=el[keys[i]];break;}}
    if(!fiber)return null;var comps=[],src=null,d=0;
    while(fiber&&d<30){var t=fiber.type||fiber.elementType;var nm=t&&typeof t!=='string'?(t.displayName||t.name||(t.render&&(t.render.displayName||t.render.name))):null;
    if(nm&&nm.length>2&&!/^(Fragment|Root|Routes|Route|Outlet|Provider|Consumer|Suspense)$/.test(nm)&&comps.indexOf(nm)===-1&&comps.length<5)comps.push(nm);
    var dbg=fiber._debugSource||(fiber._debugOwner&&fiber._debugOwner._debugSource);
    if(!src&&dbg&&dbg.fileName&&dbg.lineNumber)src=String(dbg.fileName).replace(/^.*\\/src\\//,'src/')+':'+dbg.lineNumber;
    fiber=fiber.return;d++;}
    return JSON.stringify({reactComponents:comps.length?comps.slice().reverse().map(function(c){return'<'+c+'>';}).join(' ').slice(0,200):null,sourceFile:src?String(src).slice(0,200):null});}catch(e){return null;}
    """
}

// MARK: - Weak WKScriptMessageHandler Proxy

private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

// MARK: - Browser Controller

@MainActor @Observable
final class DevBrowserController: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    var currentURL: URL?
    var pageTitle = ""
    var isLoading = false
    var canGoBack = false
    var canGoForward = false
    var loadError: String?
    var isEmptyDocument = false
    var designMode = false {
        didSet { applyDesignModeToWebView() }
    }
    var capturedElement: DevDesignElement?
    var capturedImage: PlatformImage?
    var capturedPNG: Data?
    var capturingSnapshot = false
    var requestedTarget: DevPreviewTarget?
    var requestedTargetNonce = 0

    @ObservationIgnored weak var webView: WKWebView?
    @ObservationIgnored private var pendingRequest: URLRequest?
    @ObservationIgnored private var lastRequest: URLRequest?
    @ObservationIgnored private var hubAuthHeaders: [String: String] = [:]
    @ObservationIgnored private var hubBaseURL: URL?
    /// Builds the hub proxy URL of a dev server, so in-page `localhost` navigations can go through the hub.
    @ObservationIgnored var resolveProxyURL: (@MainActor (_ host: String, _ port: Int, _ path: String) -> URL?)?
    /// Host of the proxied preview. Kept while the page hops to an external site (OAuth) and until a direct URL is opened.
    @ObservationIgnored private var proxyHost: String?
    @ObservationIgnored private var observations: [NSKeyValueObservation] = []
    @ObservationIgnored private var emptyCheckTask: Task<Void, Never>?
    @ObservationIgnored private(set) var captureSeq = 0
    #if DEBUG
    @ObservationIgnored private var didRunDesignDemo = false
    #endif

    private static let authHeaderKeys = ["Authorization", "CF-Access-Client-Id", "CF-Access-Client-Secret"]

    var hasPendingOrActiveLoad: Bool {
        webView?.url != nil || pendingRequest != nil || lastRequest != nil
    }

    isolated deinit {
        observations.forEach { $0.invalidate() }
        emptyCheckTask?.cancel()
    }

    func attach(_ view: WKWebView) {
        if webView !== view || observations.isEmpty {
            stopObserving()
            webView = view
            observations = [observe(\.url, of: view), observe(\.title, of: view), observe(\.canGoBack, of: view), observe(\.canGoForward, of: view)]
        }
        view.navigationDelegate = self
        view.uiDelegate = self
        // A new, still blank view must not wipe the address: `lastRequest` is about to bring the page back.
        if view.url != nil { syncNavState(view) }
        if pendingRequest == nil, view.url == nil, let last = lastRequest { pendingRequest = last }
        flushPendingIfNeeded(on: view)
    }

    /// The view is going away. Ignored when another view already took over (split tree reshape).
    func detach(_ view: WKWebView) {
        guard webView === view else { return }
        stopObserving()
        cancelEmptyCheck()
        webView = nil
    }

    /// `history.pushState`/`replaceState` and hash routes never reach the navigation delegate, only KVO.
    private func observe<Value>(_ keyPath: KeyPath<WKWebView, Value>, of view: WKWebView) -> NSKeyValueObservation {
        view.observe(keyPath) { [weak self] view, _ in
            MainActor.assumeIsolated { self?.observedChange(in: view) }
        }
    }

    private func stopObserving() {
        observations.forEach { $0.invalidate() }
        observations = []
    }

    private func observedChange(in view: WKWebView) {
        guard webView === view else { return }
        syncNavState(view)
        // While a load is running `url` is provisional and goes back if it fails: `lastRequest` must stay the one to retry.
        if !isLoading, !view.isLoading { recordCommittedRequest(view.url) }
    }

    func flushPendingIfNeeded(on view: WKWebView) {
        guard view.window != nil, let req = pendingRequest else { return }
        pendingRequest = nil
        view.load(req)
    }

    func requestNavigation(to target: DevPreviewTarget) {
        requestedTarget = target
        requestedTargetNonce &+= 1
    }

    func consumeRequestedTarget() -> DevPreviewTarget? {
        defer { requestedTarget = nil }
        return requestedTarget
    }

    func teardownForSheetDismissal() {
        let wv = webView
        stopObserving()
        cancelEmptyCheck()
        wv?.stopLoading()
        wv?.navigationDelegate = nil
        wv?.uiDelegate = nil
        webView = nil
        isLoading = false
        designMode = false
        clearCapture()
        loadError = nil
        isEmptyDocument = false
        currentURL = nil
        pageTitle = ""
        canGoBack = false
        canGoForward = false
        pendingRequest = nil
        lastRequest = nil
        hubAuthHeaders = [:]
        proxyHost = nil
    }

    func resetForNewSession() {
        requestedTarget = nil
        teardownForSheetDismissal()
    }

    func dismissLoadError() { loadError = nil }

    func dismissEmptyDocument() {
        cancelEmptyCheck()
        isEmptyDocument = false
    }

    func load(url: URL, client: APIClient?, allowAuth: Bool, hubBaseURL: URL? = nil) {
        if let base = hubBaseURL ?? client?.config.baseURL { self.hubBaseURL = base }
        proxyHost = DevBrowserNavigationPolicy.parseProxiedHubURL(url, hubBaseURL: self.hubBaseURL)?.host
        cancelEmptyCheck()
        let shouldAttachAuth = allowAuth
            && client != nil
            && DevBrowserNavigationPolicy.shouldAttachAuth(url: url, hubBaseURL: client?.config.baseURL)
        let req = shouldAttachAuth ? client!.request(url) : URLRequest(url: url)
        if shouldAttachAuth, let headers = req.allHTTPHeaderFields {
            var kept: [String: String] = [:]
            for key in Self.authHeaderKeys { if let val = headers[key] { kept[key] = val } }
            if !kept.isEmpty { hubAuthHeaders = kept }
        }
        lastRequest = req
        loadError = nil
        isEmptyDocument = false
        guard let webView, webView.window != nil else { pendingRequest = req; return }
        pendingRequest = nil
        webView.load(req)
    }

    func reload() {
        cancelEmptyCheck()
        let hadError = loadError != nil
        loadError = nil
        isEmptyDocument = false
        if let last = lastRequest, hadError || webView?.url == nil || (webView?.url != last.url) {
            pendingRequest = last
            if let webView { flushPendingIfNeeded(on: webView) }
        } else if let webView, webView.url != nil {
            webView.reload()
        } else if let last = lastRequest {
            pendingRequest = last
            if let webView { flushPendingIfNeeded(on: webView) }
        }
    }

    func stopLoading() {
        webView?.stopLoading()
        isLoading = false
    }

    func goBack() { webView?.goBack() }
    func goForward() { webView?.goForward() }

    /// Takes a full visible-viewport PNG snapshot of the current webView (for 1-click attach to chat).
    func captureFullViewportPNG() async -> Data? {
        guard let webView, webView.bounds.width > 1, webView.bounds.height > 1 else { return nil }
        guard let img = try? await webView.takeSnapshot(configuration: nil) else { return nil }
        return await Task.detached(priority: .userInitiated) { img.encodedPNGData() }.value
    }

    func clearCapture() {
        captureSeq &+= 1
        capturedElement = nil
        capturedImage = nil
        capturedPNG = nil
        capturingSnapshot = false
    }

    func applyDesignModeToWebView() {
        guard let webView else { return }
        webView.evaluateJavaScript(DesignModeScripts.bootstrapJS, in: nil, in: .defaultClient) { [weak self] _ in
            Task { @MainActor in
                guard let self, let wv = self.webView else { return }
                wv.evaluateJavaScript("window.__axDesignMode&&window.__axDesignMode.setEnabled(\(self.designMode ? "true" : "false"));", in: nil, in: .defaultClient, completionHandler: nil)
            }
        }
    }

    private func authHeaders(for url: URL) -> [String: String] {
        guard DevBrowserNavigationPolicy.shouldAttachAuth(url: url, hubBaseURL: hubBaseURL) else { return [:] }
        let source = !hubAuthHeaders.isEmpty ? hubAuthHeaders : (lastRequest?.allHTTPHeaderFields ?? [:])
        return source.filter { Self.authHeaderKeys.contains($0.key) }
    }

    /// Remembers the page on screen, SPA routes included, for reload and for a view rebuilt by a split tree reshape.
    private func recordCommittedRequest(_ url: URL?) {
        guard let url, url.scheme?.lowercased() != "about" else { return }
        var request = URLRequest(url: url)
        for (key, value) in authHeaders(for: url) { request.setValue(value, forHTTPHeaderField: key) }
        lastRequest = request
        if let host = DevBrowserNavigationPolicy.parseProxiedHubURL(url, hubBaseURL: hubBaseURL)?.host { proxyHost = host }
    }

    /// The same request through the hub when it goes to `localhost` of the previewed host. Method, body and content type
    /// are kept (OAuth `form_post` callbacks); `Origin`, `Referer` and cookies of the sending page are not.
    private func proxiedLoopbackRequest(for original: URLRequest) -> URLRequest? {
        guard let resolveProxyURL, let url = DevBrowserNavigationPolicy.rewrittenLoopbackProxyURL(
            for: original.url, proxyHost: proxyHost, hubBaseURL: hubBaseURL, buildProxyURL: resolveProxyURL
        ) else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = original.httpMethod
        if let body = original.httpBody { request.httpBody = body } else if let stream = original.httpBodyStream { request.httpBodyStream = stream }
        for key in ["Content-Type", "Accept"] { request.setValue(original.value(forHTTPHeaderField: key), forHTTPHeaderField: key) }
        for (key, value) in authHeaders(for: url) { request.setValue(value, forHTTPHeaderField: key) }
        return request
    }

    private func cancelEmptyCheck() {
        emptyCheckTask?.cancel()
        emptyCheckTask = nil
    }

    /// Reports a blank page only after a short grace, and keeps looking so a slow SPA mount clears the notice by itself.
    private func scheduleEmptyCheck(on view: WKWebView) {
        cancelEmptyCheck()
        let checkJS = "(function(){var b=document.body;if(!b)return false;if((b.innerText||'').trim().length>0)return true;return b.querySelector('img,svg,canvas,video,iframe,input,button,a')!==null;})();"
        emptyCheckTask = Task { [weak self, weak view] in
            for (step, delay) in [0, 350, 1000, 2000, 4000, 8000].enumerated() {
                if delay > 0 { try? await Task.sleep(for: .milliseconds(delay)) }
                guard !Task.isCancelled, let view else { return }
                let hasContent = await withCheckedContinuation { cont in
                    view.evaluateJavaScript(checkJS, in: nil, in: .defaultClient) { cont.resume(returning: (try? $0.get()) as? Bool ?? true) }
                }
                guard !Task.isCancelled, let self, self.webView === view, !self.isLoading, self.loadError == nil else { return }
                if hasContent { self.isEmptyDocument = false; return }
                if step > 0 { self.isEmptyDocument = true }
            }
        }
    }

    // MARK: WKNavigationDelegate

    private func hasAuthHeaders(_ req: URLRequest) -> Bool {
        Self.authHeaderKeys.contains { req.value(forHTTPHeaderField: $0) != nil }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        let req = navigationAction.request
        if navigationAction.targetFrame?.isMainFrame == true, let proxied = proxiedLoopbackRequest(for: req) {
            decisionHandler(.cancel)
            lastRequest = proxied
            webView.load(proxied)
            return
        }
        switch DevBrowserNavigationPolicy.evaluate(url: req.url, hasAuthHeaders: hasAuthHeaders(req), hubBaseURL: hubBaseURL) {
        case .allow: decisionHandler(.allow)
        case .cancel: decisionHandler(.cancel)
        case .reloadUnauthenticated(let cleanURL):
            decisionHandler(.cancel)
            if navigationAction.targetFrame?.isMainFrame != false {
                let cleanReq = URLRequest(url: cleanURL)
                lastRequest = cleanReq
                webView.load(cleanReq)
            }
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        cancelEmptyCheck()
        isLoading = true; loadError = nil; isEmptyDocument = false; syncNavState(webView)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading = false
        syncNavState(webView)
        recordCommittedRequest(webView.url)
        if designMode { applyDesignModeToWebView() }
        #if DEBUG
        if !didRunDesignDemo, let demoMode = Router.debugArgValue("-ax.designDemo"), !demoMode.isEmpty,
           let url = webView.url, url.scheme?.lowercased() != "about" {
            didRunDesignDemo = true; designMode = true
            Task { @MainActor [weak self, weak webView] in
                try? await Task.sleep(for: .milliseconds(700))
                guard let self, let wv = webView, self.designMode else { return }
                let ev = demoMode == "hover" ? "mousemove" : "click"
                _ = try? await wv.evaluateJavaScript("(function(){var el=document.querySelector('#deploy-btn')||document.querySelector('button,h1');if(!el)return;var r=el.getBoundingClientRect();el.dispatchEvent(new MouseEvent('\(ev)',{bubbles:true,cancelable:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2}));})();")
            }
        }
        #endif
        scheduleEmptyCheck(on: webView)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard navigationAction.targetFrame == nil else { return nil }
        let req = navigationAction.request
        if let proxied = proxiedLoopbackRequest(for: req) {
            lastRequest = proxied
            webView.load(proxied)
            return nil
        }
        switch DevBrowserNavigationPolicy.evaluate(url: req.url, hasAuthHeaders: hasAuthHeaders(req), hubBaseURL: hubBaseURL) {
        case .allow: lastRequest = req; webView.load(req)
        case .reloadUnauthenticated(let cleanURL): let r = URLRequest(url: cleanURL); lastRequest = r; webView.load(r)
        case .cancel: break
        }
        return nil
    }

    private static func localizedLoadError(_ error: Error) -> String {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorNotConnectedToInternet: return "인터넷 연결이 끊어져 있어요."
            case NSURLErrorNetworkConnectionLost: return "서버와의 연결이 중간에 끊겼어요."
            case NSURLErrorCannotConnectToHost: return "미리보기 서버에 연결할 수 없어요. 개발 서버가 켜져 있는지 확인해 주세요."
            case NSURLErrorCannotFindHost: return "주소를 찾지 못했어요. URL을 다시 확인해 주세요."
            case NSURLErrorTimedOut: return "응답 시간이 초과됐어요."
            case NSURLErrorAppTransportSecurityRequiresSecureConnection: return "보안 정책 때문에 http:// 주소를 열 수 없어요. https:// 주소로 다시 시도해 주세요."
            case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted: return "보안(HTTPS) 연결을 확인하지 못했어요."
            default: break
            }
        }
        return error.localizedDescription
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        isLoading = false
        if (error as NSError).code != NSURLErrorCancelled { loadError = Self.localizedLoadError(error) }
        syncNavState(webView)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        isLoading = false
        if (error as NSError).code != NSURLErrorCancelled { loadError = Self.localizedLoadError(error) }
        syncNavState(webView)
    }

    private func syncNavState(_ webView: WKWebView) {
        // Called on every KVO change: write only what changed so views do not refresh for nothing.
        if currentURL != webView.url { currentURL = webView.url }
        if pageTitle != webView.title ?? "" { pageTitle = webView.title ?? "" }
        if canGoBack != webView.canGoBack { canGoBack = webView.canGoBack }
        if canGoForward != webView.canGoForward { canGoForward = webView.canGoForward }
    }

    // MARK: WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == DesignModeScripts.handlerName, message.frameInfo.isMainFrame, let raw = message.body as? String else { return }
        handleDesignMessage(raw)
    }

    private struct DesignMessage: Decodable { var type: String; var element: DevDesignElement? }
    private struct ReactMetaPayload: Decodable { var reactComponents: String?; var sourceFile: String? }

    private func handleDesignMessage(_ raw: String) {
        guard designMode, let data = raw.data(using: .utf8), let msg = try? JSONDecoder().decode(DesignMessage.self, from: data) else { return }
        if msg.type == "exit" { designMode = false; return }
        guard msg.type == "pick", let el = msg.element else { return }
        captureSeq &+= 1
        capturingSnapshot = true
        captureCroppedScreenshot(for: el, seq: captureSeq)
    }

    private func enrichReactFiberMetadata(for el: DevDesignElement, seq: Int) {
        guard let webView, el.reactComponents == nil && el.sourceFile == nil else { return }
        webView.callAsyncJavaScript(DesignModeScripts.reactMetaJS, arguments: ["sel": el.selector], in: nil, in: .page) { [weak self] result in
            guard case .success(let val) = result, let raw = val as? String, let data = raw.data(using: .utf8),
                  let meta = try? JSONDecoder().decode(ReactMetaPayload.self, from: data) else { return }
            Task { @MainActor [weak self] in
                guard let self, self.captureSeq == seq, var current = self.capturedElement else { return }
                if let rc = meta.reactComponents, !rc.isEmpty { current.reactComponents = String(rc.prefix(200)) }
                if let sf = meta.sourceFile, !sf.isEmpty { current.sourceFile = String(sf.prefix(200)) }
                self.capturedElement = current
            }
        }
    }

    private func captureCroppedScreenshot(for el: DevDesignElement, seq: Int) {
        guard let webView else {
            capturedElement = el; capturedImage = nil; capturedPNG = nil; capturingSnapshot = false; return
        }
        Task { @MainActor in
            var imgResult: PlatformImage?
            var pngResult: Data?
            defer {
                if self.captureSeq == seq {
                    self.capturedImage = imgResult; self.capturedPNG = pngResult
                    self.capturedElement = el; self.capturingSnapshot = false
                    self.enrichReactFiberMetadata(for: el, seq: seq)
                }
            }
            try? await Task.sleep(for: .milliseconds(50))
            guard self.captureSeq == seq else { return }
            let bounds = webView.bounds
            guard bounds.width > 1, bounds.height > 1 else { return }
            let scale = el.viewportWidth > 1 ? Double(bounds.width) / el.viewportWidth : 1.0
            let scaledRect = DevDesignElement.Rect(x: el.rectViewport.x * scale, y: el.rectViewport.y * scale, width: el.rectViewport.width * scale, height: el.rectViewport.height * scale)
            let crop = DevDesignModeFormatter.cropRect(for: scaledRect, viewportWidth: Double(bounds.width), viewportHeight: Double(bounds.height))
            let config = WKSnapshotConfiguration()
            config.rect = CGRect(x: crop.x, y: crop.y, width: crop.width, height: crop.height)
            if let img = try? await webView.takeSnapshot(configuration: config), self.captureSeq == seq {
                imgResult = img
                pngResult = img.encodedPNGData()
            }
        }
    }
}

// MARK: - Platform WKWebView Representable

private final class WindowAwareWKWebView: WKWebView {
    var onWindowAttached: ((WKWebView) -> Void)?
    #if os(macOS)
    override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); if window != nil { onWindowAttached?(self) } }
    override func layout() { super.layout(); if window != nil { onWindowAttached?(self) } }
    #else
    override func didMoveToWindow() { super.didMoveToWindow(); if window != nil { onWindowAttached?(self) } }
    override func layoutSubviews() { super.layoutSubviews(); if window != nil { onWindowAttached?(self) } }
    #endif
}

@MainActor
private func makeDesignModeWKWebView(controller: DevBrowserController) -> WKWebView {
    let cfg = WKWebViewConfiguration()
    let ucc = WKUserContentController()
    ucc.addUserScript(WKUserScript(source: DesignModeScripts.bootstrapJS, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
    ucc.add(WeakScriptMessageProxy(controller), contentWorld: .defaultClient, name: DesignModeScripts.handlerName)
    cfg.userContentController = ucc
    let view = WindowAwareWKWebView(frame: .zero, configuration: cfg)
    view.allowsBackForwardNavigationGestures = true
    view.onWindowAttached = { [weak controller] wv in controller?.flushPendingIfNeeded(on: wv) }
    controller.attach(view)
    return view
}

@MainActor
private func dismantleDesignModeWKWebView(_ view: WKWebView) {
    (view.navigationDelegate as? DevBrowserController)?.detach(view)
    view.stopLoading()
    view.navigationDelegate = nil
    view.uiDelegate = nil
    (view as? WindowAwareWKWebView)?.onWindowAttached = nil
    view.configuration.userContentController.removeAllUserScripts()
    view.configuration.userContentController.removeScriptMessageHandler(forName: DesignModeScripts.handlerName, contentWorld: .defaultClient)
}

#if os(macOS)
private struct DesignModeWebView: NSViewRepresentable {
    var controller: DevBrowserController
    func makeNSView(context: Context) -> WKWebView { makeDesignModeWKWebView(controller: controller) }
    func updateNSView(_ v: WKWebView, context: Context) {
        if controller.webView !== v { controller.attach(v) } else { controller.flushPendingIfNeeded(on: v) }
    }
    static func dismantleNSView(_ v: WKWebView, coordinator: ()) { dismantleDesignModeWKWebView(v) }
}
#else
private struct DesignModeWebView: UIViewRepresentable {
    var controller: DevBrowserController
    func makeUIView(context: Context) -> WKWebView { makeDesignModeWKWebView(controller: controller) }
    func updateUIView(_ v: WKWebView, context: Context) {
        if controller.webView !== v { controller.attach(v) } else { controller.flushPendingIfNeeded(on: v) }
    }
    static func dismantleUIView(_ v: WKWebView, coordinator: ()) { dismantleDesignModeWKWebView(v) }
}
#endif

// MARK: - Built-in Browser Preview + Design Mode View

struct DevBrowserPreviewView: View {
    @Environment(DevStore.self) private var dev
    @Environment(AppStore.self) private var store
    @Environment(\.openURL) private var openURL
    var sessionId: String? = nil
    var initialURLText: String? = nil
    var initialHost: String? = nil
    var externalController: DevBrowserController? = nil
    var onURLChange: ((String) -> Void)? = nil
    var onTargetChange: ((_ urlText: String, _ host: String?) -> Void)? = nil
    var onOpenChatPane: (() -> Void)? = nil
    var onSwitchToSimulator: (() -> Void)? = nil

    enum ViewportPreset: String, CaseIterable, Identifiable {
        case fill, desktop, tablet, mobile
        var id: String { rawValue }
        var label: String {
            switch self {
            case .fill: "자동"
            case .desktop: "데스크톱 1280"
            case .tablet: "태블릿 768"
            case .mobile: "모바일 390"
            }
        }
        var width: CGFloat? {
            switch self {
            case .fill: nil; case .desktop: 1280; case .tablet: 768; case .mobile: 390
            }
        }
        var symbol: String {
            switch self {
            case .fill: "arrow.left.and.right.square"; case .desktop: "macwindow"; case .tablet: "ipad"; case .mobile: "iphone"
            }
        }
    }

    @State private var localBrowser = DevBrowserController()
    @State private var activeWeb: DevPreview.Web?
    @State private var activeTarget: DevPreviewTarget?
    @State private var urlInput = ""
    @State private var viewport: ViewportPreset = .fill
    @State private var scaleToFit = true
    @State private var designNote = ""
    @State private var showElementDetails = false
    @State private var sendingContext = false
    @State private var capturingFullPage = false
    @State private var confirmSendWithoutScreenshot = false
    @State private var loadingPreview = false
    @State private var initializedForSession: String?
    @State private var paneWidth: CGFloat = 600

    private var browser: DevBrowserController { externalController ?? localBrowser }
    private var session: DevSession? { sessionId.flatMap { dev.session($0) } }
    private var defaultHost: String { session?.host ?? dev.hosts.first?.id ?? "server" }
    private var isNarrow: Bool { paneWidth < 540 }
    private var isCompactToolbar: Bool { paneWidth < 360 }
    private var isHostOffline: Bool { session.map { dev.host($0.host)?.online == false } ?? false }

    private var canSendDirectly: Bool {
        guard let s = session,
              DevBrowserNavigationPolicy.isDirectSendAllowed(
                activeTarget: activeTarget,
                capturedPageURL: browser.capturedElement?.pageURL,
                hubBaseURL: store.client?.config.baseURL
              ),
              dev.host(s.host)?.online != false,
              !s.willCopyDesktop else { return false }
        return true
    }

    var body: some View {
        VStack(spacing: 0) {
            browserToolbar
            Divider()
            webBody
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in if w > 0 { paneWidth = w } }
        .task(id: sessionId ?? "global") {
            let key = sessionId ?? "global"
            connectProxyRewrite()
            if initializedForSession != key {
                designNote = ""; showElementDetails = false; activeWeb = nil; activeTarget = nil; urlInput = ""
            }
            if let requested = browser.consumeRequestedTarget() {
                initializedForSession = key
                applyTarget(requested)
            } else {
                restoreExistingOrSavedTargetIfPossible(for: key)
            }
            loadingPreview = activeTarget == nil
            await dev.loadPreview()
            loadingPreview = false
            initializeTargetIfNeeded(for: key)
        }
        .onChange(of: browser.requestedTargetNonce) { _, _ in
            guard let requested = browser.consumeRequestedTarget() else { return }
            initializedForSession = sessionId ?? "global"
            applyTarget(requested)
        }
        .onChange(of: browser.currentURL) { _, u in
            guard let u, u.scheme?.lowercased() != "about" else { return }
            let hubBase = store.client?.config.baseURL
            if let proxied = DevPreviewTarget.parseProxiedHubURL(u, hubBaseURL: hubBase),
               case .proxied(let host, let port, _) = proxied {
                activeTarget = proxied
                activeWeb = dev.preview?.web.first { $0.host == host && $0.port == port } ?? DevPreview.Web(host: host, port: port)
                urlInput = proxied.displayLabel
                persistTarget(proxied.displayLabel, host: host)
                return
            }
            activeTarget = .direct(u)
            activeWeb = nil
            let normalized = DevDesignModeFormatter.normalizePageURL(u.absoluteString, proxyHost: nil, proxyPort: nil, hubBaseURL: hubBase)
            let display = DevPreviewTarget.addressLabel(for: normalized)
            urlInput = display
            persistTarget(display, host: nil)
        }
        .alert("스크린샷을 올리지 못했어요", isPresented: $confirmSendWithoutScreenshot) {
            Button("이미지 없이 보내기") { sendDesignContext(immediately: true, skipScreenshot: true) }
            Button("취소", role: .cancel) {}
        } message: {
            Text("선택한 요소의 HTML·CSS 정보만 에이전트에게 보낼까요?")
        }
        #if DEBUG
        .onChange(of: browser.capturedElement?.selector) { _, sel in
            if sel != nil && Router.debugArgValue("-ax.designDemo") == "expand" { showElementDetails = true }
        }
        #endif
    }

    // MARK: - Toolbar

    private var browserToolbar: some View {
        VStack(spacing: 6) {
            if isNarrow {
                HStack(spacing: 6) {
                    sourceMenu; navButtons
                    Spacer(minLength: 4)
                    captureFullButton; viewportMenu; designModeToggle
                }
                urlField
            } else {
                HStack(spacing: 6) {
                    sourceMenu; navButtons; urlField; captureFullButton; viewportMenu; designModeToggle
                }
            }
            if browser.designMode {
                HStack(spacing: 6) {
                    Image(systemName: "scope").foregroundStyle(.blue)
                    Text("요소를 선택하면 HTML·CSS·스크린샷을 에이전트에 전달해요").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    Spacer()
                    Button("종료") { browser.designMode = false; browser.clearCapture() }
                        .font(.caption2.weight(.semibold)).buttonStyle(.plain).foregroundStyle(.blue)
                }
                .padding(.horizontal, 8).padding(.vertical, 4)
                .background(Color.blue.opacity(0.08), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
    }

    private var sourceMenu: some View {
        Menu {
            if let p = dev.preview {
                let matched = p.bestWeb(for: session)
                Section("개발 서버 (웹)") {
                    if p.web.isEmpty { Text("감지된 서버 없음") }
                    ForEach(p.web) { w in
                        Button { selectWeb(w) } label: {
                            let hostLabel = dev.host(w.host)?.label ?? w.host
                            Text("\(matched?.id == w.id ? "★ " : "")\(w.title ?? "localhost:\(w.port)") · \(hostLabel)")
                        }
                    }
                }
                if onSwitchToSimulator != nil {
                    Section("iOS 시뮬레이터") {
                        Button("시뮬레이터 보기로 전환", systemImage: "iphone") { onSwitchToSimulator?() }
                    }
                }
            }
            Divider()
            Button("서버 목록 새로고침", systemImage: "arrow.clockwise") { Task { await dev.loadPreview() } }
        } label: {
            Image(systemName: "server.rack").frame(width: 22, height: 22)
        }
        .menuIndicator(.hidden).buttonStyle(.glass).controlSize(.small).fixedSize()
        .accessibilityLabel("개발 서버 선택").help("개발 서버 선택")
    }

    @ViewBuilder
    private var navButtons: some View {
        Button { browser.goBack() } label: { Image(systemName: "chevron.left") }
            .buttonStyle(.glass).controlSize(.small).fixedSize().disabled(!browser.canGoBack)
            .help("뒤로").accessibilityLabel("뒤로")
        Button { browser.goForward() } label: { Image(systemName: "chevron.right") }
            .buttonStyle(.glass).controlSize(.small).fixedSize().disabled(!browser.canGoForward)
            .help("앞으로").accessibilityLabel("앞으로")
        Button {
            if browser.isLoading { browser.stopLoading() } else { browser.reload() }
        } label: {
            Image(systemName: browser.isLoading ? "xmark" : "arrow.clockwise")
        }
        .buttonStyle(.glass).controlSize(.small).fixedSize()
        .help(browser.isLoading ? "불러오기 중지" : "새로고침")
        .accessibilityLabel(browser.isLoading ? "불러오기 중지" : "새로고침")
    }

    private var urlField: some View {
        HStack(spacing: 4) {
            TextField("localhost:3000 또는 URL", text: $urlInput)
                .textFieldStyle(.plain)
                .font(.caption.monospaced())
                .onSubmit { navigateToInput() }
                #if os(iOS)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                #endif
            if !urlInput.isEmpty {
                Button { urlInput = "" } label: {
                    Image(systemName: "xmark.circle.fill").font(.caption2).foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("주소 지우기")
                .help("주소 지우기")
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 5)
        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private var captureFullButton: some View {
        Button {
            guard !capturingFullPage, let sid = sessionId else { return }
            capturingFullPage = true
            Task {
                defer { capturingFullPage = false }
                if let png = await browser.captureFullViewportPNG() {
                    let label = urlInput.isEmpty ? (browser.currentURL?.absoluteString ?? "웹 미리보기") : urlInput
                    dev.injectIntoComposer(
                        sid,
                        text: "[웹 화면 캡처 · \(label)]",
                        attachmentData: png,
                        attachmentName: "preview-capture.png",
                        attachmentContentType: "image/png"
                    )
                    Haptics.tap()
                    onOpenChatPane?()
                    store.toast = "현재 화면을 캡처해 채팅에 첨부했어요."
                } else {
                    store.toast = "화면을 캡처하지 못했어요."
                }
            }
        } label: {
            if capturingFullPage { ProgressView().controlSize(.mini).frame(width: 14, height: 14) }
            else { Image(systemName: "camera") }
        }
        .buttonStyle(.glass).controlSize(.small).fixedSize()
        .disabled(sessionId == nil || activeTarget == nil || capturingFullPage || isHostOffline)
        .accessibilityLabel("화면 캡처 후 채팅에 첨부")
        .help("화면 캡처 → 채팅 첨부")
    }

    private var viewportMenu: some View {
        Menu {
            Picker("화면 크기", selection: $viewport) {
                ForEach(ViewportPreset.allCases) { vp in Label(vp.label, systemImage: vp.symbol).tag(vp) }
            }
            if viewport != .fill {
                Divider()
                Toggle("패널 너비에 맞춰 축소", isOn: $scaleToFit)
            }
            if case .direct(let u) = activeTarget {
                Divider()
                Button("외부 브라우저로 열기", systemImage: "safari") { openURL(u) }
            } else if case .proxied(_, let port, let path) = activeTarget {
                Divider()
                Button("로컬 주소 복사", systemImage: "doc.on.doc") {
                    let clean = path.isEmpty ? "/" : (path.hasPrefix("/") ? path : "/" + path)
                    Clipboard.copy("http://localhost:\(port)\(clean)")
                    store.toast = "로컬 주소를 복사했어요."
                }
            }
        } label: {
            Image(systemName: viewport.symbol)
        }
        .menuIndicator(.hidden).buttonStyle(.glass).controlSize(.small).fixedSize()
        .accessibilityLabel("화면 크기 설정").help("화면 크기 (\(viewport.label))")
    }

    @ViewBuilder
    private var designModeToggle: some View {
        let title = isCompactToolbar ? "디자인" : "디자인 모드"
        let toggleAction = {
            withAnimation(.snappy) {
                browser.designMode.toggle()
                if !browser.designMode { browser.clearCapture() }
            }
        }
        if browser.designMode {
            Button(action: toggleAction) { Label(title, systemImage: "scope").font(.caption.weight(.semibold)) }
                .buttonStyle(.glassProminent).tint(.blue).controlSize(.small).fixedSize()
                .help("디자인 모드 켜짐 · 클릭해 종료").disabled(activeTarget == nil)
        } else {
            Button(action: toggleAction) { Label(title, systemImage: "scope").font(.caption.weight(.semibold)) }
                .buttonStyle(.glass).controlSize(.small).fixedSize()
                .help("디자인 모드: 요소를 선택해 셀렉터·HTML·CSS·크롭 스크린샷 전달").disabled(activeTarget == nil)
        }
    }

    // MARK: - Web Content + Un-clamped Viewport Scaling

    private var webBody: some View {
        VStack(spacing: 0) {
            if browser.isLoading {
                ProgressView().progressViewStyle(.linear).controlSize(.mini).tint(.blue)
            }
            ZStack {
                if activeTarget != nil {
                    viewportCanvas
                } else if loadingPreview {
                    VStack(spacing: 8) {
                        ProgressView()
                        Text("개발 서버를 찾는 중…").font(.caption).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    emptyBrowserState
                }

                if browser.isLoading && browser.currentURL == nil && browser.loadError == nil {
                    VStack(spacing: 8) {
                        ProgressView()
                        Text("페이지를 불러오는 중…").font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(16).card(cornerRadius: 12)
                }

                if let err = browser.loadError {
                    statusOverlay(title: "페이지를 불러오지 못했어요", symbol: "exclamationmark.triangle.fill", tint: .orange, detail: err, button: "다시 시도", dismiss: browser.dismissLoadError)
                } else if browser.isEmptyDocument && !browser.isLoading {
                    statusOverlay(title: "페이지가 비어 있어요", symbol: "doc.text.magnifyingglass", tint: .secondary, detail: "개발 서버가 빈 문서를 반환했거나 아직 렌더링 중이에요.", button: "다시 불러오기", dismiss: browser.dismissEmptyDocument)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if let el = browser.capturedElement {
                Divider()
                designCaptureTray(el).transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: browser.capturedElement != nil)
    }

    private var viewportCanvas: some View {
        GeometryReader { geo in
            if let presetW = viewport.width {
                let availW = max(120, geo.size.width - 16)
                let availH = max(120, geo.size.height - 16)
                let needsScale = presetW > availW
                let scale = (scaleToFit && needsScale) ? (availW / presetW) : 1.0
                let scaledH = scale < 1 ? (availH / scale) : availH

                ZStack(alignment: .topTrailing) {
                    Group {
                        if scaleToFit || !needsScale {
                            DesignModeWebView(controller: browser)
                                .frame(width: presetW, height: scaledH)
                                .scaleEffect(scale, anchor: .topLeading)
                                .frame(width: presetW * scale, height: availH, alignment: .topLeading)
                                .clipShape(.rect(cornerRadius: 12))
                                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.primary.opacity(0.14), lineWidth: 1))
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else {
                            ScrollView(.horizontal, showsIndicators: true) {
                                DesignModeWebView(controller: browser)
                                    .frame(width: presetW, height: availH)
                                    .clipShape(.rect(cornerRadius: 12))
                                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.primary.opacity(0.14), lineWidth: 1))
                                    .padding(8)
                            }
                        }
                    }
                    .background(Color.primary.opacity(0.04))

                    if needsScale {
                        Button {
                            withAnimation(.snappy) { scaleToFit.toggle() }
                        } label: {
                            let pct = Int((scale * 100).rounded())
                            Text(scaleToFit ? "\(Int(presetW))px · \(pct)%" : "\(Int(presetW))px · 100% 스크롤")
                                .font(.caption2.monospacedDigit().weight(.semibold))
                                .padding(.horizontal, 8).padding(.vertical, 4)
                        }
                        .buttonStyle(.glass).controlSize(.mini)
                        .padding(10)
                        .help("클릭해 맞춤 축소 / 100% 가로 스크롤 전환")
                        .accessibilityLabel("뷰포트 배율 전환")
                    }
                }
            } else {
                DesignModeWebView(controller: browser)
                    .frame(width: geo.size.width, height: geo.size.height)
            }
        }
    }

    private func statusOverlay(title: String, symbol: String, tint: Color, detail: String, button: String, dismiss: @escaping () -> Void) -> some View {
        VStack(spacing: 8) {
            Label(title, systemImage: symbol).font(.subheadline.weight(.semibold)).foregroundStyle(tint)
            Text(detail).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
            HStack(spacing: 8) {
                Button(button) { browser.reload() }
                Button("닫기", action: dismiss)
            }
            .buttonStyle(.glass).controlSize(.small)
        }
        .padding(16).card(cornerRadius: 12).padding()
    }

    private var emptyBrowserState: some View {
        VStack(spacing: 12) {
            Image(systemName: "globe").font(.system(size: 32)).foregroundStyle(.secondary)
            Text("열린 개발 서버가 없어요").font(.subheadline.weight(.semibold))
            Text("맥에서 개발 서버(3000–9999)를 켜거나 위 주소창에 localhost:포트 또는 URL을 입력해 주세요.")
                .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 320)
            HStack(spacing: 8) {
                ForEach([3000, 5173, 8080], id: \.self) { port in
                    Button("localhost:\(String(port))") { urlInput = "localhost:\(port)"; navigateToInput() }
                        .buttonStyle(.glass).controlSize(.small)
                }
            }
            Button("서버 다시 찾기", systemImage: "arrow.clockwise") {
                Task { await dev.loadPreview(); if let w = dev.preview?.bestWeb(for: session) { selectWeb(w) } }
            }
            .buttonStyle(.glassProminent).tint(.blue).controlSize(.small)
        }
        .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Design Mode Capture Tray

    private func designCaptureTray(_ el: DevDesignElement) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Group {
                    if let img = browser.capturedImage {
                        Image(platformImage: img).resizable().aspectRatio(contentMode: .fit)
                            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color.blue.opacity(0.35), lineWidth: 1))
                    } else if browser.capturingSnapshot {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "photo").foregroundStyle(.secondary)
                    }
                }
                .frame(width: 88, height: 64)
                .background(Color.primary.opacity(0.06))
                .clipShape(.rect(cornerRadius: 8))

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Pill(text: el.shortLabel, symbol: "scope", tint: .blue)
                        if let react = el.reactComponents { Text(react).font(.caption2.monospaced()).foregroundStyle(.purple).lineLimit(1) }
                        Spacer()
                        Button { browser.clearCapture(); browser.applyDesignModeToWebView() } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain).accessibilityLabel("캡처 닫기").help("캡처 닫기")
                    }
                    Text(el.selector).font(.system(size: 11, design: .monospaced)).foregroundStyle(.secondary).lineLimit(2).textSelection(.enabled)
                    if let src = el.sourceFile { Text(src).font(.caption2.monospaced()).foregroundStyle(.indigo).lineLimit(1) }
                    Button(showElementDetails ? "HTML · CSS 접기" : "HTML · CSS 보기") {
                        withAnimation(.snappy) { showElementDetails.toggle() }
                    }
                    .font(.caption2.weight(.semibold)).buttonStyle(.plain).foregroundStyle(.blue)
                }
            }

            if showElementDetails {
                ScrollView {
                    Text(DevDesignModeFormatter.formatPrompt(
                        element: el, note: nil, proxyHost: activeWeb?.host, proxyPort: activeWeb?.port,
                        hasScreenshot: browser.capturedPNG != nil, hubBaseURL: store.client?.config.baseURL
                    ))
                    .font(.system(size: 10, design: .monospaced)).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                }
                .frame(maxHeight: 130).padding(8)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if isNarrow {
                VStack(spacing: 6) {
                    designNoteField
                    HStack(spacing: 8) { insertToChatButton; if canSendDirectly { sendDirectlyButton } }
                }
            } else {
                HStack(spacing: 8) { designNoteField; insertToChatButton; if canSendDirectly { sendDirectlyButton } }
            }
        }
        .padding(10).background(.ultraThinMaterial)
    }

    private var designNoteField: some View {
        TextField("어떻게 바꿀까요? (예: 패딩을 넓히고 파란색으로)", text: $designNote)
            .textFieldStyle(.roundedBorder).font(.caption)
            .onSubmit { sendDesignContext(immediately: false) }
    }

    private var insertToChatButton: some View {
        Button { sendDesignContext(immediately: false) } label: {
            Label("채팅에 담기", systemImage: "text.insert").font(.caption.weight(.semibold)).frame(maxWidth: isNarrow ? .infinity : nil)
        }
        .buttonStyle(.glassProminent).tint(.blue).controlSize(.small).fixedSize(horizontal: !isNarrow, vertical: false)
        .disabled(sessionId == nil || sendingContext || browser.capturingSnapshot || isHostOffline)
        .help(isHostOffline ? "호스트가 오프라인이라 채팅 입력창을 열 수 없어요" : "선택한 요소와 크롭 스크린샷을 채팅 입력창에 담아요")
    }

    private var sendDirectlyButton: some View {
        Button { sendDesignContext(immediately: true) } label: {
            Group {
                if sendingContext { ProgressView().controlSize(.mini) }
                else { Label("바로 보내기", systemImage: "paperplane.fill").font(.caption.weight(.semibold)) }
            }
            .frame(maxWidth: isNarrow ? .infinity : nil)
        }
        .buttonStyle(.glass).controlSize(.small).fixedSize(horizontal: !isNarrow, vertical: false)
        .disabled(sessionId == nil || sendingContext || browser.capturingSnapshot || !canSendDirectly)
    }

    // MARK: - Actions

    private func connectProxyRewrite() {
        browser.resolveProxyURL = { [weak dev] host, port, path in dev?.proxiedWebURL(host: host, port: port, path: path) }
    }

    private func persistTarget(_ label: String, host: String?) {
        onURLChange?(label); onTargetChange?(label, host)
    }

    private func restoreExistingOrSavedTargetIfPossible(for key: String) {
        guard initializedForSession != key else { return }
        if let existingURL = browser.currentURL, existingURL.scheme?.lowercased() != "about" {
            initializedForSession = key
            let hubBase = store.client?.config.baseURL
            if let proxied = DevPreviewTarget.parseProxiedHubURL(existingURL, hubBaseURL: hubBase),
               case .proxied(let h, let p, _) = proxied {
                activeTarget = proxied
                activeWeb = dev.preview?.web.first { $0.host == h && $0.port == p } ?? DevPreview.Web(host: h, port: p)
                urlInput = proxied.displayLabel
                if !browser.hasPendingOrActiveLoad { navigateToInput(overrideHost: h) }
                return
            }
            let norm = DevDesignModeFormatter.normalizePageURL(existingURL.absoluteString, proxyHost: activeWeb?.host ?? initialHost, proxyPort: activeWeb?.port, hubBaseURL: hubBase)
            urlInput = DevPreviewTarget.addressLabel(for: norm)
            if let parsed = DevPreviewTarget.parse(urlInput, defaultHost: activeWeb?.host ?? initialHost ?? defaultHost) {
                activeTarget = parsed
                if !browser.hasPendingOrActiveLoad { navigateToInput(overrideHost: activeWeb?.host ?? initialHost) }
                return
            }
        }
        if let saved = initialURLText, !saved.isEmpty {
            initializedForSession = key; urlInput = saved; navigateToInput(overrideHost: initialHost)
        }
    }

    private func initializeTargetIfNeeded(for key: String) {
        guard initializedForSession != key else { return }
        initializedForSession = key
        if let best = dev.preview?.bestWeb(for: session) { selectWeb(best) }
    }

    private func selectWeb(_ web: DevPreview.Web) {
        guard let u = dev.webURL(web) else { browser.loadError = "미리보기 주소를 만들지 못했어요."; return }
        activeWeb = web
        let target = DevPreviewTarget.proxied(host: web.host, port: web.port, path: "/")
        activeTarget = target; urlInput = target.displayLabel
        persistTarget(target.displayLabel, host: web.host)
        browser.load(url: u, client: store.client, allowAuth: true, hubBaseURL: store.client?.config.baseURL)
    }

    private func applyTarget(_ target: DevPreviewTarget) {
        switch target {
        case .proxied(let host, let port, let path):
            guard let u = dev.proxiedWebURL(host: host, port: port, path: path) else {
                store.toast = "허용되지 않는 미리보기 주소예요."; return
            }
            activeTarget = target; urlInput = target.displayLabel; persistTarget(target.displayLabel, host: host)
            activeWeb = dev.preview?.web.first { $0.host == host && $0.port == port } ?? DevPreview.Web(host: host, port: port)
            browser.load(url: u, client: store.client, allowAuth: true, hubBaseURL: store.client?.config.baseURL)
        case .direct(let url):
            activeTarget = target; urlInput = target.displayLabel; persistTarget(target.displayLabel, host: nil); activeWeb = nil
            browser.load(url: url, client: nil, allowAuth: false, hubBaseURL: store.client?.config.baseURL)
        }
    }

    private func navigateToInput(overrideHost: String? = nil) {
        let hostForLocal = overrideHost ?? activeWeb?.host ?? initialHost ?? defaultHost
        guard let target = DevPreviewTarget.parse(urlInput, defaultHost: hostForLocal) else {
            store.toast = "주소를 읽지 못했어요. localhost:포트 또는 http(s):// 형식으로 입력해 주세요."
            return
        }
        applyTarget(target)
    }

    private func sendDesignContext(immediately: Bool, skipScreenshot: Bool = false) {
        guard let sid = sessionId, let el = browser.capturedElement else { return }
        let png = skipScreenshot ? nil : browser.capturedPNG
        let filename = "design-\(el.tagName).png"
        if !immediately {
            let prompt = DevDesignModeFormatter.formatPrompt(
                element: el, note: designNote, proxyHost: activeWeb?.host, proxyPort: activeWeb?.port,
                hasScreenshot: png != nil, hubBaseURL: store.client?.config.baseURL
            )
            dev.injectIntoComposer(sid, text: prompt, attachmentData: png, attachmentName: png != nil ? filename : nil, attachmentContentType: png != nil ? "image/png" : nil)
            designNote = ""; browser.clearCapture(); browser.applyDesignModeToWebView(); onOpenChatPane?()
            store.toast = png != nil ? "선택한 요소와 크롭 스크린샷을 채팅 입력창에 넣었어요." : "선택한 요소를 채팅 입력창에 넣었어요."
            return
        }
        guard canSendDirectly else { store.toast = "채팅 입력창에서 확인한 뒤 보내 주세요."; return }
        sendingContext = true; dev.error = nil
        let startSeq = browser.captureSeq; let startNote = designNote
        Task {
            var ids: [String] = []
            if let png {
                if let uploaded = await dev.attach(png, name: filename, contentType: "image/png") {
                    ids.append(uploaded.id)
                } else {
                    dev.error = nil; sendingContext = false
                    guard sessionId == sid, browser.captureSeq == startSeq else { return }
                    confirmSendWithoutScreenshot = true; return
                }
            }
            let prompt = DevDesignModeFormatter.formatPrompt(
                element: el, note: startNote, proxyHost: activeWeb?.host, proxyPort: activeWeb?.port,
                hasScreenshot: !ids.isEmpty, hubBaseURL: store.client?.config.baseURL
            )
            let ok = await dev.send(sid, prompt: prompt, targets: [], mode: "each", images: ids)
            sendingContext = false
            guard sessionId == sid else { return }
            if !ok {
                let reason = dev.error.flatMap { $0.isEmpty ? nil : " · \($0)" } ?? ""
                store.toast = "전송하지 못했어요\(reason)"; return
            }
            if browser.captureSeq == startSeq {
                if designNote == startNote { designNote = "" }
                browser.clearCapture(); browser.applyDesignModeToWebView()
            }
            onOpenChatPane?()
            store.toast = !ids.isEmpty ? "선택한 UI 요소와 크롭 스크린샷을 에이전트에게 보냈어요." : "선택한 UI 요소 컨텍스트를 에이전트에게 보냈어요."
        }
    }
}
