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
  /** 本机「此电脑」里的合成入口（磁盘卡片、常用文件夹），没有对应的普通条目。 */
  localKind?: 'drive' | 'quick' | 'network'
  driveKind?: 'fixed' | 'removable' | 'network'
  total?: number
  free?: number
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
  /** 服务端返回的目录内容版本号（ETag），用于后台校验时命中 304。 */
  etag?: string
  /** 云盘请求失败时，安卓端仍返回「本机存储」入口（离线可用）。 */
  serverOffline?: boolean
}
