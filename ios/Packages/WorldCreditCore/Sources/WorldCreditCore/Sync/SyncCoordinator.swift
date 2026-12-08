import Foundation

/// Shares one complete sync cycle, including local refresh work, between foreground and push callers.
/// Also supports debounced, coalesced background scheduling with trailing dirty-flag replay so rapid
/// local writes never lose a sync pass when they land while another cycle is in flight.
@MainActor
public final class SyncCoordinator {
    public static let defaultBackgroundDebounceNanoseconds: UInt64 = 300_000_000

    private var inFlight: Task<Void, Error>?
    private var inFlightID: UUID?
    private var debounceTask: Task<Void, Never>?
    private var debounceID: UUID?
    private var needsTrailingSync = false
    private var trailingOperation: (@MainActor () async throws -> Void)?
    private let defaultDebounceNanoseconds: UInt64

    public init(defaultDebounceNanoseconds: UInt64 = SyncCoordinator.defaultBackgroundDebounceNanoseconds) {
        self.defaultDebounceNanoseconds = defaultDebounceNanoseconds
    }

    /// Immediate single-flight execution (used by foreground pull-to-refresh, login, initial load).
    /// Joiners share the current cycle's result; their operation is intentionally not run.
    /// Cancelling a waiter does not cancel the unstructured task or interrupt Task.value:
    /// inFlight stays occupied until the complete cycle has actually returned or thrown.
    public func perform(_ operation: @escaping @MainActor () async throws -> Void) async throws {
        // Explicit immediate sync subsumes any pending debounced background trigger.
        cancelPendingDebounce()
        if let inFlight {
            try await inFlight.value
            return
        }
        let id = UUID()
        let task = Task { try await operation() }
        inFlight = task
        inFlightID = id
        defer {
            // 登出 detach 后新任务可启动；旧任务结束不能清掉新任务的句柄。
            if inFlightID == id {
                inFlight = nil
                inFlightID = nil
                drainTrailingSyncIfNeeded()
            }
        }
        try await task.value
    }

    /// Schedules a debounced background sync. Rapid writes within the debounce window coalesce into
    /// a single sync; writes arriving while a sync is already in flight set a dirty flag so one
    /// trailing cycle runs automatically once the current cycle completes.
    public func scheduleBackground(
        debounceNanoseconds: UInt64? = nil,
        _ operation: @escaping @MainActor () async throws -> Void
    ) {
        let delay = debounceNanoseconds ?? defaultDebounceNanoseconds
        if inFlight != nil {
            needsTrailingSync = true
            trailingOperation = operation
            return
        }
        cancelPendingDebounce()
        let id = UUID()
        debounceID = id
        debounceTask = Task { @MainActor [weak self] in
            if delay > 0 {
                try? await Task.sleep(nanoseconds: delay)
            }
            guard !Task.isCancelled, let self, self.debounceID == id else { return }
            self.debounceTask = nil
            self.debounceID = nil
            _ = try? await self.perform(operation)
        }
    }

    /// 取消并移交旧任务的所有权。登出必须保存并等待返回值，不能只 detach。
    public func cancelInFlight() -> Task<Void, Error>? {
        cancelPendingDebounce()
        needsTrailingSync = false
        trailingOperation = nil
        let task = inFlight
        task?.cancel()
        inFlight = nil
        inFlightID = nil
        return task
    }

    private func cancelPendingDebounce() {
        debounceTask?.cancel()
        debounceTask = nil
        debounceID = nil
    }

    private func drainTrailingSyncIfNeeded() {
        guard needsTrailingSync, let op = trailingOperation else { return }
        needsTrailingSync = false
        trailingOperation = nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            _ = try? await self.perform(op)
        }
    }
}
