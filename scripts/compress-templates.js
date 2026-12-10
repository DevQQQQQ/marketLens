// scripts/compress-templates.js
// 构建期压缩 Webview 模板字符串的缩进空白。
//
// esbuild 不会压缩字符串字面量内部，而 src/ui/*Html.ts 的 HTML/CSS/JS 全部位于模板字符串里，
// 缩进会原样进入 dist/extension.js。这里只做一件事：剔除模板「文本段」中位于行首的缩进。
//
// 四条硬约束：
// 1. 不触碰 ${...} 插值表达式内部的任何字符——那是真实 TS 代码，不是字符串内容。
// 2. 只在「渲染后确实位于行首」的位置剥离。插值之后的文本段起点处于行中间，
//    那里是 `style-src ${cspSource} 'unsafe-inline'` 这种有语义的空格，删掉会破坏 CSP 与文案。
// 3. 不删除任何注释。模板内的 JS 字符串若出现 `/*` 或 `<!--` 字面量，正则删注释会静默吃掉代码。
// 4. 不合并行、不删空行。保留换行可确保内联 <script> 的自动分号插入行为与源码完全一致。

const fs = require("fs");

const TEMPLATE_FILE_RE = /[\\/]src[\\/]ui[\\/][A-Za-z0-9_]*Html\.ts$/;

/**
 * 扫描源码，返回模板字符串「文本段」区间 [start, end, isFirst]。
 * isFirst 表示该段紧跟开引号，是模板内容的第一个字符；其余文本段都从插值表达式之后续接。
 */
function scanTemplate(src) {
  const textRanges = [];
  const stack = [{ type: "code", brace: 0 }];
  const tplStarts = [];
  let segStart = -1;
  let segIsFirst = false;
  let i = 0;

  while (i < src.length) {
    const top = stack[stack.length - 1];
    const c = src[i];

    if (top.type === "template") {
      if (c === "\\") { i += 2; continue; }
      if (c === "`") {
        if (segStart >= 0) textRanges.push([segStart, i, segIsFirst]);
        segStart = -1;
        tplStarts.pop();
        stack.pop();
        i++;
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        if (segStart >= 0) textRanges.push([segStart, i, segIsFirst]);
        segStart = -1;
        stack.push({ type: "code", brace: 0 });
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (c === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i);
      i = nl === -1 ? src.length : nl;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === "`") {
      tplStarts.push(i + 1);
      segStart = i + 1;
      segIsFirst = true;
      stack.push({ type: "template" });
      i++;
      continue;
    }
    if (c === "{") { top.brace++; i++; continue; }
    if (c === "}") {
      if (top.brace === 0 && stack.length > 1) {
        stack.pop();
        segStart = i + 1;
        segIsFirst = false;
        i++;
        continue;
      }
      top.brace--;
      i++;
      continue;
    }
    i++;
  }

  return textRanges;
}

/** 剔除模板文本段中位于行首的缩进；插值表达式与行中间的内容原样保留 */
function stripTemplateIndent(src) {
  const textRanges = scanTemplate(src);
  if (textRanges.length === 0) return src;

  // 扫描器一旦误判（例如把正则里的反引号当成模板定界），区间可能乱序或重叠。
  // 宁可构建失败，也不要静默产出被截断或重复的 HTML。
  for (let k = 1; k < textRanges.length; k++) {
    if (textRanges[k][0] < textRanges[k - 1][1]) {
      throw new Error("[compress-templates] 模板区间乱序或重叠，已中止构建");
    }
  }

  let out = "";
  let cursor = 0;

  for (const [start, end, isFirst] of textRanges) {
    out += src.slice(cursor, start);
    const segment = src.slice(start, end);

    let pos = 0;
    while (pos < segment.length) {
      const nl = segment.indexOf("\n", pos);
      const lineEnd = nl === -1 ? segment.length : nl;
      // pos > 0 说明上一个字符是本段内的换行，渲染后确实位于行首；
      // pos === 0 时只有紧跟开引号的首段才算行首，插值后续接的段处于行中间。
      const atLineStart = pos > 0 || isFirst;
      const line = segment.slice(pos, lineEnd);
      out += atLineStart ? line.replace(/^[ \t]+/, "") : line;

      if (nl === -1) break;
      out += "\n";
      pos = nl + 1;
    }

    cursor = end;
  }

  out += src.slice(cursor);

  // 本变换只允许删除 [ \t]。剔除全部空格与制表符后必须与原文逐字符相同，
  // 这条不变式能兜住任何「多删/少删/改写」的扫描器缺陷。
  if (out.replace(/[ \t]/g, "") !== src.replace(/[ \t]/g, "")) {
    throw new Error("[compress-templates] 变换结果与原文的空白外内容不一致，已中止构建");
  }

  return out;
}

/** esbuild 插件：仅对 src/ui/*Html.ts 生效 */
const compressTemplatesPlugin = {
  name: "compress-webview-templates",
  setup(build) {
    build.onLoad({ filter: TEMPLATE_FILE_RE }, (args) => {
      const source = fs.readFileSync(args.path, "utf8");
      return { contents: stripTemplateIndent(source), loader: "ts" };
    });
  },
};

module.exports = { compressTemplatesPlugin, stripTemplateIndent, scanTemplate };
