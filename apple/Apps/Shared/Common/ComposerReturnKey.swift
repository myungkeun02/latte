import SwiftUI
#if os(macOS)
import AppKit
import StudioCore
import UniformTypeIdentifiers

private func composerReturnAction(_ modifiers: EventModifiers) -> ComposerReturnPolicy.Action {
    ComposerReturnPolicy.action(
        shift: modifiers.contains(.shift), command: modifiers.contains(.command),
        option: modifiers.contains(.option), control: modifiers.contains(.control)
    )
}

@MainActor
private extension NSTextView {
    var isMultilineComposerField: Bool {
        let field = delegate as? NSTextField
        return ComposerReturnPolicy.isMultilineComposerField(
            isEditable: isEditable, isFieldEditor: isFieldEditor,
            usesSingleLineMode: field?.usesSingleLineMode, wraps: field?.cell?.wraps
        )
    }

    /// Return false to let AppKit deliver the event to the input method.
    func handleComposerReturn(_ action: ComposerReturnPolicy.Action, send: () -> Void) -> Bool {
        guard isMultilineComposerField, action != .passThrough else { return false }
        if hasMarkedText() {
            let range = markedRange(), whole = string as NSString
            guard range.location != NSNotFound, NSMaxRange(range) <= whole.length else { return false }
            let marked = ComposerReturnPolicy.markedReturn(
                for: action, inputSource: inputContext?.selectedKeyboardInputSource,
                markedText: whole.substring(with: range)
            )
            guard marked != .letInputMethodConfirm else { return false }
            unmarkText()
            inputContext?.discardMarkedText()
            if marked == .commitOnly {
                didChangeText()
                return true
            }
        }
        if action == .newline {
            // AppKit updates the binding and caret and posts the change notification.
            insertNewlineIgnoringFieldEditor(nil)
        } else {
            send()
        }
        return true
    }
}

/// AppKit may consume modified Return before SwiftUI receives it. Monitor only while
/// the composer is focused, leaving other windows and unrelated text fields alone.
private struct ComposerReturnKeyModifier: ViewModifier {
    let isFocused: Bool
    let send: () -> Void
    @Environment(\.appearsActive) private var appearsActive
    @State private var monitor: Any?

    func body(content: Content) -> some View {
        content
            .onChange(of: isFocused && appearsActive, initial: true) { _, active in
                if active { installMonitor() } else { removeMonitor() }
            }
            .onDisappear { removeMonitor() }
            .onKeyPress(.return, phases: .down) { press in
                guard isFocused, let tv = NSApp.keyWindow?.firstResponder as? NSTextView else { return .ignored }
                return tv.handleComposerReturn(composerReturnAction(press.modifiers), send: send) ? .handled : .ignored
            }
    }

    private func installMonitor() {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            guard event.keyCode == 36 || event.keyCode == 76, event.window == NSApp.keyWindow,
                  let tv = event.window?.firstResponder as? NSTextView, tv.isFieldEditor
            else { return event }
            let mods = event.modifierFlags
            let action = ComposerReturnPolicy.action(
                shift: mods.contains(.shift), command: mods.contains(.command),
                option: mods.contains(.option), control: mods.contains(.control)
            )
            // Send from the SwiftUI handler only, using the current draft and suggestion.
            guard action == .newline || (action == .send && tv.hasMarkedText()) else { return event }
            return tv.handleComposerReturn(action, send: {}) ? nil : event
        }
    }

    private func removeMonitor() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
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
    /// ↩ sends. ⇧↩, ⌥↩ and ⌘↩ insert a newline at the caret.
    func composerReturnKey(isFocused: Bool, send: @escaping () -> Void) -> some View {
        modifier(ComposerReturnKeyModifier(isFocused: isFocused, send: send))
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
