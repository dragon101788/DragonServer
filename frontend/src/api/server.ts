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

export interface AliyunRenewalSettings {
  acme_email: string
  renew_days: number
  key_type: string
  notify_on_success: boolean
  notify_on_failure: boolean
}

export interface AliyunDdnsRecord {
  rr: string
  type: string
  ttl: number
  line: string
}

export interface AliyunDdnsSettings {
  enabled: boolean
  records: AliyunDdnsRecord[]
  ip_providers: string[]
  http_timeout_sec: number
  notify_on_change: boolean
  notify_on_failure: boolean
  failure_notify_interval_sec: number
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
  renewal?: AliyunRenewalSettings
  ddns?: AliyunDdnsSettings
  changed?: boolean
}

export interface EmailSettings {
  enabled: boolean
  dry_run: boolean
  host: string
  port: number
  use_ssl: boolean
  use_starttls: boolean
  username: string
  password_configured: boolean
  from: string
  to: string[]
  subject_prefix: string
  log_lines: number
  send_analysis_followup: boolean
  env_override: boolean
  configured: boolean
  recipient_count: number
  error: string
  status_error?: string
}

export interface AlertAnalysisSettings {
  enabled: boolean
  model: string
  effort: string
  max_budget_usd: number
  timeout_sec: number
}

export interface AlertSettings {
  enabled: boolean
  ignore_services: string[]
  cooldown_sec: number
  max_alerts_per_hour: number
  log_lines: number
  log_max_bytes: number
  retention_days: number
  analysis: AlertAnalysisSettings
}

export interface EmailStatusPayload {
  email: EmailSettings
  alerts: AlertSettings
  config_exists: boolean
  config_writable: boolean
  config_error?: string | null
  changed?: boolean
}

export interface EmailSavePayload {
  enabled?: boolean
  dry_run?: boolean
  host?: string
  port?: number
  use_ssl?: boolean
  use_starttls?: boolean
  username?: string
  password?: string
  clear_password?: boolean
  from?: string
  to?: string[]
  subject_prefix?: string
  send_analysis_followup?: boolean
}

export interface EmailTestResult {
  sent: boolean
  dry_run: boolean
  error?: string | null
  path?: string
}

export interface AlertSavePayload {
  enabled?: boolean
  ignore_services?: string[]
  cooldown_sec?: number
  max_alerts_per_hour?: number
  log_lines?: number
  log_max_bytes?: number
  retention_days?: number
  send_analysis_followup?: boolean
  analysis?: Partial<AlertAnalysisSettings>
}

export interface SiteHostingSettings {
  enabled: boolean
  domain: string
  test_domains: string[]
  public_scheme: 'http' | 'https'
  public_port: number
  force_https: boolean
  default_source: string
  allow_root: boolean
  reserved_subdomains: string[]
  cache_asset_seconds: number
  max_slug_length: number
  root_redirect: string
  config_exists: boolean
  config_writable: boolean
  changed?: boolean
}

export type SiteHostingSavePayload = Partial<
  Omit<SiteHostingSettings, 'config_exists' | 'config_writable' | 'changed'>
>

export interface AiDefaultsSettings {
  model: string
  effort: string
  max_concurrent_turns: number
  approval_timeout_sec: number
  question_timeout_sec: number
  idle_timeout_min: number
  image_blocks: boolean
  bash_readonly_auto: boolean
  config_exists: boolean
  config_writable: boolean
  config_error?: string | null
  restart_required_fields: string[]
  changed?: boolean
}

export type AiDefaultsSavePayload = Partial<
  Omit<AiDefaultsSettings, 'config_exists' | 'config_writable' | 'config_error' | 'restart_required_fields' | 'changed'>
>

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
  acme_email?: string
  renew_days?: number
  key_type?: string
  notify_on_success?: boolean
  notify_on_failure?: boolean
  ddns?: {
    enabled?: boolean
    records?: AliyunDdnsRecord[]
    ip_providers?: string[]
    http_timeout_sec?: number
    notify_on_change?: boolean
    notify_on_failure?: boolean
    failure_notify_interval_sec?: number
  }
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

export function getEmailStatus(): Promise<EmailStatusPayload> {
  return apiJson('/api/admin/server/email')
}

export function saveEmail(payload: EmailSavePayload): Promise<EmailStatusPayload> {
  return apiJson('/api/admin/server/email', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function saveAlerts(payload: AlertSavePayload): Promise<EmailStatusPayload> {
  return apiJson('/api/admin/server/alerts', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function testEmail(payload: EmailSavePayload): Promise<EmailTestResult> {
  return apiJson('/api/admin/server/email/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export function getSiteHosting(): Promise<SiteHostingSettings> {
  return apiJson('/api/admin/server/site-hosting')
}

export function saveSiteHosting(payload: SiteHostingSavePayload): Promise<SiteHostingSettings> {
  return apiJson('/api/admin/server/site-hosting', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export function getAiDefaults(): Promise<AiDefaultsSettings> {
  return apiJson('/api/admin/server/ai')
}

export function saveAiDefaults(payload: AiDefaultsSavePayload): Promise<AiDefaultsSettings> {
  return apiJson('/api/admin/server/ai', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}
