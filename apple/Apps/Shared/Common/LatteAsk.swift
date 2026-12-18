import SwiftUI
import StudioCore

/// One thing a screen asks 라떼. `context` is what the screen shows (sent along as background, not as the user's words).
struct LatteQuestion: Identifiable, Hashable {
    var text: String
    var context: String? = nil
    /// A short title for the sheet ("문서 요약" …); the question itself is shown under it.
    var title: String? = nil
    var id: String { "\(text)\u{1F}\(context ?? "")" }
}

extension View {
    /// Asks 라떼 right on this screen and shows the answer in a sheet, no jump to the 라떼 tab (inline modal).
    /// An older server without `latte-ask` gets the old way: the line goes to the 라떼 room, which opens.
    /// `onClose` runs when the answer sheet closes (a screen that may have changed reloads).
    /// `closeParent` closes the sheet this screen itself is in, so "라떼 방에서 이어서" is not left under it.
    func latteAsk(_ question: Binding<LatteQuestion?>, onClose: (() -> Void)? = nil, closeParent: (() -> Void)? = nil) -> some View {
        modifier(LatteAskModifier(question: question, onClose: onClose, closeParent: closeParent))
    }

    /// The same, for a screen that keeps just the question's words.
    func latteAsk(_ text: Binding<String?>, onClose: (() -> Void)? = nil, closeParent: (() -> Void)? = nil) -> some View {
        latteAsk(Binding<LatteQuestion?>(
            get: { text.wrappedValue.map { LatteQuestion(text: $0) } },
            set: { text.wrappedValue = $0?.text }
        ), onClose: onClose, closeParent: closeParent)
    }
}

private struct LatteAskModifier: ViewModifier {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Binding var question: LatteQuestion?
    var onClose: (() -> Void)?
    var closeParent: (() -> Void)?

    private var inline: Bool { store.capabilities.has("latte-ask") }

    func body(content: Content) -> some View {
        content
            .sheet(item: Binding(get: { inline ? question : nil }, set: { question = $0 }), onDismiss: { onClose?() }) { q in
                LatteAskSheet(question: q, closeParent: closeParent)
            }
            .onChange(of: question) { _, q in
                guard let q, !inline else { return }
                store.send(q.text, in: "")
                Haptics.success()
                question = nil
                closeParent?()
                router.open(room: "")
            }
    }
}

/// The question, "라떼가 보고 있어요…", then the answer (markdown) with 복사 · 다시 묻기 · 라떼 방에서 이어서.
struct LatteAskSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.dismiss) private var dismiss
    let question: LatteQuestion
    /// Closes the sheet the asking screen is in (closing it closes this one too).
    var closeParent: (() -> Void)? = nil

    private enum Phase: Equatable { case asking, answered(LatteAnswer), failed(String) }
    @State private var phase: Phase = .asking
    @State private var attempt = 0
    @State private var copied = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    asked
                    switch phase {
                    case .asking: working
                    case .answered(let a): answer(a)
                    case .failed(let message): failure(message)
                    }
                }
                .padding(20)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle(question.title ?? "라떼에게 묻기")
            #if os(iOS)
            .toolbarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("닫기") { dismiss() } }
                if case .answered(let a) = phase, !a.fullText.isEmpty {
                    ToolbarItem(placement: .primaryAction) {
                        Button(copied ? "복사했어요" : "복사", systemImage: copied ? "checkmark" : "doc.on.doc") {
                            Clipboard.copy(a.fullText)
                            Haptics.tap()
                            copied = true
                            Task {
                                try? await Task.sleep(for: .seconds(1.8))
                                copied = false
                            }
                        }
                    }
                }
            }
            .safeAreaInset(edge: .bottom) { if phase != .asking { actions } }
        }
        #if os(iOS)
        .presentationDetents([.medium, .large])
        #else
        .frame(minWidth: 460, idealWidth: 560, minHeight: 420, idealHeight: 560)
        #endif
        .task(id: attempt) { await run() }
    }

    private var asked: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("물어본 것", systemImage: "questionmark.bubble").font(.caption).foregroundStyle(.secondary)
            Text(question.text).font(.callout).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.secondary.opacity(0.08), in: .rect(cornerRadius: 12))
    }

    private var working: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                LatteAvatar(size: 26, thinking: true)
                Text("라떼가 보고 있어요…").foregroundStyle(.secondary)
            }
            Text("내용에 따라 몇 분 걸릴 수 있어요.").font(.footnote).foregroundStyle(.tertiary)
        }
        .padding(.vertical, 8)
    }

    @ViewBuilder private func answer(_ a: LatteAnswer) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                LatteAvatar(size: 18)
                Text("라떼").font(.caption.weight(.semibold)).foregroundStyle(.tint)
            }
            if a.failed == true {
                Text(a.text ?? "답을 받지 못했어요.").foregroundStyle(.secondary)
            } else {
                MarkdownView(text: a.fullText)
            }
            if a.card == true {
                Label("확인할 내용을 라떼 방에 올렸어요. 라떼 방에서 골라 주세요.", systemImage: "checkmark.seal")
                    .font(.footnote).foregroundStyle(.orange)
            } else if a.room == true {
                Label("나머지는 라떼 방에 올렸어요.", systemImage: "tray")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private func failure(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
        }
    }

    private var actions: some View {
        HStack(spacing: 10) {
            Button {
                copied = false
                attempt += 1
            } label: {
                Label(isFailure ? "다시 해 보기" : "다시 묻기", systemImage: "arrow.clockwise").frame(maxWidth: .infinity)
            }
            .buttonStyle(.glassProminent)
            Button {
                if let closeParent { closeParent() } else { dismiss() }
                router.open(room: "")
            } label: {
                Label("라떼 방에서 이어서", systemImage: "bubble.left.and.bubble.right").frame(maxWidth: .infinity)
            }
            .buttonStyle(.glass)
        }
        .controlSize(.large)
        .padding(.horizontal, 20).padding(.vertical, 12)
        .background(.bar)
    }

    private var isFailure: Bool {
        switch phase {
        case .failed: true
        case .answered(let a): a.failed == true
        case .asking: false
        }
    }

    private func run() async {
        phase = .asking
        guard let client = store.client else { phase = .failed("서버에 연결되어 있지 않아요."); return }
        do {
            let a = try await client.latteAskAndWait(question.text, context: question.context)
            phase = .answered(a)
            if a.failed != true { Haptics.success() }
        } catch is CancellationError {
        } catch {
            phase = .failed(Self.plain(error))
        }
    }

    private static func plain(_ error: Error) -> String {
        if let e = error as? APIError {
            switch e {
            case .rateLimited: return "라떼가 지금 다른 질문을 여러 개 보고 있어요. 잠시 뒤에 다시 해 주세요."
            case .notFound: return "답을 찾지 못했어요. 다시 물어봐 주세요."
            default: return e.errorDescription ?? "답을 받지 못했어요. 다시 해 주세요."
            }
        }
        return "답을 받지 못했어요. 다시 해 주세요."
    }
}
