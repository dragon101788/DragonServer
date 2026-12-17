import { useEffect, useRef, useState } from 'react'
import {
  App as AntdApp,
  Button,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  type TableProps,
} from 'antd'
import { Download, RefreshCw, Search, Settings2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  downloadDiskLogCsv,
  fetchDiskLogMeta,
  fetchDiskLogs,
  saveDiskLogConfig,
  type DiskLogConfig,
  type DiskLogEntry,
  type DiskLogFilters,
  type DiskLogLevel,
  type DiskLogMeta,
} from '../../api/diskLog'

const PAGE_SIZE = 50
const DAY_SECONDS = 86400
const LEVELS: DiskLogLevel[] = ['critical', 'high', 'medium', 'low']

type RangePreset = 'today' | '7d' | '30d' | 'custom'

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

function toLocalInput(seconds: number): string {
  const date = new Date(seconds * 1000)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function parseLocalInput(value: string): number | null {
  if (!value) return null
  const time = new Date(value).getTime()
  if (!Number.isFinite(time)) return null
  return Math.floor(time / 1000)
}

function resolveRange(
  preset: RangePreset,
  customFrom: string,
  customTo: string,
): { from: number; to: number } | null {
  const now = Math.floor(Date.now() / 1000)
  if (preset === 'today') {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    return { from: Math.floor(start.getTime() / 1000), to: now }
  }
  if (preset === '7d') return { from: now - 7 * DAY_SECONDS, to: now }
  if (preset === '30d') return { from: now - 30 * DAY_SECONDS, to: now }
  const from = parseLocalInput(customFrom)
  const to = parseLocalInput(customTo)
  if (from === null || to === null || to <= from) return null
  return { from, to }
}

function formatTime(ts: number): string {
  const date = new Date(ts * 1000)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function formatSize(size: number | null): string {
  if (size === null || size === undefined) return '—'
  if (size < 1024) return `${size} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = size / 1024
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`
}

export default function DiskLogPanel({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const { message } = AntdApp.useApp()
  const [meta, setMeta] = useState<DiskLogMeta | null>(null)
  const [config, setConfig] = useState<DiskLogConfig | null>(null)

  const now = Math.floor(Date.now() / 1000)
  const [preset, setPreset] = useState<RangePreset>('7d')
  const [customFrom, setCustomFrom] = useState(() => toLocalInput(now - 7 * DAY_SECONDS))
  const [customTo, setCustomTo] = useState(() => toLocalInput(now))
  const [username, setUsername] = useState<string | undefined>(undefined)
  const [level, setLevel] = useState<string | undefined>(undefined)
  const [action, setAction] = useState<string | undefined>(undefined)
  const [result, setResult] = useState<string | undefined>(undefined)
  const [keyword, setKeyword] = useState('')
  const [debouncedKeyword, setDebouncedKeyword] = useState('')

  const [items, setItems] = useState<DiskLogEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [exporting, setExporting] = useState(false)
  const cursorRef = useRef<string | null>(null)
  const seqRef = useRef(0)

  const [settingsOpen, setSettingsOpen] = useState(false)
  const [draftRetention, setDraftRetention] = useState<Record<DiskLogLevel, number>>({
    critical: 365,
    high: 180,
    medium: 90,
    low: 30,
  })
  const [draftDownloads, setDraftDownloads] = useState(true)
  const [savingSettings, setSavingSettings] = useState(false)

  const range = resolveRange(preset, customFrom, customTo)
  const rangeInvalid = range === null

  useEffect(() => {
    if (!active) return
    let cancelled = false
    fetchDiskLogMeta()
      .then((data) => {
        if (cancelled) return
        setMeta(data)
        setConfig(data.config)
      })
      .catch((error) => {
        if (!cancelled) {
          message.error(error instanceof Error ? error.message : t('读取日志设置失败'))
        }
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedKeyword(keyword), 300)
    return () => window.clearTimeout(timer)
  }, [keyword])

  const currentFilters = (): DiskLogFilters | null => {
    const currentRange = resolveRange(preset, customFrom, customTo)
    if (!currentRange) return null
    return {
      ...currentRange,
      username: username || undefined,
      level: level || undefined,
      action: action || undefined,
      result: result || undefined,
      keyword: debouncedKeyword.trim() || undefined,
    }
  }

  const loadPage = async (reset: boolean) => {
    const filters = currentFilters()
    if (!filters) {
      if (reset) {
        seqRef.current += 1
        setItems([])
        setHasMore(false)
        setLoading(false)
        setLoadingMore(false)
        cursorRef.current = null
      }
      return
    }
    const seq = ++seqRef.current
    if (reset) setLoading(true)
    else setLoadingMore(true)
    try {
      const page = await fetchDiskLogs(filters, reset ? undefined : cursorRef.current, PAGE_SIZE)
      if (seq !== seqRef.current) return
      setItems((previous) => (reset ? page.items : [...previous, ...page.items]))
      cursorRef.current = page.next_cursor
      setHasMore(page.has_more)
    } catch (error) {
      if (seq === seqRef.current) {
        message.error(error instanceof Error ? error.message : t('读取磁盘操作日志失败'))
      }
    } finally {
      if (seq === seqRef.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }

  useEffect(() => {
    if (!active) return
    const timer = window.setTimeout(() => {
      void loadPage(true)
    }, 250)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, preset, customFrom, customTo, username, level, action, result, debouncedKeyword])

  const exportCsv = async () => {
    const filters = currentFilters()
    if (!filters) {
      message.warning(t('请选择有效的时间范围'))
      return
    }
    setExporting(true)
    try {
      await downloadDiskLogCsv(filters)
      message.success(t('已开始导出'))
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('导出失败'))
    } finally {
      setExporting(false)
    }
  }

  const openSettings = () => {
    const source = config || meta?.config
    if (source) {
      setDraftRetention({ ...source.retention_days })
      setDraftDownloads(source.record_downloads)
    }
    setSettingsOpen(true)
  }

  const saveSettings = async () => {
    setSavingSettings(true)
    try {
      const saved = await saveDiskLogConfig({
        retention_days: draftRetention,
        record_downloads: draftDownloads,
      })
      setConfig(saved.config)
      setMeta((previous) => (previous ? { ...previous, config: saved.config } : previous))
      setSettingsOpen(false)
      message.success(t('日志设置已保存'))
    } catch (error) {
      message.error(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSavingSettings(false)
    }
  }

  const levelLabel: Record<string, string> = {
    critical: t('重点'),
    high: t('高危'),
    medium: t('普通'),
    low: t('提示'),
  }
  const levelColor: Record<string, string> = {
    critical: 'red',
    high: 'volcano',
    medium: 'blue',
    low: 'default',
  }
  const actionLabel: Record<string, string> = {
    delete: t('删除'),
    move: t('移动/重命名'),
    copy: t('复制'),
    upload: t('上传'),
    mkdir: t('新建目录'),
    compress: t('压缩'),
    extract: t('解压'),
    edit: t('在线保存'),
    download: t('下载'),
  }
  const sourceLabel: Record<string, string> = {
    webdav: 'WebDAV',
    vfs: 'VFS',
    archive: t('压缩/解压'),
    text: t('在线编辑'),
    agent: t('AI 助手'),
  }

  const columns: TableProps<DiskLogEntry>['columns'] = [
    {
      title: t('时间'),
      dataIndex: 'ts',
      width: 170,
      render: (value: number) => <span className="dl-time">{formatTime(value)}</span>,
    },
    {
      title: t('级别'),
      dataIndex: 'level',
      width: 78,
      render: (value: string) => (
        <Tag color={levelColor[value] || 'default'}>{levelLabel[value] || value}</Tag>
      ),
    },
    {
      title: t('用户'),
      dataIndex: 'username',
      width: 120,
      render: (value: string) => <span className="dl-user">{value}</span>,
    },
    {
      title: t('操作'),
      dataIndex: 'action',
      width: 140,
      render: (_value: string, record) => (
        <span>
          {actionLabel[record.action] || record.action}
          {record.overwritten ? (
            <span className="dl-overwrite"> · {t('覆盖')}</span>
          ) : null}
        </span>
      ),
    },
    {
      title: t('路径'),
      dataIndex: 'path',
      width: 300,
      render: (_value: string, record) => (
        <div className="dl-path-cell">
          <Tooltip title={record.path}>
            <span className="dl-path">{record.path}</span>
          </Tooltip>
          {record.target_path ? (
            <span className="dl-target-path">→ {record.target_path}</span>
          ) : null}
        </div>
      ),
    },
    {
      title: t('来源'),
      dataIndex: 'source',
      width: 100,
      render: (value: string) => (
        <Tooltip title={value}>
          <span>{sourceLabel[value] || value}</span>
        </Tooltip>
      ),
    },
    {
      title: t('结果'),
      dataIndex: 'result',
      width: 76,
      render: (value: string) =>
        value === 'failed' ? (
          <Tag color="red">{t('失败')}</Tag>
        ) : (
          <Tag color="green">{t('成功')}</Tag>
        ),
    },
  ]

  const renderDetail = (record: DiskLogEntry) => {
    const detailText = JSON.stringify(record.detail || {}, null, 2)
    return (
      <div className="dl-detail">
        <div className="dl-detail-grid">
          <div>
            <span>{t('虚拟路径')}</span>
            <code>{record.path || '—'}</code>
          </div>
          <div>
            <span>{t('真实路径')}</span>
            <code>{record.real_path || '—'}</code>
          </div>
          {record.target_path ? (
            <div>
              <span>{t('目标路径')}</span>
              <code>{record.target_path}</code>
            </div>
          ) : null}
          <div>
            <span>{t('类型 / 大小')}</span>
            <code>
              {record.is_dir ? t('目录') : t('文件')} · {formatSize(record.size)}
              {record.overwritten ? ` · ${t('覆盖')}` : ''}
            </code>
          </div>
          <div>
            <span>{t('客户端')}</span>
            <code>{[record.ip, record.user_agent].filter(Boolean).join(' · ') || '—'}</code>
          </div>
        </div>
        {detailText !== '{}' ? <pre className="dl-detail-json">{detailText}</pre> : null}
      </div>
    )
  }

  const presetOptions = [
    { value: 'today', label: t('今天') },
    { value: '7d', label: t('近 7 天') },
    { value: '30d', label: t('近 30 天') },
    { value: 'custom', label: t('自定义') },
  ]

  return (
    <div className="ss-panel dl-panel">
      <div className="dl-toolbar">
        <Space wrap size={8}>
          <Select
            value={preset}
            options={presetOptions}
            style={{ width: 112 }}
            onChange={(value) => setPreset(value as RangePreset)}
          />
          {preset === 'custom' ? (
            <>
              <Input
                type="datetime-local"
                value={customFrom}
                onChange={(event) => setCustomFrom(event.target.value)}
                style={{ width: 190 }}
                aria-label={t('开始时间')}
              />
              <span className="dl-range-sep">{t('至')}</span>
              <Input
                type="datetime-local"
                value={customTo}
                onChange={(event) => setCustomTo(event.target.value)}
                style={{ width: 190 }}
                aria-label={t('结束时间')}
              />
            </>
          ) : null}
          <Select
            allowClear
            showSearch
            placeholder={t('全部用户')}
            value={username}
            options={(meta?.users || []).map((name) => ({ value: name, label: name }))}
            style={{ width: 130 }}
            onChange={(value) => setUsername(value)}
          />
          <Select
            allowClear
            placeholder={t('全部级别')}
            value={level}
            options={LEVELS.map((item) => ({ value: item, label: levelLabel[item] }))}
            style={{ width: 110 }}
            onChange={(value) => setLevel(value)}
          />
          <Select
            allowClear
            placeholder={t('全部操作')}
            value={action}
            options={(meta?.actions || Object.keys(actionLabel)).map((item) => ({
              value: item,
              label: actionLabel[item] || item,
            }))}
            style={{ width: 130 }}
            onChange={(value) => setAction(value)}
          />
          <Select
            allowClear
            placeholder={t('全部结果')}
            value={result}
            options={[
              { value: 'ok', label: t('成功') },
              { value: 'failed', label: t('失败') },
            ]}
            style={{ width: 100 }}
            onChange={(value) => setResult(value)}
          />
          <Input
            allowClear
            placeholder={t('路径关键词')}
            prefix={<Search size={14} />}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            onPressEnter={() => setDebouncedKeyword(keyword)}
            style={{ width: 190 }}
          />
          <Tooltip title={t('刷新')}>
            <Button icon={<RefreshCw size={14} />} onClick={() => void loadPage(true)} />
          </Tooltip>
          <Button
            icon={<Download size={14} />}
            loading={exporting}
            disabled={rangeInvalid}
            onClick={() => void exportCsv()}
          >
            {t('导出 CSV')}
          </Button>
          <Button icon={<Settings2 size={14} />} onClick={openSettings}>
            {t('日志设置')}
          </Button>
        </Space>
      </div>

      <div className="dl-hint">
        {rangeInvalid
          ? t('自定义时间范围无效，请重新选择')
          : t('记录所有用户通过 WebDAV 与文件接口对服务器磁盘的变更；目录浏览和缩略图不记录。')}
      </div>

      <div className="dl-table-wrap">
        <Table<DiskLogEntry>
          rowKey="id"
          size="small"
          columns={columns}
          dataSource={items}
          loading={loading}
          pagination={false}
          scroll={{ x: 1000 }}
          locale={{ emptyText: t('暂无磁盘操作日志') }}
          expandable={{
            expandedRowRender: (record) => renderDetail(record),
            columnWidth: 36,
          }}
        />
      </div>

      {hasMore ? (
        <div className="dl-more">
          <Button loading={loadingMore} onClick={() => void loadPage(false)}>
            {t('加载更多')}
          </Button>
        </div>
      ) : items.length > 0 ? (
        <div className="dl-more dl-more-end">{t('已加载全部')}</div>
      ) : null}

      <Modal
        open={settingsOpen}
        title={t('磁盘操作日志设置')}
        okText={t('保存')}
        cancelText={t('取消')}
        confirmLoading={savingSettings}
        onOk={() => void saveSettings()}
        onCancel={() => setSettingsOpen(false)}
      >
        <div className="dl-settings">
          <div className="dl-settings-row">
            <span>{t('记录下载/读取')}</span>
            <Switch checked={draftDownloads} onChange={setDraftDownloads} />
          </div>
          <div className="dl-settings-hint">
            {t('下载与读取按「用户 + 文件 + 来源」10 分钟内合并记录，避免视频分段请求刷屏。')}
          </div>
          <div className="dl-settings-title">{t('保留天数（按级别）')}</div>
          {LEVELS.map((item) => (
            <div className="dl-settings-row" key={item}>
              <span>
                <Tag color={levelColor[item]}>{levelLabel[item]}</Tag>
              </span>
              <InputNumber
                min={1}
                max={3650}
                precision={0}
                value={draftRetention[item]}
                onChange={(value) =>
                  setDraftRetention((previous) => ({
                    ...previous,
                    [item]: Number(value ?? 1),
                  }))
                }
                style={{ width: 140 }}
                addonAfter={t('天')}
              />
            </div>
          ))}
          <div className="dl-settings-hint">
            {t('超过保留天数的日志由后台每天自动清理。')}
          </div>
        </div>
      </Modal>
    </div>
  )
}
