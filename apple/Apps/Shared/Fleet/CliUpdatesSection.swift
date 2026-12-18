import SwiftUI
import StudioCore

// MARK: - Wire models matching `/m/v1/app/cli-tools` & `/m/v1/app/cli-tools/update`

struct CliToolStatusItem: Decodable, Identifiable, Sendable {
    let id: String
    let label: String
    let installed: Bool
    let method: String
    let currentVersion: String?
    let latestVersion: String?
    let updateAvailable: Bool
    let canAutoUpdate: Bool
    let updateCommandPreview: String?
    let note: String?
}

private struct CliToolsPayload: Decodable, Sendable {
    let checkedAt: String
    let tools: [CliToolStatusItem]
}

private struct CliUpdateResultItem: Decodable, Sendable {
    let id: String
    let ok: Bool
    let updated: Bool
    let beforeVersion: String?
    let afterVersion: String?
    let message: String
}

private struct CliUpdatePayload: Decodable, Sendable {
    let results: [CliUpdateResultItem]
}

// MARK: - UI Section

/// One-click AI coding CLI version monitor and safe auto-updater (Claude Code, Codex, OpenCode, Gemini CLI, Antigravity).
struct CliUpdatesSection: View {
    @Environment(AppStore.self) private var store
    @Environment(DevStore.self) private var dev

    @State private var tools: [CliToolStatusItem] = []
    @State private var checkedAt: String?
    @State private var loading = false
    @State private var updatingId: String?
    @State private var statusBanner: (ok: Bool, text: String)?
    @State private var error: String?

    private var outdatedCount: Int {
        tools.filter { $0.installed && $0.updateAvailable && $0.canAutoUpdate }.count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("AI CLI 버전 · 업데이트").font(.headline)
                if outdatedCount > 0 {
                    Pill(text: "\(outdatedCount)개 업데이트 가능", tint: .blue)
                } else if !tools.isEmpty {
                    Pill(text: "최신", tint: .green)
                }
                Spacer(minLength: 4)

                if outdatedCount > 0 {
                    Button {
                        Task { await runUpdate(tool: "all") }
                    } label: {
                        if updatingId == "all" {
                            ProgressView().controlSize(.small)
                        } else {
                            Label("모두 업데이트", systemImage: "arrow.down.circle.fill")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(updatingId != nil || loading)
                }

                Button {
                    Task { await load(fresh: true) }
                } label: {
                    if loading {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("버전 확인", systemImage: "arrow.clockwise")
                    }
                }
                .buttonStyle(.glass)
                .controlSize(.small)
                .disabled(loading || updatingId != nil)
            }

            if let banner = statusBanner {
                HStack(spacing: 8) {
                    Image(systemName: banner.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                        .foregroundStyle(banner.ok ? .green : .orange)
                    Text(banner.text)
                        .font(.caption)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button { statusBanner = nil } label: {
                        Image(systemName: "xmark").font(.caption2)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 12)
                        .fill((banner.ok ? Color.green : Color.orange).opacity(0.1))
                )
            }

            if let error {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            VStack(alignment: .leading, spacing: 0) {
                if tools.isEmpty && loading {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("설치된 AI CLI 버전을 확인하고 있어요…")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                    .padding(14)
                } else if tools.isEmpty {
                    Text("데몬에 연결되면 설치된 AI CLI 버전을 자동으로 확인해요.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                        .padding(14)
                } else {
                    ForEach(Array(tools.enumerated()), id: \.element.id) { idx, item in
                        if idx > 0 { Divider().padding(.leading, 44) }
                        toolRow(item)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .glassEffect(.regular, in: .rect(cornerRadius: 20))
        }
        .task { await load(fresh: false) }
    }

    private func toolRow(_ item: CliToolStatusItem) -> some View {
        HStack(spacing: 12) {
            if let v = Vendor.from(providerId: item.id) {
                AgentLogo(vendor: v, size: 22)
                    .opacity(item.installed ? 1 : 0.45)
            } else {
                Image(systemName: "terminal")
                    .font(.system(size: 16, weight: .medium))
                    .frame(width: 22, height: 22)
                    .foregroundStyle(.secondary)
                    .opacity(item.installed ? 1 : 0.45)
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(item.label).font(.callout.weight(.medium))
                    if item.installed, let cur = item.currentVersion {
                        Text("v\(cur)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    } else if !item.installed {
                        Text("미설치")
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                    }
                    if item.updateAvailable, let latest = item.latestVersion {
                        Text("→ v\(latest)")
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.blue)
                    }
                }

                if let note = item.note {
                    Text(note)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                } else if let cmd = item.updateCommandPreview, item.installed {
                    Text(cmd)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.tertiary)
                }
            }

            Spacer(minLength: 6)

            if item.installed && item.canAutoUpdate {
                if updatingId == item.id {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.small)
                        Text("업데이트 중…").font(.caption).foregroundStyle(.secondary)
                    }
                } else if item.updateAvailable {
                    Button("업데이트") {
                        Task { await runUpdate(tool: item.id) }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(updatingId != nil)
                } else {
                    Button {
                        Task { await runUpdate(tool: item.id) }
                    } label: {
                        Text("최신 확인").font(.caption)
                    }
                    .buttonStyle(.glass)
                    .controlSize(.small)
                    .disabled(updatingId != nil)
                }
            } else if item.installed {
                Pill(text: item.method == "app-managed" ? "앱 관리" : "설치됨", tint: .secondary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func load(fresh: Bool) async {
        guard let client = store.client else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            let env = try await client.get(
                "cli-tools",
                query: fresh ? ["fresh": "1"] : [:],
                as: ViewEnvelope<CliToolsPayload>.self
            )
            tools = env.data.tools
            checkedAt = env.data.checkedAt
            if fresh {
                // Also refresh dynamic model catalog when user manually checks CLI versions
                _ = try? await client.action("devstudio", "refreshModels", [:], as: JSONValue.self)
                await dev.reload()
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func runUpdate(tool: String) async {
        guard let client = store.client else { return }
        updatingId = tool
        error = nil
        statusBanner = nil
        defer { updatingId = nil }
        do {
            let env = try await client.post(
                "cli-tools/update",
                json: ["tool": .string(tool), "onlyOutdated": .bool(true)],
                as: ViewEnvelope<CliUpdatePayload>.self
            )
            let results = env.data.results
            let allOk = !results.isEmpty && results.allSatisfy(\.ok)
            let summary = results.map(\.message).joined(separator: " · ")
            statusBanner = (allOk, summary.isEmpty ? "업데이트를 완료했어요." : summary)
            await load(fresh: true)
        } catch {
            statusBanner = (false, "업데이트 실패: \(error.localizedDescription)")
        }
    }
}
