import type { Attachment, FileUpload } from "chat";

const MAX_INPUT=16*1024*1024, MAX_PIXELS=16_000_000, MAX_OUTPUT=8*1024*1024;
type ImageMime = "image/png"|"image/jpeg"|"image/webp";
export type ImagePreprocessor = (input: Readonly<{bytes:Buffer;mimeType:ImageMime;signal:AbortSignal}>)=>Promise<Buffer>;

// Only inspect bounded container headers, never decode image pixels in the adapter.
function dimensions(b:Buffer,mime:ImageMime):[number,number] | null {
  if(mime==="image/png"){
    if(b.length<33 || !b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || b.readUInt32BE(8)!==13 || b.toString("ascii",12,16)!=="IHDR") return null;
    return [b.readUInt32BE(16),b.readUInt32BE(20)];
  }
  if(mime==="image/webp"){
    if(b.length<30 || b.toString("ascii",0,4)!=="RIFF" || b.toString("ascii",8,12)!=="WEBP" || b.readUInt32LE(4)!==b.length-8) return null;
    const code=b.toString("ascii",12,16), len=b.readUInt32LE(16);
    if(len>b.length-20)return null;
    if(code==="VP8X" && len===10 && !(b[20]&2)) return [1+b.readUIntLE(24,3),1+b.readUIntLE(27,3)];
    if(code==="VP8 " && len>=10 && b.subarray(23,26).equals(Buffer.from([0x9d,1,0x2a]))) return [b.readUInt16LE(26)&0x3fff,b.readUInt16LE(28)&0x3fff];
    if(code==="VP8L" && len>=5 && b[20]===0x2f){const v=b.readUInt32LE(21);return [1+(v&0x3fff),1+((v>>>14)&0x3fff)];}
    return null;
  }
  if(b.length<4 || b[0]!==0xff || b[1]!==0xd8)return null;
  let i=2;
  while(i+4<=b.length){
    if(b[i++]!==0xff)return null;
    while(i<b.length && b[i]===0xff)i++;
    if(i+3>b.length)return null;
    const tag=b[i++];
    if(tag===0xda || tag===0xd9)return null;
    const len=b.readUInt16BE(i);
    if(len<2 || i+len>b.length)return null;
    if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(tag) && len>=8) return [b.readUInt16BE(i+5),b.readUInt16BE(i+3)];
    i+=len;
  }
  return null;
}
function verify(bytes:Buffer,mimeType:ImageMime){
  const size=dimensions(bytes,mimeType);
  if(!size || size[0]<1 || size[1]<1 || size[0]>8192 || size[1]>8192 || size[0]*size[1]>MAX_PIXELS)throw new Error("Invalid or oversized image header");
  // Preserve animated PNGs as-is by refusing conversion; same for VP8X animations above.
  if(mimeType==="image/png"){
    for(let at=8; at+12<=bytes.length;){
      const len=bytes.readUInt32BE(at);
      if(len>bytes.length-at-12)throw new Error("Invalid image chunk");
      const tag=bytes.toString("ascii",at+4,at+8);
      if(tag==="acTL")throw new Error("Animated image preprocessing is unsupported");
      if(tag==="IEND")return;
      at+=12+len;
    }
    throw new Error("Incomplete PNG container");
  }
}
const active=new WeakSet<ImagePreprocessor>();
/** Trusted local host plugin, with abort/time/byte bounds. A non-cooperative plugin
 * remains occupied until it actually returns; no subsequent calls queue behind it.
 * Hosts must use a worker or subprocess themselves to bound their own CPU work. */
export async function preprocessImage(file:FileUpload|Attachment,processor:ImagePreprocessor,signal?:AbortSignal):Promise<Buffer|undefined>{
  const mime=file.mimeType;
  if(mime!=="image/png"&&mime!=="image/jpeg"&&mime!=="image/webp")return undefined;
  const data=file.data;
  const size=data instanceof Blob?data.size:Buffer.isBuffer(data)||data instanceof ArrayBuffer?data.byteLength:0;
  if(!size||size>MAX_INPUT)throw new Error("Image input outside local limit");
  const bytes=Buffer.isBuffer(data)?Buffer.from(data):data instanceof Blob?Buffer.from(await data.arrayBuffer()):Buffer.from(new Uint8Array(data as ArrayBuffer));
  verify(bytes,mime);
  if(active.has(processor))throw new Error("Image preprocessor busy");
  const boundedSignal=AbortSignal.any([AbortSignal.timeout(5000),...(signal?[signal]:[])]);
  boundedSignal.throwIfAborted();
  active.add(processor);
  let abort:()=>void=()=>{};
  const operation=Promise.resolve().then(()=>processor({bytes,mimeType:mime,signal:boundedSignal})).finally(()=>active.delete(processor));
  try{
    const output=await Promise.race([operation,new Promise<never>((_,reject)=>{
      abort=()=>reject(new Error("Image preprocessing cancelled or timed out"));
      boundedSignal.addEventListener("abort",abort,{once:true});
      if(boundedSignal.aborted)abort();
    })]);
    if(!Buffer.isBuffer(output)||!output.length||output.length>MAX_OUTPUT)throw new Error("Image output outside local limit");
    verify(output,mime);
    return Buffer.from(output);
  }catch{throw new Error("Image preprocessing did not complete; no message submitted");}
  finally{boundedSignal.removeEventListener("abort",abort);}
}
