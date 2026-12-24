class Freebubbles < Formula
  desc "Send and receive iMessages on Linux after a one-time Mac step"
  homepage "https://github.com/whyyagswhy/freebubbles"
  url "https://github.com/whyyagswhy/freebubbles/releases/download/v0.6.1/freebubbles-0.6.1.tar.gz"
  sha256 "874fb88d414deedbd3d98c0a327d044206d9f9a31c16c93496d4be2dccfa4af8"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"
    libexec.install "bin", "src", "engine", "skills", "node_modules", "package.json"
    bin.install_symlink libexec/"bin/freebubbles"
  end

  test do
    assert_match "freebubbles COMMAND", shell_output("#{bin}/freebubbles --help")
    assert_match version.to_s, shell_output("#{bin}/freebubbles --version")
    assert_path_exists libexec/"engine/daemon.jar"
    assert_path_exists libexec/"src/mac-hardware.mjs"
  end
end
