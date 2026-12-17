import PDFKit
import SwiftUI

/// PDFKit viewer with continuous scrolling, auto-scaling, live page indicator (`current / total`),
/// and zoom / page navigation controls.
struct PDFViewerView: View {
    var url: URL
    @Binding var currentPage: Int
    @Binding var pageCount: Int
    @State private var actionTrigger: PDFAction?
    @State private var loadFailed = false

    enum PDFAction: Equatable {
        case prev(UUID), next(UUID), zoomIn(UUID), zoomOut(UUID), fit(UUID)
    }

    var body: some View {
        Group {
            if loadFailed {
                ContentUnavailableView {
                    Label("PDF를 열지 못했어요", systemImage: "doc.richtext")
                } description: {
                    Text("파일이 손상됐거나 암호로 보호돼 있을 수 있어요. 더보기 메뉴에서 Quick Look이나 다른 앱으로 열어 보세요.")
                }
            } else {
                PDFKitRepresentable(url: url, currentPage: $currentPage, pageCount: $pageCount, loadFailed: $loadFailed, action: $actionTrigger)
                    .overlay(alignment: .bottom) {
                if pageCount > 0 {
                    HStack(spacing: 10) {
                        if pageCount > 1 {
                            Button { actionTrigger = .prev(UUID()) } label: {
                                Image(systemName: "chevron.left").font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.plain)
                            .disabled(currentPage <= 1)
                            .accessibilityLabel("이전 페이지")
                        }
                        Text("\(currentPage) / \(pageCount)페이지")
                            .font(.caption.weight(.semibold))
                            .monospacedDigit()
                        if pageCount > 1 {
                            Button { actionTrigger = .next(UUID()) } label: {
                                Image(systemName: "chevron.right").font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.plain)
                            .disabled(currentPage >= pageCount)
                            .accessibilityLabel("다음 페이지")
                        }
                        #if os(macOS)
                        Divider().frame(height: 12)
                        Button { actionTrigger = .zoomOut(UUID()) } label: {
                            Image(systemName: "minus.magnifyingglass").font(.caption)
                        }
                        .buttonStyle(.plain)
                        .help("축소")
                        Button { actionTrigger = .fit(UUID()) } label: {
                            Image(systemName: "arrow.up.left.and.arrow.down.right").font(.caption)
                        }
                        .buttonStyle(.plain)
                        .help("화면에 맞추기")
                        Button { actionTrigger = .zoomIn(UUID()) } label: {
                            Image(systemName: "plus.magnifyingglass").font(.caption)
                        }
                        .buttonStyle(.plain)
                        .help("확대")
                        #endif
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 14)
                }
            }
            }
        }
        .onChange(of: url) { _, _ in loadFailed = false }
    }
}

#if os(iOS)
private struct PDFKitRepresentable: UIViewRepresentable {
    var url: URL
    @Binding var currentPage: Int
    @Binding var pageCount: Int
    @Binding var loadFailed: Bool
    @Binding var action: PDFViewerView.PDFAction?

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.usePageViewController(false)
        context.coordinator.attach(to: view)
        load(url, into: view, coordinator: context.coordinator)
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {
        if context.coordinator.loadedURL != url {
            load(url, into: view, coordinator: context.coordinator)
        }
        if let action, context.coordinator.lastAction != action {
            context.coordinator.lastAction = action
            apply(action, to: view)
        }
    }

    func makeCoordinator() -> PDFCoordinator {
        PDFCoordinator(currentPage: $currentPage, pageCount: $pageCount)
    }

    private func load(_ url: URL, into view: PDFView, coordinator: PDFCoordinator) {
        coordinator.loadedURL = url
        let doc = PDFDocument(url: url)
        let locked = (doc?.isLocked == true)
        view.document = locked ? nil : doc
        let total = locked ? 0 : (doc?.pageCount ?? 0)
        Task { @MainActor in
            loadFailed = (doc == nil || locked)
            pageCount = total
            currentPage = total > 0 ? 1 : 0
        }
    }

    private func apply(_ action: PDFViewerView.PDFAction, to view: PDFView) {
        switch action {
        case .prev: view.goToPreviousPage(nil)
        case .next: view.goToNextPage(nil)
        case .zoomIn: view.zoomIn(nil)
        case .zoomOut: view.zoomOut(nil)
        case .fit: view.autoScales = true
        }
    }
}
#else
private struct PDFKitRepresentable: NSViewRepresentable {
    var url: URL
    @Binding var currentPage: Int
    @Binding var pageCount: Int
    @Binding var loadFailed: Bool
    @Binding var action: PDFViewerView.PDFAction?

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        context.coordinator.attach(to: view)
        load(url, into: view, coordinator: context.coordinator)
        return view
    }

    func updateNSView(_ view: PDFView, context: Context) {
        if context.coordinator.loadedURL != url {
            load(url, into: view, coordinator: context.coordinator)
        }
        if let action, context.coordinator.lastAction != action {
            context.coordinator.lastAction = action
            apply(action, to: view)
        }
    }

    func makeCoordinator() -> PDFCoordinator {
        PDFCoordinator(currentPage: $currentPage, pageCount: $pageCount)
    }

    private func load(_ url: URL, into view: PDFView, coordinator: PDFCoordinator) {
        coordinator.loadedURL = url
        let doc = PDFDocument(url: url)
        let locked = (doc?.isLocked == true)
        view.document = locked ? nil : doc
        let total = locked ? 0 : (doc?.pageCount ?? 0)
        Task { @MainActor in
            loadFailed = (doc == nil || locked)
            pageCount = total
            currentPage = total > 0 ? 1 : 0
        }
    }

    private func apply(_ action: PDFViewerView.PDFAction, to view: PDFView) {
        switch action {
        case .prev: view.goToPreviousPage(nil)
        case .next: view.goToNextPage(nil)
        case .zoomIn: view.zoomIn(nil)
        case .zoomOut: view.zoomOut(nil)
        case .fit: view.autoScales = true
        }
    }
}
#endif

private final class PDFCoordinator: NSObject {
    var loadedURL: URL?
    var lastAction: PDFViewerView.PDFAction?
    private var currentPage: Binding<Int>
    private var pageCount: Binding<Int>
    private var observer: NSObjectProtocol?

    init(currentPage: Binding<Int>, pageCount: Binding<Int>) {
        self.currentPage = currentPage
        self.pageCount = pageCount
    }

    func attach(to view: PDFView) {
        observer = NotificationCenter.default.addObserver(
            forName: .PDFViewPageChanged,
            object: view,
            queue: .main
        ) { [weak self, weak view] _ in
            guard let self, let view, let doc = view.document else { return }
            let total = doc.pageCount
            let idx = view.currentPage.map { doc.index(for: $0) + 1 } ?? (total > 0 ? 1 : 0)
            self.pageCount.wrappedValue = total
            self.currentPage.wrappedValue = idx
        }
    }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }
}
