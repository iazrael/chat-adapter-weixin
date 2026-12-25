import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { saveLocalCredentials } from "./local-credentials.js";
import crypto from "node:crypto";

const result = {
  accountId: "../../../../outside",
  token: "synthetic-test-token",
  baseUrl: "https://ilinkai.weixin.qq.com",
  userId: "owner",
};
describe.skipIf(process.platform === "win32")("explicit CLI credential storage", () => {
  it("atomically publishes private hashed filename and never overwrites", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-credentials-test-"));
    try {
      await saveLocalCredentials(root, result);
      const dir = path.join(root, "accounts");
      const names = await fs.readdir(dir);
      expect(names).toEqual([
        crypto.createHash("sha256").update(result.accountId).digest("hex") + ".json",
      ]);
      expect((await fs.stat(dir)).mode & 0o777).toBe(0o700);
      const file = path.join(dir, names[0]);
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      await expect(
        saveLocalCredentials(root, { ...result, token: "replacement" }),
      ).rejects.toThrow();
      expect(JSON.parse(await fs.readFile(file, "utf8")).token).toBe(result.token);
      expect(await fs.readdir(dir)).toEqual(names);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it("fails closed for symlink and cancelled writes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-credentials-test-"));
    try {
      const target = path.join(root, "target");
      await fs.mkdir(target, { mode: 0o700 });
      await fs.symlink(target, path.join(root, "accounts"));
      await expect(saveLocalCredentials(root, result)).rejects.toThrow();
      expect(await fs.readdir(target)).toEqual([]);
      const controller = new AbortController();
      controller.abort();
      await expect(saveLocalCredentials(root, result, controller.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
