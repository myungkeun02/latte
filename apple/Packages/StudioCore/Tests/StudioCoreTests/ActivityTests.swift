import XCTest
@testable import StudioCore

final class ActivityTests: XCTestCase {
    func testMalformedCardReplyNeverFallsBackToChat() {
        for category in ["AX_CARD", "AX_OPEN"] {
            for info: [AnyHashable: Any] in [["channel": ""], ["cardId": 13], ["cardId": " "]] {
                let target = NotificationTarget(category: category, userInfo: info)
                XCTAssertEqual(target.route, .section("approvals"))
                XCTAssertNil(target.reply)
            }
        }
        XCTAssertNil(NotificationTarget(category: "AX_MSG", userInfo: ["channel": 42]).reply)
        XCTAssertNil(NotificationTarget(category: "AX_MSG", userInfo: ["cardId": 42, "channel": "room"]).reply)
        XCTAssertEqual(NotificationTarget(category: "AX_MSG", userInfo: ["channel": "팀"]).reply, .room("팀"))
        XCTAssertEqual(NotificationTarget(category: "AX_MSG", userInfo: ["channel": ""]).reply, .room(""))
    }

    func testSessionTapAndCardReplyHaveSeparateDestinations() {
        let target = NotificationTarget(category: "AX_CARD", userInfo: ["devSession": "s/a?#", "cardId": "c"])
        XCTAssertEqual(target.route.deepLinkURL, "axstudio://dev/s%2Fa%3F%23")
        XCTAssertEqual(target.reply, .card("c"))
    }

    func testActivityStartSurvivesRelaunchButNotAnIdleInterval() {
        var clock = LiveActivityClock()
        let original = Date(timeIntervalSince1970: 100)
        let now = original.addingTimeInterval(300)
        clock.sync(runningIDs: ["a", "b"], restoredID: "a", restoredStart: original, now: now)
        XCTAssertEqual(clock.start(for: "a"), original)
        XCTAssertEqual(clock.start(for: "b"), now)
        clock.sync(runningIDs: ["b"], now: now.addingTimeInterval(10))
        XCTAssertNil(clock.start(for: "a"))
        let restart = now.addingTimeInterval(20)
        clock.sync(runningIDs: ["a", "b"], now: restart)
        XCTAssertEqual(clock.start(for: "a"), restart)
        XCTAssertEqual(clock.start(for: "b"), now)
    }
}
