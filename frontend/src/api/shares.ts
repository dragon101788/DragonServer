import { apiJson } from './http'

export interface SharePermissions {
  preview: boolean
  download: boolean
  bundle: boolean
}

export type ShareStatus = 'active' | 'expired' | 'disabled' | 'missing'

export type ShareViewMode = 'photos' | 'grid' | 'list' | 'theater'

export interface ShareRecord {
  id: string
  kind: 'file' | 'dir'
  view_mode: ShareViewMode
  title: string
  path: string
  permissions: SharePermissions
  expires_at: number | null
  enabled: boolean
  status: ShareStatus
  created_at: number
  updated_at: number
  visits: number
  downloads: number
  last_access_at: number | null
  url: string | null
}

export interface CreateShareInput {
  path: string
  title?: string
  expires_at: number | null
  permissions: SharePermissions
  view_mode?: ShareViewMode
}

export function listShares(): Promise<{ shares: ShareRecord[] }> {
  return apiJson<{ shares: ShareRecord[] }>('/api/shares')
}

export function createShare(input: CreateShareInput): Promise<ShareRecord> {
  return apiJson<ShareRecord>('/api/shares', {
    method: 'POST',
    body: JSON.stringify({
      path: input.path,
      title: input.title,
      expires_at: input.expires_at,
      allow_preview: input.permissions.preview,
      allow_download: input.permissions.download,
      allow_bundle: input.permissions.bundle,
      view_mode: input.view_mode,
    }),
  })
}

export function updateShare(
  id: string,
  updates: Partial<{
    title: string
    expires_at: number | null
    allow_preview: boolean
    allow_download: boolean
    allow_bundle: boolean
    view_mode: ShareViewMode
    enabled: boolean
  }>,
): Promise<ShareRecord> {
  return apiJson<ShareRecord>(`/api/shares/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(updates),
  })
}

export function resetShareLink(id: string): Promise<ShareRecord> {
  return apiJson<ShareRecord>(`/api/shares/${encodeURIComponent(id)}/reset-link`, {
    method: 'POST',
  })
}

export function deleteShare(id: string): Promise<{ deleted: string }> {
  return apiJson<{ deleted: string }>(`/api/shares/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}
