# Code Review: pass-gui gaps vs QtPass

**Date:** 2026-11-23
**Reviewer:** SeniorReviewer
**Scope:** Feature/behavior comparison of pass-gui (`main` @ `d909054`, `client/src`) against the vendored QtPass reference implementation at `docs/external-resources/QtPass/` (full source, tests, FAQ, CHANGELOG, ROADMAP). Complements `2026-11-23-end-to-end-review.md` (defect review).
**Spec context:** `PRODUCT.md` positions pass-gui "alongside QtPass as a serious desktop GUI option"; `docs/external-resources/QtPass/` is the maintainer-supplied reference. Issue #21 defines pass-gui's current scope; several QtPass capabilities are explicitly out of scope for #21.

## Consent

| Action                                                | Status                                          |
| ----------------------------------------------------- | ----------------------------------------------- |
| Reading vendored QtPass source, pass-gui source, docs | done (read-only)                                |
| `mask build --dev`, `mask typecheck`                  | run earlier in the end-to-end review (exit 0)   |
| VM runtime checks                                     | done earlier; no new VM use for this comparison |
| Live host                                             | not used for execution                          |

## Summary

pass-gui covers the core pass workflow (browse, create/edit/rename/copy/delete entries and folders, generation with charsets, multi-store config, onboarding/repair, basic timed clipboard, name search, native config/store watchers). QtPass is a substantially more mature application. The largest gaps are: no built-in TOTP, no Git integration, no per-folder recipients/signed `.gpg-id`, no content search, no QR export, no templates, no tray/drag-drop, and weaker secret-handling and no-clobber guarantees — the last of which overlap the Critical/Important defects in the companion review. Where a gap is explicitly deferred in `TODO.md`/issue #21 it is labeled as such; everything else is an untracked gap.

**Gap counts:** 5 Critical, 11 Important, 8 Minor, 4 Question/observations.

## Gaps

### Critical

#### G1 · [correctness] · Confirmed — No-clobber on create/move/copy (overlap: companion F1/F7/F8)

**Where:** `client/src/services/entries.ts:L164-177` (`insert`), `L269-289` (`move`), `L225-255` (`copy`)

**What:** pass-gui silently overwrites existing entries on create and move, and overwrites directory destinations on copy; QtPass blocks or confirms all three.

**QtPass evidence:** `src/passworddialog.cpp:L362` "An entry called %1 already exists." blocks OK; `src/imitatepass.cpp:L279` refuses existing-file create; `src/storemodel.cpp:L331-337` asks "Force overwrite?" naming source and destination on drop.

**pass-gui evidence:** `Entries.insert`/`move` have no `Fs.exists` pre-check; `Entries.copy` checks only `<newPath>.gpg`, missing directories. Runtime-confirmed in the VM (companion F1): duplicate create overwrote the entry with no prompt (SHA changed from `944b75b1…` to `8c2d8abf…`).

**Impact:** Silent destruction of encrypted passwords — data loss.

**Fix:** Implement `Fs.exists` pre-checks for the actual destination (file **and** directory forms) in all three operations, returning `kind: "exists"` and prompting in the UI, mirroring QtPass's `confirmDeletion`/`askYes` pattern.

#### G2 · [correctness] · Confirmed — No symlink/canonical path-boundary enforcement

**Where:** `client/src/lib/shell.ts:L125-151` (`checkSneakyPath`, `validatePath`)

**What:** pass-gui's only path defense is a lexical `../`/`/../` string check. QtPass additionally canonicalizes paths and refuses symlink/junction escapes at every write.

**QtPass evidence:** `src/pathvalidator.h:L31,L53,L69` canonicalized `isPathInStore`/`storeRelativePath`; `src/pass.h:L582` `refuseLinkedPath`, `L600 refuseFolderOutsideStore`; `src/mainwindow.h:L702` `confirmPathInStore`, `L737 refuseLinkedFolder`.

**pass-gui evidence:** `checkSneakyPath` is purely lexical (`shell.ts:L125-131`); no `getNormalizedPath`/symlink check on create/rename/drop paths (grep found none). A symlink inside the store pointing outside is followed by `pass`.

**Impact:** An entry path can escape the store directory via a symlink, reading/writing data outside the password store.

**Fix:** Resolve the destination with `Fs.getNormalizedPath` and assert it stays under the resolved store root before every create/rename/copy/move, as QtPass does.

#### G3 · [correctness] · Confirmed — No signed `.gpg-id`, no anti-rollback, weak recipient verification

**Where:** `client/src/services/store-validation.ts:L104-170`, `client/src/services/store-repair.ts:L40-64`

**What:** pass-gui reads a single store-root `.gpg-id`, verifies recipients exist in the keyring, and rewrites it on repair by commenting out all lines. QtPass signs `.gpg-id` with a detached `.sig`, embeds generation/folder/store-ID headers to detect rollback or wrong-folder/store lists, refuses encryption when a folder list was bypassed, and never silently drops valid recipients.

**QtPass evidence:** `src/gpgidsigner.h:L28,L115,L131,L142`; `src/gpgidgeneration.h:L57,L174,L223`; `src/pass.h:L401` `recipientsForEditing`, `L339/L491` skipped-list refusal.

**pass-gui evidence:** `StoreValidation.parseGpgId`/`verifyRecipients` only check presence in keyring; `StoreRepair.replaceRecipient` comments out every active line (companion F30 Question).

**Impact:** A tampered or rollback `.gpg-id` is accepted; a single-recipient repair can silently disable other valid recipients (new passwords undecryptable by them).

**Fix:** At minimum, re-enable only the reported offending recipient line (not all) in `StoreRepair.replaceRecipient`; longer term, adopt QtPass-style signed/records-aware `.gpg-id` verification or document the trust model.

#### G4 · [correctness] · Confirmed — No secret-marked clipboard stack

**Where:** `client/src/services/clipboard.ts:L79,L127,L154`, `client/src/stores/clipboard.ts:L44-98`

**What:** pass-gui writes secrets to the plain system clipboard with a timer. QtPass marks copied secrets with platform hints so clipboard managers/history exclude them, restores the previous clipboard after auto-clear, applies the same tracking to X11 primary and revealed-field copies, and clears on quit.

**QtPass evidence:** `src/clipboardmanager.cpp:L241` (KDE/wl-copy/macos/Windows exclusion hints), `L24` timer, `L78-80` primary selection, `L87-105` restore-previous, `L20-21` clear-on-quit; `src/secretlineedit.h:L44`.

**pass-gui evidence:** `neuClipboard.writeText(secret)` only; `ClipboardAction.selection` is read but unused (companion F12); stale timer/toast can wipe newer content (F22); no clear-on-quit.

**Impact:** Secrets enter clipboard history/cloud-sync and persist after the app closes; the "primary selection" setting is non-functional.

**Fix:** Implement a tracked-copy abstraction with platform secret hints, restore-previous on clear, clear-on-quit, and honor the selection setting (or remove it).

#### G5 · [correctness] · Confirmed — No secret-aware display/parse hardening

**Where:** `client/src/lib/parse-pass-show.ts`, `client/src/components/EntryDetail.vue`

**What:** pass-gui's parser has no caps on field/line counts, no secret-name/secret-mark suppression, no decompression-bomb output cap on commands, and displays whatever is in the file. QtPass caps fields/lines, suppresses fields whose names mark them secret, masks by default with reveal buttons, blanks fields on cancel, and caps gpg output at 64 MiB.

**QtPass evidence:** `src/filecontent.h:L103,L114,L172,L217,L255`; `src/pass.h:L292` `kMaxPlaintextBytes`; `src/passworddialog.cpp:L222` blank-on-reject; `src/passworddisplaypanel.h:L216`.

**pass-gui evidence:** `parsePassShowOutput` splits all lines into metadata/other unbounded; `EntryForm` parses all `key: value` lines; `Neu.exec` does not cap gpg output (companion review found no `max-output`).

**Impact:** A malicious/typo'd entry or a decompression-bomb `.gpg` can exhaust memory or expose hidden secrets in the detail view and logs.

**Fix:** Add field/line/output caps, a secret-field-name convention, blank-on-cancel, and `--max-output` to gpg calls.

### Important

#### G6 · [feature] · Confirmed — No built-in TOTP/OTP code generation

**Where:** absent in pass-gui (`otpUri` stored as text only: `EntryForm.vue:L337-343`)

**QtPass evidence:** `src/totp.h:L36` full RFC 6238 (SHA-1/256/512, Steam), `L152` generate, `L178` countdown; `src/otpcodewidget.h:L34`; `FAQ.md:L171-205`.

**Impact:** OTP-bearing entries cannot produce codes in-app; users must copy the URI elsewhere.

**Fix:** Implement TOTP from the stored `otpauth://` URI (QtPass's `Totp` is a reference), render code + countdown, copy code only.

#### G7 · [feature] · Confirmed — No Git integration or safety interlocks

**Where:** absent in pass-gui; `.git` merely ignored (`store-walker.ts:L12`)

**QtPass evidence:** `src/realpass.cpp:L45` GitInit; `src/mainwindow.cpp:L603,L612,L619` pull/push/auto-push; `src/pass.h:L637` refuse mid-rebase, `L666` pending pull, `src/realpass.h:L188` unrecorded changes, `L210` ignored-file moves; `src/sshauthsock.h:L76`.

**Status:** `TODO.md:36` "Clone existing store over git" is parked/future; issue #21 Out of Scope says "Cloning an existing store over git". So this is a **known deferred gap**, but QtPass's safety interlocks matter even for users who git-manage the store externally.

**Fix:** If Git stays out of scope, at least warn when the store is a git repo with pending/uncommitted changes before writes, or document that pass-gui does not manage Git state.

#### G8 · [feature] · Confirmed — No per-folder recipients / `.gpg-id` inheritance / Share workflow

**Where:** `client/src/services/readiness.ts:L205-244` checks only store-root `.gpg-id`

**QtPass evidence:** `src/pass.h:L314` `getGpgIdPath` walks up parent folders; `src/mainwindow.cpp:L1772` Share submenu; `src/mainwindow.h:L717` re-encrypt path; `src/usersdialog.h:L35` multi-recipient picker.

**pass-gui evidence:** single-root `.gpg-id`; `Store.create` writes one `gpgKeyId`; `AddStoreWizard`/`StoreStep` pick one key (`StoreStep.vue:L557`). `TODO.md:19` explicitly lists "Multi-recipient `.gpg-id` authoring (add-store wizard picks one key)" as an open gap.

**Fix:** Support multiple recipients in create/repair, walk up for folder-level `.gpg-id`, add a Share/re-encrypt action.

#### G9 · [feature] · Confirmed — No full-text content search

**Where:** pass-gui has name-only debounced filter (`AppSidebar.vue:L59-60`, `use-tree-state` search results)

**QtPass evidence:** `src/pass.h:L241` `Grep`, `src/nativegrep.h:L31`, `src/mainwindow.h:L317` toggle, `L1043` results — regex, case-insensitive, cancellable, bounded.

**Status:** `TODO.md:25` "SearchBar polish: clear button + result count" exists but content search is not listed; genuine gap.

**Fix:** Add opt-in grep over decrypted entries with a result list and cancellation, reusing QtPass's bounded/cancellable approach.

#### G10 · [feature] · Confirmed — No QR code export/display

**Where:** absent in pass-gui

**QtPass evidence:** `src/qtpass.h:L89,L81`, `src/qpushbuttonasqrcode.h:L24`, `src/passworddisplaypanel.cpp:L240`, config toggle `useQrencode`.

**Status:** `TODO.md:35` "QR code export for passwords" parked — known deferred gap.

**Fix:** Add an optional QR button per field using `qrencode`, gated on binary availability.

#### G11 · [feature] · Confirmed — No entry templates or editable field names

**Where:** `client/src/lib/entry-content.ts` has fixed `key: value` parse; `EntryForm.vue` metadata keys are editable but there is no template system

**QtPass evidence:** `src/templateio.h:L24,L31,L49` `.templates`/`.default_template` with inheritance; `src/passworddialog.h:L184` Ctrl+T cycle, `L370` rename field, `L378` remove field; `CHANGELOG.md:L147-152`.

**Impact:** Beginners cannot get structured multi-field entries (e.g. login forms) from a template; field names can't be renamed in place.

**Fix:** Add `.templates` INI support and a field-name editor in the entry form.

#### G12 · [feature] · Confirmed — No tray icon, drag-and-drop, or process-output panel

**Where:** absent in pass-gui (sidebar has copy/cut/paste via dropdown, no DnD; no tray)

**QtPass evidence:** `src/trayicon.h:L28,L57,L71`; `src/storemodel.h:L84,L307` DnD move/copy; `src/processoutputpanel.h:L30` dockable output console.

**Status:** pass-gui has a `StreamBox` in onboarding only (spec registers a future View-menu). Tray/DnD not in `TODO.md`.

**Fix:** Add a system tray with show/hide and a general process-output viewer; add DnD with the overwrite confirmation from G1.

#### G13 · [feature] · Confirmed — No GPG key lifecycle beyond create/import-onboarding

**Where:** `KeysStep.vue` create/import exist; no export, expiry status, smartcard, agent handling in steady state

**QtPass evidence:** `src/importkeydialog.h:L27`, `src/exportpublickeydialog.h:L27`, `src/usersdialog.h:L220` expiry, `src/pass.h:L151` Ed25519, `L306` stale-agent kill, `README.md:L41` smartcard/YubiKey.

**Impact:** Users cannot export their public key to share a store, see expired recipients, or use hardware tokens through the app.

**Fix:** Add public-key export/copy, recipient expiry flags, and a gpg-agent refresh action.

#### G14 · [correctness] · Confirmed — No lossless round-trip guarantee for entry content

**Where:** `client/src/lib/parse-pass-show.ts` + `client/src/lib/entry-content.ts` (two divergent parsers)

**QtPass evidence:** `src/pass.h:L919` lossless editing path; `src/filecontent.h:L301`, `src/passworddialog.h:L308,L330` OTP normalization preserve format.

**pass-gui evidence:** companion F6 (trim destroys leading whitespace on copy) and F27 (second OTP URI rewritten to `otpauth: //…`) are confirmed round-trip defects; the raw-mode spec requires "round-trip ... without changing their meaning" but the code fails it.

**Fix:** Unify on one lossless parse/serialize pair with verbatim preservation of unknown lines (fix companion F6/F27).

#### G15 · [correctness] · Confirmed — Extensions setting is inert

**Where:** `client/src/components/settings/ExtensionsTab.vue` writes `extensions.enabled`; no consumer

**QtPass evidence:** QtPass deliberately removed general extension reliance (built-in TOTP, `FAQ.md:L173-174`), but still detects/uses `pass otp` format and has integration tests; it does not expose a meaningless toggle.

**pass-gui evidence:** `grep` of `extensions.enabled` finds only config/UI/serialization sites; no extension detection/execution. `TODO.md:36` "pass extensions support (`.extensions` detection + execution, OTP)" is parked.

**Impact:** Users believe they enabled extension support when nothing changes — a misleading settings control.

**Fix:** Either implement `.extensions` detection/execution (and OTP), or remove the toggle until implemented.

#### G16 · [observability] · Confirmed — Generation policy is thin; no strength feedback

**Where:** `client/src/lib/generate-password.ts`, `client/src/components/settings/GenerationTab.vue`

**QtPass evidence:** `src/passwordconfiguration.h:L22` charset presets + custom alphabet, `src/pass.cpp:L219` pwgen flags (secure/capitalize/numerals/symbols), `src/appsettings.h:L122-125`.

**pass-gui:** length/charset/memorable are configurable (good), but no pwgen integration, no "less random pronounceable" option, and no strength meter (QtPass also lacks a strength meter — `ROADMAP` does not list one; so this is parity, not a gap). The gap is the preset/custom-alphabet UI and pwgen compatibility with existing `PASSWORD_STORE_CHARACTER_SET` conventions.

**Fix:** Add charset presets + custom alphabet field and document mapping to pass's `PASSWORD_STORE_CHARACTER_SET`.

### Minor

#### G17 — No external-editor / file-manager escape hatch from onboarding config step beyond `Neu.openPath`

QtPass does not have one either (explicit non-gap). pass-gui's ConfigStep offers open-in-editor/file-manager (spec story 16). No gap; recorded for completeness.

#### G18 — No "hide other secrets"/field-name word suppression

QtPass `CHANGELOG.md:L113-131` hides fields whose names match secret words and supports `# secret:` template marks + hide-all. pass-gui has no such control. Minor because entries are single-secret by default.

#### G19 — No "open URL in browser" field button

QtPass `src/passworddisplaypanel.cpp:L194` opens `URL` fields externally. pass-gui shows `URL` as plain metadata.

#### G20 — No process-output console outside onboarding

Already in G12; listed here because QtPass exposes it for all commands, pass-gui only for binary installs. A spec-registered future item (View-menu).

#### G21 — No clear-on-quit / restore-previous clipboard

Part of G4; listed separately because QtPass implements both (`clipboardmanager.cpp:L87-105,L20-21`) and pass-gui neither.

#### G22 — No confirmation on folder deletion with linked folders

QtPass `src/mainwindow.h:L434` warns on link removal; pass-gui's `StoreDeleteDialog` is config-only and deletes from config (honest), but folder delete via `pass rm -rf` has a generic confirm only. Minor.

#### G23 — No account/folder coloring or greyed undecryptable folders

QtPass ROADMAP idea (`ROADMAP.md:L55-60`). pass-gui shows all folders uniformly.

#### G24 — No web-form filling / browser integration

QtPass ROADMAP idea; both apps lack it. Explicit non-gap — recorded so it is not mistaken for a regression.

#### G25 — No signed Windows/macOS releases, Flathub, CMake build

QtPass ROADMAP 2.x items. pass-gui ships unsigned installers via `mask release`. Context/observations, not pass-gui defects.

### Question / Observations

#### Q1 — Is Git intentionally out of scope forever?

`PRODUCT.md:23,27` calls Git a "future extension" and issue #21 excludes clone. QtPass treats Git as first-class. Answer determines whether G7 is a roadmap item or a positioning decision.

#### Q2 — Is the inert Extensions toggle a placeholder for a known upcoming feature?

`TODO.md:36` parks it. If so, hide it behind a feature flag until ready (G15).

#### Q3 — Is single-recipient `.gpg-id` authoring a deliberate V1 limitation?

`TODO.md:19` acknowledges it. G8's severity rises if shared stores are a target user story.

#### Q4 — Does `PRODUCT.md`'s "compare to QtPass" positioning imply feature parity is a goal?

If yes, G6/G8/G9/G10 should be ticketed; if no, document QtPass as the advanced alternative.

## Explicit non-gaps (QtPass also lacks / pass-gui matches or exceeds)

- Favorites/starred entries — absent in both.
- Edit-in-external-editor — absent in both (pass-gui ConfigStep opens config in editor, which is more).
- Password-strength meter — absent in both.
- In-app `git clone` — absent in both (QtPass docs tell users to clone externally).
- General pass-extension discovery — absent in both.
- Decrypted-folder table view — QtPass ROADMAP idea only.
- WebDAV — removed in QtPass 2.0 (`FAQ.md:L319-342`); pass-gui has none.
- Onboarding: pass-gui has a guided readiness/onboarding workflow with live command streaming and distro-specific install commands; QtPass's first-run wizard initializes store + optional Git but has no equivalent remediation model. **pass-gui is ahead here.**

## Roll-up

| Area                  | Critical | Important | Minor | Question |
| --------------------- | -------- | --------- | ----- | -------- |
| correctness/security  | 5        | 2         | 3     | 0        |
| features/capability   | 0        | 9         | 3     | 0        |
| UX/observability      | 0        | 0         | 2     | 0        |
| positioning/decisions | 0        | 0         | 0     | 4        |

**Coverage:** QtPass source (src/, tests/auto/, FAQ.md, CHANGELOG.md, ROADMAP.md, README.md) cataloged with file:line evidence by a dedicated research subagent; pass-gui capability surface verified by direct grep/read of `client/src` (capability keyword scan, settings tabs, parsers, entry services, clipboard, generation, store validation, sidebar/tree). Every gap above was cross-checked against pass-gui source; deferred items are labeled with `TODO.md`/issue #21 references. No claim rests solely on QtPass docs.
