class Freebubbles < Formula
  desc "Read live iMessages on Linux or search local message archives"
  homepage "https://github.com/whyyagswhy/freebubbles"
  url "https://github.com/whyyagswhy/freebubbles/releases/download/v0.5.0/freebubbles-0.5.0.tar.gz"
  sha256 "d5f3e9971b2404926ef935a47eeb57bf58981b7d372f7551750ecc7f930656c6"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"
    libexec.install "bin", "src", "engine", "node_modules", "package.json"
    bin.install_symlink libexec/"bin/freebubbles"
  end

  test do
    assert_match "freebubbles [", shell_output("#{bin}/freebubbles --help")
    assert_path_exists libexec/"engine/daemon.jar"
    assert_path_exists libexec/"src/mac-hardware.mjs"
  end
end
