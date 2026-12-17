import SwiftUI
import VisionKit

/// Scans the pairing QR with the camera (VisionKit data scanner).
struct QRScannerSheet: View {
    var onFound: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
                    Scanner(onFound: onFound).ignoresSafeArea()
                } else {
                    EmptyState(title: "카메라를 쓸 수 없어요", symbol: "camera.fill", detail: "링크를 붙여 넣어 주세요.")
                }
            }
            .navigationTitle("QR 읽기")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("닫기", systemImage: "xmark") { dismiss() } } }
        }
    }

    struct Scanner: UIViewControllerRepresentable {
        var onFound: (String) -> Void
        func makeUIViewController(context: Context) -> DataScannerViewController {
            let vc = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, isHighlightingEnabled: true)
            vc.delegate = context.coordinator
            try? vc.startScanning()
            return vc
        }
        func updateUIViewController(_ vc: DataScannerViewController, context: Context) {}
        func makeCoordinator() -> Coordinator { Coordinator(onFound: onFound) }

        final class Coordinator: NSObject, DataScannerViewControllerDelegate {
            let onFound: (String) -> Void
            var done = false
            init(onFound: @escaping (String) -> Void) { self.onFound = onFound }
            func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
                guard !done else { return }
                for item in addedItems {
                    if case .barcode(let code) = item, let s = code.payloadStringValue, s.contains("pair") {
                        done = true
                        dataScanner.stopScanning()
                        onFound(s)
                        return
                    }
                }
            }
        }
    }
}
