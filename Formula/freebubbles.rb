class Freebubbles < Formula
  desc "Send and receive iMessages on Linux after a one-time Mac step"
  homepage "https://github.com/whyyagswhy/freebubbles"
  url "https://github.com/whyyagswhy/freebubbles/releases/download/v0.5.0/freebubbles-0.5.0.tar.gz"
  sha256 "60a7766e38ec798d2e3e67672991066705646697044c645787e90bf34ead13cb"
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
