import SwiftUI
#if os(macOS)
import AppKit
import UniformTypeIdentifiers

/// What Return does in a chat composer on the Mac (owner 2026-12-09: ⌘↩ is his newline, it used to send / select all).
/// ↩ sends, ⌘↩ puts a newline at the cursor, ⇧↩ (and ⌥↩) is left to the text field, which also adds a newline.
enum ComposerReturnAction: Equatable { case send, newline, passThrough }

func composerReturnAction(_ modifiers: EventModifiers) -> ComposerReturnAction {
    if modifiers.contains(.command) { return .newline }
    if modifiers.contains(.shift) || modifiers.contains(.option) { return .passThrough }
    return .send
}

/// ⌘↩ is a key equivalent, so AppKit offers it to the text field before SwiftUI's `onKeyPress` sees it: the field took it
/// as Return, ended editing and selected all its text (owner 2026-12-15). One app-wide key monitor puts the newline in
/// first, for multi-line composer fields only (a single-line field such as search keeps its own Return).
@MainActor
enum ComposerNewlineMonitor {
    private static var monitor: Any?
    private static var users = 0

    static func retain() {
        users += 1
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            // only ⌘ among the editing modifiers (Caps Lock, Fn and the keypad flag don't matter)
            let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
            guard event.keyCode == 36 || event.keyCode == 76, mods == .command,
                  let tv = event.window?.firstResponder as? NSTextView, tv.isEditable,
                  let field = tv.delegate as? NSTextField, !field.usesSingleLineMode, field.cell?.wraps == true
            else { return event }
            // finish a Korean syllable still being composed, so it stays in the text before the newline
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

/// Intercepts ⌘V and ⌃V at the AppKit keyDown level before `NSTextView` swallows the paste event.
/// When the clipboard holds Finder-copied files or image data, attaches them directly to the active composer;
/// when the clipboard holds plain text only, ⌘V passes through natively and ⌃V pastes plain text in a focused composer.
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
        if targets.isEmpty, let m = monitor {
            NSEvent.removeMonitor(m)
            monitor = nil
        }
    }

    private static func installIfNeeded() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            guard event.window == NSApp.keyWindow else { return event }
            // Key code 9 is physical 'V' across keyboard layouts (works even while Korean IME is active).
            let isV = event.keyCode == 9 || event.charactersIgnoringModifiers?.lowercased() == "v"
            guard isV else { return event }
            let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
            guard mods == .command || mods == .control else { return event }

            // Route to the focused composer first, or the active composer when no unrelated text field is editing.
            let focusedTarget = targets.last(where: { $0.isFocused() })
            let firstResponderIsText = (event.window?.firstResponder as? NSTextView)?.isEditable == true
            guard let target = focusedTarget ?? (firstResponderIsText ? nil : targets.last) else {
                return event
            }

            if let pasted = OutgoingFile.fromPasteboard(.general) {
                if !pasted.files.isEmpty || pasted.skipped > 0 {
                    target.onPaste(pasted.files, pasted.skipped)
                    return nil
                }
            }

            // For ⌃V inside a focused composer with plain text on the clipboard, paste plain text instead of Emacs page-down.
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
            .onAppear {
                ComposerPasteMonitor.register(id: targetId, isFocused: isFocused, onPaste: onPaste)
            }
            .onDisappear {
                ComposerPasteMonitor.unregister(id: targetId)
            }
    }
}

extension View {
    /// ↩ sends, ⌘↩ inserts a newline where the cursor is, ⇧↩ stays the field's own newline.
    func composerReturnKey(send: @escaping () -> Void) -> some View {
        onAppear { ComposerNewlineMonitor.retain() }
        .onDisappear { ComposerNewlineMonitor.release() }
        .onKeyPress(.return, phases: .down) { press in
            switch composerReturnAction(press.modifiers) {
            case .send: send(); return .handled
            case .newline:
                NSApp.sendAction(#selector(NSResponder.insertNewlineIgnoringFieldEditor(_:)), to: nil, from: nil)
                return .handled
            case .passThrough: return .ignored
            }
        }
    }

    /// Attaches clipboard images or Finder-copied files on ⌘V or ⌃V without letting NSTextView swallow the shortcut.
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
