import Foundation

/// Return in a macOS composer, independent of AppKit and SwiftUI event types.
public enum ComposerReturnPolicy {
    public enum Action: Equatable, Sendable { case send, newline, passThrough }
    public enum MarkedReturn: Equatable, Sendable { case commitOnly, commitAndNewline, letInputMethodConfirm }

    /// Caps Lock, Fn and the numeric keypad don't change the editing shortcut.
    public static func action(shift: Bool, command: Bool, option: Bool, control: Bool) -> Action {
        guard !control else { return .passThrough }
        switch (shift, command, option) {
        case (false, false, false): return .send
        case (true, false, false), (false, true, false), (false, false, true): return .newline
        default: return .passThrough
        }
    }

    /// Only finish a composing Hangul syllable ourselves. Conversion candidates belong to the IME.
    public static func markedReturn(for action: Action, inputSource: String?, markedText: String) -> MarkedReturn {
        guard action != .passThrough,
              inputSource?.range(of: "korean", options: .caseInsensitive) != nil,
              !markedText.isEmpty, markedText.unicodeScalars.allSatisfy(isHangul)
        else { return .letInputMethodConfirm }
        return action == .newline ? .commitAndNewline : .commitOnly
    }

    private static func isHangul(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0xAC00...0xD7A3, 0x1100...0x11FF, 0x3130...0x318F, 0xA960...0xA97F, 0xD7B0...0xD7FF: true
        default: false
        }
    }

    /// SwiftUI's single-line fields can also report usesSingleLineMode == false.
    public static func isMultilineComposerField(
        isEditable: Bool, isFieldEditor: Bool, usesSingleLineMode: Bool?, wraps: Bool?
    ) -> Bool {
        guard isEditable else { return false }
        guard isFieldEditor else { return true }
        return usesSingleLineMode == false && wraps == true
    }
}
