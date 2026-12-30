import XCTest
import StudioCore

final class ComposerReturnPolicyTests: XCTestCase {
    private typealias Policy = ComposerReturnPolicy
    private let korean = "com.apple.inputmethod.Korean.2SetKorean"

    func testAllEditingModifierCombinations() {
        for bits in 0..<16 {
            let action = Policy.action(
                shift: bits & 1 != 0, command: bits & 2 != 0,
                option: bits & 4 != 0, control: bits & 8 != 0
            )
            switch bits {
            case 0: XCTAssertEqual(action, .send)
            case 1, 2, 4: XCTAssertEqual(action, .newline)
            default: XCTAssertEqual(action, .passThrough, "modifier mask \(bits)")
            }
        }
    }

    func testPlainReturnCommitsHangulWithoutSending() {
        for text in ["녕", "ㄱ", "녕", "안녕"] {
            XCTAssertEqual(Policy.markedReturn(for: .send, inputSource: korean, markedText: text), .commitOnly)
        }
        XCTAssertEqual(
            Policy.markedReturn(for: .passThrough, inputSource: korean, markedText: "녕"), .letInputMethodConfirm
        )
    }

    func testEachNewlineShortcutCommitsHangulFirst() {
        let shortcuts = [
            Policy.action(shift: true, command: false, option: false, control: false),
            Policy.action(shift: false, command: true, option: false, control: false),
            Policy.action(shift: false, command: false, option: true, control: false),
        ]
        for action in shortcuts {
            XCTAssertEqual(Policy.markedReturn(for: action, inputSource: korean, markedText: "녕"), .commitAndNewline)
        }
    }

    func testConversionAndUnknownMarkedTextStayWithInputMethod() {
        let cases: [(String?, String)] = [
            ("com.apple.inputmethod.Japanese", "かな"), ("com.apple.inputmethod.SCIM", "zhong"),
            (korean, "韓"), (korean, "한字"), (korean, ""), (nil, "한"), ("other", "한"),
        ]
        for (source, text) in cases {
            for action in [Policy.Action.send, .newline] {
                XCTAssertEqual(
                    Policy.markedReturn(for: action, inputSource: source, markedText: text),
                    .letInputMethodConfirm, "\(text) with \(action)"
                )
            }
        }
    }

    func testFieldEditorMustBeEditableAndWrapEvenWhenSingleLineModeIsOff() {
        func eligible(_ singleLine: Bool?, _ wraps: Bool?, editable: Bool = true) -> Bool {
            Policy.isMultilineComposerField(
                isEditable: editable, isFieldEditor: true, usesSingleLineMode: singleLine, wraps: wraps
            )
        }
        XCTAssertTrue(eligible(false, true))
        XCTAssertFalse(eligible(false, false))
        XCTAssertFalse(eligible(true, true))
        XCTAssertFalse(eligible(false, true, editable: false))
        XCTAssertFalse(eligible(nil, nil))
        XCTAssertFalse(eligible(false, nil))
    }

    func testStandaloneComposerRequiresEditableTextView() {
        for editable in [false, true] {
            XCTAssertEqual(Policy.isMultilineComposerField(
                isEditable: editable, isFieldEditor: false, usesSingleLineMode: nil, wraps: nil
            ), editable)
        }
    }
}
