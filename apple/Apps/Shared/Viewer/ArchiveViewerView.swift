import StudioCore
import SwiftUI

/// Inspects ZIP archive contents in-app using `ZipInspector` (no extraction or shell commands),
/// showing entry paths, sizes, folder/file breakdown, and quick filtering.
struct ArchiveViewerView: View {
    var url: URL
    var descriptor: FileDescriptor
    var openQuickLook: () -> Void

    @State private var entries: [ZipEntry] = []
    @State private var loaded = false
    @State private var unsupported = false
    @State private var filter = ""

    /// Common single top-level folder prefix (e.g. `"deliverables/"`) stripped from rows to reduce repetition.
    private var commonFolderPrefix: String? {
        let nonDir = entries.filter { !$0.isDirectory }
        guard !nonDir.isEmpty else { return nil }
        let firstSegments = nonDir.compactMap { entry -> String? in
            let parts = entry.path.split(separator: "/", omittingEmptySubsequences: true)
            guard parts.count >= 2 else { return nil }
            return String(parts[0]) + "/"
        }
        guard firstSegments.count == nonDir.count,
              let candidate = firstSegments.first,
              firstSegments.allSatisfy({ $0 == candidate }) else { return nil }
        return candidate
    }

    private var visibleEntries: [ZipEntry] {
        let hasFiles = entries.contains { !$0.isDirectory }
        // Hide noisy folder-only rows when actual files are present (keep them for folder-only archives).
        let base = hasFiles ? entries.filter { !$0.isDirectory } : entries
        let q = filter.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return base }
        return base.filter { $0.path.localizedCaseInsensitiveContains(q) }
    }

    private func displayPath(for entry: ZipEntry) -> String {
        if let prefix = commonFolderPrefix, entry.path.hasPrefix(prefix) {
            return String(entry.path.dropFirst(prefix.count))
        }
        return entry.path
    }

    private var fileCount: Int { entries.filter { !$0.isDirectory }.count }
    private var totalUncompressed: Int64 { entries.reduce(0) { $0 + Int64($1.uncompressedSize) } }
    private var totalCompressed: Int64 { entries.reduce(0) { $0 + Int64($1.compressedSize) } }

    var body: some View {
        Group {
            if !loaded {
                ProgressView("압축 목록을 읽는 중").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if unsupported {
                ContentUnavailableView {
                    Label(descriptor.name, systemImage: "doc.zipper")
                } description: {
                    Text("이 압축 형식은 목록 미리보기를 지원하지 않아요. 내보내기나 다른 앱으로 열어 보세요.")
                } actions: {
                    Button("Quick Look으로 열기", action: openQuickLook).buttonStyle(.glassProminent)
                }
            } else {
                VStack(spacing: 0) {
                    HStack(spacing: 10) {
                        Label("파일 \(fileCount)개", systemImage: "doc.zipper")
                            .font(.caption.weight(.semibold))
                        Text("원본 \(ByteCountFormatter.string(fromByteCount: totalUncompressed, countStyle: .file)) · 압축 \(ByteCountFormatter.string(fromByteCount: totalCompressed, countStyle: .file))")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if let prefix = commonFolderPrefix {
                            Label(String(prefix.dropLast()), systemImage: "folder")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(.bar)

                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass").foregroundStyle(.secondary).font(.caption)
                        TextField("압축 파일 안에서 찾기", text: $filter)
                            .textFieldStyle(.plain)
                            .font(.callout)
                        if !filter.isEmpty {
                            Button { filter = "" } label: {
                                Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 7)
                    .background(.background.secondary)
                    Divider()

                    List {
                        Section {
                            ForEach(Array(visibleEntries.enumerated()), id: \.offset) { _, entry in
                                HStack(spacing: 10) {
                                    let kind = entry.isDirectory ? ViewerFileKind.other : FileTypeDetector.detect(fileName: entry.name)
                                    Image(systemName: entry.isDirectory ? "folder.fill" : kind.symbol)
                                        .foregroundStyle(entry.isDirectory ? Color.blue : ViewerTheme.tint(for: kind))
                                        .frame(width: 22)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(displayPath(for: entry))
                                            .font(.callout)
                                            .lineLimit(2)
                                            .truncationMode(.middle)
                                        if !entry.isDirectory {
                                            Text("\(ByteCountFormatter.string(fromByteCount: Int64(entry.uncompressedSize), countStyle: .file)) · \(kind.koreanLabel)")
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                        }
                                    }
                                    Spacer(minLength: 0)
                                }
                                .padding(.vertical, 2)
                            }
                            if visibleEntries.isEmpty {
                                Text(filter.isEmpty ? "비어 있는 압축 파일이에요." : "「\(filter)」에 맞는 항목이 없어요.")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                            }
                        } footer: {
                            if !visibleEntries.isEmpty {
                                Text("압축 안의 목록을 보여 줘요. 개별 파일을 열려면 더보기 메뉴에서 다른 앱으로 열어 주세요.")
                                    .font(.caption2)
                            }
                        }
                    }
                    .listStyle(.plain)
                }
            }
        }
        .task(id: url) { await inspect() }
    }

    private func inspect() async {
        let target = url
        let parsed: [ZipEntry]? = await Task.detached(priority: .userInitiated) {
            try? ZipInspector.list(url: target)
        }.value
        if let parsed {
            entries = parsed
            unsupported = false
        } else {
            entries = []
            unsupported = true
        }
        loaded = true
    }
}
