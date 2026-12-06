/** v1 遗留结果容器（gzip(JSON {manifest, files:{name:base64}})，兼容旧消费方）。 */
import { gunzipSync, gzipSync } from 'node:zlib'

export function packContainer(
  report: Record<string, unknown>,
  files: Record<string, string>,
): Buffer {
  return gzipSync(Buffer.from(JSON.stringify({ manifest: report, files })))
}

export function unpackContainer(buf: Buffer): {
  manifest: Record<string, unknown>
  files: Record<string, string>
} {
  return JSON.parse(gunzipSync(buf).toString('utf8'))
}
