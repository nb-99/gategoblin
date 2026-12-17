{
  buildGo127Module,
  fetchurl,
}:

# Build the evaluation command with upstream's own go.mod and go.sum.
buildGo127Module (final: {
  pname = "scanner-helper";
  version = "2.0.3";
  src = fetchurl {
    url = "https://github.com/betterleaks/betterleaks/archive/refs/tags/v${final.version}.tar.gz";
    hash = "sha256-7YZKxG2aZg/cLl0ccYh6/zN89p/OKDvWCtgyHORpY+U=";
  };
  vendorHash = "sha256-lpno7O9u27gSlCNjkEmPTXsqDKI8Q0/XdFmI0JAk/Ss=";
  env.CGO_ENABLED = 0;
  ldflags = [
    "-s"
    "-w"
  ];
  postConfigure = ''
    install -Dm644 ${../tests/scanners/helper/main.go} cmd/scanner-helper/main.go
  '';
  subPackages = [ "cmd/scanner-helper" ];
})
