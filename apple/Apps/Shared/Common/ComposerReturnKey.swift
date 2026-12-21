import SwiftUI
#if os(macOS)
import AppKit
import UniformTypeIdentifiers

/// Return-key behavior for macOS chat composers: ↩ sends, ⌘↩ inserts a newline, ⇧↩/⌥↩ passes through.
enum ComposerReturnAction: Equatable { case send, newline, passThrough }

func composerReturnAction(_ modifiers: EventModifiers) -> ComposerReturnAction {
    if modifiers.contains(.command) { return .newline }
    if modifiers.contains(.shift) || modifiers.contains(.option) { return .passThrough }
    return .send
}

/// Intercepts ⌘↩ at the AppKit keyDown level for multi-line composer fields so it inserts a newline
/// instead of ending field editing.
@MainActor
enum ComposerNewlineMonitor {
    private static var monitor: Any?
    private static var users = 0

    static func retain() {
        users += 1
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
            guard event.keyCode == 36 || event.keyCode == 76, mods == .command,
                  let tv = event.window?.firstResponder as? NSTextView, tv.isEditable,
                  let field = tv.delegate as? NSTextField, !field.usesSingleLineMode, field.cell?.wraps == true
            else { return event }
            if tv.hasMarkedText() { tv.unmarkText(); tv.inputContext?.discardMarkedText() }
            tv.insertNewlineIgnoringFieldEditor(nil)
            return nil
        }
    }

    static func release() {
        users = max(0, users - 1)
        if users == 0, let m = monitor { NSEvent.removeMonitor(m); monitor = nil }
    }
}

/// Intercepts ⌘V and ⌃V at the AppKit keyDown level before `NSTextView` swallows attachment pastes.
/// Only performs fast metadata checks on `@MainActor`; disk reads and image re-encoding run on a detached task.
@MainActor
enum ComposerPasteMonitor {
    struct Target {
        let id: UUID
        var isFocused: () -> Bool
        var onPaste: ([OutgoingFile], Int) -> Void
    }

    private static var monitor: Any?
    private static var targets: [Target] = []

    static func register(id: UUID, isFocused: @escaping () -> Bool, onPaste: @escaping ([OutgoingFile], Int) -> Void) {
        if let idx = targets.firstIndex(where: { $0.id == id }) {
            targets[idx].isFocused = isFocused
            targets[idx].onPaste = onPaste
        } else {
            targets.append(Target(id: id, isFocused: isFocused, onPaste: onPaste))
        }
        installIfNeeded()
    }

    static func unregister(id: UUID) {
        targets.removeAll { $0.id == id }
        if targets.isEmpty, let m = monitor { NSEvent.removeMonitor(m); monitor = nil }
    }

    private static func installIfNeeded() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            guard event.window == NSApp.keyWindow else { return event }
            // Key code 9 is physical 'V' across keyboard layouts (works while Korean/CJK IME is active).
            guard event.keyCode == 9 || event.charactersIgnoringModifiers?.lowercased() == "v" else { return event }
            let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
            guard mods == .command || mods == .control else { return event }

            let focusedTarget = targets.last(where: { $0.isFocused() })
            let firstResponderIsText = (event.window?.firstResponder as? NSTextView)?.isEditable == true
            guard let target = focusedTarget ?? (firstResponderIsText ? nil : targets.last) else { return event }

            // Fast O(1) pasteboard type check on MainActor; offload actual file I/O & JPEG encoding.
            if OutgoingFile.hasPasteboardAttachment(.general) {
                let onPaste = target.onPaste
                let changeCount = NSPasteboard.general.changeCount
                Task.detached(priority: .userInitiated) {
                    guard let pasted = OutgoingFile.fromPasteboard(.general, expectedChangeCount: changeCount),
                          !pasted.files.isEmpty || pasted.skipped > 0 else { return }
                    await MainActor.run { onPaste(pasted.files, pasted.skipped) }
                }
                return nil
            }

            // For ⌃V inside a focused composer with plain text, paste plain text instead of Emacs page-down.
            if mods == .control,
               focusedTarget != nil,
               let tv = event.window?.firstResponder as? NSTextView, tv.isEditable,
               NSPasteboard.general.string(forType: .string) != nil {
                if tv.hasMarkedText() { tv.unmarkText(); tv.inputContext?.discardMarkedText() }
                tv.pasteAsPlainText(nil)
                return nil
            }
            return event
        }
    }
}

private struct ComposerClipboardPasteModifier: ViewModifier {
    var isFocused: () -> Bool
    var onPaste: ([OutgoingFile], Int) -> Void
    @State private var targetId = UUID()

    func body(content: Content) -> some View {
        content
            .onAppear { ComposerPasteMonitor.register(id: targetId, isFocused: isFocused, onPaste: onPaste) }
            .onDisappear { ComposerPasteMonitor.unregister(id: targetId) }
    }
}

extension View {
    /// ↩ sends (unless Korean/CJK IME has active marked text), ⌘↩ inserts a newline, ⇧↩ passes through.
    func composerReturnKey(send: @escaping () -> Void) -> some View {
        onAppear { ComposerNewlineMonitor.retain() }
            .onDisappear { ComposerNewlineMonitor.release() }
            .onKeyPress(.return, phases: .down) { press in
                switch composerReturnAction(press.modifiers) {
                case .send:
                    if (NSApp.keyWindow?.firstResponder as? NSTextView)?.hasMarkedText() == true { return .ignored }
                    send()
                    return .handled
                case .newline:
                    NSApp.sendAction(#selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)), to: nil, from: nil)
                    return .handled
                case .passThrough:
                    return .ignored
                }
            }
    }

    /// Attaches clipboard images or Finder-copied files on ⌘V / ⌃V without blocking the main thread.
    func composerClipboardPaste(
        isFocused: @escaping () -> Bool,
        onPaste: @escaping ([OutgoingFile], Int) -> Void
    ) -> some View {
        modifier(ComposerClipboardPasteModifier(isFocused: isFocused, onPaste: onPaste))
    }
}
#else
extension View {
    func composerClipboardPaste(
        isFocused: @escaping () -> Bool,
        onPaste: @escaping ([OutgoingFile], Int) -> Void
    ) -> some View {
        self
    }
}
#endif
