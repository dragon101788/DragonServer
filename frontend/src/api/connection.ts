import { apiFetch, apiJson } from './http'

export interface ServerConnectionInfo {
  host: string
  domain: string
  public_scheme: string
  public_port: number
  http_port: number
  https_port: number
  supervisor_port: number
  http_url: string
  https_url: string
  public_url: string
  supervisor_url: string
  auto_client_url: string
  client_default_url: string
  effective_client_url: string
  config_exists: boolean
  config_writable: boolean
  changed?: boolean
}

export function getConnectionInfo(): Promise<ServerConnectionInfo> {
  return apiJson('/api/settings/connection')
}

export function getAdminConnectionInfo(): Promise<ServerConnectionInfo> {
  return apiJson('/api/admin/server/connection')
}

export function saveAdminConnectionInfo(payload: {
  client_default_url: string
}): Promise<ServerConnectionInfo> {
  return apiJson('/api/admin/server/connection', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export async function testCurrentConnection(): Promise<number> {
  const started = performance.now()
  await apiFetch('/api/version', { cache: 'no-store' }, { timeoutMs: 8000 })
  return Math.max(0, Math.round(performance.now() - started))
}
