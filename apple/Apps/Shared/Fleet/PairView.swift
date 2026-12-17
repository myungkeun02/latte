import SwiftUI
import StudioCore

/// First run: paste the `axstudio://pair` link (or scan its QR on iPhone) and enter the 6-digit code.
struct PairView: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    @State private var code = ""
    @State private var busy = false
    @State private var error: String?
    @State private var scanning = false
    var initial: PairLink?

    var parsed: PairLink? { PairLink(string: link) }

    var body: some View {
        ScrollView {
            VStack(spacing: 28) {
                VStack(spacing: 14) {
                    Text("AX").font(.system(size: 54, weight: .black, design: .rounded))
                        .frame(width: 112, height: 112)
                        .foregroundStyle(.white)
                        .background(RoundedRectangle(cornerRadius: 28, style: .continuous).fill(.black.gradient))
                        .glassEffect(.regular, in: .rect(cornerRadius: 28))
                    Text("AX DevStudio에 연결").font(.largeTitle.bold())
                    Text("서버 맥에서 `ax app pair`를 실행하면 나오는 링크나 QR로 연결해요. 같은 tailnet에 있어야 해요.")
                        .multilineTextAlignment(.center).foregroundStyle(.secondary)
                }
                .padding(.top, 40)

                GlassEffectContainer(spacing: 14) {
                    VStack(spacing: 14) {
                        HStack {
                            Image(systemName: "link").foregroundStyle(.secondary)
                            TextField("axstudio://pair?u=…", text: $link, axis: .vertical)
                                .lineLimit(1...3)
                                .autocorrectionDisabled()
                                #if os(iOS)
                                .textInputAutocapitalization(.never)
                                .keyboardType(.URL)
                                #endif
                            #if os(iOS)
                            Button { scanning = true } label: { Image(systemName: "qrcode.viewfinder").font(.title3) }
                                .buttonStyle(.glass)
                            #endif
                        }
                        .padding(14)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))

                        HStack {
                            Image(systemName: "number").foregroundStyle(.secondary)
                            TextField("6자리 코드", text: $code)
                                .font(.title3.monospacedDigit())
                                #if os(iOS)
                                .keyboardType(.numberPad)
                                .textContentType(.oneTimeCode)
                                #endif
                        }
                        .padding(14)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 18))
                    }
                }

                if let error {
                    Label(error, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.orange).font(.callout)
                }

                Button {
                    Task { await pair() }
                } label: {
                    HStack {
                        if busy { ProgressView() }
                        Text(busy ? "연결하는 중" : "연결하기").font(.headline)
                    }
                    .frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glassProminent)
                .controlSize(.large)
                .disabled(parsed == nil || code.count < 6 || busy)

                #if DEBUG
                Button("개발용 가짜 서버(47790)") {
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
            let enc = { (v: String) in v.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
            var l = "axstudio://pair?u=\(enc(initial.baseURL.absoluteString))&n=\(initial.nonce)"
            if let ci = initial.accessClientId, let cs = initial.accessClientSecret { l += "&ci=\(enc(ci))&cs=\(enc(cs))" }
            link = l
            if let c = initial.code {
                code = c
                await pair() // a link that carries its code pairs at once
            }
        }
        .onChange(of: link) { _, v in if let c = PairLink(string: v)?.code, code.isEmpty { code = c } }
        #if os(iOS)
        .sheet(isPresented: $scanning) {
            QRScannerSheet { value in link = value; scanning = false }
        }
        #endif
    }

    func pair() async {
        guard let p = parsed else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            try await store.pair(link: p, code: code)
            router.showPairing = false
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
