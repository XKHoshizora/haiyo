import Foundation

/// The notification permission as `hello` gives it: "granted", "denied" or "notDetermined". `hello` waits for the
/// system's answer at most `cap`, then gives the last answer it had (kept across launches; `notDetermined` before the
/// first, as on a new install, which has asked nobody yet). The page learns the build from the same reply and chooses
/// its keyboard mode from it, so the reply must not wait on the permission: right after the simulator booted the
/// system took 32 s to answer (2026-12-05). An answer that comes after the cap is kept for the next `hello` (each
/// page load asks, and the page asks again on a resume); it is not given twice. Used on the main queue: `fetch`
/// answers there.
final class PushStatus {
    static let cap: TimeInterval = 0.3
    static let storeKey = "haiyo.pushStatus"
    static let words: Set<String> = ["granted", "denied", "notDetermined"]

    private let store: UserDefaults
    private let fetch: (@escaping (String) -> Void) -> Void

    init(store: UserDefaults = .standard, fetch: @escaping (@escaping (String) -> Void) -> Void) {
        self.store = store
        self.fetch = fetch
    }

    /// The last answer the system gave, as one of the bridge's words.
    static func lastKnown(in store: UserDefaults) -> String {
        word(store.object(forKey: storeKey) as? String)
    }

    private static func word(_ value: String?) -> String {
        value.flatMap { words.contains($0) ? $0 : nil } ?? "notDetermined"
    }

    /// Calls `completion` exactly once: with the system's answer if it comes within `cap`, else with the last known.
    func current(within cap: TimeInterval = PushStatus.cap, completion: @escaping (String) -> Void) {
        var given: String?
        let store = store
        fetch { value in
            let word = Self.word(value)
            store.set(word, forKey: Self.storeKey)
            if let given {
                ShellLog.note("push-status-late", ("changed", .flag(word != given)))
                return
            }
            given = word
            completion(word)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + cap) {
            guard given == nil else { return }
            let word = Self.lastKnown(in: store)
            given = word
            ShellLog.note("push-status-capped")
            completion(word)
        }
    }
}
