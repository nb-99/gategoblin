{
  lib,
  stdenvNoCC,
  fetchPnpmDeps,
  pnpmConfigHook,
  pnpm,
  nodejs,
  scannerHelper,
}:

let
  package = lib.importJSON ../package.json;
  manifestFiles = [
    ../package.json
    ../pnpm-lock.yaml
    ../pnpm-workspace.yaml
  ];
  manifest = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions manifestFiles;
  };
in
stdenvNoCC.mkDerivation (final: {
  pname = package.name;
  inherit (package) version;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions (
      manifestFiles
      ++ [
        ../tsconfig.json
        ../tsconfig.build.json
        ../LICENSE
        ../README.md
        ../src
      ]
    );
  };

  pnpmDeps = fetchPnpmDeps {
    inherit (final) pname version;
    src = manifest;
    fetcherVersion = 5;
    hash = "sha256-GRxB7uFfrbopY7ZHNHISwshJuuxlvSz5ls8Vw6Q5rM0=";
  };

  nativeBuildInputs = [
    nodejs
    pnpm
    pnpmConfigHook
  ];

  buildPhase = ''
    runHook preBuild
    node_modules/.bin/tsc -p tsconfig.build.json --outDir dist
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out"
    cp package.json LICENSE README.md "$out/"
    cp -r dist "$out/dist"
    install -Dm555 "${scannerHelper}/bin/gategoblin-scanner" "$out/bin/gategoblin-scanner"
    runHook postInstall
  '';

  passthru = {
    inherit scannerHelper;
  };

  meta = {
    inherit (package) description;
    license = lib.licenses.mit;
    platforms = [
      "aarch64-darwin"
      "aarch64-linux"
      "x86_64-linux"
    ];
  };
})
