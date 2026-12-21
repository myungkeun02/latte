import SwiftUI
import StudioCore

// Small building blocks shared by 사용량과 비용 · AI 연결 · 모델 · 서버 상태 · 반복 작업 · 설정.
// Shared dashboard look (사용량, 플릿): solid cards, a big number on top, a wide layout on Mac / iPad.

/// Wide = two columns or a card grid: Mac and iPad with room beside the sidebar. iPhone always stays one column.
struct AIWideLayout: ViewModifier {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Binding var wide: Bool
    var threshold: CGFloat = 760
    func body(content: Content) -> some View {
        content.onGeometryChange(for: CGFloat.self) { $0.size.width } action: { w in
            let next = sizeClass != .compact && w >= threshold
            if next != wide { wide = next }
        }
    }
}

extension View {
    func aiWideLayout(_ wide: Binding<Bool>, threshold: CGFloat = 760) -> some View {
        modifier(AIWideLayout(wide: wide, threshold: threshold))
    }

    /// Keeps a List / Form at a readable width on a big window while its grouped background still fills the screen.
    func aiReadableWidth(_ maxWidth: CGFloat = 720) -> some View {
        modifier(AIReadableWidth(maxWidth: maxWidth))
    }
}

private struct AIReadableWidth: ViewModifier {
    var maxWidth: CGFloat
    @State private var width: CGFloat = 0
    func body(content: Content) -> some View {
        // Only on a big window: a zero margin would also drop the list's own side insets on iPhone.
        content
            .contentMargins(.horizontal, width > maxWidth + 40 ? (width - maxWidth) / 2 : nil, for: .scrollContent)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }
}

/// A titled card: "모델별" header with an optional count / trailing control, then the content.
struct AICard<Content: View, Trailing: View>: View {
    var title: String
    var symbol: String? = nil
    var tint: Color = .accentColor
    var footer: String? = nil
    var content: Content
    var trailing: Trailing

    init(title: String, symbol: String? = nil, tint: Color = .accentColor, footer: String? = nil,
         @ViewBuilder content: () -> Content, @ViewBuilder trailing: () -> Trailing) {
        self.title = title; self.symbol = symbol; self.tint = tint; self.footer = footer
        self.content = content(); self.trailing = trailing()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol).foregroundStyle(tint) }
                Text(title).font(.headline)
                Spacer(minLength: 8)
                trailing
            }
            content
            if let footer { Text(footer).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(cornerRadius: 20)
    }
}

extension AICard where Trailing == EmptyView {
    init(title: String, symbol: String? = nil, tint: Color = .accentColor, footer: String? = nil, @ViewBuilder content: () -> Content) {
        self.init(title: title, symbol: symbol, tint: tint, footer: footer, content: content, trailing: { EmptyView() })
    }
}

/// Loading / failed / empty in one place, with a 다시 불러오기 button.
struct AIMessage: View {
    var title: String
    var symbol: String
    var detail: String? = nil
    var retry: (() async -> Void)? = nil
    var body: some View {
        ContentUnavailableView {
            Label(title, systemImage: symbol)
        } description: {
            if let detail { Text(detail) }
        } actions: {
            if let retry {
                RetryButton(title: "다시 불러오기", retry: retry)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 320)
    }
}

/// "다시 불러오기" that shows a spinner while the async retry runs and can't be double-tapped.
struct RetryButton: View {
    var title: String = "다시 불러오기"
    var retry: () async -> Void
    @State private var running = false

    var body: some View {
        Button {
            guard !running else { return }
            Haptics.tap()
            Task {
                running = true
                await retry()
                running = false
            }
        } label: {
            HStack(spacing: 6) {
                if running { ProgressView().controlSize(.small) }
                else { Image(systemName: "arrow.clockwise") }
                Text(title)
            }
        }
        .buttonStyle(.glass)
        .disabled(running)
    }
}

/// A horizontal bar for "share of the biggest" lists (모델별 호출, 메모리 …).
struct AIShareBar: View {
    var ratio: Double
    var tint: Color = .accentColor
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(Color.primary.opacity(0.06))
                Capsule().fill(tint.opacity(0.75).gradient).frame(width: max(4, g.size.width * min(max(ratio, 0), 1)))
            }
        }
        .frame(height: 6)
    }
}

enum AIFormat {
    /// 3,970,809 → "397만", 1,234 → "1,234".
    static func compact(_ v: Double) -> String {
        if v >= 100_000_000 { return String(format: "%.1f억", v / 100_000_000).replacingOccurrences(of: ".0억", with: "억") }
        if v >= 10_000 { return "\(Int((v / 10_000).rounded()).formatted())만" }
        return Int(v.rounded()).formatted()
    }

    static func percent(_ r: Double) -> String {
        if r <= 0 { return "0%" }
        if r < 0.01 { return "1% 미만" }
        return "\(Int((r * 100).rounded()))%"
    }

    /// 272316 s → "3일 3시간".
    static func duration(seconds s: Double) -> String {
        let m = Int(s / 60), h = m / 60, d = h / 24
        if d > 0 { return h % 24 > 0 ? "\(d)일 \(h % 24)시간" : "\(d)일" }
        if h > 0 { return m % 60 > 0 ? "\(h)시간 \(m % 60)분" : "\(h)시간" }
        return "\(max(m, 1))분"
    }
}
