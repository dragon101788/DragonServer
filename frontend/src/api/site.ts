import { apiJson } from './http'

export interface SiteConfig {
  username: string
  slug: string
  host: string
  url: string
  enabled: boolean
  source: string
  entry: string
  spa_fallback: boolean
  visibility: 'public' | 'password'
  has_password: boolean
  ready: boolean
  source_ok: boolean
  entry_ok: boolean
  reason: string
  updated_at: number
}

export interface SiteUpdate {
  enabled?: boolean
  source?: string
  entry?: string
  spa_fallback?: boolean
  visibility?: 'public' | 'password'
  password?: string
  clear_password?: boolean
  slug?: string
}

export const siteApi = {
  getMine: () => apiJson<SiteConfig>('/api/site/me'),
  updateMine: (body: SiteUpdate) =>
    apiJson<SiteConfig>('/api/site/me', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getAdmin: (username: string) =>
    apiJson<SiteConfig>(`/api/site/admin/${encodeURIComponent(username)}`),
  updateAdmin: (username: string, body: SiteUpdate) =>
    apiJson<SiteConfig>(`/api/site/admin/${encodeURIComponent(username)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
}
