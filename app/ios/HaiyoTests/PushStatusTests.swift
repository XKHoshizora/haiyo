import XCTest
@testable import Haiyo

/// `hello` waits for the notification permission at most `PushStatus.cap`. Measured (2026-12-05): right after the
/// simulator booted, the system took 32 s to answer while its notification service started, and `hello` with it; the
/// page kept its old keyboard mode for those 32 s, as it does until `hello` says which build it is in.
final class PushStatusTests: XCTestCase {
    private var suite = ""
    private var store: UserDefaults!

    override func setUp() {
        suite = "PushStatusTests-\(UUID().uuidString)"
        store = UserDefaults(suiteName: suite)
    }

    override func tearDown() {
        store.removePersistentDomain(forName: suite)
    }

    /// The system's answer, given by the test when it chooses.
    private final class Pending {
        var answer: ((String) -> Void)?
        var asked = 0
    }

    func testAnAnswerWithinTheCapIsGivenAndRemembered() {
        let status = PushStatus(store: store) { $0("denied") }
        var given: [String] = []
        status.current(within: 0.2) { given.append($0) }
        XCTAssertEqual(given, ["denied"])
        XCTAssertEqual(store.string(forKey: PushStatus.storeKey), "denied")
        XCTAssertEqual(PushStatus.lastKnown(in: store), "denied")
    }

    func testASlowAnswerGivesTheLastKnownValueAtTheCap() {
        store.set("granted", forKey: PushStatus.storeKey)
        let pending = Pending()
        let status = PushStatus(store: store) { pending.asked += 1; pending.answer = $0 }
        var given: [String] = []
        let capped = expectation(description: "answered at the cap")
        status.current(within: 0.05) { given.append($0); capped.fulfill() }
        XCTAssertEqual(given, [], "nothing before the cap")
        wait(for: [capped], timeout: 2)
        XCTAssertEqual(given, ["granted"])
        XCTAssertEqual(pending.asked, 1)
    }

    /// The system's answer that comes after the cap is not given a second time; it is what the next `hello` says.
    func testALateAnswerIsRememberedButNotGivenAgain() {
        store.set("granted", forKey: PushStatus.storeKey)
        let pending = Pending()
        let status = PushStatus(store: store) { pending.answer = $0 }
        var given: [String] = []
        let capped = expectation(description: "answered at the cap")
        status.current(within: 0.05) { given.append($0); capped.fulfill() }
        wait(for: [capped], timeout: 2)
        pending.answer?("denied")
        XCTAssertEqual(given, ["granted"])
        XCTAssertEqual(PushStatus.lastKnown(in: store), "denied")
    }

    /// An answer within the cap is given once: the cap that runs out after it gives nothing more.
    func testTheCapAfterAnAnswerGivesNothing() {
        let pending = Pending()
        let status = PushStatus(store: store) { pending.answer = $0 }
        var given: [String] = []
        status.current(within: 0.05) { given.append($0) }
        pending.answer?("granted")
        let past = expectation(description: "past the cap")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { past.fulfill() }
        wait(for: [past], timeout: 2)
        XCTAssertEqual(given, ["granted"])
    }

    /// Before the system has ever answered (a new install has asked nobody yet) the value is `notDetermined`, and
    /// anything else in the store is read as that too.
    func testWithNothingKnownTheCapGivesNotDetermined() {
        let status = PushStatus(store: store) { _ in }
        var given: [String] = []
        let capped = expectation(description: "answered at the cap")
        status.current(within: 0.05) { given.append($0); capped.fulfill() }
        wait(for: [capped], timeout: 2)
        XCTAssertEqual(given, ["notDetermined"])
        store.set("maybe", forKey: PushStatus.storeKey)
        XCTAssertEqual(PushStatus.lastKnown(in: store), "notDetermined")
        store.set(3, forKey: PushStatus.storeKey)
        XCTAssertEqual(PushStatus.lastKnown(in: store), "notDetermined")
    }

    /// Only the three words of the bridge are given, whatever the system's answer is turned into.
    func testOnlyTheBridgesWordsAreGiven() {
        let status = PushStatus(store: store) { $0("authorized") }
        var given: [String] = []
        status.current(within: 0.2) { given.append($0) }
        XCTAssertEqual(given, ["notDetermined"])
    }

    /// The cap is short next to the page's own limit for `hello` (8 s): the page learns the build at once.
    func testTheCapIsShort() {
        XCTAssertGreaterThan(PushStatus.cap, 0)
        XCTAssertLessThanOrEqual(PushStatus.cap, 0.5)
    }
}
