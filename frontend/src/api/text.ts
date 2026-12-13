import { apiJson } from './http'

export interface TextFileContent {
  path: string
  text: string
  encoding: string
  size: number
  mtime: number
}

export interface TextWriteResult {
  path: string
  size: number
  encoding: string
  mtime: number
}

export function readTextFile(path: string): Promise<TextFileContent> {
  const params = new URLSearchParams({ path })
  return apiJson<TextFileContent>(`/api/text/read?${params.toString()}`, {}, { timeoutMs: 30_000 })
}

/**
 * 按指定编码保存文本。
 * expectedMtime 用于发现「文件已被其他程序改过」；force 为用户确认后的覆盖。
 */
export function writeTextFile(
  path: string,
  text: string,
  encoding: string,
  expectedMtime?: number,
  force = false,
): Promise<TextWriteResult> {
  return apiJson<TextWriteResult>(
    '/api/text/write',
    {
      method: 'POST',
      body: JSON.stringify({
        path,
        text,
        encoding,
        expected_mtime: expectedMtime ?? null,
        force,
      }),
    },
    { timeoutMs: 60_000 },
  )
}
