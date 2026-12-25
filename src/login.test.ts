import { describe, expect, it, vi } from "vitest";
import { startWeixinLogin } from "./login.js";

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200 });
}

describe("startWeixinLogin", () => {
  it("returns the redirected base URL when confirmed response omits baseurl", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("get_bot_qrcode")) {
        return json({ qrcode: "qr1", qrcode_img_content: "qr-url-1" });
      }
      if (url.startsWith("https://ilinkai.weixin.qq.com")) {
        return json({ status: "scaned_but_redirect", redirect_host: "regional.weixin.qq.com" });
      }
      return json({ status: "confirmed", bot_token: "tok", ilink_bot_id: "acc" });
    });

    await expect(
      startWeixinLogin({ fetchFn, trustedApiOrigins: ["https://regional.weixin.qq.com"] }),
    ).resolves.toEqual({
      accountId: "acc",
      token: "tok",
      baseUrl: "https://regional.weixin.qq.com",
      userId: undefined,
    });
  });

  it("resets polling to the default host after a redirected QR expires and refreshes", async () => {
    let defaultStatusCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("get_bot_qrcode")) {
        return json({ qrcode: `qr${defaultStatusCalls + 1}`, qrcode_img_content: "qr-url" });
      }
      if (url.startsWith("https://regional.weixin.qq.com")) {
        return json({ status: "expired" });
      }
      defaultStatusCalls += 1;
      if (defaultStatusCalls === 1) {
        return json({ status: "scaned_but_redirect", redirect_host: "regional.weixin.qq.com" });
      }
      return json({
        status: "confirmed",
        bot_token: "tok",
        ilink_bot_id: "acc",
        baseurl: "https://ilinkai.weixin.qq.com",
      });
    });

    await expect(
      startWeixinLogin({ fetchFn, trustedApiOrigins: ["https://regional.weixin.qq.com"] }),
    ).resolves.toMatchObject({
      accountId: "acc",
      baseUrl: "https://ilinkai.weixin.qq.com",
    });
    expect(defaultStatusCalls).toBe(2);
  });
});

describe("v3 authorization fixtures", () => {
  const confirmed = {
    status: "confirmed",
    bot_token: "token",
    ilink_bot_id: "acc",
    ilink_user_id: "owner",
  };
  it("uses POST bind QR and retries PIN with explicit operator input", async () => {
    const input = vi.fn().mockResolvedValueOnce("1234").mockResolvedValueOnce("5678");
    let count = 0;
    const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith("get_bot_qrcode")) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
          local_token_list: [],
          bot_spam_business_data: "eyJ2ZXJpZnlfcGluIjoxfQ==",
        });
        expect(init?.headers).not.toHaveProperty("Authorization");
        return json({ qrcode: "qr", qrcode_img_content: "content" });
      }
      count++;
      expect(parsed.searchParams.get("verify_code")).toBe(
        count === 1 ? null : count === 2 ? "1234" : "5678",
      );
      if (count <= 2) return json({ status: "need_verifycode" });
      return json(confirmed);
    });
    const saveCredentials = vi.fn();
    expect(
      await startWeixinLogin({ fetchFn, onVerifyCode: input, verifyPin: true, saveCredentials }),
    ).toMatchObject({ accountId: "acc", userId: "owner" });
    expect(input.mock.calls.map(([arg]) => arg.retry)).toEqual([false, true]);
    expect(saveCredentials).toHaveBeenCalledOnce();
  });
  it("halts on blocked PIN and missing operator callback", async () => {
    for (const status of ["verify_code_blocked", "need_verifycode"]) {
      const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
        String(url).includes("get_bot_qrcode")
          ? json({ qrcode: "qr", qrcode_img_content: "content" })
          : json({ status }),
      );
      await expect(startWeixinLogin({ fetchFn })).rejects.toMatchObject({
        code: status === "verify_code_blocked" ? "verify_blocked" : "verify_required",
      });
      expect(fetchFn).toHaveBeenCalledTimes(2);
    }
  });
  it("other owner obtains authorization ticket before bind QR", async () => {
    const ticket = "0123456789abcdef0123456789abcdef";
    const onRealNameQRCode = vi.fn();
    let queryCount = 0;
    const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const parsed = new URL(String(url));
      if (parsed.hostname === "weixin110.qq.com") {
        expect(init?.headers).toEqual({ Accept: "application/json" });
        expect(parsed.searchParams.has("verify_code")).toBe(false);
        if (parsed.searchParams.get("step") === "get_auth_url")
          return json({
            data: {
              bot_spam_ticket: ticket,
              auth_url: "liteapp://test/path",
              expire_time: String(Math.floor(Date.now() / 1000) + 480),
            },
          });
        expect(parsed.searchParams.get("bot_spam_ticket")).toBe(ticket);
        queryCount++;
        return json({ auth_status: 1 });
      }
      if (parsed.pathname.endsWith("get_bot_qrcode")) {
        expect(queryCount).toBe(1);
        expect(JSON.parse(String(init?.body))).toEqual({
          local_token_list: [],
          bot_spam_ticket: ticket,
        });
        return json({ qrcode: "qr", qrcode_img_content: "content" });
      }
      return json(confirmed);
    });
    await expect(
      startWeixinLogin({ fetchFn, bindOwnerMode: "other", onRealNameQRCode }),
    ).resolves.toMatchObject({ accountId: "acc" });
    expect(onRealNameQRCode).toHaveBeenCalledOnce();
  });
  it.each([2, 4])(
    "other-owner auth rejected or malformed status %s never requests bind QR",
    async (status) => {
      const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
        const parsed = new URL(String(url));
        expect(parsed.hostname).toBe("weixin110.qq.com");
        if (parsed.searchParams.get("step") === "get_auth_url")
          return json({
            bot_spam_ticket: "0123456789abcdef0123456789abcdef",
            auth_url: "liteapp://test/path",
            expire_time: Math.floor(Date.now() / 1000) + 480,
          });
        return json({ auth_status: status });
      });
      await expect(
        startWeixinLogin({ fetchFn, bindOwnerMode: "other", onRealNameQRCode: () => {} }),
      ).rejects.toThrow();
      expect(fetchFn).toHaveBeenCalledTimes(2);
    },
  );
  it("rejects malicious redirect and returned token endpoint", async () => {
    for (const status of [
      { status: "scaned_but_redirect", redirect_host: "evil.example" },
      { ...confirmed, baseurl: "https://127.0.0.1" },
    ]) {
      const saveCredentials = vi.fn();
      const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
        String(url).includes("get_bot_qrcode")
          ? json({ qrcode: "qr", qrcode_img_content: "content" })
          : json(status),
      );
      await expect(startWeixinLogin({ fetchFn, saveCredentials })).rejects.toThrow();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(saveCredentials).not.toHaveBeenCalled();
    }
  });
  it("reports already-bound without issuing or storing credentials", async () => {
    const saveCredentials = vi.fn();
    const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("get_bot_qrcode")
        ? json({ qrcode: "qr", qrcode_img_content: "content" })
        : json({ status: "binded_redirect" }),
    );
    await expect(startWeixinLogin({ fetchFn, saveCredentials })).rejects.toMatchObject({
      code: "already_bound",
    });
    expect(saveCredentials).not.toHaveBeenCalled();
  });
  it("cancels pending operator callback and stops polling", async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
      String(url).includes("get_bot_qrcode")
        ? json({ qrcode: "qr", qrcode_img_content: "content" })
        : json({ status: "need_verifycode" }),
    );
    const onVerifyCode = vi.fn(() => {
      controller.abort();
      return new Promise<string>(() => {});
    });
    await expect(
      startWeixinLogin({ fetchFn, signal: controller.signal, onVerifyCode }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

it("does not expose unknown status values or host credential-store failures", async () => {
  const onStatus = vi.fn();
  const malformed = vi.fn(async (url: RequestInfo | URL) =>
    String(url).includes("get_bot_qrcode")
      ? json({ qrcode: "qr", qrcode_img_content: "content" })
      : json({ status: "secret" }),
  );
  await expect(startWeixinLogin({ fetchFn: malformed, onStatus })).rejects.toMatchObject({
    code: "invalid_response",
  });
  expect(onStatus).not.toHaveBeenCalled();
  const valid = vi.fn(async (url: RequestInfo | URL) =>
    String(url).includes("get_bot_qrcode")
      ? json({ qrcode: "qr", qrcode_img_content: "content" })
      : json({ status: "confirmed", bot_token: "secret", ilink_bot_id: "acc" }),
  );
  await expect(
    startWeixinLogin({
      fetchFn: valid,
      saveCredentials: () => {
        throw new Error("secret");
      },
    }),
  ).rejects.toThrow(/^Host could not save Weixin credentials$/);
});

it("replaces an invalid real-name ticket at most once, never bypassing authorization", async () => {
  let issued = 0;
  const displayed = vi.fn();
  const fetchFn = vi.fn(async (url: RequestInfo | URL) => {
    const parsed = new URL(String(url));
    expect(parsed.hostname).toBe("weixin110.qq.com");
    if (parsed.searchParams.get("step") === "get_auth_url") {
      issued++;
      return json({
        bot_spam_ticket: String(issued).repeat(32),
        auth_url: "liteapp://test/path",
        expire_time: Math.floor(Date.now() / 1000) + 480,
      });
    }
    expect(parsed.searchParams.get("bot_spam_ticket")).toBe(String(issued).repeat(32));
    return json({ auth_status: 3 });
  });
  await expect(
    startWeixinLogin({ fetchFn, bindOwnerMode: "other", onRealNameQRCode: displayed }),
  ).rejects.toMatchObject({ code: "invalid_ticket" });
  expect(issued).toBe(2);
  expect(displayed).toHaveBeenCalledTimes(2);
  expect(fetchFn).toHaveBeenCalledTimes(4);
});

it("expires pending QR callbacks at the global deadline", async () => {
  const fetchFn = vi.fn(async () => json({ qrcode: "qr", qrcode_img_content: "content" }));
  await expect(
    startWeixinLogin({ fetchFn, timeoutMs: 20, onQRCode: () => new Promise<void>(() => {}) }),
  ).rejects.toMatchObject({ code: "timeout" });
  expect(fetchFn).toHaveBeenCalledOnce();
});
