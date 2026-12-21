cask "latte" do
  version "0.2.0"
  sha256 "ffd021a907e0bfa4a2d2a5f0596f44bfb0b218f5b886f217c984af7f02cc77bd"

  url "https://github.com/myungkeun02/latte/releases/download/v#{version}/Latte-v#{version}-macOS-arm64.zip"
  name "Latte"
  desc "Apple-native multi-AI coding orchestration studio and local daemon"
  homepage "https://github.com/myungkeun02/latte"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on arch: :arm64
  depends_on macos: ">= :tahoe"

  app "Latte.app"
  binary "#{appdir}/Latte.app/Contents/Resources/bin/ax-devstudio", target: "latte"

  zap trash: [
    "~/.ax-devstudio",
    "~/Library/Application Support/Latte",
    "~/Library/Caches/dev.axstudio.mac",
    "~/Library/Preferences/dev.axstudio.mac.plist",
    "~/Library/Saved Application State/dev.axstudio.mac.savedState",
  ]
end
