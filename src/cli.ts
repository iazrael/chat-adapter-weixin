#!/usr/bin/env node
import path from "node:path";
import os from "node:os";
import qrcode from "qrcode-terminal";
import { startWeixinLogin } from "./login.js";
import { saveLocalCredentials } from "./local-credentials.js";

interface CliOptions {
  save: boolean;
  stateDir: string;
  botType?: string;
  timeoutMs?: number;
  otherOwner: boolean;
  verifyPin: boolean;
  trustedApiOrigins: string[];
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ["help", "--help", "-h"].includes(command)) {
    printHelp();
    return;
  }
  if (command !== "login") throw new Error("Unknown command");
  const options = parseLoginArgs(args);
  if (!options.save)
    throw new Error("Select --save explicitly; credentials are never printed to logs or stdout");
  if (process.platform === "win32") throw new Error("Use a host credential store on Windows");
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new Error("Interactive terminal required; use library callbacks for hosts");
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  const qr = (content: string, label: string) => {
    process.stderr.write("\n" + label + "\n");
    qrcode.generate(content, { small: true }, (output) => process.stderr.write(output + "\n"));
  };
  try {
    const result = await startWeixinLogin({
      botType: options.botType,
      timeoutMs: options.timeoutMs,
      trustedApiOrigins: options.trustedApiOrigins,
      bindOwnerMode: options.otherOwner ? "other" : "self",
      verifyPin: options.verifyPin,
      signal: controller.signal,
      onQRCode: (content) => qr(content, "Scan this QR code with Weixin."),
      onRealNameQRCode: (content) =>
        qr(content, "Scan to complete the required real-name authorization."),
      onVerifyCode: async ({ retry, signal }) => {
        // Use a terminal input with echo disabled, and restore the mode on every exit.
        const terminal = process.stdin;
        const previous = terminal.isRaw;
        if (!terminal.isTTY) throw new Error("Interactive PIN entry required");
        terminal.setRawMode(true);
        process.stderr.write(
          retry ? "\nPIN did not match. Enter the new PIN: " : "\nEnter the PIN shown in Weixin: ",
        );
        try {
          return await new Promise<string>((resolve, reject) => {
            let digits = "";
            const cleanup = () => {
              terminal.removeListener("data", onData);
              signal.removeEventListener("abort", onAbort);
              terminal.pause();
            };
            const onAbort = () => {
              cleanup();
              reject(new Error("PIN input cancelled"));
            };
            const onData = (data: Buffer) => {
              for (const char of data.toString()) {
                if (char === "\u0003") {
                  controller.abort();
                  return;
                }
                if (char === "\r" || char === "\n") {
                  cleanup();
                  resolve(digits);
                  return;
                }
                if (char === "\u007f" || char === "\b") digits = digits.slice(0, -1);
                else if (/\d/.test(char) && digits.length < 16) digits += char;
              }
            };
            signal.addEventListener("abort", onAbort, { once: true });
            terminal.on("data", onData);
            terminal.resume();
            if (signal.aborted) onAbort();
          });
        } finally {
          terminal.setRawMode(previous);
          process.stderr.write("\n");
        }
      },
      saveCredentials: async (credentials, signal) => {
        signal.throwIfAborted();
        await saveLocalCredentials(options.stateDir, credentials, signal);
      },
    });
    process.stderr.write(
      "\nWeixin login succeeded. Credentials saved in the selected state directory.\n",
    );
    void result;
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}

function parseLoginArgs(args: string[]): CliOptions {
  const options: CliOptions = {
    save: false,
    stateDir: path.join(os.homedir(), ".chat-adapter-weixin"),
    otherOwner: false,
    verifyPin: false,
    trustedApiOrigins: [],
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--save") options.save = true;
    else if (arg === "--other-owner") options.otherOwner = true;
    else if (arg === "--verify-pin") options.verifyPin = true;
    else if (arg === "--state-dir") options.stateDir = value(args, ++i);
    else if (arg === "--bot-type") options.botType = value(args, ++i);
    else if (arg === "--timeout-ms") options.timeoutMs = Number(value(args, ++i));
    else if (arg === "--trusted-api-origin") options.trustedApiOrigins.push(value(args, ++i));
    else throw new Error("Unknown or unsafe option; run help");
  }
  return options;
}
function value(args: string[], i: number): string {
  if (!args[i] || args[i].startsWith("--")) throw new Error("Option requires a value");
  return args[i];
}
function printHelp(): void {
  process.stdout.write(
    "Usage: weixin-chat-adapter login --save [--state-dir DIR] [--other-owner] [--verify-pin] [--trusted-api-origin HTTPS_ORIGIN] [--timeout-ms MS]\nCredentials are saved locally, never printed. For an existing binding, use the existing private credential file.\n",
  );
}
main().catch((error) => {
  process.stderr.write((error instanceof Error ? error.message : "Weixin login failed") + "\n");
  process.exitCode = 1;
});
