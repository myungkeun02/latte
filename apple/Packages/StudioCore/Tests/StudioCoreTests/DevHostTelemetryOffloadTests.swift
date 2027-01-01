import Foundation
import Testing
@testable import StudioCore

/// Host CPU/RAM telemetry on `DevHost` and remote offload attribution on `DevOrchestrationTask`.
struct DevHostTelemetryOffloadTests {
    private func decodeHost(_ extra: String) throws -> DevHost {
        let json = #"{"id":"devmac","label":"개발 맥","online":true\#(extra.isEmpty ? "" : ",")\#(extra)}"#
        return try AXJSON.decoder.decode(DevHost.self, from: Data(json.utf8))
    }

    private func host(load: Double? = nil, cpus: Int? = nil, total: Int? = nil, free: Int? = nil, online: Bool = true) -> DevHost {
        var h = DevHost(id: "devmac", label: "개발 맥", online: online)
        h.loadAvg1m = load; h.cpuCount = cpus; h.totalMemMb = total; h.freeMemMb = free
        return h
    }

    // MARK: decoding

    @Test func decodesFullTelemetryFromDevstudioList() throws {
        let json = Data(#"""
        {"hosts":[
          {"id":"server","label":"서버 맥","online":true,"latencyMs":0,"loadAvg1m":2.2,"cpuCount":11,"totalMemMb":18432,"freeMemMb":5734,"health":"healthy","codexEnabled":true},
          {"id":"devmac","label":"개발 맥","online":true,"lastSeenAt":"2027-01-01T00:00:00.000Z","latencyMs":38,"activeAgents":2,"uptimeSec":7200,"loadAvg1m":14,"cpuCount":10,"totalMemMb":32768,"freeMemMb":1024}
        ],"models":[],"repos":[],"sessions":[]}
        """#.utf8)
        let hosts = try AXJSON.decoder.decode(DevStudioList.self, from: json).hosts
        #expect(hosts.count == 2)
        #expect(hosts[0].loadAvg1m == 2.2)
        #expect(hosts[0].cpuCount == 11)
        #expect(hosts[0].totalMemMb == 18432)
        #expect(hosts[0].freeMemMb == 5734)
        #expect(hosts[0].telemetryLabel == "부하 2.2/11 · 여유 5.6GB")
        #expect(hosts[1].loadPressure == .high)
        #expect(hosts[1].isLowMemory)
        // existing fields still decode alongside telemetry
        #expect(hosts[1].lastSeenAt != nil)
        #expect(hosts[1].latencyMs == 38)
        #expect(hosts[1].activeAgents == 2)
        #expect(hosts[1].uptimeLabel == "2시간 가동")
    }

    @Test func legacyHostWithoutTelemetryShowsNothing() throws {
        let h = try decodeHost(#""latencyMs":38,"health":"healthy""#)
        #expect(h.loadAvg1m == nil && h.cpuCount == nil && h.totalMemMb == nil && h.freeMemMb == nil)
        #expect(h.loadPressure == nil)
        #expect(!h.isLowMemory)
        #expect(!h.hasResourcePressure)
        #expect(h.telemetryLabel == nil)
        #expect(h.telemetryAlertLabel == nil)
        #expect(h.telemetryDetail == nil)
        #expect(h.latencyLabel == "38ms")
    }

    @Test func malformedTelemetryNeverDropsTheHost() throws {
        let h = try decodeHost(#""latencyMs":38,"loadAvg1m":"NaN","cpuCount":null,"totalMemMb":{"mb":1},"freeMemMb":1e300"#)
        #expect(h.id == "devmac")
        #expect(h.latencyMs == 38)
        #expect(h.loadAvg1m == nil && h.cpuCount == nil && h.totalMemMb == nil && h.freeMemMb == nil)
        #expect(h.telemetryLabel == nil)
    }

    @Test func fractionalMegabytesAreRounded() throws {
        let h = try decodeHost(#""cpuCount":10.0,"totalMemMb":18432.4,"freeMemMb":5733.6"#)
        #expect(h.cpuCount == 10)
        #expect(h.totalMemMb == 18432)
        #expect(h.freeMemMb == 5734)
    }

    @Test func oneBadFieldKeepsTheOthers() throws {
        let h = try decodeHost(#""loadAvg1m":3.14,"cpuCount":"eleven","freeMemMb":4096"#)
        #expect(h.telemetryLabel == "부하 3.1 · 여유 4.0GB")
        #expect(h.loadPressure == nil)
    }

    // MARK: edge cases

    @Test(arguments: [0, -4]) func unusableCpuCountGivesNoRatio(cpus: Int) {
        let h = host(load: 9, cpus: cpus)
        #expect(h.loadPerCore == nil)
        #expect(h.loadPressure == nil)
        #expect(h.loadLabel == "부하 9.0")
    }

    @Test(arguments: [-1.0, .nan, .infinity, -.infinity]) func unusableLoadIsHidden(load: Double) {
        let h = host(load: load, cpus: 8)
        #expect(h.loadPerCore == nil)
        #expect(h.loadPressure == nil)
        #expect(h.loadLabel == nil)
        #expect(h.telemetryLabel == nil)
    }

    @Test func negativeOrImpossibleMemory() {
        #expect(host(total: 18432, free: -1).freeMemLabel == nil)
        #expect(!host(total: 18432, free: -1).isLowMemory)
        // an unusable total still leaves the free figure
        #expect(host(total: -5, free: 5734).freeMemLabel == "여유 5.6GB")
        #expect(host(total: 0, free: 5734).telemetryDetail == "여유 메모리 5.6GB")
        // more free than installed is clamped
        #expect(host(total: 8192, free: 9999).freeMemLabel == "여유 8.0GB")
        // zero is a real (and alarming) reading, not a missing one
        #expect(host(total: 8192, free: 0).freeMemLabel == "여유 0MB")
        #expect(host(total: 8192, free: 0).isLowMemory)
    }

    @Test func offlineHostNeverShowsStaleTelemetry() {
        let h = host(load: 20, cpus: 10, total: 8192, free: 100, online: false)
        #expect(h.telemetryLabel == nil)
        #expect(h.telemetryDetail == nil)
        #expect(h.loadPressure == nil)
        #expect(!h.hasResourcePressure)
    }

    // MARK: pressure

    @Test(arguments: [
        (0.0, DevHostPressure.normal), (7.9, .normal), (8.0, .busy), (11.9, .busy), (12.0, .high), (40.0, .high),
    ]) func loadPressureLevels(load: Double, expected: DevHostPressure) {
        #expect(host(load: load, cpus: 10).loadPressure == expected)
    }

    @Test func lowMemoryStartsBelowTheServerOffloadGuard() {
        #expect(host(free: 2047).isLowMemory)
        #expect(!host(free: 2048).isLowMemory)
    }

    @Test func alertLabelNamesOnlyWhatIsUnderPressure() {
        #expect(host(load: 2, cpus: 10, total: 18432, free: 8192).telemetryAlertLabel == nil)
        #expect(host(load: 9, cpus: 10, total: 18432, free: 8192).telemetryAlertLabel == nil) // busy is not an alert
        #expect(host(load: 14, cpus: 10, total: 18432, free: 8192).telemetryAlertLabel == "부하 14.0/10")
        #expect(host(load: 2, cpus: 10, total: 18432, free: 900).telemetryAlertLabel == "여유 900MB")
        #expect(host(load: 14, cpus: 10, total: 18432, free: 900).telemetryAlertLabel == "부하 14.0/10 · 여유 900MB")
        #expect(host(load: 14, cpus: 10).hasResourcePressure)
        #expect(host(free: 900).hasResourcePressure)
    }

    // MARK: status dot and strip order

    @Test(arguments: [
        (2.0, 8192, DevHostStatusLevel.healthy), // calm
        (9.0, 8192, .healthy), // busy is not pressure
        (12.0, 8192, .warning), (19.9, 8192, .warning),
        (20.0, 8192, .critical),
        (2.0, 2048, .healthy), (2.0, 2047, .warning), (2.0, 1024, .warning),
        (2.0, 1023, .critical), (2.0, 0, .critical),
        (12.0, 900, .critical), // the worse of the two wins
    ]) func statusDotFollowsResourcePressure(load: Double, free: Int, expected: DevHostStatusLevel) {
        #expect(host(load: load, cpus: 10, total: 18432, free: free).statusLevel == expected)
    }

    @Test func statusDotKeepsConnectionHealth() throws {
        #expect(host().statusLevel == .healthy)
        #expect(host(load: 40, cpus: 10, free: 100, online: false).statusLevel == .offline)
        var slow = host(load: 2, cpus: 10)
        slow.latencyMs = 1500
        #expect(slow.statusLevel == .warning)
        // the server's verdict counts even while the latency looks fine
        #expect(try decodeHost(#""latencyMs":3,"health":"degraded""#).statusLevel == .warning)
        // pressure still escalates a slow host
        slow.freeMemMb = 200
        #expect(slow.statusLevel == .critical)
        #expect(try decodeHost(#""health":"offline""#).statusLevel == .offline)
    }

    /// `online: true` with `health: "offline"` contradicts itself: the host counts as offline everywhere.
    @Test func offlineHealthOutranksResourcePressure() throws {
        var gone = try decodeHost(#""health":"offline","loadAvg1m":40,"cpuCount":10,"totalMemMb":18432,"freeMemMb":100"#)
        #expect(gone.online)
        #expect(gone.statusLevel == .offline)
        #expect(!gone.hasResourcePressure)
        #expect(gone.telemetryLabel == nil)
        #expect(gone.telemetryAlertLabel == nil)
        #expect(gone.telemetryDetail == nil)

        gone.id = "gone"; gone.label = "A"
        var warn = host(load: 14, cpus: 10)
        warn.id = "warn"; warn.label = "Z"
        #expect(DevHost.stripOrder([gone, warn], selected: nil).map(\.id) == ["warn", "gone"])
    }

    @Test func stripShowsPressuredHostsBeforeTheOverflowMenu() {
        func named(_ id: String, _ label: String, load: Double = 1, free: Int = 8192, online: Bool = true) -> DevHost {
            var h = host(load: load, cpus: 10, total: 18432, free: free, online: online)
            h.id = id; h.label = label
            return h
        }
        let hosts = [
            named("calm-b", "B"), named("off", "A-off", online: false), named("warn", "Y", load: 14),
            named("calm-a", "A"), named("crit", "Z", free: 300),
        ]
        #expect(DevHost.stripOrder(hosts, selected: nil).map(\.id) == ["crit", "warn", "off", "calm-a", "calm-b"])
        // the active filter always stays visible
        #expect(DevHost.stripOrder(hosts, selected: "calm-b").map(\.id) == ["calm-b", "crit", "warn", "off", "calm-a"])
        #expect(DevHost.stripOrder([], selected: "gone").isEmpty)
    }

    @Test func stripOrderIsStableForHostsWithTheSameLabel() {
        let twins = ["b", "a"].map { DevHost(id: $0, label: "맥", online: true) }
        #expect(DevHost.stripOrder(twins, selected: nil).map(\.id) == ["a", "b"])
        #expect(DevHost.stripOrder(twins.reversed(), selected: nil).map(\.id) == ["a", "b"])
    }

    // MARK: labels

    @Test func telemetryLabelWithPartialData() {
        #expect(host(load: 2.24, cpus: 11).telemetryLabel == "부하 2.2/11")
        #expect(host(free: 5734).telemetryLabel == "여유 5.6GB")
        #expect(host(cpus: 11, total: 18432).telemetryLabel == nil)
    }

    @Test func telemetryDetailSpellsOutStateForVoiceOverAndTooltips() {
        #expect(host(load: 2.2, cpus: 11, total: 18432, free: 5734).telemetryDetail
            == "CPU 부하 2.2 (코어 11개) · 여유 메모리 5.6GB / 전체 18GB")
        #expect(host(load: 9, cpus: 10).telemetryDetail == "CPU 부하 9.0 (코어 10개), 바쁨")
        #expect(host(load: 14, cpus: 10, total: 8192, free: 900).telemetryDetail
            == "CPU 부하 14.0 (코어 10개), 높음 · 여유 메모리 900MB / 전체 8GB, 부족")
    }

    @Test func chipAccessibilityLabelSaysWhatTheDotColorShows() throws {
        #expect(host().chipAccessibilityLabel == "개발 맥, 정상")
        #expect(host(load: 2.2, cpus: 11, total: 18432, free: 5734).chipAccessibilityLabel
            == "개발 맥, 정상, CPU 부하 2.2 (코어 11개) · 여유 메모리 5.6GB / 전체 18GB")
        #expect(host(load: 14, cpus: 10).chipAccessibilityLabel == "개발 맥, 주의, CPU 부하 14.0 (코어 10개), 높음")
        #expect(host(free: 900).chipAccessibilityLabel == "개발 맥, 위험, 여유 메모리 900MB, 부족")
        // offline hosts drop their stale readings
        #expect(host(load: 40, cpus: 10, free: 100, online: false).chipAccessibilityLabel == "개발 맥, 연결 끊김")
        #expect(try decodeHost(#""health":"offline","loadAvg1m":40,"cpuCount":10"#).chipAccessibilityLabel == "개발 맥, 연결 끊김")
    }

    // MARK: offload attribution

    @Test func decodesOffloadedTo() throws {
        let json = Data(#"""
        {"runId":"run-1","objective":"o","status":"running","total":3,"done":0,"active":3,"failed":0,"blocked":0,"tasks":[
          {"id":"t1","title":"A","status":"dispatched","offloadedTo":"  ax-server\n"},
          {"id":"t2","title":"B","status":"dispatched"},
          {"id":"t3","title":"C","status":"dispatched","offloadedTo":42}
        ]}
        """#.utf8)
        let tasks = try AXJSON.decoder.decode(DevOrchestrationSummary.self, from: json).tasks
        #expect(tasks.count == 3)
        #expect(tasks[0].offloadedHostId == "ax-server")
        #expect(tasks[1].offloadedTo == nil && tasks[1].offloadedHostId == nil)
        #expect(tasks[2].offloadedTo == nil)
        #expect(tasks[2].title == "C")
        let copy = try AXJSON.decoder.decode(DevOrchestrationTask.self, from: JSONEncoder().encode(tasks[0]))
        #expect(copy == tasks[0])
    }

    @Test func blankOffloadedToMeansLocal() {
        for raw in ["", "  ", "\n\t"] {
            let t = DevOrchestrationTask(id: "t", title: "T", status: "ready", offloadedTo: raw)
            #expect(t.offloadedHostId == nil)
        }
        #expect(DevOrchestrationTask(id: "t", title: "T", status: "ready").offloadedTo == nil)
    }
}
