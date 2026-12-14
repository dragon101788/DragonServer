import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Empty,
  Input,
  Modal,
  Spin,
  Table,
  message,
  type TableColumnsType,
} from 'antd'
import {
  Archive,
  Download,
  File as FileIcon,
  Folder,
  Lock,
  Search,
} from 'lucide-react'
import {
  downloadBlob,
  listArchive,
  readArchiveMember,
  type ArchiveEntryInfo,
  type ArchiveListing,
} from '../../api/archive'
import { isApiError } from '../../api/http'
import type { Entry } from '../../api/types'
import {
  loadCachedArchiveListing,
  loadCachedArchiveMember,
  saveCachedArchiveListing,
  saveCachedArchiveMember,
} from '../../cache/archiveCache'
import { downloadEntry } from '../../cache/fileCache'
import i18n from '../../i18n'
import { formatBytes, formatDate } from '../../utils/format'
import { decodeBuffer, previewKindForName, type PreviewKind } from '../../utils/preview'

// 预览体积上限：再大就不要把整个文件读进内存，引导用户下载。
const PREVIEW_LIMIT_BYTES = 32 * 1024 * 1024
const MAX_MEMBER_BYTES = 128 * 1024 * 1024

const TEXT_KINDS: PreviewKind[] = ['text', 'markdown', 'csv', 'json', 'html']
const MEDIA_KINDS: PreviewKind[] = ['image', 'audio', 'video', 'pdf']

interface ArchivePreviewProps {
  entry: Entry
  password: string
  onPasswordChange: (value: string) => void
}

interface MemberState {
  record: ArchiveEntryInfo
  kind: PreviewKind
  loading: boolean
  needsPassword: boolean
  error: string | null
  url: string | null
  text: string | null
  encoding: string | null
}

function baseName(path: string): string {
  return path.split('/').pop() || path
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

export function ArchivePreview({ entry, password, onPasswordChange }: ArchivePreviewProps) {
  const [listing, setListing] = useState<ArchiveListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ message: string; needsPassword: boolean } | null>(null)
  const [passwordInput, setPasswordInput] = useState(password)
  const [reloadKey, setReloadKey] = useState(0)
  const [filter, setFilter] = useState('')

  const [member, setMember] = useState<MemberState | null>(null)
  const [memberPassword, setMemberPassword] = useState('')
  const memberUrlRef = useRef<string | null>(null)
  const memberAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    setLoading(true)
    setError(null)
    const useCache = !password && reloadKey === 0
    void (async () => {
      try {
        if (useCache) {
          const cached = await loadCachedArchiveListing(entry)
          if (cancelled) return
          if (cached) {
            setListing(cached)
            setError(null)
            setLoading(false)
            return
          }
        }
        const data = await listArchive(entry.path, password || undefined, controller.signal)
        if (cancelled) return
        setListing(data)
        setError(null)
        if (!password) void saveCachedArchiveListing(entry, data)
      } catch (loadError: unknown) {
        if (cancelled) return
        setListing(null)
        if (isAbortError(loadError)) {
          setError({
            message: i18n.t('加载超时，无法读取压缩包内容，请下载到本地查看'),
            needsPassword: false,
          })
          return
        }
        const needsPassword = isApiError(loadError) && loadError.status === 401
        const raw = errorText(loadError)
        // 浏览器网络错误对用户没有信息量，只保留后端给出的具体原因。
        const generic = /failed to fetch|networkerror|load failed/i.test(raw)
        const detail = needsPassword || generic ? '' : `（${raw}）`
        setError({
          message: needsPassword
            ? i18n.t('压缩包已加密，请输入密码')
            : `${i18n.t('无法加载压缩包内容，请下载到本地查看')}${detail}`,
          needsPassword,
        })
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [entry, password, reloadKey])

  // 组件卸载时释放包内预览的 object URL 和中止请求。
  useEffect(() => {
    return () => {
      memberAbortRef.current?.abort()
      if (memberUrlRef.current) URL.revokeObjectURL(memberUrlRef.current)
    }
  }, [])

  const filtered = useMemo(() => {
    const query = filter.trim().toLowerCase()
    const entries = listing?.entries ?? []
    const matched = query
      ? entries.filter((item) => item.name.toLowerCase().includes(query))
      : entries
    return [...matched].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  }, [listing, filter])

  const applyPassword = () => {
    const next = passwordInput.trim()
    onPasswordChange(next)
    if (next === password) setReloadKey((value) => value + 1)
  }

  const closeMember = () => {
    memberAbortRef.current?.abort()
    memberAbortRef.current = null
    if (memberUrlRef.current) {
      URL.revokeObjectURL(memberUrlRef.current)
      memberUrlRef.current = null
    }
    setMember(null)
    setMemberPassword('')
  }

  const openMember = async (record: ArchiveEntryInfo, overridePassword?: string) => {
    if (record.is_dir) return
    const kind = previewKindForName(record.name)
    const state: MemberState = {
      record,
      kind,
      loading: false,
      needsPassword: false,
      error: null,
      url: null,
      text: null,
      encoding: null,
    }
    if (kind === 'none') {
      setMember({ ...state, error: i18n.t('该文件类型暂不支持预览，请下载后查看') })
      return
    }
    if (record.size > PREVIEW_LIMIT_BYTES) {
      setMember({ ...state, error: i18n.t('文件较大，请下载后查看') })
      return
    }

    closeMember()
    const nextPassword = overridePassword ?? password
    setMemberPassword(nextPassword)
    setMember({ ...state, loading: true })

    const controller = new AbortController()
    memberAbortRef.current = controller
    try {
      const canUseCache = nextPassword.length === 0
      let blob: Blob | null = null
      if (canUseCache) {
        blob = await loadCachedArchiveMember(entry, record.name)
        if (controller.signal.aborted) return
      }
      if (!blob) {
        const result = await readArchiveMember(
          entry.path,
          record.name,
          nextPassword || undefined,
          controller.signal,
        )
        if (controller.signal.aborted) return
        blob = result.blob
        if (canUseCache) void saveCachedArchiveMember(entry, record.name, blob)
      }
      // 在成员弹窗里输对密码后，同步给整个预览，后续下载/解压直接复用。
      if (overridePassword && overridePassword !== password) {
        setPasswordInput(overridePassword)
        onPasswordChange(overridePassword)
      }
      if (MEDIA_KINDS.includes(kind)) {
        const url = URL.createObjectURL(blob)
        memberUrlRef.current = url
        setMember((current) => (current ? { ...current, loading: false, url } : current))
        return
      }
      if (TEXT_KINDS.includes(kind)) {
        const decoded = decodeBuffer(await blob.arrayBuffer())
        setMember((current) =>
          current
            ? { ...current, loading: false, text: decoded.text, encoding: decoded.encoding }
            : current,
        )
        return
      }
      setMember((current) =>
        current
          ? { ...current, loading: false, error: i18n.t('该文件类型暂不支持预览，请下载后查看') }
          : current,
      )
    } catch (readError: unknown) {
      if (controller.signal.aborted) return
      const needsPassword = isApiError(readError) && readError.status === 401
      setMember((current) =>
        current
          ? {
              ...current,
              loading: false,
              needsPassword,
              error: needsPassword
                ? i18n.t('该文件已加密，请输入压缩包密码')
                : errorText(readError),
            }
          : current,
      )
    }
  }

  const downloadMember = async (record: ArchiveEntryInfo) => {
    if (record.is_dir) return
    if (record.size > MAX_MEMBER_BYTES) {
      message.warning(i18n.t('文件较大，请先解压后再下载'))
      return
    }
    const key = 'dragon-archive-member'
    message.loading({ content: i18n.t('正在读取文件…'), key, duration: 0 })
    try {
      let blob: Blob | null = null
      if (!password) {
        blob = await loadCachedArchiveMember(entry, record.name)
      }
      if (!blob) {
        const result = await readArchiveMember(entry.path, record.name, password || undefined)
        blob = result.blob
        if (!password) void saveCachedArchiveMember(entry, record.name, blob)
      }
      downloadBlob(blob, baseName(record.name))
      message.success({
        content: i18n.t('已开始下载「{{name}}」', { name: baseName(record.name) }),
        key,
      })
    } catch (downloadError: unknown) {
      message.error({
        content: isApiError(downloadError) && downloadError.status === 401
          ? i18n.t('压缩包已加密，请先输入密码')
          : errorText(downloadError),
        key,
      })
    }
  }

  const columns: TableColumnsType<ArchiveEntryInfo> = [
    {
      title: i18n.t('名称'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
      render: (name: string, record) => (
        <span className="dragon-archive-name">
          {record.is_dir ? <Folder size={14} /> : <FileIcon size={14} />}
          <span className="dragon-archive-name-text">{name}</span>
          {record.encrypted && <Lock size={12} className="dragon-archive-lock" />}
        </span>
      ),
    },
    {
      title: i18n.t('大小'),
      dataIndex: 'size',
      key: 'size',
      width: 96,
      align: 'right',
      render: (size: number, record) => (record.is_dir ? '—' : formatBytes(size)),
    },
    {
      title: i18n.t('修改时间'),
      dataIndex: 'modified',
      key: 'modified',
      width: 176,
      responsive: ['md'],
      render: (value: string) => formatDate(value),
    },
    {
      title: '',
      key: 'actions',
      width: 48,
      render: (_, record) =>
        record.is_dir ? null : (
          <Button
            type="text"
            size="small"
            aria-label={i18n.t('下载')}
            icon={<Download size={14} />}
            onClick={(event) => {
              event.stopPropagation()
              void downloadMember(record)
            }}
          />
        ),
    },
  ]

  const renderMemberBody = () => {
    if (!member) return null
    if (member.loading) {
      return (
        <div className="dragon-archive-member-loading">
          <Spin size="large" />
        </div>
      )
    }
    if (member.needsPassword) {
      return (
        <div className="dragon-archive-member-password">
          <Input.Password
            value={memberPassword}
            onChange={(event) => setMemberPassword(event.target.value)}
            placeholder={i18n.t('压缩包密码')}
            onPressEnter={() => void openMember(member.record, memberPassword.trim())}
          />
          <Button
            type="primary"
            onClick={() => void openMember(member.record, memberPassword.trim())}
          >
            {i18n.t('读取')}
          </Button>
        </div>
      )
    }
    if (member.error) {
      return (
        <div className="dragon-archive-member-loading">
          <Empty description={member.error} />
        </div>
      )
    }
    if (member.url) {
      if (member.kind === 'image') {
        return <img className="dragon-archive-image" src={member.url} alt={baseName(member.record.name)} />
      }
      if (member.kind === 'audio') {
        return <audio className="dragon-archive-audio" src={member.url} controls />
      }
      if (member.kind === 'video') {
        return <video className="dragon-archive-video" src={member.url} controls />
      }
      return <iframe className="dragon-archive-pdf" src={member.url} title={member.record.name} />
    }
    if (member.text !== null) {
      return (
        <div className="dragon-archive-text-wrap">
          <div className="dragon-archive-text-hint">
            {member.encoding ? i18n.t('编码：{{encoding}}', { encoding: member.encoding }) : ''}
          </div>
          <pre className="dragon-archive-text">{member.text}</pre>
        </div>
      )
    }
    return null
  }

  if (loading) {
    return (
      <div className="dragon-archive-view">
        <div className="dragon-archive-state">
          <Spin size="large" />
          <span>{i18n.t('正在读取压缩包…')}</span>
        </div>
      </div>
    )
  }

  if (error || !listing) {
    return (
      <div className="dragon-archive-view">
        <div className="dragon-archive-state">
          <Empty description={error?.message ?? i18n.t('无法加载压缩包内容，请下载到本地查看')} />
          <div className="dragon-archive-state-actions">
            <Button onClick={() => setReloadKey((value) => value + 1)}>{i18n.t('重试')}</Button>
            <Button
              type="primary"
              icon={<Download size={15} />}
              onClick={() => void downloadEntry(entry)}
            >
              {i18n.t('下载压缩包')}
            </Button>
          </div>
          {error?.needsPassword && (
            <div className="dragon-archive-password-row">
              <Input.Password
                value={passwordInput}
                placeholder={i18n.t('压缩包密码')}
                onChange={(event) => setPasswordInput(event.target.value)}
                onPressEnter={applyPassword}
                onBlur={() => {
                  if (passwordInput.trim() !== password) applyPassword()
                }}
              />
              <Button onClick={applyPassword}>{i18n.t('读取')}</Button>
            </div>
          )}
        </div>
      </div>
    )
  }

  const showPassword = listing.encrypted

  return (
    <div className="dragon-archive-view">
      <div className="dragon-archive-toolbar">
        <Archive size={16} />
        <span className="dragon-archive-summary">
          {i18n.t('{{count}} 个文件 · 解压后 {{size}}', {
            count: listing.file_count,
            size: formatBytes(listing.total_bytes),
          })}
        </span>
        {listing.truncated && (
          <span className="dragon-archive-hint">
            {i18n.t('仅显示前 {{count}} 项', { count: listing.entries.length })}
          </span>
        )}
        {Boolean(listing.skipped) && (
          <span className="dragon-archive-hint">
            {i18n.t('已跳过 {{count}} 个非法条目', { count: listing.skipped })}
          </span>
        )}
        <span className="dragon-archive-spacer" />
        <Input
          allowClear
          size="small"
          prefix={<Search size={14} />}
          className="dragon-archive-filter"
          placeholder={i18n.t('过滤文件')}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        {showPassword && (
          <Input.Password
            size="small"
            className="dragon-archive-password"
            placeholder={i18n.t('压缩包密码（需要时填写）')}
            value={passwordInput}
            onChange={(event) => setPasswordInput(event.target.value)}
            onPressEnter={applyPassword}
            onBlur={() => {
              if (passwordInput.trim() !== password) applyPassword()
            }}
          />
        )}
      </div>

      {listing.truncated && (
        <Alert
          type="warning"
          showIcon
          className="dragon-archive-alert"
          message={i18n.t('条目过多，仅显示前 {{count}} 项', { count: listing.entries.length })}
        />
      )}

      <div className="dragon-archive-table">
        <Table<ArchiveEntryInfo>
          size="small"
          rowKey={(record) => `${record.name}-${record.is_dir ? 'd' : 'f'}`}
          columns={columns}
          dataSource={filtered}
          pagination={
            filtered.length > 100
              ? { pageSize: 100, showSizeChanger: false, size: 'small' }
              : false
          }
          onRow={(record) => ({
            onClick: () => {
              void openMember(record)
            },
            style: { cursor: record.is_dir ? 'default' : 'pointer' },
          })}
          locale={{
            emptyText: (
              <Empty
                description={
                  listing.file_count + listing.dir_count === 0
                    ? i18n.t('压缩包是空的')
                    : i18n.t('没有匹配的文件')
                }
              />
            ),
          }}
        />
      </div>

      <Modal
        open={member !== null}
        title={member?.record.name}
        width="min(920px, 92vw)"
        destroyOnHidden
        onCancel={closeMember}
        className="dragon-archive-member-modal"
        footer={
          <div className="dragon-archive-member-footer">
            <Button onClick={closeMember}>{i18n.t('关闭')}</Button>
            <Button
              type="primary"
              icon={<Download size={15} />}
              disabled={!member || member.record.size > MAX_MEMBER_BYTES}
              onClick={() => {
                if (member) void downloadMember(member.record)
              }}
            >
              {i18n.t('下载')}
            </Button>
          </div>
        }
      >
        <div className="dragon-archive-member-body">{renderMemberBody()}</div>
      </Modal>
    </div>
  )
}
