import { Err, Ok, type Result } from "lib-result";
import { CommandFailedError } from "@/lib/errors";
import { parsePassShowOutput } from "@/lib/parse-pass-show";
import { walkStore } from "@/lib/store-walker";
import type {
  EntryDetail,
  EntryTree,
  MutationInput,
  MutationResult,
} from "@/types/entries";
import { Fs } from "./filesystem";
import { Pass } from "./pass";

/** Why an entry operation failed, derived from `pass` stderr content. */
type EntriesFailureKind =
  | "not-found"
  | "exists"
  | "parse"
  | "failed"
  | "invalid-destination";
/**
 * Shared base for entry operation errors. `kind` preserves the
 * stderr-derived distinction (missing entry vs parse failure vs generic
 * failure) so callers can tailor messages; `path` is the entry path.
 */
class EntriesOpError extends Error {
  public path: string;
  public kind: EntriesFailureKind;

  constructor(
    path: string,
    kind: EntriesFailureKind,
    message: string,
    cause?: Error
  ) {
    super(message, cause ? { cause } : undefined);
    this.path = path;
    this.kind = kind;
  }
}

/**
 * Error thrown by entry read operations (`list`, `show`).
 */
class EntriesReadError extends EntriesOpError {}

/**
 * Error thrown by entry mutation operations (`insert`, `generate`,
 * `remove`, `copy`, `move`, `edit`). Distinct type so call sites can
 * match on the operation family.
 */
class EntriesWriteError extends EntriesOpError {}
/**
 * Maps a `pass.exec()` error to an `EntriesReadError` for read operations.
 * Pass exits with code 1 for "entry not found"; stderr content disambiguates.
 */
function mapReadError(
  err: CommandFailedError | Error,
  path: string
): EntriesReadError {
  if (
    err instanceof CommandFailedError &&
    err.stdErr.includes("is not in the password store")
  ) {
    return new EntriesReadError(
      path,
      "not-found",
      `Entry not found: ${err.stdErr}`,
      err
    );
  }
  return new EntriesReadError(path, "failed", err.message, err);
}

/**
 * Maps a `pass.exec()` error to an `EntriesWriteError` for mutations.
 * Pass exits with code 1 for "entry not found" and code 255 for general
 * failures; stderr content disambiguates further.
 */
function mapWriteError(
  err: CommandFailedError | Error,
  path: string
): EntriesWriteError {
  if (err instanceof CommandFailedError) {
    if (err.stdErr.includes("is not in the password store")) {
      return new EntriesWriteError(
        path,
        "not-found",
        `Entry not found: ${err.stdErr}`,
        err
      );
    }
    if (err.stdErr.includes("already exists")) {
      return new EntriesWriteError(
        path,
        "exists",
        `Entry already exists: ${path}`,
        err
      );
    }
  }
  return new EntriesWriteError(path, "failed", err.message, err);
}

/**
 * True when `path` is strictly inside `dir` (segment-boundary aware:
 * `"a2"` is NOT inside `"a"`, but `"a/b"` is).
 */
function isInside(path: string, dir: string): boolean {
  return path.startsWith(`${dir}/`);
}

/**
 * No-clobber pre-check for `copy`/`move` destinations. `pass` runs
 * without a tty, so its own `-i` guard degrades to `-f`
 * (`cmd_copy_move` in pass.sh) and `pass mv`/`cp` would silently
 * overwrite an existing entry — or, for a directory destination,
 * move the source inside it. The destination is therefore taken
 * when either form exists on disk: the entry file (`<new>.gpg`) or
 * the bare path (`<new>`, a directory or stray file), and the
 * operation fails with `kind: "exists"` before `Pass.exec` runs.
 */
async function assertDestinationAbsent(
  newPath: string
): Promise<Result<true, EntriesWriteError>> {
  const storePath = Pass.storePath;
  if (!storePath) {
    return Err(
      new EntriesWriteError(newPath, "failed", "No active store configured")
    );
  }

  for (const candidate of [`${newPath}.gpg`, newPath]) {
    const joined = await Fs.join(storePath, candidate);
    if (joined.isError()) {
      return Err(
        new EntriesWriteError(
          newPath,
          "failed",
          `Failed to resolve destination: ${joined.error.message}`,
          joined.error
        )
      );
    }
    const exists = await Fs.exists(joined.ok);
    if (exists.isError()) {
      return Err(
        new EntriesWriteError(
          newPath,
          "failed",
          `Failed to check destination: ${exists.error.message}`,
          exists.error
        )
      );
    }
    if (exists.ok) {
      return Err(
        new EntriesWriteError(
          newPath,
          "exists",
          `Entry already exists: ${newPath}`
        )
      );
    }
  }

  return Ok(true);
}

/**
 * Service for password entry CRUD operations.
 * All methods delegate to `pass.exec()` which sets `PASSWORD_STORE_DIR`
 * and `GNUPGHOME` automatically. Returns `Result` types — never throws.
 */
class Entries {
  /**
   * Lists all entries in the password store as a nested tree.
   * Uses `walkStore()` which reads the filesystem directly — no `pass ls` parsing.
   */
  static async list(): Promise<Result<EntryTree, EntriesReadError>> {
    const storePath = Pass.storePath;
    if (!storePath) {
      return Err(
        new EntriesReadError("", "failed", "No active store configured")
      );
    }

    const tree = await walkStore(storePath);
    if (tree.isError()) {
      return Err(
        new EntriesReadError("", "failed", tree.error.message, tree.error)
      );
    }
    return Ok(tree.ok);
  }

  /**
   * Shows the contents of a password entry.
   * Runs `pass show <path>` and parses the output into structured fields.
   */
  static async show(
    path: string
  ): Promise<Result<EntryDetail, EntriesReadError>> {
    const result = await Pass.exec(["show", path]);
    if (result.isError()) {
      return Err(mapReadError(result.error, path));
    }

    const parsed = parsePassShowOutput(result.ok.stdOut, path);
    if (parsed.isError()) {
      return Err(new EntriesReadError(path, "parse", parsed.error.message));
    }

    return Ok(parsed.ok);
  }

  /**
   * Creates a new password entry. Fails with `kind: "exists"` on the
   * `EntriesWriteError` if the entry already exists (unless `force: true`).
   */
  static async insert(
    input: MutationInput
  ): Promise<Result<MutationResult, EntriesWriteError>> {
    const args = ["insert"];
    if (input.force) args.push("-f");
    args.push("-m", input.path);

    const result = await Pass.exec(args, { stdIn: input.content });
    if (result.isError()) {
      return Err(mapWriteError(result.error, input.path));
    }

    return Ok({ success: true, path: input.path });
  }

  /**
   * Removes a password entry from the store.
   * Uses `pass rm -rf` to handle both files and directories.
   */
  static async remove(
    path: string
  ): Promise<Result<MutationResult, EntriesWriteError>> {
    const result = await Pass.exec(["rm", "-rf", path]);
    if (result.isError()) {
      return Err(mapWriteError(result.error, path));
    }

    return Ok({ success: true, path });
  }

  /**
   * Copies a password entry from one path to another.
   * Both oldPath and newPath are store-relative.
   *
   * Delegates to `pass cp` so the secret never round-trips through app
   * memory and directory copies work. Because pass runs without a tty,
   * its own `-i` guard degrades to `-f` (see cmd_copy_move in pass.sh),
   * so clobber protection is enforced here via an explicit existence
   * pre-check — same no-clobber contract as `insert`. Both the entry
   * file (`<new>.gpg`) and the bare destination (`<new>`, e.g. an
   * existing directory) are probed, so a directory copy cannot merge
   * into or overwrite an existing directory either.
   */
  static async copy(
    oldPath: string,
    newPath: string
  ): Promise<Result<MutationResult, EntriesWriteError>> {
    if (newPath === oldPath || isInside(newPath, oldPath)) {
      return Err(
        new EntriesWriteError(
          oldPath,
          "invalid-destination",
          `Destination "${newPath}" is inside or equal to source "${oldPath}"`
        )
      );
    }

    const destCheck = await assertDestinationAbsent(newPath);
    if (destCheck.isError()) {
      return Err(destCheck.error);
    }

    const result = await Pass.exec(["cp", oldPath, newPath]);
    if (result.isError()) {
      return Err(mapWriteError(result.error, newPath));
    }

    return Ok({ success: true, path: newPath, oldPath });
  }

  /**
   * Moves or renames a password entry.
   * Both oldPath and newPath are store-relative.
   *
   * Same no-clobber contract as `copy`: because pass runs without a
   * tty, its `-i` guard degrades to `-f`, so an explicit existence
   * pre-check (see `assertDestinationAbsent`) rejects destinations
   * that already exist — as an entry file or as a directory — before
   * `pass mv` can overwrite or nest into them.
   */
  static async move(
    oldPath: string,
    newPath: string
  ): Promise<Result<MutationResult, EntriesWriteError>> {
    if (newPath === oldPath || isInside(newPath, oldPath)) {
      return Err(
        new EntriesWriteError(
          oldPath,
          "invalid-destination",
          `Destination "${newPath}" is inside or equal to source "${oldPath}"`
        )
      );
    }

    const destCheck = await assertDestinationAbsent(newPath);
    if (destCheck.isError()) {
      return Err(destCheck.error);
    }

    const result = await Pass.exec(["mv", oldPath, newPath]);
    if (result.isError()) {
      return Err(mapWriteError(result.error, newPath));
    }

    return Ok({ success: true, path: newPath, oldPath });
  }

  /**
   * Edits an existing entry by verifying it exists, then reinserting.
   */
  static async edit(
    path: string,
    content: string
  ): Promise<Result<MutationResult, EntriesReadError | EntriesWriteError>> {
    const exists = await Entries.show(path);
    if (exists.isError()) return Err(exists.error);

    const result = await Entries.insert({ path, content, force: true });
    if (result.isError()) return Err(result.error);

    return Ok({ success: true, path });
  }
}

export { Entries, EntriesReadError, EntriesWriteError };
