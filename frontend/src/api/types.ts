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
}
