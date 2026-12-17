{
  description = "GateGoblin development tools";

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
      devShells = forSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShellNoCC {
            # Git hooks check LEFTHOOK_BIN before the launcher in lefthook.yml.
            # Run the pinned binary directly to avoid entering this shell twice.
            LEFTHOOK_BIN = "${pkgs.lefthook}/bin/lefthook";
            OPENCODE_TEST_HOST = "${pkgs.opencode}/bin/opencode";
            packages = with pkgs; [
              (pkgs.callPackage ./nix/betterleaks.nix { })
              actionlint
              bun
              just
              lefthook
              nixfmt
              nodejs
              pnpm
              rumdl
            ];
          };
        }
      );
    };
}
