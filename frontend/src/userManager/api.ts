import { apiFetch, apiJson } from '../api/http'

export interface AdminUserSummary {
  username: string
  nickname: string
  description: string
  role: string[]
  has_webdav: boolean
}

export interface WebdavVirtualConfig {
  path: string
  readonly: boolean
  limits: string[]
}

export interface WebdavConfig {
  path: string
  readonly: boolean
  disk_quota: string
  virtual_paths: Record<string, WebdavVirtualConfig>
}

export interface AdminUserDetail {
  profile: Record<string, unknown> & {
    username?: string
    nickname?: string
    description?: string
    role?: string[]
  }
  webdav: WebdavConfig | null
}

export interface PublicWebdavConfig {
  readonly: boolean
  disk_quota: string
  virtual_paths: Record<string, { readonly: boolean; limits: string[] }>
}

export function getAdminUsers(): Promise<{ users: AdminUserSummary[] }> {
  return apiJson('/api/admin/users')
}

export function createAdminUser(payload: {
  username: string
  password: string
  nickname?: string
  role?: string[]
  create_webdav?: boolean
}): Promise<AdminUserSummary> {
  return apiJson('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function getAdminUser(username: string): Promise<AdminUserDetail> {
  return apiJson(`/api/admin/users/${encodeURIComponent(username)}`)
}

export function saveAdminWebdav(
  username: string,
  config: WebdavConfig,
): Promise<{ webdav: WebdavConfig; warnings: string[] }> {
  return apiJson(`/api/admin/users/${encodeURIComponent(username)}/webdav`, {
    method: 'PUT',
    body: JSON.stringify(config),
  })
}

export function resetAdminPassword(username: string, newPassword: string): Promise<{ message: string }> {
  return apiJson(`/api/admin/users/${encodeURIComponent(username)}/password`, {
    method: 'POST',
    body: JSON.stringify({ new_password: newPassword }),
  })
}

export function updateUserProfile(
  username: string,
  profile: Record<string, unknown>,
): Promise<{ message: string }> {
  return apiJson('/api/update_profile', {
    method: 'POST',
    headers: { username },
    body: JSON.stringify(profile),
  })
}

export function getUserToken(username: string, days: number): Promise<{ access_token: string }> {
  return apiJson('/api/get-user-token', {
    method: 'POST',
    headers: { username },
    body: JSON.stringify({ expires: Math.max(1, days) * 24 * 60 }),
  })
}

export function deleteUser(username: string): Promise<{ message: string }> {
  return apiJson('/api/delete_user', {
    method: 'POST',
    body: JSON.stringify({ username }),
  })
}

export async function uploadAvatar(username: string, file: File): Promise<void> {
  const form = new FormData()
  form.append('avatar', file)
  await apiFetch('/api/upload_avatar', {
    method: 'POST',
    headers: { username },
    body: form,
  })
}

export function getMyWebdav(): Promise<{ webdav: PublicWebdavConfig | null }> {
  return apiJson('/api/my/webdav')
}

export function changeMyPassword(
  currentPassword: string,
  newPassword: string,
): Promise<{ message: string }> {
  return apiJson('/api/my/password', {
    method: 'POST',
    body: JSON.stringify({
      current_password: currentPassword,
      new_password: newPassword,
    }),
  })
}

export function parseQuota(value: string | undefined): { amount: number; unit: string } {
  const match = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*(KB|MB|GB|TB)$/i)
  if (!match) return { amount: 1, unit: 'GB' }
  return { amount: Number(match[1]), unit: match[2].toUpperCase() }
}

export function quotaString(amount: number, unit: string): string {
  return `${amount || 1}${unit || 'GB'}`
}
