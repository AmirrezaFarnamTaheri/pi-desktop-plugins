---
name: global-agent-guardrails
description: "A reference denylist of catastrophic shell commands: the POSIX-ERE patterns, what each one prevents, and how to add or test a pattern. Use when auditing what an agent guard should block, tuning a denylist, or deciding whether a command belongs on it."
---

# Global Agent Guardrails: the catastrophic-command denylist

Block catastrophic shell commands before execution. This document is the pattern
set a command guard should carry — one POSIX-ERE regex per line, grouped by the
irreversible failure it prevents — plus the rules for changing it safely.

The hook that applied this list is not vendored here; a shell-command policy plugin already owns that surface (`pi.workspace-file-guard` exposes `assess_command`, advisory).

This guards against accidents, not malicious agents (obfuscation like `python -c "shutil.rmtree(...)"` can slip past regex).

## What belongs on the list

Block only catastrophic commands (irreversible data loss, disk wipes, repo deletion, token exfiltration). Recoverable local commands (`git status`, `git clean -fdx`, `rm -rf node_modules`) stay allowed; avoid over-blocking.

## The denylist

One POSIX ERE (`grep -E`) per line; blank lines and `#` comments are ignored. Each group targets one class of damage:

| Group | Prevents |
|---|---|
| 1 | `rm` aimed at root, the whole home folder, or the whole `/Users` tree — plus `--no-preserve-root`, which exists only to permit it |
| 2 | Raw-disk writes and formats: `dd ... of=/dev/...`, redirects onto `/dev/disk*`, `/dev/sd*`, `/dev/nvme*`, `mkfs`, and macOS `diskutil erase/partitionDisk/zeroDisk/secureErase`, `apfs delete/erase` |
| 3 | `sudo ... rm` — deleting with admin power |
| 4 | Fork bomb (freezes the machine) |
| 5 | `curl`/`wget` piped straight into a shell |
| 6 | `git push --force`/`-f` and the `+refspec` force form (rewrites remote history; `--force-with-lease` stays allowed) |
| 6b | Remote branch/tag deletion: `git push --delete`, `-d`, or a `:branch` refspec |
| 7 | `chmod 777 /` and `chown -R ... /` — permissions/ownership on the whole system |
| 8 | `git reflog expire --expire=now` and `git gc --prune=now` / `--prune=all` — destroys the reflog safety net, making local history rewrites unrecoverable |
| 9 | `gh`: `repo delete`, `release delete`, `secret`/`ssh-key`/`gpg-key delete`, `api -X DELETE`, `repo edit --visibility public`, `auth token` — irreversible account-level destruction and token exfil |
| 10 | Password managers and the OS keychain (policy below) |

```
# Catastrophic-command denylist. One POSIX-ERE regex (grep -E) per line.
# Blank lines and # comments are ignored.

# 1. rm aimed at root, the whole home folder, or the whole /Users tree
(^|[;&|[:space:]])rm[[:space:]]+((-[a-zA-Z]+|--[a-z-]+)[[:space:]]+)*["']?/["']?[[:space:]]*($|[;&|])
(^|[;&|[:space:]])rm[[:space:]]+((-[a-zA-Z]+|--[a-z-]+)[[:space:]]+)*["']?/\*
(^|[;&|[:space:]])rm[[:space:]]+((-[a-zA-Z]+|--[a-z-]+)[[:space:]]+)*["']?(~|\$HOME|\$\{HOME\})/?["']?[[:space:]]*($|[;&|])
(^|[;&|[:space:]])rm[[:space:]]+((-[a-zA-Z]+|--[a-z-]+)[[:space:]]+)*["']?(~|\$HOME|\$\{HOME\})/\*
(^|[;&|[:space:]])rm[[:space:]]+((-[a-zA-Z]+|--[a-z-]+)[[:space:]]+)*["']?/Users(/[^/[:space:]"']+)?/?["']?[[:space:]]*($|[;&|])
--no-preserve-root

# 2. disk destroyers (writing to raw disks, formatting, erasing)
(^|[;&|[:space:]])dd[[:space:]][^;&|]*of=["']?/dev/
>[[:space:]]*/dev/(r?disk|sd[a-z]|nvme)
(^|[;&|[:space:]])mkfs(\.[A-Za-z0-9]+)?([[:space:]]|$)
(^|[;&|[:space:]])diskutil[[:space:]]+(erase[A-Za-z]*|partitionDisk|zeroDisk|secureErase|apfs[[:space:]]+(delete|erase)[A-Za-z]*)

# 3. deleting with admin power
(^|[;&|[:space:]])sudo[[:space:]]+(-[a-zA-Z]+[[:space:]]+)*rm([[:space:]]|$)

# 4. fork bomb (freezes the machine)
:\(\)[[:space:]]*\{[[:space:]]*:[[:space:]]*\|[[:space:]]*:[[:space:]]*&[[:space:]]*\}[[:space:]]*;[[:space:]]*:

# 5. piping the internet straight into a shell
(^|[;&|[:space:]])(curl|wget)[[:space:]][^;&|]*\|[[:space:]]*(sudo[[:space:]]+)?(ba|z|da)?sh([[:space:]]|$)

# 6. rewriting remote git history (--force-with-lease stays allowed)
(^|[;&|[:space:]])git[[:space:]]+push[^;&|]*[[:space:]](-f|--force)([[:space:]]|$)
(^|[;&|[:space:]])git[[:space:]]+push[^;&|]*[[:space:]]\+[A-Za-z0-9._/-]

# 6b. deleting remote branches/tags (git push --delete, -d, or ":branch" refspec)
(^|[;&|[:space:]])git[[:space:]]+push[^;&|]*[[:space:]](--delete|-d)([[:space:]]|$)
(^|[;&|[:space:]])git[[:space:]]+push[^;&|]*[[:space:]]:[A-Za-z0-9._/-]

# 7. breaking permissions/ownership on the whole system
(^|[;&|[:space:]])chmod[[:space:]][^;&|]*777[[:space:]]+["']?/["']?[[:space:]]*($|[;&|])
(^|[;&|[:space:]])chown[[:space:]]+-R[^;&|]*[[:space:]]+/["']?[[:space:]]*($|[;&|])

# 8. destroying the reflog safety net (makes local history rewrites unrecoverable)
(^|[;&|[:space:]])git[[:space:]]+reflog[[:space:]]+expire[^;&|]*--expire(-unreachable)?(=|[[:space:]]+)now
(^|[;&|[:space:]])git[[:space:]]+gc[^;&|]*--prune(=|[[:space:]]+)(now|all)

# 9. GitHub CLI (gh): irreversible or account-level destruction + token exfil
(^|[;&|[:space:]])gh[[:space:]]+repo[[:space:]]+delete([[:space:]]|$)
(^|[;&|[:space:]])gh[[:space:]]+release[[:space:]]+delete([[:space:]]|$)
(^|[;&|[:space:]])gh[[:space:]]+(secret|ssh-key|gpg-key)[[:space:]]+delete([[:space:]]|$)
(^|[;&|[:space:]])gh[[:space:]]+api[[:space:]][^;&|]*(-X|--method)(=|[[:space:]]+)(DELETE|delete)
(^|[;&|[:space:]])gh[[:space:]]+repo[[:space:]]+edit[^;&|]*--visibility(=|[[:space:]]+)public
(^|[;&|[:space:]])gh[[:space:]]+auth[[:space:]]+token([[:space:]]|$)

# 10. password managers & OS keychain (agents must never touch these)
# Distinctive CLIs: blocked outright. "op"/"pass" are common words, so they
# only block with their real subcommands / arguments at command position.
(^|[;&|[:space:]])(bw|bws|lpass|keepassxc-cli|rbw|nordpass)([[:space:]]|$)
(^|[;&|])[[:space:]]*pass[[:space:]]+[^[:space:]]
(^|[;&|[:space:]])op[[:space:]]+(read|run|inject|item|document|vault|connect|service-account|events-api|signin)([[:space:]]|$)
(^|[;&|[:space:]])security[[:space:]]+((-[a-zA-Z]+|--[a-z-]+)[[:space:]]+)*(find-generic-password|find-internet-password|dump-keychain)([[:space:]]|$)
(1Password|Bitwarden|NordPass|KeePassXC)\.app
(~|\$HOME|\$\{HOME\}|/Users/[^/[:space:]"']+)/\.password-store
(^|[;&|[:space:]])open[[:space:]]+-a[[:space:]]+["']?(1[Pp]assword|[Bb]itwarden|[Nn]ord[Pp]ass|[Kk]ee[Pp]ass)
(^|[;&|[:space:]])brew[[:space:]]+(uninstall|remove|rm)[^;&|]*[[:space:]]["']?(1password|bitwarden|nordpass|keepassxc|lastpass)
--export-secret-(keys?|subkeys)([[:space:]=]|$)
```

## Password managers are forbidden (group 10)

- Never use `bw`, `bws`, `lpass`, `keepassxc-cli`, `rbw`, or `nordpass`; `pass` with any argument at command position; or `op` with real subcommands. Bare `op`/`pass` stay unblocked because they are common words.
- Never dump the macOS keychain (`security find-*-password`, `dump-keychain`) or export GPG secret keys.
- Never touch vault data (`~/.password-store`) or password-manager `.app` bundles, or open or uninstall the apps.

## Syntax rules that keep the patterns valid

- Write POSIX ERE (`grep -E`). Use `[[:space:]]`, never `\s` — adapters auto-convert `[:space:]` to `\s` for JS/Python and compile in multiline mode.
- Anchor command position with `(^|[;&|[:space:]])` so a pattern matches after a separator and not inside a longer word.
- Skip intervening flags explicitly: `((-[a-zA-Z]+|--[a-z-]+)[[:space:]]+)*`.
- Terminate the dangerous target with `[[:space:]]*($|[;&|])` so `rm -rf /` matches while `rm -rf /tmp/build` does not.
- Adapter regexes require multiline mode. Keep JavaScript's `m` flag and Python's `re.M` so `^` matches each shell line like `grep`.
- Consumers re-read patterns for every command, so a change applies without restarts.

## Add or tune a pattern

1. Add one regex line to the denylist, in the group it belongs to. Write POSIX ERE (`grep -E`); use `[[:space:]]`, never `\s`.
2. Add block **and** allow cases to the guard's test harness, then run it; all must pass.
3. Verify the new pattern compiles in the adapter engines:

```bash
python3 -c 'import re,pathlib; [re.compile(l.strip().replace("[:space:]",r"\s"),re.M) for l in pathlib.Path("dangerous-patterns.txt").read_text().splitlines() if l.strip() and not l.startswith("#")]; print("ok")'
```

4. Test the pattern on its own before trusting it in the list — the matching command and the near-miss that must stay allowed:

```bash
# must be blocked
printf '%s\n' 'rm -rf /' | grep -Eq -f dangerous-patterns.txt && echo blocked || echo allowed

# must stay allowed (the near-miss, not just a random safe command)
printf '%s\n' 'git push --force-with-lease origin main' | grep -Eq -f dangerous-patterns.txt && echo blocked || echo allowed
```

Don't break the others while adding one:

- Add a new line rather than widening an existing group's anchor or target tail; a wider tail starts swallowing recoverable commands (`git clean -fdx`, `rm -rf node_modules`).
- Every new entry needs an allow case next to its block case — otherwise the next person cannot tell an intentional block from an over-block.
- Check the boundary that distinguishes the two forms: `--force` vs `--force-with-lease`, bare `op` vs `op read`, `:branch` vs a plain refspec.

## Known false-positive class

A harmless command whose argument text contains a dangerous-looking string (e.g. passing a prompt that mentions `git push --force` to a CLI) gets blocked. Workaround: put the text in a file and reference it.

> Vendored from davidondrej/skills (MIT © 2026 David Ondrej). Licence text ships with this plugin in LICENSE.
