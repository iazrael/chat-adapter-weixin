import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import type { WeixinLoginResult } from "./types.js";

/** Local development only: on Windows, use the host's secret store callbacks. */
export async function saveLocalCredentials(
  stateDir: string,
  result: WeixinLoginResult,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform === "win32")
    throw new Error(
      "CLI credential storage requires POSIX permissions; use a host credential store",
    );
  const dir = path.resolve(stateDir, "accounts");
  signal?.throwIfAborted();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Credential directory must be owned and private (0700), with no symlink");
  const name = crypto.createHash("sha256").update(result.accountId).digest("hex");
  const file = path.join(dir, name + ".json");
  const staged = path.join(dir, "." + crypto.randomUUID() + ".tmp");
  const handle = await fs.open(staged, "wx", 0o600);
  try {
    try {
      await handle.writeFile(
        JSON.stringify({ ...result, savedAt: new Date().toISOString() }, null, 2) + "\n",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    // Atomic exclusive publish; never overwrite or follow the existing target.
    await fs.link(staged, file);
  } finally {
    await fs.unlink(staged).catch(() => {});
  }
}
