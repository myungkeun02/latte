import Foundation

/// Pure helpers for Chat ↔ Terminal continuity and structured terminal-log extraction.
public enum DevTerminalBridge {
    public enum AttachMode: String, Sendable {
        case shellOnly
        case resumeCLI
    }

    public enum LaunchDecision: Equatable, Sendable {
        case confirmBusyFirst
        case confirmReplaceLiveShell
        case launchImmediately
    }

    /// Determines whether launching a new SSH shell requires a busy-turn warning or live-shell replace confirmation
    /// so an already running CLI/vim/build process is never silently terminated with SIGHUP.
    public static func launchDecision(isBusy: Bool, hasLiveShell: Bool, forceNew: Bool, checkBusy: Bool) -> LaunchDecision {
        if checkBusy && isBusy { return .confirmBusyFirst }
        if forceNew && hasLiveShell { return .confirmReplaceLiveShell }
        return .launchImmediately
    }

    public struct LogEntry: Identifiable, Hashable, Sendable {
        public var id: String
        public var turnId: String
        public var toolId: String
        public var toolName: String
        public var summary: String
        public var input: String?
        public var output: String?
        public var status: String
        public var at: Date
        public var isCommand: Bool
        public var isError: Bool

        public init(id: String, turnId: String, toolId: String, toolName: String, summary: String, input: String?, output: String?, status: String, at: Date, isCommand: Bool, isError: Bool) {
            self.id = id; self.turnId = turnId; self.toolId = toolId; self.toolName = toolName; self.summary = summary
            self.input = input; self.output = output; self.status = status; self.at = at
            self.isCommand = isCommand; self.isError = isError
        }
    }

    /// Strips ASCII C0 (`< 0x20`), DEL (`0x7F`), and C1 (`0x80...0x9F`, e.g. 8-bit CSI `0x9B`) control characters
    /// so TTY signals (`^C`, `^U`, `^D`, `\r`, `\n`) and escape sequences can never break out of shell quoting.
    public static func stripControlChars(_ value: String) -> String {
        String(value.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F && !(0x80...0x9F).contains($0.value) })
    }

    /// POSIX single-quote escaping safe for zsh/bash/sh and PTY input.
    public static func shellSingleQuote(_ value: String) -> String {
        let clean = stripControlChars(value)
        return "'" + clean.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    /// Validates a CLI session ID before placing it into a resume command.
    public static func safeCliSessionId(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = stripControlChars(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("-"),
              trimmed.wholeMatch(of: /^[A-Za-z0-9._:-]{1,128}$/) != nil else { return nil }
        return trimmed
    }

    /// Canonical CLI command to run on the Mac to attach to `sessionId`.
    public static func cliShortcutCommand(for sessionId: String) -> String {
        "ax dev attach \(shellSingleQuote(sessionId))"
    }

    /// Builds a safe interactive shell command from structured `(cwd, vendor, cliSessionId)` fields — never executes
    /// an unvalidated raw command string from the network.
    public static func attachShellCommand(for session: DevSession, mode: AttachMode) -> String? {
        let rawCwd = (session.attach?.cwd ?? session.repoPath).trimmingCharacters(in: .whitespacesAndNewlines)
        let cwd = stripControlChars(rawCwd)
        guard !cwd.isEmpty else { return nil }
        let cd = "cd -- \(shellSingleQuote(cwd))"
        switch mode {
        case .shellOnly:
            return cd
        case .resumeCLI:
            let vendor = session.attach?.vendor ?? session.vendor
            let cliId = safeCliSessionId(session.attach?.cliSessionId)
            let cmd: String
            switch vendor {
            case .claude:
                cmd = cliId.map { "claude --resume \(shellSingleQuote($0))" } ?? "claude"
            case .codex:
                cmd = cliId.map { "codex resume \(shellSingleQuote($0))" } ?? "codex"
            case .agy, .gemini:
                cmd = cliId.map { "agy --conversation \(shellSingleQuote($0))" } ?? "agy"
            case .opencode:
                cmd = cliId.map { "opencode --session \(shellSingleQuote($0))" } ?? "opencode"
            case .deepseek, .kimi, .grok, .cursor, .copilot, .qwen:
                // Non-login SSH shells may not have `ax` on PATH; use `if ... then ... else ... fi` so a non-zero exit from `ax` never falsely blames missing PATH.
                let attach = cliShortcutCommand(for: session.id)
                cmd = "if command -v ax >/dev/null 2>&1; then \(attach); else printf 'ax CLI가 PATH에 없어 작업 폴더 셸만 열었어요.\\n'; fi"
            }
            return "\(cd) && \(cmd)"
        }
    }

    /// Extracts terminal/command & tool execution entries from a session's turns in chronological order.
    public static func extractLogs(from turns: [DevTurn]) -> [LogEntry] {
        var out: [LogEntry] = []
        let commandTools: Set<String> = ["bash", "shell", "command_execution", "run_command", "terminal", "exec"]
        for turn in turns {
            for tool in turn.tools ?? [] {
                let lower = tool.name.lowercased()
                let isCmd = commandTools.contains(lower) || lower.contains("bash") || lower.contains("command") || lower.contains("shell")
                let isErr = tool.status == "error"
                out.append(LogEntry(
                    id: "\(turn.id)::\(tool.id)",
                    turnId: turn.id,
                    toolId: tool.id,
                    toolName: tool.name,
                    summary: tool.summary,
                    input: tool.input,
                    output: tool.output,
                    status: tool.status,
                    at: turn.at,
                    isCommand: isCmd,
                    isError: isErr
                ))
            }
        }
        return out
    }

    /// Selects inactive (`!isLive`) terminal session IDs to evict in oldest-first LRU order so active SSH shells
    /// running remote CLI commands are never silently disconnected with SIGHUP.
    public static func evictionCandidates(
        order: [String],
        currentIds: Set<String>,
        liveIds: Set<String>,
        excluding activeId: String,
        maxCount: Int
    ) -> [String] {
        var remaining = currentIds.count
        var out: [String] = []
        for id in order where remaining >= maxCount {
            guard id != activeId, currentIds.contains(id), !liveIds.contains(id) else { continue }
            out.append(id)
            remaining -= 1
        }
        return out
    }
}
