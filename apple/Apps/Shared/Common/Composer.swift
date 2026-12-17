import SwiftUI
import PhotosUI
import UniformTypeIdentifiers
import StudioCore

/// A picked image or file waiting to be sent.
struct OutgoingFile: Identifiable, Equatable {
    let id = UUID()
    var data: Data
    var name: String
    var contentType: String
    var thumbnail: PlatformImage?
    static func == (a: OutgoingFile, b: OutgoingFile) -> Bool { a.id == b.id }
}

/// Picks images from Photos, the camera, the clipboard, files or drag-and-drop. Shared by chat and the 개발 tab.
struct AttachMenu: View {
    @Binding var files: [OutgoingFile]
    var onSkipped: ((Int) -> Void)? = nil
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var showCamera = false

    var body: some View {
        Menu {
            Button("사진", systemImage: "photo.on.rectangle") { showPhotos = true }
            #if os(iOS)
            Button("카메라", systemImage: "camera") { showCamera = true }
            #endif
            Button("파일", systemImage: "doc") { showFiles = true }
            Button("클립보드 이미지 붙여넣기", systemImage: "doc.on.clipboard") { pasteImage() }
        } label: {
            Image(systemName: "plus").font(.title3.weight(.semibold)).frame(width: 36, height: 36)
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 6, matching: .images)
        .onChange(of: photoItems) { _, items in
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self), let img = PlatformImage(data: data), let jpeg = img.jpegData() {
                        files.append(OutgoingFile(data: jpeg, name: "photo-\(files.count + 1).jpg", contentType: "image/jpeg", thumbnail: img))
                    }
                }
                photoItems = []
            }
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.image, .pdf, .plainText, .data], allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            Task.detached(priority: .userInitiated) {
                var added: [OutgoingFile] = []
                var skipped = 0
                for u in urls {
                    if let f = OutgoingFile.from(url: u) { added.append(f) } else { skipped += 1 }
                }
                let finalAdded = added
                let finalSkipped = skipped
                await MainActor.run {
                    if !finalAdded.isEmpty { files.append(contentsOf: finalAdded) }
                    if finalSkipped > 0 { onSkipped?(finalSkipped) }
                }
            }
        }
        #if os(iOS)
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { img in
                if let img, let jpeg = img.jpegData() { files.append(OutgoingFile(data: jpeg, name: "camera.jpg", contentType: "image/jpeg", thumbnail: img)) }
                showCamera = false
            }
            .ignoresSafeArea()
        }
        #endif
    }

    func pasteImage() {
        #if os(iOS)
        if let img = UIPasteboard.general.image, let jpeg = img.jpegData() { files.append(OutgoingFile(data: jpeg, name: "paste.jpg", contentType: "image/jpeg", thumbnail: img)) }
        #else
        if let img = NSImage(pasteboard: .general), let jpeg = img.jpegData() { files.append(OutgoingFile(data: jpeg, name: "paste.jpg", contentType: "image/jpeg", thumbnail: img)) }
        #endif
    }
}

extension OutgoingFile {
    var previewCacheKey: String { "outgoing-\(id.uuidString)" }

    static func evictPreviewCache(_ files: [OutgoingFile]) {
        let keys = files.map(\.previewCacheKey)
        guard !keys.isEmpty else { return }
        Task {
            for key in keys { await FileCache.shared.evict(key: key) }
        }
    }

    /// User-facing explanation when one or more attached/dropped files cannot be read or exceed size limits.
    static func skippedMessage(count: Int) -> String {
        count == 1
            ? "파일을 읽을 수 없거나 너무 커서 뺐어요."
            : "파일 \(count)개는 읽을 수 없거나 너무 커서 뺐어요."
    }

    static func from(url: URL, preferredName: String? = nil) -> OutgoingFile? {
        guard url.isFileURL else { return nil }
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        let vals = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        let displayName = preferredName ?? url.lastPathComponent
        let ext = (displayName as NSString).pathExtension.isEmpty ? url.pathExtension : (displayName as NSString).pathExtension
        let type = UTType(filenameExtension: ext) ?? .data
        let isImage = type.conforms(to: .image)
        let maxInputSize = isImage ? 50_000_000 : 12_000_000
        guard vals?.isRegularFile == true, let size = vals?.fileSize, size > 0, size <= maxInputSize else { return nil }
        guard let data = try? Data(contentsOf: url), data.count <= maxInputSize else { return nil }
        if isImage, let img = PlatformImage(data: data), let jpeg = img.jpegData(), jpeg.count <= 12_000_000 {
            let base = (displayName as NSString).deletingPathExtension
            return OutgoingFile(data: jpeg, name: "\(base.isEmpty ? "image" : base).jpg", contentType: "image/jpeg", thumbnail: img)
        }
        // Fallback for undecodable image formats (e.g. SVG, RAW, ICNS) or oversized re-encodes when original is ≤12MB.
        guard data.count <= 12_000_000 else { return nil }
        return OutgoingFile(data: data, name: displayName, contentType: type.preferredMIMEType ?? "application/octet-stream")
    }
}

struct AttachmentTray: View {
    @Environment(\.openFile) private var openFile
    @Binding var files: [OutgoingFile]
    @State private var previewBox = PreviewCacheBox()

    /// Tracks previewed `outgoing-*` keys so unsent drafts (swipe-dismissed sheets or navigated-away rooms)
    /// are evicted on deinit without clearing while a full-screen modal `FileViewer` is open over the tray.
    private final class PreviewCacheBox {
        private var keys: Set<String> = []
        func track(_ key: String) { keys.insert(key) }
        func evict(_ key: String) {
            keys.remove(key)
            Task { await FileCache.shared.evict(key: key) }
        }
        func prune(keeping activeKeys: Set<String>) {
            let stale = keys.subtracting(activeKeys)
            guard !stale.isEmpty else { return }
            keys.subtract(stale)
            Task {
                for key in stale { await FileCache.shared.evict(key: key) }
            }
        }
        deinit {
            let remaining = keys
            guard !remaining.isEmpty else { return }
            Task {
                for key in remaining { await FileCache.shared.evict(key: key) }
            }
        }
    }

    var body: some View {
        Group {
            if !files.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(files) { f in
                            ZStack(alignment: .topTrailing) {
                                Button {
                                    previewBox.track(f.previewCacheKey)
                                    openFile(.single(FileDescriptor(
                                        id: f.previewCacheKey,
                                        name: f.name,
                                        contentType: f.contentType,
                                        size: Int64(f.data.count),
                                        source: .data(f.data)
                                    )))
                                } label: {
                                    Group {
                                        if let t = f.thumbnail { Image(platformImage: t).resizable().scaledToFill() }
                                        else {
                                            let kind = FileTypeDetector.detect(fileName: f.name, contentType: f.contentType)
                                            VStack(spacing: 3) {
                                                Image(systemName: kind.symbol).foregroundStyle(ViewerTheme.tint(for: kind))
                                                Text(f.name).font(.caption2).lineLimit(2)
                                            }
                                            .padding(6)
                                        }
                                    }
                                    .frame(width: 64, height: 64).clipShape(.rect(cornerRadius: 12))
                                    .background(RoundedRectangle(cornerRadius: 12).fill(.quaternary))
                                }
                                .buttonStyle(.plain)
                                Button {
                                    let key = f.previewCacheKey
                                    withAnimation { files.removeAll { $0.id == f.id } }
                                    previewBox.evict(key)
                                } label: {
                                    Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.6))
                                }
                                .buttonStyle(.plain).offset(x: 5, y: -5)
                            }
                        }
                    }
                    .padding(.horizontal, 4).padding(.top, 6)
                }
            }
        }
        .onChange(of: files.map(\.id)) { _, _ in
            previewBox.prune(keeping: Set(files.map(\.previewCacheKey)))
        }
    }
}

/// The glass input bar of a room.
struct Composer: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    @Environment(\.isActiveTab) private var isActiveTab
    var roomId: String
    var placeholder: String
    var incomingFiles: Binding<[OutgoingFile]> = .constant([])
    var incomingDropSkipped: Binding<Int> = .constant(0)
    @State private var text = ""
    @State private var files: [OutgoingFile] = []
    @FocusState private var focused: Bool
    @State private var dropNote: String?
    @State private var voice = VoiceInputController()
    @AppStorage(VoiceInputSettings.autoSendKey) private var autoSendVoice = VoiceInputSettings.defaultAutoSend

    var body: some View {
        VStack(spacing: 6) {
            if let r = store.replyDraft[roomId] {
                HStack(spacing: 8) {
                    ReplyQuote(reply: r)
                    Spacer(minLength: 0)
                    Button { store.replyDraft[roomId] = nil } label: { Image(systemName: "xmark.circle.fill").font(.title3) }
                        .buttonStyle(.plain).foregroundStyle(.secondary).accessibilityLabel("댓글 취소")
                }
                .padding(.horizontal, 4)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            AttachmentTray(files: $files)
            if let dropNote {
                Label(dropNote, systemImage: "exclamationmark.circle").font(.caption).foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 8)
                    .transition(.opacity)
            }
            VoiceStatusBar(
                voice: voice,
                canUseServerFallback: store.client != nil && store.capabilities.has("dictation"),
                onFallbackStart: { startVoice(holdToTalk: false, forceServerFallback: true) }
            )
            GlassEffectContainer(spacing: 8) {
                HStack(alignment: .bottom, spacing: 8) {
                    AttachMenu(files: $files) { showDropSkipped($0) }
                    TextField(placeholder, text: $text, axis: .vertical)
                        .lineLimit(1...6)
                        .focused($focused)
                        .padding(.horizontal, 14).padding(.vertical, 9)
                        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 20))
                        #if os(macOS)
                        .textFieldStyle(.plain)
                        .composerReturnKey(send: submit)
                        #endif
                    VoiceMicButton(
                        voice: voice,
                        onStart: { startVoice(holdToTalk: $0) },
                        onStop: { voice.stop(autoSendTrigger: $0) }
                    )
                    Button(action: submit) {
                        Image(systemName: "arrow.up").font(.body.weight(.bold)).frame(width: 36, height: 36)
                    }
                    .buttonStyle(.glassProminent)
                    .buttonBorderShape(.circle)
                    .accessibilityLabel("보내기")
                    #if os(iOS)
                    .help("보내기 (⌘↩)")
                    #else
                    .help("보내기 (↩) · 줄바꿈 ⌘↩")
                    #endif
                    .disabled((text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && files.isEmpty) || voice.isBusyFinishing)
                    #if os(iOS)
                    // a hardware keyboard's ↩ is a newline on iPhone/iPad, so ⌘↩ sends there; on the Mac ⌘↩ is a newline
                    .keyboardShortcut(.return, modifiers: .command)
                    #endif
                }
            }
        }
        .padding(.horizontal, 12).padding(.bottom, 8).padding(.top, 4)
        // lines up with the conversation column on a wide window
        .frame(maxWidth: 820)
        .frame(maxWidth: .infinity)
        .animation(.snappy, value: store.replyDraft[roomId])
        .animation(.snappy, value: dropNote)
        .animation(.snappy, value: voice.state)
        .composerVoice(
            voice,
            text: $text,
            client: { store.client },
            canUseServerFallback: { store.capabilities.has("dictation") },
            onSubmit: submit,
            onFocusAfterDictation: { focused = true }
        )
        .onChange(of: store.replyDraft[roomId]) { _, r in if r != nil { focused = true } }
        .onAppear { consumePendingFocus() }
        .onChange(of: isActiveTab) { _, _ in consumePendingFocus() }
        .onChange(of: router.pendingFocusComposer) { _, _ in consumePendingFocus() }
        .onChange(of: incomingFiles.wrappedValue) { _, batch in
            guard !batch.isEmpty else { return }
            files.append(contentsOf: batch)
            incomingFiles.wrappedValue = []
        }
        .onChange(of: incomingDropSkipped.wrappedValue) { _, skipped in
            guard skipped > 0 else { return }
            showDropSkipped(skipped)
            incomingDropSkipped.wrappedValue = 0
        }
        .dropAttachments(enabled: true, showOverlay: false) { added, skipped in
            if !added.isEmpty { files.append(contentsOf: added) }
            if skipped > 0 { showDropSkipped(skipped) }
        }
        .task(id: dropNote) {
            guard dropNote != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { dropNote = nil }
        }
    }

    func startVoice(holdToTalk: Bool, forceServerFallback: Bool = false) {
        voice.start(
            baseText: text,
            autoSend: autoSendVoice,
            holdToTalk: holdToTalk,
            client: { store.client },
            canUseServerFallback: { store.capabilities.has("dictation") },
            onTextChange: { updated in text = updated },
            onAutoSend: submit,
            forceServerFallback: forceServerFallback
        )
    }

    private func consumePendingFocus() {
        guard isActiveTab, router.pendingFocusComposer else { return }
        router.pendingFocusComposer = false
        focused = true
    }

    private func showDropSkipped(_ skipped: Int) {
        dropNote = OutgoingFile.skippedMessage(count: skipped)
    }

    func submit() {
        guard !voice.isBusyFinishing else { return }
        // Manual send immediately stops live dictation and sends the visible draft without async post-tap sends.
        if voice.isActive { voice.stopForBackground() }
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty || !files.isEmpty else { return }
        Haptics.tap()
        let reply = store.replyDraft[roomId]
        if files.isEmpty {
            store.send(t, in: roomId, replyTo: reply)
        } else if let reply {
            // a 댓글 goes as its own text line (a file caption cannot carry it)
            for f in files { store.share(f.data, name: f.name, contentType: f.contentType, in: roomId) }
            if !t.isEmpty { store.send(t, in: roomId, replyTo: reply) }
        } else {
            for (i, f) in files.enumerated() {
                store.share(f.data, name: f.name, contentType: f.contentType, in: roomId, caption: i == files.count - 1 ? t : "")
            }
        }
        let sentFiles = files
        store.replyDraft[roomId] = nil
        text = ""; files = []
        OutgoingFile.evictPreviewCache(sentFiles)
    }
}

#if os(iOS)
import UIKit
struct CameraPicker: UIViewControllerRepresentable {
    var done: (UIImage?) -> Void
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let p = UIImagePickerController()
        p.sourceType = UIImagePickerController.isSourceTypeAvailable(.camera) ? .camera : .photoLibrary
        p.delegate = context.coordinator
        return p
    }
    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(done: done) }
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let done: (UIImage?) -> Void
        init(done: @escaping (UIImage?) -> Void) { self.done = done }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            done(info[.originalImage] as? UIImage)
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { done(nil) }
    }
}
#endif
