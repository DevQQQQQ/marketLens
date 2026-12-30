// src/utils/encoding.ts

let gbkDecoderSupported: boolean | undefined = undefined;
let cachedGbkDecoder: TextDecoder | null = null;

/**
 * 健壮的原生 GBK 解码函数（0 外部依赖，三级自适应安全兜底）
 * 1. 优先使用 WHATWG 标准 TextDecoder("gbk") 解码（VS Code 桌面端与官方 Node.js 均为 Full-ICU 100% 原生支持）；
 * 2. 若宿主环境处于极端裁剪（如 small-icu / --with-intl=none）导致 TextDecoder("gbk") 构造抛出
 *    RangeError，自动降级为 UTF-8，且该降级是永久的（构造能力不会在进程内恢复）；
 * 3. 极端末梢容错：若 UTF-8 亦异常，通过单字节逐位映射（Latin-1）兜底，确保行情核心数字、逗号与波浪号等 ASCII 数据 100% 可解析。
 *
 * 输入类型守卫：非 Buffer/Uint8Array/ArrayBuffer（及 DataView 等 ArrayBufferView、
 * SharedArrayBuffer）输入直接抛 TypeError，且绝不因此把 gbkDecoderSupported 永久置 false——
 * 一次调用方的类型错误不能让整个进程此后所有 GBK 解码静默降级为 UTF-8 乱码。
 * 同理，decode 本身偶发失败也不永久禁用 GBK，仅当次走 UTF-8 兜底。
 */
export function decodeGbk(buffer: ArrayBuffer | Uint8Array): string {
  const input: unknown = buffer;
  const isDecodable =
    input instanceof ArrayBuffer ||
    ArrayBuffer.isView(input) ||
    (typeof SharedArrayBuffer !== "undefined" && input instanceof SharedArrayBuffer);
  if (!isDecodable) {
    throw new TypeError("decodeGbk: expected ArrayBuffer or Uint8Array input");
  }

  if (gbkDecoderSupported !== false) {
    if (!cachedGbkDecoder) {
      try {
        cachedGbkDecoder = new TextDecoder("gbk");
      } catch {
        // 仅构造失败（small-icu 等宿主裁剪）才永久降级
        gbkDecoderSupported = false;
        cachedGbkDecoder = null;
      }
    }
    if (cachedGbkDecoder) {
      try {
        const result = cachedGbkDecoder.decode(buffer);
        gbkDecoderSupported = true;
        return result;
      } catch {
        // 合法输入下 decode 失败不代表宿主不支持 GBK：不置位、不清缓存，当次走下方兜底
      }
    }
  }

  try {
    return new TextDecoder("utf-8").decode(buffer);
  } catch {
    const bytes =
      buffer instanceof Uint8Array
        ? buffer
        : ArrayBuffer.isView(buffer)
          ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
          : new Uint8Array(buffer);
    let str = "";
    for (let i = 0; i < bytes.length; i++) {
      str += String.fromCharCode(bytes[i]!);
    }
    return str;
  }
}
