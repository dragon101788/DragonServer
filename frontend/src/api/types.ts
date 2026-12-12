export type EntryType = 'directory' | 'file'

export type Capability = 'download' | 'upload' | 'delete' | 'shared'

export interface Entry {
  path: string
  name: string
  type: EntryType
  readonly: boolean
  contentType: string
  size: number
  created: string
  modified: string
  limits: Capability[]
}

export interface Quota {
  used: number
  available: number
  total: number
}

export interface DirectoryListing {
  entries: Entry[]
  self: Entry | null
  quota: Quota | null
  /** 云盘请求失败时，安卓端仍返回「本机存储」入口（离线可用）。 */
  serverOffline?: boolean
}
