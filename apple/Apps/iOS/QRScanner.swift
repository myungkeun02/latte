import SwiftUI
import VisionKit
import AVFoundation
import StudioCore

/// Scans the pairing QR with the camera (VisionKit data scanner), with strict PairLink validation
/// and camera-permission handling.
struct QRScannerSheet: View {
    var onFound: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var authStatus = AVCaptureDevice.authorizationStatus(for: .video)

    var body: some View {
        NavigationStack {
            Group {
                if authStatus == .denied || authStatus == .restricted {
                    ContentUnavailableView {
                        Label("카메라 권한이 필요해요", systemImage: "camera.fill")
                    } description: {
                        Text("QR 코드를 스캔하려면 설정에서 카메라 접근을 허용해 주세요.")
                    } actions: {
                        Button("설정 열기") {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        }
                        .buttonStyle(.borderedProminent)
                    }
                } else if DataScannerViewController.isSupported && DataScannerViewController.isAvailable {
                    Scanner(onFound: onFound).ignoresSafeArea()
                } else {
                    EmptyState(title: "카메라를 쓸 수 없어요", symbol: "camera.fill", detail: "링크를 붙여 넣어 주세요.")
                }
            }
            .navigationTitle("QR 읽기")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("닫기", systemImage: "xmark") { dismiss() }
                }
            }
            .task {
                if authStatus == .notDetermined {
                    _ = await AVCaptureDevice.requestAccess(for: .video)
                    authStatus = AVCaptureDevice.authorizationStatus(for: .video)
                }
            }
        }
    }

    struct Scanner: UIViewControllerRepresentable {
        var onFound: (String) -> Void

        func makeUIViewController(context: Context) -> DataScannerViewController {
            let vc = DataScannerViewController(
                recognizedDataTypes: [.barcode(symbologies: [.qr])],
                qualityLevel: .balanced,
                isHighlightingEnabled: true
            )
            vc.delegate = context.coordinator
            try? vc.startScanning()
            return vc
        }

        func updateUIViewController(_ vc: DataScannerViewController, context: Context) {}

        static func dismantleUIViewController(_ vc: DataScannerViewController, coordinator: Coordinator) {
            vc.stopScanning()
            vc.delegate = nil
        }

        func makeCoordinator() -> Coordinator { Coordinator(onFound: onFound) }

        final class Coordinator: NSObject, DataScannerViewControllerDelegate {
            let onFound: (String) -> Void
            var done = false
            init(onFound: @escaping (String) -> Void) { self.onFound = onFound }

            func dataScanner(_ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]) {
                guard !done else { return }
                for item in addedItems {
                    if case .barcode(let code) = item,
                       let s = code.payloadStringValue,
                       PairLink(string: s) != nil {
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
