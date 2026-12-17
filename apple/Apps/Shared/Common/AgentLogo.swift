import SwiftUI
import StudioCore

/// Official logo mark for every provider (sources in Apps/Shared/LOGOS.md). Single-colour marks render as templates so they
/// follow light/dark mode; the glyph helpers stay for a future vendor without a bundled logo.
struct AgentLogo: View {
    var vendor: Vendor
    var size: CGFloat = 18

    var body: some View {
        Group {
            switch vendor {
            case .claude: Image("LogoClaude").resizable()
            case .codex: Image("LogoOpenAI").resizable().renderingMode(.template).foregroundStyle(.primary)
            case .gemini: Image("LogoGemini").resizable()
            case .agy: Image("LogoAntigravity").resizable()
            case .opencode: Image("LogoOpenCode").resizable().renderingMode(.template).foregroundStyle(.primary)
            case .deepseek: Image("LogoDeepSeek").resizable()
            case .kimi: Image("LogoKimi").resizable().renderingMode(.template).foregroundStyle(.primary)
            case .grok: Image("LogoGrok").resizable().renderingMode(.template).foregroundStyle(.primary)
            case .cursor: Image("LogoCursor").resizable().renderingMode(.template).foregroundStyle(.primary)
            case .copilot: Image("LogoCopilot").resizable().renderingMode(.template).foregroundStyle(.primary)
            case .qwen: Image("LogoQwen").resizable()
            }
        }
        .aspectRatio(contentMode: .fit)
        .frame(width: size, height: size)
        .accessibilityLabel(vendor.label)
    }

    private func monogramGlyph(_ letter: String, tint: Color) -> some View {
        let badge = size * 0.88
        return Text(letter)
            .font(.system(size: badge * 0.58, weight: .black, design: .rounded))
            .foregroundStyle(.white)
            .frame(width: badge, height: badge)
            .background(RoundedRectangle(cornerRadius: badge * 0.26, style: .continuous).fill(tint.gradient))
            .overlay(RoundedRectangle(cornerRadius: badge * 0.26, style: .continuous).strokeBorder(.white.opacity(0.18), lineWidth: 0.5))
            .frame(width: size, height: size)
    }

    private func symbolGlyph(_ name: String, tint: Color) -> some View {
        let badge = size * 0.88
        return Image(systemName: name)
            .resizable()
            .scaledToFit()
            .padding(badge * 0.2)
            .foregroundStyle(.white)
            .frame(width: badge, height: badge)
            .background(RoundedRectangle(cornerRadius: badge * 0.26, style: .continuous).fill(tint.gradient))
            .overlay(RoundedRectangle(cornerRadius: badge * 0.26, style: .continuous).strokeBorder(.white.opacity(0.18), lineWidth: 0.5))
            .frame(width: size, height: size)
    }
}

/// A small round badge with the logo on a glass-like disc, for avatars in lists.
struct AgentBadge: View {
    var vendor: Vendor
    var size: CGFloat = 32
    var body: some View {
        AgentLogo(vendor: vendor, size: size * 0.56)
            .frame(width: size, height: size)
            .background(Circle().fill(.background.secondary))
            .overlay(Circle().strokeBorder(.quaternary, lineWidth: 0.5))
    }
}

extension Vendor {
    var tint: Color {
        switch self {
        case .claude: Color(red: 0.85, green: 0.47, blue: 0.34)
        case .codex: Color(red: 0.06, green: 0.64, blue: 0.5)
        case .gemini: Color(red: 0.26, green: 0.52, blue: 0.96)
        case .agy: Color(red: 0.3, green: 0.45, blue: 0.98)
        case .opencode: Color(red: 0.32, green: 0.37, blue: 0.45)
        case .deepseek: Color(red: 0.08, green: 0.56, blue: 0.66)
        case .kimi: Color(red: 0.58, green: 0.34, blue: 0.92)
        case .grok: Color(red: 0.86, green: 0.28, blue: 0.38)
        case .cursor: Color(red: 0.10, green: 0.68, blue: 0.88)
        case .copilot: Color(red: 0.80, green: 0.28, blue: 0.56)
        case .qwen: Color(red: 0.90, green: 0.56, blue: 0.16)
        }
    }
}
