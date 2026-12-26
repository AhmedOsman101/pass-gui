# Code Review: pass-gui full codebase (independent pass)

- **Date:** 2026-12-11
- **Reviewer:** SeniorReviewer
- **Scope:** Whole codebase at `main`; HEAD moved from `098f1b5` to `d78abaf` during the review (the latter commits the `defaultMode` `browser` → `chrome` fix and the prior review v2 document). Both states were inspected; no further uncommitted source changes existed at review end. Reviewed `client/src/**` (services, lib, stores, composables, types, pages, feature components), `neutralino.config.json`, `maskfile.md`, `AGENTS.md`, `CONTEXT.md`, `PRODUCT.md`, the spec/plan docs under `.scratch/onboarding-overhaul/` and `docs/specs/`, and the vendored source in `docs/external-resources/{pass,neutralino-cpp,neutralino-js,gpg,j-toml,tanstack-hotkey}`. Did **not** read any file under `docs/code-review/` before writing this report, per instruction.
- **Commits:** single fixed point (HEAD `098f1b5`); no branch delta.
- **Spec:** `.scratch/onboarding-overhaul/00-spec.md` and issues `01`–`12`; `docs/specs/2026-07-27-entry-detail-secret-controls-design.md`, `docs/specs/2026-07-28-entry-raw-mode-design.md`, `docs/plans/2026-07-28-entry-raw-mode.md`; `CONTEXT.md` glossary.
- **Standards:** `AGENTS.md` (export placement; mask task runner; vendored-resource-before-implement), `vue-best-practices` skill (reactivity, SFC, data flow, composables), `biome.json`, `tsconfig.json`.

## Consent

| Command | Status |
| --- | --- |
| Execution of any kind (tests, build, typecheck, lint, dev server, repro importing project code) | **not approved** — user mandated static analysis only |
| `read`, `grep`, `glob`, `git show/log/status/diff`, codegraph read-only queries | used freely |
| Reading vendored third-party source and logs | used freely; no project code run, no password store or machine state touched |

The user later offered the qemu VM as a safe place to run destructive code or the app. Its SSH layer has `pass`, `gpg` and `git` but no Node/pnpm, so exercising the app would require a full toolchain install; no project code was run there. Only read-only VM connectivity/environment checks were performed. The static-only evidence shape is unchanged.

Every finding below is therefore `Unverified` by execution. `context` records the exact source read; `unverified_reason` states what would confirm at runtime. No finding is presented as observed behaviour.

## Summary

The codebase implements the pass/GPG wrapper, onboarding state machine, entry tree, generation and settings surfaces. This pass found 1 Critical, 15 Important, 48 Minor and 2 open Question items across correctness, spec and smell (plus F33, which was fixed during the review). The most serious are silent-clobber insert/rename/move/copy paths, store-relative paths that are resolved to absolute paths before being handed to `pass`, a folder-name path traversal, an out-of-order entry-detail race, a broken CI release job, and per-store `GNUPGHOME` that is never applied outside readiness checks. F36–F67 were added after independently writing this report and cross-checking the four prior reviews; each was re-verified against source before inclusion. **Resolutions since publication:** F1 was fixed in `fbc5135`; F2 was fixed on 2026-12-12 and verified end-to-end on the Void VM (see their Resolution lines). Remaining findings are unchanged.

## Findings

### Critical

#### F1 · [correctness] · Fixed

**Where:** `client/src/services/entries.ts:L268-289` in `Entries.move`; callers `client/src/components/RenameEntryDialog.vue:L61-94`, `client/src/components/MoveOrDuplicateDialog.vue:L115-146`

**What:** `Entries.move` does not check whether the destination exists, so renaming or moving onto an existing entry silently overwrites it.

**Context:** `Entries.move` validates only `newPath === oldPath` and `isInside(newPath, oldPath)`, then calls `Pass.exec(["mv", oldPath, newPath])`. The vendored `docs/external-resources/pass/pass.sh:L689-695` sets `interactive="-f"` whenever stdin is not a TTY; `Neu.exec` (`client/src/services/neutralino.ts:L140-158`) does not allocate a TTY. `mv -f` overwrites without prompting. `Entries.copy` at `client/src/services/entries.ts:L225` *does* check `<new>.gpg`, so the move path is the asymmetric omission. The dialogs reject only "same path" / "same name", not an existing destination.

**Impact:** A user renaming `site/a` to `site/b` where `b.gpg` exists destroys `b` irreversibly (unless a git remote holds it). Same for cross-folder moves.

**Fix:** Add a no-clobber pre-check in `Entries.move` for both file (`<new>.gpg`) and directory destinations, returning an `EntriesWriteError` before `Pass.exec`; mirror it in dialog validation; correct the directory branch of `Entries.copy`.

**Resolution:** Fixed in `fbc5135`. `Entries.move` and `Entries.copy` now share `assertDestinationAbsent()` in `client/src/services/entries.ts`, which probes both `<new>.gpg` and the bare `<new>` on disk and returns `EntriesWriteError` `kind: "exists"` before `Pass.exec`; the directory branch of `copy` is covered by the same probe. `RenameEntryDialog.vue` and `MoveOrDuplicateDialog.vue` fast-fail against the loaded tree (`buildIndex(tree).byPath`) with the same message, with the service check authoritative. Verified by `mask format` + `mask typecheck` only — no runtime exercise (the repo has no test suite, and none was added).

### Important

#### F2 · [correctness] · Fixed

**Where:** `client/src/stores/entry-tree.ts:L258-275` in `pasteEntry`; `client/src/services/filesystem.ts:L397-404` in `Fs.join`

**What:** Pasting into a non-root folder passes an absolute, canonicalised path as the store-relative destination to `pass cp/mv`, producing nested garbage paths under the store prefix.

**Context:** `pasteEntry` does `Fs.join(destinationDir, fileName)` with `destinationDir` a store-relative path such as `Folder`. `Fs.join` delegates to Neutralino `filesystem.getJoinedPath`; vendored `docs/external-resources/neutralino-cpp/docs/API_MAP.md:L409-412` documents the return as `string (weakly_canonical joined path)`. Two relative segments resolve against the process CWD, yielding e.g. `/home/user/pass-gui/Folder/name`. `Pass.exec(["cp", src, dest])` sets `PASSWORD_STORE_DIR` and `pass.sh:L15` prefixes `PREFIX` to the argument, so the entry lands at `<store>/home/user/pass-gui/Folder/name.gpg`. The root branch (`destPath = fileName`) avoids this, which is why the bug is folder-specific.

**Impact:** Any copy/cut-paste into a folder creates an unreachable nested hierarchy; the visible tree does not show the pasted entry and users may believe the paste failed.

**Fix:** Build store-relative destinations with pure string joining (validate segments, then `` `${dest}/${name}` ``); reserve `Fs.join` for already-absolute filesystem paths.

**Resolution:** Fixed 2026-12-12 (working tree). `pasteEntry` now builds the destination by pure string joining (`${destDir}/${fileName}`) after validating the entry name and destination segments (no empty, `.` or `..` segments; trailing slashes stripped), and `Fs.join`'s doc comment warns it must only be used with already-absolute bases. **Verified by execution on the Void VM** (qemu-multi), in three parts: (1) mechanism — the exact `getJoinedPath` loop from `fs.cpp:1104-1110` (fork clone at `work/forks/neutralino/cpp` is byte-identical to the vendored copy) compiled against libstdc++ shows `weakly_canonical` absolutizes only when the destination's first segment exists under the process CWD (`join(Folder, myentry)` → `Folder/myentry` when absent, → `<cwd>/Folder/myentry` when present), refining the Context paragraph above, which stated the absolutization unconditionally; feeding the absolutized form to real `pass cp` reproduced the predicted `<store><cwd>/Folder/myentry.gpg` nesting. (2) App-level, pre-fix binary (`mask build --dev` output run from `/tmp/pass-gui-local` with a planted `Folder/` there): GUI copy-paste of `myentry` into `Folder` created `<store>/tmp/pass-gui-local/Folder/myentry.gpg` and surfaced a top-level `tmp` node in the tree. (3) App-level, post-fix binary (rebuilt via `mask build --dev`): the same GUI paste created `<store>/Folder/myentry.gpg` with no garbage hierarchy. The VM store was restored to its original contents afterwards.

#### F3 · [correctness] · Unverified

**Where:** `client/src/stores/entry-tree.ts:L193-222` in `createFolder`; `client/src/components/CreateFolderDialog.vue:L40-57` in `buildFullPath`/`handleSubmit`

**What:** A folder name containing path separators or `..` escapes the password store; `Fs.join` canonicalises it and `Fs.mkdir` creates a directory outside the store.

**Context:** `CreateFolderDialog` only trims and checks non-empty (`L48-52`); `buildFullPath` interpolates the raw name into `${parentPath}/${folderName.value}`. `createFolder` passes that to `Fs.join(storeDir, folderPath)`, whose `weakly_canonical` semantics (`API_MAP.md:L409-412`) resolve `..` and absolute paths away. Unlike `Pass.exec` (`client/src/services/pass.ts:L217-241`), this path never goes through `validatePath`/`checkSneakyPath` (`client/src/lib/shell.ts:L125-151`). The vendored `pass.sh` has its own `check_sneaky_paths` boundary; this code bypasses it.

**Impact:** A user (or a scripted paste of a crafted name) can create directories outside the configured store, and the tree refresh will not reflect them.

**Fix:** Validate the single folder-name segment before joining: reject `/`, `\`, `..`, leading separators and NUL/newlines. Apply the same validation in `MoveOrDuplicateDialog.vue:L87-113`.

**Unverified reason:** Static-only review. Confirm with a scratch store by entering `../../tmp/x` as a folder name and checking where the directory appears.

#### F4 · [correctness] · Unverified

**Where:** `client/src/stores/active-store.ts:L36-61` in `applyStore`, `L146` in `getGpgHome`; `client/src/services/pass.ts:L243-246`; `client/src/services/gpg.ts:L74-76`

**What:** Per-store `gnupg_home` is read and stored but never applied to ordinary pass/GPG operations, so stores with a custom keyring fail on show/insert/edit/move.

**Context:** `rg "getGpgHome|setHome\(" client/src` returns only the definitions (`active-store.ts:146`, `gpg.ts:74`) — neither is ever called. `Pass.exec` injects `GNUPGHOME` only from the global `Gpg.homeDir` singleton (`pass.ts:246`), which is populated from the process `GNUPGHOME` env or `gpg --version` (`gpg.ts:L91-92,187-190`). `Gpg.exec` likewise uses only `this.homeDir` (`gpg.ts:L448-450`). `GNUPGHOME` from the active store is applied only in readiness's scoped `Pass.exec(["ls"], { envs })` (`readiness.ts:L269-272`) and in `StoreValidation.verifyRecipients`. `Readiness.checkGpgKeys` uses the default keyring (`readiness.ts:L165-177`) and `Gpg.runKeyCommand` injects no env (`gpg.ts:L422-433`), so a store whose keys live in a custom home is also reported `GPG_NO_KEYS` and the in-app key creation cannot fix it.

**Impact:** The documented "per-store GNUPGHOME" feature is inert: normal entry operations use the wrong keyring, and onboarding can loop between `GPG_NO_KEYS` and `STORE_GPG_ID_KEY_MISSING`.

**Fix:** On store switch, call `Gpg.setHome(storeCfg.gnupg_home ?? "")` and have `Pass.exec` derive `GNUPGHOME` from the active store config; pass the resolved home into `checkGpgKeys`, `runKeyCommand` and the KeysStep/StoreStep key pickers.

**Unverified reason:** Static-only review. Confirm with a scratch store using a non-default `GNUPGHOME`: open an entry and observe GPG "no secret key" despite readiness having passed.

#### F5 · [correctness] · Unverified

**Where:** `client/src/services/store.ts:L237-248` in `Store.set`; `client/src/services/config.ts:L530-546` in `Config.setValue`, `L226-232` in `Config.save`

**What:** Saving a store with no `gnupg_home` writes the literal `undefined` into the TOML `_raw` tree, which j-toml refuses to stringify; and clearing an existing `gnupg_home` from the UI is impossible.

**Context:** `Store.set` builds `{ path: data.path ?? store.ok.path, gnupg_home: data.gnupg_home ?? store.ok.gnupg_home }`. `StoresTab.vue:L99-105` emits `gnupg_home: editStoreForm.value.gnupgHome || undefined`, so clearing the field yields `undefined`, which the `??` then replaces with the old value. When both are absent the object still has the key with value `undefined`; `Config.setValue` assigns it directly into `_raw` and `Config.save` validates with Zod (where `.optional()` accepts `undefined`) before `toml.stringify`. Vendored `node_modules/@ltd/j-toml/index.mjs:2608` throws `toml can not stringify "undefined" type value` for that case. `Config.setValues` (`config.ts:L568-573`) correctly deletes `undefined` keys — `setValue` does not, so the two setters disagree.

**Impact:** Editing any store that has no GNUPGHOME override fails to save; a user cannot remove an override once set.

**Fix:** Make `Store.set` distinguish "absent from payload" from "explicitly cleared" (e.g. `'gnupg_home' in data`), and clear optional keys through `Config.setValues`/`removeValue` rather than writing `undefined`.

**Unverified reason:** Static-only review. Confirm by saving a store in Settings with an empty GNUPGHOME field.

#### F6 · [spec] · Unverified

**Where:** `client/src/services/readiness.ts:L148-160` in `checkGpg`, `L52-58` in `check`

**What:** `GPG_VERSION_TOO_OLD` can never be produced by readiness because `Gpg.checkVersion()` is never called from the readiness path.

**Context:** `checkGpg()` only calls `Gpg.gpgExists()`. `rg "checkVersion" client/src` shows `Gpg.checkVersion()` called only from `client/src/pages/settings.vue:98`. The issue type is defined at `client/src/types/readiness.ts:L36-42`, classified blocking at `client/src/lib/readiness-helper.ts:31`, and has a full upgrade-guide branch at `client/src/services/guides.ts:L354-361`. Spec `.scratch/onboarding-overhaul/00-spec.md:L7,26` and issue `03` acceptance criterion 16 require outdated-GPG guidance; that whole path is dead code.

**Impact:** An installed but too-old GPG is reported as READY; encryption failures surface later during entry operations instead of being guided during onboarding.

**Fix:** After `checkGpg()` succeeds, await `Gpg.checkVersion()`; map an `Err` to `NEED_GPG`/`GPG_BINARY_MISSING`, `valid:false` to `NEED_GPG`/`GPG_VERSION_TOO_OLD{found,expected}`, and stop before key/store checks.

**Unverified reason:** Static-only review. Confirm by pointing PATH at an old gpg and running readiness.

#### F7 · [spec] · Unverified

**Where:** `client/src/components/readiness/ReadinessGate.vue:L80-95` (forward redirect), `L129` (slot condition)

**What:** The gate ignores config file presence/validity, so a user with no config can be routed into the app without ever being offered the ask-first default/import choice.

**Context:** `blocked` is `!readiness.isReady || !activeStore.hasStore`; no config status participates. `Config.load()` serves in-memory defaults when the file is absent (`client/src/services/config.ts:L103-119`), including `core.active_store = "default"` and a default store path (`client/src/lib/constants.ts`). `Config.getValue` reads through that load, so `activeStore.load()` sets `hasStore=true` with no file on disk and readiness can be READY. The reverse redirect on `client/src/pages/onboarding.vue:L31-43` then bounces manual visits to `/onboarding`. Spec `00-spec.md:L28-29` (user story 9) and issue `05` ("Nothing is written until the user chooses") are violated.

**Impact:** Missing-config users land in a working-looking app whose config was never written; settings changes silently create one, bypassing the choice flow.

**Fix:** Include `Config.exists()`/config status in the gate's blocked predicate, route to `/onboarding` when config is missing or invalid even if readiness is READY, and suppress the reverse redirect in that case.

**Unverified reason:** Static-only review. Confirm with a fresh config directory and an otherwise valid store.

#### F8 · [correctness] · Unverified

**Where:** `client/src/lib/generate-password.ts:L64-88` in `expandCharSet`; `client/src/components/settings/GenerationTab.vue:L93-99`

**What:** Character ranges such as `a-zA-Z0-9` are appended literally instead of expanded, collapsing a 62-character alphabet to 9 characters and tripling the weight of `-`.

**Context:** `expandCharSet` expands only POSIX bracket classes via the regex at `L77`; every unmatched character is appended verbatim at `L84`. The tooltip at `GenerationTab.vue:L93-99` explicitly promises "ranges like `a-zA-Z0-9`", and vendored `docs/external-resources/pass/pass.man:L278-284` documents `tr`-based character sets where ranges are meaningful. Entropy falls from ~5.95 to ~3.17 bits per character.

**Impact:** Generated passwords are far weaker than the UI and the user believe.

**Fix:** Expand `x-y` ranges (both inside and outside brackets) in `expandCharSet`, or reject ranges in config validation and remove the tooltip claim.

**Unverified reason:** Static-only review. Confirm by calling `generatePassword` with `a-zA-Z0-9` and inspecting the alphabet (no project execution was approved).

#### F9 · [spec] · Unverified

**Where:** `client/src/services/clipboard.ts:L122-134` in `writeWithTimeout`; `client/src/components/settings/ClipboardTab.vue:L53-62`; `client/src/stores/clipboard.ts:L44-66` in `startTimer`

**What:** `clear_after_seconds = 0`, documented in the UI as "0 to disable", instead clears the clipboard within milliseconds.

**Context:** `0` is schema-valid (`client/src/services/config-validation.ts:L36-40`, non-negative int) and is clamped in `settings.vue`. `writeWithTimeout` computes `expiresAt: Date.now() + clearSeconds * 1000` → `Date.now()`. `startTimer` schedules `tick` with `Math.min(remainingMs, 1000)`; the first tick sees `remaining <= 0` and calls `clear()`. `EntryDetail.vue:L123,128` then shows "Clears in 0s".

**Impact:** Users who deliberately disable auto-clear lose every copied secret immediately — the opposite of the setting.

**Fix:** Treat `0` as "no timer": route those copies through `Clipboard.writeText` and skip `startTimer`, or make `startTimer` no-op when `expiresAt <= Date.now()`.

**Unverified reason:** Static-only review. Confirm by setting the value to 0 and copying a secret.

#### F10 · [correctness] · Unverified

**Where:** `client/src/components/AppSidebar.vue:L80-127` (Mod+C/X/V `useHotkey` registrations)

**What:** The Mod+C/X/V tree hotkeys fire while typing in the search box or settings form fields, hijacking native copy/paste and potentially pasting entries.

**Context:** The registrations pass only `{ enabled: hasSelection }`. Vendored `@tanstack/hotkeys` `manager.utils.ts:L30-34` defines `getDefaultIgnoreInputs` to return `false` for ctrl/meta hotkeys, and the manager calls `event.preventDefault()` on a match (`hotkey-manager.ts:L499-527`). Tree.vue's single-key hotkeys are safe by default, but these three are not. The search input lives at `AppSidebar.vue:L227-232`.

**Impact:** While a tree entry is selected, Ctrl/Cmd+C or V inside any text field is swallowed; Ctrl/Cmd+V can trigger a tree paste and mutate the store.

**Fix:** Add `ignoreInputs: true` to all three registrations, or scope them to the tree element with `target`.

**Unverified reason:** Static-only review. Confirm by selecting an entry and pressing Ctrl+C inside the search field.

#### F11 · [correctness] · Unverified

**Where:** `client/src/services/store-validation.ts:L113-129` in `parseGpgId`, `L156-165` in `verifyRecipients`; `client/src/lib/utils.ts:L82-85` in `stripInlineComment`

**What:** `.gpg-id` recipients are matched case-sensitively and inline comments are stripped only when preceded by a space, producing false `STORE_RECIPIENT_UNKNOWN` blocking errors.

**Context:** `stripInlineComment` looks for `" #"` (space + hash), while vendored `pass.sh:105` uses `gpg_id="${gpg_id%%#*}"` and strips at the first `#` regardless of spacing. `verifyRecipients` compares `key.fingerprint === recipient.keyId` and `endsWith(recipient.keyId)` case-sensitively; GnuPG's `--with-colons` emits uppercase hex while `.gpg-id` files are commonly lowercase. An untracked `neutralinojs.log` in this workspace contains `readiness.evaluate('/home/othman/.password-store') -> STORE_GPG_ID_KEY_MISSING: STORE_RECIPIENT_UNKNOWN`, consistent with this path (not independently reproduced).

**Impact:** Valid stores are reported as having unknown recipients, blocking onboarding and store validation.

**Fix:** Strip at the first `#` in `parseGpgId`; compare fingerprint and short-ID matches with both sides lowercased.

**Unverified reason:** Static-only review. Confirm with a `.gpg-id` holding a lowercase fingerprint of an existing key.

### Minor

#### F12 · [correctness] · Unverified — `client/src/services/config.ts:L226-246` (`Config.save`)
Cache and watch invalidation happen on success (`:248-250`) and validation failure (`:215-216`) but not when `toml.stringify` or `Fs.writeFile` fails. Callers mutate the cached `_raw` before saving, so a failed save leaves the rejected mutation cached and every later save re-fails until restart or external change. **Fix:** evict `Config._cachedResult` and invalidate the watcher in all failure branches, or clone before mutating. **Unverified reason:** static-only; confirm by forcing a write failure then reloading config.

#### F13 · [correctness] · Unverified — `client/src/pages/settings.vue:L160-162` (`handleSaveGeneral`)
Changing Active Store in Settings persists `core.active_store` but never applies it at runtime: `Pass.storePath` and `activeStore.storeName` stay on the old store for the session. `activeStore.switchStore` (`client/src/stores/active-store.ts:L85-114`) is the apply-then-persist path but is called only from `StoreStep.vue:454`. **Fix:** route the Settings save through `switchStore` and re-evaluate readiness. **Unverified reason:** static-only; confirm by switching in Settings and observing the tree still shows the old store.

#### F14 · [correctness] · Unverified — `client/src/services/config.ts:L541-545` (`Config.setValue`)
Replacing `raw.stores[name]` with a plain JS object discards the j-toml `Section` metadata for that table, so per-store comments and key order are lost on any store edit, contradicting the preservation contract documented at `config.ts:177-179`. **Fix:** mutate individual keys inside the existing `Section`. **Unverified reason:** static-only; confirm by editing a store in a commented config and re-reading the file.

#### F15 · [spec] · Unverified — `client/src/services/config.ts:L184-192` (`Config.save`)
`save()` unconditionally calls `Config.ensure()` and writes a file even when `load()` served in-memory defaults because no file existed, bypassing issue #05's "Nothing is written until the user chooses." Settings is linked from onboarding (`onboarding.vue:L241-245`), so this is reachable in the missing-config state. **Fix:** guard setters/save when no config file exists and return an error directing the user to the Config step. **Unverified reason:** static-only; confirm by saving a setting with the config file absent.

#### F16 · [smell] · Unverified — `client/src/services/config-validation.ts:L116-195`
Seven per-section validators are defined and exported but never called; `validateAppConfig` does one `AppConfigSchema.safeParse`. Issue #06 asks for an orchestrator composing per-section validators owned by their services. **Fix:** compose them in `validateAppConfig` or delete them. **Unverified reason:** static-only; `rg` confirms no call sites.

#### F17 · [spec] · Unverified — `client/src/components/onboarding/StoreStep.vue:L143-158`
`STORE_SCAN_FAILED` is a resolved blocking state (`readiness.ts:L303-313`, `step-machine.ts:28-34`) but is absent from `storeIssues`, so the subtitle says "The Store has no blocking issues" and the fix-first section is hidden. `STORE_DIR_NOT_FOUND` / `STORE_DIR_NOT_DIRECTORY` are similarly unrepresented despite the init form. **Fix:** add these codes to `storeIssues` and render cause-aware guidance. **Unverified reason:** static-only; confirm by making the store unreadable.

#### F18 · [correctness] · Unverified — `client/src/services/readiness.ts:L52-70` (`check`)
All five check promises are created eagerly, so they run in parallel; the docstring at `:33-35` promises "first blocking match wins / don't bother checking GPG keys". The loop only stops *collecting* results — `checkGpgKeys()` and `checkStore()` (including `Pass.exec(["ls"])`) have already run. **Fix:** await each check sequentially inside the loop. **Unverified reason:** static-only; confirm with subprocess tracing when pass is absent.

#### F19 · [correctness] · Unverified — `client/src/components/readiness/ReadinessGate.vue:L65-72`
The `storePath` watch re-evaluates readiness without an `isEvaluating` guard, duplicating explicit evaluations from `switchTo` (`StoreStep.vue:449-471`), `onConfigWritten` (`onboarding.vue:147-152`) and `initGate`. Both calls set `isEvaluating=true`; the earlier completion clears it while the second still runs, enabling Re-check early and letting the later snapshot win. **Fix:** guard the watch on `readiness.isEvaluating` or centralise a single in-flight promise in the store. **Unverified reason:** static-only; confirm by switching stores and counting evaluations.

#### F20 · [correctness] · Unverified — `client/src/stores/entry-tree.ts:L304-322`; `client/src/services/watcher.ts:L41`
`Watcher.watch` is a no-op when id `"store"` already exists. On store switch `startStoreWatcher` re-runs but keeps watching the old directory; only the poll timer is replaced, contrary to the comment at `:299-301`. **Fix:** `await Watcher.unwatch("store")` before re-arming, or make `watch` replace the registration. **Unverified reason:** static-only; confirm by adding a file to the new store after a switch.

#### F21 · [correctness] · Unverified — `client/src/lib/parse-pass-show.ts:L35-44`; `client/src/lib/entry-content.ts:L19-35`
The OTP guard applies only to the first `otpauth://` line; a second one falls into generic colon parsing (`indexOf(":")` = 7) and is stored as metadata `{otpauth: "//..."}`, contradicting the comment at `:39` and the raw-mode spec (`2026-07-28-entry-raw-mode-design.md:34-37,51-55`). Edit+save rewrites it as `otpauth: //...`. **Fix:** route every standalone `otpauth://` line to `other`/notes. **Unverified reason:** static-only; confirm with a two-OTP entry round-trip.

#### F22 · [spec] · Unverified — `client/src/components/EntryForm.vue:L184-187`; `client/src/lib/entry-content.ts:L40-50`
The spec says duplicate-metadata validation is structured-mode only and raw mode validates the first line; `handleSubmit` runs `hasDuplicateKeys` unconditionally, so a valid raw file with repeated keys cannot be saved. `serializeEntryContent` also drops blank lines preserved in `notes`. **Fix:** gate the check on `editorMode === "form"` and preserve intentional blank lines. **Unverified reason:** static-only; confirm by saving raw content with duplicate keys.

#### F23 · [correctness] · Unverified — `client/src/stores/entry-tree.ts:L135-161` (`moveEntry`)
For a directory move only `selectedPath` is rewritten; `currentPath` and `currentEntry.path` still point into the old path, so the open detail pane is stale and Edit targets a nonexistent entry (`EntryForm.vue:L28-38,71-77`). **Fix:** rewrite all path refs or re-run `selectEntry` for the remapped file. **Unverified reason:** static-only; confirm by moving a directory with a file open.

#### F24 · [correctness] · Unverified — `client/src/lib/parse-pass-show.ts:L22-30` (`parsePassShowOutput`)
`stdout.trim()` strips significant leading/trailing whitespace from the secret itself (the first line), while `raw` keeps the original; an all-whitespace password yields a spurious parse error. **Fix:** trim only line terminators, not the secret's own whitespace. **Unverified reason:** static-only; confirm with a password containing leading/trailing spaces.

#### F25 · [correctness] · Unverified — `client/src/stores/active-store.ts:L85-114` (`switchStore`)
`applyStore` mutates `Pass.storePath` and `storePath` before the config write; if `Config.setValue` fails, the runtime store is switched while `storeName` and the persisted config still point to the old store, so the next launch reverts. **Fix:** roll back on persist failure or persist first. **Unverified reason:** static-only; confirm by forcing a config write failure during a switch.

#### F26 · [smell] · Unverified — `client/src/lib/entry-content.ts:L1,3,10,40`; `client/src/lib/tree-index.ts:L3`; `client/src/lib/tree-state.ts:L3,5,31,77,132,141,159`
Inline named exports violate the repo's AGENTS.md rule to consolidate all exports at the end of the file. Sibling files reviewed do comply. **Fix:** declare locally and add one `export { ... }` block per file. **Unverified reason:** static-only; grep confirms the declarations.

#### F27 · [correctness] · Unverified — `client/src/services/filesystem.ts:L60-71` (`buildTree`)
Neutralino's C++ `readDirectory` normalises entry paths to forward slashes, but `Pass.storePath` from config is not normalised. On Windows a backslash root makes `item.path.startsWith(normalisedRoot)` false, so `relativePath` falls back to the basename and the hierarchy collapses into a flat list. **Fix:** normalise both root and entry paths before prefix stripping. **Unverified reason:** static-only; Windows runtime not available.

#### F28 · [spec] · Unverified — `client/src/services/clipboard.ts:L122,127,154`; `client/src/components/settings/ClipboardTab.vue:L64-112`
The "Selection: clipboard/primary/secondary" setting is a no-op: vendored `neutralino-js/src/api/clipboard.ts:87-89,107-109` shows `writeText(data)` and `clear()` take no selection argument. The value is only echoed into `ClipboardAction`. **Fix:** hide/disable the option or implement X selections via an extension. **Unverified reason:** static-only; API signatures read directly.

#### F29 · [correctness] · Unverified — `client/src/stores/clipboard.ts:L83-98,44-66,125-149`
`copy()` (non-secret copies) never calls `stopTimer()`, so a pending secret auto-clear can wipe newer non-secret content; `Clipboard.clear()` clears unconditionally, destroying content the user placed on the clipboard after the secret. The in-process timer also dies on app exit, unlike pass's background clear. **Fix:** cancel the timer on every copy and clear only if the clipboard still holds the copied secret. **Unverified reason:** static-only; confirm by copying a secret then a command within the countdown.

#### F30 · [correctness] · Unverified — `client/src/composables/use-generation-config.ts:L17-32`; `client/src/components/PasswordGenerator.vue:21`; `client/src/components/EntryForm.vue:44`
Generation config is read once when the composable is created; long-lived generator instances never see defaults saved later in Settings (there is no reload path). **Fix:** watch/store-backed config or reload on save. **Unverified reason:** static-only; confirm by changing defaults and reopening the generator without restarting.

#### F31 · [smell] · Unverified — `client/src/lib/generate-password.ts:L32,47`; `client/src/lib/wordlist.ts:L7`; `client/src/composables/use-password-generator.ts:L8`; `client/src/composables/use-generation-config.ts:L6`
Inline `export function`/`export const` violate the AGENTS.md export-placement convention. **Fix:** move to a bottom `export { ... }` block. **Unverified reason:** static-only; grep confirms.

#### F32 · [smell] · Unverified — `client/src/components/settings/InfoTab.vue:L62-96`
Non-secret info/config copies use `Clipboard.writeWithTimeout`, whose service docs reserve it for secrets; the returned `expiresAt` is discarded so no store timer exists, and the path needlessly reads config and fails if config is unavailable. **Fix:** use `Clipboard.writeText`. **Unverified reason:** static-only; call sites read directly.

### Question

#### F33 · [spec] · Resolved during review — `neutralino.config.json:L7`

At the review's starting HEAD (`098f1b5`) `defaultMode` was `"browser"`, which runs the app without the native API every service depends on (`window.NL_OS`, `os.execCommand`, `filesystem.*`). While this review was in progress the user committed `d78abaf`, changing it to `"chrome"` (vendored `neutralino-cpp/settings.cpp:L245-251` accepts that mode). No action remains; the item is retained only to record that the defect existed and was fixed. It is excluded from the open Question count.

#### F34 · [smell] · Unverified — `client/src/components/AppSidebar.vue:L154-156`; `client/src/pages/test.vue`

The production sidebar links the app title to `/test`, a developer diagnostics page that executes `Neu.exec`/`Neu.spawn` demos including secret-via-stdin cases. Is this page meant to ship? If not, gate the route/link behind an HMR/dev flag. No spec or plan mentions it.

#### F35 · [correctness] · Unverified — `client/src/services/gpg.ts:L169`

`checkVersion` matches only `gpg (GnuPG) X.Y.Z`. macOS GPG Suite builds have reported `gpg (GnuPG/MacGPG2) ...`, which this regex would reject as unparseable, producing a spurious readiness error. No macOS sample exists in the vendored docs (`gpg/help.txt` shows plain `gpg (GnuPG) 2.4.9`) and no runtime check was approved. If macOS is a supported target (the builder config includes a `dmg` target), widen the regex.

## Declined to judge

- `client/src/services/pass.ts:L243-255` — Neutralino replaces the child env when `envs` is non-empty (`neutralino-cpp/lib/tinyprocess/process_unix.cpp:181-194` uses `execle`). I traced that `PATH` is defaulted by `/bin/sh`, `GnuPG` falls back to the passwd home when `HOME` is unset, and `askpass.ts:27-29` documents awareness of the replacement. No concrete failure established; runtime confirmation would be needed. The author rules on this line. **Resolved 2026-12-12:** runtime confirmation obtained on the Void VM — the store key is passphrase-protected, `pass show` succeeds with a real TTY (pinentry-curses renders its prompt) but the app's non-TTY `exec` with a replaced env makes it fail with `gpg: public key decryption failed: Screen or window too small`. Root cause: `Pass.exec` always supplies `envs` (at least `PASSWORD_STORE_DIR`), and Neutralino's `execle` then hands the child **only** that map, stripping `TERM`/`DISPLAY`/`GPG_TTY`/`HOME`. Fix in `client/src/services/neutralino.ts`: `Neu.exec` now merges a cached snapshot of the app process's own environment (`os.getEnvs()`) into `options.envs`, with caller overrides winning; fails open to the original options if the snapshot cannot be read. F51 (`Gpg.exec`) got the same merge fix. Typecheck-verified; GUI re-test pending.
- `client/src/services/neutralino.ts:L333-338` — `spawn` awaits an exit event with no timeout; a hung child would hang the UI. Not enough evidence of a reachable hang path in the covered call sites.
- Windows command-line quoting in `client/src/lib/shell.ts:L25-55` — reviewed against Neutralino's `cmd.exe /c` wrapping but not exercised on Windows; no defect proven.
- `client/src/components/ui/**` — vendored shadcn/reka primitives; out of scope for application-level review.
- Cryptographic strength of GPG/key generation commands — delegated to the vendored GnuPG docs; no parameter misuse found within the reviewed paths.
- The four/five existing review documents under `docs/code-review/` — deliberately not read until after this report was written, per instruction.

## Unverified

All open findings F1–F67 (except the resolved F33 and the since-fixed F1 and F2, whose Resolution lines record their verification) are Unverified by execution: the review mandate was static analysis only. Each finding's context cites the exact source read; each `unverified_reason` names the runtime check that would close it. No finding is claimed as observed behaviour. No typecheck/lint/test/build output is cited because none was run.

## Addendum: findings cross-checked from prior reviews (F36–F67)

These were not in the independently written report. Each was re-read against source before inclusion. Where a prior review supplied runtime confirmation, that is **not** treated as my evidence: all remain `Unverified` by execution.

### Important

#### F36 · [correctness] · Unverified — `client/src/services/entries.ts:L160-177` in `Entries.insert`
The doc comment promises `kind: "exists"` on a duplicate path, but `insert` performs no existence check: it calls `Pass.exec(["insert", "-m", path], { stdIn })` unless `force` is set. Under non-TTY, `pass.sh` degrades `insert` to `pass insert -m` with no prompt, so an existing entry is overwritten. **Fix:** add the same `Fs.exists` pre-check used by `Entries.copy` at `entries.ts:225-255`. **Unverified reason:** static-only; confirm by inserting over an existing scratch entry.

#### F37 · [correctness] · Unverified — `client/src/services/entries.ts:L204-255` in `Entries.copy`
The no-clobber probe checks only `<newPath>.gpg`, so copying a directory onto an existing directory is not detected and `pass cp -r -f` merges/overwrites. The function's own doc comment at `:199-202` claims a "same no-clobber contract as `insert`", which the directory branch does not provide. **Fix:** probe both `<new>.gpg` and the directory destination before `Pass.exec`. **Unverified reason:** static-only; confirm with a scratch store containing two folders.

#### F39 · [correctness] · Unverified — `client/src/stores/entry-tree.ts:L66-88` in `selectEntry`
`currentPath.value` is assigned before the awaited `Entries.show(path)`, and the resolved `detail` is applied unconditionally at `:81`. Two rapid selections can therefore attach A's decrypted secret to B's `currentPath`, and a failed A can clear the entry while B's path remains. **Fix:** capture a request generation (or compare `currentPath.value === path` in `.inspect`) before applying the result. **Unverified reason:** static-only; confirm by selecting two entries in quick succession with one slow decrypt.

#### F40 · [correctness] · Unverified — `.github/workflows/release.yml:L139-170` in `release`
The `release` job declares `needs: [build-linux, build-macos]` but reads `needs.resolve.outputs.tag` at `:169`. GitHub Actions exposes outputs only from *direct* dependencies; `resolve` is transitive, so `TAG` is empty and `gh release upload "" ...` fails. **Fix:** add `resolve` to the job's `needs` list. **Unverified reason:** static-only; confirm by inspecting a workflow run's resolved expression.

#### F41 · [correctness] · Unverified — `client/src/services/readiness.ts:L332-345` in `resolveGnupgHome`
The override lookup compares raw config `store.path` (e.g. `~/.password-store`) against the already-resolved `storePath` from `active-store.ts:L50-53`, so a `gnupg_home` override on a store whose path contains `~` is never found. This is distinct from F4 (home never applied to operations). **Fix:** resolve each configured path with `Path.resolveUserPath` before comparing, or look up by active store name instead of path. **Unverified reason:** static-only; confirm with a `~/…` store that has a custom `gnupg_home`.

### Minor (compact form)

- **F38** · [correctness] · `client/src/components/onboarding/StoreStep.vue:L356-364` — health probe passes raw `cfg.path` to `Readiness.check` while the active path is resolved at `active-store.ts:L50`; `~` paths are misprobed. Fix: resolve before probing. Unverified: static read.
- **F42** · [correctness] · `client/src/pages/onboarding.vue:L67-69` — `watch(machine)` unconditionally resets `selectedStepId`, discarding the user's rail selection on any recompute. Fix: only reset when the current step actually changes. Unverified: static read.
- **F43** · [correctness] · `client/src/services/neutralino.ts:L386-406` — `commandExists` maps every `exec` failure (native error, unexpected exit code) to `Ok(false)`; only a clean exit-1 miss should mean "not installed". Fix: propagate non-exit-1 errors. Unverified: static read.
- **F44** · [correctness] · `client/src/services/pass.ts:L249-255` — `Config.load()` errors are silently swallowed and configured `PASSWORD_STORE_GPG_OPTS` dropped. Fix: propagate/log the error or return `Err`. Unverified: static read.
- **F45** · [correctness] · `client/src/services/neutralino.ts:L329-331` — the `stdInEnd` `Result` is discarded; a failed stdin close can leave the child hanging while the caller reports progress. Fix: check the result and abort on error. Unverified: static read.
- **F46** · [correctness] · `client/src/components/settings/InfoTab.vue:L55,160` — reports `0.0.1` while `package.json`/`neutralino.config.json` say `0.1.0`. Fix: derive from a single source. Unverified: static read.
- **F47** · [spec] · `.github/workflows/release.yml:L5`, `.github/workflows/release-please.yml:L30-42` — both `published` and `unpublished` trigger a build, and release-please separately dispatches `release.yml`, so one tag can race two builds/uploads. Fix: drop `unpublished` and choose one trigger path. Unverified: workflow semantics read statically.
- **F48** · [spec] · `client/src/components/onboarding/StoreStep.vue:L731-761` — "Create a new store" is gated on `healthyStores.length > 0`, so a broken store with no healthy alternative has no create path. Fix: always offer creation when `showInitOffer` does not cover the state. Unverified: static read.
- **F49** · [smell] · `neutralino.config.json:L40` — `enableInspector: true` ships in the release window config. Fix: gate behind dev mode. Unverified: static read.
- **F50** · [smell] · `client/src/pages/settings.vue:L93`; `client/src/lib/toml.ts:129` — `extensions.enabled` is read and displayed but has no consumer; the toggle is inert. Fix: implement extension loading or remove the setting. Unverified: `rg` found no consumer.
- **F51** · [correctness] · `client/src/services/gpg.ts:L445-451` — `Gpg.exec` replaces caller `envs` with `{GNUPGHOME}` instead of merging (unlike `Pass.exec:L262`); latent because no current caller passes `envs`. Fix: spread `options?.envs` before `GNUPGHOME`. Unverified: static read.
- **F52** · [correctness] · `client/src/components/EntryDetail.vue:L47-77` — on `Entries.show` failure `currentEntry` becomes null while `currentPath` stays; the clearing watch requires a non-null entry, so the 500 ms skeleton is stuck on. Fix: clear the skeleton on the error branch too. Unverified: static read.
- **F53** · [correctness] · `client/src/composables/use-tree-state.ts:L68-94` — `focusNext` seeds a stale `focusedPath` with `Math.max(0, -1) = 0` then advances to index 1, skipping the first item; `focusPrev` seeds 0 and disagrees. Fix: treat `findIndex === -1` explicitly in both. Unverified: static read.
- **F54** · [correctness] · `client/src/lib/parse-pass-show.ts:L46-57` — duplicate metadata keys collapse in the `Record` (last wins), so the detail view shows only one; raw text survives the edit round-trip. Fix: keep an ordered list for display. Unverified: static read.
- **F55** · [spec] · `client/src/services/config.ts:L184-226` — `save()` runs only Zod schema validation, never `ConfigValidator.validateContent`, so invalid content (e.g. nonexistent `gnupg_home`) is persisted without the immediate warning the content-validation story expects. Fix: compose `ConfigValidator.validate` into the save seam. Unverified: static read; spec intent may differ.
- **F56** · [spec] · `client/src/assets/main.css:L1,10` — a local-first app imports Google Fonts over the network and sets `--font-sans: "Inter Variable"` while importing `Inter`. Fix: self-host the font and align the family name. Unverified: static read.
- **F57** · [correctness] · `client/src/components/ui/stream-box/StreamBox.vue:L43-50` — uses `navigator.clipboard.writeText` directly with errors swallowed, bypassing the clipboard service/store (no timer, no failure surface). Fix: call the clipboard service. Unverified: static read.
- **F58** · [spec] · `client/src/services/config-validation.ts:L66-75` — `gpg`, `extensions`, `generation`, `clipboard` and `stores` are required, so a minimal `[core]` + `[stores.x]` config is rejected even though settings are read with per-key fallbacks; this matches the observed `gpg: Invalid input: expected object, received undefined` log. Fix: make sections optional with defaults at the read seam, or document the requirement. Unverified: static read plus untracked log observation.
- **F59** · [correctness] · `client/src/services/config-validation.ts:L19` — `z.record(z.never(), z.never())` rejects every key in `[preferences]`, failing whole-config validation. Fix: allow unknown keys or remove the section. Unverified: static read.
- **F60** · [correctness] · `client/src/services/watcher.ts:L77-86` — if `events.on("watchFile")` fails, the already-created native watcher is never removed. Fix: call `filesystem.removeWatcher` on that error path. Unverified: static read.
- **F61** · [smell] · `client/src/services/filesystem.ts:L122-144,568` — `makeIgnoreFilter` is exported but never called; `readDirectory` inlines its own filter. Fix: use it or delete it. Unverified: `rg` found no callers.
- **F62** · [correctness] · `client/src/pages/index.vue:L15,21` — resizable panels default to 22% + 80% (>100%), producing a normalization warning/mis-sized layout. Fix: make the sizes sum to 100. Unverified: static read.
- **F63** · [smell] · `README.md` — stale stack versions and `pnpm dev/lint/...` commands contradict the `mask` workflow documented in AGENTS.md. Fix: update to current versions and mask commands. Unverified: static read.
- **F64** · [smell] · `Dockerfile:29` — installs pnpm with `npm install -g`, contrary to the pnpm-first repo standard. Fix: use `corepack`/pinned `packageManager`. Unverified: static read.
- **F65** · [smell] · `package.json:L5,57` — description typo `passowrd-store` and a `workspaces` field duplicating `pnpm-workspace.yaml`. Fix: correct and remove the duplicate. Unverified: static read.
- **F66** · [smell] · `client/src/components/ui/sidebar/SidebarMenuSub.vue:L12` — sub-menu element uses `data-sidebar="menu-badge"` instead of `menu-sub`; latent until styles target it. Fix: correct the attribute. Unverified: static read.
- **F67** · [smell] · `client/src/components/ModeToggle.vue`, `client/src/components/icons/Icon*.vue` — six components have no importers while docs still advertise a theme toggle. Fix: wire them or remove them and update docs. Unverified: import scan found no references.

## Declined to judge (addendum)

- `client/src/services/entries.ts:198-221` `replaceRecipient` / `client/src/services/store-repair.ts:40-64` — prior reviews flag commenting out all `.gpg-id` lines as destructive, but the onboarding spec explicitly asks for commenting prior recipients; the defect status depends on intent. The author rules on this line.
- `client/src/services/askpass.ts:L290-305` — cache dir vs data dir for the wrapper depends on the grilling Q22 wording; code fact is certain, defect status is not.
- QtPass parity gaps (`2026-11-23-qtpass-gap-review.md` G5–G14, G16–G25) — capability/roadmap observations, not defects in this codebase or violations of its specs.
- Windows CMD quoting risk (`client/src/lib/shell.ts:L25-55`) — mechanism read from vendored `os.cpp`, but no Windows runtime confirmation; already listed under the main Declined section.

## Roll-up

| Axis | Critical | Important | Minor | Question |
| --- | --- | --- | --- | --- |
| correctness | 1 (F1) | 12 (F2,F3,F4,F5,F8,F10,F11,F36,F37,F39,F40,F41) | 27 (F12,F13,F14,F18,F19,F20,F21,F23,F24,F25,F27,F29,F30,F38,F42,F43,F44,F45,F46,F51,F52,F53,F54,F57,F59,F60,F62) | 1 (F35) |
| spec | 0 | 3 (F6,F7,F9) | 9 (F15,F17,F22,F28,F47,F48,F55,F56,F58) | 0 (F33 resolved) |
| smell | 0 | 0 | 12 (F16,F26,F31,F32,F49,F50,F61,F63,F64,F65,F66,F67) | 1 (F34) |

Severity totals: 1 Critical, 15 Important, 48 Minor, 2 open Question, 1 resolved during review (F33). Axis tags above are authoritative; each finding heading carries its own tag.

**Coverage:** Read all `client/src` service, lib, store, composable, type, page and feature-component files either directly or through four parallel area reviewers whose claims were re-verified against source before inclusion. Read the vendored Neutralino C++/JS source, `pass.sh`, GnuPG and j-toml references where API behaviour mattered. Did not read existing review documents before writing. Did not execute project code, tests, builds or linters. No code under review was edited.
