import { Err, Ok, type Result } from "lib-result";
import { Logger } from "@/lib/logger";
import { Fs } from "./filesystem";

/**
 * Store repair — Remediation actions that rewrite a store's `.gpg-id`.
 *
 * All methods are static and return `Result` types; expected failures
 * are logged and returned as `Err`, never thrown.
 */
class StoreRepair {
  /**
   * Writes `${keyId}\n` as the store's `.gpg-id` — the create action for
   * a Store with no recipient list (`STORE_GPG_ID_MISSING`).
   */
  static async createGpgId(
    storePath: string,
    keyId: string
  ): Promise<Result<void>> {
    const gpgIdJoin = await Fs.join(storePath, ".gpg-id");
    if (gpgIdJoin.isError()) return Err(gpgIdJoin.error);

    const write = await Fs.writeFile(gpgIdJoin.ok, `${keyId}\n`);
    if (write.isError()) {
      await Logger.error(
        `StoreRepair.createGpgId: write failed for "${gpgIdJoin.ok}": ${write.error.message}`
      );
      return Err(write.error);
    }
    return Ok(undefined);
  }

  /**
   * Rewrites `.gpg-id` for an unknown Recipient: the new `keyId` is
   * written on line 1, and every original line is preserved — existing
   * `#` lines and blank lines stay as-is, any other non-blank line is
   * commented out so the previous Recipient survives as a comment
   * (no double-prefixing of already-commented lines).
   */
  static async replaceRecipient(
    storePath: string,
    keyId: string
  ): Promise<Result<void>> {
    const gpgIdJoin = await Fs.join(storePath, ".gpg-id");
    if (gpgIdJoin.isError()) return Err(gpgIdJoin.error);

    const read = await Fs.readFile(gpgIdJoin.ok);
    if (read.isError()) return Err(read.error);

    const preserved = read.ok.split("\n").map(line => {
      if (line.trim() === "" || line.startsWith("#")) return line;
      return `# ${line}`;
    });
    const content = `${keyId}\n${preserved.join("\n")}`;

    const write = await Fs.writeFile(gpgIdJoin.ok, content);
    if (write.isError()) {
      await Logger.error(
        `StoreRepair.replaceRecipient: write failed for "${gpgIdJoin.ok}": ${write.error.message}`
      );
      return Err(write.error);
    }
    return Ok(undefined);
  }
}

export { StoreRepair };
