{ stdenvNoCC, fetchurl }:

# The locked nixpkgs still packages v1, which lacks the v2 stdin diff reader.
let
  version = "2.0.3";
  platforms = {
    aarch64-darwin = {
      suffix = "darwin_arm64";
      hash = "sha256-ZrTuVwrrCoGDUDyJ85xfYZpSZ1bdwHzq9n55A3VLf84=";
    };
    aarch64-linux = {
      suffix = "linux_arm64";
      hash = "sha256-h5BmPtV1U/VqqLdQdzx0X8kApb+IBVoiQxf+o38JaSc=";
    };
    x86_64-linux = {
      suffix = "linux_x64";
      hash = "sha256-CDAJBdnFJqGXEneboFCEpzTtn9zGM9pyqOxKcIproqw=";
    };
  };
  platform = platforms.${stdenvNoCC.hostPlatform.system};
in
stdenvNoCC.mkDerivation {
  pname = "betterleaks";
  inherit version;
  src = fetchurl {
    url = "https://github.com/betterleaks/betterleaks/releases/download/v${version}/betterleaks_${version}_${platform.suffix}.tar.gz";
    inherit (platform) hash;
  };
  sourceRoot = ".";
  installPhase = ''
    install -Dm755 betterleaks "$out/bin/betterleaks"
  '';
}
