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
// Element selector, stable class filtering, computed style subset, HTML sanitization, and React Fiber inspection
// adapted from stablyai/orca (MIT):
//   - src/main/browser/element-grab/grab-guest-element-context-script.ts
//   - src/main/browser/element-grab/grab-guest-content-script.ts
//   - src/main/browser/element-grab/grab-guest-react-script.ts

private enum DesignModeScripts {
    static let handlerName = "axDesignMode"

    static let bootstrapJS: String = """
    (function() {
      if (window.__axDesignMode) return;
      var STYLE_PROPS = [
        'display', 'position', 'flexDirection', 'justifyContent', 'alignItems', 'gap',
        'width', 'height', 'padding', 'margin',
        'fontFamily', 'fontSize', 'fontWeight', 'lineHeight',
        'color', 'backgroundColor', 'border', 'borderRadius', 'boxShadow', 'opacity', 'zIndex'
      ];
      var enabled = false;
      var hoveredEl = null;
      var overlayHost = null;
      var cursorStyleEl = null;
      var boxEl = null;
      var labelEl = null;
      var touchOrigin = null;
      var lastTouchPickAt = 0;

      function ensureOverlay() {
        if (overlayHost && overlayHost.isConnected) return;
        overlayHost = document.createElement('div');
        overlayHost.setAttribute('data-ax-design-overlay', '1');
        overlayHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        var root = overlayHost.attachShadow ? overlayHost.attachShadow({ mode: 'open' }) : overlayHost;
        boxEl = document.createElement('div');
        boxEl.style.cssText = 'position:fixed;display:none;pointer-events:none;border:2px solid #007AFF;background:rgba(0,122,255,0.14);border-radius:4px;box-sizing:border-box;transition:all 40ms ease-out;';
        labelEl = document.createElement('div');
        labelEl.style.cssText = 'position:fixed;display:none;pointer-events:none;background:#007AFF;color:#fff;font:600 11px/1.3 -apple-system,BlinkMacSystemFont,ui-monospace,monospace;padding:3px 7px;border-radius:6px;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.22);';
        root.appendChild(boxEl);
        root.appendChild(labelEl);
        (document.documentElement || document.body).appendChild(overlayHost);
      }

      function setCursorStyle(on) {
        if (on) {
          if (!cursorStyleEl || !cursorStyleEl.isConnected) {
            cursorStyleEl = document.createElement('style');
            cursorStyleEl.setAttribute('data-ax-design-overlay', '1');
            // cursor:pointer enables iOS/iPadOS touch-click targeting on non-interactive elements (div, p, img, h1).
            cursorStyleEl.textContent = 'html, body, * { cursor: pointer !important; touch-action: manipulation !important; }';
            (document.head || document.documentElement).appendChild(cursorStyleEl);
          }
        } else if (cursorStyleEl) {
          cursorStyleEl.remove();
          cursorStyleEl = null;
        }
      }

      function hideOverlay() {
        if (boxEl) boxEl.style.display = 'none';
        if (labelEl) labelEl.style.display = 'none';
      }

      function clampStr(s, max) {
        if (!s) return '';
        s = String(s);
        return s.length > max ? s.slice(0, max) + '…' : s;
      }

      function containsSecret(v) {
        if (!v) return false;
        return /eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}|\\b(?:(?:sk|pk)[-_]|(?:ghp|gho|ghu|ghs)_|(?:xoxb|xoxp)-|AIza)[-_A-Za-z0-9]{16,}\\b|bearer\\s+[A-Za-z0-9._~+\\/=-]{16,}/i.test(v);
      }

      function cssEscape(v) {
        if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(v);
        return String(v).replace(/[^a-zA-Z0-9_-]/g, function(ch) { return '\\\\' + ch; });
      }

      function looksHashy(v) {
        return /^[A-Za-z0-9_-]{12,}$/.test(v) && /\\d/.test(v) && /[A-Z]/.test(v);
      }

      function stableClasses(el, maxCount) {
        if (!el.classList) return [];
        var out = [];
        for (var i = 0; i < el.classList.length && out.length < maxCount; i++) {
          var c = el.classList[i];
          if (!c || c.length > 60 || containsSecret(c)) continue;
          if (/^css-[a-z0-9]+$/i.test(c) || looksHashy(c)) continue;
          out.push(c);
        }
        return out;
      }

      function selectorPart(el) {
        var tag = el.tagName.toLowerCase();
        if (el.id && !containsSecret(el.id)) return tag + '#' + cssEscape(el.id);
        var cls = stableClasses(el, 2);
        if (cls.length) return tag + cls.map(function(c) { return '.' + cssEscape(c); }).join('');
        return tag;
      }

      function isUnique(sel) {
        try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; }
      }

      function nthSuffix(el) {
        var tag = el.tagName;
        var idx = 1;
        var prev = el.previousElementSibling;
        while (prev) { if (prev.tagName === tag) idx++; prev = prev.previousElementSibling; }
        if (idx > 1) return ':nth-of-type(' + idx + ')';
        var next = el.nextElementSibling;
        while (next) { if (next.tagName === tag) return ':nth-of-type(1)'; next = next.nextElementSibling; }
        return '';
      }

      function buildSelector(el) {
        var parts = [];
        var cur = el;
        while (cur && cur.nodeType === 1 && cur !== document.body && parts.length < 10) {
          var part = selectorPart(cur);
          var candidate = [part].concat(parts).join(' > ');
          if (cur.parentElement && !isUnique(candidate)) part += nthSuffix(cur);
          parts.unshift(part);
          var sel = parts.join(' > ');
          if (isUnique(sel)) return clampStr(sel, 260);
          cur = cur.parentElement;
        }
        return clampStr(parts.join(' > ') || el.tagName.toLowerCase(), 260);
      }

      function buildReadablePath(el) {
        var parts = [];
        var cur = el;
        while (cur && cur !== document.documentElement && parts.length < 6) {
          var tag = cur.tagName.toLowerCase();
          if (tag === 'html' || tag === 'body') break;
          var label = tag;
          var aria = cur.getAttribute('aria-label');
          var role = cur.getAttribute('role');
          var cls = stableClasses(cur, 1);
          if (cur.id && !containsSecret(cur.id)) label = '#' + cssEscape(cur.id);
          else if (aria && !containsSecret(aria)) label = tag + '[aria-label="' + clampStr(aria, 36).replace(/"/g, '\\\\"') + '"]';
          else if (role && !containsSecret(role)) label = tag + '[role="' + clampStr(role, 24) + '"]';
          else if (cls.length) label = '.' + cssEscape(cls[0]);
          parts.unshift(label);
          cur = cur.parentElement;
        }
        return clampStr(parts.join(' > '), 240);
      }

      function computedSubset(el) {
        var cs = window.getComputedStyle(el);
        var out = {};
        for (var i = 0; i < STYLE_PROPS.length; i++) {
          var k = STYLE_PROPS[i];
          var cssKey = k.replace(/[A-Z]/g, function(m) { return '-' + m.toLowerCase(); });
          out[k] = cs.getPropertyValue(cssKey) || '';
        }
        return out;
      }

      function htmlSnippet(el) {
        var clone = el.cloneNode(true);
        var scripts = clone.querySelectorAll ? clone.querySelectorAll('script') : [];
        for (var i = 0; i < scripts.length; i++) scripts[i].remove();
        // Redact values of ALL input/textarea fields (including password & hidden CSRF/session tokens) so form secrets never leak.
        if (clone.matches && clone.matches('input, textarea')) {
          if (clone.hasAttribute && clone.hasAttribute('value')) clone.setAttribute('value', '[redacted]');
          if (clone.tagName === 'TEXTAREA') clone.textContent = '[redacted]';
        }
        var inputs = clone.querySelectorAll ? clone.querySelectorAll('input, textarea') : [];
        for (var j = 0; j < inputs.length; j++) {
          if (inputs[j].hasAttribute && inputs[j].hasAttribute('value')) inputs[j].setAttribute('value', '[redacted]');
          if (inputs[j].tagName === 'TEXTAREA') inputs[j].textContent = '[redacted]';
        }
        return clampStr(clone.outerHTML || '', 2200);
      }

      function highlight(el) {
        if (!enabled || !el || el === document.documentElement || el === document.body) { hideOverlay(); return; }
        if (el.closest && el.closest('[data-ax-design-overlay="1"]')) return;
        ensureOverlay();
        var r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) { hideOverlay(); return; }
        var rw = Math.round(r.width);
        var rh = Math.round(r.height);
        boxEl.style.display = 'block';
        boxEl.style.left = r.left + 'px';
        boxEl.style.top = r.top + 'px';
        boxEl.style.width = r.width + 'px';
        boxEl.style.height = r.height + 'px';
        labelEl.textContent = selectorPart(el) + ' · ' + rw + '×' + rh;
        labelEl.style.display = 'block';
        // Prefer placing badge below the element so text directly above it stays unobstructed.
        var fitsBelow = r.bottom + 30 <= window.innerHeight;
        var top = fitsBelow ? r.bottom + 5 : Math.max(4, r.top - 26);
        var left = Math.max(4, Math.min(window.innerWidth - 220, r.left));
        labelEl.style.top = top + 'px';
        labelEl.style.left = left + 'px';
      }

      function targetAtPoint(x, y) {
        var el = document.elementFromPoint(x, y);
        if (!el || (el.closest && el.closest('[data-ax-design-overlay="1"]'))) return null;
        return el;
      }

      function pickElement(el) {
        if (!enabled || !el) return;
        var r = el.getBoundingClientRect();
        var payload = {
          type: 'pick',
          element: {
            tagName: el.tagName.toLowerCase(),
            selector: buildSelector(el),
            readablePath: buildReadablePath(el),
            outerHTML: htmlSnippet(el),
            textSnippet: clampStr((el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim(), 220) || null,
            computedStyles: computedSubset(el),
            reactComponents: null,
            sourceFile: null,
            rectViewport: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            pageURL: window.location.href,
            pageTitle: document.title || ''
          }
        };
        hideOverlay();
        try {
          window.webkit.messageHandlers.\(handlerName).postMessage(JSON.stringify(payload));
        } catch (err) {}
      }

      function onMove(e) {
        if (!enabled) return;
        var el = targetAtPoint(e.clientX, e.clientY);
        if (el && el !== hoveredEl) {
          hoveredEl = el;
          highlight(el);
        }
      }

      function blockEvent(e) {
        if (!enabled) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }

      function onTouchStart(e) {
        if (!enabled || !e.touches || e.touches.length !== 1) return;
        var t = e.touches[0];
        touchOrigin = { x: t.clientX, y: t.clientY };
        var el = targetAtPoint(t.clientX, t.clientY);
        if (el) { hoveredEl = el; highlight(el); }
      }

      function onTouchEnd(e) {
        if (!enabled || !touchOrigin || !e.changedTouches || e.changedTouches.length !== 1) return;
        var t = e.changedTouches[0];
        var dx = Math.abs(t.clientX - touchOrigin.x);
        var dy = Math.abs(t.clientY - touchOrigin.y);
        touchOrigin = null;
        if (dx > 10 || dy > 10) { hideOverlay(); return; }
        e.preventDefault();
        e.stopPropagation();
        lastTouchPickAt = Date.now();
        var el = targetAtPoint(t.clientX, t.clientY) || hoveredEl;
        if (el) pickElement(el);
      }

      function onClick(e) {
        if (!enabled) return;
        blockEvent(e);
        if (Date.now() - lastTouchPickAt < 400) return;
        var el = targetAtPoint(e.clientX, e.clientY) || hoveredEl;
        if (el) pickElement(el);
      }

      function onKeyDown(e) {
        if (!enabled) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          window.__axDesignMode.setEnabled(false);
          try {
            window.webkit.messageHandlers.\(handlerName).postMessage(JSON.stringify({ type: 'exit' }));
          } catch (err) {}
        }
      }

      function onTouchCancel() {
        touchOrigin = null;
        hideOverlay();
      }

      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('pointerdown', blockEvent, true);
      document.addEventListener('mousedown', blockEvent, true);
      document.addEventListener('mouseup', blockEvent, true);
      document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
      document.addEventListener('touchend', onTouchEnd, { capture: true, passive: false });
      document.addEventListener('touchcancel', onTouchCancel, { capture: true, passive: true });
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKeyDown, true);

      window.__axDesignMode = {
        setEnabled: function(on) {
          enabled = Boolean(on);
          setCursorStyle(enabled);
          if (enabled) {
            ensureOverlay();
          } else {
            hoveredEl = null;
            touchOrigin = null;
            hideOverlay();
          }
        },
        hideOverlay: hideOverlay
      };
    })();
    """
}

// MARK: - Weak WKScriptMessageHandler Proxy (prevents WKUserContentController retain cycle)

private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

// MARK: - Browser Controller (drives WKWebView across macOS & iOS/iPadOS)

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

    @ObservationIgnored weak var webView: WKWebView?
    @ObservationIgnored private var pendingRequest: URLRequest?
    @ObservationIgnored private var lastRequest: URLRequest?
    @ObservationIgnored private var hubAuthHeaders: [String: String] = [:]
    @ObservationIgnored private var hubBaseURL: URL?
    @ObservationIgnored private(set) var captureSeq = 0
    #if DEBUG
    @ObservationIgnored private var didRunDesignDemo = false
    #endif

    var hasPendingOrActiveLoad: Bool {
        webView?.url != nil || pendingRequest != nil || lastRequest != nil
    }

    func attach(_ view: WKWebView) {
        webView = view
        view.navigationDelegate = self
        view.uiDelegate = self
        if pendingRequest == nil, view.url == nil, let last = lastRequest {
            pendingRequest = last
        }
        flushPendingIfNeeded(on: view)
    }

    /// Loads `pendingRequest` ONLY after `view` is attached to a real window so macOS WebKit never drops cold-start requests.
    func flushPendingIfNeeded(on view: WKWebView) {
        guard view.window != nil, let req = pendingRequest else { return }
        pendingRequest = nil
        view.load(req)
    }

    /// Resets transient page/Design Mode state when switching to a different Dev Studio session.
    func resetForNewSession() {
        webView?.stopLoading()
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
    }

    /// Loads `url`. Always records `hubBaseURL` so `decidePolicyFor` enforces the hub security boundary even on direct loads.
    /// Attaches AX Bearer/Access headers ONLY when `allowAuth` is true AND the URL matches the hub origin + validated proxy prefix.
    func load(url: URL, client: APIClient?, allowAuth: Bool, hubBaseURL: URL? = nil) {
        if let base = hubBaseURL ?? client?.config.baseURL { self.hubBaseURL = base }
        let shouldAttachAuth: Bool = {
            guard allowAuth, let client else { return false }
            return url.scheme?.lowercased() == client.config.baseURL.scheme?.lowercased()
                && url.host?.lowercased() == client.config.baseURL.host?.lowercased()
                && DevBrowserNavigationPolicy.effectivePort(for: url) == DevBrowserNavigationPolicy.effectivePort(for: client.config.baseURL)
                && DevBrowserNavigationPolicy.isSafeHubProxyPath(url)
        }()
        let req = shouldAttachAuth ? client!.request(url) : URLRequest(url: url)
        if shouldAttachAuth, let headers = req.allHTTPHeaderFields {
            var kept: [String: String] = [:]
            for key in ["Authorization", "CF-Access-Client-Id", "CF-Access-Client-Secret"] {
                if let val = headers[key] { kept[key] = val }
            }
            if !kept.isEmpty { hubAuthHeaders = kept }
        }
        lastRequest = req
        loadError = nil
        isEmptyDocument = false
        guard let webView, webView.window != nil else {
            pendingRequest = req
            return
        }
        pendingRequest = nil
        webView.load(req)
    }

    func reload() {
        let hadError = loadError != nil
        loadError = nil
        isEmptyDocument = false
        // On provisional failure or URL mismatch (e.g. failed navigating from page A to B), retry `lastRequest` rather than reloading A.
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
    func goBack() { webView?.goBack() }
    func goForward() { webView?.goForward() }

    func clearCapture() {
        // Bump sequence first so any in-flight snapshot or React Fiber enrichment is invalidated immediately.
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
                let on = self.designMode ? "true" : "false"
                wv.evaluateJavaScript("window.__axDesignMode && window.__axDesignMode.setEnabled(\(on));", in: nil, in: .defaultClient, completionHandler: nil)
            }
        }
    }

    // MARK: WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        let req = navigationAction.request
        let hasAuth = req.value(forHTTPHeaderField: "Authorization") != nil
            || req.value(forHTTPHeaderField: "CF-Access-Client-Id") != nil
            || req.value(forHTTPHeaderField: "CF-Access-Client-Secret") != nil
        switch DevBrowserNavigationPolicy.evaluate(url: req.url, hasAuthHeaders: hasAuth, hubBaseURL: hubBaseURL) {
        case .allow:
            decisionHandler(.allow)
        case .cancel:
            decisionHandler(.cancel)
        case .reloadUnauthenticated(let cleanURL):
            decisionHandler(.cancel)
            // Only replace the top-level document on main-frame redirects; never hijack main frame for subframe loads.
            if navigationAction.targetFrame?.isMainFrame != false {
                let cleanReq = URLRequest(url: cleanURL)
                lastRequest = cleanReq
                webView.load(cleanReq)
            }
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        isLoading = true
        loadError = nil
        isEmptyDocument = false
        syncNavState(webView)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading = false
        syncNavState(webView)
        // Track latest committed in-page URL so split tree reshapes restore the user's navigated path (e.g. /checkout).
        if let committed = webView.url, committed.scheme?.lowercased() != "about" {
            var updated = URLRequest(url: committed)
            if let hub = hubBaseURL,
               committed.scheme?.lowercased() == hub.scheme?.lowercased(),
               committed.host?.lowercased() == hub.host?.lowercased(),
               DevBrowserNavigationPolicy.effectivePort(for: committed) == DevBrowserNavigationPolicy.effectivePort(for: hub),
               DevBrowserNavigationPolicy.isSafeHubProxyPath(committed) {
                let authSource = !hubAuthHeaders.isEmpty ? hubAuthHeaders : (lastRequest?.allHTTPHeaderFields ?? [:])
                for key in ["Authorization", "CF-Access-Client-Id", "CF-Access-Client-Secret"] {
                    if let val = authSource[key] { updated.setValue(val, forHTTPHeaderField: key) }
                }
            }
            lastRequest = updated
        }
        if designMode { applyDesignModeToWebView() }
        #if DEBUG
        if !didRunDesignDemo, let demoMode = Router.debugArgValue("-ax.designDemo"), !demoMode.isEmpty,
           let url = webView.url, url.scheme?.lowercased() != "about" {
            didRunDesignDemo = true
            designMode = true
            Task { @MainActor [weak self, weak webView] in
                try? await Task.sleep(for: .milliseconds(700))
                guard let self, let wv = webView, self.designMode else { return }
                let evType = demoMode == "hover" ? "mousemove" : "click"
                let js = "(function(){var el=document.querySelector('#deploy-btn')||document.querySelector('button, h1');if(!el)return;var r=el.getBoundingClientRect();var ev=new MouseEvent('\(evType)',{bubbles:true,cancelable:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2});el.dispatchEvent(ev);})();"
                _ = try? await wv.evaluateJavaScript(js)
            }
        }
        #endif
        let checkJS = "(function(){var b=document.body;if(!b)return false;if((b.innerText||'').trim().length>0)return true;return b.querySelector('img,svg,canvas,video,iframe,input,button,a')!==null;})();"
        webView.evaluateJavaScript(checkJS, in: nil, in: .defaultClient) { [weak self] result in
            guard case .success(let val) = result, let hasContent = val as? Bool else { return }
            Task { @MainActor [weak self] in
                guard let self, !self.isLoading, self.loadError == nil else { return }
                self.isEmptyDocument = !hasContent
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Handle `target="_blank"` links in the current preview webView while enforcing the exact same security policy.
        guard navigationAction.targetFrame == nil else { return nil }
        let req = navigationAction.request
        let hasAuth = req.value(forHTTPHeaderField: "Authorization") != nil
            || req.value(forHTTPHeaderField: "CF-Access-Client-Id") != nil
            || req.value(forHTTPHeaderField: "CF-Access-Client-Secret") != nil
        switch DevBrowserNavigationPolicy.evaluate(url: req.url, hasAuthHeaders: hasAuth, hubBaseURL: hubBaseURL) {
        case .allow:
            lastRequest = req
            webView.load(req)
        case .reloadUnauthenticated(let cleanURL):
            let cleanReq = URLRequest(url: cleanURL)
            lastRequest = cleanReq
            webView.load(cleanReq)
        case .cancel:
            break
        }
        return nil
    }

    private static func localizedLoadError(_ error: Error) -> String {
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorNotConnectedToInternet:
                return "인터넷 연결이 끊어져 있어요."
            case NSURLErrorNetworkConnectionLost:
                return "서버와의 연결이 중간에 끊겼어요."
            case NSURLErrorCannotConnectToHost:
                return "미리보기 서버에 연결할 수 없어요. 개발 서버가 켜져 있는지 확인해 주세요."
            case NSURLErrorCannotFindHost:
                return "주소를 찾지 못했어요. URL을 다시 확인해 주세요."
            case NSURLErrorTimedOut:
                return "응답 시간이 초과됐어요."
            case NSURLErrorSecureConnectionFailed, NSURLErrorServerCertificateUntrusted:
                return "보안(HTTPS) 연결을 확인하지 못했어요."
            default:
                break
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
        currentURL = webView.url
        pageTitle = webView.title ?? ""
        canGoBack = webView.canGoBack
        canGoForward = webView.canGoForward
    }

    // MARK: WKScriptMessageHandler (isolated .defaultClient world, main frame only)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == DesignModeScripts.handlerName,
              message.frameInfo.isMainFrame,
              let raw = message.body as? String else { return }
        handleDesignMessage(raw)
    }

    private struct DesignMessage: Decodable {
        var type: String
        var element: DevDesignElement?
    }

    private func handleDesignMessage(_ raw: String) {
        guard designMode,
              let data = raw.data(using: .utf8),
              let msg = try? JSONDecoder().decode(DesignMessage.self, from: data) else { return }
        if msg.type == "exit" {
            designMode = false
            return
        }
        guard msg.type == "pick", let el = msg.element else { return }
        captureSeq &+= 1
        let seq = captureSeq
        // Keep the WKWebView at its original bounds until `takeSnapshot` finishes so opening `designCaptureTray`
        // never shrinks the webView height and shifts/clips the element crop rectangle.
        capturingSnapshot = true
        captureCroppedScreenshot(for: el, seq: seq)
    }

    /// Reads React Fiber component stack / `_debugSource` in `.page` world (read-only) because React expando properties
    /// live on the page JS wrapper and are not visible inside the isolated `.defaultClient` world.
    private func enrichReactFiberMetadata(for el: DevDesignElement, seq: Int) {
        guard let webView, el.reactComponents == nil && el.sourceFile == nil else { return }
        let bodyJS = """
        try {
          var el = document.querySelector(sel);
          if (!el) return null;
          var keys = Object.keys(el);
          var fiber = null;
          for (var i = 0; i < keys.length; i++) {
            if (keys[i].indexOf('__reactFiber$') === 0 || keys[i].indexOf('__reactInternalInstance$') === 0) {
              fiber = el[keys[i]]; break;
            }
          }
          if (!fiber) return null;
          var comps = [], src = null, depth = 0;
          while (fiber && depth < 30) {
            var t = fiber.type || fiber.elementType;
            var name = t && typeof t !== 'string' ? (t.displayName || t.name || (t.render && (t.render.displayName || t.render.name))) : null;
            if (name && name.length > 2 && !/^(Fragment|Root|Routes|Route|Outlet|Provider|Consumer|Suspense)$/.test(name) && comps.indexOf(name) === -1 && comps.length < 5) comps.push(name);
            var dbg = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);
            if (!src && dbg && dbg.fileName && dbg.lineNumber) src = String(dbg.fileName).replace(/^.*\\/src\\//, 'src/') + ':' + dbg.lineNumber;
            fiber = fiber.return; depth++;
          }
          return JSON.stringify({
            reactComponents: comps.length ? comps.slice().reverse().map(function(c) { return '<' + c + '>'; }).join(' ').slice(0, 200) : null,
            sourceFile: src ? String(src).slice(0, 200) : null
          });
        } catch (e) { return null; }
        """
        webView.callAsyncJavaScript(bodyJS, arguments: ["sel": el.selector], in: nil, in: .page) { [weak self] result in
            guard case .success(let val) = result,
                  let raw = val as? String,
                  let data = raw.data(using: .utf8),
                  let meta = try? JSONDecoder().decode(ReactMetaPayload.self, from: data) else { return }
            Task { @MainActor [weak self] in
                guard let self, self.captureSeq == seq, var current = self.capturedElement else { return }
                if let rc = meta.reactComponents, !rc.isEmpty { current.reactComponents = String(rc.prefix(200)) }
                if let sf = meta.sourceFile, !sf.isEmpty { current.sourceFile = String(sf.prefix(200)) }
                self.capturedElement = current
            }
        }
    }

    private struct ReactMetaPayload: Decodable {
        var reactComponents: String?
        var sourceFile: String?
    }

    private func captureCroppedScreenshot(for el: DevDesignElement, seq: Int) {
        guard let webView else {
            capturedElement = el
            capturedImage = nil
            capturedPNG = nil
            capturingSnapshot = false
            return
        }
        Task { @MainActor in
            var imgResult: PlatformImage?
            var pngResult: Data?
            defer {
                if self.captureSeq == seq {
                    self.capturedImage = imgResult
                    self.capturedPNG = pngResult
                    self.capturedElement = el
                    self.capturingSnapshot = false
                    self.enrichReactFiberMetadata(for: el, seq: seq)
                }
            }
            // Let the hidden overlay composite cleanly while the WKWebView still holds the exact pick-time bounds.
            try? await Task.sleep(for: .milliseconds(50))
            guard self.captureSeq == seq else { return }
            let bounds = webView.bounds
            guard bounds.width > 1, bounds.height > 1 else { return }
            // Use uniform viewport width scale so CSS coordinates map 1:1 even if vertical height differs.
            let scale = el.viewportWidth > 1 ? Double(bounds.width) / el.viewportWidth : 1.0
            let scaledRect = DevDesignElement.Rect(
                x: el.rectViewport.x * scale,
                y: el.rectViewport.y * scale,
                width: el.rectViewport.width * scale,
                height: el.rectViewport.height * scale
            )
            let crop = DevDesignModeFormatter.cropRect(
                for: scaledRect,
                viewportWidth: Double(bounds.width),
                viewportHeight: Double(bounds.height)
            )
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

/// Fires `onWindowAttached` the moment the `WKWebView` joins a live window hierarchy so queued loads never fire unmounted.
private final class WindowAwareWKWebView: WKWebView {
    var onWindowAttached: ((WKWebView) -> Void)?
    #if os(macOS)
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { onWindowAttached?(self) }
    }
    override func layout() {
        super.layout()
        if window != nil { onWindowAttached?(self) }
    }
    #else
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { onWindowAttached?(self) }
    }
    override func layoutSubviews() {
        super.layoutSubviews()
        if window != nil { onWindowAttached?(self) }
    }
    #endif
}

#if os(macOS)
private struct DesignModeWebView: NSViewRepresentable {
    var controller: DevBrowserController

    func makeNSView(context: Context) -> WKWebView {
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

    func updateNSView(_ nsView: WKWebView, context: Context) {
        if controller.webView !== nsView { controller.attach(nsView) }
        else { controller.flushPendingIfNeeded(on: nsView) }
    }

    static func dismantleNSView(_ nsView: WKWebView, coordinator: ()) {
        nsView.stopLoading()
        nsView.navigationDelegate = nil
        nsView.uiDelegate = nil
        (nsView as? WindowAwareWKWebView)?.onWindowAttached = nil
        nsView.configuration.userContentController.removeScriptMessageHandler(forName: DesignModeScripts.handlerName, contentWorld: .defaultClient)
    }
}
#else
private struct DesignModeWebView: UIViewRepresentable {
    var controller: DevBrowserController

    func makeUIView(context: Context) -> WKWebView {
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

    func updateUIView(_ uiView: WKWebView, context: Context) {
        if controller.webView !== uiView { controller.attach(uiView) }
        else { controller.flushPendingIfNeeded(on: uiView) }
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: ()) {
        uiView.stopLoading()
        uiView.navigationDelegate = nil
        uiView.uiDelegate = nil
        (uiView as? WindowAwareWKWebView)?.onWindowAttached = nil
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: DesignModeScripts.handlerName, contentWorld: .defaultClient)
    }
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
            case .fill: nil
            case .desktop: 1280
            case .tablet: 768
            case .mobile: 390
            }
        }
        var symbol: String {
            switch self {
            case .fill: "arrow.left.and.right.square"
            case .desktop: "macwindow"
            case .tablet: "ipad"
            case .mobile: "iphone"
            }
        }
    }

    @State private var localBrowser = DevBrowserController()
    @State private var sim: DevPreview.Simulator?
    @State private var activeWeb: DevPreview.Web?
    @State private var activeTarget: DevPreviewTarget?
    @State private var urlInput = ""
    @State private var viewport: ViewportPreset = .fill
    @State private var designNote = ""
    @State private var showElementDetails = false
    @State private var sendingContext = false
    @State private var confirmSendWithoutScreenshot = false
    @State private var loadingPreview = false
    @State private var initializedForSession: String?
    @State private var paneWidth: CGFloat = 600

    private var browser: DevBrowserController { externalController ?? localBrowser }
    private var session: DevSession? { sessionId.flatMap { dev.session($0) } }
    private var defaultHost: String { session?.host ?? dev.hosts.first?.id ?? "server" }
    private var isNarrow: Bool { paneWidth < 480 }
    private var isHostOffline: Bool {
        guard let s = session else { return false }
        return dev.host(s.host)?.online == false
    }

    /// Direct send is restricted to local proxied dev servers (untrusted external `.direct` pages must go through
    /// "채팅에 담기" for human review to prevent prompt injection), online hosts, and non-mirrored sessions.
    private var canSendDirectly: Bool {
        guard let s = session else { return false }
        guard DevBrowserNavigationPolicy.isDirectSendAllowed(
            activeTarget: activeTarget,
            capturedPageURL: browser.capturedElement?.pageURL,
            hubBaseURL: store.client?.config.baseURL
        ) else { return false }
        if dev.host(s.host)?.online == false { return false }
        if s.willCopyDesktop { return false }
        return true
    }

    var body: some View {
        VStack(spacing: 0) {
            browserToolbar
            Divider()
            if let sim {
                SimulatorView(sim: sim)
                    .padding(.top, 10)
                Spacer(minLength: 0)
            } else {
                webBody
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
            if w > 0 { paneWidth = w }
        }
        .task(id: sessionId ?? "global") {
            let key = sessionId ?? "global"
            if initializedForSession != key {
                designNote = ""
                showElementDetails = false
                sim = nil
                activeWeb = nil
                activeTarget = nil
                urlInput = ""
            }
            // Restore existing live/saved target immediately before waiting on `dev.loadPreview()` so empty state never flashes.
            restoreExistingOrSavedTargetIfPossible(for: key)
            loadingPreview = activeTarget == nil && sim == nil
            await dev.loadPreview()
            loadingPreview = false
            initializeTargetIfNeeded(for: key)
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
            let normalized = DevDesignModeFormatter.normalizePageURL(
                u.absoluteString,
                proxyHost: nil,
                proxyPort: nil,
                hubBaseURL: hubBase
            )
            let display = normalized.hasPrefix("http://") ? String(normalized.dropFirst(7)) : normalized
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
            if sel != nil && Router.debugArgValue("-ax.designDemo") == "expand" {
                showElementDetails = true
            }
        }
        #endif
    }

    // MARK: - Toolbar (auto-wraps to 2 clean rows on iPhone & narrow split panes)

    private var browserToolbar: some View {
        VStack(spacing: 6) {
            if sim != nil {
                HStack(spacing: 6) {
                    sourceMenu
                    Text(sim?.name ?? "시뮬레이터").font(.caption.weight(.semibold)).lineLimit(1)
                    Spacer()
                    Button("웹으로 전환", systemImage: "globe") {
                        sim = nil
                        if let w = dev.preview?.bestWeb(for: session) { selectWeb(w) }
                    }
                    .buttonStyle(.glass).controlSize(.small)
                }
            } else if isNarrow {
                HStack(spacing: 6) {
                    sourceMenu
                    navButtons
                    Spacer(minLength: 4)
                    viewportMenu
                    designModeToggle
                }
                urlField
            } else {
                HStack(spacing: 6) {
                    sourceMenu
                    navButtons
                    urlField
                    viewportMenu
                    designModeToggle
                }
            }
            if sim == nil && browser.designMode {
                HStack(spacing: 6) {
                    Image(systemName: "scope").foregroundStyle(.blue)
                    Text("요소를 선택하면 HTML·CSS·스크린샷을 에이전트에 전달해요")
                        .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    Spacer()
                    Button("종료") { browser.designMode = false; browser.clearCapture() }
                        .font(.caption2.weight(.semibold)).buttonStyle(.plain).foregroundStyle(.blue)
                }
                .padding(.horizontal, 8).padding(.vertical, 4)
                .background(Color.blue.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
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
                        Button {
                            selectWeb(w)
                        } label: {
                            let hostLabel = dev.host(w.host)?.label ?? w.host
                            let star = matched?.id == w.id ? "★ " : ""
                            Text("\(star)\(w.title ?? "localhost:\(w.port)") · \(hostLabel)")
                        }
                    }
                }
                Section("iOS 시뮬레이터") {
                    if p.simulators.isEmpty { Text("켜진 시뮬레이터 없음") }
                    ForEach(p.simulators) { s in
                        Button("\(s.name) · \(dev.host(s.host)?.label ?? s.host)") {
                            browser.designMode = false
                            browser.clearCapture()
                            sim = s
                            activeWeb = nil
                        }
                    }
                }
            }
            Divider()
            Button("서버 목록 새로고침", systemImage: "arrow.clockwise") {
                Task { await dev.loadPreview() }
            }
        } label: {
            Image(systemName: sim != nil ? "iphone" : "server.rack")
                .frame(width: 22, height: 22)
        }
        .menuIndicator(.hidden)
        .buttonStyle(.glass).controlSize(.small)
        .help("개발 서버 · 시뮬레이터 선택")
    }

    @ViewBuilder
    private var navButtons: some View {
        Button { browser.goBack() } label: { Image(systemName: "chevron.left") }
            .buttonStyle(.glass).controlSize(.small).disabled(!browser.canGoBack)
        Button { browser.goForward() } label: { Image(systemName: "chevron.right") }
            .buttonStyle(.glass).controlSize(.small).disabled(!browser.canGoForward)
        Button { browser.reload() } label: {
            if browser.isLoading { ProgressView().controlSize(.mini) }
            else { Image(systemName: "arrow.clockwise") }
        }
        .buttonStyle(.glass).controlSize(.small)
    }

    private var urlField: some View {
        TextField("localhost:3000 또는 URL", text: $urlInput)
            .textFieldStyle(.roundedBorder)
            .font(.caption.monospaced())
            .onSubmit { navigateToInput() }
            #if os(iOS)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.URL)
            #endif
    }

    private var viewportMenu: some View {
        Menu {
            Picker("화면 크기", selection: $viewport) {
                ForEach(ViewportPreset.allCases) { vp in
                    Label(vp.label, systemImage: vp.symbol).tag(vp)
                }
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
        .menuIndicator(.hidden)
        .buttonStyle(.glass).controlSize(.small)
        .help("화면 크기")
    }

    @ViewBuilder
    private var designModeToggle: some View {
        let action = {
            withAnimation(.snappy) {
                browser.designMode.toggle()
                if !browser.designMode { browser.clearCapture() }
            }
        }
        if browser.designMode {
            Button(action: action) {
                Label("디자인 모드", systemImage: "scope")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.glassProminent)
            .tint(.blue)
            .controlSize(.small)
            .help("디자인 모드 켜짐 · 클릭해 종료")
            .disabled(activeTarget == nil)
        } else {
            Button(action: action) {
                Label("디자인 모드", systemImage: "scope")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.glass)
            .controlSize(.small)
            .help("디자인 모드: 요소를 선택해 셀렉터·HTML·CSS·크롭 스크린샷을 에이전트에게 전달해요")
            .disabled(activeTarget == nil)
        }
    }

    // MARK: - Web Content + Design Mode Capture Tray

    private var webBody: some View {
        VStack(spacing: 0) {
            if browser.isLoading {
                ProgressView()
                    .progressViewStyle(.linear)
                    .controlSize(.mini)
                    .tint(.blue)
            }
            ZStack {
                if activeTarget != nil {
                    GeometryReader { geo in
                        let targetW = viewport.width.map { min($0, geo.size.width) } ?? geo.size.width
                        DesignModeWebView(controller: browser)
                            .frame(width: targetW, height: geo.size.height)
                            .clipShape(.rect(cornerRadius: viewport == .fill ? 0 : 12))
                            .overlay {
                                if viewport != .fill {
                                    RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.14), lineWidth: 1)
                                }
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .background(viewport == .fill ? Color.clear : Color.primary.opacity(0.04))
                    }
                } else if loadingPreview {
                    VStack(spacing: 8) {
                        ProgressView()
                        Text("개발 서버를 찾는 중…")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    emptyBrowserState
                }

                if browser.isLoading && browser.currentURL == nil && browser.loadError == nil {
                    VStack(spacing: 8) {
                        ProgressView()
                        Text("페이지를 불러오는 중…")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    .padding(16).card(cornerRadius: 12)
                }

                if let err = browser.loadError {
                    VStack(spacing: 8) {
                        Label("페이지를 불러오지 못했어요", systemImage: "exclamationmark.triangle.fill")
                            .font(.subheadline.weight(.semibold)).foregroundStyle(.orange)
                        Text(err).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        Button("다시 시도") { browser.reload() }.buttonStyle(.glass).controlSize(.small)
                    }
                    .padding(16).card(cornerRadius: 14).padding()
                } else if browser.isEmptyDocument && !browser.isLoading {
                    VStack(spacing: 8) {
                        Label("페이지가 비어 있어요", systemImage: "doc.text.magnifyingglass")
                            .font(.subheadline.weight(.semibold)).foregroundStyle(.secondary)
                        Text("개발 서버가 빈 문서를 반환했거나 아직 렌더링 중이에요.")
                            .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        Button("다시 불러오기") { browser.reload() }.buttonStyle(.glass).controlSize(.small)
                    }
                    .padding(16).card(cornerRadius: 14).padding()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if let el = browser.capturedElement {
                Divider()
                designCaptureTray(el)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: browser.capturedElement != nil)
    }

    private var emptyBrowserState: some View {
        VStack(spacing: 12) {
            Image(systemName: "globe").font(.system(size: 32)).foregroundStyle(.secondary)
            Text("열린 개발 서버가 없어요").font(.subheadline.weight(.semibold))
            Text("맥에서 개발 서버(3000–9999)를 켜거나 위 주소창에 localhost:포트 또는 URL을 입력해 주세요.")
                .font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                .frame(maxWidth: 320)
            HStack(spacing: 8) {
                ForEach([3000, 5173, 8080], id: \.self) { port in
                    Button("localhost:\(String(port))") {
                        urlInput = "localhost:\(port)"
                        navigateToInput()
                    }
                    .buttonStyle(.glass).controlSize(.small)
                }
            }
            Button("서버 다시 찾기", systemImage: "arrow.clockwise") {
                Task {
                    await dev.loadPreview()
                    if let w = dev.preview?.bestWeb(for: session) { selectWeb(w) }
                }
            }
            .buttonStyle(.glassProminent).tint(.blue).controlSize(.small)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Design Mode Capture Tray

    private func designCaptureTray(_ el: DevDesignElement) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                if let img = browser.capturedImage {
                    Image(platformImage: img)
                        .resizable().aspectRatio(contentMode: .fit)
                        .frame(width: 88, height: 64)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(.rect(cornerRadius: 8))
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.blue.opacity(0.35), lineWidth: 1))
                } else if browser.capturingSnapshot {
                    RoundedRectangle(cornerRadius: 8)
                        .fill(Color.primary.opacity(0.06))
                        .frame(width: 88, height: 64)
                        .overlay(ProgressView().controlSize(.small))
                } else {
                    RoundedRectangle(cornerRadius: 8)
                        .fill(Color.primary.opacity(0.06))
                        .frame(width: 88, height: 64)
                        .overlay(Image(systemName: "photo").foregroundStyle(.secondary))
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Pill(text: el.shortLabel, symbol: "scope", tint: .blue)
                        if let react = el.reactComponents {
                            Text(react).font(.caption2.monospaced()).foregroundStyle(.purple).lineLimit(1)
                        }
                        Spacer()
                        Button {
                            browser.clearCapture()
                            browser.applyDesignModeToWebView()
                        } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    Text(el.selector)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                        .textSelection(.enabled)
                    if let src = el.sourceFile {
                        Text(src).font(.caption2.monospaced()).foregroundStyle(.indigo).lineLimit(1)
                    }
                    Button(showElementDetails ? "HTML · CSS 접기" : "HTML · CSS 보기") {
                        withAnimation(.snappy) { showElementDetails.toggle() }
                    }
                    .font(.caption2.weight(.semibold)).buttonStyle(.plain).foregroundStyle(.blue)
                }
            }

            if showElementDetails {
                ScrollView {
                    Text(DevDesignModeFormatter.formatPrompt(
                        element: el,
                        note: nil,
                        proxyHost: activeWeb?.host,
                        proxyPort: activeWeb?.port,
                        hasScreenshot: browser.capturedPNG != nil,
                        hubBaseURL: store.client?.config.baseURL
                    ))
                    .font(.system(size: 10, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                }
                .frame(maxHeight: 130)
                .padding(8)
                .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 8))
            }

            if isNarrow {
                VStack(spacing: 6) {
                    designNoteField
                    HStack(spacing: 8) {
                        insertToChatButton
                        if canSendDirectly {
                            sendDirectlyButton
                        }
                    }
                }
            } else {
                HStack(spacing: 8) {
                    designNoteField
                    insertToChatButton
                    if canSendDirectly { sendDirectlyButton }
                }
            }
        }
        .padding(10)
        .background(.ultraThinMaterial)
    }

    private var designNoteField: some View {
        TextField("어떻게 바꿀까요? (예: 패딩을 넓히고 파란색으로)", text: $designNote)
            .textFieldStyle(.roundedBorder)
            .font(.caption)
            .onSubmit { sendDesignContext(immediately: false) }
    }

    private var insertToChatButton: some View {
        Button {
            sendDesignContext(immediately: false)
        } label: {
            Label("채팅에 담기", systemImage: "text.insert")
                .font(.caption.weight(.semibold))
                .frame(maxWidth: isNarrow ? .infinity : nil)
        }
        .buttonStyle(.glassProminent).tint(.blue).controlSize(.small)
        .disabled(sessionId == nil || sendingContext || browser.capturingSnapshot || isHostOffline)
        .help(isHostOffline ? "호스트가 오프라인이라 채팅 입력창을 열 수 없어요" : "선택한 요소와 크롭 스크린샷을 채팅 입력창에 담아요")
    }

    private var sendDirectlyButton: some View {
        Button {
            sendDesignContext(immediately: true)
        } label: {
            Group {
                if sendingContext {
                    ProgressView().controlSize(.mini)
                } else {
                    Label("바로 보내기", systemImage: "paperplane.fill")
                        .font(.caption.weight(.semibold))
                }
            }
            .frame(maxWidth: isNarrow ? .infinity : nil)
        }
        .buttonStyle(.glass).controlSize(.small)
        .disabled(sessionId == nil || sendingContext || browser.capturingSnapshot || !canSendDirectly)
    }

    // MARK: - Actions

    private func persistTarget(_ label: String, host: String?) {
        onURLChange?(label)
        onTargetChange?(label, host)
    }

    /// Eagerly restores an already-live or saved URL before `dev.loadPreview()` returns so opening never flashes empty state.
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
            urlInput = norm.hasPrefix("http://") ? String(norm.dropFirst(7)) : norm
            if let parsed = DevPreviewTarget.parse(urlInput, defaultHost: activeWeb?.host ?? initialHost ?? defaultHost) {
                activeTarget = parsed
                if !browser.hasPendingOrActiveLoad { navigateToInput(overrideHost: activeWeb?.host ?? initialHost) }
                return
            }
        }
        if let saved = initialURLText, !saved.isEmpty {
            initializedForSession = key
            urlInput = saved
            navigateToInput(overrideHost: initialHost)
        }
    }

    private func initializeTargetIfNeeded(for key: String) {
        guard initializedForSession != key else { return }
        initializedForSession = key
        if let best = dev.preview?.bestWeb(for: session) {
            selectWeb(best)
        } else if let firstSim = dev.preview?.simulators.first(where: { $0.state == "Booted" }) ?? dev.preview?.simulators.first {
            sim = firstSim
        }
    }

    private func selectWeb(_ web: DevPreview.Web) {
        sim = nil
        guard let u = dev.webURL(web) else {
            browser.loadError = "미리보기 주소를 만들지 못했어요."
            return
        }
        activeWeb = web
        let target = DevPreviewTarget.proxied(host: web.host, port: web.port, path: "/")
        activeTarget = target
        urlInput = target.displayLabel
        persistTarget(target.displayLabel, host: web.host)
        browser.load(url: u, client: store.client, allowAuth: true)
    }

    private func navigateToInput(overrideHost: String? = nil) {
        let hostForLocal = overrideHost ?? activeWeb?.host ?? initialHost ?? defaultHost
        guard let target = DevPreviewTarget.parse(urlInput, defaultHost: hostForLocal) else {
            store.toast = "주소를 읽지 못했어요. localhost:포트 또는 http(s):// 형식으로 입력해 주세요."
            return
        }
        sim = nil
        switch target {
        case .proxied(let host, let port, let path):
            guard let u = dev.proxiedWebURL(host: host, port: port, path: path) else {
                store.toast = "허용되지 않는 미리보기 주소예요."
                return
            }
            activeTarget = target
            urlInput = target.displayLabel
            persistTarget(target.displayLabel, host: host)
            activeWeb = dev.preview?.web.first { $0.host == host && $0.port == port }
                ?? DevPreview.Web(host: host, port: port)
            browser.load(url: u, client: store.client, allowAuth: true)
        case .direct(let url):
            activeTarget = target
            urlInput = target.displayLabel
            persistTarget(target.displayLabel, host: nil)
            activeWeb = nil
            // Never send AX Bearer / Access tokens to arbitrary direct URLs, while still enforcing hub origin boundaries.
            browser.load(url: url, client: nil, allowAuth: false, hubBaseURL: store.client?.config.baseURL)
        }
    }

    private func sendDesignContext(immediately: Bool, skipScreenshot: Bool = false) {
        guard let sid = sessionId, let el = browser.capturedElement else { return }
        let png = skipScreenshot ? nil : browser.capturedPNG
        let filename = "design-\(el.tagName).png"
        if !immediately {
            let prompt = DevDesignModeFormatter.formatPrompt(
                element: el,
                note: designNote,
                proxyHost: activeWeb?.host,
                proxyPort: activeWeb?.port,
                hasScreenshot: png != nil,
                hubBaseURL: store.client?.config.baseURL
            )
            dev.injectIntoComposer(
                sid,
                text: prompt,
                attachmentData: png,
                attachmentName: png != nil ? filename : nil,
                attachmentContentType: png != nil ? "image/png" : nil
            )
            designNote = ""
            browser.clearCapture()
            browser.applyDesignModeToWebView()
            onOpenChatPane?()
            store.toast = png != nil ? "선택한 요소와 크롭 스크린샷을 채팅 입력창에 넣었어요." : "선택한 요소를 채팅 입력창에 넣었어요."
            return
        }
        guard canSendDirectly else {
            store.toast = "채팅 입력창에서 확인한 뒤 보내 주세요."
            return
        }
        sendingContext = true
        dev.error = nil
        let startSeq = browser.captureSeq
        let startNote = designNote
        Task {
            var ids: [String] = []
            if let png {
                if let uploaded = await dev.attach(png, name: filename, contentType: "image/png") {
                    ids.append(uploaded.id)
                } else {
                    dev.error = nil
                    sendingContext = false
                    guard sessionId == sid, browser.captureSeq == startSeq else { return }
                    confirmSendWithoutScreenshot = true
                    return
                }
            }
            let prompt = DevDesignModeFormatter.formatPrompt(
                element: el,
                note: startNote,
                proxyHost: activeWeb?.host,
                proxyPort: activeWeb?.port,
                hasScreenshot: !ids.isEmpty,
                hubBaseURL: store.client?.config.baseURL
            )
            let ok = await dev.send(sid, prompt: prompt, targets: [], mode: "each", images: ids)
            sendingContext = false
            // Guard against the user switching sessions while the upload/send was in flight.
            guard sessionId == sid else { return }
            if !ok {
                let reason = dev.error.flatMap { $0.isEmpty ? nil : " · \($0)" } ?? ""
                store.toast = "전송하지 못했어요\(reason)"
                return
            }
            // Only clear capture/note if the user hasn't picked a new element or typed a new note while sending.
            if browser.captureSeq == startSeq {
                if designNote == startNote { designNote = "" }
                browser.clearCapture()
                browser.applyDesignModeToWebView()
            }
            onOpenChatPane?()
            store.toast = !ids.isEmpty ? "선택한 UI 요소와 크롭 스크린샷을 에이전트에게 보냈어요." : "선택한 UI 요소 컨텍스트를 에이전트에게 보냈어요."
        }
    }
}
