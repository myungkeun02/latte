import SwiftUI
#if os(macOS)
import AppKit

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
}
#endif
