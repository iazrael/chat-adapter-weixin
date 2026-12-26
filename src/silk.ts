import type { Attachment } from "chat";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
/** Default sample rate for Weixin voice messages. */
const SILK_SAMPLE_RATE = 24_000;

/** Wrap raw pcm_s16le bytes in a WAV container (mono, 16-bit little-endian). */
function pcmBytesToWav(pcm: Uint8Array, sampleRate: number): Buffer {
  const pcmBytes = pcm.byteLength;
  const totalSize = 44 + pcmBytes;
  const buf = Buffer.allocUnsafe(totalSize);
  let offset = 0;
  buf.write("RIFF", offset);
  offset += 4;
  buf.writeUInt32LE(totalSize - 8, offset);
  offset += 4;
  buf.write("WAVE", offset);
  offset += 4;
  buf.write("fmt ", offset);
  offset += 4;
  buf.writeUInt32LE(16, offset);
  offset += 4; // fmt chunk size
  buf.writeUInt16LE(1, offset);
  offset += 2; // PCM format
  buf.writeUInt16LE(1, offset);
  offset += 2; // mono
  buf.writeUInt32LE(sampleRate, offset);
  offset += 4;
  buf.writeUInt32LE(sampleRate * 2, offset);
  offset += 4; // byte rate (mono 16-bit)
  buf.writeUInt16LE(2, offset);
  offset += 2; // block align
  buf.writeUInt16LE(16, offset);
  offset += 2; // bits per sample
  buf.write("data", offset);
  offset += 4;
  buf.writeUInt32LE(pcmBytes, offset);
  offset += 4;
  Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).copy(buf, offset);
  return buf;
}

// The decoder only sees bounded local bytes; no URLs or credentials. A worker can
// be terminated even when a malformed stream blocks synchronous WASM execution.
const script = `
const {parentPort,workerData}=require("node:worker_threads");
(async()=>{
 const codec=require(workerData.module);
 if(!codec.isSilk(workerData.data))throw Error();
 const duration=codec.getDuration(workerData.data);
 if(!(duration>0 && duration<=120000))throw Error();
 const {data}=await codec.decode(workerData.data,24000);
 if(!data.length || data.length>5760000 || data.length%2)throw Error();
 parentPort.postMessage(data);
})().catch(()=>parentPort.postMessage(null));
`;
let decoding = false;
export async function silkToWav(bytes: Buffer, signal?: AbortSignal): Promise<Buffer | null> {
  signal?.throwIfAborted();
  if (decoding || !bytes.length || bytes.length > 1024 * 1024) return null;
  let module: string;
  try {
    module = createRequire(import.meta.url).resolve("silk-wasm");
  } catch {
    return null;
  }
  let w: Worker;
  try {
    w = new Worker(script, {
      eval: true,
      workerData: { module, data: bytes },
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
  } catch {
    return null;
  }
  decoding = true;
  try {
    const pcm = await new Promise<Uint8Array | null>((resolve) => {
      const done = (v: Uint8Array | null) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(v);
      };
      const timer = setTimeout(() => done(null), 5000);
      const abort = () => {
        done(null);
      };
      signal?.addEventListener("abort", abort, { once: true });
      w.once("message", done);
      w.once("error", () => done(null));
      w.once("exit", () => done(null));
      if (signal?.aborted) abort();
    });
    signal?.throwIfAborted();
    return pcm && pcm.byteLength <= 5760000 ? pcmBytesToWav(pcm, SILK_SAMPLE_RATE) : null;
  } finally {
    try {
      await w.terminate();
    } finally {
      decoding = false;
    }
  }
}

/** Labels the actual bytes, not the requested conversion. Original SILK is
 * retained when the optional decoder cannot produce valid PCM. The returned
 * closure is still bound to the same live account/session as the source. */
export async function prepareVoiceAttachment(
  attachment: Attachment,
  signal: AbortSignal,
  assertActive: () => Promise<void>,
): Promise<Attachment> {
  if (attachment.mimeType !== "audio/silk" || !attachment.fetchData) return attachment;
  await assertActive();
  const data = await attachment.fetchData();
  const original = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(new Uint8Array(data));
  const decoded = await silkToWav(original, signal);
  const bytes = decoded ?? original;
  await assertActive();
  return {
    ...attachment,
    name: decoded ? "voice.wav" : "voice.silk",
    mimeType: decoded ? "audio/wav" : "audio/silk",
    size: bytes.length,
    fetchData: async () => {
      signal.throwIfAborted();
      await assertActive();
      return Buffer.from(bytes);
    },
  };
}
