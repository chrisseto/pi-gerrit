# gerrit-sshsig — forwardAuth service that verifies signed Gerrit REST requests.
#
# Flake exposes:
#   packages.<system>.gerrit-sshsig   — the Go binary (single static binary)
#   packages.<system>.default          — the same
#   checks.<system>.gerrit-sshsig      — builds the binary, runs its Go tests
#   nixosModules.gerrit-sshsig         — NixOS module running it as a service
#   nixosModules.default                — same, for consumers expecting a default
#
# NixOS usage:
#   imports = [ inputs.gerrit-sshsig.nixosModules.gerrit-sshsig ];
#   services.gerrit-sshsig = {
#     enable = true;
#     gerritUrl = "http://127.0.0.1:8080";   # Gerrit's internal address
#   };
{
  description = "gerrit-sshsig — forwardAuth service that verifies signed Gerrit REST requests";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];

      forAllSystems = nixpkgs.lib.genAttrs systems;

      # The Go package only needs the gerrit-sshsig service directory, not the
      # rest of the repo (the extension, its node_modules, ...).
      gerrit-sshsig = system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        pkgs.buildGoModule {
          pname = "gerrit-sshsig";
          version = "0.1.0";
          src = ./gerrit-sshsig;
          vendorHash = "sha256-5ve09MlMiDNKY5yheOzQjv++pjT7rEGnXEStKq693xk=";
          meta = {
            description = "forwardAuth service that verifies signed Gerrit REST requests";
            mainProgram = "gerrit-sshsig";
          };
        };

      # NixOS module for gerrit-sshsig. `self` is captured so the module's
      # default package is this flake's own build — consumers can still
      # override it (e.g. with an overlay).
      module = { self }:
        {
          config,
          lib,
          pkgs,
          utils,
          ...
        }:
        let
          cfg = config.services.gerrit-sshsig;
        in
        {
          options.services.gerrit-sshsig = {
            enable = lib.mkEnableOption "the gerrit-sshsig forwardAuth service";

            package = lib.mkOption {
              type = lib.types.package;
              default = self.packages.${pkgs.stdenv.hostPlatform.system}.gerrit-sshsig;
              defaultText = lib.literalExpression "self.packages.<system>.gerrit-sshsig";
              description = ''
                Package providing the <command>gerrit-sshsig</command> binary. Defaults to the
                flake's own build; override it to use a packaged binary instead
                (e.g. from <literal>inputs.nixpkgs</literal> via an overlay).
              '';
            };

            gerritUrl = lib.mkOption {
              type = lib.types.str;
              default = "";
              example = "http://127.0.0.1:8080";
              description = ''
                Internal URL of the Gerrit server that the service forwards to
                (<option>--gerrit-url</option>), with no trailing slash. Required.
              '';
            };

            listen = lib.mkOption {
              type = lib.types.str;
              default = "127.0.0.1:8099";
              description = ''
                Address the service listens on (<option>--listen</option>). Keep it reachable
                only from Traefik (or the Gerrit host) — it accepts untrusted input.
              '';
            };

            userHeader = lib.mkOption {
              type = lib.types.str;
              default = "X-Remote-User";
              description = ''
                Header the service writes the trusted username into (<option>--user-header</option>).
                Must match Gerrit's <literal>httpHeader</literal> setting and the
                <literal>authResponseHeaders</literal> entry in the Traefik forwardAuth middleware.
              '';
            };

            namespace = lib.mkOption {
              type = lib.types.str;
              default = "gerrit-sshsig";
              description = ''
                SSHSIG namespace used for verification (<option>--namespace</option>). Must match
                the namespace clients sign with.
              '';
            };

            maxSkew = lib.mkOption {
              type = lib.types.str;
              default = "60s";
              example = "60s";
              description = ''
                Maximum allowed absolute difference between the request time and now
                (<option>--max-skew</option>). A Go duration string, e.g. <literal>60s</literal>.
              '';
            };

            keyTtl = lib.mkOption {
              type = lib.types.str;
              default = "60s";
              example = "60s";
              description = ''
                TTL for cached Gerrit SSH key lookups (<option>--key-ttl</option>). A Go duration
                string, e.g. <literal>60s</literal>. Key revocation is seen within this delay.
              '';
            };

            maxBody = lib.mkOption {
              type = lib.types.int;
              default = 10485760;
              description = ''
                Maximum request body size accepted, in bytes (<option>--max-body</option>).
                Must match the Traefik forwardAuth middleware's <option>maxBodySize</option>.
              '';
            };

            dynamicUser = lib.mkOption {
              type = lib.types.bool;
              default = true;
              description = ''
                Run the service as an ephemeral systemd dynamic user (recommended — it is stateless
                and writes no files, so no dedicated account is needed). When false, the service runs
                as the system account created by this module (<option>user</option>/<option>group</option>).
              '';
            };

            user = lib.mkOption {
              type = lib.types.str;
              default = "gerrit-sshsig";
              description = ''
                Name of the system account the service runs as when <option>dynamicUser</option> is false.
                Created by this module if it does not already exist.
              '';
            };

            group = lib.mkOption {
              type = lib.types.str;
              default = "gerrit-sshsig";
              description = ''
                Name of the system group the service runs as when <option>dynamicUser</option> is false.
                Created by this module if it does not already exist.
              '';
            };

            extraFlags = lib.mkOption {
              type = lib.types.listOf lib.types.str;
              default = [ ];
              description = ''
                Extra raw arguments appended to the service command line after the managed flags.
                Use for flags the module does not wrap yet. Note: Go's flag package keeps the last
                occurrence, so a flag repeated here overrides the managed one.
              '';
            };

            serviceConfig = lib.mkOption {
              type = lib.types.attrsOf lib.types.anything;
              default = { };
              description = ''
                Extra <literal>systemd.services.gerrit-sshsig.serviceConfig</literal>
                attributes, merged after the module's defaults (user values win).
              '';
            };
          };

          config = lib.mkIf cfg.enable {
            assertions = [
              {
                assertion = cfg.gerritUrl != "";
                message = "services.gerrit-sshsig.gerritUrl is required when services.gerrit-sshsig.enable is true.";
              }
              {
                assertion = !lib.hasSuffix "/" cfg.gerritUrl;
                message = "services.gerrit-sshsig.gerritUrl must not end with '/' (stripped automatically would mask misconfiguration).";
              }
              {
                assertion = cfg.maxBody > 0;
                message = "services.gerrit-sshsig.maxBody must be greater than 0.";
              }
            ];

            # The group is needed because the user's primary group is the group's
            # name. NixOS creates it on activation.
            users.groups.${cfg.group} = lib.mkIf (!cfg.dynamicUser) { };

            users.users.${cfg.user} = lib.mkIf (!cfg.dynamicUser) {
              description = "Gerrit-sshsig service account";
              isSystemUser = true;
              group = cfg.group;
            };

            systemd.services.gerrit-sshsig = {
              description = "gerrit-sshsig — verifies signed Gerrit REST requests";
              wantedBy = [ "multi-user.target" ];
              after = [ "network.target" ];

              serviceConfig =
                {
                  # A single, fully-quoted command line (utils.escapeSystemdExecArgs
                  # handles quoting and escapes % and $ for systemd).
                  ExecStart = [
                    (utils.escapeSystemdExecArgs (
                      [
                        (lib.getExe cfg.package)
                        "--gerrit-url"
                        cfg.gerritUrl
                        "--listen"
                        cfg.listen
                        "--user-header"
                        cfg.userHeader
                        "--namespace"
                        cfg.namespace
                        "--max-skew"
                        cfg.maxSkew
                        "--key-ttl"
                        cfg.keyTtl
                        "--max-body"
                        (toString cfg.maxBody)
                      ]
                      ++ cfg.extraFlags
                    ))
                  ];

                  # It is stateless and listens on localhost; the unit grants it nothing.
                  Restart = "on-failure";
                  RestartSec = "5s";
                  NoNewPrivileges = true;
                  ProtectSystem = "strict";
                  ProtectHome = true;
                  PrivateTmp = true;
                }
                // lib.optionalAttrs cfg.dynamicUser {
                  DynamicUser = true;
                }
                // lib.optionalAttrs (!cfg.dynamicUser) {
                  User = cfg.user;
                  Group = cfg.group;
                }
                // cfg.serviceConfig;
            };
          };
        };
    in
    {
      packages = forAllSystems (
        system:
        let
          pkg = gerrit-sshsig system;
        in
        {
          gerrit-sshsig = pkg;
          default = pkg;
        }
      );

      checks = forAllSystems (system: {
        gerrit-sshsig = gerrit-sshsig system;
      });

      nixosModules = {
        gerrit-sshsig = module { inherit self; };
        # Alias so it can be used as `nixosModules.default`.
        default = module { inherit self; };
      };
    };
}
