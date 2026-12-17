import StudioCore
import QuickLook
import SwiftUI
#if os(macOS)
import Quartz
#endif

/// Native embedded QuickLook viewer for Office/iWork documents (PPTX, Keynote, DOCX, Pages, XLSX, Numbers, RTF, etc.)
/// and arbitrary system-previewable files:
/// - iOS / iPadOS: embedded `QLPreviewController`
/// - macOS: embedded `QLPreviewView` (`Quartz.QuickLookUI`)
struct QuickLookViewer: View {
    var url: URL
    var descriptor: FileDescriptor
    @State private var slideCount: Int?

    var body: some View {
        EmbeddedQuickLook(url: url)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay(alignment: .bottom) {
                if let slideCount, slideCount > 0 {
                    Label("슬라이드 \(slideCount)장", systemImage: "rectangle.on.rectangle.angled")
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .glassEffect(.regular, in: .capsule)
                        .padding(.bottom, 14)
                }
            }
            .task(id: url) {
                if descriptor.fileExtension == "pptx" {
                    let target = url
                    slideCount = await Task.detached(priority: .utility) {
                        ZipInspector.pptxSlideCount(at: target)
                    }.value
                } else {
                    slideCount = nil
                }
            }
    }
}

#if os(iOS)
private struct EmbeddedQuickLook: UIViewControllerRepresentable {
    var url: URL

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ controller: QLPreviewController, context: Context) {
        if context.coordinator.url != url {
            context.coordinator.url = url
            controller.reloadData()
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
            url as NSURL
        }
    }
}
#else
private struct EmbeddedQuickLook: NSViewRepresentable {
    var url: URL

    func makeNSView(context: Context) -> QLPreviewView {
        let view = QLPreviewView(frame: .zero, style: .normal) ?? QLPreviewView()
        view.autostarts = true
        view.shouldCloseWithWindow = false
        view.previewItem = url as NSURL
        return view
    }

    func updateNSView(_ view: QLPreviewView, context: Context) {
        if context.coordinator.url != url {
            context.coordinator.url = url
            view.previewItem = url as NSURL
        }
    }

    static func dismantleNSView(_ view: QLPreviewView, coordinator: Coordinator) {
        view.close()
    }

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    final class Coordinator {
        var url: URL
        init(url: URL) { self.url = url }
    }
}
#endif
