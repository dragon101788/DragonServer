import { Fragment, useMemo, useState, type MouseEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Alert, Button, Segmented, Spin } from 'antd'
import { RefreshCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  getMonitorProfile,
  getMonitorStats,
  type MonitorMetricKey,
  type MonitorPoint,
  type MonitorStats,
} from '../../api/supervisor'
import { formatBytes } from '../../utils/format'
import i18n from '../../i18n'

const RANGES = [
  { key: '1h', seconds: 3600, label: '最近 1 小时' },
  { key: '24h', seconds: 86400, label: '24 小时' },
  { key: '7d', seconds: 7 * 86400, label: '7 天' },
  { key: '30d', seconds: 30 * 86400, label: '30 天' },
] as const

type RangeKey = (typeof RANGES)[number]['key']

const HEAT_METRICS: { key: MonitorMetricKey; label: string }[] = [
  { key: 'requests', label: '访问请求' },
  { key: 'cpu', label: 'CPU' },
  { key: 'mem', label: '内存' },
  { key: 'disk', label: '磁盘 IO' },
  { key: 'netRecv', label: '下行' },
  { key: 'netSent', label: '上行' },
]

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatSpeed(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${formatBytes(Math.max(0, value))}/s`
}

function formatPeakTime(ts: number): string {
  const date = new Date(ts * 1000)
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function formatAxisTime(ts: number, spanSeconds: number): string {
  const date = new Date(ts * 1000)
  if (spanSeconds <= 86400) {
    return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  }
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1
  const exponent = Math.floor(Math.log10(value))
  const base = 10 ** exponent
  const normalized = value / base
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10
  return step * base
}

function formatProfileValue(metric: MonitorMetricKey, value: number): string {
  if (metric === 'requests') return i18n.t('{{count}} 次', { count: Math.round(value).toLocaleString() })
  if (metric === 'cpu' || metric === 'mem') return `${value.toFixed(1)}%`
  return formatSpeed(value)
}

interface ChartSeries {
  key: string
  label: string
  color: string
  values: (number | null)[]
}

interface ChartProps {
  title: string
  subtitle?: string
  times: number[]
  spanSeconds: number
  series: ChartSeries[]
  formatValue: (value: number) => string
  fixedMax?: number
}

const CHART_W = 660
const CHART_H = 190
const PAD_L = 58
const PAD_R = 14
const PAD_T = 12
const PAD_B = 26

function LineChart({
  title,
  subtitle,
  times,
  spanSeconds,
  series,
  formatValue,
  fixedMax,
}: ChartProps) {
  const { t } = useTranslation()
  const [hover, setHover] = useState<number | null>(null)

  const rawMax = useMemo(() => {
    let max = 0
    for (const item of series) {
      for (const value of item.values) {
        if (value != null && Number.isFinite(value) && value > max) max = value
      }
    }
    return max
  }, [series])
  const maxY = fixedMax ?? niceCeil(rawMax)
  const minT = times.length ? times[0] : 0
  const maxT = times.length ? times[times.length - 1] : 1
  const span = Math.max(1, maxT - minT)
  const innerW = CHART_W - PAD_L - PAD_R
  const innerH = CHART_H - PAD_T - PAD_B

  const xOf = (ts: number) => PAD_L + ((ts - minT) / span) * innerW
  const yOf = (value: number) => PAD_T + innerH - (Math.min(value, maxY) / maxY) * innerH

  const paths = useMemo(
    () =>
      series.map((item) => {
        let d = ''
        let pen = false
        item.values.forEach((value, index) => {
          if (value == null || !Number.isFinite(value)) {
            pen = false
            return
          }
          const x = xOf(times[index])
          const y = yOf(value)
          d += `${pen ? ' L' : ' M'} ${x.toFixed(1)} ${y.toFixed(1)}`
          pen = true
        })
        return { ...item, d }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [series, times, maxY],
  )

  const yTicks = [0, 0.25, 0.5, 0.75, 1]
  const xTickCount = 4
  const xTicks = useMemo(() => {
    if (!times.length) return []
    const ticks: { ts: number; x: number }[] = []
    const count = Math.min(xTickCount, times.length)
    for (let i = 0; i <= count; i += 1) {
      const ts = minT + (span * i) / count
      ticks.push({ ts, x: PAD_L + (innerW * i) / count })
    }
    return ticks
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [times.length, minT, span])

  const handleMove = (event: MouseEvent<SVGSVGElement>) => {
    if (!times.length) return
    const rect = event.currentTarget.getBoundingClientRect()
    const x = ((event.clientX - rect.left) / rect.width) * CHART_W
    const ratio = Math.min(1, Math.max(0, (x - PAD_L) / innerW))
    const target = minT + ratio * span
    let best = 0
    let bestDelta = Infinity
    for (let i = 0; i < times.length; i += 1) {
      const delta = Math.abs(times[i] - target)
      if (delta < bestDelta) {
        bestDelta = delta
        best = i
      }
    }
    setHover(best)
  }

  const hoverX = hover != null && times[hover] != null ? xOf(times[hover]) : null

  return (
    <div className="pm-chart">
      <div className="pm-chart-head">
        <div>
          <div className="pm-chart-title">{title}</div>
          {subtitle && <div className="pm-chart-sub">{subtitle}</div>}
        </div>
        <div className="pm-legend">
          {series.map((item) => (
            <span key={item.key} className="pm-legend-item">
              <i style={{ background: item.color }} />
              {item.label}
            </span>
          ))}
        </div>
      </div>
      {!times.length ? (
        <div className="pm-empty">{t('暂无数据')}</div>
      ) : (
        <div className="pm-chart-wrap">
          <svg
            className="pm-svg"
            viewBox={`0 0 ${CHART_W} ${CHART_H}`}
            onMouseMove={handleMove}
            onMouseLeave={() => setHover(null)}
          >
            {yTicks.map((ratio) => {
              const y = PAD_T + innerH - innerH * ratio
              return (
                <g key={ratio}>
                  <line
                    x1={PAD_L}
                    x2={CHART_W - PAD_R}
                    y1={y}
                    y2={y}
                    stroke="var(--dragon-border)"
                    strokeDasharray={ratio === 0 ? undefined : '3 3'}
                  />
                  <text x={PAD_L - 8} y={y + 3} textAnchor="end" className="pm-axis-text">
                    {formatValue(maxY * ratio)}
                  </text>
                </g>
              )
            })}
            {xTicks.map((tick, index) => (
              <text
                key={index}
                x={tick.x}
                y={CHART_H - 6}
                textAnchor={index === 0 ? 'start' : index === xTicks.length - 1 ? 'end' : 'middle'}
                className="pm-axis-text"
              >
                {formatAxisTime(tick.ts, spanSeconds)}
              </text>
            ))}
            {paths.map((item) => (
              <path
                key={item.key}
                d={item.d}
                fill="none"
                stroke={item.color}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}
            {hoverX != null && hover != null && (
              <g>
                <line
                  x1={hoverX}
                  x2={hoverX}
                  y1={PAD_T}
                  y2={PAD_T + innerH}
                  stroke="var(--dragon-muted)"
                  strokeDasharray="3 3"
                />
                {series.map((item) => {
                  const value = item.values[hover]
                  if (value == null || !Number.isFinite(value)) return null
                  return (
                    <circle
                      key={item.key}
                      cx={hoverX}
                      cy={yOf(value)}
                      r={3.2}
                      fill={item.color}
                      stroke="var(--dragon-surface)"
                      strokeWidth={1.5}
                    />
                  )
                })}
              </g>
            )}
          </svg>
          {hover != null && times[hover] != null && (
            <div
              className="pm-tooltip"
              style={{
                left: `${Math.min(88, Math.max(12, ((hoverX ?? 0) / CHART_W) * 100))}%`,
              }}
            >
              <div className="pm-tooltip-time">
                {formatAxisTime(times[hover], 999999)}
              </div>
              {series.map((item) => (
                <div key={item.key} className="pm-tooltip-row">
                  <i style={{ background: item.color }} />
                  <span>{item.label}</span>
                  <b>
                    {item.values[hover] == null ? '—' : formatValue(item.values[hover] as number)}
                  </b>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

interface SeriesLabels {
  cpu: string
  mem: string
  read: string
  write: string
  recv: string
  sent: string
  req: string
}

function buildSeries(points: MonitorPoint[], labels: SeriesLabels): {
  times: number[]
  cpu: ChartSeries[]
  disk: ChartSeries[]
  network: ChartSeries[]
  requests: ChartSeries[]
} {
  return {
    times: points.map((item) => item.t),
    cpu: [
      { key: 'cpu', label: labels.cpu, color: '#3b82f6', values: points.map((p) => p.cpu) },
      { key: 'mem', label: labels.mem, color: '#10b981', values: points.map((p) => p.memPct) },
    ],
    disk: [
      { key: 'read', label: labels.read, color: '#f59e0b', values: points.map((p) => p.diskRead) },
      { key: 'write', label: labels.write, color: '#8b5cf6', values: points.map((p) => p.diskWrite) },
    ],
    network: [
      { key: 'recv', label: labels.recv, color: '#06b6d4', values: points.map((p) => p.netRecv) },
      { key: 'sent', label: labels.sent, color: '#ec4899', values: points.map((p) => p.netSent) },
    ],
    requests: [
      { key: 'req', label: labels.req, color: '#ef4444', values: points.map((p) => p.req) },
    ],
  }
}

function PeakList({ stats }: { stats: MonitorStats }) {
  const { t } = useTranslation()
  const peaks = stats.peaks
  const rows: { label: string; value: string; ts: number }[] = []
  const push = (label: string, value: string, peak: { ts: number; value: number } | null) => {
    if (!peak) return
    rows.push({ label, value, ts: peak.ts })
  }
  push(t('CPU 峰值'), peaks.cpu ? `${peaks.cpu.value.toFixed(1)}%` : '', peaks.cpu)
  push(
    t('内存峰值'),
    peaks.mem ? `${(peaks.mem.pct ?? 0).toFixed(1)}% · ${formatBytes(peaks.mem.value)}` : '',
    peaks.mem,
  )
  push(t('磁盘读取峰值'), formatSpeed(peaks.diskRead?.value), peaks.diskRead)
  push(t('磁盘写入峰值'), formatSpeed(peaks.diskWrite?.value), peaks.diskWrite)
  push(t('下行峰值'), formatSpeed(peaks.netRecv?.value), peaks.netRecv)
  push(t('上行峰值'), formatSpeed(peaks.netSent?.value), peaks.netSent)
  push(
    t('访问请求峰值'),
    peaks.requests ? `${peaks.requests.value.toLocaleString()} ${t('次/分钟')}` : '',
    peaks.requests,
  )

  return (
    <div className="pm-chart pm-peaks">
      <div className="pm-chart-title">{t('峰值统计')}</div>
      <div className="pm-peaks-grid">
        <table className="pm-table">
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={3} className="pm-empty">
                  {t('暂无数据')}
                </td>
              </tr>
            ) : (
              rows.map((row) => (
                <tr key={row.label}>
                  <td className="pm-muted">{row.label}</td>
                  <td className="pm-strong">{row.value}</td>
                  <td className="pm-muted pm-nowrap">{formatPeakTime(row.ts)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <div>
          <div className="pm-subtitle">{t('访问请求最高的 5 个时段（按分钟）')}</div>
          <table className="pm-table">
            <tbody>
              {peaks.topRequestMinutes.length === 0 ? (
                <tr>
                  <td colSpan={3} className="pm-empty">
                    {t('暂无数据')}
                  </td>
                </tr>
              ) : (
                peaks.topRequestMinutes.map((item, index) => (
                  <tr key={item.ts}>
                    <td className="pm-muted">{index + 1}</td>
                    <td className="pm-nowrap">{formatPeakTime(item.ts)}</td>
                    <td className="pm-strong pm-nowrap">
                      {item.count.toLocaleString()} {t('次/分钟')}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

function Heatmap() {
  const { t } = useTranslation()
  const [metric, setMetric] = useState<MonitorMetricKey>('requests')
  const profileQuery = useQuery({
    queryKey: ['monitor-profile', 7],
    queryFn: () => getMonitorProfile(7),
    refetchInterval: 60000,
  })

  const profile = profileQuery.data
  const data = profile?.metrics[metric]
  const maxValue = useMemo(() => {
    let max = 0
    for (const row of data?.cells ?? []) {
      for (const value of row) {
        if (value != null && value > max) max = value
      }
    }
    return max
  }, [data])

  return (
    <div className="pm-chart">
      <div className="pm-chart-head">
        <div>
          <div className="pm-chart-title">{t('7×24 峰值')}</div>
          <div className="pm-chart-sub">
            {data?.peak
              ? t('近 7 天最高：{{date}} {{hour}}:00 · {{value}}', {
                  date: data.peak.date,
                  hour: pad2(data.peak.hour),
                  value: formatProfileValue(metric, data.peak.value),
                })
              : t('每个格子是该小时内的峰值，颜色越深峰值越高')}
          </div>
        </div>
        <Segmented
          size="small"
          value={metric}
          options={HEAT_METRICS.map((item) => ({ value: item.key, label: t(item.label) }))}
          onChange={(value) => setMetric(value as MonitorMetricKey)}
        />
      </div>
      {profileQuery.isLoading ? (
        <div className="pm-empty">
          <Spin />
        </div>
      ) : profileQuery.isError ? (
        <Alert
          type="error"
          showIcon
          message={t('加载 7×24 峰值失败')}
          action={
            <Button size="small" onClick={() => void profileQuery.refetch()}>
              {t('重试')}
            </Button>
          }
        />
      ) : !profile || !data ? (
        <div className="pm-empty">{t('暂无数据')}</div>
      ) : (
        <div className="pm-heat-scroll">
          <div className="pm-heat-grid">
            <div />
            {Array.from({ length: 24 }, (_, hour) => (
              <div key={hour} className="pm-heat-hour">
                {hour}
              </div>
            ))}
            {profile.dates.map((date, rowIndex) => (
              <Fragment key={date}>
                <div className="pm-heat-date">
                  {date.slice(5)}
                </div>
                {data.cells[rowIndex]?.map((value, hour) => {
                  const ratio = value != null && maxValue > 0 ? Math.sqrt(value / maxValue) : 0
                  const isPeak =
                    value != null &&
                    data.peak != null &&
                    data.peak.date === date &&
                    data.peak.hour === hour
                  return (
                    <div
                      key={`${date}-${hour}`}
                      className={`pm-heat-cell${isPeak ? ' is-peak' : ''}`}
                      style={
                        value == null
                          ? undefined
                          : {
                              background: `rgba(22, 93, 255, ${0.08 + ratio * 0.82})`,
                              color: ratio > 0.55 ? '#fff' : undefined,
                            }
                      }
                      title={
                        value == null
                          ? `${date} ${pad2(hour)}:00 · ${t('无数据')}`
                          : `${date} ${pad2(hour)}:00 · ${formatProfileValue(metric, value)}`
                      }
                    >
                      {value != null && value > 0 ? '' : ''}
                    </div>
                  )
                })}
              </Fragment>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export default function PerformanceMonitorPanel({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const [range, setRange] = useState<RangeKey>('24h')
  const rangeMeta = RANGES.find((item) => item.key === range) ?? RANGES[1]

  const statsQuery = useQuery({
    queryKey: ['monitor-stats', range],
    queryFn: () => {
      const to = Math.floor(Date.now() / 1000)
      return getMonitorStats(to - rangeMeta.seconds, to)
    },
    enabled: active,
    refetchInterval: active ? 10000 : false,
  })

  const stats = statsQuery.data
  const sample = stats?.current.sample ?? null
  const points = stats?.series.points ?? []
  const charts = useMemo(
    () =>
      buildSeries(points, {
        cpu: t('CPU 占用'),
        mem: t('内存占用'),
        read: t('读取'),
        write: t('写入'),
        recv: t('下行'),
        sent: t('上行'),
        req: t('访问请求'),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [points, t],
  )

  return (
    <div className="ss-panel pm-panel">
      <div className="pm-toolbar">
        <Segmented
          value={range}
          options={RANGES.map((item) => ({ value: item.key, label: t(item.label) }))}
          onChange={(value) => setRange(value as RangeKey)}
        />
        <div className="pm-refresh">
          <Button
            size="small"
            icon={<RefreshCw size={13} />}
            loading={statsQuery.isFetching}
            onClick={() => void statsQuery.refetch()}
          >
            {t('刷新')}
          </Button>
          <span className="pm-muted">{t('每 10 秒自动刷新')}</span>
        </div>
      </div>

      {statsQuery.isError && (
        <Alert
          type="error"
          showIcon
          message={t('读取性能监控数据失败')}
          description={(statsQuery.error as Error)?.message}
          action={
            <Button size="small" onClick={() => void statsQuery.refetch()}>
              {t('重试')}
            </Button>
          }
        />
      )}

      {statsQuery.isLoading && !stats ? (
        <div className="pm-empty">
          <Spin />
        </div>
      ) : (
        <>
          <div className="pm-cards">
            <div className="ss-card pm-card">
              <span className="ss-card-label">{t('CPU 占用')}</span>
              <span className="pm-card-value">{sample ? `${sample.cpu.toFixed(1)}%` : '—'}</span>
              <span className="pm-muted">
                {sample ? t('采样时间 {{time}}', { time: formatPeakTime(sample.ts) }) : t('等待采样')}
              </span>
            </div>
            <div className="ss-card pm-card">
              <span className="ss-card-label">{t('内存占用')}</span>
              <span className="pm-card-value">{sample ? `${sample.memPct.toFixed(1)}%` : '—'}</span>
              <span className="pm-muted">
                {sample ? `${formatBytes(sample.mem)} / ${formatBytes(sample.memTotal)}` : t('等待采样')}
              </span>
            </div>
            <div className="ss-card pm-card">
              <span className="ss-card-label">{t('磁盘容量')}</span>
              <span className="pm-card-value">
                {sample && sample.diskTotal
                  ? `${((sample.diskUsed / sample.diskTotal) * 100).toFixed(1)}%`
                  : '—'}
              </span>
              <span className="pm-muted">
                {sample && sample.diskTotal
                  ? `${formatBytes(sample.diskUsed)} / ${formatBytes(sample.diskTotal)}`
                  : t('等待采样')}
              </span>
            </div>
            <div className="ss-card pm-card">
              <span className="ss-card-label">{t('磁盘读写速度')}</span>
              <span className="pm-card-value pm-card-speed">
                {sample ? t('读') + ' ' + formatSpeed(sample.diskRead) : '—'}
              </span>
              <span className="pm-muted">
                {sample ? t('写') + ' ' + formatSpeed(sample.diskWrite) : t('等待采样')}
              </span>
            </div>
            <div className="ss-card pm-card">
              <span className="ss-card-label">{t('网络速度')}</span>
              <span className="pm-card-value pm-card-speed">
                {sample ? '↓ ' + formatSpeed(sample.netRecv) : '—'}
              </span>
              <span className="pm-muted">
                {sample ? '↑ ' + formatSpeed(sample.netSent) : t('等待采样')}
              </span>
            </div>
            <div className="ss-card pm-card">
              <span className="ss-card-label">{t('访问请求')}</span>
              <span className="pm-card-value">
                {stats ? `${stats.current.reqPerMin.toLocaleString()}` : '—'}
                <span className="pm-card-unit">{t('次/分钟')}</span>
              </span>
              <span className="pm-muted">{t('最近 60 秒')}</span>
            </div>
          </div>

          {stats && points.length === 0 && (
            <Alert
              type="info"
              showIcon
              message={t('暂无监控数据，采样器启动后约 10 秒会出现第一条记录')}
            />
          )}

          <LineChart
            title={t('CPU 与内存占用')}
            subtitle={t('按时间桶取平均值')}
            times={charts.times}
            spanSeconds={stats?.to ? stats.to - stats.from : 86400}
            series={charts.cpu}
            formatValue={(value) => `${value.toFixed(0)}%`}
            fixedMax={100}
          />
          <LineChart
            title={t('磁盘读写速度')}
            times={charts.times}
            spanSeconds={stats?.to ? stats.to - stats.from : 86400}
            series={charts.disk}
            formatValue={(value) => formatSpeed(value)}
          />
          <LineChart
            title={t('网络上下行速度')}
            times={charts.times}
            spanSeconds={stats?.to ? stats.to - stats.from : 86400}
            series={charts.network}
            formatValue={(value) => formatSpeed(value)}
          />
          <LineChart
            title={t('访问请求速率')}
            subtitle={t('折算为每分钟请求数')}
            times={charts.times}
            spanSeconds={stats?.to ? stats.to - stats.from : 86400}
            series={charts.requests}
            formatValue={(value) => `${Math.round(value)} ${t('次/分')}`}
          />

          {stats && <PeakList stats={stats} />}
        </>
      )}

      {active && <Heatmap />}
    </div>
  )
}
