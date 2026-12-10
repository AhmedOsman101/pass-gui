# Code Review: pass-gui end-to-end

**Date:** 2026-11-23
**Reviewer:** SeniorReviewer (4 sequential area reviews + central verification)
**Scope:** Whole application at `main` @ `d909054`, clean working tree, HEAD 1 commit ahead of `origin/main`. Caller asked for "every aspect"; scope is the full `client/src` tree, build/packaging config, CI workflows, and runtime behavior — not just the one diverged commit.
**Commits reviewed:** `d909054` (onboarding store setup/repair) and the tree it sits on.
**Spec:** GitHub issue #21 "Spec: Onboarding overhaul" (OPEN) + `docs/grilling/2026-08-24-onboarding-overhaul-decisions.md` (Q1-Q29) + `docs/specs/2026-07-28-entry-raw-mode-design.md` + `docs/specs/2026-07-27-entry-detail-secret-controls-design.md` + `PRODUCT.md`/`CONTEXT.md`.
**Standards:** `AGENTS.md`, `biome.json`, `client/tsconfig*.json`, vendored Neutralino C++/JS source and pass `pass.sh` (source of truth per AGENTS.md).

## Consent

| Command / action                                                         | Status                                                      |
| ------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `mask build --dev`                                                       | approved by caller; run (exit 0, synced binary to VM share) |
| `mask typecheck`                                                         | run by area reviewers (exit 0)                              |
| VM app runs, SSH shell, `sudo -A` via `/usr/bin/echopass`, VM file edits | approved by caller; run                                     |
| Any execution on the live host (app, tests, live password store)         | explicitly forbidden; not performed                         |
| Test suite                                                               | none exists (spec confirms no test infrastructure)          |

Runtime claims were verified only in the Void VM. The VM launch harness (`/tmp/review-launch.sh`) was adjusted to auto-maximize the window (chrome mode ignores `modes.window.maximize` — see F14); no repo file was changed. VM state changed during testing: `pass` package installed, one test entry `review/sample` created and overwritten, `clear_after_seconds` restored to 45. Repo working tree left clean.

## Summary

The app renders and the onboarding walkthrough advances correctly (verified in the VM). Thirty-three findings: one Critical (silent overwrite of existing entries — confirmed at runtime), fifteen Important correctness issues (several confirmed at runtime), plus spec, smell, and question items. The single most important thing: entry creation, move, and folder copy can silently destroy existing encrypted data with no prompt.

## Findings

### Critical

#### F1 · [correctness] · Confirmed

**Where:** `client/src/services/entries.ts:L164-177` in `Entries.insert` (create path via `EntryForm.handleSubmit` -> `treeStore.insertEntry`)

**What:** Creating an entry at an existing path silently overwrites it — there is no existence pre-check, and `pass insert -m` never prompts in the app's non-TTY execution context.

**Context:** `Entries.copy` (`L236`) has the deliberate `Fs.exists` no-clobber check; `insert` and `move` do not. I traced the full path: `EntryForm` create mode calls `insertEntry` -> `Entries.insert` with no `force`; `Pass.exec` uses `Neu.exec` whose Neutralino `execCommand` gives the child a pipe/closed stdin, never a TTY (`os.cpp`). Vendored `pass.sh:49-54` `yesno()` is `[[ -t 0 ]] || return 0`, so `pass.sh:483`'s overwrite guard passes silently.

**Impact:** A typo or reused name in the New Entry form destroys the existing encrypted entry with no prompt, error, or toast.

**Evidence:**

```bash
# VM, via the app UI: created "review/sample" = FIRST_SECRET_123, then created again = SECOND_SECRET_456
sha256sum ~/.password-store/review/sample.gpg
# before: 944b75b1cb45af575837a477e2cd961eeb6f21b431cca132c42328ef76ef6659
# after:  8c2d8abfaa89dd1d23f8a93ecfa80759d5c7a14f7f2c5ce06763844625c8c6e3
# entry count stayed 1; no warning dialog or error toast appeared; form closed as on success.
```

Also verified `pass.sh:49-54` `yesno()` returns 0 under non-TTY stdin, and `entries.ts` has `Fs.exists` only at L236 (inside `copy`).

**Fix:** Mirror `Entries.copy`: resolve `Fs.join(Pass.storePath, \`${path}.gpg\`)`, call `Fs.exists`, and return `EntriesWriteError(path, "exists", …)`before`Pass.exec`whenever`force`is false.`EntryForm` already renders the error from the Result.

### Important

#### F2 · [correctness] · Confirmed

**Where:** `client/src/components/onboarding/StoreStep.vue:L344-361` in the fix-first health-probe `watch`

**What:** The fix-first probe passes the raw config path (e.g. `~/.password-store`) to `Readiness.check`, so the behavioral `pass ls` runs with a literal tilde and healthy configured stores are misclassified as unhealthy.

**Context:** Every other `Readiness.check` caller passes a resolved path (`activeStore.applyStore` resolves via `Path.resolveUserPath` at `active-store.ts:L50`; `onboarding.vue:L130-140` evaluates with a resolved fallback). This probe is the sole caller passing raw `cfg.path`. `Pass.exec` forwards `PASSWORD_STORE_DIR` verbatim (`pass.ts:L243-262`), and `Fs.*` expands tilde but the `pass` environment does not.

**Impact:** With the default tilde config, `healthyStores` stays empty, so the "Switch to <healthy store>" fix-first alternative (spec story 26) never appears and onboarding can dead-end.

**Evidence:**

```bash
# Void VM
cd /tmp
PASSWORD_STORE_DIR='~/.password-store' pass ls   # -> "Error: password store is empty. Try \"pass init\"."
PASSWORD_STORE_DIR="$HOME/.password-store" pass ls # -> "Password Store / `-- review / `-- sample"
```

`git show d909054` confirms the probe was added in the HEAD commit.

**Fix:** Resolve each candidate before probing (`Path.resolveUserPath(cfg.path)` -> `Readiness.check(resolved.ok)`), and compare resolved paths against `activeStore.storePath` when filtering.

#### F3 · [correctness] · Unverified

**Where:** `client/src/components/onboarding/StoreStep.vue:L73-81` (`loadKeys`) and `L163-221` (`createGpgId`/`replaceRecipient`)

**What:** Repair key pickers list keys from the default keyring even when the store under repair has a custom `gnupg_home`, so a written `.gpg-id` recipient can never satisfy readiness verification for that store.

**Context:** `StoreValidation.verifyRecipients` uses `Gpg.listSecretKeysWithHome(gnupgHome)` for stores with `gnupg_home` (`store-validation.ts:L146-149`), and `Readiness.resolveGnupgHome` supplies it (`readiness.ts:L239-244`). `gpg.ts:L418-420` says custom-GNUPGHOME stores are "handled separately (#31)", but StoreStep — the #31 implementation — calls only default-keyring `Gpg.listSecretKeys()` at L74. After a repair writes a default-keyring key ID, the immediate Re-check reports `STORE_GPG_ID_KEY_MISSING` again.

**Impact:** Onboarding for a custom-GNUPGHOME store with a missing/unknown recipient is stuck: each repair succeeds but Re-check never clears the blocker.

**Fix:** Populate pickers from `Gpg.listSecretKeysWithHome(home)` using the target store's resolved `gnupg_home`; keep that home consistent in the recheck path.

**Unverified reason:** Static trace only; confirming needs a GUI run with a store whose `gnupg_home` points at a keyring different from the default.

#### F4 · [correctness] · Confirmed

**Where:** `client/src/components/onboarding/StoreStep.vue:L32-53, L143-158, L772-777` and `client/src/lib/step-machine.ts:L28-34`

**What:** `STORE_SCAN_FAILED` is a blocking state that drives the Store step to "current", but StoreStep has no issue category or guidance for it and renders "The Store has no blocking issues."

**Context:** `Readiness.checkStore` (gpgId-join error, `readiness.ts:L205-218`) and `checkStoreEmpty` (entry-scan failure, `L300-314`) emit `STORE_SCAN_FAILED` with a blocking issue; `step-machine.ts:L28-34` includes it in the store blocker set. StoreStep's issue-type unions (`L37-53`) and `storeIssues` (`L143-149`) omit it, so no remediation panel renders and `subtitle` (`L151-158`) reports success. The only in-file mention (`L34`) is a stale comment claiming it "never appear[s] as remediation actions here".

**Impact:** A failed store scan lands on a "current" Store step that claims no blocking issues and offers nothing but Re-check.

**Evidence:** `grep -n STORE_SCAN_FAILED client/src/components/onboarding/StoreStep.vue` -> only `L34` (a comment); no issue type, no template block. Read of `readiness.ts:L300-314` and `step-machine.ts:L28-34` confirms it is blocking and step-selecting.

**Fix:** Add a `ScanFailedIssue` type, include `STORE_SCAN_FAILED` issues in `storeIssues` with the reason and guidance, and update `subtitle`; remove the stale comment. If it is meant to be non-blocking, have `checkStoreEmpty` return `STORE_EMPTY`/`READY` with an info issue.

#### F5 · [correctness] · Unverified

**Where:** `client/src/lib/shell.ts:L25-55` (`quoteForWindows`) and `client/src/services/neutralino.ts:L141-144, L240-241` (`exec`/`spawn`)

**What:** On Windows, `quoteForWindows`'s double-quoted arguments are nested inside Neutralino's own `cmd.exe /c "<command>"` wrapper; CMD does not honour backslash-escaped quotes or suppress `%VAR%` expansion inside quotes, so an argument containing `"` or `%` may break out and execute extra commands.

**Context:** The vendored `api/os/os.cpp:157,206` (via `docs/external-resources/neutralino/cpp` -> `/home/othman/work/forks/neutralino/cpp`) wraps commands as `command = "cmd.exe /c \"" + command + "\""` on both `execCommand` and `spawnProcess`. `buildShellCommand` leaves the command token unquoted on Windows and wraps each arg via `quoteForWindows` (escapes `"` as `\"` per `CommandLineToArgvW`). CMD's parser is not `CommandLineToArgvW`. Reachable inputs include store paths from imported config (`PASSWORD_STORE_DIR`) and entry names.

**Impact:** If confirmed, a crafted imported config path or entry name can inject shell commands with the app's privileges on Windows; Windows is a supported platform even though guides are docs-only.

**Fix:** On Windows pass an argv vector to a native helper (no shell), or reject arguments containing `"`, `%`, `^`, `&`, `|`, `<`, `>` and use CMD `^` escaping.

**Unverified reason:** Requires Windows plus the exact Neutralino binary; only a Linux VM was available. CMD quote semantics reasoned from Microsoft's documented parsing rules, not observed.

#### F6 · [correctness] · Confirmed

**Where:** `client/src/lib/parse-pass-show.ts:L22,L27,L30` (`parsePassShowOutput`), consumed by `client/src/components/EntryDetail.vue:L135-138` (`copySecret`) and `L209-212` (reveal)

**What:** `stdout.trim()` before `lines[0]` strips leading whitespace from a stored password; `EntryDetail.secret` (the trimmed value) is what gets revealed and copied, while untrimmed `raw` is reserved for `EntryForm`.

**Context:** `Entries.show` feeds `parsePassShowOutput(result.ok.stdOut, path)` into `currentEntry`; `copySecret` copies `entry.value.secret`. Edit mode instead calls `parseEntryContent(raw)` (`EntryForm.vue:L72`) with no trim — so edit preserves what copy corrupts. A whitespace-only first line passes `EntryForm`'s `if (!secret.value)` check (`L179`) but on re-read `trim()` promotes the next line (e.g. `user: bob`) to the secret.

**Impact:** A password with leading whitespace copies a value that fails to authenticate; reveal shows a different value from the stored one.

**Evidence:**

```bash
node /tmp/opencode/review-parse/repro.js  # faithful port of the exact functions
# stored first line: "  s3cr3t  "
# parsed secret: "s3cr3t  "
# leading spaces lost? true
```

Source check: `parse-pass-show.ts:L22` `const trimmed = stdout.trim()`, `L30` `const secret = lines[0]`.

**Fix:** Derive `secret` from `stdout.split("\n")[0]` verbatim; use `trim()` only for the empty-output check. Update the `L29` doc comment. Tighten `EntryForm` validation to `secret.value.trim()` if whitespace-only secrets are to be rejected.

#### F7 · [correctness] · Confirmed

**Where:** `client/src/services/entries.ts:L269-289` in `Entries.move`

**What:** `Entries.move` has no destination-existence check; `pass mv` forces `-f` in the app's non-TTY context, so renaming or moving onto an occupied path destroys the destination entry without confirmation.

**Context:** `RenameEntryDialog.handleSubmit` and `MoveOrDuplicateDialog.handleSubmit` only reject the same path; neither checks target existence. Sibling `Entries.copy` (`L204-263`) has the deliberate pre-check. `pass.sh:690-695`: `interactive="-i"; [[ ! -t 0 || force -eq 1 ]] && interactive="-f"`, so `mv -f` is always selected.

**Impact:** Renaming an entry to a name already in use, or pasting a cut entry over an existing one, silently deletes the existing entry's data.

**Evidence:** `sed -n '269,289p' client/src/services/entries.ts` — no `exists` check; executing the `pass.sh:691` selection with non-TTY stdin -> `interactive=-f`.

**Fix:** Add the same `Fs.join(storePath, \`${newPath}.gpg\`)`+`Fs.exists`pre-check used by`Entries.copy`; also check the directory path for directory destinations.

#### F8 · [correctness] · Confirmed

**Where:** `client/src/services/entries.ts:L225-255` in `Entries.copy`

**What:** The no-clobber pre-check only probes `<store>/<newPath>.gpg`, so it never detects an existing _directory_ destination; `pass cp` then runs `cp -f -r` and merges/overwrites into it.

**Context:** Directories legitimately reach `copy()`: `AppSidebar.vue:L80-99` puts `node.type === "DIRECTORY"` into the buffer and `pasteEntry` calls `duplicateEntry` -> `Entries.copy`. For `newPath = "Existing/Sub"`, `Fs.join(storePath, "Existing/Sub.gpg")` is absent even when `Existing/Sub` is a populated directory. `pass.sh:688` leaves directory destinations without the `.gpg` suffix; `L712` runs `cp -f -r`.

**Impact:** Copying a folder onto an existing folder overwrites or merges its encrypted files with no warning.

**Evidence:** `sed -n '225,255p' client/src/services/entries.ts` -> `const destFile = await Fs.join(storePath, \`${newPath}.gpg\`)`; `pass.sh:688`->`[[ -d ${old_path} || -d ${new_path} || ${new_path} == */ ]] || new_path="${new_path}.gpg"`.

**Fix:** Check the actual destination — `Fs.exists` on `Fs.join(storePath, newPath)` and, for file sources, on the `.gpg` variant too. Carry the source `nodeType` into `duplicateEntry`.

#### F9 · [correctness] · Unverified

**Where:** `client/src/stores/entry-tree.ts:L66-88` in `selectEntry`

**What:** Rapid selection changes have no request-generation guard, so an out-of-order `Entries.show` result can attach the old entry's secret to the new `currentPath`.

**Context:** `selectEntry` writes `currentPath` before awaiting `Entries.show(path)` (`L75-78`) and writes `currentEntry` unconditionally in `.inspect` (`L80-82`). `Entries.show` launches a child process, so completion order is not tied to call order. `EntryDetail.copySecret` copies `entry.value.secret` but stamps the toast/clipboard path with `treeStore.currentPath` — the two can diverge.

**Impact:** Clicking quickly between two entries can copy entry A's password under entry B's path and show stale secret content — a credential-mislabeling hazard.

**Fix:** Capture a monotonic request id at the start of `selectEntry` and only apply results when it is still current; copy with `entry.value.path` instead of `treeStore.currentPath`.

**Unverified reason:** The interleaving is reasoned from code; confirmable by instrumenting `Entries.show` with two delayed, out-of-order results and asserting `currentEntry.path === currentPath`.

#### F10 · [correctness] · Confirmed

**Where:** `client/src/pages/settings.vue:L160-162` in `handleSaveGeneral`

**What:** Switching the active store in Settings writes `core.active_store` to config via `Config.setValues` but never calls `activeStoreStore.switchStore()`/`applyStore()`, so `activeStore.storePath` and `Pass.storePath` stay on the old store for the session.

**Context:** `active-store.ts:L36-61` `applyStore` is the only place that resolves the path and calls `Pass.setStorePath`; its callers are `load()` and `switchStore()`. `grep -rn switchStore client/src` -> only `active-store.ts` (def/return) and `onboarding/StoreStep.vue:L454`. `entry-tree.ts:L326-333` re-arms the store watcher only when `activeStore.storePath` changes.

**Impact:** A user who switches stores in Settings keeps browsing, copying, and encrypting against the previous store until restart, with no warning.

**Evidence:** `grep -n 'saveSection("core"' client/src/pages/settings.vue` -> `161: void saveSection("core", { active_store: generalForm.value.activeStore });`; `grep -rn switchStore client/src` as above.

**Fix:** Replace `handleSaveGeneral` with `await activeStoreStore.switchStore(...)` and surface its `Result` through `useNotifyResult`; restore the selected value on failure.

#### F11 · [correctness] · Confirmed

**Where:** `client/src/services/store.ts:L237-248` in `Store.set`

**What:** `Store.set` always writes `gnupg_home` using `data.gnupg_home ?? store.ok.gnupg_home`; when both are absent it writes literal `undefined` into config, which j-toml cannot serialize — the save fails and the mutated cache is left poisoned.

**Context:** `StoresTab.vue:L99-105` builds `storeData = { path, gnupg_home: editStoreForm.gnupgHome || undefined }`; blank GNUPGHOME is the common case. `Config.setValue` assigns into `_raw`; `Config.save` lets zod accept it (`gnupg_home: z.string().optional()`) then `toml.stringify` throws. The stringify-error branch (`config.ts:L226-232`) returns without the cache eviction performed on the validation branch (`L215-216`).

**Impact:** Editing any store without a GNUPGHOME reports "Failed to save store", leaves unsaved values shown, and breaks subsequent Generation/Clipboard/GPG saves in the session.

**Evidence:**

```bash
node --input-type=module -e "import toml from '@ltd/j-toml'; toml.stringify({stores:{s1:{path:'/x',gnupg_home:undefined}}})"
# ERR: toml can not stringify "undefined" type value
```

**Fix:** Omit `gnupg_home` when undefined in `Store.set`, or route through `Config.setValues` (which deletes undefined keys at `config.ts:L568-574`). Invalidate the cache on the stringify-error branch of `Config.save`.

#### F12 · [correctness] · Confirmed

**Where:** `client/src/services/clipboard.ts:L122-134` in `writeWithTimeout`

**What:** The Clipboard "Selection" setting (`clipboard`/`primary`/`secondary`) is read from config and stored in `ClipboardAction`, but never used for the write or the clear — Neutralino's clipboard API has no selection parameter.

**Context:** `ClipboardTab.vue:L64-112` exposes the selector with a tooltip promising X11 middle-click (primary) and secondary buffers. Both `Clipboard.writeText` and `writeWithTimeout` call `neuClipboard.writeText(secret)` (`L79`, `L127`); `clear` calls `neuClipboard.clear` (`L154`). The vendored JS API has only `readText`/`writeText`/`clear`; C++ calls `clip::set_text(data)`. `ClipboardAction.selection` is never branched on.

**Impact:** Users who pick `primary` or `secondary` get the standard clipboard; the promised middle-click paste never receives the password.

**Fix:** Drop the `selection` control and config key until a native multi-selection API exists, or implement it explicitly (e.g. `xclip`/`xsel` on Linux) and make `clear()` target the same selection.

#### F13 · [correctness] · Confirmed

**Where:** `client/src/services/clipboard.ts:L123-133` and `client/src/stores/clipboard.ts:L44-66` (`startTimer`)

**What:** `clear_after_seconds = 0`, documented in the UI as "0 to disable", makes every secret copy clear the clipboard immediately instead of never clearing it.

**Context:** `ClipboardTab.vue:L58-62` says "Seconds before clipboard is cleared. 0 to disable."; `settings.vue:L180-190` clamps with `Math.max(0, …)` and the schema allows 0 (`.nonnegative()`). `writeWithTimeout` computes `expiresAt = Date.now() + 0`; `startTimer` schedules `tick` at `Math.min(0,1000)` ms, whose first action is `void clear()`.

**Impact:** With the documented "disable" value, copying a password empties the clipboard before the user can paste it — the feature becomes unusable.

**Evidence:**

```bash
# Void VM, clear_after_seconds = 0.0, app restarted, generated password copied via UI
xclip -selection clipboard -o   # after 1s: (empty)
xclip -selection clipboard -o   # after 3s: (empty)
# Control with clear_after_seconds = 45.0:
xclip -selection clipboard -o   # after 4s: "*9Q[gv.]X>X?@3\"@*NFtjD&N#"
```

**Fix:** Treat 0 as opt-out — in `copyWithTimeout`, skip `startTimer` when `action.timerSeconds === 0`; keep the clamp and UI text.

#### F14 · [correctness] · Confirmed

**Where:** `neutralino.config.json:L10` `defaultMode`

**What:** The production config's `defaultMode` was changed from `browser` to `chrome` in the final onboarding commit, and no `modes.chrome` block exists — the app now requires a pre-installed Chromium/Chrome/Edge and ignores the fully populated `modes.window` settings (including `maximize: true`).

**Context:** `git show d909054 -- neutralino.config.json` shows only `-"defaultMode": "browser"` / `+"defaultMode": "chrome"`. Vendored `neutralino/configuration/modes.md` says chrome mode requires a pre-installed Chromium-based browser. The config defines only `modes.window`. During this review the app launched in Chromium app mode and `modes.window.maximize: true` had no effect (the VM harness had to maximize via the window manager).

**Impact:** Packaged installers can fail to launch on machines without Chrome/Chromium/Edge, and all window-mode settings shipped in the same file are inert.

**Evidence:** `git show d909054 -- neutralino.config.json` (the two-line diff); running binary opens Chromium (`--app=http://127.0.0.1:<port>/`) and starts unmaximized despite `maximize: true`.

**Fix:** Restore `defaultMode: "window"` for installer builds, or add a documented `modes.chrome` block with the Chrome prerequisite; make this change in a config-focused commit.

#### F15 · [correctness] · Confirmed

**Where:** `.github/workflows/release.yml:L139-170` `release` job

**What:** The artifact-attachment job reads `needs.resolve.outputs.tag` but declares only `needs: [build-linux, build-macos]`; `resolve` is a transitive dependency, so its outputs are not in scope and `TAG` is empty.

**Context:** `resolve` (L16-45) produces `tag`; both build jobs depend on it but declare no outputs. GitHub Actions exposes only direct dependencies through `needs`.

**Impact:** `gh release upload "" artifacts/**/* --clobber` fails, so built binaries are never attached — the release pipeline cannot complete its purpose.

**Evidence:** Read of `release.yml` job `needs` lists and the `TAG: ${{ needs.resolve.outputs.tag }}` expression.

**Fix:** Add `resolve` to the job's needs: `needs: [resolve, build-linux, build-macos]`.

#### F16 · [correctness] · Confirmed

**Where:** `client/src/services/readiness.ts:L332-345` in `resolveGnupgHome`

**What:** The per-store GNUPGHOME lookup compares the raw config path with the already-resolved absolute `storePath`, so `~/…` paths stored in config never match and the override is silently ignored.

**Context:** `active-store.ts:L50-59` resolves the configured path before `Readiness.check(storePath)`. Onboarding's new-store default is literally `~/.password-store` (`StoreStep.vue:L229`) and `Store.create` writes it verbatim (`store.ts:L151-153`). The loop uses `if (store.path === storePath && store.gnupg_home)`. The result feeds `StoreValidation.verifyRecipients` and `envs.GNUPGHOME` for `pass ls`.

**Impact:** A store with a custom GNUPGHOME configured through Settings gets validated against the wrong GPG home — false "unknown recipient"/"behavioral check failed" blockers, or accepting a store that will not decrypt.

**Fix:** Resolve both sides before comparing (`Path.resolveUserPath(store.path)`), or key the lookup on the active store name instead of path.

#### F17 · [correctness] · Minor

**Where:** `client/src/pages/onboarding.vue:L67-69` in `watch(machine, …)`

**What:** `selectedStepId` is reset to the machine's current step on every recomputation, overriding a user's manual rail selection.

**Context:** `machine` recomputes from `readiness.snapshot`/`configStatus` on config writes and every Re-check; the rail click sets `selectedStepId` at L184. Any later refresh snaps the selection back.

**Impact:** Manual navigation inside the wizard is repeatedly discarded.

**Evidence:** Read of `onboarding.vue:L59-69` and `L184`.

**Fix:** Follow `currentStepId` only when the previous selection was itself the previous current step, or set a `userNavigated` flag on rail click.

#### F18 · [correctness] · Minor

**Where:** `client/src/lib/toml.ts:L208-221` (`parse`), `client/src/services/config.ts:L541-545,555-577,225-232`

**What:** Settings/store writes silently delete standalone TOML comments (comments above a table header) because `Config.save()` re-serializes the j-toml table instead of patching the original text.

**Context:** `Config.save()` documents comment preservation and `setValue`/`setValues` mutate `_raw`, but j-toml's `x.comment` only preserves comments directly after a key/value or table header, so a comment above `[stores.personal]` is not in `_raw`. The raw editor path (`replaceText`) is unaffected.

**Evidence:** `node --input-type=module` repro with j-toml: stringified output omitted `# My personal GPG store` above `[stores.personal]`.

**Fix:** Patch config text at write time via a targeted substitution, or stop claiming general comment preservation in `Config.save`'s contract.

#### F19 · [correctness] · Minor

**Where:** `client/src/services/neutralino.ts:L386-406` (`commandExists`)

**What:** Every failure from `exec` — native rejection, permission error, or an unexpected exit code — is collapsed into `Ok(false)` ("binary not installed").

**Context:** `Pass.passExists`/`Gpg.gpgExists` consume this boolean. `exec` returns `Ok` only on exit 0; `commandExists` returns `Ok(true)` on success but falls through to an unconditional `Ok(false)` for the `Err` case. `quiet` suppresses only the error log for exit code 1.

**Evidence:** `sed -n '386,406p' client/src/services/neutralino.ts` — two `if (isOk()) return Ok(true)` branches and one trailing `return Ok(false)`.

**Fix:** Return `Err` for native errors and exit codes other than 1; reserve `Ok(false)` for the "not found" exit.

#### F20 · [correctness] · Minor

**Where:** `client/src/services/pass.ts:L249-255` in `exec`

**What:** `Pass.exec()` discards a `Config.load()` error and silently drops the configured `PASSWORD_STORE_GPG_OPTS`.

**Context:** `Config.load()` returns `Err` on parse/validation failure, but the `if (configResult.isOk())` guard swallows it with neither log nor propagation. Every password operation flows through `Pass.exec`.

**Evidence:** `sed -n '243,264p' client/src/services/pass.ts` — no `else`/log/`Err`.

**Fix:** Propagate the `Config.load()` error, or `Logger.warn` once and note in the stream box that configured GPG options were not applied.

#### F21 · [correctness] · Minor · Unverified

**Where:** `client/src/services/neutralino.ts:L312-332` in `spawn`

**What:** `Neu.spawn()` ignores the result of `stdInEnd`, and Neutralino's `stdIn` write is a single unchecked `::write()`, so a failed stdin close or partial write can be reported as a successful key operation.

**Context:** Vendored `os.cpp:277` calls `childProcess->write(evt.stdIn)` discarding the bool; `process_unix.cpp:324-334` does one `::write(*stdin_fd, bytes, n)` with no partial-write loop; `os.cpp:279-280` calls `close_stdin()`. `Gpg.importTextCommand` can send an armored key larger than a pipe buffer; `Gpg.createKeyCommand` sends the passphrase on this channel. A fast-exiting child can have its process erased, so `os.cpp:510-514` returns `NE_OS_UNLTOUP` and `Neu.spawn` sees a native error instead of gpg's real stderr.

**Fix:** Wrap `stdInEnd` in `wrapAsync` and surface its error; chunk stdin writes and verify each; treat `NE_OS_UNLTOUP` on `stdIn` as "already exited" and continue to the exit result.

**Unverified reason:** The native code path is now confirmed by source, but the failure itself is timing- and size-dependent; not observable without running the large-import / fast-exit GPG paths in the app.

#### F22 · [correctness] · Minor

**Where:** `client/src/stores/clipboard.ts:L83-98` (`copy`), `L44-66` (`startTimer`), `L125-135` (`clear`); `client/src/components/EntryDetail.vue:L117-133` (`copyValue`)

**What:** A non-secret copy does not disarm a previously armed auto-clear timer, and each toast's "Clear" action calls an unconditional `Clipboard.clear()`, so a stale timer or older toast wipes newer clipboard content.

**Context:** `copy()` sets `persistentCopiedText` but never calls `stopTimer()`; when `tick()` reaches `expiresAt` it calls `void clear()` unconditionally; `Clipboard.clear` clears the OS clipboard without checking ownership. `BinaryGuide.vue:L79` uses `clipboard.copy()` for install commands. Every `copyValue` toast installs a Clear action calling `clearCopied()` -> `clipboard.clear()`.

**Evidence:** `sed -n '83,98p' client/src/stores/clipboard.ts` shows no `stopTimer` in `copy`; `sed -n '51,56p'` shows unconditional `void clear()` on expiry.

**Fix:** Call `stopTimer()` at the start of `copy()`; give each copy a token and have `clear()`/toast actions clear only when the token is still active.

#### F23 · [correctness] · Minor

**Where:** `client/src/stores/entry-tree.ts:L135-161` in `moveEntry`

**What:** After a directory move, only `selectedPath` is rewritten; `currentPath` and `currentEntry` still point at the old location, so the detail view keeps showing a stale entry under a dead path.

**Context:** The `nodeType === "DIRECTORY"` branch (`L149-159`) rewrites `selectedPath` but never touches `currentPath`/`currentEntry`. Reachable from `Tree.vue:L207` -> RenameEntryDialog and cut/paste of folders. `EntryDetail.vue` derives the edit path from the stale values.

**Impact:** Editing the displayed entry targets the old path and fails with "Entry not found"; reveal/copy show a secret whose path no longer exists.

**Evidence:** `sed -n '147,159p' client/src/stores/entry-tree.ts` — `selectedPath` reassigned in both branches; `currentPath`/`currentEntry` not referenced after the move.

**Fix:** In the directory branch, rewrite `currentPath` the same way as `selectedPath` and re-run `selectEntry`, or clear the selection when the moved directory contained the current entry.

#### F24 · [correctness] · Minor

**Where:** `client/src/components/settings/InfoTab.vue:L55,L160`

**What:** The Info tab reports `app_version: 0.0.1` / version `0.0.1` while the shipped version is `0.1.0`.

**Evidence:** `grep -rn "0\.0\.1\|0\.1\.0" client/src package.json neutralino.config.json` -> only InfoTab uses 0.0.1; `package.json:L4`, `neutralino.config.json:L9`, `.release-please-manifest.json:L2` say 0.1.0.

**Fix:** Expose the version once (e.g. a Vite define from `package.json`) and render it in both places.

#### F25 · [correctness] · Minor · Unverified

**Where:** `.github/workflows/release-please.yml:L30-42` and `.github/workflows/release.yml:L3-6`

**What:** Merging the release-please PR creates a release (emitting `release: published`, which `release.yml` listens for) and also dispatches `release.yml` manually, so two full build/upload runs race for the same tag.

**Fix:** Keep one trigger — remove `trigger-release` and rely on `release: published`, or remove that event and require explicit dispatch.

**Unverified reason:** No GitHub Actions run available; duplicate triggering reasoned from the two workflow definitions.

#### F26 · [correctness] · Minor · Unverified

**Where:** `.github/workflows/release.yml:L5` `on.release.types`

**What:** `unpublished` is treated identically to `published`: `resolve` sets `should_build=true`, and the release job tries to upload artifacts to a release that was deleted/unpublished.

**Fix:** Add `if: ${{ github.event.action != 'unpublished' }}` to the build jobs, or drop `unpublished` from the trigger list.

**Unverified reason:** Requires a live release event; static reading only.

### Spec

#### F27 · [spec] · Confirmed

**Where:** `client/src/lib/parse-pass-show.ts:L35-58` and `client/src/lib/entry-content.ts:L19-35`

**What:** Only the first `otpauth://` line is routed to Notes/OTP; every later one becomes metadata `{ otpauth: "//…" }`, displayed under that label and rewritten to `otpauth: //…` on save.

**Context:** Spec (`docs/specs/2026-07-28-entry-raw-mode-design.md:36-37`): "Extra OTP URI lines remain preserved in Notes; they are not errors and do not replace the first OTP URI." And `:46-47`: "Existing files with metadata, standalone notes, and standalone OTP URI lines must round-trip through edit mode without changing their meaning." The guard `if (!hasOtpUri && line.startsWith("otpauth://"))` lets subsequent hits fall through to `indexOf(":")`. The comment at `L39` says the opposite of the code. The same over-eager colon mapping rewrites a plain URL note `https://x` to `https: //x`.

**Evidence:** `node /tmp/opencode/review-parse/repro.js` -> `metadata: {"otpauth":"//totp/SECOND?secret=BBB","user":"bob"}`, `other: ["otpauth://totp/FIRST?secret=AAA"]`; edit round-trip -> `"otpauth: //totp/SECOND?secret=BBB"`. `git blame` shows the OTP block added in `4cd6b0e`.

**Fix:** In both parsers route every `otpauth://` line into `other`/`notes` unconditionally; keep the first as `otpUri` and push later ones verbatim into `notes`. Update the misleading `L39` comment.

#### F28 · [spec] · Confirmed

**Where:** `client/src/components/onboarding/StoreStep.vue:L731-761`, `:259-261`

**What:** "Create a new store" is rendered only when another configured store is healthy, so a broken active store with no healthy alternative offers no create-new-store path.

**Context:** Spec story 26: "fixing that store is offered first ... before switching to another configured store or creating a new one" — create is the fallback after repair, not conditional on another healthy store existing. The create button sits inside `<section v-if="storeIssues.length > 0 && healthyStores.length > 0">`; `showInitOffer` is true only for the two missing-store codes.

**Evidence:** Read of `StoreStep.vue:L731-761` and `L259-261`.

**Fix:** Render "Create a new store" in its own section whenever `storeIssues.length > 0`, independent of `healthyStores`.

#### F29 · [spec] · Confirmed

**Where:** `client/src/components/settings/InfoTab.vue:L62-95` (`copyInfo`/`copyConfig`)

**What:** Non-secret app info and config are copied with `Clipboard.writeWithTimeout` directly, bypassing the Pinia clipboard store that owns timer execution; the returned `expiresAt` is discarded, so the "timed" write persists indefinitely.

**Context:** Q27 decision: "Persistent write is the default: Clipboard.writeText (no config, no timer) ... the timed secret write is explicit — Clipboard.writeWithTimeout". `clipboard.ts:L92-104` documents using `writeText()` for content that must stay. `BinaryGuide.vue:L79` follows this; InfoTab is the only non-secret caller of the timed API.

**Fix:** Use `Clipboard.writeText` (or `useClipboardStore().copy`) for both buttons.

#### F30 · [spec] · Question

**Where:** `client/src/components/onboarding/StoreStep.vue:L198-221` and `client/src/services/store-repair.ts:L40-64`

**What:** `replaceRecipient` comments out every active line in `.gpg-id`, including still-valid recipients and other unknown ones, when only one recipient was reported unknown.

**Context:** Spec story 24: ".gpg-id rewrite format: New recipient on line 1; previous entries preserved below, each prefixed with `#`" — read literally this mandates commenting out all prior lines, which is what `store-repair.ts:L50-54` does. The question is intent when `.gpg-id` mixes valid and unknown recipients: after one replacement, the valid recipients are no longer active. UI copy at `StoreStep.vue:L672-677` says "the old entry is kept as a comment" (singular), conflicting with all-lines behaviour.

**Impact:** If unintended, multi-recipient stores silently lose active recipients after a single-recipient repair; new passwords are not decryptable by other key holders.

**Fix:** If only the reported recipient should change, pass the offending `keyId` into `StoreRepair.replaceRecipient` and comment out only matching lines; otherwise correct the UI copy.

#### F31 · [spec] · Question

**Where:** `client/src/services/config.ts:L184-226` (`save`), `L555-577` (`setValues`), `client/src/services/store.ts:L151,220,244`

**What:** Should `Config.save()` also run `ConfigValidator.validateContent`? Today only the raw editor (`replaceText`) does, so Settings/store-wizard writes can persist a nonexistent `gnupg_home` without the story-33 warning at write time.

**Context:** Spec story 33: "As a user with a custom GNUPGHOME that does not exist, I want a content warning, so that silent fallbacks do not confuse me later." `ConfigValidator.validateText` is called from `replaceText` and `useConfigStatus.refresh` (onboarding Config step), but `save()` calls only `validateAppConfig` and is the path used by `setValue`/`setValues`/`removeValue`, including `store.ts` writes of `gnupg_home`.

**Fix:** If the warning should be immediate, call `ConfigValidator.validate` inside `Config.save()` and refuse writes with blocking errors; if read-time-only is intended, document it in `save()`'s contract.

### Smell

#### F32 · [smell] · Minor

**Where:** `client/src/pages/test.vue:L1-374` and `client/src/route-map.d.ts:L55-61`

**What:** The developer diagnostic page is a first-class production route (`/test`) in the built bundle (`test-CFBmrnTV.js`), exposing internal probes, a hardcoded fake secret, and shell-exec demos.

**Context:** `route-map.d.ts` declares `/test` alongside the real routes; `mask build --dev` output includes the test chunk; no route guard or dev-only `define` excludes it.

**Fix:** Guard the route with `import.meta.env.DEV` or move `test.vue` outside `src/pages/` into a dev-only harness.

#### F33 · [smell] · Minor

**Where:** `neutralino.config.json:L40` `modes.window.enableInspector`

**What:** The release window mode ships with the Chromium inspector enabled.

**Context:** `git blame` shows the flag was added in the container-testing commit `d5c9215` and never removed; this config is what `mask build --dev`/`mask release --full` embed.

**Fix:** Set `enableInspector: false` in `neutralino.config.json`; keep `true` only in `neutralino.config.container.json`.

## Declined to judge

- `lib/generate-password.ts` / `wordlist.ts` — `secureRandomInt` rejection sampling is unbiased for the used max values; wordlist has 2448 entries with no meaningful duplicates. No finding.
- `lib/tree-state.ts`, `tree-index.ts`, `DirectoryTree.vue` — index/visible-tree derivation reviewed; no defect found.
- Neutralino `envs` replacing the child environment — verified from upstream `execle`/TinyProcessLib; documented in `askpass.ts:27-29` and worked around. Judged not a defect.
- `checkSneakyPath` vs pass's `check_sneaky_paths` — verified line-for-line equivalent; symlink traversal is inherited pass behaviour.
- `pass --version` / `gpg --version` regexes — checked against vendored output formats; no finding.
- TOCTOU windows in `createDefault`/`importText`/`replaceText` — acknowledged in-code with re-checks; residual window not judged.
- `vite.config.ts` `host: true` / `allowedHosts: true` — dev-server only, outside packaged artifact.
- `@neutralinojs/lib` fork contents and `binaryVersion` 6.9.0 vs container 6.8.0 — cannot verify offline.
- Full GUI walkthrough of every remediation branch (key creation/import, config import/editor, store repair variants) — onboarding auto-advance, empty-store handoff, and generator/copy/settings tabs were exercised; the remaining branches were reviewed statically.
- Windows and macOS runtime behaviour — no VM for those platforms.

## Unverified

| Id  | Claim                                             | Why unconfirmed                     | What would confirm it                                        |
| --- | ------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------ |
| F3  | Custom-GNUPGHOME repair picker uses wrong keyring | Static trace only                   | App run with a store whose `gnupg_home` differs from default |
| F5  | Windows CMD quoting breakout                      | No Windows VM / shipped binary      | Windows repro with a quote-bearing argument                  |
| F9  | `selectEntry` out-of-order race                   | Interleaving reasoned, not observed | Instrument `Entries.show` with delayed out-of-order results  |
| F21 | `spawn` stdin partial write / close race          | Native timing- and size-dependent   | Large armored-key import in the app                          |
| F25 | Duplicate release CI runs                         | No Actions run available            | Inspect two runs after a release-please merge                |
| F26 | `unpublished` triggers a failing upload           | No live release event               | Delete/unpublish a release and watch the workflow            |

## Roll-up

| Axis        | Critical | Important | Minor | Question |
| ----------- | -------- | --------- | ----- | -------- |
| correctness | 1        | 15        | 10    | 0        |
| spec        | 0        | 1         | 2     | 2        |
| smell       | 0        | 0         | 2     | 0        |

**External resources consulted:** `docs/external-resources/pass/pass.sh` (source of truth for F1/F7/F8/F9), `neutralino/configuration/modes.md` and `cli/internal-cli-arguments.md` (F14), `j-toml/xOptions.md` (F18), the two `docs/specs/` design docs, `tanstack-hotkey` reference, and vendored Playwright/Vitest docs. `docs/external-resources/neutralino/{cpp,js}` are **symlinks** to `/home/othman/work/forks/neutralino/{cpp,js}` (revealed by `readlink -f`); the C++/JS source is present there and is the source of truth per AGENTS.md. The neutralino directory itself holds only Markdown/HTML docs, which is why the first pass appeared to lack the source. The vendored native code confirms the mechanisms in F5 and F21 directly: `os.cpp:157,206` wrap commands as `cmd.exe /c "<command>"` on Windows; `os.cpp:277` calls `childProcess->write(evt.stdIn)` discarding the bool; `os.cpp:279-280` calls `close_stdin()`; `tinyprocess/process_unix.cpp:324-334` performs a single `::write(*stdin_fd, bytes, n)` with no partial-write loop; `os.cpp:510-514` returns `NE_OS_UNLTOUP` when the process id is already gone.

**Coverage:** All `client/src` source files in the four assigned areas were read, plus connected services, types, vendored `pass.sh` and Neutralino docs, build/CI config, and all four workflows. CodeGraph was used for structure; git history for regressions. Runtime verification in the Void VM: onboarding auto-advance through all steps, empty-store handoff to the main app, entry create/duplicate-overwrite (F1), generator, clipboard with `clear_after_seconds` 45 and 0 (F13), settings tabs, and tilde-path `pass ls` behaviour (F2). `mask build --dev` and `mask typecheck` both pass. Six of 33 findings remain Unverified, each with a concrete confirmation path.
