import SwiftUI
import StudioCore

/// Onboarding / pairing screen: scan a QR code, paste an `axstudio://pair` link, or enter a
/// Cloud Relay / Tailscale URL (`https://<host>.tail*.ts.net` or `http://100.x.y.z:47620`) manually.
struct PairView: View {
    private enum InputMode: String, CaseIterable, Identifiable {
        case qrLink, manual
        var id: String { rawValue }
        var label: String {
            switch self {
            case .qrLink: "QR · 페어링 링크"
            case .manual: "직접 주소 입력"
            }
        }
    }

    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var inputMode: InputMode = .qrLink
    @State private var link = ""
    @State private var manualServerURL = ""
    @State private var manualNonce = ""
    @State private var code = ""
    @State private var busy = false
    @State private var error: String?
    @State private var scanning = false
    var initial: PairLink?

    private var normalizedManualURL: URL? {
        let trimmed = manualServerURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let withScheme: String
        if trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") {
            withScheme = trimmed
        } else if trimmed.hasPrefix("100.") || trimmed.hasPrefix("127.") || trimmed.hasPrefix("192.168.") || trimmed.hasPrefix("10.") {
            withScheme = "http://\(trimmed)"
        } else {
            withScheme = "https://\(trimmed)"
        }
        guard let url = URL(string: withScheme), let host = url.host(), !host.isEmpty else { return nil }
        return url
    }

    var parsed: PairLink? {
        switch inputMode {
        case .qrLink:
            return PairLink(string: link)
        case .manual:
            if let direct = PairLink(string: manualServerURL) { return direct }
            guard let url = normalizedManualURL else { return nil }
            let n = manualNonce.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !n.isEmpty else { return nil }
            let cleanCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
            return PairLink(baseURL: url, nonce: n, code: cleanCode.isEmpty ? nil : cleanCode)
        }
    }

    private var detectedURL: URL? {
        parsed?.baseURL ?? (inputMode == .manual ? normalizedManualURL : nil)
    }

    private var cleanCode: String {
        code.filter(\.isNumber)
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                VStack(spacing: 12) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 24, style: .continuous)
                            .fill(Color.accentColor.opacity(0.16))
                            .overlay(
                                RoundedRectangle(cornerRadius: 24, style: .continuous)
                                    .strokeBorder(Color.accentColor.opacity(0.28), lineWidth: 1)
                            )
                        Image(systemName: "terminal.fill")
                            .font(.system(size: 40, weight: .semibold))
                            .foregroundStyle(.tint)
                    }
                    .frame(width: 92, height: 92)
                    .glassEffect(.regular, in: .rect(cornerRadius: 24))

                    Text("Latte에 연결").font(.largeTitle.bold())
                    Text("맥의 QR 코드나 `axstudio://pair` 링크로 연결하세요.\nCloud Relay(어디서나)와 Tailscale(직접 연결)을 모두 지원해요.")
                        .font(.callout)
                        .multilineTextAlignment(.center)
                        .foregroundStyle(.secondary)
                }
                .padding(.top, 28)

                Picker("입력 방식", selection: $inputMode) {
                    ForEach(InputMode.allCases) { m in
                        Text(m.label).tag(m)
                    }
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .frame(maxWidth: 340)

                GlassEffectContainer(spacing: 12) {
                    VStack(spacing: 12) {
                        if inputMode == .qrLink {
                            HStack(spacing: 10) {
                                Image(systemName: "link").foregroundStyle(.secondary)
                                TextField("axstudio://pair?u=…", text: $link, axis: .vertical)
                                    .textFieldStyle(.plain)
                                    .lineLimit(1...3)
                                    .autocorrectionDisabled()
                                    #if os(iOS)
                                    .textInputAutocapitalization(.never)
                                    .keyboardType(.URL)
                                    #endif
                                if !link.isEmpty {
                                    Button { link = "" } label: {
                                        Image(systemName: "xmark.circle.fill")
                                            .foregroundStyle(.secondary)
                                            .frame(width: 22, height: 22)
                                            .contentShape(.rect)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel("페어링 링크 지우기")
                                }
                                #if os(iOS)
                                Button { scanning = true } label: {
                                    Image(systemName: "qrcode.viewfinder").font(.title3)
                                }
                                .buttonStyle(.glass)
                                .accessibilityLabel("QR 코드 스캔")
                                #endif
                            }
                            .padding(14)
                            .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))
                        } else {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 10) {
                                    Image(systemName: "globe").foregroundStyle(.secondary)
                                    TextField("https://my-mac.tail1234.ts.net 또는 100.x.y.z:47620 / Relay URL", text: $manualServerURL)
                                        .textFieldStyle(.plain)
                                        .font(.callout.monospaced())
                                        .autocorrectionDisabled()
                                        #if os(iOS)
                                        .textInputAutocapitalization(.never)
                                        .keyboardType(.URL)
                                        #endif
                                    if !manualServerURL.isEmpty {
                                        Button { manualServerURL = "" } label: {
                                            Image(systemName: "xmark.circle.fill")
                                                .foregroundStyle(.secondary)
                                                .frame(width: 22, height: 22)
                                                .contentShape(.rect)
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel("서버 주소 지우기")
                                    }
                                }
                                .padding(14)
                                .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))

                                HStack(spacing: 10) {
                                    Image(systemName: "key.horizontal").foregroundStyle(.secondary)
                                    TextField("페어링 Nonce (링크의 n= 값)", text: $manualNonce)
                                        .textFieldStyle(.plain)
                                        .font(.callout.monospaced())
                                        .autocorrectionDisabled()
                                        #if os(iOS)
                                        .textInputAutocapitalization(.never)
                                        #endif
                                }
                                .padding(14)
                                .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))

                                Text("예: Cloud Relay (`https://<id>.relay…`), Tailscale Serve (`https://<host>.tail*.ts.net`), 또는 Tailscale IP (`http://100.x.y.z:47620`)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 4)
                            }
                        }

                        HStack(spacing: 10) {
                            Image(systemName: "number").foregroundStyle(.secondary)
                            TextField("6자리 코드", text: $code)
                                .textFieldStyle(.plain)
                                .font(.title3.monospacedDigit())
                                #if os(iOS)
                                .keyboardType(.numberPad)
                                .textContentType(.oneTimeCode)
                                #endif
                                .onSubmit {
                                    if parsed != nil && cleanCode.count >= 6 && !busy {
                                        Task { await pair() }
                                    }
                                }
                        }
                        .padding(14)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))
                    }
                }

                if let url = detectedURL {
                    let mode = PairLink.classifyURL(url)
                    HStack(spacing: 8) {
                        Pill(
                            text: mode == .tailscale ? "Tailscale 직접 연결" : "Cloud Relay 연결",
                            symbol: mode.symbol,
                            tint: mode == .tailscale ? .indigo : .blue
                        )
                        Text(url.absoluteString)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 4)
                }

                if let error {
                    Label(error, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                        .font(.callout)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }

                Button {
                    Task { await pair() }
                } label: {
                    HStack(spacing: 8) {
                        if busy { ProgressView().controlSize(.small) }
                        Text(busy ? "연결하는 중" : "연결하기").font(.headline)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glassProminent)
                .controlSize(.large)
                .disabled(parsed == nil || cleanCode.count < 6 || busy)

                #if DEBUG
                Button("개발용 가짜 서버(47790)") {
                    inputMode = .qrLink
                    link = "axstudio://pair?u=http%3A%2F%2F127.0.0.1%3A47790&n=dev&c=123456"
                    code = "123456"
                }
                .font(.footnote).buttonStyle(.borderless)
                #endif
            }
            .padding(24)
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
        }
        .task(id: initial?.nonce) {
            guard let initial else { return }
            inputMode = .qrLink
            let enc = { (v: String) in v.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
            var l = "axstudio://pair?u=\(enc(initial.baseURL.absoluteString))&n=\(initial.nonce)"
            if let ci = initial.accessClientId, let cs = initial.accessClientSecret { l += "&ci=\(enc(ci))&cs=\(enc(cs))" }
            link = l
            if let c = initial.code {
                code = c
                await pair() // a link that carries its code pairs at once
            }
        }
        .onChange(of: link) { _, v in
            if let p = PairLink(string: v) {
                if let c = p.code, code.isEmpty { code = c }
                manualServerURL = p.baseURL.absoluteString
                manualNonce = p.nonce
            }
        }
        .onChange(of: manualServerURL) { _, v in
            if let p = PairLink(string: v) {
                manualServerURL = p.baseURL.absoluteString
                manualNonce = p.nonce
                if let c = p.code, code.isEmpty { code = c }
            }
        }
        #if os(iOS)
        .sheet(isPresented: $scanning) {
            QRScannerSheet { value in
                inputMode = .qrLink
                link = value
                scanning = false
            }
        }
        #endif
    }

    func pair() async {
        guard let p = parsed else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            try await store.pair(link: p, code: cleanCode)
            router.showPairing = false
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
