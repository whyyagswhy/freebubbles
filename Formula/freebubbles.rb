class Freebubbles < Formula
  desc "Send and receive iMessages on Linux after a one-time Mac step"
  homepage "https://github.com/whyyagswhy/freebubbles"
  url "https://github.com/whyyagswhy/freebubbles/releases/download/v0.6.3/freebubbles-0.6.3.tar.gz"
  sha256 "578563ca838529b29f3166b342229cdbfcacd227f6ac79181e87afd6355b21d0"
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
