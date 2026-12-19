import { apiJson } from './http'
import type { AccessEntry } from '../p2p/protocol'

export interface P2PShare {
  id: string
  device_id?: string
  label: string
  path: string
  access?: 'readonly' | 'readwrite'
  created_at?: number
}

export interface P2PDevice {
  id: string
  username: string
  name: string
  platform: 'desktop' | 'android' | 'web' | 'other' | string
  allow_remote: boolean
  created_at?: number
  last_seen?: number
  online: boolean
  shares?: P2PShare[]
  is_own?: boolean
  access?: AccessEntry[]
}

export interface P2PGrant {
  id: string
  device_id: string
  grantee: string
  share_id: string
  share_label?: string
  prefix: string
  access: 'readonly' | 'readwrite'
  created_by?: string
  created_at?: number
}

export interface P2PAuditEvent {
  id: number
  ts: number
  device_id: string
  share_id: string
  actor_username: string
  actor_device: string
  action: string
  path: string
  result: string
}

export interface P2PConfig {
  stun_port: number
  stun_servers: { urls: string[] }[]
  relay: boolean
  chunk_bytes: number
  max_frame_bytes: number
  max_upload_bytes: number
}

export function fetchP2PConfig(): Promise<P2PConfig> {
  return apiJson<P2PConfig>('/api/p2p/config')
}

export function listP2PDevices(): Promise<{ devices: P2PDevice[] }> {
  return apiJson<{ devices: P2PDevice[] }>('/api/p2p/devices')
}

export function listP2PPeers(): Promise<{ devices: P2PDevice[] }> {
  return apiJson<{ devices: P2PDevice[] }>('/api/p2p/peers')
}

export function updateP2PDevice(
  deviceId: string,
  patch: { name?: string; allow_remote?: boolean },
): Promise<P2PDevice> {
  return apiJson<P2PDevice>(`/api/p2p/devices/${encodeURIComponent(deviceId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  })
}

export function deleteP2PDevice(deviceId: string): Promise<{ ok: boolean }> {
  return apiJson<{ ok: boolean }>(`/api/p2p/devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
  })
}

export function cleanupP2PDevices(): Promise<{ ok: boolean; removed: number }> {
  return apiJson<{ ok: boolean; removed: number }>('/api/p2p/devices/cleanup', {
    method: 'POST',
    body: JSON.stringify({}),
  })
}

export function listP2PGrants(deviceId: string): Promise<{ grants: P2PGrant[] }> {
  return apiJson<{ grants: P2PGrant[] }>(
    `/api/p2p/devices/${encodeURIComponent(deviceId)}/grants`,
  )
}

export function createP2PGrant(
  deviceId: string,
  payload: { grantee: string; share_id: string; prefix?: string; access: 'readonly' | 'readwrite' },
): Promise<{ grant: P2PGrant }> {
  return apiJson<{ grant: P2PGrant }>(
    `/api/p2p/devices/${encodeURIComponent(deviceId)}/grants`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  )
}

export function deleteP2PGrant(grantId: string): Promise<{ ok: boolean }> {
  return apiJson<{ ok: boolean }>(`/api/p2p/grants/${encodeURIComponent(grantId)}`, {
    method: 'DELETE',
  })
}

export function listP2PAudit(
  deviceId?: string,
  limit = 50,
): Promise<{ events: P2PAuditEvent[] }> {
  const params = new URLSearchParams({ limit: String(limit) })
  if (deviceId) params.set('device_id', deviceId)
  return apiJson<{ events: P2PAuditEvent[] }>(`/api/p2p/audit?${params.toString()}`)
}
