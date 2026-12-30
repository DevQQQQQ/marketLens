// src/utils/array.ts

/**
 * 将数组按指定批次大小切片分块，用于大批量标的请求切片保护
 */
export function chunkArray<T>(arr: T[], size: number): T[][] {
  if (!arr || !arr.length || !Number.isFinite(size) || size <= 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}
