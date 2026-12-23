{
  description = "GateGoblin plugin and development tools";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      forSystems = nixpkgs.lib.genAttrs [
        "aarch64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
    in
    {
      packages = forSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          scannerHelper = pkgs.callPackage ./nix/scanner-helper.nix { };
          gategoblin = pkgs.callPackage ./nix/package.nix { inherit scannerHelper; };
        in
        {
          default = gategoblin;
          inherit gategoblin;
        }
      );

      devShells = forSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          betterleaks = pkgs.callPackage ./nix/betterleaks.nix { };
          opencode = pkgs.callPackage ./nix/opencode.nix { };
          helper = pkgs.callPackage ./nix/scanner-helper.nix { };
          tools = {
            # Git hooks check LEFTHOOK_BIN before the launcher in lefthook.yml.
            # Run the pinned binary directly to avoid entering this shell twice.
            LEFTHOOK_BIN = "${pkgs.lefthook}/bin/lefthook";
            OPENCODE_TEST_HOST = "${opencode}/bin/opencode";
            GATEGOBLIN_TEST_SCANNER = "${helper}/bin/gategoblin-scanner";
            TEST_BETTERLEAKS = "${betterleaks}/bin/betterleaks";
            TEST_GITLEAKS = "${pkgs.gitleaks}/bin/gitleaks";
            TEST_STRACE = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "${pkgs.strace}/bin/strace";
            TEST_TIME = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "${pkgs.time}/bin/time";
            TEST_TIMEOUT = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux "${pkgs.coreutils}/bin/timeout";
            packages =
              with pkgs;
              [
                betterleaks
                actionlint
                bun
                just
                lefthook
                nixfmt
                nodejs
                pnpm
                rumdl
              ]
              ++ lib.optionals stdenv.hostPlatform.isLinux [ procps ];
          };
        in
        {
          default = pkgs.mkShellNoCC tools;
          evaluation = pkgs.mkShellNoCC (
            tools
            // {
              TEST_HELPER = "${helper}/bin/scanner-helper";
            }
          );
        }
      );
    };
}
