import { encode } from "silk-wasm";
import { describe, it, expect, vi } from "vitest";
import { prepareVoiceAttachment, silkToWav } from "./silk.js";
import { references } from "./references.js";
import { resolvePartialQuote } from "./partial-quote.js";
describe("authorized local voice preparation", () => {
  it("decodes synthetic SILK into bounded mono WAV and rechecks access to hydrated bytes", async () => {
    const sample = Buffer.alloc(24000);
    for (let i = 0; i < sample.length / 2; i++)
      sample.writeInt16LE(Math.round(Math.sin(i * 0.05) * 800), i * 2);
    const { data } = await encode(sample, 24000);
    const controller = new AbortController(),
      fetchData = vi.fn(async () => Buffer.from(data));
    const a = await prepareVoiceAttachment(
      { type: "audio", mimeType: "audio/silk", name: "voice.silk", fetchData },
      controller.signal,
      async () => {},
    );
    expect(a.mimeType).toBe("audio/wav");
    const wav = Buffer.from(new Uint8Array(await a.fetchData!()));
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(24000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    expect(fetchData).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(a.fetchData!()).rejects.toThrow();
  });
  it("retains original SILK for malformed media and does not relabel MP3", async () => {
    const original = Buffer.from("bad");
    const voice = {
      type: "audio" as const,
      name: "voice.silk",
      mimeType: "audio/silk",
      fetchData: async () => original,
    };
    const a = await prepareVoiceAttachment(voice, new AbortController().signal, async () => {});
    expect(a.name).toBe("voice.silk");
    expect(await a.fetchData!()).toEqual(original);
    const mp3 = { ...voice, name: "voice.mp3", mimeType: "audio/mpeg" };
    expect(await prepareVoiceAttachment(mp3, new AbortController().signal, async () => {})).toBe(mp3);
    expect(await silkToWav(Buffer.alloc(1024 * 1024 + 1))).toBeNull();
  });
});
describe("protocol reference preview", () => {
  it("does not expose nested capabilities, parses 64-bit ids and bounded partial anchors", () => {
    const id = "18446744073709551615";
    const refs = references([
      {
        type: 1,
        text_item: { text: "reply" },
        ref_msg: {
          svr_id: id,
          title: "label",
          partial_text: { start: "x", startindex: 0, end: "y", endindex: 0, quotemd5: "" },
          message_item: {
            type: 4,
            file_item: {
              file_name: "../a.pdf",
              media: { full_url: "https://secret", aes_key: "abcsecret" },
            },
          },
        },
      },
    ]);
    expect(refs[0]?.sourceId).toBe(id);
    expect(refs[0]?.media?.name).toBe("a.pdf");
    expect(JSON.stringify(refs)).not.toContain("secret");
    expect(resolvePartialQuote("before xmiddley after", refs[0]!.partial!).resolved).toBe("xmiddley");
  });
});
