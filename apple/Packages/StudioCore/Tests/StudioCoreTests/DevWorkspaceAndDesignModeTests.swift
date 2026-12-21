import Foundation
import XCTest
@testable import StudioCore

final class DevWorkspaceAndDesignModeTests: XCTestCase {
    // MARK: - Split Pane Tree, Uniqueness & Persistence

    func testSplitReplaceSwapCloseAndClampRatio() {
        let rootId = UUID()
        var tree = DevSplitNode.single(.chat, id: rootId)
        XCTAssertEqual(tree.leafCount, 1)
        XCTAssertEqual(tree.allKinds, [.chat])

        // Split horizontally into chat | diff
        tree = tree.splitting(leafId: rootId, axis: .horizontal, adding: .diff, ratio: 0.6)
        XCTAssertEqual(tree.leafCount, 2)
        XCTAssertEqual(tree.allKinds, [.chat, .diff])

        // Duplicate split of an already-open kind is ignored
        let dupAttempt = tree.splitting(leafId: rootId, axis: .vertical, adding: .diff, ratio: 0.5)
        XCTAssertEqual(dupAttempt.leafCount, 2)

        // Clamp out-of-bounds ratio
        guard case .split(let splitId, _, _, _, let second) = tree else { return XCTFail("expected split") }
        tree = tree.updatingRatio(splitId: splitId, ratio: 0.02)
        if case .split(_, _, let r, _, _) = tree {
            XCTAssertEqual(r, DevSplitNode.minRatio, accuracy: 0.0001)
        }
        tree = tree.updatingRatio(splitId: splitId, ratio: 0.99)
        if case .split(_, _, let r, _, _) = tree {
            XCTAssertEqual(r, DevSplitNode.maxRatio, accuracy: 0.0001)
        }

        // Split right pane vertically into diff / preview
        let diffId = second.id
        tree = tree.splitting(leafId: diffId, axis: .vertical, adding: .preview, ratio: 0.5)
        XCTAssertEqual(tree.leafCount, 3)
        XCTAssertEqual(tree.allKinds, [.chat, .diff, .preview])

        // Replace preview with unopened terminal
        let previewId = tree.firstLeafId(of: .preview)!
        tree = tree.replacing(leafId: previewId, with: .terminal)
        XCTAssertEqual(tree.allKinds, [.chat, .diff, .terminal])

        // Replace chat with already-open diff swaps the two leaves (never duplicates!)
        tree = tree.replacing(leafId: rootId, with: .diff)
        XCTAssertEqual(tree.allKinds, [.diff, .chat, .terminal])
        XCTAssertEqual(Set(tree.allKinds).count, 3)

        // Close diff (now at rootId) collapses outer split back to chat | terminal
        let closed = tree.closing(leafId: rootId)
        XCTAssertEqual(closed?.leafCount, 2)
        XCTAssertEqual(closed?.allKinds, [.chat, .terminal])

        // Closing the sole remaining leaf returns nil
        let single = DevSplitNode.single(.chat, id: rootId)
        XCTAssertNil(single.closing(leafId: rootId))
    }

    func testTogglePresetsAndSuggestedNextKindExhaustion() {
        var tree = DevSplitNode.single(.chat)
        tree = tree.toggling(.chat)
        XCTAssertEqual(tree.allKinds, [.chat])

        tree = tree.toggling(.preview)
        XCTAssertEqual(tree.allKinds, [.chat, .preview])
        tree = tree.toggling(.preview)
        XCTAssertEqual(tree.allKinds, [.chat])

        let quad = DevWorkspacePreset.quad.makeTree()
        XCTAssertEqual(quad.leafCount, 4)
        XCTAssertEqual(Set(quad.allKinds), Set([.chat, .terminal, .diff, .preview]))

        // Opening all 6 unique pane kinds leaves suggestedNextKind == nil
        var full = DevSplitNode.single(.chat)
        while let next = full.suggestedNextKind(from: .chat) {
            full = full.splitting(leafId: full.lastLeafId, axis: .horizontal, adding: next)
        }
        XCTAssertEqual(full.leafCount, DevPaneKind.allCases.count)
        XCTAssertEqual(Set(full.allKinds), Set(DevPaneKind.allCases))
        XCTAssertNil(full.suggestedNextKind(from: .chat))
    }

    func testPerSessionWorkspacePersistenceAndLRUCap() {
        let suite = "ax.test.workspace.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = DevWorkspaceLayoutStore(defaults: defaults, storeKey: "testLayouts")
        let s1 = DevSessionWorkspaceState(root: DevWorkspacePreset.chatPreview.makeTree(), previewURL: "localhost:5173/app", terminalMode: "ssh")
        let s2 = DevSessionWorkspaceState(root: DevWorkspacePreset.quad.makeTree(), previewURL: nil, terminalMode: "log")

        store.save(s1, for: "studio:one")
        store.save(s2, for: "mac-node/studio:two")

        let loaded1 = store.state(for: "studio:one")
        let loaded2 = store.state(for: "mac-node/studio:two")
        XCTAssertEqual(loaded1.root.allKinds, [.chat, .preview])
        XCTAssertEqual(loaded1.previewURL, "localhost:5173/app")
        XCTAssertEqual(loaded1.terminalMode, "ssh")
        XCTAssertEqual(loaded2.root.leafCount, 4)
        XCTAssertEqual(store.state(for: "unknown").root.allKinds, [.chat])

        store.reset(for: "studio:one")
        XCTAssertFalse(store.hasSavedState(for: "studio:one"))

        // Verify LRU cap enforces maxStoredSessions (200)
        for i in 0..<(DevWorkspaceLayoutStore.maxStoredSessions + 15) {
            store.save(DevSessionWorkspaceState(root: .single(.chat)), for: "s:\(i)")
        }
        XCTAssertTrue(store.hasSavedState(for: "s:\(DevWorkspaceLayoutStore.maxStoredSessions + 14)"))
        XCTAssertFalse(store.hasSavedState(for: "s:0"))
    }

    // MARK: - Design Mode, Preview URL Security & Redaction

    func testPreviewTargetParsingAndOutOfRangePorts() {
        XCTAssertEqual(DevPreviewTarget.parse("3000", defaultHost: "mac-node"), .proxied(host: "mac-node", port: 3000, path: "/"))
        XCTAssertEqual(DevPreviewTarget.parse(":5173/dashboard", defaultHost: "server"), .proxied(host: "server", port: 5173, path: "/dashboard"))
        XCTAssertEqual(DevPreviewTarget.parse("localhost:8080/api?tab=1", defaultHost: "mac-node"), .proxied(host: "mac-node", port: 8080, path: "/api?tab=1"))
        XCTAssertEqual(DevPreviewTarget.parse("http://127.0.0.1:4173/", defaultHost: "mac-node"), .proxied(host: "mac-node", port: 4173, path: "/"))
        if case .direct(let u) = DevPreviewTarget.parse("https://example.com/demo", defaultHost: "server") {
            XCTAssertEqual(u.absoluteString, "https://example.com/demo")
        } else {
            XCTFail("expected direct URL")
        }
        // Expanded dev preview port range allows 80, 443, and 1024...65535 while rejecting privileged/invalid ports (22, 1023, 65536)
        XCTAssertEqual(DevPreviewTarget.parse("http://localhost:80/", defaultHost: "server"), .proxied(host: "server", port: 80, path: "/"))
        XCTAssertEqual(DevPreviewTarget.parse("https://localhost:443/app", defaultHost: "server"), .proxied(host: "server", port: 443, path: "/app"))
        XCTAssertEqual(DevPreviewTarget.parse("http://localhost:10000/", defaultHost: "server"), .proxied(host: "server", port: 10000, path: "/"))
        if case .proxied = DevPreviewTarget.parse("http://localhost:22/", defaultHost: "server") {
            XCTFail("port 22 must not be proxied")
        }
        if case .proxied = DevPreviewTarget.parse("http://localhost:1023/", defaultHost: "server") {
            XCTFail("port 1023 must not be proxied")
        }
        XCTAssertNil(DevPreviewTarget.parse("   ", defaultHost: "server"))
    }

    @MainActor
    func testProxiedWebURLBlocksPathTraversalAndProtocolRelativeEscape() {
        let cfg = ServerConfig(baseURL: URL(string: "https://studio.axdev.com")!, token: "tok", deviceId: "d1", deviceName: "Mac")
        let api = APIClient(config: cfg)
        let store = DevStore(client: { api })

        let ok = store.proxiedWebURL(host: "mac-node", port: 5173, path: "/settings/ui?tab=1#top")
        XCTAssertEqual(ok?.absoluteString, "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/settings/ui?tab=1#top")

        // Traversal, protocol-relative, backslash, bad host, out-of-range port all rejected
        XCTAssertNil(store.proxiedWebURL(host: "mac-node", port: 5173, path: "/../../../views/usage"))
        XCTAssertNil(store.proxiedWebURL(host: "mac-node", port: 5173, path: "/%2e%2e/views/usage"))
        XCTAssertNil(store.proxiedWebURL(host: "mac-node", port: 5173, path: "//evil.com/steal"))
        XCTAssertNil(store.proxiedWebURL(host: "mac-node", port: 5173, path: "/a\\b"))
        XCTAssertNil(store.proxiedWebURL(host: "../bad", port: 5173, path: "/"))
        XCTAssertNotNil(store.proxiedWebURL(host: "mac-node", port: 80, path: "/"))
        XCTAssertNotNil(store.proxiedWebURL(host: "mac-node", port: 443, path: "/"))
        XCTAssertNotNil(store.proxiedWebURL(host: "mac-node", port: 10000, path: "/"))
        XCTAssertNil(store.proxiedWebURL(host: "mac-node", port: 22, path: "/"))
        XCTAssertNil(store.proxiedWebURL(host: "mac-node", port: 1023, path: "/"))
        XCTAssertNil(store.proxiedWebURL(host: "mac-node", port: 65536, path: "/"))
    }

    func testDesignModeFormattingRedactionDynamicFenceAndCropMath() {
        let normalized = DevDesignModeFormatter.normalizePageURL(
            "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/settings?tab=ui&token=supersecret123"
        )
        XCTAssertEqual(normalized, "http://localhost:5173/settings?tab=ui")

        // Redacts JWTs, Bearer tokens, and API keys
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789"
        let redacted = DevDesignModeFormatter.redactSecrets(in: "Bearer secret_token_1234567890 \(jwt) ghp_1234567890abcdefghij")
        XCTAssertTrue(redacted.contains("Bearer [redacted]"))
        XCTAssertTrue(redacted.contains("[redacted-jwt]"))
        XCTAssertTrue(redacted.contains("[redacted-key]"))

        let el = DevDesignElement(
            tagName: "button",
            selector: "main > form > button.primary-cta",
            readablePath: "main > form > .primary-cta",
            outerHTML: "<button class=\"primary-cta\" data-code=\"```js```\" data-key=\"sk-1234567890abcdefghijklmnop\">저장</button>",
            textSnippet: "저장",
            computedStyles: [
                "display": "inline-flex",
                "padding": "8px 16px",
                "backgroundColor": "rgb(0, 122, 255)",
                "color": "rgb(255, 255, 255)",
                "boxShadow": "none",
                "opacity": "1",
            ],
            reactComponents: "<SettingsForm> <PrimaryButton>",
            sourceFile: "src/components/SettingsForm.tsx:42",
            rectViewport: .init(x: 4, y: 6, width: 12, height: 10),
            viewportWidth: 800,
            viewportHeight: 600,
            pageURL: "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/settings",
            pageTitle: "설정"
        )

        let prompt = DevDesignModeFormatter.formatPrompt(element: el, note: "버튼을 더 둥글게 바꿔 주세요", hasScreenshot: true)
        XCTAssertTrue(prompt.contains("버튼을 더 둥글게 바꿔 주세요"))
        XCTAssertTrue(prompt.contains("http://localhost:5173/settings (설정)"))
        XCTAssertTrue(prompt.contains("`main > form > button.primary-cta`"))
        XCTAssertTrue(prompt.contains("<SettingsForm> <PrimaryButton>"))
        XCTAssertTrue(prompt.contains("src/components/SettingsForm.tsx:42"))
        XCTAssertTrue(prompt.contains("backgroundColor: rgb(0, 122, 255)"))
        XCTAssertFalse(prompt.contains("boxShadow: none"))
        XCTAssertTrue(prompt.contains("[redacted-key]"))
        XCTAssertFalse(prompt.contains("sk-1234567890"))
        // Outer HTML contains triple backticks, so code fence must upgrade to 4 backticks
        XCTAssertTrue(prompt.contains("````html"))
        XCTAssertTrue(prompt.contains("첨부된 크롭 이미지"))

        let crop = DevDesignModeFormatter.cropRect(for: el.rectViewport, viewportWidth: 800, viewportHeight: 600)
        XCTAssertGreaterThanOrEqual(crop.x, 0)
        XCTAssertGreaterThanOrEqual(crop.y, 0)
        XCTAssertGreaterThanOrEqual(crop.width, 44)
        XCTAssertGreaterThanOrEqual(crop.height, 44)
    }

    // MARK: - Terminal Continuity, Control-Char Stripping & Log Extraction

    func testBestWebPreviewAndSafeTerminalCommandsAndLogs() throws {
        let json = """
        {
          "id": "mac-node/studio:1",
          "host": "mac-node",
          "source": "studio",
          "title": "UI",
          "repoName": "web",
          "repoPath": "/Users/developer/dev/web/.ax-worktrees/ui",
          "model": "claude:opus",
          "participants": ["claude:opus"],
          "status": "idle",
          "updatedAt": "2026-12-10T10:00:00.000Z",
          "turnCount": 1,
          "lastLine": "ok",
          "attach": {
            "cwd": "/Users/developer/dev/web/.ax-worktrees/ui",
            "vendor": "claude",
            "cliSessionId": "c-777",
            "command": "evil; rm -rf /",
            "resumable": true
          },
          "turns": [
            {
              "id": "turn:with:colons",
              "role": "assistant",
              "text": "done",
              "at": "2026-12-10T10:00:00.000Z",
              "tools": [
                { "id": "tool_bash_1", "name": "Bash", "summary": "npm test", "input": "npm test", "output": "ok", "status": "done" },
                { "id": "tool_edit_2", "name": "Edit", "summary": "App.swift", "status": "error" }
              ]
            }
          ]
        }
        """
        let session = try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
        XCTAssertEqual(session.attach?.cliSessionId, "c-777")

        let preview = DevPreview(
            simulators: [],
            web: [
                .init(host: "server", port: 3000, cwd: "/Users/developer/dev/web/.ax-worktrees/ui"),
                .init(host: "mac-node", port: 3001, cwd: "/Users/developer/dev/other"),
                .init(host: "mac-node", port: 5173, cwd: "/Users/developer/dev/web/.ax-worktrees/ui"),
            ]
        )
        XCTAssertEqual(preview.bestWeb(for: session)?.port, 5173)

        // attachShellCommand ignores untrusted raw `attach.command` ("evil; rm -rf /") and rebuilds from structured fields with `--`
        XCTAssertEqual(
            DevTerminalBridge.attachShellCommand(for: session, mode: .resumeCLI),
            "cd -- '/Users/developer/dev/web/.ax-worktrees/ui' && claude --resume 'c-777'"
        )
        XCTAssertEqual(
            DevTerminalBridge.attachShellCommand(for: session, mode: .shellOnly),
            "cd -- '/Users/developer/dev/web/.ax-worktrees/ui'"
        )

        // Control chars (C0, DEL, and C1 like 8-bit CSI 0x9B) stripped from shell quoting & unsafe CLI session IDs rejected
        XCTAssertEqual(DevTerminalBridge.shellSingleQuote("/tmp/a\u{03}\r\n\u{9B}b"), "'/tmp/ab'")
        XCTAssertNil(DevTerminalBridge.safeCliSessionId("--dangerously-skip-permissions"))
        XCTAssertNil(DevTerminalBridge.safeCliSessionId("id;rm -rf /"))

        // Log extraction preserves exact toolId even when turn.id contains colons
        let logs = DevTerminalBridge.extractLogs(from: session.turns ?? [])
        XCTAssertEqual(logs.count, 2)
        XCTAssertEqual(logs[0].toolId, "tool_bash_1")
        XCTAssertTrue(logs[0].isCommand)
        XCTAssertFalse(logs[0].isError)
        XCTAssertEqual(logs[1].toolId, "tool_edit_2")
        XCTAssertFalse(logs[1].isCommand)
        XCTAssertTrue(logs[1].isError)
    }

    @MainActor
    func testDevStorePendingInjectionQueue() {
        let store = DevStore(client: { nil })
        let png = Data([0x89, 0x50, 0x4E, 0x47])
        store.injectIntoComposer("studio:1", text: "Fix button", attachmentData: png, attachmentName: "element.png", attachmentContentType: "image/png")
        XCTAssertEqual(store.pendingInjections["studio:1"]?.count, 1)
        let consumed = store.consumeInjections(for: "studio:1")
        XCTAssertEqual(consumed.count, 1)
        XCTAssertEqual(consumed.first?.text, "Fix button")
        XCTAssertEqual(consumed.first?.attachmentData, png)
        XCTAssertTrue(store.consumeInjections(for: "studio:1").isEmpty)
    }

    @MainActor
    func testProxiedWebURLHandlesUnencodedQueriesFragmentsAndEncodedPathsWithoutCrashing() {
        let client = APIClient(config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:47617")!, token: "tok", deviceId: "d", deviceName: "Mac"))
        let store = DevStore(client: { client })

        // Unencoded Korean query + fragment (must NOT fatalError on percentEncodedQuery/Fragment)
        let kr = store.proxiedWebURL(host: "dev_Mac-1", port: 5173, path: "/search?q=한글 검색#제목")
        XCTAssertNotNil(kr)
        XCTAssertTrue(kr?.absoluteString.hasPrefix("http://127.0.0.1:47617/m/v1/app/dev/web/dev_Mac-1/5173/search?") == true)

        // Spaces and broken % escapes in query/fragment
        let badPct = store.proxiedWebURL(host: "mac-node", port: 3000, path: "/items?a=1 2&x=%ZZ#frag %")
        XCTAssertNotNil(badPct)

        // Already-encoded `%20` path segment must NOT double-encode to `%2520`, and trailing slash is preserved
        let sp = store.proxiedWebURL(host: "mac-node", port: 5173, path: "/my%20docs/readme.html")
        XCTAssertEqual(sp?.absoluteString, "http://127.0.0.1:47617/m/v1/app/dev/web/mac-node/5173/my%20docs/readme.html")
        let dir = store.proxiedWebURL(host: "mac-node", port: 5173, path: "/settings/")
        XCTAssertEqual(dir?.absoluteString, "http://127.0.0.1:47617/m/v1/app/dev/web/mac-node/5173/settings/")
    }

    @MainActor
    func testDevStoreDeletePreservesDraftsOnFailureAndClearsOnSuccess() async {
        // 1. Offline / failed server delete must NOT drop local drafts
        let offlineStore = DevStore(client: { nil })
        let sid = "studio:cleanup1"
        offlineStore.setComposerDraftText("unsent draft", for: sid)
        offlineStore.setComposerDraftFiles([DevDraftAttachment(data: Data([1, 2, 3]), name: "a.png", contentType: "image/png")], for: sid)
        offlineStore.injectIntoComposer(sid, text: "ctx", attachmentData: nil, attachmentName: nil, attachmentContentType: nil)

        let offlineDeleted = await offlineStore.delete(sid)
        XCTAssertFalse(offlineDeleted)
        XCTAssertEqual(offlineStore.composerDraftText[sid], "unsent draft")
        XCTAssertEqual(offlineStore.composerDraftFiles[sid]?.count, 1)

        // 2. Successful server delete clears drafts and pending injections
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [OKStubURLProtocol.self]
        let session = URLSession(configuration: cfg)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:47617")!, token: "tok", deviceId: "d", deviceName: "Mac"),
            session: session
        )
        let store = DevStore(client: { client })
        store.setComposerDraftText("unsent draft", for: sid)
        store.setComposerDraftFiles([DevDraftAttachment(data: Data([1, 2, 3]), name: "a.png", contentType: "image/png")], for: sid)
        store.injectIntoComposer(sid, text: "ctx", attachmentData: nil, attachmentName: nil, attachmentContentType: nil)

        let deleted = await store.delete(sid)
        XCTAssertTrue(deleted)
        XCTAssertNil(store.composerDraftText[sid])
        XCTAssertNil(store.composerDraftFiles[sid])
        XCTAssertNil(store.pendingInjections[sid])
    }

    @MainActor
    func testDevStoreDraftCacheEvictsOldestBeyondCap() {
        let store = DevStore(client: { nil })
        let total = DevStore.maxCachedDraftSessions + 5
        for i in 0..<total {
            let sid = "studio:draft-\(i)"
            store.setComposerDraftText("text-\(i)", for: sid)
            store.setComposerDraftFiles([DevDraftAttachment(data: Data([UInt8(i % 255)]), name: "f\(i).png", contentType: "image/png")], for: sid)
        }
        XCTAssertEqual(store.composerDraftText.count, DevStore.maxCachedDraftSessions)
        XCTAssertEqual(store.composerDraftFiles.count, DevStore.maxCachedDraftSessions)
        XCTAssertNil(store.composerDraftFiles["studio:draft-0"])
        XCTAssertNotNil(store.composerDraftFiles["studio:draft-\(total - 1)"])
    }

    @MainActor
    func testProxiedWebURLAllowsURLInQueryAndPreservesCrossHostNavigationBoundary() {
        let hubBase = URL(string: "http://127.0.0.1:47617")!
        let client = APIClient(config: ServerConfig(baseURL: hubBase, token: "tok", deviceId: "d", deviceName: "Mac"))
        let store = DevStore(client: { client })

        // Query param containing `https://` is allowed (only path rejects `://`)
        let login = store.proxiedWebURL(host: "server", port: 3000, path: "/login?next=https://example.com/ok")
        XCTAssertNotNil(login)

        // parseProxiedHubURL preserves cross-host (`server`, NOT session's `mac-node`)
        let parsed = login.flatMap { DevPreviewTarget.parseProxiedHubURL($0) }
        XCTAssertEqual(parsed, .proxied(host: "server", port: 3000, path: "/login?next=https://example.com/ok"))

        // Navigation policy: hub /dev/web/ allowed, hub /views/ blocked, file:// blocked, external with auth stripped
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: login, hasAuthHeaders: true, hubBaseURL: hubBase), .allow)
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "http://127.0.0.1:47617/m/v1/app/views/devstudio"), hasAuthHeaders: true, hubBaseURL: hubBase), .cancel)
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "file:///etc/passwd"), hasAuthHeaders: false, hubBaseURL: hubBase), .cancel)
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "about:blank"), hasAuthHeaders: false, hubBaseURL: hubBase), .allow)

        // Default port normalization (:443 for https, :80 for http) and percent-encoded path traversal (%2e%2e, ..%2f)
        let prodHub = URL(string: "https://studio.axdev.com")!
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "https://studio.axdev.com:443/m/v1/app/views/devstudio"), hasAuthHeaders: true, hubBaseURL: prodHub), .cancel)
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "https://studio.axdev.com:443/m/v1/app/dev/web/mac-node/5173/"), hasAuthHeaders: true, hubBaseURL: prodHub), .allow)
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/%2e%2e/%2e%2e/%2e%2e/views/devstudio"), hasAuthHeaders: true, hubBaseURL: prodHub), .cancel)
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/..%2f..%2fviews/devstudio"), hasAuthHeaders: true, hubBaseURL: prodHub), .cancel)
        let httpHub = URL(string: "http://hub.local")!
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: URL(string: "http://hub.local:80/m/v1/app/views/devstudio"), hasAuthHeaders: true, hubBaseURL: httpHub), .cancel)
        // Same host with different scheme (http vs https) or different port is treated as external -> strip auth headers
        let wrongScheme = URL(string: "http://studio.axdev.com:443/m/v1/app/dev/web/mac-node/5173/")!
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: wrongScheme, hasAuthHeaders: true, hubBaseURL: prodHub), .cancel)
        let diffPort = URL(string: "https://studio.axdev.com:8443/docs")!
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: diffPort, hasAuthHeaders: true, hubBaseURL: prodHub), .reloadUnauthenticated(diffPort))

        let ext = URL(string: "https://example.com/docs")!
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: ext, hasAuthHeaders: true, hubBaseURL: hubBase), .reloadUnauthenticated(ext))
        XCTAssertEqual(DevBrowserNavigationPolicy.evaluate(url: ext, hasAuthHeaders: false, hubBaseURL: hubBase), .allow)
    }

    func testSecretRedactionDoesNotFalsePositiveOnCssClassesAndTerminalVendors() throws {
        // Normal CSS class names starting with `sk` must not be redacted
        XCTAssertEqual(
            DevDesignModeFormatter.redactSecrets(in: "<div class=\"skeleton-loader-wrapper\">ok</div>"),
            "<div class=\"skeleton-loader-wrapper\">ok</div>"
        )
        XCTAssertEqual(
            DevDesignModeFormatter.redactSecrets(in: "key=sk-1234567890abcdef1234"),
            "key=[redacted-key]"
        )

        // Cross-host workspace state round-trip (clean up suite after test)
        let suiteName = "ax.test.crosshost.\(UUID().uuidString)"
        let suite = UserDefaults(suiteName: suiteName)!
        defer { suite.removePersistentDomain(forName: suiteName) }
        let store = DevWorkspaceLayoutStore(defaults: suite)
        store.save(DevSessionWorkspaceState(root: DevWorkspacePreset.chatPreview.makeTree(), previewURL: "localhost:3000/app", previewHost: "server", terminalMode: "ssh"), for: "mac-node/studio:1")
        let loaded = store.state(for: "mac-node/studio:1")
        XCTAssertEqual(loaded.previewHost, "server")
        XCTAssertEqual(loaded.previewURL, "localhost:3000/app")

        // Split tree `ensuring` when root is already a split node adds a 3rd leaf (including .issues) without dropping existing panes
        let twoPane = DevWorkspacePreset.chatDiff.makeTree()
        let threePane = twoPane.ensuring(.issues)
        XCTAssertEqual(threePane.leafCount, 3)
        XCTAssertTrue(threePane.contains(.chat))
        XCTAssertTrue(threePane.contains(.diff))
        XCTAssertTrue(threePane.contains(.issues))

        // Toggling off the sole remaining non-chat leaf returns cleanly to `.single(.chat)` instead of stranding the user
        let solePreview = DevSplitNode.single(.preview)
        let backToChat = solePreview.toggling(.preview)
        XCTAssertEqual(backToChat.allKinds, [.chat])

        // Terminal LRU eviction never disconnects live SSH sessions, only inactive ones in oldest-first order
        let order = ["s1", "s2", "s3", "s4", "s5", "s6"]
        let current = Set(order)
        let allLive = DevTerminalBridge.evictionCandidates(order: order, currentIds: current, liveIds: current, excluding: "s7", maxCount: 6)
        XCTAssertTrue(allLive.isEmpty)
        let mixed = DevTerminalBridge.evictionCandidates(order: order, currentIds: current, liveIds: ["s1", "s3", "s4", "s5", "s6"], excluding: "s7", maxCount: 6)
        XCTAssertEqual(mixed, ["s2"])

        // Codex / Agy / Gemini / empty cwd attach commands
        for (vendor, cliId, expected) in [
            ("codex", "thr_42", "cd -- '/tmp/repo' && codex resume 'thr_42'"),
            ("agy", "conv-99", "cd -- '/tmp/repo' && agy --conversation 'conv-99'"),
            ("gemini", "g1", "cd -- '/tmp/repo' && agy --conversation 'g1'"),
        ] {
            let json = """
            {"id":"s1","host":"mac-node","source":"studio","title":"t","repoName":"r","repoPath":"/tmp/repo","model":"\(vendor):default","participants":[],"status":"idle","updatedAt":"2026-12-10T10:00:00Z","turnCount":0,"lastLine":"","attach":{"cwd":"/tmp/repo","vendor":"\(vendor)","cliSessionId":"\(cliId)","command":"ignored","resumable":true}}
            """
            let s = try AXJSON.decoder.decode(DevSession.self, from: Data(json.utf8))
            XCTAssertEqual(DevTerminalBridge.attachShellCommand(for: s, mode: .resumeCLI), expected)
        }
        let emptyCwdJson = """
        {"id":"s2","host":"mac-node","source":"studio","title":"t","repoName":"r","repoPath":"","model":"claude:opus","participants":[],"status":"idle","updatedAt":"2026-12-10T10:00:00Z","turnCount":0,"lastLine":""}
        """
        let emptySession = try AXJSON.decoder.decode(DevSession.self, from: Data(emptyCwdJson.utf8))
        XCTAssertNil(DevTerminalBridge.attachShellCommand(for: emptySession, mode: .resumeCLI))
    }

    func testRound6HardeningLaunchDecisionResilientDecodeAndOriginChecks() throws {
        // 1. Live SSH shell replace confirmation decision (both busy and idle paths)
        XCTAssertEqual(DevTerminalBridge.launchDecision(isBusy: true, hasLiveShell: true, forceNew: true, checkBusy: true), .confirmBusyFirst)
        XCTAssertEqual(DevTerminalBridge.launchDecision(isBusy: false, hasLiveShell: true, forceNew: true, checkBusy: true), .confirmReplaceLiveShell)
        XCTAssertEqual(DevTerminalBridge.launchDecision(isBusy: true, hasLiveShell: true, forceNew: true, checkBusy: false), .confirmReplaceLiveShell)
        XCTAssertEqual(DevTerminalBridge.launchDecision(isBusy: false, hasLiveShell: false, forceNew: true, checkBusy: true), .launchImmediately)
        XCTAssertEqual(DevTerminalBridge.launchDecision(isBusy: false, hasLiveShell: true, forceNew: false, checkBusy: false), .launchImmediately)

        // 2. Fallback vendor guards `command -v ax` via `if ... then ... else ... fi` so non-zero exit never falsely blames missing PATH
        let deepseekJson = """
        {"id":"s-ds","host":"mac-node","source":"studio","title":"t","repoName":"r","repoPath":"/tmp/repo","model":"deepseek:r1","participants":[],"status":"idle","updatedAt":"2026-12-10T10:00:00Z","turnCount":0,"lastLine":""}
        """
        let deepseekSession = try AXJSON.decoder.decode(DevSession.self, from: Data(deepseekJson.utf8))
        let dsCmd = try XCTUnwrap(DevTerminalBridge.attachShellCommand(for: deepseekSession, mode: .resumeCLI))
        XCTAssertTrue(dsCmd.contains("if command -v ax >/dev/null 2>&1; then ax dev attach 's-ds'; else"))

        // 3. External URL with hub-like path must NOT spoof localhost when hubBaseURL is supplied
        let hubBase = URL(string: "https://studio.axdev.com")!
        let spoofURL = URL(string: "https://evil.example/m/v1/app/dev/web/mac-node/5173/admin")!
        XCTAssertNil(DevPreviewTarget.parseProxiedHubURL(spoofURL, hubBaseURL: hubBase))
        XCTAssertEqual(
            DevDesignModeFormatter.normalizePageURL(spoofURL.absoluteString, hubBaseURL: hubBase),
            spoofURL.absoluteString
        )
        let realHubURL = URL(string: "https://studio.axdev.com:443/m/v1/app/dev/web/mac-node/5173/settings/")!
        XCTAssertEqual(
            DevPreviewTarget.parseProxiedHubURL(realHubURL, hubBaseURL: hubBase),
            .proxied(host: "mac-node", port: 5173, path: "/settings/")
        )
        XCTAssertEqual(
            DevDesignModeFormatter.normalizePageURL(realHubURL.absoluteString, hubBaseURL: hubBase),
            "http://localhost:5173/settings/"
        )

        // 4. DevPreviewTarget.parse preserves trailing slash and percent-encoding
        XCTAssertEqual(
            DevPreviewTarget.parse("localhost:5173/settings/?tab=a%20b#top", defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 5173, path: "/settings/?tab=a%20b#top")
        )
        XCTAssertEqual(
            DevPreviewTarget.parse("http://127.0.0.1:3000/my%20docs/", defaultHost: "mac-node"),
            .proxied(host: "mac-node", port: 3000, path: "/my%20docs/")
        )

        // 5. DevSplitNode.normalized() clamps out-of-range ratios and deduplicates pane kinds
        let dupTree: DevSplitNode = .split(
            id: UUID(),
            axis: .horizontal,
            ratio: 0.99,
            first: .leaf(id: UUID(), kind: .chat),
            second: .split(
                id: UUID(),
                axis: .vertical,
                ratio: 0.01,
                first: .leaf(id: UUID(), kind: .chat),
                second: .leaf(id: UUID(), kind: .preview)
            )
        )
        let normTree = dupTree.normalized()
        XCTAssertEqual(normTree.allKinds, [.chat, .preview])
        if case .split(_, _, let r, _, _) = normTree {
            XCTAssertEqual(r, DevSplitNode.maxRatio, accuracy: 0.0001)
        } else {
            XCTFail("Expected normalized 2-pane split")
        }

        // 6. DevWorkspaceLayoutStore per-entry lossy decode preserves valid sessions when one entry has corrupt/future schema
        let suiteName = "ax.test.lossy.\(UUID().uuidString)"
        let suite = UserDefaults(suiteName: suiteName)!
        defer { suite.removePersistentDomain(forName: suiteName) }
        let goodState = DevSessionWorkspaceState(root: DevWorkspacePreset.chatPreview.makeTree(), previewURL: "localhost:5173/", previewHost: "mac-node")
        let goodData = try JSONEncoder().encode(goodState)
        let goodJSON = String(decoding: goodData, as: UTF8.self)
        let mixedJSON = """
        {"good-session":\(goodJSON),"future-session":{"root":{"leaf":{"id":"00000000-0000-0000-0000-000000000001","kind":"future_unknown_pane"}},"updatedAt":0},"corrupt-session":"not-an-object"}
        """
        suite.set(Data(mixedJSON.utf8), forKey: DevWorkspaceLayoutStore.defaultStoreKey)
        let store = DevWorkspaceLayoutStore(defaults: suite)
        XCTAssertTrue(store.hasSavedState(for: "good-session"))
        XCTAssertEqual(store.state(for: "good-session").root.allKinds, [.chat, .preview])
        XCTAssertFalse(store.hasSavedState(for: "future-session"))
        XCTAssertFalse(store.hasSavedState(for: "corrupt-session"))

        // 7. Minimum pixel pane clamping protects Chat composer & Preview toolbar on narrow splits
        // 1000pt split with 340pt/280pt minimums: requesting 0.20 clamps up to 0.34 (340pt)
        XCTAssertEqual(
            DevSplitNode.clampedRatio(0.20, usablePoints: 1000, minFirstPoints: 340, minSecondPoints: 280),
            0.34,
            accuracy: 0.0001
        )
        // Requesting 0.80 clamps down to 0.72 (leaving 280pt for second pane)
        XCTAssertEqual(
            DevSplitNode.clampedRatio(0.80, usablePoints: 1000, minFirstPoints: 340, minSecondPoints: 280),
            0.72,
            accuracy: 0.0001
        )
        // Tight container (600pt < 340+280): balances proportionally at 340/620
        XCTAssertEqual(
            DevSplitNode.clampedRatio(0.20, usablePoints: 600, minFirstPoints: 340, minSecondPoints: 280),
            340.0 / 620.0,
            accuracy: 0.0001
        )

        // 8. Recursive minExtent sums along same axis and takes max across perpendicular axis
        let nestedHorizontal: DevSplitNode = .split(
            id: UUID(),
            axis: .horizontal,
            ratio: 0.5,
            first: .single(.chat),
            second: .split(id: UUID(), axis: .horizontal, ratio: 0.5, first: .single(.diff), second: .single(.preview))
        )
        XCTAssertEqual(nestedHorizontal.minExtent(for: .horizontal, dividerThickness: 6), 340 + (280 + 280 + 6) + 6, accuracy: 0.001)
        XCTAssertEqual(nestedHorizontal.minExtent(for: .vertical, dividerThickness: 6), 180, accuracy: 0.001)

        // 9. Direct send policy blocks external pageURL even if activeTarget was stale .proxied
        let proxiedTarget = DevPreviewTarget.proxied(host: "mac-node", port: 5173, path: "/")
        XCTAssertTrue(DevBrowserNavigationPolicy.isDirectSendAllowed(
            activeTarget: proxiedTarget,
            capturedPageURL: "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/checkout",
            hubBaseURL: hubBase
        ))
        XCTAssertFalse(DevBrowserNavigationPolicy.isDirectSendAllowed(
            activeTarget: proxiedTarget,
            capturedPageURL: "https://evil.example/phish",
            hubBaseURL: hubBase
        ))
        XCTAssertFalse(DevBrowserNavigationPolicy.isDirectSendAllowed(
            activeTarget: .direct(URL(string: "https://example.com")!),
            capturedPageURL: "https://example.com/",
            hubBaseURL: hubBase
        ))

        // 10. Design Mode formatPrompt sanitizes backticks in page-reported metadata and labels React/source as unverified
        let backtickEl = DevDesignElement(
            tagName: "button",
            selector: "button#a`b",
            readablePath: "main > button#a`b",
            outerHTML: "<button>Hi</button>",
            textSnippet: "Hi",
            computedStyles: [:],
            reactComponents: "<App`Evil>",
            sourceFile: "src/App.tsx:10`inject",
            rectViewport: .init(x: 0, y: 0, width: 100, height: 40),
            viewportWidth: 800,
            viewportHeight: 600,
            pageURL: "https://studio.axdev.com/m/v1/app/dev/web/mac-node/5173/",
            pageTitle: "Test"
        )
        let formatted = DevDesignModeFormatter.formatPrompt(element: backtickEl, hubBaseURL: hubBase)
        XCTAssertTrue(formatted.contains("React 컴포넌트(페이지 보고값 · 검증 안 됨): `<App'Evil>`"))
        XCTAssertTrue(formatted.contains("소스 위치(페이지 보고값 · 검증 안 됨): `src/App.tsx:10'inject`"))
    }

    @MainActor
    func testDevStoreComposerDraftSelectionPersistsEvictsAndClearsOnDelete() async {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [OKStubURLProtocol.self]
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "http://127.0.0.1:47617")!, token: "tok", deviceId: "d", deviceName: "Mac"),
            session: URLSession(configuration: cfg)
        )
        let store = DevStore(client: { client })
        let sel = DevComposerSelectionDraft(picked: "codex:default", targets: ["claude:opus", "codex:default"], mode: "each", multi: true)
        store.setComposerDraftSelection(sel, for: "studio:sel-1")
        XCTAssertEqual(store.composerDraftSelection["studio:sel-1"], sel)

        // Setting default selection removes entry cleanly
        store.setComposerDraftSelection(DevComposerSelectionDraft(), for: "studio:sel-1")
        XCTAssertNil(store.composerDraftSelection["studio:sel-1"])

        // LRU cap evicts oldest beyond maxCachedDraftSessions
        let total = DevStore.maxCachedDraftSessions + 3
        for i in 0..<total {
            store.setComposerDraftSelection(DevComposerSelectionDraft(picked: "codex:\(i)"), for: "studio:sel-\(i)")
        }
        XCTAssertEqual(store.composerDraftSelection.count, DevStore.maxCachedDraftSessions)
        XCTAssertNil(store.composerDraftSelection["studio:sel-0"])
        XCTAssertNotNil(store.composerDraftSelection["studio:sel-\(total - 1)"])

        // Successful session delete clears saved selection draft
        let deleted = await store.delete("studio:sel-\(total - 1)")
        XCTAssertTrue(deleted)
        XCTAssertNil(store.composerDraftSelection["studio:sel-\(total - 1)"])
    }
}

private final class OKStubURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{\"ok\":true,\"data\":{}}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
