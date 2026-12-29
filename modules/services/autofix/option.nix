# Options of the autofix service (neo.services.autofix): mobile-first GitHub
# automation hub (PR reviews, sandboxed autofix, issue autopilot, update
# watchers, incident inbox).
#
# Repositories, per-repo automation toggles, trusted authors, and scheduled
# update watchers are managed directly in the Autofix PWA UI (Repos / Inbox).
# Legacy v1 incident-triage / lab / target options stay `internal = true` for
# backward compatibility without cluttering Neo's settings UI.
{...}: {
  flake.modules.nixos.autofix-option = {
    config,
    lib,
    pkgs,
    ...
  }:
    with lib;
    with {inherit (lib.neo) mkOption mkEnableOption;}; let
      loginType = types.strMatching "[A-Za-z0-9](-?[A-Za-z0-9]){0,38}";
      slugType = types.strMatching "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";
      hasUi = lib.neo ? ui && lib.neo.ui ? mkUi;
      mkUiArgs =
        if hasUi
        then builtins.functionArgs lib.neo.ui.mkUi
        else {};
      uiOpt = attrs: let
        kept = filterAttrs (k: _: mkUiArgs ? ${k}) attrs;
      in
        optionalAttrs (kept != {}) {ui = lib.neo.ui.mkUi kept;};
      advGroup = optionalAttrs (hasUi && lib.neo.ui ? groups && lib.neo.ui.groups ? advanced) {
        group = lib.neo.ui.groups.advanced;
      };
      pathList = description: rank:
        mkOption {
          type = types.listOf types.str;
          default = [];
          inherit description rank;
        };
    in {
      options.neo.services.autofix = mkOption {
        type = types.submodule {
          options =
            {
              enabled = mkEnableOption "GitHub automation hub for PR reviews, autofix, issue fixes, and scheduled updates" {rank = 0;};

              github = mkOption ({
                  type = types.submodule {
                    options = {
                      token = mkOption ({
                          type = types.nullOr types.str;
                          default = null;
                          description = "Classic GitHub personal access token for the bot account used to review PRs, push fixes, open update PRs, and merge.";
                          rank = 0;
                        }
                        // uiOpt {label = "GitHub token";});
                      botLogin = mkOption ({
                          type = types.nullOr loginType;
                          default = null;
                          example = "heimcloud";
                          description = "GitHub username that owns the token. Used to identify and update the bot's review comments.";
                          rank = 10;
                        }
                        // uiOpt {label = "Bot GitHub username";});
                      tokenFile = mkOption {
                        type = types.nullOr types.str;
                        default = null;
                        internal = true;
                        description = "Root-readable host file with the GitHub token (first line); copied to tmpfs at activation. Wins over token.";
                      };
                    };
                  };
                  default = {};
                  description = "GitHub bot account used for repository sync, reviews, pushes, and merges.";
                  rank = 10;
                }
                // uiOpt {label = "GitHub";});

              autofix = mkOption ({
                  type = types.submodule {
                    options = {
                      enable = mkOption ({
                          type = types.bool;
                          default = false;
                          description = "Run Hermes in an isolated sandbox to review PRs, fix failing checks, resolve issues, and run scheduled update watchers.";
                          rank = 0;
                        }
                        // uiOpt {label = "Enable background worker";});

                      # --- Legacy v1 incident-triage / fork-fix / host-lab / pr-loop options (hidden from Neo UI) ---
                      triage = mkOption {
                        type = types.submodule {
                          options = {
                            enable = mkOption {
                              type = types.bool;
                              default = false;
                              internal = true;
                              description = "Legacy v1: process triage jobs via local Hermes.";
                            };
                            autoEnqueue = mkOption {
                              type = types.bool;
                              default = false;
                              internal = true;
                              description = "Legacy v1: enqueue triage for every new incident.";
                            };
                          };
                        };
                        default = {};
                        internal = true;
                        description = "Legacy v1 triage worker controls.";
                      };
                      fix = mkOption {
                        type = types.submodule {
                          options = {
                            enable = mkOption {
                              type = types.bool;
                              default = false;
                              internal = true;
                              description = "Legacy v1: process incident fix jobs.";
                            };
                          };
                        };
                        default = {};
                        internal = true;
                        description = "Legacy v1 fix worker controls.";
                      };
                      maxAttempts = mkOption {
                        type = types.ints.positive;
                        default = 2;
                        internal = true;
                        description = "Max Hermes fix retries after a failed lab test.";
                      };
                      labSharesOpsHost = mkOption {
                        type = types.bool;
                        default = true;
                        internal = true;
                        description = "Legacy v1: whether the lab host shares this server.";
                      };
                      hermesTimeoutSec = mkOption {
                        type = types.ints.positive;
                        default = 2700;
                        internal = true;
                        description = "Per Hermes call timeout in seconds.";
                      };
                      extraPackages = mkOption {
                        type = types.listOf types.package;
                        # Full Neo dev toolchain + bubblewrap sandbox for PR review & autofix.
                        default = with pkgs; [
                          cargo
                          rustc
                          clippy
                          rustfmt
                          stdenv.cc
                          pkg-config
                          openssl
                          openssl.dev
                          gnumake
                          alejandra
                          nodejs_22
                          just
                          shellcheck
                          actionlint
                          lychee
                          ripgrep
                          fd
                          jq
                          gnugrep
                          gnused
                          gawk
                          diffutils
                          findutils
                          python3
                          nixos-install-tools
                          bubblewrap
                        ];
                        defaultText = literalExpression "with pkgs; [cargo rustc clippy rustfmt stdenv.cc pkg-config openssl openssl.dev gnumake alejandra nodejs_22 just shellcheck actionlint lychee ripgrep fd jq gnugrep gnused gawk diffutils findutils python3 nixos-install-tools bubblewrap]";
                        internal = true;
                        description = "Extra tools on the worker/Hermes PATH (also installed for the hermes user).";
                      };
                      lab = mkOption {
                        type = types.submodule {
                          options = {
                            enable = mkOption {
                              type = types.bool;
                              default = false;
                              internal = true;
                              description = "Legacy v1: automated lab stage on this host.";
                            };
                            flake = mkOption {
                              type = types.str;
                              default = config.neo.neo-cli.server.configPath or "/var/neo/DATA/AppData/configuration";
                              defaultText = literalExpression "config.neo.neo-cli.server.configPath";
                              internal = true;
                              description = "Host config flake the lab builds.";
                            };
                            nixosConfiguration = mkOption {
                              type = types.strMatching "[A-Za-z0-9_-]+";
                              default = "neo";
                              internal = true;
                              description = "nixosConfigurations.<name> of that flake.";
                            };
                            opsHealth = mkOption {
                              type = types.str;
                              default = "container:autofix:3000/health";
                              internal = true;
                              description = "Health check of this app after activation.";
                            };
                            hermesUnit = mkOption {
                              type = types.str;
                              default = "hermes-agent.service";
                              internal = true;
                              description = "Hermes unit that must be active after activation.";
                            };
                            lockWaitSec = mkOption {
                              type = types.ints.unsigned;
                              default = 1800;
                              internal = true;
                              description = "Max wait for Neo's activation lock.";
                            };
                            buildTimeoutSec = mkOption {
                              type = types.ints.positive;
                              default = 3600;
                              internal = true;
                              description = "Lab build timeout.";
                            };
                            activateTimeoutSec = mkOption {
                              type = types.ints.positive;
                              default = 900;
                              internal = true;
                              description = "Lab switch-to-configuration timeout.";
                            };
                            settleSec = mkOption {
                              type = types.ints.unsigned;
                              default = 30;
                              internal = true;
                              description = "Wait after activation before checks.";
                            };
                            checkTimeoutSec = mkOption {
                              type = types.ints.unsigned;
                              default = 60;
                              internal = true;
                              description = "Per-check retry window.";
                            };
                            planTimeoutSec = mkOption {
                              type = types.ints.positive;
                              default = 600;
                              internal = true;
                              description = "Timeout of the Hermes check planner.";
                            };
                            protectedWatchdogSec = mkOption {
                              type = types.ints.between 60 3600;
                              default = 600;
                              internal = true;
                              description = "Rollback watchdog deadline of protected lab runs.";
                            };
                          };
                        };
                        default = {};
                        internal = true;
                        description = "Legacy v1 automated lab test settings.";
                      };
                      pr = mkOption {
                        type = types.submodule {
                          options = {
                            enable = mkOption {
                              type = types.bool;
                              default = false;
                              internal = true;
                              description = "Legacy v1 upstream PR loop.";
                            };
                            reviewers = mkOption {
                              type = types.listOf loginType;
                              default = [];
                              internal = true;
                              description = "Legacy v1 PR reviewer logins.";
                            };
                            pinnedReviewerIds = mkOption {
                              type = types.attrsOf types.ints.positive;
                              default = {};
                              internal = true;
                              description = "Legacy v1 pinned reviewer IDs.";
                            };
                            botLogin = mkOption {
                              type = types.nullOr loginType;
                              default = null;
                              internal = true;
                              description = "Legacy v1 bot login override (use github.botLogin instead).";
                            };
                            pollMinutes = mkOption {
                              type = types.ints.between 2 5;
                              default = 3;
                              internal = true;
                              description = "Legacy v1 PR poll interval.";
                            };
                            maxRounds = mkOption {
                              type = types.ints.between 1 10;
                              default = 3;
                              internal = true;
                              description = "Legacy v1 max revision rounds.";
                            };
                            stopPhrase = mkOption {
                              type = types.str;
                              default = "/ops stop";
                              internal = true;
                              description = "Legacy v1 stop phrase.";
                            };
                            draft = mkOption {
                              type = types.bool;
                              default = false;
                              internal = true;
                              description = "Legacy v1 draft flag.";
                            };
                          };
                        };
                        default = {};
                        internal = true;
                        description = "Legacy v1 upstream PR loop settings.";
                      };
                      prAssist = mkOption {
                        type = types.submodule {
                          options = {
                            enable = mkOption {
                              type = types.bool;
                              default = true;
                              internal = true;
                              description = "Run the PR review, autofix, issue autopilot, and watcher worker when autofix.enable is true.";
                            };
                            trustedAuthors = mkOption {
                              type = types.listOf loginType;
                              default = [];
                              internal = true;
                              description = "Optional static trusted PR authors (normally managed with one click in the Autofix PWA inbox).";
                            };
                            pinnedAuthorIds = mkOption {
                              type = types.attrsOf types.ints.positive;
                              default = {};
                              internal = true;
                              description = "Optional pre-pinned numeric GitHub IDs for trusted authors.";
                            };
                            review = mkOption {
                              type = types.submodule {
                                options.enable = mkOption {
                                  type = types.bool;
                                  default = true;
                                  internal = true;
                                  description = "Global kill switch for AI PR review (per-repo toggles live in the PWA).";
                                };
                              };
                              default = {};
                              internal = true;
                              description = "PR AI review settings.";
                            };
                            autofix = mkOption {
                              type = types.submodule {
                                options.enable = mkOption {
                                  type = types.bool;
                                  default = true;
                                  internal = true;
                                  description = "Global kill switch for PR autofix (per-repo toggles live in the PWA).";
                                };
                              };
                              default = {};
                              internal = true;
                              description = "PR autofix settings.";
                            };
                            sandbox = mkOption {
                              type = types.bool;
                              default = true;
                              internal = true;
                              description = "Run Hermes inside a bubblewrap namespace sandbox.";
                            };
                            maxAttempts = mkOption {
                              type = types.ints.between 1 5;
                              default = 2;
                              internal = true;
                              description = "Maximum automatic PR autofix attempts per pull request.";
                            };
                            pollMinutes = mkOption {
                              type = types.ints.between 2 30;
                              default = 3;
                              internal = true;
                              description = "Poll interval for scanning open pull requests and issues (minutes).";
                            };
                            timeoutSec = mkOption {
                              type = types.ints.positive;
                              default = 1200;
                              internal = true;
                              description = "Per-Hermes sandbox call timeout in seconds.";
                            };
                            noReviewLabel = mkOption {
                              type = types.str;
                              default = "no-ai-review";
                              internal = true;
                              description = "PR label that skips automatic AI review.";
                            };
                            noAutofixLabel = mkOption {
                              type = types.str;
                              default = "no-autofix";
                              internal = true;
                              description = "PR label that skips automatic PR autofix.";
                            };
                          };
                        };
                        default = {};
                        internal = true;
                        description = "PR review, autofix, issue autopilot, and update watcher worker settings.";
                      };
                    };
                  };
                  default = {};
                  description = "Background sandboxed Hermes worker. Repositories, watchers, and per-repo automation switches are managed in the Autofix web app.";
                  rank = 20;
                }
                // uiOpt {label = "Automation worker";});

              publicReports = mkOption ({
                  type = types.submodule {
                    options.enable = mkOption ({
                        type = types.bool;
                        default = true;
                        description = "Allow visitors to submit bug or feature reports on the public page. Reports wait for your approval in the inbox.";
                        rank = 0;
                      }
                      // uiOpt {label = "Enable public report form";});
                  };
                  default = {};
                  description = "Public report form for bug and feature submissions.";
                  rank = 30;
                }
                // uiOpt {label = "Public reports";});

              ingestSecret = mkOption ({
                  type = types.nullOr types.str;
                  default = null;
                  description = "Optional shared secret that lets Neo servers post incident reports to this hub.";
                  rank = 40;
                }
                // uiOpt {label = "Incident ingest secret";});

              ingestSecretFile = mkOption {
                type = types.nullOr types.str;
                default = null;
                internal = true;
                description = "Host file with the ingest secret (first line), mounted read-only into the container. Wins over ingestSecret.";
              };

              # Legacy static target list: repositories are now managed in the Autofix PWA UI (Repos).
              targets = mkOption {
                type = types.listOf (types.submodule {
                  options = {
                    upstream = mkOption {
                      type = slugType;
                      description = "owner/repo upstream slug.";
                      rank = 0;
                    };
                    fork = mkOption {
                      type = slugType;
                      description = "owner/repo fork slug.";
                      rank = 1;
                    };
                    baseRef = mkOption {
                      type = types.nullOr (types.strMatching "[A-Za-z0-9._/-]+");
                      default = null;
                      description = "Base branch.";
                      rank = 2;
                    };
                    flakeInput = mkOption {
                      type = types.nullOr (types.strMatching "[A-Za-z0-9_-]+");
                      default = null;
                      description = "Host flake input for legacy lab tests.";
                      rank = 3;
                    };
                    lab = mkOption {
                      type = types.enum ["flake-override" "none"];
                      default = "flake-override";
                      description = "Legacy lab method.";
                      rank = 4;
                    };
                    flakeUrl = mkOption {
                      type = types.nullOr (types.strMatching "[A-Za-z0-9:/._+?=-]*[{]branch[}][A-Za-z0-9:/._+?=&-]*");
                      default = null;
                      internal = true;
                      description = "Override URL with {branch}.";
                    };
                    units = pathList "Legacy triage hint: systemd units." 10;
                    paths = pathList "Legacy triage hint: repo paths." 11;
                    keywords = pathList "Legacy triage hint: log keywords." 12;
                    protectedPaths = pathList "Legacy lab protected paths." 20;
                    basePaths = pathList "Legacy lab base system paths." 21;
                    reviewers = mkOption {
                      type = types.nullOr (types.listOf loginType);
                      default = null;
                      description = "Legacy PR reviewer logins.";
                      rank = 30;
                    };
                    trustedAuthors = mkOption {
                      type = types.listOf loginType;
                      default = [];
                      internal = true;
                      description = "Optional static trusted PR authors.";
                    };
                  };
                });
                default = [];
                internal = true;
                description = "Legacy static repositories (manage repositories in the Autofix web app instead).";
              };

              admin = mkOption ({
                  type = types.submodule {
                    options = {
                      enabled = mkOption {
                        type = types.bool;
                        default = true;
                        internal = true;
                        description = "Enable the in-app admin UI.";
                      };
                      path = mkOption {
                        type = types.str;
                        default = "/admin";
                        internal = true;
                        description = "Admin URL path with no trailing slash.";
                      };
                      auth = mkOption ({
                          type = types.bool;
                          default = true;
                          description = "Protect the admin dashboard with Tinyauth login.";
                          rank = 10;
                        }
                        // uiOpt ({label = "Require login for admin";} // advGroup));
                      readOnly = mkOption ({
                          type = types.bool;
                          default = false;
                          description = "Disable actions and settings changes in the web dashboard.";
                          rank = 20;
                        }
                        // uiOpt ({label = "Read-only dashboard";} // advGroup));
                    };
                  };
                  default = {};
                  description = "Dashboard access settings.";
                  rank = 80;
                }
                // uiOpt ({label = "Dashboard";} // advGroup));

              redact = mkOption ({
                  type = types.submodule {
                    options = {
                      termsFile = mkOption {
                        type = types.nullOr types.str;
                        default = null;
                        internal = true;
                        description = "Optional host env file exporting extra redaction terms.";
                      };
                      hostnames = mkOption ({
                          type = types.listOf types.str;
                          default = [];
                          description = "Extra hostnames stripped before anything is posted to GitHub. This server's hostname is always included.";
                          rank = 10;
                        }
                        // uiOpt ({label = "Extra hostnames to redact";} // advGroup));
                      names = mkOption ({
                          type = types.listOf types.str;
                          default = [];
                          description = "Personal names, company names, and private terms stripped before anything is posted to GitHub.";
                          rank = 15;
                        }
                        // uiOpt ({label = "Personal names and terms to redact";} // advGroup));
                      patterns = mkOption ({
                          type = types.listOf types.str;
                          default = [];
                          example = ["[A-Z0-9]{10}"];
                          description = "Case-sensitive regex patterns stripped before anything is posted to GitHub.";
                          rank = 20;
                        }
                        // uiOpt ({label = "Extra ID patterns to redact";} // advGroup));
                    };
                  };
                  default = {};
                  description = "Redaction of private hostnames and identifiers before posting to GitHub.";
                  rank = 85;
                }
                // uiOpt ({label = "Redaction";} // advGroup));
            }
            // lib.neo.mkReverseProxyOptions {
              subdomain = "autofix";
              auth.enabled = false;
            }
            // lib.neo.mkVpnOptions {
              containers = ["autofix"];
              networks = ["internal"];
              ports = [3000];
            }
            // lib.neo.mkContainerDefinitions {
              autofix = "neo-autofix:latest";
            }
            // lib.neo.mkAppdata "${config.neo.core.volumes.appdata}/autofix"
            // lib.neo.mkServiceMeta {
              category = "Monitoring";
              description = "Automate GitHub pull request reviews, CI autofixes, issue fixes, and scheduled dependency or container updates from one mobile-friendly hub. Reviews and fixes run in an isolated sandbox using your server's Hermes assistant, and first-time authors wait for your one-tap approval.";
              projectUrl = "https://github.com/heimcloud/autofix.neo";
              githubUrl = "https://github.com/heimcloud/autofix.neo";
            };
        };
        default = {};
        description = "GitHub automation hub and incident desk";
      };
    };
}
