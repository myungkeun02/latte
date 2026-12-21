import PDFKit
import SwiftUI

/// PDFKit viewer with off-main-thread document loading, tappable page-jump popover, and `⌘F` search.
struct PDFViewerView: View {
    var url: URL
    @Binding var currentPage: Int
    @Binding var pageCount: Int

    @State private var document: PDFDocument?
    @State private var loading = true
    @State private var loadFailed = false
    @State private var actionTrigger: PDFAction?
    @State private var showPageJump = false
    @State private var pageJumpInput = ""
    @State private var showSearch = false
    @State private var searchQuery = ""
    @State private var searchMatches: [PDFSelection] = []
    @State private var matchIndex = 0
    @FocusState private var searchFocused: Bool

    enum PDFAction: Equatable {
        case prev(UUID), next(UUID), zoomIn(UUID), zoomOut(UUID), fit(UUID), goToPage(Int, UUID), focusSelection(Int, UUID)
    }

    var body: some View {
        VStack(spacing: 0) {
            if showSearch { searchBar; Divider() }
            Group {
                if loadFailed {
                    ContentUnavailableView {
                        Label("PDF를 열지 못했어요", systemImage: "doc.richtext")
                    } description: {
                        Text("파일이 손상됐거나 암호로 보호돼 있을 수 있어요. 더보기 메뉴에서 Quick Look이나 다른 앱으로 열어 보세요.")
                    }
                } else if loading && document == nil {
                    ProgressView("PDF 불러오는 중").frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    PDFKitRepresentable(document: document, currentPage: $currentPage, pageCount: $pageCount, highlights: searchMatches, action: $actionTrigger)
                        .overlay(alignment: .bottom) { if pageCount > 0 { bottomPill } }
                }
            }
        }
        .background {
            Button("") { openSearch() }.keyboardShortcut("f", modifiers: .command)
                .opacity(0).frame(width: 0, height: 0).allowsHitTesting(false).accessibilityHidden(true)
        }
        .task(id: url) { await loadDocument() }
        .task(id: searchQuery) { await runSearch() }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary).font(.caption)
            TextField("PDF 안에서 찾기", text: $searchQuery).textFieldStyle(.plain).font(.callout)
                .focused($searchFocused).onSubmit { jumpMatch(1) }
            if !searchQuery.trimmingCharacters(in: .whitespaces).isEmpty {
                Text(searchMatches.isEmpty ? "0건" : "\(matchIndex + 1)/\(searchMatches.count)")
                    .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                Button { jumpMatch(-1) } label: { Image(systemName: "chevron.up").font(.caption) }
                    .buttonStyle(.plain).disabled(searchMatches.isEmpty).accessibilityLabel("이전 결과")
                Button { jumpMatch(1) } label: { Image(systemName: "chevron.down").font(.caption) }
                    .buttonStyle(.plain).disabled(searchMatches.isEmpty).accessibilityLabel("다음 결과")
            }
            Button { closeSearch() } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
                .buttonStyle(.plain).accessibilityLabel("검색 닫기")
        }
        .padding(.horizontal, 14).padding(.vertical, 7).background(.bar)
    }

    private var bottomPill: some View {
        HStack(spacing: 10) {
            if pageCount > 1 {
                Button { actionTrigger = .prev(UUID()) } label: { Image(systemName: "chevron.left").font(.caption.weight(.semibold)) }
                    .buttonStyle(.plain).disabled(currentPage <= 1).accessibilityLabel("이전 페이지")
            }
            Button { pageJumpInput = "\(max(1, currentPage))"; showPageJump = true } label: {
                Text("\(currentPage) / \(pageCount)페이지").font(.caption.weight(.semibold)).monospacedDigit()
            }
            .buttonStyle(.plain).help("눌러서 페이지 바로 이동")
            .popover(isPresented: $showPageJump) {
                HStack(spacing: 8) {
                    TextField("1–\(pageCount)", text: $pageJumpInput).textFieldStyle(.roundedBorder).frame(width: 76).onSubmit { commitPageJump() }
                    Button("이동") { commitPageJump() }.buttonStyle(.borderedProminent).controlSize(.small)
                }.padding(12)
            }
            if pageCount > 1 {
                Button { actionTrigger = .next(UUID()) } label: { Image(systemName: "chevron.right").font(.caption.weight(.semibold)) }
                    .buttonStyle(.plain).disabled(currentPage >= pageCount).accessibilityLabel("다음 페이지")
            }
            Divider().frame(height: 12)
            Button { if showSearch { closeSearch() } else { openSearch() } } label: { Image(systemName: "magnifyingglass").font(.caption) }
                .buttonStyle(.plain).accessibilityLabel("PDF 검색").help("찾기 (⌘F)")
            #if os(macOS)
            Divider().frame(height: 12)
            Button { actionTrigger = .zoomOut(UUID()) } label: { Image(systemName: "minus.magnifyingglass").font(.caption) }.buttonStyle(.plain).help("축소")
            Button { actionTrigger = .fit(UUID()) } label: { Image(systemName: "arrow.up.left.and.arrow.down.right").font(.caption) }.buttonStyle(.plain).help("화면에 맞추기")
            Button { actionTrigger = .zoomIn(UUID()) } label: { Image(systemName: "plus.magnifyingglass").font(.caption) }.buttonStyle(.plain).help("확대")
            #endif
        }
        .padding(.horizontal, 14).padding(.vertical, 7).glassEffect(.regular, in: .capsule).padding(.bottom, 14)
    }

    private func loadDocument() async {
        loading = true; loadFailed = false; document = nil; searchMatches = []; matchIndex = 0
        let target = url
        let loaded = await Task.detached(priority: .userInitiated) { () -> (PDFDocument?, Bool, Int) in
            let doc = PDFDocument(url: target)
            return (doc == nil || doc?.isLocked == true) ? (nil, true, 0) : (doc, false, doc?.pageCount ?? 0)
        }.value
        guard !Task.isCancelled else { return }
        document = loaded.0; loadFailed = loaded.1; pageCount = loaded.2; currentPage = loaded.2 > 0 ? 1 : 0; loading = false
    }

    private func runSearch() async {
        let q = searchQuery.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty, let doc = document else { searchMatches = []; matchIndex = 0; return }
        try? await Task.sleep(for: .milliseconds(160))
        guard !Task.isCancelled else { return }
        let matches = await Task.detached(priority: .userInitiated) { doc.findString(q, withOptions: .caseInsensitive) }.value
        guard !Task.isCancelled else { return }
        searchMatches = matches; matchIndex = 0
        if !matches.isEmpty { actionTrigger = .focusSelection(0, UUID()) }
    }

    private func openSearch() { withAnimation(.snappy) { showSearch = true }; Task { @MainActor in searchFocused = true } }
    private func closeSearch() { withAnimation(.snappy) { showSearch = false; searchQuery = ""; searchMatches = []; matchIndex = 0 } }
    private func jumpMatch(_ delta: Int) {
        guard !searchMatches.isEmpty else { return }
        matchIndex = (matchIndex + delta + searchMatches.count) % searchMatches.count
        actionTrigger = .focusSelection(matchIndex, UUID())
    }
    private func commitPageJump() {
        guard pageCount > 0, let parsed = Int(pageJumpInput.trimmingCharacters(in: .whitespaces)) else { return }
        actionTrigger = .goToPage(min(max(1, parsed), pageCount), UUID()); showPageJump = false
    }
}

#if os(iOS)
private typealias PDFPlatformRepresentable = UIViewRepresentable
#else
private typealias PDFPlatformRepresentable = NSViewRepresentable
#endif

private struct PDFKitRepresentable: PDFPlatformRepresentable {
    var document: PDFDocument?
    @Binding var currentPage: Int
    @Binding var pageCount: Int
    var highlights: [PDFSelection]
    @Binding var action: PDFViewerView.PDFAction?

    private func make(_ context: Context) -> PDFView {
        let v = PDFView(); v.autoScales = true; v.displayMode = .singlePageContinuous; v.displayDirection = .vertical
        #if os(iOS)
        v.usePageViewController(false)
        #endif
        context.coordinator.attach(to: v); v.document = document; return v
    }

    private func update(_ v: PDFView, context: Context) {
        if v.document !== document { v.document = document }
        if context.coordinator.lastHighlightCount != highlights.count || (v.highlightedSelections?.count ?? 0) != highlights.count {
            context.coordinator.lastHighlightCount = highlights.count
            v.highlightedSelections = highlights.isEmpty ? nil : highlights
        }
        if let action, context.coordinator.lastAction != action {
            context.coordinator.lastAction = action
            switch action {
            case .prev: v.goToPreviousPage(nil)
            case .next: v.goToNextPage(nil)
            case .zoomIn: v.zoomIn(nil)
            case .zoomOut: v.zoomOut(nil)
            case .fit: v.autoScales = true
            case .goToPage(let p, _): if let page = v.document?.page(at: p - 1) { v.go(to: page) }
            case .focusSelection(let idx, _):
                if highlights.indices.contains(idx) { v.setCurrentSelection(highlights[idx], animate: true); v.go(to: highlights[idx]) }
            }
        }
    }

    #if os(iOS)
    func makeUIView(context: Context) -> PDFView { make(context) }
    func updateUIView(_ view: PDFView, context: Context) { update(view, context: context) }
    #else
    func makeNSView(context: Context) -> PDFView { make(context) }
    func updateNSView(_ view: PDFView, context: Context) { update(view, context: context) }
    #endif
    func makeCoordinator() -> PDFCoordinator { PDFCoordinator(currentPage: $currentPage, pageCount: $pageCount) }
}

private final class PDFCoordinator: NSObject {
    var lastAction: PDFViewerView.PDFAction?
    var lastHighlightCount = 0
    private var currentPage: Binding<Int>, pageCount: Binding<Int>, observer: NSObjectProtocol?
    init(currentPage: Binding<Int>, pageCount: Binding<Int>) { self.currentPage = currentPage; self.pageCount = pageCount }
    func attach(to view: PDFView) {
        observer = NotificationCenter.default.addObserver(forName: .PDFViewPageChanged, object: view, queue: .main) { [weak self, weak view] _ in
            guard let self, let view, let doc = view.document else { return }
            let total = doc.pageCount
            self.pageCount.wrappedValue = total
            self.currentPage.wrappedValue = view.currentPage.map { doc.index(for: $0) + 1 } ?? (total > 0 ? 1 : 0)
        }
    }
    deinit { if let observer { NotificationCenter.default.removeObserver(observer) } }
}
