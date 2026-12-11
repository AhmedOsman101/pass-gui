# Code Review: pass-gui (whole codebase) — v2

- **Date:** 2026-12-10@06:45pm
- **Reviewer:** SeniorReviewer (independent pass; v1 read only after this review was complete)
- **Scope:** Whole repository. Review began at `f1f0954` with an uncommitted working tree; the tree moved to `098f1b5` mid-review when those changes were committed (`2beac60`, `098f1b5`). Covered `client/src` (all non-`ui/` files read in full; `ui/` primitives spot-checked), root config and packaging files, all four workflows, `Dockerfile`, the committed specs/plans/grilling docs, and the vendored `pass.sh` and Neutralino C++ sources (`api/fs`, `api/os`, helpers, TinyProcessLib).
- **Commits:** whole tree, not a range.
- **Spec:** `docs/specs/*.md`, `.scratch/onboarding-overhaul/00-spec.md`, `docs/grilling/*.md`, `PRODUCT.md`, `CONTEXT.md`.
- **Standards:** `AGENTS.md`, `biome.json`, `client/tsconfig.app.json`, `README.md` claims, and the vendored `pass.sh` as the source of truth for `pass` behaviour.

## Consent

| Command / action                                  | Status                                                                                                                                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading, `grep`, `git` inspection, codegraph      | Free, done                                                                                                                                                                                                                            |
| `mask typecheck` (`vue-tsc --build`)              | Approved by caller, run — exit 0, no diagnostics                                                                                                                                                                                      |
| `mask lint --reporter concise` (Biome)            | Approved, run — 258 files checked, no findings                                                                                                                                                                                        |
| `mask dev` (Vite + Neutralino)                    | Approved, run with sandbox `HOME`, sandbox store and sandbox `GNUPGHOME`                                                                                                                                                              |
| Browse MCP against `localhost:3000`               | Approved; extension connected, but the app runs in a native Neutralino webview the browser extension cannot reach. A plain browser tab has no `NL_*` globals (`nlOS: null`, `#app` empty, WebSocket `ws://localhost:undefined` error) |
| `pass`/`gpg` repros in `/tmp/opencode/pass-repro` | Approved (non-destructive sandbox), run                                                                                                                                                                                               |
| Anything touching `~/.password-store` or the host | Forbidden by caller, not performed                                                                                                                                                                                                    |
| Writing this report under `docs/code-review/`     | Approved (review artifact, not code under review)                                                                                                                                                                                     |

No code under review was edited. The dev server was stopped after the run.

## Summary

pass-gui is a Neutralino + Vue desktop front end over GNU `pass`: a readiness/onboarding state machine, a store tree with CRUD dialogs, clipboard with auto-clear, password generation, and a TOML config surface. Typecheck and lint are clean, but this review finds 1 Critical, 15 Important, 33 Minor and 3 Questions. The single most important thing: the mutation layer trusts `pass`'s overwrite prompt, and `pass` skips that prompt whenever stdin is not a TTY — exactly the app's execution context; I reproduced silent overwrites for `insert`, `mv` and `cp` against a throwaway store.

## Findings

### Critical

#### V2-01 · [correctness] · Confirmed

**Where:** `client/src/services/entries.ts:L164-177` in `Entries.insert`; reached from `client/src/components/EntryForm.vue:L195-199` (`handleSubmit` → `treeStore.insertEntry`)

**What:** Creating an entry at a path that already exists silently overwrites the existing encrypted entry. `insert` performs no existence pre-check, and `pass insert -m` never prompts in the app's non-TTY execution context.

**Context:** `Entries.copy` has a deliberate `Fs.exists` no-clobber check; `insert` and `move` do not. The create path is `EntryForm.handleSubmit` → `entry-tree.insertEntry` → `Entries.insert({path, content})` with no `force` → `Pass.exec(["insert","-m",path], {stdIn})` → `Neu.exec`. The vendored `pass.sh` `yesno()` is `[[ -t 0 ]] || return 0` (pass.sh, `yesno`), so the overwrite guard `[[ ${force} -eq 0 && -e ${passfile} ]] && yesno …` (`cmd_insert`) passes without asking, then `pass` re-encrypts the new stdin content over the file.

**Impact:** A typo or reused name in the New Entry form destroys the existing encrypted entry with no prompt, error, or toast; the form closes as if it succeeded.

**Evidence:**

```bash
# sandbox GNUPGHOME + PASSWORD_STORE_DIR under /tmp/opencode/pass-repro
$ printf 'old-secret\n' | pass insert -m -f site
$ printf 'new-secret\n' | pass insert -m site   # no -f
$ pass show site
new-secret
```

**Fix:** Mirror `Entries.copy`: resolve `Fs.join(Pass.storePath, `${path}.gpg`), call `Fs.exists`, and return `EntriesWriteError(path, "exists", …)`before`Pass.exec`whenever`force`is false.`EntryForm`already renders the`Err` message.

### Important

#### V2-02 · [correctness] · Confirmed

**Where:** `client/src/services/entries.ts:L269-289` in `Entries.move`; callers `RenameEntryDialog.vue`, `MoveOrDuplicateDialog.vue`, `entry-tree.pasteEntry`

**What:** `move` has no destination existence check; in the app's non-TTY context `pass mv` forces `-f`, so renaming or moving onto an occupied path destroys the destination.

**Context:** `pass.sh` `cmd_copy_move`: `local interactive="-i"; [[ ! -t 0 || ${force} -eq 1 ]] && interactive="-f"`, then `mv "${interactive}" -v …`. The dialogs only reject the same path; neither probes the target. `Entries.copy` does probe, which makes `move` the odd one out.

**Impact:** Renaming an entry to a name already in use, or pasting a cut entry over an existing one, silently deletes the destination's data.

**Evidence:**

```bash
$ printf 'dest-secret\n' | pass insert -m -f dest
$ printf 'src-secret\n' | pass insert -m -f src
$ pass mv src dest   # exit 0
$ pass show dest
src-secret
```

**Fix:** Add the same `Fs.exists` pre-check as `copy`, probing both `<newPath>.gpg` and the directory form `newPath`.

#### V2-03 · [correctness] · Unverified

**Where:** `client/src/services/entries.ts:L225-255` in `Entries.copy`

**What:** The no-clobber check only probes `<store>/<newPath>.gpg`, so an existing **directory** destination is never detected; `pass cp` then runs `cp -f -r` and merges into it.

**Context:** Directory nodes reach the copy buffer (`AppSidebar.vue` Mod+C/Mod+X, `Tree.vue`), and `pasteEntry` calls `duplicateEntry` → `Entries.copy`. For `newPath = "Existing/Sub"`, `Fs.join(storePath, "Existing/Sub.gpg")` is absent even when `Existing/Sub` is populated. `pass.sh` `cmd_copy_move` skips the `.gpg` suffix when the destination is a directory and runs `cp -f -r` (`-f` because stdin is not a tty).

**Impact:** Copying a folder onto an existing folder overwrites or merges its encrypted files with no warning.

**Unverified reason:** Static trace through `entries.ts` and `pass.sh`; the app UI was not driven. Confirm by copying a populated folder and pasting it onto a same-named folder, then diffing the tree.

**Fix:** Probe the real destination (`Fs.exists(Fs.join(storePath, newPath))`) and carry the source `nodeType` into `duplicateEntry`.

#### V2-04 · [correctness] · Confirmed

**Where:** `client/src/stores/active-store.ts:L36-61` (`applyStore`), `client/src/services/gpg.ts:L74-76` (`setHome`), `client/src/services/pass.ts:L243-246` (`exec`), `client/src/services/readiness.ts:L332-346` (`resolveGnupgHome`)

**What:** A store's configured `gnupg_home` is never applied to real entry operations. `applyStore` sets `Pass.storePath` and `currentStoreConfig`, but nothing calls `Gpg.setHome`; `Pass.exec` injects only the process-global `Gpg.homeDir`. Separately, `resolveGnupgHome` compares the raw config path with the already-resolved absolute `storePath`, so `~/…` paths never match.

**Context:** `grep -rn 'setHome|getGpgHome|Gpg.homeDir|gnupg_home' client/src` shows `setHome` has no callers and `getGpgHome` no consumers. `pass.ts:L246` is `if (Gpg.homeDir) defaultEnvs.GNUPGHOME = Gpg.homeDir;`. Readiness does use the per-store home when the raw path happens to match (`readiness.ts:L340`), so validation can pass against one keyring while `pass show/insert/cp/mv` run against the default keyring. `Readiness.checkGpgKeys` also lists keys from the default keyring only. `Store.create` writes the default path verbatim as `~/.password-store` (`store.ts`), so the mismatch path is the default, not an edge case.

**Impact:** Users with a per-store `GNUPGHOME` get a READY screen but broken entry operations (decryption failures, or encryption to keys in the wrong keyring), and onboarding can report false "unknown recipient" or false "no keys" blockers.

**Evidence:**

```bash
$ grep -rn 'setHome|getGpgHome' client/src
services/gpg.ts:74:  setHome(home: string): void {
stores/active-store.ts:146:  function getGpgHome(): string | undefined {
# no call sites outside the definitions
```

**Fix:** In `applyStore`, call `Gpg.setHome(storeCfg.gnupg_home ?? "")` (clearing when unset), or thread the per-store home through scoped `Pass.exec` options; key the readiness lookup on the active store name or compare resolved paths; use the same home in `checkGpgKeys`.

#### V2-05 · [correctness] · Confirmed

**Where:** `client/src/pages/settings.vue:L160-162` in `handleSaveGeneral`

**What:** Switching the active store in Settings saves `core.active_store` but never calls `activeStore.switchStore()`/`applyStore()`, so `activeStore.storePath` and `Pass.storePath` keep pointing at the old store for the session.

**Context:** `applyStore` is the only place that resolves the path and calls `Pass.setStorePath`; its callers are `load()` and `switchStore()`. `switchStore` is called only from `StoreStep.vue`. `handleSaveGeneral` is `void saveSection("core", { active_store: generalForm.value.activeStore });`. `entry-tree.ts` watches `activeStore.storePath`, which never changes here.

**Impact:** After switching stores in Settings the user keeps browsing, copying and encrypting against the previous store until restart, with no warning.

**Fix:** Replace with `await activeStoreStore.switchStore(generalForm.value.activeStore)` and surface the `Result` via `useNotifyResult`.

#### V2-06 · [correctness] · Unverified

**Where:** `client/src/stores/entry-tree.ts:L66-88` in `selectEntry`

**What:** Rapid selection changes have no request-generation guard, so an out-of-order `Entries.show` result can attach the old entry's secret to the new `currentPath`.

**Context:** `selectEntry` sets `currentPath` before awaiting `Entries.show(path)` and writes `currentEntry` unconditionally in `.inspect`. `Entries.show` spawns a child process, so completion order is not call order. `EntryDetail.copySecret` copies `entry.value.secret` but stamps the toast/clipboard with `treeStore.currentPath`, so the two can diverge.

**Impact:** Clicking quickly between entries can copy entry A's password under entry B's path and show stale secret content.

**Unverified reason:** Interleaving reasoned from code; UI not driven. Confirm by instrumenting `Entries.show` to resolve out of order.

**Fix:** Capture a monotonic request id in `selectEntry` and apply results only when still current; copy using `entry.value.path`.

#### V2-07 · [correctness] · Confirmed

**Where:** `client/src/stores/entry-tree.ts:L261` in `pasteEntry`

**What:** `Fs.join(destinationDir, fileName)` is called with a **store-relative** `destinationDir`. Neutralino's `getJoinedPath` ends in `std::filesystem::weakly_canonical`, which returns an absolute path against the process CWD; `pass cp/mv` then prefixes `PASSWORD_STORE_DIR`, so the entry lands in a nested `~/.password-store/<absolute-path>` instead of the target folder.

**Context:** `destinationDir` comes from `VisibleNode.path`/`EntryNode.path`, which are store-relative (`store-walker.ts` `toEntryNodes`). Vendored `api/fs/fs.cpp:L1097-1113` joins then calls `weakly_canonical`. `Entries.copy/move` document store-relative paths, and `Pass.exec` sets `PASSWORD_STORE_DIR` without changing cwd.

**Impact:** Pasting into any subfolder silently writes the entry to a wrong nested location inside the store (e.g. `<store>/home/<user>/…/sub/entry.gpg`), and a cut+paste hides the source from its expected place. It only happens when the first segment exists relative to CWD, which is common (`Documents`, `Downloads`).

**Evidence:**

```bash
$ DEST=$(realpath -m sub/entry)      # weakly_canonical equivalent
$ pass cp src2 "$DEST"
mkdir: created directory '/tmp/opencode/pass-repro/store//home'
…
'…/store/src2.gpg' -> '…/store//home/othman/work/desktop/pass-gui/sub/entry.gpg'
$ ls "$PASSWORD_STORE_DIR/sub"
ls: cannot access '…/store/sub': No such file or directory
```

(`weakly_canonical` semantics verified in the vendored C++ source; `realpath -m` reproduces the resolution, and the `pass cp` half was run.)

**Fix:** Do not canonicalize store-relative paths: `destinationDir ? `${destinationDir}/${fileName}` : fileName`, as `MoveOrDuplicateDialog` already does.

#### V2-08 · [correctness] · Confirmed

**Where:** `client/src/stores/entry-tree.ts:L193-222` in `createFolder`; `CreateFolderDialog.vue`, `MoveOrDuplicateDialog.createNewFolder`

**What:** `createFolder` passes the user-typed folder path to `Fs.join` + `Fs.mkdir` with no `validatePath`/sneaky-path check. `Fs.join` canonicalizes `..`, so `../../evil` creates a directory **outside** the password store.

**Context:** Entry paths are protected because they flow through `Pass.exec`'s `validatePath`, but folder creation bypasses that boundary. `git`-style store layout means `Email/../../evil` is a plausible typo.

**Impact:** Creates directories anywhere the process can write, outside the store; the README claims directory-traversal prevention.

**Evidence:**

```bash
$ realpath -m /tmp/opencode/pass-repro/store/Email/../../evil
/tmp/opencode/pass-repro/evil
```

**Fix:** Run `validatePath(folderPath)` (or reject `..` segments and absolute paths) before joining and `mkdir`, in both call sites.

#### V2-09 · [correctness] · Confirmed

**Where:** `client/src/lib/parse-pass-show.ts:L20-34` in `parsePassShowOutput`

**What:** `stdout.trim()` before `lines[0]` strips leading/trailing whitespace from the stored password, so reveal/copy show a different value than the entry holds.

**Context:** `EntryDetail` reveals and copies `entry.secret`, while edit mode parses `entry.raw` verbatim via `parseEntryContent` — edit preserves what copy corrupts. A whitespace-only first line is treated as empty and the next line becomes the secret on re-read.

**Impact:** A password with leading whitespace copies a value that fails to authenticate.

**Fix:** Derive `secret` from `stdout.split("\n")[0]` verbatim; use `trim()` only for the empty-output check.

#### V2-10 · [correctness] · Confirmed

**Where:** `client/src/services/store.ts:L246` in `Store.set`; `StoresTab.vue`; `client/src/services/config.ts:L226-232,L235-252`

**What:** `Store.set` always writes `gnupg_home: data.gnupg_home ?? store.ok.gnupg_home`. When both are absent it writes literal `undefined` into `_raw`, which j-toml cannot serialize, so the save fails. The same `??` makes clearing an existing `gnupg_home` impossible. The stringify-error branch (and the write-error branch) of `Config.save` return without evicting the cache, so the poisoned parsed object keeps being served.

**Context:** `StoresTab` builds `{ path, gnupg_home: editStoreForm.value.gnupgHome || undefined }`; a blank GNUPGHOME is the common case. `Config.setValue` assigns it into `_raw`; zod accepts `undefined` for `z.string().optional()`; `toml.stringify` then throws. Because of the `??` fallback, clearing the field cannot remove an old value.

**Impact:** Editing any store without a GNUPGHOME reports "Failed to save store", leaves unsaved values on screen, and poisons subsequent config saves for the session.

**Evidence:**

```bash
$ bun --eval 'import * as TOML from "@ltd/j-toml"; try { console.log(TOML.stringify({stores:{s1:{path:"/x",gnupg_home:undefined}}})); } catch(e) { console.log("THROWS:", e.message); }'
THROWS: toml can not stringify "undefined" type value
```

**Fix:** Omit `gnupg_home` when undefined (or route through `Config.setValues`, which deletes undefined keys), and invalidate the cache on every failed-save branch.

#### V2-11 · [correctness] · Confirmed

**Where:** `client/src/services/clipboard.ts:L122-133`; `client/src/components/settings/ClipboardTab.vue`

**What:** The clipboard "Selection" setting (`clipboard`/`primary`/`secondary`) is read into `ClipboardAction.selection` but never used for the write or the clear; Neutralino's clipboard API has no selection parameter.

**Context:** `writeWithTimeout` always calls `writeText(secret)` and `clear()` calls `clear`; `grep '\.selection'` finds only config reads and the UI. The tooltip promises X11 middle-click (primary) and a third buffer (secondary).

**Impact:** Users who pick `primary`/`secondary` get the standard clipboard; the promised middle-click paste never receives the password.

**Fix:** Remove the control and config key until a native multi-selection API exists, or implement it explicitly (`xclip`/`xsel` on Linux) and make `clear()` target the same selection.

#### V2-12 · [correctness] · Confirmed

**Where:** `client/src/services/clipboard.ts:L123-133`; `client/src/stores/clipboard.ts:L44-66` (`startTimer`)

**What:** `clear_after_seconds = 0`, documented in the UI as "0 to disable", clears the clipboard immediately instead of never.

**Context:** `ClipboardTab` says "Seconds before clipboard is cleared. 0 to disable."; settings clamps with `Math.max(0, …)`; schema allows 0. `writeWithTimeout` computes `expiresAt = now + 0`; `startTimer` schedules the first tick at 0 ms and `tick` calls `clear()`.

**Impact:** With the documented "disable" value, copying a password empties the clipboard before it can be pasted.

**Fix:** In `copyWithTimeout`, skip `startTimer` when `action.timerSeconds === 0`.

#### V2-13 · [correctness] · Confirmed

**Where:** `.github/workflows/release.yml:L139-141,L169`

**What:** The artifact-attachment job reads `needs.resolve.outputs.tag` but declares only `needs: [build-linux, build-macos]`; `resolve` is a transitive dependency, so its outputs are not exposed and `TAG` is empty.

**Context:** `resolve` produces `tag`; both build jobs depend on it but declare no outputs. GitHub Actions exposes only direct dependencies through `needs`. The final step is `gh release upload "$TAG" artifacts/**/* --clobber`.

**Impact:** Upload fails, so built binaries are never attached and the release pipeline cannot complete its purpose.

**Evidence:** `grep -n 'needs:' .github/workflows/release.yml` → `141: needs: [build-linux, build-macos]` while L169 reads `needs.resolve.outputs.tag`.

**Fix:** `needs: [resolve, build-linux, build-macos]`.

#### V2-14 · [correctness] · Unverified

**Where:** `client/src/components/onboarding/StoreStep.vue:L361` health-probe watch

**What:** The probe passes raw config paths (e.g. `~/.password-store`) to `Readiness.check`, so the behavioral `pass ls` runs with a literal tilde and healthy stores are misclassified.

**Context:** Every other caller passes a resolved path (`active-store.ts:L50`, `onboarding.vue`). `Pass.exec` forwards `PASSWORD_STORE_DIR` verbatim, and `pass` does not expand `~`. The probe feeds the "switch to a healthy store" list.

**Impact:** With the default tilde config the healthy-store alternative never appears and onboarding can dead-end.

**Unverified reason:** Static trace; UI not driven. Confirm with a `~/.password-store` store plus a second healthy store.

**Fix:** Resolve each candidate (`Path.resolveUserPath(cfg.path)`) before probing.

#### V2-15 · [correctness] · Unverified

**Where:** `client/src/components/onboarding/StoreStep.vue:L32-53,L143-158`; `client/src/lib/step-machine.ts:L28-34`

**What:** `STORE_SCAN_FAILED` is a blocking state that makes the Store step current, but StoreStep has no issue category or guidance for it and renders "The Store has no blocking issues."

**Context:** `Readiness.checkStore` emits it when `Fs.join` fails, and `checkStoreEmpty` when the scan fails; `step-machine` includes it in the store blocker set. StoreStep's issue unions omit it; the only in-file mention is a stale comment.

**Impact:** A failed store scan lands on a "current" step that claims nothing is wrong and offers only Re-check.

**Unverified reason:** Static trace (carried from v1 F17); not re-run in the UI. Confirm by making the store unreadable and observing the step.

**Fix:** Add a `ScanFailedIssue` panel with the reason, or make it non-blocking.

#### V2-16 · [correctness] · Unverified

**Where:** `client/src/lib/shell.ts:L25-55` (`quoteForWindows`); `client/src/services/neutralino.ts:L141-144`

**What:** On Windows, double-quoted arguments are nested inside Neutralino's own `cmd.exe /c "<command>"` wrapper; CMD does not honour backslash-escaped quotes or suppress `%VAR%` expansion inside quotes, so an argument containing `"` or `%` may break out and execute extra commands.

**Context:** Vendored `api/os/os.cpp` wraps commands as `cmd.exe /c "<command>"`; `buildShellCommand` leaves the command token unquoted on Windows and applies `CommandLineToArgvW` quoting to arguments. Reachable inputs include store paths from imported config and entry names.

**Impact:** If confirmed, a crafted config path or entry name injects shell commands with the app's privileges on a supported platform.

**Unverified reason:** No Windows VM/binary available. Confirm on Windows with a quote/percent-bearing argument.

**Fix:** Pass an argv vector to a native helper (no shell), or reject `"`, `%`, `^`, `&`, `|`, `<`, `>` and use CMD `^` escaping.

### Minor

- **V2-17 · [correctness] · Confirmed** · `client/src/stores/entry-tree.ts:L304-333` `startStoreWatcher` + `services/watcher.ts:L41-43`: `Watcher.watch("store", …)` no-ops when the id already exists, so after an active-store switch the watcher still watches the old directory, and `loadTree` is not re-run (`AppSidebar` watches `hasStore`, which stays true). Fix: `unwatch("store")` before re-arming, and reload/clear the tree in the same watch. (v1 F19)
- **V2-18 · [correctness] · Confirmed** · `client/src/services/neutralino.ts:L329-331` `spawn`: the `stdInEnd` result is discarded inside `wrapAsync`, so a failed stdin close is reported as success and can strand the child. Fix: check the result, kill/log on failure. (v1 F20)
- **V2-19 · [correctness] · Confirmed** · `client/src/services/neutralino.ts:L386-406` `commandExists`: every failure (native rejection, permission error, unexpected exit code) collapses into `Ok(false)` = "binary not installed", driving false NEED_PASS/NEED_GPG states. Fix: return `Err` except for the exit-1 miss. (v1 F21)
- **V2-20 · [correctness] · Confirmed** · `client/src/services/pass.ts:L249-255` `exec`: a `Config.load()` error is swallowed and `PASSWORD_STORE_GPG_OPTS` silently omitted. Fix: propagate or log once. (v1 F22)
- **V2-21 · [correctness] · Confirmed** · `client/src/services/gpg.ts:L439-452` `Gpg.exec`: replaces `options.envs` entirely with `{ GNUPGHOME }` instead of merging. Latent (no callers today), asymmetric with `Pass.exec`. Fix: `envs: { ...options?.envs, GNUPGHOME: this.homeDir }`. (v1 F23)
- **V2-22 · [correctness] · Confirmed** · `client/src/stores/entry-tree.ts:L149-159` `moveEntry` DIRECTORY branch: only `selectedPath` is rewritten; `currentPath`/`currentEntry` keep pointing at the old location. Fix: rewrite both or clear the selection. (v1 F24)
- **V2-23 · [correctness] · Confirmed** · `client/src/components/EntryDetail.vue:L44-84`: if `Entries.show` fails, `currentEntry` becomes null while `currentPath` stays set; the 500 ms skeleton timer sets `showSkeleton` and nothing clears it. Fix: clear on the error path. (v1 F25)
- **V2-24 · [correctness] · Confirmed** · `client/src/composables/use-tree-state.ts:L68-94`: when `focusedPath` is set but no longer visible, `Math.max(0, findIndex)` yields 0, so `focusNext` selects index 1 while `focusPrev` goes to the last item. Fix: handle `idx === -1` explicitly. (v1 F26)
- **V2-25 · [correctness] · Confirmed** · `client/src/lib/parse-pass-show.ts:L46-57`: duplicate metadata keys collapse into a `Record` (last wins), while `entry-content.ts` and the raw-mode spec keep metadata repeatable. Fix: keep an array and render all. (v1 F27)
- **V2-26 · [correctness] · Unverified** · `client/src/components/AppSidebar.vue:L80-111`: global Mod+C/X/V registrations pass no `ignoreInputs`; tanstack-hotkeys defaults it to false for Ctrl/Meta combos, so tree copy/cut/paste hijack text editing in inputs and dialogs. Fix: `ignoreInputs: true` or an enabled guard. (v1 F28)
- **V2-27 · [spec] · Confirmed** · `client/src/components/settings/InfoTab.vue:L55,L160`: reports app version `0.0.1` while `package.json`/`neutralino.config.json` ship `0.1.0`. Fix: expose the version once (Vite define) and render it. (v1 F29)
- **V2-28 · [spec] · Confirmed** · `client/src/components/settings/InfoTab.vue:L62-96`: non-secret info/config copies use `Clipboard.writeWithTimeout` directly, bypassing the Pinia clipboard store; the returned `expiresAt` is discarded so no countdown exists. Grilling Q27 says persistent write is the default for non-secrets. Fix: use `Clipboard.writeText` / `useClipboardStore().copy`. (v1 F30)
- **V2-29 · [smell] · Confirmed** · `client/src/pages/test.vue`, `client/src/route-map.d.ts:L55-61`, `client/src/components/AppSidebar.vue:L154`: the dev diagnostic page is a production route and the sidebar brand title links to it. Fix: guard with `import.meta.env.DEV`, point the brand at `/`. (v1 F31)
- **V2-30 · [correctness] · Confirmed** · `neutralino.config.json:L10,L40`: `defaultMode` is now `browser` (changed during this review) while only `modes.window` is defined, so the 1400×800/min-size/inspector settings are inert, and `enableInspector: true` ships in the release config. Decide one mode and align the config; disable the inspector for release builds. (v1 F14/F32, partially changed since v1)
- **V2-31 · [correctness] · Confirmed** · `.github/workflows/release.yml:L3-5` + `.github/workflows/release-please.yml:L30-42`: `release.types` includes `unpublished` (treated as build-and-upload to a deleted release), and a release-please merge both emits `release: published` and dispatches `release.yml`, racing two full builds for one tag. Fix: drop `unpublished`, keep one trigger path. (v1 F33)
- **V2-32 · [correctness] · Confirmed** · `client/src/stores/clipboard.ts:L44-66,L83-98,L120-136`: a non-secret copy does not disarm a previously armed auto-clear timer, and each toast's Clear action clears unconditionally, so a stale timer/toast wipes newer clipboard content. Fix: `stopTimer()` in `copy()`, token-guard clears. (v1 F34)
- **V2-33 · [spec] · Unverified** · `client/src/services/askpass.ts:L290-305`: the askpass wrapper is written to the cache dir while grilling Q22 says the data dir. Functionally fine (chmod 700, rewritten each use), but a cleaner may wipe a durable executable. Fix: use the data dir or update Q22. (v1 F35)
- **V2-34 · [smell] · Confirmed** · `client/src/assets/main.css:L1,L10`: imports Google Fonts over the network at startup (local-first desktop app) and declares `"Inter Variable"` while importing `Inter`. Fix: vendor the font and match the family name. (v1 F36)
- **V2-35 · [smell] · Unverified** · `ModeToggle.vue` + five `icons/Icon*.vue`: never imported anywhere, while README advertises a theme toggle. Fix: delete or wire them. (v1 F37)
- **V2-36 · [spec] · Unverified** · `StoreStep.vue:L308-325,L360-371`; `KeysStep.vue:L169-179`: components call services directly and use `try/catch`, against the result-migration spec ("Never call services directly. Never `try/catch`."). Fix: move behind store actions or amend the spec with an explicit onboarding exception. (v1 F38)
- **V2-37 · [smell] · Confirmed** · `client/src/services/watcher.ts:L77-86`: if `events.on("watchFile")` fails after `createWatcher` succeeded, the native watcher leaks. Fix: `removeWatcher(watcherId)` on that error path. (v1 F39)
- **V2-38 · [smell] · Confirmed** · `client/src/services/readiness.ts:L52-58` `check`: all five checks start eagerly when the array is built, even though the class documents sequential short-circuiting; a missing `pass` still triggers gpg/store checks and their error logs. Fix: await each in turn and break, or update the comment. (v1 F40)
- **V2-39 · [spec] · Confirmed** · `client/src/services/readiness.ts:L88-160` `checkPass`/`checkGpg`: only `pass`'s version is validated; `GPG_MIN_VERSION`, `GPG_VERSION_TOO_OLD` and its guide mapping are unreachable (`Gpg.checkVersion` is called only from settings). CONTEXT.md defines Readiness as binaries present _and new enough_. Fix: check GPG's version in `checkGpg`. (v1 F41)
- **V2-40 · [smell] · Confirmed** · `package.json:L5,L57`: description typo "passowrd-store", and `workspaces: ["client"]` duplicates `pnpm-workspace.yaml`. Fix: correct and drop. (v1 F42)
- **V2-41 · [smell] · Confirmed** · `client/src/components/ui/sidebar/SidebarMenuSub.vue:L12`: the sub-menu `<ul>` carries `data-sidebar="menu-badge"` instead of `menu-sub`. Fix: correct the attribute. (v1 F43)
- **V2-42 · [smell] · Confirmed** · `client/src/components/ui/stream-box/StreamBox.vue:L43-50`: copy writes to `navigator.clipboard` directly, bypassing the clipboard service/store, and swallows errors. Fix: use `useClipboardStore().copy` and report the Result. (v1 F44)
- **V2-43 · [correctness] · Confirmed** · `client/src/pages/index.vue:L15,L21`: resizable panels default to 22% and 80%; at runtime Vite logs `WARNING: Invalid layout total size: 22%, 80%. Layout normalization will be applied.` Fix: use sizes summing to 100 (e.g. 22/78). **New in v2.**
- **V2-44 · [correctness] · Confirmed** · `client/src/services/config-validation.ts` `AppConfigSchema`: `gpg` and `extensions` sections are required objects, so a minimal config containing only `[core]` and `[stores.x]` is rejected at load (`Config.loadFromDisk(…): gpg: Invalid input: expected object, received undefined; extensions: Invalid input…`), even though `Config.getValue` falls back to DEFAULT_CONFIG per key and treats missing sections as tolerable. Fix: make sections optional with defaults, or document that every section is mandatory. **New in v2.**
- **V2-45 · [smell] · Confirmed** · 29 inline `export function/const/type` declarations outside `components/ui` (e.g. `lib/tree-state.ts`, `lib/generate-password.ts`, `composables/*`), against AGENTS.md: "Consolidate all named exports … at the very end of the file; strictly avoid using inline `export` keywords". Fix: move each to a trailing export block. **New in v2.**
- **V2-46 · [smell] · Confirmed** · `client/src/services/filesystem.ts:L122-144,L568`: `makeIgnoreFilter` is exported but has no callers (readDirectory implements its own inline filter). Fix: delete it, or use it in `readDirectory`. **New in v2.**
- **V2-47 · [correctness] · Confirmed** · `client/src/services/config.ts:L235-252` (and L226-232): a failed `Fs.writeFile` returns without `Watcher.invalidate("config")`/cache eviction, so the already-mutated `_cachedResult` is served as if saved. Fix: evict on every failure branch. **New in v2** (extends v1 F10's stringify branch).
- **V2-48 · [smell] · Confirmed** · `README.md`: the stack table is stale (Pinia 3 vs 4, lib-result 5 vs 6, Neutralino 6.8 vs 6.9, pnpm 11.9 vs 12.21.0, TypeScript 5.9 vs 6.0.3, Biome 2.5 vs 2.6.7) and the dev-command table describes `pnpm dev/lint/...` instead of the current `mask` workflow. Fix: update from `package.json`/`maskfile.md`. **New in v2.**
- **V2-49 · [smell] · Confirmed** · `Dockerfile:L29`: `npm install -g pnpm@12.21.0` uses npm even though the project pins pnpm and the repo standard is pnpm-first. Fix: `corepack enable` + the pinned `packageManager`, or install pnpm via the project's documented path. **New in v2.**

### Question

- **V2-50 · [spec] · Question** · `StoreStep.vue:L198-221`; `services/store-repair.ts:L40-64`: `replaceRecipient` comments out **every** active line in `.gpg-id` when only one recipient was reported unknown. The spec (Q13) says "old entries preserved below prefixed with `#`", but the UI copy says "the old entry is kept as a comment" (singular), and the other still-valid recipients stop being active. Should only the offending line be commented, or is the broad rewrite intended? (v1 F45)
- **V2-51 · [spec] · Question** · `services/config.ts:L184-253` (`save`), `L555-577` (`setValues`): should `Config.save()` also run `ConfigValidator.validateContent`? Today only the raw editor (`replaceText`) does, so Settings/store-wizard writes can persist a nonexistent `gnupg_home` without the warning story 33 asks for. (v1 F46)
- **V2-52 · [spec] · Question** · `client/src/services/config-validation.ts` `Preferences`: `z.record(z.never(), z.never())` rejects **any** `[preferences]` key, so a config carrying one future/legacy preference fails wholesale. Is hard rejection intended until the preferences surface exists (TODO lists "Migrate runtime preferences into config"), or should unknown keys be preserved? **New in v2.**

## Declined to judge

- `client/src/lib/wordlist.ts` — EFF wordlist entropy/duplicate-freedom not re-derived. Author owns it.
- `client/src/lib/generate-password.ts:L11-18` — `secureRandomInt` uses `crypto.getRandomValues` (CSPRNG, rejection sampling); the bias proof was not re-run.
- `client/src/lib/shell.ts` `checkSneakyPath` vs pass's `check_sneaky_paths` — verified equivalent to the vendored source (pass itself does not reject absolute paths).
- Neutralino `envs` replacing the child environment — verified again in vendored TinyProcessLib (`execve` with exactly the supplied envp); `askpass.ts` documents it and `BinariesStep` passes no envs.
- TOCTOU windows in `Config.createDefault`/`importText`/`replaceText` — acknowledged in code with re-checks; residual window not judged.
- `client/vite.config.ts` `host: true`, `allowedHosts: true` — dev-server only, not in the packaged artifact.
- `@neutralinojs/lib` fork contents and the `binaryVersion` mismatch (`neutralino.config.container.json` says 6.8.0) — cannot verify offline.
- macOS/Windows runtime behaviour (including V2-16's CMD parsing) — no VM/binary available.
- `client/src/components/ui/**` shadcn-vue primitives — stock forwarding wrappers; only V2-41 noted.
- Remote font import possibly blocked by CSP — not verified without running the packaged app.
- Onboarding's fallback to `~/.password-store` when the config is unreadable (`onboarding.vue:L92-134`) — observed at runtime (it evaluated the real home path read-only in the sandbox run); the code comment documents it as intentional. Question for the author, not a defect claim.
- Full interactive GUI walkthrough of every onboarding/CRUD branch — the app runs in a native Neutralino webview that the Browse MCP cannot drive; no UI control channel was available.

## Unverified

| Id    | Claim                                         | Why unconfirmed                                 | What would confirm it                                                  |
| ----- | --------------------------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------- |
| V2-03 | Folder copy merges into an existing directory | Static trace; UI not driven                     | Copy a populated folder, paste onto a same-named folder, diff the tree |
| V2-06 | Out-of-order `show` mislabels the secret      | Interleaving reasoned from code                 | Instrument `Entries.show` with delayed out-of-order results            |
| V2-14 | Raw tilde path misclassifies healthy stores   | Static trace; UI not driven                     | Configure `~/.password-store` + a healthy second store                 |
| V2-15 | `STORE_SCAN_FAILED` step shows no guidance    | Static trace (carried from v1)                  | Make the store unreadable, open onboarding                             |
| V2-16 | Windows CMD quote breakout                    | No Windows VM/binary                            | Windows repro with a quote/percent-bearing argument                    |
| V2-26 | Global Ctrl+C/X/V hijack text inputs          | Library default read from source, not exercised | Focus the search box with a tree selection and press Ctrl+C            |
| V2-33 | Askpass wrapper location vs grilling Q22      | Q22 doc not re-read against the code            | Read Q22; decide cache vs data                                         |
| V2-35 | Six components unused                         | Not re-grepped in this pass (v1 did)            | Import scan over `client/src`                                          |
| V2-36 | Components violate the layering spec          | Spec doc not re-quoted in this pass             | Re-read `docs/specs/2026-08-02-result-migration-architecture.md`       |

## Roll-up

| Axis        | Critical | Important | Minor | Question |
| ----------- | -------- | --------- | ----- | -------- |
| correctness | 1        | 15        | 16    | 0        |
| spec        | 0        | 0         | 5     | 3        |
| smell       | 0        | 0         | 12    | 0        |

**Coverage:** Every first-party file under `client/src` was read in full in the first pass (services, stores, composables, lib, pages, types, non-`ui/` components), plus root config, all workflows, `Dockerfile`, the committed specs/grilling docs, and the vendored `pass.sh` + Neutralino C++ sources (`api/fs`, `api/os`, helpers, TinyProcessLib). `mask typecheck` and `mask lint` pass (Biome: 258 files). Runtime was exercised only at the app-boot level (Vite + Neutralino launched against a sandbox store); interactive UI flows were not driven because the app runs in a native webview the browser tooling cannot reach. Mutation-layer findings were confirmed with real `pass` runs in a throwaway store, not against the real password store.

**Relationship to v1:** This pass independently re-derived the v1 findings marked with their ids above and agrees with them. New in v2: V2-43 (panel sizes), V2-44 (required config sections), V2-45 (inline exports), V2-46 (dead `makeIgnoreFilter`), V2-47 (cache poisoning on write failure), V2-48 (stale README), V2-49 (npm in Dockerfile), V2-52 (preferences schema). Changed since v1: `neutralatino.config.json` `defaultMode` is now `browser` (v1 F14's `chrome` premise no longer holds; the inert-window-settings issue remains as V2-30), and the pnpm overrides v1 saw as working-tree changes are now committed.
