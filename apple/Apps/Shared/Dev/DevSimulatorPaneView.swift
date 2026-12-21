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
    @Environment(DevStore.self) private var dev
    @Environment(\.openFile) private var openFile
    var sessionId: String
    var onAttachToChat: (() -> Void)? = nil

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
    @State private var consecutiveFailures = 0
    @State private var paneWidth: CGFloat = 420

    private var isNarrow: Bool { paneWidth < 390 }
    private var isVeryNarrow: Bool { paneWidth < 360 }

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
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { _, w in
            if w > 0 { paneWidth = w }
        }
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
                        .truncationMode(.middle)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8).padding(.vertical, 5)
                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            #if os(macOS)
            .menuIndicator(.hidden)
            #endif
            .frame(minWidth: 96, alignment: .leading)
            .disabled(loadingDevices)
            .help(activeDevice.map { $0.shortRuntime.isEmpty ? $0.name : "\($0.name) (\($0.shortRuntime))" } ?? "시뮬레이터 기기 선택")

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
                    Text(booting ? "부팅 중…" : (isActiveBooted ? (isNarrow ? "열기" : "Simulator 열기") : "부팅"))
                }
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 8).padding(.vertical, 5)
            }
            .buttonStyle(.glass)
            .controlSize(.small)
            .fixedSize()
            .disabled(booting || !available || store.client == nil)
            .help("선택한 시뮬레이터를 부팅하고 Simulator.app을 열어요")

            Toggle(isOn: $autoRefresh) {
                if isVeryNarrow {
                    Image(systemName: autoRefresh ? "livephoto" : "livephoto.slash")
                        .font(.caption.weight(.semibold))
                } else {
                    Label("자동", systemImage: autoRefresh ? "livephoto" : "livephoto.slash")
                        .font(.caption.weight(.semibold))
                }
            }
            .toggleStyle(.button)
            .controlSize(.small)
            .fixedSize()
            .tint(autoRefresh ? .green : .secondary)
            .accessibilityLabel("2초마다 자동 새로고침")
            .help("2초마다 화면 자동 새로고침")

            Button {
                Task { await refreshNow() }
            } label: {
                Group {
                    if refreshingShot || loadingDevices {
                        ProgressView().controlSize(.mini).frame(width: 14, height: 14)
                    } else {
                        Image(systemName: "arrow.clockwise").font(.caption.weight(.semibold))
                    }
                }
                .frame(width: 24, height: 24)
                .contentShape(.rect)
            }
            .buttonStyle(.borderless)
            .fixedSize()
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
            TextField("딥링크 또는 URL (예: myapp://, https://…)", text: $urlInput)
                .textFieldStyle(.plain)
                .font(.caption.monospaced())
                .autocorrectionDisabled()
                .onSubmit { Task { await openURLInSimulator() } }
            if !urlInput.isEmpty {
                Button { urlInput = "" } label: {
                    Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("입력 지우기")
            }
            Button {
                Task { await openURLInSimulator() }
            } label: {
                if openingURL {
                    ProgressView().controlSize(.mini)
                } else {
                    Text(isVeryNarrow ? "열기" : "URL 열기").font(.caption2.weight(.semibold))
                }
            }
            .buttonStyle(.glass)
            .controlSize(.mini)
            .fixedSize()
            .disabled(openingURL || urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !isActiveBooted)
            .help(isActiveBooted ? "시뮬레이터에서 입력한 URL 열기" : "시뮬레이터를 먼저 부팅해 주세요")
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
                        HStack(spacing: 6) {
                            if booting {
                                ProgressView().controlSize(.small)
                            } else {
                                Image(systemName: "play.fill")
                            }
                            Text(booting ? "부팅 중…" : "시뮬레이터 부팅 & 열기")
                        }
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
                HStack(spacing: 6) {
                    if isErr {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.caption2)
                            .foregroundStyle(.orange)
                    }
                    Text(banner)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(isErr ? .primary : .secondary)
                        .lineLimit(2)
                    if isErr {
                        Button {
                            withAnimation(.snappy) { errorMessage = nil }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(.secondary)
                                .frame(width: 18, height: 18)
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("오류 닫기")
                    }
                }
                .padding(.horizontal, 12).padding(.vertical, 6)
                .glassEffect(.regular, in: .capsule)
                .padding(.horizontal, 12)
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
                        .overlay(
                            RoundedRectangle(cornerRadius: cornerRadius - 5, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.08), lineWidth: 0.75)
                        )
                        .padding(7)
                        .background(
                            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                                .fill(Color.black.opacity(0.92))
                                .shadow(color: .black.opacity(0.26), radius: 14, y: 6)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.22), lineWidth: 1.2)
                        )
                        .frame(
                            maxWidth: max(140, geo.size.width - 32),
                            maxHeight: max(160, geo.size.height - 48)
                        )
                }
                .buttonStyle(.plain)
                .desktopHoverLift(cornerRadius: cornerRadius)
                .help("클릭해서 시뮬레이터 스크린샷 크게 보기")

                HStack(spacing: 6) {
                    if let d = activeDevice {
                        Text(d.shortRuntime.isEmpty ? d.name : "\(d.name) · \(d.shortRuntime)")
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    if let ts = lastCapturedAt {
                        Text("· \(ts.formatted(date: .omitted, time: .standard))")
                            .monospacedDigit()
                            .fixedSize()
                    }
                }
                .font(.caption2)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 12)

                HStack(spacing: 8) {
                    Button {
                        attachScreenshotToChat()
                    } label: {
                        Label("채팅에 첨부", systemImage: "text.insert")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.glassProminent)
                    .controlSize(.small)
                    .disabled(screenshotPNG == nil)
                    .help("현재 시뮬레이터 화면을 채팅 입력창에 첨부해요")

                    Button {
                        copyScreenshotToClipboard(image)
                    } label: {
                        Label("복사", systemImage: "doc.on.doc")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                    .help("현재 시뮬레이터 스크린샷을 클립보드에 복사해요")
                }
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
            let decoded = await Task.detached(priority: .userInitiated) {
                PlatformImage(data: data)
            }.value
            if let img = decoded {
                screenshotImage = img
                screenshotPNG = data
                lastCapturedAt = .now
                consecutiveFailures = 0
                errorMessage = nil
            } else if !silent {
                errorMessage = "캡처 이미지를 읽지 못했어요."
            }
        } catch {
            consecutiveFailures += 1
            if consecutiveFailures >= 3 {
                consecutiveFailures = 0
                await loadDevices(captureIfBooted: false)
                if !isActiveBooted {
                    screenshotImage = nil
                    screenshotPNG = nil
                    flashStatus("시뮬레이터가 종료됐어요.")
                    return
                }
            }
            if !silent {
                errorMessage = "화면을 캡처하지 못했어요."
            }
        }
    }

    private func attachScreenshotToChat() {
        guard let png = screenshotPNG else { return }
        let name = (activeDevice?.name ?? "simulator")
            .replacingOccurrences(of: " ", with: "-")
            .lowercased()
        let caption = "[iOS 시뮬레이터 캡처 · \(activeDevice?.name ?? "Simulator")]"
        dev.injectIntoComposer(
            sessionId,
            text: caption,
            attachmentData: png,
            attachmentName: "\(name).png",
            attachmentContentType: "image/png"
        )
        Haptics.tap()
        onAttachToChat?()
        store.toast = "시뮬레이터 화면을 채팅 입력창에 첨부했어요."
    }

    private func copyScreenshotToClipboard(_ image: PlatformImage) {
        #if os(macOS)
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.writeObjects([image])
        #else
        UIPasteboard.general.image = image
        #endif
        Haptics.tap()
        flashStatus("스크린샷을 복사했어요.")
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
