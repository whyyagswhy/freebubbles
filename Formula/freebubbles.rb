class Freebubbles < Formula
  desc "Send and receive iMessages on Linux after a one-time Mac step"
  homepage "https://github.com/whyyagswhy/freebubbles"
  url "https://github.com/whyyagswhy/freebubbles/releases/download/v0.5.2/freebubbles-0.5.2.tar.gz"
  sha256 "b030c582adb1448e551885b24d1cbe8eec683dd9627c4ccb02da0e9d1b070b0c"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"
    libexec.install "bin", "src", "engine", "skills", "node_modules", "package.json"
    bin.install_symlink libexec/"bin/freebubbles"
  end

  test do
    assert_match "freebubbles [", shell_output("#{bin}/freebubbles --help")
    assert_match version.to_s, shell_output("#{bin}/freebubbles --version")
    assert_path_exists libexec/"engine/daemon.jar"
    assert_path_exists libexec/"src/mac-hardware.mjs"
  end
end
