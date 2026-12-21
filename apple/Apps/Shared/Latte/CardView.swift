import SwiftUI
import StudioCore

/// A decision card: buttons, selects and forms answered in one tap with live expiry and validation.
struct CardView: View {
    @Environment(AppStore.self) private var store
    @Environment(Router.self) private var router
    var card: AppEvent
    var compact: Bool
    var showRoom = false

    @State private var busy: String?
    @State private var reply = ""
    @State private var showReply = false
    @State private var formValues: [String: String] = [:]
    @State private var selections: [String: Set<String>] = [:]
    @State private var result: String?
    @State private var errorMessage: String?
    @State private var remember = false

    private var closed: AppEvent? { card.cardId.flatMap { store.closedCards[$0] } }
    private var accent: Color { card.p0 == true ? .orange : .accentColor }

    var body: some View {
        if closed == nil, card.expiresAt != nil {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                cardBody(now: ctx.date)
            }
        } else {
            cardBody(now: .now)
        }
    }

    private func cardBody(now: Date) -> some View {
        let isExpired = closed == nil && (card.expiresAt.map { $0 <= now } ?? false)
        let activeExpiry: Date? = (closed == nil && !isExpired) ? card.expiresAt : nil
        let effects = card.effectLabels ?? []

        return VStack(alignment: .leading, spacing: 12) {
            header

            if let note = card.note, !note.isEmpty {
                if compact {
                    Text(SystemNoteView.rich(note)).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
                } else {
                    MarkdownView(text: note, compact: true).font(.subheadline).foregroundStyle(.secondary)
                }
            }

            if !effects.isEmpty || activeExpiry != nil {
                HStack(alignment: .center, spacing: 8) {
                    if !effects.isEmpty {
                        TodoFlow(spacing: 6, lineSpacing: 6) {
                            ForEach(effects, id: \.self) { StudioBadge(text: $0, symbol: icon(for: $0), tint: tint(for: $0)) }
                        }
                    }
                    Spacer(minLength: 4)
                    if let exp = activeExpiry {
                        Text(Self.remainingLabel(until: exp, now: now))
                            .font(.caption2.weight(.medium))
                            .monospacedDigit()
                            .foregroundStyle(exp.timeIntervalSince(now) <= 30 ? .orange : .secondary)
                            .fixedSize()
                    }
                }
            }

            if let closed {
                Label(closedLabel(closed), systemImage: closed.state == "denied" ? "xmark.circle.fill" : "checkmark.circle.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(closed.state == "denied" ? .red : .green)
            } else if isExpired {
                Label("시간이 지나 만료됐어요", systemImage: "clock.badge.exclamationmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
            } else {
                if let errorMessage {
                    StudioBanner(message: errorMessage, symbol: "exclamationmark.triangle.fill", tint: .red) {
                        self.errorMessage = nil
                    }
                }
                if let form = card.form {
                    formView(form)
                } else {
                    ForEach(card.selects ?? []) { s in selectView(s) }
                    optionsView
                }
                if let offer = card.remember, store.capabilities.has("remember") {
                    Toggle(isOn: $remember) {
                        VStack(alignment: .leading, spacing: 1) {
                            Text(offer.label).font(.footnote.weight(.semibold))
                            if let d = offer.detail { Text(d).font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                    .toggleStyle(.switch)
                    .controlSize(.small)
                }
                if let result { Text(result).font(.footnote).foregroundStyle(.secondary) }
            }
        }
        .padding(14)
        .studioElevated(cornerRadius: StudioRadius.card, tint: accent)
        .animation(.snappy, value: closed?.seq)
        .animation(.snappy, value: isExpired)
        .animation(.snappy, value: errorMessage)
    }

    private static func remainingLabel(until exp: Date, now: Date) -> String {
        let secs = max(0, Int(exp.timeIntervalSince(now).rounded(.up)))
        if secs >= 3600 { return "\(secs / 3600)시간 \((secs % 3600) / 60)분 남음" }
        if secs >= 60 { return "\(secs / 60)분 \(secs % 60)초 남음" }
        return "\(secs)초 남음"
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: card.p0 == true ? "exclamationmark.shield.fill" : "questionmark.bubble.fill")
                .font(.title3).foregroundStyle(accent)
            VStack(alignment: .leading, spacing: 2) {
                Text(card.summary ?? "확인 요청").font(.headline)
                HStack(spacing: 4) {
                    if let a = card.author { Text(a.name) }
                    if showRoom, let ch = card.channel, !ch.isEmpty {
                        Text("·")
                        Button(ch) { router.open(room: ch) }.buttonStyle(.plain).foregroundStyle(.tint)
                    }
                    Text("·")
                    Text(card.at.shortLabel)
                }
                .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private var optionsView: some View {
        let options = card.options ?? []
        VStack(spacing: 8) {
            if options.isEmpty {
                HStack(spacing: 8) {
                    decisionButton("거절", "deny", systemImage: "xmark", prominent: false)
                    decisionButton("승인", "approve", systemImage: "checkmark", prominent: true)
                }
            } else {
                ForEach(options) { o in
                    Button {
                        Task { await answer(["option": .string(o.id)], key: o.id) }
                    } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(o.label).font(.subheadline.weight(.semibold))
                                    .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                                if let d = o.detail {
                                    Text(d).font(.caption).opacity(0.8)
                                        .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            Spacer()
                            if busy == o.id { ProgressView().controlSize(.small) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.glass)
                    .tint(o.isDanger ? .red : o.isPrimary ? accent : nil)
                    .disabled(busy != nil)
                }
            }
            if card.freeText != false && card.form == nil {
                if showReply {
                    CardDirectReply(reply: $reply, isBusy: busy != nil) {
                        Task { await answer(["text": .string(reply)], key: "text") }
                    }
                } else {
                    Button("직접 답하기", systemImage: "square.and.pencil") { withAnimation { showReply = true } }
                        .font(.footnote).buttonStyle(.borderless)
                }
            }
        }
    }

    private func decisionButton(_ label: String, _ decision: String, systemImage: String, prominent: Bool) -> some View {
        Button {
            Task { await answer(["decision": .string(decision)], key: decision) }
        } label: {
            HStack(spacing: 6) {
                if busy == decision { ProgressView().controlSize(.small) }
                else { Image(systemName: systemImage).font(.subheadline.weight(.bold)) }
                Text(label).font(.body.weight(prominent ? .semibold : .regular)).lineLimit(1).minimumScaleFactor(0.85)
            }
            .frame(maxWidth: .infinity, minHeight: 32)
        }
        .tint(prominent ? accent : nil)
        .if(prominent) { $0.buttonStyle(.glassProminent) }
        .if(!prominent) { $0.buttonStyle(.glass) }
        .disabled(busy != nil)
    }

    private func selectView(_ s: CardSelect) -> some View {
        let minCount = max(1, s.min ?? 1)
        let maxCount = max(minCount, s.max ?? 1)
        let multi = maxCount > 1
        let chosen = selections[s.id, default: []]
        let isValidCount = chosen.count >= minCount && chosen.count <= maxCount

        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(s.placeholder ?? "골라 주세요").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                Spacer()
                if multi {
                    Text("\(chosen.count)/\(maxCount)")
                        .font(.caption2.weight(.semibold)).monospacedDigit()
                        .foregroundStyle(isValidCount ? Color.secondary : Color.orange)
                }
            }
            ForEach(s.choices) { c in
                let on = chosen.contains(c.id)
                let blockedByMax = multi && !on && chosen.count >= maxCount
                Button {
                    var set = selections[s.id, default: []]
                    if on {
                        set.remove(c.id)
                    } else if multi {
                        guard set.count < maxCount else { return }
                        set.insert(c.id)
                    } else {
                        set = [c.id]
                    }
                    selections[s.id] = set
                } label: {
                    HStack {
                        Image(systemName: on ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(on ? Color.accentColor : .secondary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(c.label).font(.subheadline).fixedSize(horizontal: false, vertical: true)
                            if let d = c.description { Text(d).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                        }
                        Spacer()
                    }
                    .padding(.horizontal, 8).padding(.vertical, 7)
                    .background(on ? Color.accentColor.opacity(0.10) : Color.clear, in: .rect(cornerRadius: StudioRadius.control))
                    .contentShape(.rect(cornerRadius: StudioRadius.control))
                }
                .buttonStyle(.plain)
                .opacity(blockedByMax ? 0.45 : 1)
                .disabled(blockedByMax || busy != nil)
                .desktopHoverHighlight(cornerRadius: StudioRadius.control)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
            if minCount > 1 && chosen.count < minCount {
                Text("최소 \(minCount)개를 골라 주세요.")
                    .font(.caption2).foregroundStyle(.orange)
            }
            Button {
                Task { await answer(["select": ["id": .string(s.id), "values": .array(chosen.map { .string($0) })]], key: s.id) }
            } label: {
                busyLabel("고르기", key: s.id)
            }
            .buttonStyle(.glassProminent)
            .disabled(busy != nil || !isValidCount)
        }
    }

    private func formView(_ form: CardForm) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(form.title).font(.subheadline.weight(.semibold))
            ForEach(form.fields) { f in
                let binding = Binding(get: { formValues[f.id] ?? f.value ?? "" }, set: { formValues[f.id] = $0 })
                Group {
                    if f.secret == true { SecureField(f.label, text: binding) }
                    else { TextField(f.label, text: binding, axis: f.multiline == true ? .vertical : .horizontal).lineLimit(f.multiline == true ? 3...8 : 1...1) }
                }
                .padding(10)
                .studioGlassFloating(cornerRadius: StudioRadius.control, interactive: true)
            }
            Button {
                var fields: [String: JSONValue] = [:]
                for f in form.fields { fields[f.id] = .string(formValues[f.id] ?? f.value ?? "") }
                Task { await answer(["form": ["id": .string(form.id), "fields": .object(fields)]], key: "form") }
            } label: {
                busyLabel("보내기", key: "form")
            }
            .buttonStyle(.glassProminent)
            .disabled(busy != nil || form.fields.contains { $0.required == true && (formValues[$0.id] ?? $0.value ?? "").isEmpty })
        }
    }

    private func busyLabel(_ label: String, key: String) -> some View {
        HStack(spacing: 6) {
            if busy == key { ProgressView().controlSize(.small) }
            Text(label)
        }
    }

    private func answer(_ body: [String: JSONValue], key: String) async {
        guard busy == nil, let id = card.cardId else { return }
        var payload = body
        if remember { payload["remember"] = .bool(true) }
        busy = key
        errorMessage = nil
        defer { busy = nil }
        Haptics.tap()
        switch await store.answerCardResult(id, payload) {
        case .success(let r):
            result = r.reply
            if r.state != "open" {
                Haptics.success()
                if remember { store.toast = "앞으로 이런 일은 알아서 할게요." }
            }
        case .failure(let err):
            if !(err is CancellationError) {
                errorMessage = err.localizedDescription
            }
        }
    }

    private func closedLabel(_ e: AppEvent) -> String {
        if let a = e.answer, !a.isEmpty { return "답함: \(a)" }
        switch e.state {
        case "approved": return "승인했어요"
        case "denied": return "하지 않기로 했어요"
        case "expired": return "시간이 지나 닫혔어요"
        default: return "처리됐어요"
        }
    }

    private func icon(for label: String) -> String {
        switch label {
        case "보내기": "paperplane"
        case "지우기": "trash"
        case "저장": "square.and.arrow.down"
        default: "eye"
        }
    }

    private func tint(for label: String) -> Color {
        switch label {
        case "지우기": .red
        case "보내기": .blue
        default: .secondary
        }
    }
}

private struct CardDirectReply: View {
    @Environment(AppStore.self) private var store
    @Binding var reply: String
    var isBusy: Bool
    var onSend: () -> Void
    @State private var voice = VoiceInputController()

    var body: some View {
        VStack(spacing: 6) {
            VoiceStatusBar(
                voice: voice,
                canUseServerFallback: store.client != nil && store.capabilities.has("dictation"),
                showAutoSendToggle: false,
                onFallbackStart: { startVoice(holdToTalk: false, forceServerFallback: true) }
            )
            HStack(alignment: .bottom, spacing: 6) {
                TextField("직접 답하기", text: $reply, axis: .vertical).lineLimit(1...4)
                    .padding(10)
                    .studioGlassFloating(cornerRadius: StudioRadius.card, interactive: true)
                VoiceMicButton(
                    voice: voice, compact: true, allowAutoSend: false, showShortcutHint: false,
                    onStart: { startVoice(holdToTalk: $0) },
                    onStop: { _ in voice.stop(autoSendTrigger: false) }
                )
                Button("보내기") { submit() }
                    .buttonStyle(.glassProminent)
                    .disabled(reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isBusy || voice.isBusyFinishing)
            }
        }
        .animation(.snappy, value: voice.state)
        .composerVoice(
            voice, text: $reply, client: { store.client },
            canUseServerFallback: { store.capabilities.has("dictation") },
            onSubmit: {}, enableShortcut: false, allowAutoSend: false
        )
    }

    private func startVoice(holdToTalk: Bool, forceServerFallback: Bool = false) {
        voice.start(
            baseText: reply, autoSend: false, holdToTalk: holdToTalk,
            client: { store.client }, canUseServerFallback: { store.capabilities.has("dictation") },
            onTextChange: { reply = $0 }, onAutoSend: nil, forceServerFallback: forceServerFallback
        )
    }

    private func submit() {
        guard !isBusy, !voice.isBusyFinishing else { return }
        if voice.isActive { voice.stopForBackground() }
        guard !reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        onSend()
    }
}
