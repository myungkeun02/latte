import SwiftUI

/// Expressive mood for the living Welsh Corgi mascot ("라떼").
enum LatteCorgiMood: Equatable, Hashable, Sendable {
    case idle
    case thinking
    case working
    case happy
    case alert
}

/// Living, silky-smooth Two Dots / Dots-style vector Welsh Corgi mascot ("라떼").
/// Battery-friendly animations automatically pause when Reduce Motion is enabled.
struct LatteCorgiView: View {
    var size: CGFloat = 80
    var mood: LatteCorgiMood = .idle

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var breathing = false
    @State private var blinking = false
    @State private var leftEarTwitch: Double = 0
    @State private var rightEarTwitch: Double = 0
    @State private var headTilt: Double = 0
    @State private var happyBounce = false
    @State private var sparklePhase = false

    // Warm Two Dots / Dots Welsh Corgi palette
    private static let furCaramel = Color(red: 0.863, green: 0.576, blue: 0.294)   // #DC934B
    private static let furDeep    = Color(red: 0.776, green: 0.486, blue: 0.227)   // warm shadow rim
    private static let cream      = Color(red: 0.988, green: 0.965, blue: 0.925)   // #FCF6EC
    private static let innerEar   = Color(red: 0.957, green: 0.710, blue: 0.592)   // #F4B597
    private static let espresso   = Color(red: 0.231, green: 0.141, blue: 0.102)   // #3B241A
    private static let blush      = Color(red: 0.949, green: 0.569, blue: 0.494)   // #F2917E
    private static let tongue     = Color(red: 0.957, green: 0.549, blue: 0.549)   // #F48C8C

    var body: some View {
        let s = size
        let scale: CGFloat = reduceMotion ? 1.0 : (breathing ? 1.028 : 1.0)
        let bounceOffset: CGFloat = {
            if reduceMotion { return 0 }
            if mood == .happy { return happyBounce ? -s * 0.045 : 0 }
            return breathing ? -s * 0.015 : s * 0.008
        }()
        let baseTilt: Double = {
            if reduceMotion { return mood == .thinking ? -3.0 : 0 }
            switch mood {
            case .thinking: return headTilt
            case .working: return headTilt * 0.75
            case .happy: return happyBounce ? 2.5 : -2.5
            case .alert: return 0
            case .idle: return 0
            }
        }()

        ZStack {
            // Soft warm halo behind corgi
            Circle()
                .fill(
                    RadialGradient(
                        colors: [
                            Self.furCaramel.opacity(0.18),
                            Self.cream.opacity(0.08),
                            Color.clear,
                        ],
                        center: .center,
                        startRadius: s * 0.12,
                        endRadius: s * 0.52
                    )
                )
                .frame(width: s * 1.04, height: s * 1.04)

            // Main animated head + ears group
            ZStack {
                // Left ear (big rounded Welsh Corgi ear)
                corgiEar(isLeft: true, s: s)
                    .rotationEffect(
                        .degrees(earBaseAngle(isLeft: true) + leftEarTwitch),
                        anchor: UnitPoint(x: 0.65, y: 0.88)
                    )
                    .offset(x: -s * 0.27, y: -s * 0.27)

                // Right ear
                corgiEar(isLeft: false, s: s)
                    .rotationEffect(
                        .degrees(earBaseAngle(isLeft: false) + rightEarTwitch),
                        anchor: UnitPoint(x: 0.35, y: 0.88)
                    )
                    .offset(x: s * 0.27, y: -s * 0.27)

                // Soft fluffy head silhouette
                CorgiHeadShape()
                    .fill(
                        LinearGradient(
                            colors: [Self.furCaramel, Self.furCaramel.opacity(0.95), Self.furDeep.opacity(0.92)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                    .frame(width: s * 0.78, height: s * 0.68)
                    .offset(y: s * 0.06)

                // Signature cream forehead blaze + plush muzzle clouds
                CorgiBlazeShape()
                    .fill(Self.cream)
                    .frame(width: s * 0.76, height: s * 0.66)
                    .offset(y: s * 0.07)

                // Soft coral blush cheeks
                HStack(spacing: s * 0.34) {
                    Ellipse()
                        .fill(Self.blush.opacity(mood == .happy ? 0.62 : 0.44))
                        .frame(width: s * 0.125, height: s * 0.072)
                    Ellipse()
                        .fill(Self.blush.opacity(mood == .happy ? 0.62 : 0.44))
                        .frame(width: s * 0.125, height: s * 0.072)
                }
                .offset(y: s * 0.15)

                // Expressive espresso dot eyes with catchlights + natural blink
                HStack(spacing: s * 0.22) {
                    corgiEye(s: s)
                    corgiEye(s: s)
                }
                .offset(y: s * 0.03)

                // Cute pink blep tongue peek (happy mood)
                if mood == .happy {
                    Capsule()
                        .fill(Self.tongue)
                        .frame(width: s * 0.085, height: s * 0.105)
                        .overlay(
                            Rectangle()
                                .fill(Self.espresso.opacity(0.18))
                                .frame(width: max(0.8, s * 0.012), height: s * 0.05)
                                .offset(y: -s * 0.012)
                        )
                        .offset(y: s * 0.235)
                        .scaleEffect(y: reduceMotion ? 1.0 : (happyBounce ? 1.08 : 0.94), anchor: .top)
                }

                // Rounded espresso nose
                CorgiNoseShape()
                    .fill(Self.espresso)
                    .frame(width: s * 0.125, height: s * 0.085)
                    .overlay(
                        Ellipse()
                            .fill(Color.white.opacity(0.28))
                            .frame(width: s * 0.038, height: s * 0.018)
                            .offset(x: -s * 0.018, y: -s * 0.016)
                    )
                    .offset(y: s * 0.125)

                // Charming "w" corgi smile
                CorgiSmileShape()
                    .stroke(Self.espresso, style: StrokeStyle(lineWidth: max(1.2, s * 0.028), lineCap: .round, lineJoin: .round))
                    .frame(width: s * 0.17, height: s * 0.062)
                    .offset(y: s * 0.19)
            }
            .rotationEffect(.degrees(baseTilt))
            .scaleEffect(scale)
            .offset(y: bounceOffset)

            // Floating Two-Dots sparkle dots for thinking / working / alert
            if mood == .thinking || mood == .working {
                sparkleDots(s: s)
            } else if mood == .alert {
                alertDot(s: s)
            }
        }
        .frame(width: s, height: s)
        .accessibilityLabel("라떼 웰시코기 마스코트")
        .onAppear { startAmbientLoops() }
        .onChange(of: mood) { _, _ in startAmbientLoops() }
        .task(id: "\(mood)-\(reduceMotion)") {
            guard !reduceMotion else { return }
            await runBlinkAndTwitchLoop()
        }
    }

    // MARK: - Sub-parts

    private func earBaseAngle(isLeft: Bool) -> Double {
        switch mood {
        case .alert: return isLeft ? 7 : -7
        case .happy: return isLeft ? -4 : 4
        case .thinking: return isLeft ? -6 : 2
        default: return isLeft ? -2 : 2
        }
    }

    private func corgiEar(isLeft: Bool, s: CGFloat) -> some View {
        ZStack {
            CorgiEarShape(isLeft: isLeft)
                .fill(
                    LinearGradient(
                        colors: [Self.furCaramel, Self.furDeep],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
            CorgiEarShape(isLeft: isLeft)
                .fill(Self.innerEar)
                .scaleEffect(0.62)
                .offset(x: isLeft ? s * 0.012 : -s * 0.012, y: s * 0.03)
        }
        .frame(width: s * 0.34, height: s * 0.42)
    }

    private func corgiEye(s: CGFloat) -> some View {
        let eyeSize = s * 0.105
        return ZStack {
            Circle()
                .fill(Self.espresso)
                .frame(width: eyeSize, height: eyeSize)
            Circle()
                .fill(Color.white.opacity(0.92))
                .frame(width: eyeSize * 0.34, height: eyeSize * 0.34)
                .offset(x: -eyeSize * 0.18, y: -eyeSize * 0.18)
        }
        .scaleEffect(x: blinking ? 1.12 : 1.0, y: blinking ? 0.12 : 1.0)
    }

    private func sparkleDots(s: CGFloat) -> some View {
        let lift: CGFloat = reduceMotion ? 0 : (sparklePhase ? -s * 0.045 : s * 0.015)
        let dotTint = mood == .working ? Self.furCaramel : Self.blush
        return ZStack {
            Circle()
                .fill(dotTint.opacity(sparklePhase ? 0.95 : 0.55))
                .frame(width: max(3, s * 0.075), height: max(3, s * 0.075))
                .offset(x: s * 0.36, y: -s * 0.38 + lift)
            Circle()
                .fill(Self.innerEar.opacity(sparklePhase ? 0.65 : 0.95))
                .frame(width: max(2.2, s * 0.052), height: max(2.2, s * 0.052))
                .offset(x: s * 0.44, y: -s * 0.28 - lift * 0.7)
            Circle()
                .fill(Self.furCaramel.opacity(sparklePhase ? 0.85 : 0.4))
                .frame(width: max(2, s * 0.042), height: max(2, s * 0.042))
                .offset(x: s * 0.28, y: -s * 0.44 - lift * 0.5)
        }
    }

    private func alertDot(s: CGFloat) -> some View {
        Circle()
            .fill(Color.orange)
            .frame(width: max(4, s * 0.11), height: max(4, s * 0.11))
            .overlay(Circle().stroke(Self.cream, lineWidth: max(1, s * 0.02)))
            .offset(x: s * 0.34, y: -s * 0.34)
            .scaleEffect(reduceMotion ? 1.0 : (breathing ? 1.14 : 0.94))
    }

    // MARK: - Animations

    private func startAmbientLoops() {
        guard !reduceMotion else {
            breathing = false
            happyBounce = false
            sparklePhase = false
            headTilt = mood == .thinking ? -3.0 : 0
            return
        }
        withAnimation(.easeInOut(duration: 2.3).repeatForever(autoreverses: true)) {
            breathing = true
        }
        if mood == .happy {
            withAnimation(.easeInOut(duration: 0.68).repeatForever(autoreverses: true)) {
                happyBounce = true
            }
        } else {
            happyBounce = false
        }
        if mood == .thinking || mood == .working {
            headTilt = -4.0
            withAnimation(.easeInOut(duration: 1.8).repeatForever(autoreverses: true)) {
                headTilt = 4.0
            }
            withAnimation(.easeInOut(duration: 1.25).repeatForever(autoreverses: true)) {
                sparklePhase = true
            }
        } else {
            withAnimation(.easeOut(duration: 0.3)) {
                headTilt = 0
                sparklePhase = false
            }
        }
    }

    @MainActor
    private func runBlinkAndTwitchLoop() async {
        var tick = 0
        while !Task.isCancelled {
            let pause = tick.isMultiple(of: 2) ? 3.2 : 3.9
            try? await Task.sleep(for: .seconds(pause))
            guard !Task.isCancelled else { return }

            // Smooth natural eye blink
            withAnimation(.easeInOut(duration: 0.085)) { blinking = true }
            try? await Task.sleep(for: .milliseconds(115))
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.11)) { blinking = false }

            // Subtle alternating ear wiggle / perk
            let wiggleLeft = tick.isMultiple(of: 2)
            let amp: Double = mood == .alert ? 7.0 : 4.5
            withAnimation(.spring(response: 0.24, dampingFraction: 0.5)) {
                if wiggleLeft { leftEarTwitch = -amp } else { rightEarTwitch = amp }
            }
            try? await Task.sleep(for: .milliseconds(220))
            guard !Task.isCancelled else { return }
            withAnimation(.spring(response: 0.32, dampingFraction: 0.62)) {
                leftEarTwitch = 0
                rightEarTwitch = 0
            }
            tick += 1
        }
    }
}

// MARK: - Compact Avatar Badge

/// Compact Welsh Corgi avatar for sidebar rows, chat bubbles, menu bar headers, and ask buttons.
/// - `animated == true`: living vector `LatteCorgiView` inside a warm cream circular medallion.
/// - `animated == false`: crisp `Image("LatteMascot")` portrait clipped to a warm-rimmed circle.
struct LatteCorgiAvatar: View {
    var size: CGFloat = 24
    var mood: LatteCorgiMood = .idle
    var animated: Bool = false

    private static let creamBg = Color(red: 0.988, green: 0.965, blue: 0.925)
    private static let caramelRing = Color(red: 0.863, green: 0.576, blue: 0.294)

    var body: some View {
        ZStack {
            Circle().fill(Self.creamBg)
            if animated {
                LatteCorgiView(size: size * 0.94, mood: mood)
            } else {
                Image("LatteMascot")
                    .resizable()
                    .interpolation(.high)
                    .scaledToFill()
                    .frame(width: size, height: size)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .overlay(
            Circle().strokeBorder(Self.caramelRing.opacity(0.36), lineWidth: max(0.8, size * 0.045))
        )
        .accessibilityLabel("라떼")
    }
}

// MARK: - Custom Vector Shapes

private struct CorgiEarShape: Shape {
    var isLeft: Bool

    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        if isLeft {
            p.move(to: CGPoint(x: w * 0.16, y: h * 0.14))
            p.addQuadCurve(to: CGPoint(x: w * 0.44, y: h * 0.02), control: CGPoint(x: w * 0.24, y: -h * 0.02))
            p.addQuadCurve(to: CGPoint(x: w * 0.96, y: h * 0.68), control: CGPoint(x: w * 0.82, y: h * 0.20))
            p.addQuadCurve(to: CGPoint(x: w * 0.34, y: h * 0.96), control: CGPoint(x: w * 0.82, y: h * 0.98))
            p.addQuadCurve(to: CGPoint(x: w * 0.16, y: h * 0.14), control: CGPoint(x: w * 0.02, y: h * 0.56))
        } else {
            p.move(to: CGPoint(x: w * 0.84, y: h * 0.14))
            p.addQuadCurve(to: CGPoint(x: w * 0.56, y: h * 0.02), control: CGPoint(x: w * 0.76, y: -h * 0.02))
            p.addQuadCurve(to: CGPoint(x: w * 0.04, y: h * 0.68), control: CGPoint(x: w * 0.18, y: h * 0.20))
            p.addQuadCurve(to: CGPoint(x: w * 0.66, y: h * 0.96), control: CGPoint(x: w * 0.18, y: h * 0.98))
            p.addQuadCurve(to: CGPoint(x: w * 0.84, y: h * 0.14), control: CGPoint(x: w * 0.98, y: h * 0.56))
        }
        p.closeSubpath()
        return p
    }
}

private struct CorgiHeadShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        // Plump, friendly Welsh Corgi head with soft fluffy cheeks
        p.move(to: CGPoint(x: w * 0.50, y: h * 0.02))
        p.addCurve(
            to: CGPoint(x: w * 0.95, y: h * 0.56),
            control1: CGPoint(x: w * 0.84, y: h * 0.02),
            control2: CGPoint(x: w * 0.98, y: h * 0.28)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.50, y: h * 0.99),
            control1: CGPoint(x: w * 0.93, y: h * 0.86),
            control2: CGPoint(x: w * 0.74, y: h * 0.99)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.05, y: h * 0.56),
            control1: CGPoint(x: w * 0.26, y: h * 0.99),
            control2: CGPoint(x: w * 0.07, y: h * 0.86)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.50, y: h * 0.02),
            control1: CGPoint(x: w * 0.02, y: h * 0.28),
            control2: CGPoint(x: w * 0.16, y: h * 0.02)
        )
        p.closeSubpath()
        return p
    }
}

private struct CorgiBlazeShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        // Narrow cream blaze down forehead flaring into fluffy white muzzle & cheeks
        p.move(to: CGPoint(x: w * 0.50, y: h * 0.05))
        p.addCurve(
            to: CGPoint(x: w * 0.59, y: h * 0.44),
            control1: CGPoint(x: w * 0.58, y: h * 0.06),
            control2: CGPoint(x: w * 0.58, y: h * 0.30)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.90, y: h * 0.64),
            control1: CGPoint(x: w * 0.76, y: h * 0.46),
            control2: CGPoint(x: w * 0.91, y: h * 0.52)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.50, y: h * 0.98),
            control1: CGPoint(x: w * 0.88, y: h * 0.86),
            control2: CGPoint(x: w * 0.72, y: h * 0.98)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.10, y: h * 0.64),
            control1: CGPoint(x: w * 0.28, y: h * 0.98),
            control2: CGPoint(x: w * 0.12, y: h * 0.86)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.41, y: h * 0.44),
            control1: CGPoint(x: w * 0.09, y: h * 0.52),
            control2: CGPoint(x: w * 0.24, y: h * 0.46)
        )
        p.addCurve(
            to: CGPoint(x: w * 0.50, y: h * 0.05),
            control1: CGPoint(x: w * 0.42, y: h * 0.30),
            control2: CGPoint(x: w * 0.42, y: h * 0.06)
        )
        p.closeSubpath()
        return p
    }
}

private struct CorgiNoseShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        p.move(to: CGPoint(x: w * 0.18, y: h * 0.16))
        p.addQuadCurve(to: CGPoint(x: w * 0.82, y: h * 0.16), control: CGPoint(x: w * 0.50, y: -h * 0.04))
        p.addQuadCurve(to: CGPoint(x: w * 0.50, y: h * 0.96), control: CGPoint(x: w * 0.96, y: h * 0.64))
        p.addQuadCurve(to: CGPoint(x: w * 0.18, y: h * 0.16), control: CGPoint(x: w * 0.04, y: h * 0.64))
        p.closeSubpath()
        return p
    }
}

private struct CorgiSmileShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        let h = rect.height
        var p = Path()
        // Left curve of cute "w" smile
        p.move(to: CGPoint(x: w * 0.06, y: h * 0.28))
        p.addQuadCurve(to: CGPoint(x: w * 0.50, y: h * 0.22), control: CGPoint(x: w * 0.28, y: h * 1.04))
        // Right curve of cute "w" smile
        p.addQuadCurve(to: CGPoint(x: w * 0.94, y: h * 0.28), control: CGPoint(x: w * 0.72, y: h * 1.04))
        return p
    }
}
