# Code Review: pass-gui (whole codebase)

- **Date:** 2026-12-10@05:34pm
- **Reviewer:** SeniorReviewer
- **Scope:** Whole `client/src` tree at `main` (`54798ce`, clean working tree), plus root build/packaging config, CI workflows, and the vendored `pass`, Neutralino C++/JS, j-toml and tanstack-hotkey sources under `docs/external-resources/`. Two earlier review documents exist at `docs/code-review/2026-11-23-*.md`; this review re-derives findings from the current tree independently and marks which ones are new.
- **Commits:** whole tree, not a range. HEAD is one docs-only commit above the tree the earlier reviews covered (`d909054`).
- **Spec:** `docs/specs/2026-07-28-entry-raw-mode-design.md`, `docs/specs/2026-07-27-entry-detail-secret-controls-design.md`, `docs/specs/2026-08-02-result-migration-architecture.md`, `docs/grilling/2026-08-24-onboarding-overhaul-decisions.md` (Q1-Q29), `PRODUCT.md`, `CONTEXT.md`. Issue #21 itself lives only on GitHub.
- **Standards:** `AGENTS.md`, `biome.json`, `client/tsconfig*.json`, `docs/context.md`, plus the pass shell source as the source of truth for `pass` behaviour.

## Consent

| Command / action                                                        | Status                                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Reading, `grep`/`rg`, `git` inspection, codegraph-free structural reads | free, done                                                         |
| `mask typecheck` (`vue-tsc --build`)                                    | approved as static analysis, run — exit 0, no diagnostics          |
| `mask lint --reporter concise` (Biome)                                  | approved as static analysis, run — exit 0, 258 files clean         |
| Pure-logic repros in `/tmp/opencode/review-passgui` (`bun`, `g++`)      | approved as static analysis, run                                   |
| Running the app, dev server, installers, or tests                       | **not approved** (caller: "don't run the project") — not performed |
| Anything touching the real password store or host machine               | **forbidden** — not performed                                      |
| Writing the review report under `docs/code-review/`                     | approved (review artifact, not code under review)                  |

No production code was edited. `pnpm` was added to `PATH` for the two `mask` checks; no dependency was installed.

## Summary

This is a Neutralino + Vue desktop front end over GNU `pass`: a readiness/onboarding state machine, a store tree with CRUD dialogs, clipboard with auto-clear, generation, and a TOML config surface. Typecheck and lint are clean, but the review found 46 issues: one Critical (silent overwrite on entry creation), 17 Important (silent overwrite on move, unchecked directory copy, per-store `GNUPGHOME` never applied, settings store-switch no-op, a selection race, path handling that can escape or mislocate the store, and several packaging/release defects), 26 Minor, and 2 Questions. The single most important thing: the mutation layer relies on `pass`'s overwrite prompt, which `pass` disables whenever stdin is not a TTY — exactly the app's execution context.

## Findings

### Critical

#### F1 · [correctness] · Unverified

**Where:** `client/src/services/entries.ts:L164-177` in `Entries.insert`

**What:** Creating an entry at an existing path silently overwrites it: `insert` performs no existence pre-check, and `pass insert -m` never prompts in the app's non-TTY execution context.

**Context:** `Entries.copy` (`L225-255`) has a deliberate `Fs.exists` no-clobber check; `insert` and `move` do not. The create path is `EntryForm.handleSubmit` → `treeStore.insertEntry` → `Entries.insert({path, content})` with no `force`, → `Pass.exec(["insert","-m",path], {stdIn})`. `Pass.exec` uses `Neu.exec`, and the vendored `pass.sh` `yesno()` is `[[ -t 0 ]] || return 0` (`docs/external-resources/pass/pass.sh:L49-51`), so the overwrite guard at `pass.sh:L484` (`[[ ${force} -eq 0 && -e ${passfile} ]] && yesno ...`) passes without asking. `pass insert -m` reads the new content from stdin and re-encrypts over the existing file.

**Impact:** A typo or a reused name in the New Entry form destroys the existing encrypted entry with no prompt, error, or toast; the form closes as if it succeeded.

**Fix:** Mirror `Entries.copy`: resolve `Fs.join(Pass.storePath, `${path}.gpg`)`, call `Fs.exists`, and return `EntriesWriteError(path, "exists", …)` before `Pass.exec` whenever `force` is false. `EntryForm` already renders the `Err` message.

**Unverified reason:** Static trace only; the app was not run. Confirm by creating an entry, then creating it again with different content and comparing the ciphertext hash. (The earlier end-to-end review confirmed this one at runtime.)

---

### Important

#### F2 · [correctness] · Unverified

**Where:** `client/src/services/entries.ts:L269-289` in `Entries.move`

**What:** `move` has no destination existence check; in the app's non-TTY context `pass mv` forces `-f`, so renaming or moving onto an occupied path destroys the destination.

**Context:** `pass.sh:L690-691`: `local interactive="-i"; [[ ! -t 0 || ${force} -eq 1 ]] && interactive="-f"`, then `mv "${interactive}" -v …`. `RenameEntryDialog.handleSubmit` (`L61-94`) and `MoveOrDuplicateDialog.handleSubmit` (`L115-146`) only reject the same path; neither probes the target. `Entries.copy` does probe, which makes `move` the odd one out.

**Impact:** Renaming an entry to a name already in use, or pasting a cut entry over an existing one, silently deletes the destination's data.

**Fix:** Add the same `Fs.exists` pre-check used by `copy`, for both `<newPath>.gpg` and the directory form `newPath`.

**Unverified reason:** Static trace through vendored `pass.sh`; the app was not run. Confirm by renaming an entry onto an existing name and diffing the store tree.

#### F3 · [correctness] · Unverified

**Where:** `client/src/services/entries.ts:L225-255` in `Entries.copy`

**What:** The no-clobber check only probes `<store>/<newPath>.gpg`, so an existing **directory** destination is never detected; `pass cp` then runs `cp -f -r` and merges into it.

**Context:** Directories legitimately reach `copy()`: `AppSidebar.vue:L80-99` and `Tree.vue` put `node.type === "DIRECTORY"` into the copy buffer, and `pasteEntry` calls `duplicateEntry` → `Entries.copy`. For `newPath = "Existing/Sub"`, `Fs.join(storePath, "Existing/Sub.gpg")` is absent even when `Existing/Sub` is a populated directory. `pass.sh:L688` skips the `.gpg` suffix when the destination is a directory, and `L712` runs `cp -f -r`.

**Impact:** Copying a folder onto an existing folder overwrites or merges its encrypted files with no warning.

**Fix:** Probe the real destination: `Fs.exists(Fs.join(storePath, newPath))` and, for file sources, the `.gpg` variant too; carry the source `nodeType` into `duplicateEntry`.

**Unverified reason:** Static trace; app not run. Confirm by pasting a copied folder onto a same-named folder.

#### F4 · [correctness] · Confirmed

**Where:** `client/src/stores/active-store.ts:L36-61` (`applyStore`), `client/src/services/gpg.ts:L74-76` (`setHome`), `client/src/services/pass.ts:L243-246` (`exec`)

**What:** A store's configured `gnupg_home` is never applied to real entry operations. `applyStore` sets `Pass.storePath` and `currentStoreConfig`, but nothing calls `Gpg.setHome`; `Pass.exec` injects the global `Gpg.homeDir` only.

**Context:** `rg -n "setHome|getGpgHome|Gpg\.homeDir|gnupg_home" client/src` shows `setHome` and `getGpgHome` have no callers/consumers (only their definitions), and `pass.ts:L246` is `if (Gpg.homeDir) defaultEnvs.GNUPGHOME = Gpg.homeDir;` using the process-global home. Readiness _does_ validate against the per-store home (`readiness.ts:L239-244` → `StoreValidation.verifyRecipients`/`validateBehavior`), so the app can report READY while actual `pass show/insert` run against the default keyring and fail to decrypt/encrypt.

**Impact:** Any user with a per-store `GNUPGHOME` gets a successful readiness screen but broken entry operations (decryption failures, or encryption to keys in the wrong keyring). The custom-home feature is effectively inert.

**Evidence:**

```
$ rg -n "setHome|getGpgHome" client/src
services/gpg.ts:74:  setHome(home: string): void {
stores/active-store.ts:146:  function getGpgHome(): string | undefined {
stores/active-store.ts:147:    return currentStoreConfig.value?.gnupg_home;
```

**Fix:** In `applyStore`, call `Gpg.setHome(storeCfg.gnupg_home ?? "")` (and clear it when unset), or pass the per-store home through the scoped `Pass.exec` options. Keep readiness and operations on the same resolved home.

#### F5 · [correctness] · Confirmed

**Where:** `client/src/pages/settings.vue:L160-162` in `handleSaveGeneral`

**What:** Switching the active store in Settings saves `core.active_store` to config but never calls `activeStore.switchStore()` / `applyStore()`, so `activeStore.storePath` and `Pass.storePath` stay on the old store for the session.

**Context:** `applyStore` (`active-store.ts:L36-61`) is the only place that resolves the path and calls `Pass.setStorePath`; its callers are `load()` and `switchStore()`. `rg -n switchStore client/src` finds it only in `active-store.ts` and `StoreStep.vue`. `handleSaveGeneral` is `void saveSection("core", { active_store: generalForm.value.activeStore });`. `entry-tree.ts:L327-333` also watches `activeStore.storePath`, which never changes here.

**Impact:** After switching stores in Settings the user keeps browsing, copying and encrypting against the previous store until restart, with no warning.

**Evidence:**

```
$ rg -n 'saveSection\("core"|switchStore' client/src/pages/settings.vue client/src
pages/settings.vue:161:  void saveSection("core", { active_store: generalForm.value.activeStore });
stores/active-store.ts: callers of applyStore: load() L78, switchStore() L93
```

**Fix:** Replace `handleSaveGeneral` with `await activeStoreStore.switchStore(generalForm.value.activeStore)` and surface the `Result` via `useNotifyResult`; restore the previous value on failure.

#### F6 · [correctness] · Unverified

**Where:** `client/src/stores/entry-tree.ts:L66-88` in `selectEntry`

**What:** Rapid selection changes have no request-generation guard, so an out-of-order `Entries.show` result can attach the old entry's secret to the new `currentPath`.

**Context:** `selectEntry` writes `currentPath.value = path` before awaiting `Entries.show(path)` (L75-78) and writes `currentEntry.value = detail` unconditionally in `.inspect` (L80-82). `Entries.show` launches a child process, so completion order is not tied to call order. `EntryDetail.copySecret` copies `entry.value.secret` but stamps the toast/clipboard path with `treeStore.currentPath` (`EntryDetail.vue:L117-137`), so the two can diverge.

**Impact:** Clicking quickly between two entries can copy entry A's password under entry B's path, and show stale secret content.

**Fix:** Capture a monotonic request id at the start of `selectEntry` and apply results only when it is still current; copy using `entry.value.path` rather than `treeStore.currentPath`.

**Unverified reason:** The interleaving is reasoned from code; app not run. Confirm by instrumenting `Entries.show` to return two results out of order and asserting `currentEntry.path === currentPath`.

#### F7 · [correctness] · Unverified

**Where:** `client/src/stores/entry-tree.ts:L261` in `pasteEntry`

**What:** `Fs.join(destinationDir, fileName)` is called with a **store-relative** `destinationDir`; Native `getJoinedPath` ends in `std::filesystem::weakly_canonical`, which turns the result absolute whenever the leading segment already exists relative to the process CWD.

**Context:** `destinationDir` comes from `VisibleNode.path`/`EntryNode.path`, which are store-relative (`toEntryNodes` in `store-walker.ts:L55-67`). The C++ (`api/fs/fs.cpp:L1097-1112`) joins with `/=` then `weakly_canonical`. I compiled and ran the exact semantics: with an `Email` directory present in CWD, `weakly_canonical("Email/work")` → `"/<cwd>/Email/work"`; with nothing present it stays relative. That absolute path is then passed to `Entries.copy`/`move`, whose `Fs.join(storePath, newPath)` lets the absolute operand replace `storePath`, so the pre-check probes one place while `pass cp/mv` (which prefixes `PASSWORD_STORE_DIR`) writes to a nested `~/.password-store/<abs-path>`.

**Impact:** Pasting into a folder whose first segment collides with a name in the process CWD silently writes the entry to a wrong nested location inside the store (or checks the wrong destination). CWD is commonly `$HOME`, where names like `Documents`, `Downloads`, `Desktop`, `Public` exist.

**Fix:** Do not canonicalize store-relative paths. Build the destination by plain concatenation (`destinationDir ? `${destinationDir}/${fileName}` : fileName`), as `MoveOrDuplicateDialog.buildFullDestination` already does, or pass the store root as the first segment to `Fs.join`.

**Unverified reason:** The `weakly_canonical` behaviour was confirmed with a compiled C++ repro, but the end-to-end app effect was not run. Confirm by pasting into a store folder named like a directory in CWD and inspecting the resulting tree.

#### F8 · [correctness] · Confirmed

**Where:** `client/src/stores/entry-tree.ts:L193-222` in `createFolder`

**What:** `createFolder` passes the user-typed folder path straight to `Fs.mkdir` with no `validatePath`/sneaky-path check; `..` segments are resolved by `Fs.join`'s `weakly_canonical`, so a folder name like `../../evil` creates a directory **outside** the password store.

**Context:** `CreateFolderDialog.buildFullPath` (`L40-45`) and `MoveOrDuplicateDialog.createNewFolder` (`L87-113`) only trim and require non-empty names; the folder name is not validated. `createFolder` then does `Fs.join(storeDir, folderPath)` → `Fs.mkdir(fullPath)`. I compiled the exact C++ semantics: joining `/home/user/.password-store` with `Email/../../evil` yields `"/home/user/evil"`. Entry paths are protected because they flow through `Pass.exec`'s `validatePath`, but folder creation bypasses that boundary entirely.

**Impact:** A user (or a mistaken folder name) can create directories anywhere the process can write, outside the store. The README claims directory-traversal prevention.

**Evidence:**

```
$ g++ -std=c++17 traversal.cpp && ./traversal
raw joined:        "/home/user/.password-store/Email/../../evil"
weakly_canonical:   "/home/user/evil"
```

`rg -n "validatePath|checkSneakyPath" client/src/stores/entry-tree.ts` → no matches.

**Fix:** Run `validatePath(folderPath)` (or reject any segment equal to `..` / absolute paths) before joining and `mkdir`, in both `createFolder` and `MoveOrDuplicateDialog.createNewFolder`.

#### F9 · [correctness] · Confirmed

**Where:** `client/src/lib/parse-pass-show.ts:L22,L27,L30` in `parsePassShowOutput`

**What:** `stdout.trim()` before `lines[0]` strips leading whitespace from the stored password, so reveal/copy show a different value than the entry holds.

**Context:** `const trimmed = stdout.trim()` (L22) then `const secret = lines[0]` (L30). `EntryDetail` reveals and copies `entry.secret` (`L135-138`, `L209-212`), while edit mode parses `entry.raw` verbatim via `parseEntryContent` (`EntryForm.vue:L72`) — so edit preserves what copy corrupts. A whitespace-only first line is treated as empty by `EntryForm`'s `if (!secret.value)` check and the next line becomes the secret on re-read.

**Impact:** A password with leading whitespace copies a value that fails to authenticate.

**Evidence:**

```
$ bun repro.mjs
--- 1. leading whitespace on stored password ---
stored first line: '  s3cr3t  ' -> parsed secret: "s3cr3t  "
```

**Fix:** Derive `secret` from `stdout.split("\n")[0]` verbatim; use `trim()` only for the empty-output check. Update the L29 comment.

#### F10 · [correctness] · Confirmed

**Where:** `client/src/services/store.ts:L237-248` in `Store.set`; `client/src/components/settings/StoresTab.vue:L99-105`

**What:** `Store.set` always writes `gnupg_home: data.gnupg_home ?? store.ok.gnupg_home`; when both are absent it writes literal `undefined` into `_raw`, which j-toml cannot serialize, so the save fails and the cache is left poisoned. The same `??` also makes clearing an existing `gnupg_home` impossible.

**Context:** `StoresTab` builds `{ path, gnupg_home: editStoreForm.value.gnupgHome || undefined }`; a blank GNUPGHOME is the common case and becomes `undefined`. `Config.setValue` assigns it into `_raw`; `Config.save` lets zod accept it (`gnupg_home: z.string().optional()`) and `toml.stringify` then throws. The stringify-error branch of `Config.save` (`config.ts:L226-232`) also returns without the cache eviction done on the validation branch (`L215-216`), so subsequent saves keep failing. Because `data.gnupg_home ?? store.ok.gnupg_home` falls back to the old value, setting the field blank cannot remove it.

**Impact:** Editing any store without a GNUPGHOME reports "Failed to save store", leaves unsaved values on screen, and breaks Generation/Clipboard/GPG saves for the rest of the session.

**Evidence:**

```
$ bun --eval 'import * as TOML from "@ltd/j-toml"; try { console.log(TOML.stringify({stores:{s1:{path:"/x",gnupg_home:undefined}}})); } catch(e) { console.log("THROWS:", e.message); }'
THROWS: toml can not stringify "undefined" type value
```

**Fix:** Omit `gnupg_home` when undefined (build the object conditionally), or route through `Config.setValues`, which deletes undefined keys (`config.ts:L568-574`). Invalidate the cache on the stringify-error branch too.

#### F11 · [correctness] · Unverified

**Where:** `client/src/services/clipboard.ts:L123-133` (`writeWithTimeout`), `client/src/stores/clipboard.ts:L44-66` (`startTimer`)

**What:** `clear_after_seconds = 0`, documented in the UI as "0 to disable", makes every secret copy clear the clipboard immediately instead of never clearing it.

**Context:** `ClipboardTab.vue:L60-62` says "Seconds before clipboard is cleared. 0 to disable."; `settings.vue:L180-190` clamps with `Math.max(0, …)` and the schema allows 0 (`.nonnegative()`, `config-validation.ts:L36-39`). `writeWithTimeout` computes `expiresAt = Date.now() + 0`; `startTimer` schedules `tick` at `Math.min(0, 1000)` ms, and `tick` calls `void clear()` on the first run.

**Impact:** With the documented "disable" value, copying a password empties the clipboard before it can be pasted.

**Fix:** Treat 0 as opt-out: in `copyWithTimeout`, skip `startTimer` when `action.timerSeconds === 0`; keep the clamp and UI text.

**Unverified reason:** Static reading; app not run. (The earlier review confirmed it at runtime.) Confirm by setting 0 and reading the clipboard after a copy.

#### F12 · [correctness] · Confirmed

**Where:** `client/src/services/clipboard.ts:L122,L127`; `client/src/components/settings/ClipboardTab.vue:L64-112`

**What:** The Clipboard "Selection" setting (`clipboard`/`primary`/`secondary`) is read into `ClipboardAction.selection` but never used for the write or the clear; Neutralino's clipboard API has no selection parameter.

**Context:** `writeWithTimeout` always calls `neuClipboard.writeText(secret)` and `clear()` calls `neuClipboard.clear`. `rg -n "\.selection" client/src` shows only config/UI read-write plus the unused field. The tooltip promises X11 middle-click (primary) and a third buffer (secondary).

**Impact:** Users who pick `primary`/`secondary` get the standard clipboard; the promised middle-click paste never receives the password.

**Evidence:** `rg -n "\.selection" client/src` → `services/clipboard.ts:122` (read), `stores/...` none, `pages/settings.vue` (form only). No branch on selection in `writeText`/`clear`.

**Fix:** Remove the control and config key until a native multi-selection API exists, or implement it explicitly (e.g. `xclip`/`xsel` on Linux) and make `clear()` target the same selection.

#### F13 · [correctness] · Confirmed

**Where:** `client/src/services/readiness.ts:L332-346` in `resolveGnupgHome`

**What:** The per-store GNUPGHOME lookup compares the raw config path with the already-resolved absolute `storePath`, so `~/…` paths stored in config never match and the override is silently ignored during readiness.

**Context:** `active-store.ts:L50-59` resolves the configured path before `Readiness.check(storePath)`. Onboarding's default is literally `~/.password-store` (`StoreStep.vue:L229`) and `Store.create` writes it verbatim (`store.ts:L151-153`). The loop is `if (store.path === storePath && store.gnupg_home)`. The result feeds recipient verification and `GNUPGHOME` for the behavioral `pass ls`.

**Impact:** A store with a custom GNUPGHOME is validated against the wrong keyring — false "unknown recipient"/"behavioural check failed" blockers, or a store accepted that will not decrypt.

**Evidence:** `readiness.ts:L340` compares `store.path === storePath`; `active-store.ts:L50` resolves via `Path.resolveUserPath` first.

**Fix:** Resolve both sides before comparing, or key the lookup on the active store name instead of path.

#### F14 · [correctness] · Confirmed

**Where:** `neutralino.config.json:L10` `defaultMode`

**What:** The production config uses `"defaultMode": "chrome"` but defines only `modes.window`; the app therefore requires a pre-installed Chromium/Chrome/Edge and all `modes.window` settings (including `maximize`) are inert.

**Context:** `git show d909054 -- neutralino.config.json` changed only this line (`browser` → `chrome`). The vendored Neutralino docs state chrome mode needs an installed Chromium-based browser. `neutralino.config.container.json` uses `cloud`.

**Impact:** Packaged installers can fail to launch on machines without Chrome/Chromium/Edge, and the window settings shipped in the same file do nothing.

**Evidence:** `rg -n 'defaultMode|enableInspector|"window"' neutralino.config.json` → `defaultMode: "chrome"` and only a `modes.window` block.

**Fix:** Restore `"defaultMode": "window"` for installer builds, or add a documented `modes.chrome` block with the Chrome prerequisite.

#### F15 · [correctness] · Confirmed

**Where:** `.github/workflows/release.yml:L139-141,L169`

**What:** The artifact-attachment job reads `needs.resolve.outputs.tag` but declares only `needs: [build-linux, build-macos]`; `resolve` is a transitive dependency, so its outputs are not exposed and `TAG` is empty.

**Context:** `resolve` (L16-45) produces `tag`; both build jobs depend on it but declare no outputs. GitHub Actions exposes only direct dependencies through `needs`. The final step is `gh release upload "$TAG" artifacts/**/* --clobber`.

**Impact:** Upload fails, so built binaries are never attached and the release pipeline cannot complete its purpose.

**Evidence:** `sed -n '139,170p' .github/workflows/release.yml` → `needs: [build-linux, build-macos]` and `TAG="${{ needs.resolve.outputs.tag }}"`.

**Fix:** `needs: [resolve, build-linux, build-macos]`.

#### F16 · [correctness] · Unverified

**Where:** `client/src/components/onboarding/StoreStep.vue:L361` in the health-probe `watch`

**What:** The probe passes the raw config path (e.g. `~/.password-store`) to `Readiness.check`, so the behavioral `pass ls` runs with a literal tilde and healthy configured stores are misclassified as unhealthy.

**Context:** Every other `Readiness.check` caller passes a resolved path (`active-store.ts:L50`; `onboarding.vue:L130-140`). `Pass.exec` forwards `PASSWORD_STORE_DIR` verbatim (`pass.ts:L243-262`), and `pass` does not expand `~` (only `Fs.*` does). The probe feeds the "Switch to a healthy store" list.

**Impact:** With the default tilde config, the healthy-store alternative never appears and onboarding can dead-end.

**Fix:** Resolve each candidate (`Path.resolveUserPath(cfg.path)`) before probing, and compare resolved paths when filtering.

**Unverified reason:** Static trace; app not run. Confirm with a store configured as `~/.password-store` and a second healthy store.

#### F17 · [correctness] · Confirmed

**Where:** `client/src/components/onboarding/StoreStep.vue:L32-53,L143-158`; `client/src/lib/step-machine.ts:L28-34`

**What:** `STORE_SCAN_FAILED` is a blocking state that makes the Store step current, but StoreStep has no issue category or guidance for it and renders "The Store has no blocking issues."

**Context:** `Readiness.checkStore` emits it when `Fs.join` fails (`readiness.ts:L205-218`) and `checkStoreEmpty` when the entry scan fails (`L300-314`); `step-machine.ts` includes it in the store blocker set. StoreStep's issue unions and `storeIssues` omit it, so no remediation panel renders and `subtitle` reports success. The only in-file mention is a stale comment at L34 saying it never appears here.

**Impact:** A failed store scan lands on a "current" step that claims there is nothing to fix and offers only Re-check.

**Evidence:** `rg -n STORE_SCAN_FAILED client/src/components/onboarding/StoreStep.vue` → only L34 (comment); `rg -n STORE_SCAN_FAILED client/src/services/readiness.ts` → L211, L307.

**Fix:** Add a `ScanFailedIssue` type, include it in `storeIssues` with the reason and guidance, update `subtitle`, and remove the stale comment. If it should be non-blocking, have `checkStoreEmpty` return an info issue instead.

#### F18 · [correctness] · Unverified

**Where:** `client/src/lib/shell.ts:L25-55` (`quoteForWindows`); `client/src/services/neutralino.ts:L141-144` (`exec`)

**What:** On Windows, double-quoted arguments are nested inside Neutralino's own `cmd.exe /c "<command>"` wrapper; CMD does not honor backslash-escaped quotes or suppress `%VAR%` expansion inside quotes, so an argument containing `"` or `%` may break out and execute extra commands.

**Context:** The vendored `api/os/os.cpp:L157,L206` wraps commands as `command = "cmd.exe /c \"" + command + "\""` on both exec and spawn. `buildShellCommand` leaves the command token unquoted on Windows and wraps each argument with `quoteForWindows`, which follows `CommandLineToArgvW` rules, not CMD's parser. Reachable inputs include store paths from imported config (`PASSWORD_STORE_DIR`) and entry names.

**Impact:** If confirmed, a crafted imported config path or entry name can inject shell commands with the app's privileges on a supported platform.

**Fix:** On Windows pass an argv vector to a native helper (no shell), or reject arguments containing `"`, `%`, `^`, `&`, `|`, `<`, `>` and use CMD `^` escaping.

**Unverified reason:** Needs Windows plus the shipped binary; CMD semantics were reasoned from the documented parser and the vendored source, not observed.

---

### Minor

#### F19 · [correctness] · Confirmed

**Where:** `client/src/stores/entry-tree.ts:L304-322` (`startStoreWatcher`), `L327-333` (watch); `client/src/components/AppSidebar.vue:L71-77`

**What:** After an active-store switch, the entry tree is not reloaded and the store watcher is not re-armed to the new directory: `Watcher.watch("store", …)` returns early because the id already exists, and `loadTree` is only called when `hasStore` flips.

**Context:** `Watcher.watch` (`watcher.ts:L41`) is `if (Watcher.watchers.has(id)) return Ok(undefined);`. `loadTree` callers are `entry-tree.refresh` and `AppSidebar`'s `watch(() => activeStore.hasStore, …, {immediate:true})`; a switch keeps `hasStore` true so the watch does not fire. `watchTimer` is re-created, but it polls a watcher still pointed at the old store.

**Impact:** External changes to the newly active store are never detected until restart, and the tree can keep showing the previous store's entries. Latent today because Settings does not actually switch (F5); fixing F5 exposes it.

**Evidence:** `rg -n "loadTree\(" client/src` → only `entry-tree.ts:49,101` and `AppSidebar.vue:74`; `watcher.ts:L41` early return quoted above.

**Fix:** On store-path change, `Watcher.unwatch("store")` before re-arming, and call `loadTree()` (plus `clearSelection()`) from the same watch.

#### F20 · [correctness] · Confirmed

**Where:** `client/src/services/neutralino.ts:L329-331` in `spawn`

**What:** `spawn` awaits `os.updateSpawnedProcess(proc.id, "stdInEnd")` inside `wrapAsync` but discards the `Result`, so a failed stdin close is reported as success.

**Context:** The write of `stdin` (L313-327) is error-checked, but the close immediately after is not. Vendored `os.cpp` closes the fd and a failure there strands the child waiting for EOF. `Gpg.importTextCommand` and `createKeyCommand` are the users.

**Evidence:** `sed -n '328,332p' client/src/services/neutralino.ts` → `await wrapAsync(async () => await os.updateSpawnedProcess(proc.id, "stdInEnd"));` with no error branch.

**Fix:** Capture the result; on error, unwatch, kill/log the process, and return `Err`.

#### F21 · [correctness] · Confirmed

**Where:** `client/src/services/neutralino.ts:L386-406` in `commandExists`

**What:** Every failure from `exec` — native rejection, permission error, unexpected exit code — is collapsed into `Ok(false)` ("binary not installed").

**Context:** `exec` returns `Ok` only on exit 0; the function returns `Ok(true)` on success and falls through to an unconditional `Ok(false)` otherwise. `quiet` only suppresses the log for exit code 1. `Pass.passExists`/`Gpg.gpgExists` consume the boolean, so a genuine execution failure is reported as "missing binary" and drives the NEED_PASS/NEED_GPG onboarding states.

**Evidence:** `sed -n '386,406p' client/src/services/neutralino.ts` → two `if (isOk()) return Ok(true)` branches and a trailing `return Ok(false)`.

**Fix:** Return `Err` for native errors and exit codes other than the "not found" one; reserve `Ok(false)` for that case.

#### F22 · [correctness] · Confirmed

**Where:** `client/src/services/pass.ts:L249-255` in `exec`

**What:** `Pass.exec` discards a `Config.load()` error and silently drops the configured `PASSWORD_STORE_GPG_OPTS`.

**Context:** `Config.load()` returns `Err` on parse/validation failure, but the `if (configResult.isOk())` guard swallows it with no log or propagation. Every password operation flows through `Pass.exec`.

**Evidence:** `sed -n '248,255p' client/src/services/pass.ts` → no `else`, no log, no `Err`.

**Fix:** Propagate the `Config.load()` error, or `Logger.warn` once and note in the stream box that configured GPG options were not applied.

#### F23 · [correctness] · Confirmed

**Where:** `client/src/services/gpg.ts:L439-452` in `Gpg.exec`

**What:** When `homeDir` is set, `Gpg.exec` replaces `options.envs` entirely with `{ GNUPGHOME }`, dropping any caller-supplied environment (unlike `Pass.exec`, which merges).

**Context:** `options: this.homeDir ? { ...options, envs: { GNUPGHOME: this.homeDir } } : options`. No caller passes `envs` today (no callers at all), so the bug is latent, but the API is exported and the asymmetry with `Pass.exec` invites it.

**Evidence:** `sed -n '439,452p' client/src/services/gpg.ts`.

**Fix:** `envs: { ...options?.envs, GNUPGHOME: this.homeDir }`.

#### F24 · [correctness] · Confirmed

**Where:** `client/src/stores/entry-tree.ts:L149-159` in `moveEntry` (DIRECTORY branch)

**What:** After a directory move, only `selectedPath` is rewritten; `currentPath` and `currentEntry` still point at the old location, so the detail view keeps showing a stale entry under a dead path.

**Context:** `selectedPath` is reassigned in both branches, but `currentPath`/`currentEntry` are not referenced after the move. Reachable from `Tree.vue:L207` → RenameEntryDialog and from cut/paste of folders. `EntryDetail.editPath` derives from these stale values.

**Evidence:** `sed -n '147,160p' client/src/stores/entry-tree.ts`.

**Fix:** Rewrite `currentPath` the same way as `selectedPath` and re-run `selectEntry`, or clear the selection when the moved directory contained the current entry.

#### F25 · [correctness] · Confirmed

**Where:** `client/src/components/EntryDetail.vue:L44-84`

**What:** If `Entries.show` fails, `currentEntry` becomes null while `currentPath` stays set; the 500 ms skeleton timer then sets `showSkeleton` and nothing ever clears it.

**Context:** The first watch schedules the timer when `currentPath` changes, guarded by `currentEntry?.path !== currentPath`; the second watch only clears it when a non-null `currentEntry` arrives. `selectEntry`'s error branch (`entry-tree.ts:L83-86`) sets `currentEntry = null`, which never satisfies that condition.

**Evidence:** `sed -n '44,84p' client/src/components/EntryDetail.vue`.

**Fix:** Clear the skeleton in the error path too (watch `treeStore.error`, or set `showSkeleton = false` when `selectEntry` resolves `Err`).

#### F26 · [correctness] · Confirmed

**Where:** `client/src/composables/use-tree-state.ts:L68-80` (`focusNext`)

**What:** When `focusedPath` is set but no longer exists in `visibleNodes`, `findIndex` returns -1, `Math.max(0, -1)` yields 0, and `focusNext` selects index 1 instead of the first item.

**Context:** `focusPrev` uses the same `Math.max(0, …)` but then walks backwards to the last item, so the two disagree. A stale focus is common after the tree refreshes or a search narrows the list.

**Evidence:** `sed -n '68,94p' client/src/composables/use-tree-state.ts`.

**Fix:** Treat `idx === -1` explicitly: next → 0, prev → last.

#### F27 · [correctness] · Confirmed

**Where:** `client/src/lib/parse-pass-show.ts:L46-57`

**What:** Duplicate metadata keys collapse (`metadata[key] = value`), so the detail view shows only the last value of repeated keys.

**Context:** `entry-content.ts` keeps metadata as an array and the raw-mode spec calls metadata entries repeatable; the display parser keeps a `Record`, losing earlier lines. Raw text is preserved in `EntryDetail.raw`, so edit is lossless, but display is not.

**Evidence:** `sed -n '46,58p' client/src/lib/parse-pass-show.ts`.

**Fix:** Keep an array of `{key, value}` (or preserve duplicates under a disambiguated key) and render all of them.

#### F28 · [correctness] · Confirmed

**Where:** `client/src/components/AppSidebar.vue:L80-129` (Mod+C/Mod+X/Mod+V hotkeys)

**What:** The global `Mod+C`, `Mod+X`, `Mod+V` hotkeys fire inside text inputs and open dialogs: tanstack-hotkeys defaults `ignoreInputs` to false for Ctrl/Meta shortcuts, and these registrations pass no override.

**Context:** Source `node_modules/.pnpm/@tanstack+hotkeys@0.8.0/.../manager.utils.ts:L30-34`: Ctrl/Meta combos return `ignoreInputs: false`. So with focus in the search box or an EntryForm field, Ctrl+C copies the _tree_ selection into the copy buffer and prevents the normal text copy; Ctrl+V pastes the tree buffer instead of text.

**Impact:** Text copy/paste is hijacked whenever a tree entry is selected, including while editing an entry.

**Fix:** Disable these hotkeys when a dialog/input is focused (`enabled` guard), or pass `ignoreInputs: true` and rely on the context menu for tree operations.

#### F29 · [spec] · Confirmed

**Where:** `client/src/components/settings/InfoTab.vue:L55,L160`

**What:** The Info tab reports `app_version: 0.0.1` / Version `0.0.1` while the shipped version is `0.1.0`.

**Context:** Spec intent is accurate system info (the tab is the "System Info"/"About" surface). `package.json:L4` and `neutralino.config.json:L9` say `0.1.0`; CI even rewrites neutralino.config.json from package.json, so InfoTab is the only stale copy.

**Evidence:** `rg -n '0\.0\.1|0\.1\.0' client/src ../../package.json ../../neutralino.config.json` → only `InfoTab.vue:55,160` use 0.0.1.

**Fix:** Expose the version once (e.g. a Vite `define` from `package.json`) and render it in both places.

#### F30 · [spec] · Confirmed

**Where:** `client/src/components/settings/InfoTab.vue:L62-96` (`copyInfo`, `copyConfig`)

**What:** Non-secret app info and config are copied with `Clipboard.writeWithTimeout` directly, bypassing the Pinia clipboard store that owns timer execution; the returned `expiresAt` is discarded, so the "timed" write persists indefinitely with no countdown.

**Context:** The grilling decision Q27 says: "Persistent write is the **default**: `Clipboard.writeText` (no config, no timer) … the timed secret write is explicit — `Clipboard.writeWithTimeout`." `BinaryGuide.vue:L79` follows it with `clipboard.copy`. InfoTab is the only non-secret caller of the timed API.

**Fix:** Use `Clipboard.writeText` (or `useClipboardStore().copy`) for both buttons.

#### F31 · [smell] · Confirmed

**Where:** `client/src/pages/test.vue` (whole file), `client/src/route-map.d.ts:L55-61`, `client/src/components/AppSidebar.vue:L154`

**What:** The developer diagnostic page is a first-class production route (`/test`), included in the built bundle, and the sidebar's brand title links to it. `.gitignore:L42` lists it while it is tracked.

**Context:** `route-map.d.ts` declares `/test` beside the real routes; no route guard or `import.meta.env.DEV` excludes it. It exposes internal probes, a hardcoded fake secret, and shell-exec demos. The brand link `<RouterLink to="/test">pass-gui</RouterLink>` makes it one click from the main UI.

**Evidence:** `git ls-files client/src/pages/test.vue` → tracked; `rg -n '"/test"' client/src/route-map.d.ts`.

**Fix:** Guard the route with `import.meta.env.DEV` (or move `test.vue` outside `src/pages/`), point the brand link at `/`, and remove the stale `.gitignore` entry or the file.

#### F32 · [correctness] · Confirmed

**Where:** `neutralino.config.json:L40` `modes.window.enableInspector`

**What:** The release window mode ships with the Chromium inspector enabled.

**Context:** `git blame` shows it came in with container testing and was never removed; this is the config `mask build`/`mask release` embeds. The container config is the appropriate place for it.

**Evidence:** `rg -n enableInspector neutralino.config.json` → `L40: true`.

**Fix:** Set `enableInspector: false` in `neutralino.config.json`; keep `true` only in `neutralino.config.container.json`.

#### F33 · [correctness] · Confirmed

**Where:** `.github/workflows/release.yml:L5`; `.github/workflows/release-please.yml:L30-42`

**What:** Two release-trigger defects: `release.types` includes `unpublished`, which `resolve` treats exactly like `published` (`should_build=true`, then upload to a deleted release); and a release-please merge both emits `release: published` and dispatches the workflow manually, so two full build/upload runs race for the same tag.

**Context:** `resolve` (release.yml:L39-42) sets `should_build=true` for every `release` event. `trigger-release` runs `gh workflow run release.yml` when `release_created == true`. No Actions run was available to observe the race.

**Evidence:** `sed -n '1,12p;28,46p' .github/workflows/release.yml`; `sed -n '30,42p' .github/workflows/release-please.yml`.

**Fix:** Drop `unpublished` from the trigger (or gate the jobs on `github.event.action == 'published'`), and keep a single trigger path.

#### F34 · [correctness] · Confirmed

**Where:** `client/src/stores/clipboard.ts:L83-98` (`copy`), `L51-56` (`tick`), `L125-135` (`clear`)

**What:** A non-secret copy does not disarm a previously armed auto-clear timer, and each toast's "Clear" action calls an unconditional `Clipboard.clear()`, so a stale timer or an older toast wipes newer clipboard content.

**Context:** `copy()` sets `persistentCopiedText` but never calls `stopTimer()`; `tick()` calls `void clear()` unconditionally on expiry; `Clipboard.clear` clears the OS clipboard without checking ownership. `BinaryGuide.vue:L79` uses `clipboard.copy()`.

**Evidence:** `sed -n '51,56p;83,98p' client/src/stores/clipboard.ts`.

**Fix:** Call `stopTimer()` at the start of `copy()`; give each copy a token and clear only when the token is still active.

#### F35 · [spec] · Confirmed

**Where:** `client/src/services/askpass.ts:L290-305` (`writeWrapper`)

**What:** The askpass wrapper is written into the user **cache** directory, while grilling decision Q22 specifies the **data** directory ("written + chmod'd into the data dir").

**Context:** `Path.getKnownPath("cache")` at L290. Functionally it works (the file is chmod 700 and re-written each use), but it puts a durable executable in cache, which cleaners may wipe, and diverges from the recorded decision.

**Fix:** Use `os.getPath("data")` (or update Q22 if cache is now the intended location).

#### F36 · [smell] · Confirmed

**Where:** `client/src/assets/main.css:L1,L10`

**What:** The app imports Google Fonts over the network at startup (`@import url("https://fonts.googleapis.com/...Inter...")`) but the theme declares `--font-sans: "Inter Variable"`, a different family name than the imported "Inter".

**Context:** This is a local-first desktop app: the remote import is a network dependency that fails offline and may be blocked by CSP; and when it does load, the declared family may not match, falling back to sans-serif.

**Fix:** Vendor the font file locally, and use the family name that matches it (or `Inter`).

#### F37 · [smell] · Confirmed

**Where:** `client/src/components/ModeToggle.vue`; `client/src/components/icons/Icon{Community,Documentation,Ecosystem,Support,Tooling}.vue`

**What:** Six components are never imported anywhere (the theme toggle and five starter icons), while `README.md:L43` still advertises a theme toggle.

**Context:** A per-file import scan over `components/` found zero references for each. They are dead weight in the bundle and stale documentation.

**Evidence:** `rg -n "IconCommunity|IconDocumentation|IconEcosystem|IconSupport|IconTooling|ModeToggle" client/src --glob '!components/icons/*'` → no matches.

**Fix:** Delete the unused files (or wire ModeToggle into the UI and update the README accordingly).

#### F38 · [spec] · Confirmed

**Where:** `client/src/components/onboarding/StoreStep.vue:L308-325,L360-371`; `client/src/components/onboarding/KeysStep.vue:L169-179`

**What:** Components contain `try/catch` and call services directly, against the result-migration architecture spec: "No `try/catch` outside service boundaries" and "Never call services directly" for components.

**Context:** Spec: `docs/specs/2026-08-02-result-migration-architecture.md:L11` ("No `try/catch` outside service boundaries"), `:25` ("Component … Never does … direct service calls"), `:68` ("Never call services directly. Never `try/catch`."), with the watcher/event subscription as the only documented exception. The onboarding components postdate the spec and follow a different pattern; the catches here are defensive around `StoreValidation.validate` and probes, not event subscriptions. `rg -l "@/services/" client/src/components client/src/pages` lists 16 component/page files.

**Impact:** The documented layering invariant is not enforced, and swallowed errors can hide real failures.

**Fix:** Either move these flows behind store actions (and return `Result` instead of catching), or amend the spec to record onboarding's exception explicitly.

#### F39 · [smell] · Confirmed

**Where:** `client/src/services/watcher.ts:L77-86` (`watch`)

**What:** If `events.on("watchFile", …)` fails after `createWatcher` succeeded, the native watcher is leaked (the function returns without `removeWatcher`).

**Context:** `unwatch` explicitly notes that native cleanup must always be attempted; the error path of `watch` does the opposite.

**Evidence:** `sed -n '77,87p' client/src/services/watcher.ts`.

**Fix:** On `onResult` error, call `filesystem.removeWatcher(watcherId)` before returning.

#### F40 · [smell] · Confirmed

**Where:** `client/src/services/readiness.ts:L52-58` (`check`)

**What:** The five checks are started concurrently (each async call begins immediately when the array is built) even though the class documents fixed sequential evaluation and short-circuiting.

**Context:** "Evaluation order is fixed. First blocking match wins … if pass is missing, we don't bother checking GPG keys" (`readiness.ts:L33-35`). In practice `checkGpgKeys`, `checkStore` (including a behavioral `pass ls`) all execute even when `pass` is missing; only the _result selection_ is sequential.

**Impact:** Wasted work and spurious error logs (running `gpg`/`pass` when they are absent), and a mismatch between documented and actual behaviour.

**Fix:** Await each check in turn and stop early (`for (const run of [checkPass, checkTree, …]) { const r = await run(); … if (r.stop) break; }`), or update the comment if concurrency is intended.

#### F41 · [spec] · Confirmed

**Where:** `client/src/services/readiness.ts:L88-160` (`checkPass`, `checkGpg`)

**What:** Readiness validates only `pass`'s version, never GPG's, even though `GPG_MIN_VERSION`, the `GPG_VERSION_TOO_OLD` issue code, and its Guide mapping all exist.

**Context:** `rg -n "checkVersion\(" client/src` → `Gpg.checkVersion` is called only from `pages/settings.vue:98`; `Readiness.checkGpg` only checks existence. `CONTEXT.md:L9-11` defines Readiness as "required binaries present **and new enough**", and `types/readiness.ts:L37-42` / `guides.ts:L354-360` define the too-old state, which is unreachable.

**Fix:** In `checkGpg`, run `Gpg.checkVersion()` and emit `GPG_VERSION_TOO_OLD` when invalid (mirroring `checkPass`).

#### F42 · [smell] · Confirmed

**Where:** `package.json:L5,L57`

**What:** The package description has a typo ("-store"), and `"workspaces": ["client"]` duplicates `pnpm-workspace.yaml`'s `packages: [client]`.

**Context:** pnpm reads `pnpm-workspace.yaml`; the npm-style `workspaces` field is redundant and can mislead tooling that reads it.

**Fix:** Fix the typo and drop the `workspaces` field.

#### F43 · [smell] · Confirmed

**Where:** `client/src/components/ui/sidebar/SidebarMenuSub.vue:L12`

**What:** The sub-menu `<ul>` carries `data-sidebar="menu-badge"` instead of `menu-sub`, so any styling keyed on the sub-menu attribute misses it.

**Context:** Stock shadcn-vue boilerplate, but it is a real attribute mismatch in the shipped component; nothing in this repo currently targets it.

**Fix:** Change to `data-sidebar="menu-sub"`.

#### F44 · [smell] · Confirmed

**Where:** `client/src/components/ui/stream-box/StreamBox.vue:L43-50`

**What:** `StreamBox.copy` writes to `navigator.clipboard` directly, bypassing the app's clipboard service/store, and swallows all errors.

**Context:** Every other copy path goes through `Clipboard`/`useClipboardStore` (which tracks ownership and failures); this one neither participates in auto-clear nor surfaces failure, and uses a browser API rather than Neutralino's native clipboard.

**Fix:** Use `useClipboardStore().copy(text)` and report the `Result`.

---

### Question

#### F45 · [spec] · Question

**Where:** `client/src/components/onboarding/StoreStep.vue:L198-221`; `client/src/services/store-repair.ts:L40-64`

**What:** `replaceRecipient` comments out **every** active line in `.gpg-id` when only one recipient was reported unknown. Is that intended for multi-recipient stores?

**Context:** The spec story (Q13) says: "new key ID line 1, old entries preserved below prefixed with `#`" — read literally, commenting all lines is what the code does. But the UI copy at `StoreStep.vue:L672-677` says "the old entry is kept as a comment" (singular), and after one replacement the still-valid recipients are no longer active, so new passwords are not decryptable by their key holders.

**Fix (depending on the answer):** If only the offending recipient should change, pass `issue.keyId` into `StoreRepair.replaceRecipient` and comment out only matching lines; otherwise correct the UI copy.

#### F46 · [spec] · Question

**Where:** `client/src/services/config.ts:L184-253` (`save`), `L555-577` (`setValues`)

**What:** Should `Config.save()` also run `ConfigValidator.validateContent`? Today only the raw editor (`replaceText`) does, so Settings/store-wizard writes can persist a nonexistent `gnupg_home` without the warning story 33 asks for.

**Context:** `ConfigValidator.validateText` is called from `replaceText` and `useConfigStatus.refresh`; `save()` calls only `validateAppConfig` (schema), and it is the path used by `setValue`/`setValues`/`removeValue`, including `store.ts` writes of `gnupg_home`. Story 33: "As a user with a custom GNUPGHOME that does not exist, I want a content warning, so that silent fallbacks do not confuse me later."

**Fix (depending on the answer):** If the warning should be immediate, call `ConfigValidator.validate` inside `save()` and refuse blocking errors; if read-time-only is intended, document it in `save()`'s contract.

## Declined to judge

- `client/src/lib/wordlist.ts` — EFF short wordlist; entropy and duplicate-freedom not exhaustively re-derived. The author owns it.
- `client/src/lib/generate-password.ts:L11-18` `secureRandomInt` — rejection sampling is unbiased for the maxima actually used; not re-proven here.
- `client/src/lib/shell.ts:L125-132` `checkSneakyPath` vs pass's `check_sneaky_paths` — verified equivalent to the vendored source. Symlink/canonical-path escape is a separate gap (recorded in the QtPass comparison) and was not re-run.
- Neutralino `envs` replacing the child environment — documented in `askpass.ts:L27-29` and previously verified; not re-litigated. Note that `pass` still resolves its helpers via execvp's default path.
- `client/src/services/config.ts` TOCTOU windows in `createDefault`/`importText`/`replaceText` — acknowledged in-code with re-checks; the residual window was not judged.
- `client/vite.config.ts:L22-26` (`host: true`, `allowedHosts: true`) — dev-server only, not in the packaged artifact.
- `@neutralinojs/lib` fork contents and the 6.9.0 vs 6.8.0 `binaryVersion` mismatch — cannot verify offline.
- macOS and Windows runtime behaviour, including F18's CMD parsing — no VM/binary available.
- `client/src/components/ui/**` shadcn-vue primitives — read in full; they are stock reka-ui forwarding wrappers with no logic of their own (only F43 noted).
- Remote font import being blocked by CSP — not verified without running the app.
- Full GUI walkthrough of every onboarding remediation branch — not run per the consent gate.

## Unverified

| Id  | Claim                                                      | Why unconfirmed                                              | What would confirm it                                                   |
| --- | ---------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| F1  | Insert silently overwrites an existing entry               | App not run; traced through vendored `pass.sh`               | Create an entry twice with different content; compare ciphertext hashes |
| F2  | Move/rename overwrites an occupied destination             | App not run; `pass.sh:L690-691` trace                        | Rename onto an existing name and diff the store                         |
| F3  | Folder copy merges into an existing directory              | App not run                                                  | Paste a copied folder onto a same-named folder                          |
| F6  | Out-of-order `show` mislabels the secret                   | Interleaving reasoned from code                              | Instrument `Entries.show` with delayed out-of-order results             |
| F7  | Paste destination becomes CWD-absolute on a name collision | C++ `weakly_canonical` semantics confirmed, app path not run | Paste into a store folder whose name exists in CWD; inspect tree        |
| F11 | `clear_after_seconds = 0` clears immediately               | Static reading; app not run                                  | Set 0, copy, read the clipboard                                         |
| F16 | Raw tilde path misclassifies healthy stores                | Static trace; app not run                                    | Configure `~/.password-store` plus a healthy second store               |
| F18 | Windows CMD quote breakout                                 | No Windows VM/binary                                         | Windows repro with a quote/percent-bearing argument                     |

## Roll-up

| Axis        | Critical | Important | Minor | Question |
| ----------- | -------- | --------- | ----- | -------- |
| correctness | 1        | 17        | 13    | 0        |
| spec        | 0        | 0         | 5     | 2        |
| smell       | 0        | 0         | 8     | 0        |

**Coverage:** Every first-party file under `client/src` was read in full (services, stores, composables, lib, pages, types, and all non-`ui/` components), plus the entire `components/ui/` shadcn-vue suite (4k lines), root config (`package.json`, `pnpm-workspace.yaml`, `biome.json`, `tsconfig*`, `vite.config.ts`, `neutralino.config*.json`, `Dockerfile`, `.gitignore`, `.editorconfig`, husky hooks), all four GitHub workflows, the committed specs/plans/grilling docs, and the vendored `pass.sh`, Neutralino C++ (`api/fs`, `api/os`, helpers), j-toml and tanstack-hotkey sources. `mask typecheck` and `mask lint` both pass (exit 0; Biome checked 258 files). Targeted pure-logic repros ran under `bun`/`g++` in `/tmp/opencode/review-passgui`. Runtime behaviour was not exercised: the caller forbade running the project, so 8 findings remain Unverified with confirmation paths above. Two earlier review documents exist for a nearly identical tree; this review independently re-derived their findings and adds the per-store GNUPGHOME-inert bug, the relative-path paste destination, the folder-creation traversal, the unchecked GPG version, the global hotkey leakage, and several smaller ones.
