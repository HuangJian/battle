/** HTTP 响应原语（W4 前先抽出来给 async route 测试用；行为与入口逐字节一致）。 */

/** Buffer → BodyInit 的零拷贝视图（Node Buffer 的 ArrayBufferLike 泛型过不了 TS）。 */
export function bodyView(buf: Buffer): BodyInit {
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength)
}

export function jsonResponse(
  obj: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/** 二进制结果容器（`/v1/task` 命中缓存 / `/v1/result` 取包共用）。 */
export function binaryResponse(buf: Buffer): Response {
  return new Response(bodyView(buf), {
    headers: { 'Content-Type': 'application/octet-stream' },
  })
}
