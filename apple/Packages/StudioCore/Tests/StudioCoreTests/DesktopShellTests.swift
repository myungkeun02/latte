import XCTest
@testable import StudioCore

final class DesktopShellTests: XCTestCase {
    func testLayoutMetricsAcrossIPadAndMacGeometries() {
        // iPhone & iPad 1/3 Split / Slide Over (compact) -> tab bar
        XCTAssertEqual(DesktopLayoutMetrics.shellMode(isMac: false, isCompactWidth: true), .compactTabs)
        // iPad regular & Mac -> persistent sidebar split shell
        XCTAssertEqual(DesktopLayoutMetrics.shellMode(isMac: false, isCompactWidth: false), .splitSidebar)
        XCTAssertEqual(DesktopLayoutMetrics.shellMode(isMac: true, isCompactWidth: true), .splitSidebar)

        // Persistent sidebar: landscape iPad 11" (1210) / 13" (1376) / 13" portrait (1032) / external (1920)
        XCTAssertTrue(DesktopLayoutMetrics.preferPersistentSidebar(containerWidth: 1376, isMac: false))
        XCTAssertTrue(DesktopLayoutMetrics.preferPersistentSidebar(containerWidth: 1032, isMac: false))
        XCTAssertTrue(DesktopLayoutMetrics.preferPersistentSidebar(containerWidth: 1920, isMac: false))
        // Narrow regular: iPad 11" portrait (834) / iPad 13" 1/2 split (678) -> detail-first
        XCTAssertFalse(DesktopLayoutMetrics.preferPersistentSidebar(containerWidth: 834, isMac: false))
        XCTAssertFalse(DesktopLayoutMetrics.preferPersistentSidebar(containerWidth: 678, isMac: false))
        XCTAssertTrue(DesktopLayoutMetrics.preferPersistentSidebar(containerWidth: 678, isMac: true))

        // Dev side-by-side avoids crushing transcript in narrow detail pane (including 13" iPad portrait 776pt)
        XCTAssertFalse(DesktopLayoutMetrics.devUseSideBySide(detailWidth: 418, isMac: false))
        XCTAssertFalse(DesktopLayoutMetrics.devUseSideBySide(detailWidth: 678, isMac: false))
        XCTAssertFalse(DesktopLayoutMetrics.devUseSideBySide(detailWidth: 776, isMac: false))
        XCTAssertTrue(DesktopLayoutMetrics.devUseSideBySide(detailWidth: 860, isMac: false))
        XCTAssertTrue(DesktopLayoutMetrics.devUseSideBySide(detailWidth: 1116, isMac: false))
        XCTAssertTrue(DesktopLayoutMetrics.devUseSideBySide(detailWidth: 700, isMac: true))

        // List width clamped between 280 and 360 normally, and tightened when trailing inspector is open
        XCTAssertEqual(DesktopLayoutMetrics.devListColumnWidth(detailWidth: 700), 280)
        XCTAssertEqual(DesktopLayoutMetrics.devListColumnWidth(detailWidth: 900), 306)
        XCTAssertEqual(DesktopLayoutMetrics.devListColumnWidth(detailWidth: 1400), 360)
        XCTAssertEqual(DesktopLayoutMetrics.devListColumnWidth(detailWidth: 1064, inspectorOpen: true), 255)
        XCTAssertEqual(DesktopLayoutMetrics.devListColumnWidth(detailWidth: 900, inspectorOpen: true), 240)

        // Mac DevPanel width scales cleanly from 280pt to 480pt while reserving >=360pt for the transcript
        XCTAssertEqual(DesktopLayoutMetrics.devPanelWidth(detailWidth: 740), 280)
        XCTAssertEqual(DesktopLayoutMetrics.devPanelMaxWidth(detailWidth: 740), 280)
        XCTAssertEqual(DesktopLayoutMetrics.devPanelWidth(detailWidth: 1080), 312)
        XCTAssertEqual(DesktopLayoutMetrics.devPanelMaxWidth(detailWidth: 1080), 461)
        XCTAssertEqual(DesktopLayoutMetrics.devPanelWidth(detailWidth: 1440), 410)
        XCTAssertEqual(DesktopLayoutMetrics.devPanelWidth(detailWidth: 1700), 480)
        // Detached single-session window has no list column to subtract
        XCTAssertEqual(DesktopLayoutMetrics.devPanelWidth(detailWidth: 960, hasListColumn: false), 365)
        XCTAssertEqual(DesktopLayoutMetrics.devPanelMaxWidth(detailWidth: 960, hasListColumn: false), 560)

        // Overview KPI columns
        XCTAssertEqual(DesktopLayoutMetrics.devOverviewColumns(width: 500), 2)
        XCTAssertEqual(DesktopLayoutMetrics.devOverviewColumns(width: 720), 4)

        // Docs 3-column / 2-column / compact
        XCTAssertEqual(DesktopLayoutMetrics.docsLayout(isCompactWidth: true, width: 400), .compact)
        XCTAssertEqual(DesktopLayoutMetrics.docsLayout(isCompactWidth: false, width: 600), .compact)
        XCTAssertEqual(DesktopLayoutMetrics.docsLayout(isCompactWidth: false, width: 780), .twoColumn)
        XCTAssertEqual(DesktopLayoutMetrics.docsLayout(isCompactWidth: false, width: 1100), .threeColumn)

        // Inspector sizing scales smoothly up to external display
        XCTAssertEqual(DesktopLayoutMetrics.inspectorIdealWidth(containerWidth: 900), 320)
        XCTAssertEqual(DesktopLayoutMetrics.inspectorIdealWidth(containerWidth: 1200), 360)
        XCTAssertEqual(DesktopLayoutMetrics.inspectorIdealWidth(containerWidth: 1600), 400)
        XCTAssertFalse(DesktopLayoutMetrics.useInspectorPanel(isCompactWidth: true, width: 900, isMac: false))
        XCTAssertFalse(DesktopLayoutMetrics.useInspectorPanel(isCompactWidth: false, width: 680, isMac: false))
        XCTAssertTrue(DesktopLayoutMetrics.useInspectorPanel(isCompactWidth: false, width: 820, isMac: false))

        // TodoBoard inspector vs sheet state transition
        XCTAssertEqual(DesktopLayoutMetrics.todoDetailPresentation(useInspector: true, hasSelection: false), .init(showInspector: false, showSheet: false))
        XCTAssertEqual(DesktopLayoutMetrics.todoDetailPresentation(useInspector: false, hasSelection: false), .init(showInspector: false, showSheet: false))
        XCTAssertEqual(DesktopLayoutMetrics.todoDetailPresentation(useInspector: true, hasSelection: true), .init(showInspector: true, showSheet: false))
        XCTAssertEqual(DesktopLayoutMetrics.todoDetailPresentation(useInspector: false, hasSelection: true), .init(showInspector: false, showSheet: true))
    }

    func testDesktopNavigationShortcutsRespectCapabilities() throws {
        let caps = Capabilities()

        XCTAssertEqual(DesktopNavigationMap.visibleEntries(capabilities: caps).count, 4)
        XCTAssertEqual(DesktopNavigationMap.entry(forShortcutDigit: "1", capabilities: caps)?.key, "latte")
        XCTAssertEqual(DesktopNavigationMap.entry(forShortcutDigit: "2", capabilities: caps)?.key, "dev")
        XCTAssertEqual(DesktopNavigationMap.entry(forShortcutDigit: "3", capabilities: caps)?.key, "inbox")
        XCTAssertEqual(DesktopNavigationMap.entry(forShortcutDigit: "4", capabilities: caps)?.key, "fleet")
        XCTAssertNil(DesktopNavigationMap.entry(forShortcutDigit: "5", capabilities: caps))
    }

    func testDetachedWindowTargetCodableAndTitles() throws {
        let targets: [DetachedWindowTarget] = [.room(""), .room("core-dev"), .devSession("mac-node/claude:1"), .section("fleet")]
        let data = try JSONEncoder().encode(targets)
        let decoded = try JSONDecoder().decode([DetachedWindowTarget].self, from: data)
        XCTAssertEqual(decoded, targets)
        XCTAssertEqual(DetachedWindowTarget.room("").fallbackTitle, "라떼")
        XCTAssertEqual(DetachedWindowTarget.section("fleet").fallbackTitle, "플릿 & 사용량")
        XCTAssertEqual(DetachedWindowTarget.room("").deepLinkURL, "axstudio://room/")
        XCTAssertEqual(DetachedWindowTarget.room("core-dev").deepLinkURL, "axstudio://room/core%2Ddev")
        XCTAssertEqual(DetachedWindowTarget.devSession("mac-node/claude:1").deepLinkURL, "axstudio://dev/mac%2Dnode%2Fclaude%3A1")
        XCTAssertEqual(DetachedWindowTarget.section("inbox").deepLinkURL, "axstudio://inbox")
    }

    func testQuickOpenSearchRankingAndUrgencyBoost() throws {
        let caps = Capabilities()
        let channels = try AXJSON.decoder.decode([Channel].self, from: Data("""
        [
          {"id":"core-eng","label":"코어 개발팀","group":"Core","leader":{"id":"leo","name":"Leo"}},
          {"id":"ops-room","label":"릴리즈 운영","group":"Ops","leader":{"id":"nora","name":"Nora"}}
        ]
        """.utf8))
        let now = ISO8601DateFormatter().string(from: Date())
        let s1 = try AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"dev/1","title":"iPad 데스크톱 셸","repoName":"ax-devstudio","host":"mac-node","source":"studio","status":"running","updatedAt":"\#(now)"}"#.utf8))
        let s2 = try AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"dev/2","title":"결제 버그 수정","repoName":"demo-api","host":"server","source":"studio","status":"running","waiting":{"kind":"permission","id":"p1","title":"Bash","count":1},"updatedAt":"\#(now)"}"#.utf8))

        // Empty query returns sections, rooms, sessions, actions
        let all = QuickOpenEngine.items(query: "", capabilities: caps, channels: channels, unread: { $0 == "core-eng" ? 3 : 0 }, sessions: [s1, s2], approvalCount: 2)
        XCTAssertTrue(all.contains { $0.category == .section })
        XCTAssertTrue(all.contains { $0.category == .room })
        XCTAssertTrue(all.contains { $0.category == .devSession })
        XCTAssertTrue(all.contains { $0.category == .action })

        // Query matching Korean room name
        let roomHits = QuickOpenEngine.items(query: "코어", capabilities: caps, channels: channels, unread: { _ in 0 }, sessions: [s1, s2], approvalCount: 0)
        XCTAssertEqual(roomHits.first?.destination, .room("core-eng"))

        // Query matching English alias for section
        let fleetHits = QuickOpenEngine.items(query: "fleet", capabilities: caps, channels: channels, unread: { _ in 0 }, sessions: [s1, s2], approvalCount: 0)
        XCTAssertEqual(fleetHits.first?.destination, .section("fleet"))

        // Query matching dev session title / repo
        let devHits = QuickOpenEngine.items(query: "ax-devstudio", capabilities: caps, channels: channels, unread: { _ in 0 }, sessions: [s1, s2], approvalCount: 0)
        XCTAssertEqual(devHits.first?.destination, .devSession("dev/1"))

        // Needs-you session gets urgent flag & badge
        let urgentHit = all.first { $0.destination == .devSession("dev/2") }
        XCTAssertEqual(urgentHit?.urgent, true)
        XCTAssertEqual(urgentHit?.badge, "확인 필요")
    }

    func testRoomSearchMatcher() throws {
        let now = ISO8601DateFormatter().string(from: Date())
        let json = """
        [
          {"seq":1,"type":"message","at":"\(now)","text":"아이패드 레이아웃 점검해 주세요","author":{"id":"owner","name":"대표"}},
          {"seq":2,"type":"message","at":"\(now)","text":"네, 바로 볼게요","author":{"id":"latte","name":"라떼"}},
          {"seq":3,"type":"message","at":"\(now)","text":"첨부 확인","attachments":[{"id":"a1","name":"ipad-spec.pdf","contentType":"application/pdf","url":"/f/1"}]}
        ]
        """
        let events = try AXJSON.decoder.decode([AppEvent].self, from: Data(json.utf8))
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: events, query: "아이패드"), [1])
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: events, query: "라떼"), [2])
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: events, query: "SPEC.PDF"), [3])
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: events, query: "   "), [])

        // Additional coverage for summary, note, thread.title, and delegation task
        let extraJson = """
        [
          {"seq":10,"type":"card","at":"\(now)","summary":"TestFlight 배포 승인","note":"내부 테스터 전용"},
          {"seq":11,"type":"message","at":"\(now)","text":"확인","thread":{"id":"th1","title":"멀티윈도우 스레드","start":true}},
          {"seq":12,"type":"delegation","at":"\(now)","task":"iPad 레이아웃 점검","state":"started"}
        ]
        """
        let extraEvents = try AXJSON.decoder.decode([AppEvent].self, from: Data(extraJson.utf8))
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: extraEvents, query: "testflight"), [10])
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: extraEvents, query: "내부 테스터"), [10])
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: extraEvents, query: "스레드"), [11])
        XCTAssertEqual(RoomSearchMatcher.matchingSeqs(in: extraEvents, query: "레이아웃"), [12])
    }

    func testQuickOpenFlagsSubsequenceLimitAndClamping() throws {
        let caps = try AXJSON.decoder.decode(Capabilities.self, from: Data(#"{"views":[{"name":"board"},{"name":"inbox"}]}"#.utf8))
        // Clamping for calendar & spending side columns
        XCTAssertEqual(DesktopLayoutMetrics.calendarSideWidth(width: 760), 280)
        XCTAssertEqual(DesktopLayoutMetrics.calendarSideWidth(width: 900), 306)
        XCTAssertEqual(DesktopLayoutMetrics.calendarSideWidth(width: 1400), 340)
        XCTAssertEqual(DesktopLayoutMetrics.spendingOverviewWidth(width: 760), 320)
        XCTAssertEqual(DesktopLayoutMetrics.spendingOverviewWidth(width: 900), 360)
        XCTAssertEqual(DesktopLayoutMetrics.spendingOverviewWidth(width: 1400), 400)

        // Flags hide new-window and sidebar actions when unsupported
        let compactItems = QuickOpenEngine.items(
            query: "", capabilities: caps, channels: [], unread: { _ in 0 }, sessions: [],
            approvalCount: 0, canOpenNewWindow: false, canToggleSidebar: false
        )
        XCTAssertFalse(compactItems.contains { $0.destination == .action(.openCurrentInNewWindow) })
        XCTAssertFalse(compactItems.contains { $0.destination == .action(.toggleSidebar) })

        // Limit truncation
        let limited = QuickOpenEngine.items(query: "", capabilities: caps, channels: [], unread: { _ in 0 }, sessions: [], approvalCount: 0, limit: 3)
        XCTAssertEqual(limited.count, 3)

        // Unmatched query returns empty
        let none = QuickOpenEngine.items(query: "zzzz-no-match-999", capabilities: caps, channels: [], unread: { _ in 0 }, sessions: [], approvalCount: 0)
        XCTAssertTrue(none.isEmpty)

        // Subsequence match ("flt" -> fleet) and max score across secondary aliases
        let sub = QuickOpenEngine.items(query: "flt", capabilities: caps, channels: [], unread: { _ in 0 }, sessions: [], approvalCount: 0)
        XCTAssertTrue(sub.contains { $0.destination == .section("fleet") })
        XCTAssertEqual(QuickOpenEngine.matchScore(query: "dev", primary: "개발", secondary: ["studio-dev", "dev"]), 650)
    }

    func testDesktopRouteParserAndDetachedTargetMapping() {
        XCTAssertEqual(DesktopRouteParser.parse(host: "latte", pathId: ""), .section("latte"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "inbox", pathId: ""), .section("inbox"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "approvals", pathId: ""), .section("inbox"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "fleet", pathId: ""), .section("fleet"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "more", pathId: ""), .section("fleet"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "usage", pathId: ""), .usage(nil))
        XCTAssertEqual(DesktopRouteParser.parse(host: "usage", pathId: "limits"), .usage("limits"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "quick-open", pathId: ""), .quickOpen)
        XCTAssertEqual(DesktopRouteParser.parse(host: "dev", pathId: ""), .dev(nil))
        XCTAssertEqual(DesktopRouteParser.parse(host: "dev", pathId: "mac-node/claude:1"), .dev("mac-node/claude:1"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "room", pathId: "core-dev"), .room("core-dev"))
        XCTAssertEqual(DesktopRouteParser.parse(host: "unknown-host", pathId: ""), .unknown)

        XCTAssertEqual(DesktopRouteParser.detachedTarget(sectionKey: "latte", showTerminal: false, room: nil, devSession: nil), .room(""))
        XCTAssertEqual(DesktopRouteParser.detachedTarget(sectionKey: "dev", showTerminal: false, room: nil, devSession: "dev/1"), .devSession("dev/1"))
        XCTAssertEqual(DesktopRouteParser.detachedTarget(sectionKey: "dev", showTerminal: false, room: nil, devSession: nil), .section("dev"))
        XCTAssertEqual(DesktopRouteParser.detachedTarget(sectionKey: "latte", showTerminal: true, room: nil, devSession: nil), .section("dev"))
        XCTAssertEqual(DesktopRouteParser.detachedTarget(sectionKey: "fleet", showTerminal: false, room: nil, devSession: nil), .section("fleet"))

        // Detached Dev workspace stays on .section("dev") when selecting a session so DevRoot list is preserved
        XCTAssertEqual(
            DesktopRouteParser.syncDetachedTarget(current: .section("dev"), sectionKey: "dev", showTerminal: false, room: nil, devSession: "mac-node/claude:1"),
            .section("dev")
        )
        // Detached single-session window follows session switches and returns to dev workspace if deleted
        XCTAssertEqual(
            DesktopRouteParser.syncDetachedTarget(current: .devSession("mac-node/claude:1"), sectionKey: "dev", showTerminal: false, room: nil, devSession: "mac-node/claude:2"),
            .devSession("mac-node/claude:2")
        )
        XCTAssertEqual(
            DesktopRouteParser.syncDetachedTarget(current: .devSession("mac-node/claude:1"), sectionKey: "dev", showTerminal: false, room: nil, devSession: nil),
            .section("dev")
        )
        // Detached latte room window maps cleanly
        XCTAssertEqual(
            DesktopRouteParser.syncDetachedTarget(current: .room(""), sectionKey: "latte", showTerminal: false, room: "", devSession: nil),
            .room("")
        )
    }

    func testQuickOpenHidesInspectorActionWhenUnsupported() {
        let compact = QuickOpenEngine.items(
            query: "정보",
            capabilities: Capabilities(),
            channels: [],
            unread: { _ in 0 },
            sessions: [],
            approvalCount: 0,
            canOpenNewWindow: false,
            canToggleSidebar: false,
            canToggleInspector: false
        )
        XCTAssertFalse(compact.contains { $0.id == "act-toggleInspector" })

        let desktop = QuickOpenEngine.items(
            query: "정보",
            capabilities: Capabilities(),
            channels: [],
            unread: { _ in 0 },
            sessions: [],
            approvalCount: 0,
            canOpenNewWindow: true,
            canToggleSidebar: true,
            canToggleInspector: true
        )
        XCTAssertTrue(desktop.contains { $0.id == "act-toggleInspector" })
    }

    func testQuickOpenSectionsHaveNoRepetitiveSubtitleAndSearchCoversBeyond80Sessions() throws {
        var ch = Channel(id: "orphan", label: "고아 방", group: "")
        ch.lead = Person(id: "bot1", name: "Nova")

        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        var manySessions: [DevSession] = []
        for i in 0..<85 {
            let json = """
            {"id":"mac-node/s\(i)","host":"mac-node","source":"studio","title":"\(i == 84 ? "특수타겟세션" : "세션 \(i)")","repoName":"ax-v2","status":"idle","updatedAt":"2026-12-01T00:00:\(String(format: "%02d", i % 60))Z"}
            """.data(using: .utf8)!
            manySessions.append(try decoder.decode(DevSession.self, from: json))
        }

        let emptyItems = QuickOpenEngine.items(query: "", capabilities: Capabilities(), channels: [ch], unread: { _ in 0 }, sessions: manySessions, approvalCount: 0, limit: 200)
        let sec = emptyItems.first { $0.category == .section }
        XCTAssertNil(sec?.subtitle)
        let roomItem = emptyItems.first { $0.id == "room-orphan" }
        XCTAssertEqual(roomItem?.subtitle, "Nova")

        let searchItems = QuickOpenEngine.items(query: "특수타겟세션", capabilities: Capabilities(), channels: [], unread: { _ in 0 }, sessions: manySessions, approvalCount: 0)
        XCTAssertEqual(searchItems.first?.id, "dev-mac-node/s84")
    }

    func testDesktopCommandCapabilitiesAcrossCompactDesktopAndDetached() {
        // Compact TabRoot: Room/Calendar/Todos have no desktop inspector, and Rooms root (HomeView) has no composer
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "home", showTerminal: false, isCompact: true, inRoom: true, hasDevSession: false, canToggleSidebar: false, isCalendarWide: false
            ),
            .init(canNewItem: true, canSearch: false, canToggleSidebar: false, canToggleInspector: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "rooms", showTerminal: false, isCompact: true, inRoom: false, hasDevSession: false, canToggleSidebar: false, isCalendarWide: false
            ),
            .init(canNewItem: false, canSearch: false, canRefresh: false, canToggleSidebar: false, canToggleInspector: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "rooms", showTerminal: false, isCompact: true, inRoom: true, hasDevSession: false, canToggleSidebar: false, isCalendarWide: false
            ),
            .init(canNewItem: true, canSearch: false, canToggleSidebar: false, canToggleInspector: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "dev", showTerminal: false, isCompact: true, inRoom: false, hasDevSession: true, canToggleSidebar: false, isCalendarWide: false
            ),
            .init(canNewItem: true, canSearch: true, canToggleSidebar: false, canToggleInspector: true)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "calendar", showTerminal: false, isCompact: true, inRoom: false, hasDevSession: false, canToggleSidebar: false, isCalendarWide: false
            ),
            .init(canNewItem: true, canSearch: false, canToggleSidebar: false, canToggleInspector: false)
        )

        // Desktop SplitRoot: Calendar inspector depends on wide width (>= 760pt)
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "calendar", showTerminal: false, isCompact: false, inRoom: false, hasDevSession: false, canToggleSidebar: true, isCalendarWide: false
            ),
            .init(canNewItem: true, canSearch: false, canToggleSidebar: true, canToggleInspector: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "calendar", showTerminal: false, isCompact: false, inRoom: false, hasDevSession: false, canToggleSidebar: true, isCalendarWide: true
            ),
            .init(canNewItem: true, canSearch: false, canToggleSidebar: true, canToggleInspector: true)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "approvals", showTerminal: false, isCompact: false, inRoom: false, hasDevSession: false, canToggleSidebar: true, isCalendarWide: true
            ),
            .init(canNewItem: false, canSearch: false, canToggleSidebar: true, canToggleInspector: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "home", showTerminal: true, isCompact: false, inRoom: false, hasDevSession: false, canToggleSidebar: true, isCalendarWide: true
            ),
            .init(canNewItem: false, canSearch: false, canRefresh: false, canToggleSidebar: true, canToggleInspector: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "more", showTerminal: false, isCompact: false, inRoom: false, hasDevSession: false, canToggleSidebar: true, isCalendarWide: true
            ),
            .init(canNewItem: false, canSearch: true, canRefresh: true, canToggleSidebar: true, canToggleInspector: false)
        )

        // Desktop SplitRoot: Todos inspector depends on useTodoInspector (disabled on narrow 1/2 split <720pt)
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "todos", showTerminal: false, isCompact: false, inRoom: false, hasDevSession: false, canToggleSidebar: true, isCalendarWide: false, useTodoInspector: false
            ),
            .init(canNewItem: true, canSearch: true, canToggleSidebar: true, canToggleInspector: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "todos", showTerminal: false, isCompact: false, inRoom: false, hasDevSession: false, canToggleSidebar: true, isCalendarWide: false, useTodoInspector: true
            ),
            .init(canNewItem: true, canSearch: true, canToggleSidebar: true, canToggleInspector: true)
        )

        // Detached single DevSession window: inspector enabled, no list search or ⌘N
        XCTAssertEqual(
            DesktopLayoutMetrics.CommandCapabilities.resolve(
                sectionKey: "dev", showTerminal: false, isCompact: false, inRoom: false, hasDevSession: true, isSingleDevSession: true, canToggleSidebar: false, isCalendarWide: false
            ),
            .init(canNewItem: false, canSearch: false, canRefresh: true, canToggleSidebar: false, canToggleInspector: true)
        )
    }

    func testCompactTabRouteResolutionAndQuickOpenRefreshFlag() {
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabRoute(targetSectionKey: "approvals", lastTabKey: "dev"),
            .init(selectedTabKey: "dev", openSheet: .approvals)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabRoute(targetSectionKey: "mail", lastTabKey: "home"),
            .init(selectedTabKey: "home", openSheet: .mail)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabRoute(targetSectionKey: "docs", lastTabKey: "home"),
            .init(selectedTabKey: "more", openSheet: nil, showDocs: true, showTodos: false)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabRoute(targetSectionKey: "todos", lastTabKey: "dev"),
            .init(selectedTabKey: "more", openSheet: nil, showDocs: false, showTodos: true)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabRoute(targetSectionKey: "calendar", lastTabKey: "home"),
            .init(selectedTabKey: "calendar")
        )

        let noRefresh = QuickOpenEngine.items(
            query: "새로고침",
            capabilities: Capabilities(),
            channels: [],
            unread: { _ in 0 },
            sessions: [],
            approvalCount: 0,
            canRefresh: false
        )
        XCTAssertFalse(noRefresh.contains { $0.id == "act-refresh" })

        // Single-tick TabRoot routing: dismissTokenChanged alongside non-tab sections MUST open the sheet (not cancel it)
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabTick(sectionKey: "approvals", showTerminal: false, dismissTokenChanged: true, lastTabKey: "home"),
            .routeNonTab(.init(selectedTabKey: "home", openSheet: .approvals))
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabTick(sectionKey: "mail", showTerminal: false, dismissTokenChanged: true, lastTabKey: "dev"),
            .routeNonTab(.init(selectedTabKey: "dev", openSheet: .mail))
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabTick(sectionKey: "home", showTerminal: true, dismissTokenChanged: true, lastTabKey: "home"),
            .presentTerminal
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabTick(sectionKey: "dev", showTerminal: false, dismissTokenChanged: true, lastTabKey: "home"),
            .selectPrimaryTab(tabKey: "dev", dismissSheet: true, clearQueuedSheet: true)
        )
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabTick(sectionKey: "dev", showTerminal: false, dismissTokenChanged: false, lastTabKey: "home"),
            .selectPrimaryTab(tabKey: "dev", dismissSheet: false, clearQueuedSheet: true)
        )
        // 2-tick modal-to-modal switch sequence:
        // Tick 1 queues `.approvals` and resets `router.section = lastTab` ("home");
        // Tick 2 sees `section == lastTab` with `dismissTokenChanged == false` and MUST preserve `queuedSheet`.
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabTick(sectionKey: "home", showTerminal: false, dismissTokenChanged: false, lastTabKey: "home"),
            .selectPrimaryTab(tabKey: "home", dismissSheet: false, clearQueuedSheet: false)
        )
        // Explicit re-route to same primary tab (`dismissTokenChanged == true`) still dismisses & clears queued sheet.
        XCTAssertEqual(
            DesktopLayoutMetrics.resolveCompactTabTick(sectionKey: "home", showTerminal: false, dismissTokenChanged: true, lastTabKey: "home"),
            .selectPrimaryTab(tabKey: "home", dismissSheet: true, clearQueuedSheet: true)
        )
    }
}
