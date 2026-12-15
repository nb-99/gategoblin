{ stdenvNoCC, fetchurl }:

# The locked nixpkgs still packages v1, which lacks the v2 stdin diff reader.
let
  version = "2.0.0-rc.23";
  platforms = {
    aarch64-darwin = {
      suffix = "darwin_arm64";
      hash = "sha256-3Q0uvrvZyMetgprhfBnqLJtZG7YNPh8vPoLOZhHczCo=";
    };
    aarch64-linux = {
      suffix = "linux_arm64";
      hash = "sha256-NBvo0n0ZfvK0MlaSJFCUvTBAa/Qw659DMGTj0qe0e7g=";
    };
    x86_64-linux = {
      suffix = "linux_x64";
      hash = "sha256-UjXREeONaBAbLDIoVdTXMTyEp9/xMeAuR51xYL+ZqI4=";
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
