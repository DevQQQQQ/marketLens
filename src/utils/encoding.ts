// src/utils/encoding.ts

let gbkDecoderSupported: boolean | undefined = undefined;
let cachedGbkDecoder: TextDecoder | null = null;

/**
 * 健壮的原生 GBK 解码函数（0 外部依赖，三级自适应安全兜底）
 * 1. 优先使用 WHATWG 标准 TextDecoder("gbk") 解码（VS Code 桌面端与官方 Node.js 均为 Full-ICU 100% 原生支持）；
 * 2. 若宿主环境处于极端裁剪（如 small-icu / --with-intl=none）抛出 RangeError，自动降级为 UTF-8；
 * 3. 极端末梢容错：若 UTF-8 亦异常，通过单字节逐位映射（Latin-1）兜底，确保行情核心数字、逗号与波浪号等 ASCII 数据 100% 可解析。
 */
export function decodeGbk(buffer: ArrayBuffer | Uint8Array): string {
  if (gbkDecoderSupported !== false) {
    try {
      if (!cachedGbkDecoder) {
        cachedGbkDecoder = new TextDecoder("gbk");
      }
      const result = cachedGbkDecoder.decode(buffer);
      gbkDecoderSupported = true;
      return result;
    } catch {
      gbkDecoderSupported = false;
      cachedGbkDecoder = null;
    }
  }

  try {
    return new TextDecoder("utf-8").decode(buffer);
  } catch {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    let str = "";
    for (let i = 0; i < bytes.length; i++) {
      str += String.fromCharCode(bytes[i]!);
    }
    return str;
  }
}
