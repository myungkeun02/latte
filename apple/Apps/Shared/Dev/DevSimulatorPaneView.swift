import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Daemon Simulator API Models

private struct SimulatorDevice: Decodable, Sendable, Hashable, Identifiable {
    var udid: String
    var name: String
    var runtime: String?
    var state: String?

    var id: String { udid }
    var isBooted: Bool { state?.lowercased() == "booted" }
    var isIPad: Bool { name.localizedCaseInsensitiveContains("ipad") }

    var shortRuntime: String {
        guard let runtime, !runtime.isEmpty else { return "" }
        // e.g. "com.apple.CoreSimulator.SimRuntime.iOS-26-1" -> "iOS 26.1"
        if let range = runtime.range(of: "SimRuntime.") {
            let suffix = String(runtime[range.upperBound...])
            let parts = suffix.split(separator: "-")
            if parts.count >= 2 {
                return "\(parts[0]) \(parts.dropFirst().joined(separator: "."))"
            }
            return suffix
        }
        return runtime
    }
}

private struct SimulatorDevicesPayload: Decodable, Sendable {
    var available: Bool
    var devices: [SimulatorDevice]
    var booted: SimulatorDevice?

    enum CodingKeys: String, CodingKey { case available, devices, booted }

    init(available: Bool = false, devices: [SimulatorDevice] = [], booted: SimulatorDevice? = nil) {
        self.available = available
        self.devices = devices
        self.booted = booted
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        available = (try? c.decodeIfPresent(Bool.self, forKey: .available)) ?? false
        devices = (try? c.decodeIfPresent([SimulatorDevice].self, forKey: .devices)) ?? []
        booted = try? c.decodeIfPresent(SimulatorDevice.self, forKey: .booted)
    }
}

private struct SimulatorDevicesEnvelope: Decodable, Sendable {
    var ok: Bool?
    var data: SimulatorDevicesPayload?
    var available: Bool?
    var devices: [SimulatorDevice]?
    var booted: SimulatorDevice?

    var payload: SimulatorDevicesPayload {
        if let data { return data }
        return SimulatorDevicesPayload(
            available: available ?? false,
            devices: devices ?? [],
            booted: booted
        )
    }
}

// MARK: - Right-Side iOS Simulator Live Pane

/// Live iOS Simulator mirror pane sitting alongside Browser Preview, Terminal, and Diff.
/// Talks to daemon endpoints `/m/v1/app/simulator/{devices,boot,screenshot,open-url}`.
struct DevSimulatorPaneView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openFile) private var openFile
    var sessionId: String

    @State private var available = true
    @State private var devices: [SimulatorDevice] = []
    @State private var bootedDevice: SimulatorDevice?
    @State private var selectedUDID: String?
    @State private var screenshotImage: PlatformImage?
    @State private var screenshotPNG: Data?
    @State private var lastCapturedAt: Date?
    @State private var loadingDevices = false
    @State private var booting = false
    @State private var refreshingShot = false
    @State private var openingURL = false
    @State private var autoRefresh = true
    @State private var urlInput = ""
    @State private var statusMessage: String?
    @State private var errorMessage: String?

    private var activeDevice: SimulatorDevice? {
        if let selectedUDID, let match = devices.first(where: { $0.udid == selectedUDID }) {
            return match
        }
        return bootedDevice ?? devices.first(where: \.isBooted) ?? devices.first
    }

    private var isActiveBooted: Bool {
        if let active = activeDevice {
            return active.isBooted || bootedDevice?.udid == active.udid
        }
        return bootedDevice != nil
    }

    var body: some View {
        VStack(spacing: 0) {
            toolbar
            Divider()
            urlBar
            Divider().opacity(0.6)
            contentArea
        }
        .background(.background)
        .task(id: sessionId) {
            await loadDevices(captureIfBooted: true)
        }
        .task(id: "\(autoRefresh)-\(activeDevice?.udid ?? "none")-\(isActiveBooted)") {
            guard autoRefresh, isActiveBooted else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled else { return }
                await fetchScreenshot(silent: true)
            }
        }
    }

    // MARK: Toolbar

    private var toolbar: some View {
        HStack(spacing: 6) {
            Menu {
                if devices.isEmpty {
                    Text("사용 가능한 시뮬레이터 없음")
                } else {
                    ForEach(devices) { d in
                        Button {
                            selectedUDID = d.udid
                            if d.isBooted {
                                Task { await fetchScreenshot(silent: false) }
                            } else {
                                screenshotImage = nil
                                screenshotPNG = nil
                            }
                        } label: {
                            let label = d.shortRuntime.isEmpty ? d.name : "\(d.name) (\(d.shortRuntime))"
                            Label(d.isBooted ? "\(label) · 실행 중" : label,
                                  systemImage: d.udid == activeDevice?.udid ? "checkmark" : (d.isIPad ? "ipad" : "iphone"))
                        }
                    }
                }
                Divider()
                Button("기기 목록 새로고침", systemImage: "arrow.clockwise") {
                    Task { await loadDevices(captureIfBooted: true) }
                }
            } label: {
                HStack(spacing: 5) {
                    Circle()
                        .fill(isActiveBooted ? Color.green : Color.secondary.opacity(0.4))
                        .frame(width: 7, height: 7)
                    Text(activeDevice?.name ?? "시뮬레이터 선택")
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8).padding(.vertical, 5)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            #if os(macOS)
            .menuIndicator(.hidden)
            #endif
            .disabled(loadingDevices)

            Spacer(minLength: 4)

            Button {
                Task { await bootSimulator() }
            } label: {
                HStack(spacing: 4) {
                    if booting {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: isActiveBooted ? "macwindow" : "play.fill")
                    }
                    Text(isActiveBooted ? "Simulator 열기" : "부팅")
                }
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 8).padding(.vertical, 5)
            }
            .buttonStyle(.glass)
            .controlSize(.small)
            .disabled(booting || !available || store.client == nil)
            .help("선택한 시뮬레이터를 부팅하고 Simulator.app을 열어요")

            Toggle(isOn: $autoRefresh) {
                Label("자동", systemImage: autoRefresh ? "livephoto" : "livephoto.slash")
                    .font(.caption.weight(.semibold))
            }
            .toggleStyle(.button)
            .controlSize(.small)
            .tint(autoRefresh ? .green : .secondary)
            .help("2초마다 화면 자동 새로고침")

            Button {
                Task { await refreshNow() }
            } label: {
                if refreshingShot || loadingDevices {
                    ProgressView().controlSize(.mini).frame(width: 14, height: 14)
                } else {
                    Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold))
                }
            }
            .buttonStyle(.borderless)
            .disabled(refreshingShot || loadingDevices)
            .help("지금 새로고침")
            .accessibilityLabel("새로고침")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(.bar)
    }

    // MARK: URL Bar

    private var urlBar: some View {
        HStack(spacing: 6) {
            Image(systemName: "link")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("URL 또는 딥링크 열기 (예: axstudio://dev, https://...)", text: $urlInput)
                .textFieldStyle(.plain)
                .font(.caption.monospaced())
                .autocorrectionDisabled()
                .onSubmit { Task { await openURLInSimulator() } }
            if !urlInput.isEmpty {
                Button { urlInput = "" } label: {
                    Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
            Button {
                Task { await openURLInSimulator() }
            } label: {
                if openingURL {
                    ProgressView().controlSize(.mini)
                } else {
                    Text("URL 열기").font(.caption2.weight(.semibold))
                }
            }
            .buttonStyle(.glass)
            .controlSize(.mini)
            .disabled(openingURL || urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !isActiveBooted)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Color.primary.opacity(0.025))
    }

    // MARK: Content

    @ViewBuilder
    private var contentArea: some View {
        ZStack {
            if store.client == nil {
                emptyState(
                    symbol: "wifi.slash",
                    title: "서버에 연결되어 있지 않아요",
                    detail: "데몬에 연결되면 맥의 iOS 시뮬레이터 화면을 여기서 바로 볼 수 있어요."
                )
            } else if !available {
                emptyState(
                    symbol: "iphone.slash",
                    title: "Xcode 시뮬레이터를 사용할 수 없어요",
                    detail: "연결된 맥에 Xcode와 iOS Simulator 런타임이 설치되어 있는지 확인해 주세요."
                )
            } else if let screenshotImage {
                liveDeviceCanvas(screenshotImage)
            } else if !isActiveBooted {
                VStack(spacing: 14) {
                    Image(systemName: "iphone.gen3")
                        .font(.system(size: 40, weight: .light))
                        .foregroundStyle(.secondary)
                    VStack(spacing: 4) {
                        Text("부팅된 시뮬레이터가 없어요")
                            .font(.headline)
                        Text("아래 버튼을 눌러 \(activeDevice?.name ?? "iPhone 시뮬레이터")를 부팅하면 실시간 화면이 표시돼요.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    Button {
                        Task { await bootSimulator() }
                    } label: {
                        Label(booting ? "부팅 중…" : "시뮬레이터 부팅 & 열기", systemImage: "play.fill")
                    }
                    .buttonStyle(.glassProminent)
                    .disabled(booting)
                }
                .padding(24)
                .frame(maxWidth: 340)
            } else if loadingDevices || refreshingShot {
                ProgressView("시뮬레이터 화면 캡처 중…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                VStack(spacing: 12) {
                    Image(systemName: "iphone.gen3")
                        .font(.system(size: 36, weight: .light))
                        .foregroundStyle(.secondary)
                    Text(errorMessage ?? "화면을 아직 가져오지 못했어요")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                    Button("다시 캡처") {
                        Task { await fetchScreenshot(silent: false) }
                    }
                    .buttonStyle(.glass)
                }
                .padding(24)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .overlay(alignment: .bottom) {
            if let banner = statusMessage ?? errorMessage {
                let isErr = statusMessage == nil && errorMessage != nil
                Text(banner)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(isErr ? .orange : .secondary)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 10)
                    .transition(.opacity)
            }
        }
        .animation(.snappy, value: statusMessage)
        .animation(.snappy, value: errorMessage)
    }

    private func liveDeviceCanvas(_ image: PlatformImage) -> some View {
        let isPad = activeDevice?.isIPad == true
        let cornerRadius: CGFloat = isPad ? 22 : 34
        return GeometryReader { geo in
            VStack(spacing: 8) {
                Spacer(minLength: 4)
                Button {
                    if let png = screenshotPNG {
                        let name = "\(activeDevice?.name ?? "Simulator").png"
                        openFile(.single(FileDescriptor(id: "sim-\(Date.now.timeIntervalSince1970)", name: name, contentType: "image/png", source: .data(png), kindOverride: .image)))
                    }
                } label: {
                    Image(platformImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .clipShape(RoundedRectangle(cornerRadius: cornerRadius - 5, style: .continuous))
                        .padding(7)
                        .background(
                            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                                .fill(Color.black.opacity(0.9))
                                .shadow(color: .black.opacity(0.24), radius: 14, y: 6)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.18), lineWidth: 1.2)
                        )
                        .frame(
                            maxWidth: max(180, geo.size.width - 36),
                            maxHeight: max(220, geo.size.height - 52)
                        )
                }
                .buttonStyle(.plain)
                .help("클릭해서 시뮬레이터 스크린샷 크게 보기")

                HStack(spacing: 6) {
                    if let d = activeDevice {
                        Text(d.shortRuntime.isEmpty ? d.name : "\(d.name) · \(d.shortRuntime)")
                    }
                    if let ts = lastCapturedAt {
                        Text("· \(ts.formatted(date: .omitted, time: .standard))")
                            .monospacedDigit()
                    }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
                Spacer(minLength: 4)
            }
            .frame(width: geo.size.width, height: geo.size.height)
        }
    }

    private func emptyState(symbol: String, title: String, detail: String) -> some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            Text(detail)
        } actions: {
            Button("다시 확인") {
                Task { await loadDevices(captureIfBooted: true) }
            }
            .buttonStyle(.glass)
        }
    }

    // MARK: Networking

    @MainActor
    private func loadDevices(captureIfBooted: Bool) async {
        guard let client = store.client else { return }
        loadingDevices = true
        defer { loadingDevices = false }
        do {
            let env: SimulatorDevicesEnvelope = try await client.get("simulator/devices")
            let p = env.payload
            available = p.available
            bootedDevice = p.booted
            devices = p.devices.sorted { a, b in
                if a.isBooted != b.isBooted { return a.isBooted }
                return a.name < b.name
            }
            if selectedUDID == nil || !devices.contains(where: { $0.udid == selectedUDID }) {
                selectedUDID = p.booted?.udid ?? devices.first(where: \.isBooted)?.udid ?? devices.first?.udid
            }
            errorMessage = nil
            if captureIfBooted, isActiveBooted {
                await fetchScreenshot(silent: true)
            }
        } catch {
            errorMessage = "시뮬레이터 상태를 확인하지 못했어요."
        }
    }

    @MainActor
    private func bootSimulator() async {
        guard let client = store.client else { return }
        booting = true
        errorMessage = nil
        defer { booting = false }
        do {
            var body: [String: JSONValue] = ["openApp": .bool(true)]
            if let udid = activeDevice?.udid { body["udid"] = .string(udid) }
            let _: JSONValue = try await client.post("simulator/boot", json: body)
            flashStatus("시뮬레이터를 부팅하고 있어요…")
            try? await Task.sleep(for: .seconds(1.5))
            await loadDevices(captureIfBooted: true)
        } catch {
            errorMessage = "시뮬레이터를 부팅하지 못했어요: \(error.localizedDescription)"
        }
    }

    @MainActor
    private func refreshNow() async {
        await loadDevices(captureIfBooted: false)
        if isActiveBooted {
            await fetchScreenshot(silent: false)
        }
    }

    @MainActor
    private func fetchScreenshot(silent: Bool) async {
        guard let client = store.client, !refreshingShot else { return }
        refreshingShot = true
        defer { refreshingShot = false }
        do {
            var query: [String: String] = [:]
            if let udid = activeDevice?.udid { query["udid"] = udid }
            let req = client.request(client.url("simulator/screenshot", query: query))
            let (data, response) = try await client.urlSession.data(for: req)
            try client.validateResponse(response, data: data)
            if let img = PlatformImage(data: data) {
                screenshotImage = img
                screenshotPNG = data
                lastCapturedAt = .now
                errorMessage = nil
            } else if !silent {
                errorMessage = "캡처 이미지를 읽지 못했어요."
            }
        } catch {
            if !silent {
                errorMessage = "화면을 캡처하지 못했어요."
            }
        }
    }

    @MainActor
    private func openURLInSimulator() async {
        let trimmed = urlInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let client = store.client else { return }
        openingURL = true
        defer { openingURL = false }
        do {
            var body: [String: JSONValue] = ["url": .string(trimmed)]
            if let udid = activeDevice?.udid { body["udid"] = .string(udid) }
            let _: JSONValue = try await client.post("simulator/open-url", json: body)
            flashStatus("시뮬레이터에서 URL을 열었어요.")
            try? await Task.sleep(for: .milliseconds(700))
            await fetchScreenshot(silent: true)
        } catch {
            errorMessage = "URL을 열지 못했어요."
        }
    }

    @MainActor
    private func flashStatus(_ text: String) {
        statusMessage = text
        Task {
            try? await Task.sleep(for: .seconds(2.2))
            if statusMessage == text { statusMessage = nil }
        }
    }
}
