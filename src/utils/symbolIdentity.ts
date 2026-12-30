// src/utils/symbolIdentity.ts
// 标的身份归一化的唯一真相源（AGENTS.md §5.5）。
// 本模块不含任何配置读写、分组解析或展示逻辑，
// 改动只影响「两个代码是否同一标的」这一语义，爆炸半径远小于跨层公共出口。

export function isContractAddress(str: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(str) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(str);
}

/**
 * 校验两个股票/代币代码是否代表同一个标的。
 *
 * 完全复用 `normalizeSymbolKey` 这一唯一身份源，不再另立宽松匹配规则（§5.5）：
 * - A股：`sh600030` 与 `600030` 同键（裸码按代码段推断交易所），但 `sh000001` 与 `000001`
 *   不同键——裸码解析为 `sz000001`（平安银行），不会误命中上证指数；
 * - 港股：`hk06030` / `06030` / `hk6030` / `6030` 同键；
 * - 美股：`AAPL` / `usAAPL` / `us.AAPL` 同键，`BRK.A` 与 `BRK.B` 不同键；
 * - 币安/链上：`BTCUSDT` 与 `btcusdt` 同键，合约地址大小写不敏感。
 */
export function isSameSymbol(a?: string, b?: string): boolean {
  if (!a || !b) {
    return false;
  }
  const keyA = normalizeSymbolKey(a);
  const keyB = normalizeSymbolKey(b);
  return keyA !== "" && keyA === keyB;
}

/**
 * 标的身份的唯一真相源（§5.5）。
 *
 * 身份口径必须与入口解析完全一致，否则同一标的在不同环节会分裂成多个键：
 * - 港股：带 `hk` 前缀或裸 1~5 位数字一律归一为 `hk` + 去前导 0（`hk00700` / `00700` / `700` 同键）；
 * - A 股：带 `sh`/`sz`/`bj` 前缀原样保留；裸 6 位代码按 `normalizeAShareCode` 推断交易所，
 *   与添加自选、搜索、行情抓取共用同一出口。裸码**不是**通配符——`000001` 只能解析为
 *   `sz000001`（平安银行），绝不能与 `sh000001`（上证指数）判为同一标的；
 * - 美股与加密：剥离显式 `us` 前缀与分隔符，保留类股点号差异（`BRK.A` ≠ `BRK.B`）。
 *
 * `isSameSymbol` 是本函数的纯复用，不再另立一套宽松匹配规则。
 */
export function normalizeSymbolKey(sym?: string): string {
  if (!sym) return "";
  const s = sym.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return s;

  // SafeTrade 矿币/代币：与 SafeTradeService.normalizeSymbol 同口径，去除空白与非字母数字分隔符
  if (/^safetrade:/i.test(s)) {
    return "safetrade:" + s.slice(10).toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  const clean = s.toLowerCase().replace(/[\._\-\/]/g, "");

  // 1. 港股：hk 前缀或裸 1~5 位数字（A 股为 6 位，裸短数字只可能是港股）
  if (/^hk\d+$/.test(clean)) {
    return "hk" + (clean.slice(2).replace(/^0+/, "") || "0");
  }
  if (/^\d{1,5}$/.test(clean)) {
    return "hk" + (clean.replace(/^0+/, "") || "0");
  }
  if (clean === "hsi" || clean === "hkhsi") return "hkhsi";
  if (clean === "hstech" || clean === "hkhstech") return "hkhstech";

  // 2. A 股裸 6 位代码：与入口解析共用 normalizeAShareCode，避免裸码成为跨交易所通配符
  if (/^\d{6}$/.test(clean)) {
    return normalizeAShareCode(clean);
  }

  // 3. 如果是美股：去除显式分隔符前缀（如 us.aapl, us_aapl, us-aapl -> aapl, us.usb -> usb, us.brk.b -> brkb）
  if (/^us[\._\-]/i.test(s)) {
    return normalizeClassShareKey(s.replace(/^us[\._\-]/i, ""));
  }

  // 4. 腾讯美股前缀格式（区分大小写：小写 us + 大写字母，如 usAAPL -> aapl, usAMD -> amd, usNET -> net, usUSB -> usb, usBRK.B -> brkb）
  // 真实大写 ticker（如 USB, USM, USA）首字母为大写 U，不会被误剥离
  if (/^us[A-Z]/.test(s)) {
    return normalizeClassShareKey(s.slice(2));
  }
  if (/^[a-zA-Z]{1,5}[\.\-_/][a-zA-Z]{1,2}$/.test(s)) {
    return normalizeClassShareKey(s);
  }
  return clean;
}

/** 类股代码归一：分隔符统一为点号并保留，如 BRK-A / BRK.A → brk.a（≠ brka） */
function normalizeClassShareKey(raw: string): string {
  return raw.toLowerCase().replace(/[\-_\/]/g, ".").replace(/\.{2,}/g, ".");
}

/**
 * 集中统一剥离标的的市场/交易所前缀（如 sh/sz/bj/hk/us），用于弱规则模糊匹配
 */
export function stripMarketPrefix(sym: string): string {
  if (!sym) return "";
  return sym.toLowerCase().replace(/^(us|hk|sh|sz|bj)[\._\-\/]?/i, "");
}

/**
 * 嵌入 Webview 设置面板前端 JS 的标的归一化函数体源码
 * （单一真相源导出，Webview 沙箱直接注入消费，杜绝前后端正则分支漂移）
 */
export const NORMALIZE_SYMBOL_KEY_CLIENT_SCRIPT = `
function getSymbolKey(sym) {
  if (!sym) return '';
  var s = sym.trim();
  if (/^safetrade:/i.test(s)) return 'safetrade:' + s.slice(10).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return s.toLowerCase();
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return s;
  var clean = s.toLowerCase().replace(/[\\._\\-\\/]/g, '');
  if (/^hk\\d+$/.test(clean)) return 'hk' + (clean.slice(2).replace(/^0+/, '') || '0');
  if (/^\\d{1,5}$/.test(clean)) return 'hk' + (clean.replace(/^0+/, '') || '0');
  if (clean === 'hsi' || clean === 'hkhsi') return 'hkhsi';
  if (clean === 'hstech' || clean === 'hkhstech') return 'hkhstech';
  if (/^\\d{6}$/.test(clean)) return normalizeAShareCode(clean);
  if (/^us[\\._\\-]/i.test(s)) return s.replace(/^us[\\._\\-]/i, '').toLowerCase().replace(/[\\-_\\/]/g, '.');
  if (/^us[A-Z]/.test(s)) return s.slice(2).toLowerCase().replace(/[\\-_\\/]/g, '.');
  if (/^[a-zA-Z]{1,5}[\\.\\-_/][a-zA-Z]{1,2}$/.test(s)) return s.toLowerCase().replace(/[\\-_\\/]/g, '.');
  return clean;
}
function normalizeAShareCode(raw) {
  var code = String(raw || '').trim().toLowerCase();
  if (/^(sh|sz|bj)/.test(code)) return code;
  if (/^\\d{6}$/.test(code)) return inferAShareExchange(code) + code;
  if (/^[69]/.test(code)) return 'sh' + code;
  if (/^[03]/.test(code)) return 'sz' + code;
  if (/^[48]/.test(code)) return 'bj' + code;
  return 'sh' + code;
}
function inferAShareExchange(code) {
  var c = String(code || '').trim();
  if (!/^\\d{6}$/.test(c)) return 'sh';
  if (/^(43|83|87|88|92)/.test(c)) return 'bj';
  if (/^(110|111|113|118|122|019|018|010|020)/.test(c)) return 'sh';
  if (/^(100|112|123|127|128)/.test(c)) return 'sz';
  if (/^[569]/.test(c)) return 'sh';
  if (/^[0123]/.test(c)) return 'sz';
  return 'bj';
}
`.trim();

/** 腾讯美股报文可识别的交易所/板块后缀（小写匹配，含前导点） */
const US_EXCHANGE_SUFFIX_RE = /\.(?:oq|n|am|ps|otc|nyq|nys|ase|pcx)$/i;

/**
 * 剔除腾讯美股报文里的**交易所后缀**，保留类股后缀。
 *
 * 腾讯美股 CODE 字段形如 `AAPL.OQ`、`BRK.B.N`、`BF.B`：
 * - 末段是交易所/板块标识（OQ=纳斯达克、N=纽交所、AM=美交所、PS/OTC=场外），必须剥掉；
 * - 但类股（BRK.A / BRK.B / BF.B）的点号是**身份的一部分**，剥掉就会让
 *   BRK.A 与 BRK.B 归一为同一个 `brk`，造成自选、预警、别名键全面撞车（§5.5）。
 *
 * 因此只剥**最后一个**点段，且仅当该段命中已知交易所标识时才剥；
 * `BRK.B` 的末段是 `B`，不在白名单内，原样保留。
 */
export function stripUSExchangeSuffix(rawCode: string): string {
  const trimmed = rawCode.trim();
  if (!trimmed) {
    return "";
  }
  return trimmed.replace(US_EXCHANGE_SUFFIX_RE, "");
}

/**
 * 规范化美股抓取代码（Tencent 接口格式，如 "AMD" -> "usAMD", "usAMD" -> "usAMD", "us.IXIC" -> "usIXIC", "BRK.B" -> "usBRK.B"）
 */
export function normalizeUSCode(raw: string): string {
  const clean = raw.trim().replace(/^r_/, "");
  // 如果带显式 us 分隔符（如 us.AAPL, us_AAPL, us-AAPL, us.BRK.B）
  if (/^us[\._\-]/i.test(clean)) {
    const ticker = clean.replace(/^us[\._\-]/i, "").toUpperCase().replace(/[\-_/]/g, ".");
    return `us${ticker}`;
  }
  if (clean.startsWith(".")) {
    return `us${clean.slice(1).toUpperCase()}`;
  }
  // 如果已带腾讯格式前缀：小写 us 开头后紧跟大写字母（如 usAAPL, usAMD, usNET, usTSM, usARM, usB, usUSB, usBRK.B）
  if (/^us[A-Z]/.test(clean)) {
    const ticker = clean.slice(2).toUpperCase().replace(/[\-_/]/g, ".");
    return `us${ticker}`;
  }
  // 否则原生美股 ticker（如 AAPL, B, USB, USFD, BRK.B, BRK-B），类股连字符统一映射为点号
  const ticker = clean.toUpperCase().replace(/[\-_/]/g, ".");
  return `us${ticker}`;
}

/**
 * 依据 6 位 A 股代码推断所属交易所前缀（沪 sh / 深 sz / 北 bj）
 *
 * 采用「明确代码段优先 + 首位兜底」两级判定，供输入解析与行情抓取共用，确保两端规则绝对一致。
 * 修复此前「6/9→sh，0/3→sz，其余一律 bj」的粗暴推断所导致的严重误判：
 * - 5xxxxx（沪市基金/ETF，如 510300）曾被误判为 bj；
 * - 1xxxxx（深市债/基金，如 159915）曾被误判为 bj；
 * - 2xxxxx（深市 B 股，如 200011）曾被误判为 bj。
 * 上述标的加前缀后腾讯接口始终返回空，表现为永久「获取行情中…」。
 */
export function inferAShareExchange(code: string): "sh" | "sz" | "bj" {
  const c = String(code || "").trim();
  if (!/^\d{6}$/.test(c)) {
    return "sh";
  }

  // 1. 北交所 / 新三板：43 / 83 / 87 / 88 / 92 开头
  if (/^(43|83|87|88|92)/.test(c)) {
    return "bj";
  }

  // 2. 沪市债券与可转债：110/111/113/118 可转债，122 企业债，019/018/010/020 国债企债
  if (/^(110|111|113|118|122|019|018|010|020)/.test(c)) {
    return "sh";
  }

  // 3. 深市债券与可转债：123/127/128 可转债，100/112 债
  if (/^(100|112|123|127|128)/.test(c)) {
    return "sz";
  }

  // 4. 首位兜底 —— 沪市：5 基金/ETF/LOF、6 股票、9 B股
  if (/^[569]/.test(c)) {
    return "sh";
  }

  // 5. 首位兜底 —— 深市：0 股票、1 债/基金、2 B股、3 创业板
  if (/^[0123]/.test(c)) {
    return "sz";
  }

  // 6. 剩余未识别段位（4xxxxx 老三板等）归入北交所
  return "bj";
}

/**
 * 规范化 A 股代码：已带 sh/sz/bj 前缀则原样返回，否则按代码段补齐正确交易所前缀
 */
export function normalizeAShareCode(raw: string): string {
  const code = String(raw || "").trim().toLowerCase();
  if (/^(sh|sz|bj)/.test(code)) {
    return code;
  }
  if (/^\d{6}$/.test(code)) {
    return `${inferAShareExchange(code)}${code}`;
  }
  // 非标准 6 位代码保持既有兜底语义，避免影响历史自定义配置
  if (/^[69]/.test(code)) { return `sh${code}`; }
  if (/^[03]/.test(code)) { return `sz${code}`; }
  if (/^[48]/.test(code)) { return `bj${code}`; }
  return `sh${code}`;
}
