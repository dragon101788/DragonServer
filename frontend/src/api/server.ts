import { apiJson } from './http'

export interface SslCertInfo {
  not_after?: string
  days_left?: number
  domains?: string[]
  fingerprint?: string
}

export interface SslStatus {
  source?: string
  enabled?: boolean
  scheduled?: boolean
  configured?: boolean
  domains?: string[]
  cert?: SslCertInfo | null
  schedule_text?: string
  next_run?: string | number | null
  last_run?: string | number | null
  last_result?: string | null
  last_exit_code?: number | null
  last_message?: string | null
  last_success?: string | number | null
  job_running?: boolean
  error?: string | null
  supervisor_error?: string | null
}

export interface AliyunStatus {
  configured: boolean
  access_key_id: string
  secret_configured: boolean
  region_id: string
  domains: string[]
  config_exists: boolean
  config_writable: boolean
  env_override: boolean
  error?: string | null
  ssl?: SslStatus
  changed?: boolean
}

export interface DnsRecord {
  rr: string
  type: string
  value: string
  ttl?: number
  status?: string
}

export interface DnsRecordsResult {
  domain: string
  total: number
  records: DnsRecord[]
}

export interface AliyunTestResult {
  ok: boolean
  message: string
  domain?: string
  total?: number
  code?: string
}

export function getAliyunStatus(): Promise<AliyunStatus> {
  return apiJson('/api/admin/server/aliyun')
}

export function saveAliyun(payload: {
  access_key_id?: string
  secret_key?: string
  region_id?: string
}): Promise<AliyunStatus> {
  return apiJson('/api/admin/server/aliyun', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function testAliyun(payload: {
  access_key_id?: string
  secret_key?: string
}): Promise<AliyunTestResult> {
  return apiJson('/api/admin/server/aliyun/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function getDnsRecords(): Promise<DnsRecordsResult> {
  return apiJson('/api/admin/server/aliyun/dns-records')
}

export function checkSslRenewal(): Promise<{ started: boolean }> {
  return apiJson('/api/admin/server/ssl/check', { method: 'POST' })
}
