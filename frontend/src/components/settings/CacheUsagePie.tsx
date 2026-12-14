import { useMemo, useRef, useState, type FocusEvent, type MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { LocalCacheUsage } from '../../cache/cacheControl'
import { formatBytes } from '../../utils/format'

/**
 * 本地缓存占用饼图（环形图）。
 * 分类固定顺序 + 固定配色，颜色跟实体走而不是按大小排序；
 * 图例列出每类的名称、体量与占比，同时作为表格视图保证不依赖颜色也能读数。
 */

const SIZE = 180
const CX = SIZE / 2
const CY = SIZE / 2
const R_OUT = 68
const R_IN = 44
const R_MID = (R_OUT + R_IN) / 2
/** 相邻扇区之间约 2px 的背景留白（单侧 1px 对应的圆心角）。 */
const SLICE_GAP = 1 / R_MID

interface PieSlice {
  key: string
  label: string
  bytes: number
  entries: number
  /** 固定配色槽位（1-7），对应 CSS 变量 --dragon-cache-series-N。 */
  slot: number
}

interface ActiveState {
  key: string
  x: number
  y: number
}

function polar(radius: number, angle: number): [number, number] {
  return [CX + radius * Math.cos(angle), CY + radius * Math.sin(angle)]
}

function slicePath(start: number, end: number): string {
  const [x0, y0] = polar(R_OUT, start)
  const [x1, y1] = polar(R_OUT, end)
  const [x2, y2] = polar(R_IN, end)
  const [x3, y3] = polar(R_IN, start)
  const large = end - start > Math.PI ? 1 : 0
  return `M ${x0} ${y0} A ${R_OUT} ${R_OUT} 0 ${large} 1 ${x1} ${y1} L ${x2} ${y2} A ${R_IN} ${R_IN} 0 ${large} 0 ${x3} ${y3} Z`
}

function formatPercent(ratio: number): string {
  const percent = ratio * 100
  if (percent >= 10) return `${Math.round(percent)}%`
  if (percent >= 0.1) return `${percent.toFixed(1)}%`
  return '<0.1%'
}

function seriesColor(slot: number): string {
  return `var(--dragon-cache-series-${slot})`
}

export default function CacheUsagePie({ usage }: { usage: LocalCacheUsage }) {
  const { t } = useTranslation()
  const chartRef = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<ActiveState | null>(null)

  const docs = usage.fileGroups
  const slices = useMemo<PieSlice[]>(() => {
    const all: PieSlice[] = [
      { key: 'thumb', label: t('缩略图'), bytes: usage.thumbBytes, entries: usage.thumbEntries, slot: 1 },
      { key: 'image', label: t('图片'), bytes: docs.image.bytes, entries: docs.image.entries, slot: 2 },
      { key: 'audio', label: t('音乐 / 音频'), bytes: docs.audio.bytes, entries: docs.audio.entries, slot: 3 },
      { key: 'video', label: t('视频'), bytes: docs.video.bytes, entries: docs.video.entries, slot: 4 },
      { key: 'archive', label: t('压缩包'), bytes: docs.archive.bytes, entries: docs.archive.entries, slot: 5 },
      {
        key: 'docs',
        label: t('文档与文本'),
        bytes: docs.text.bytes + docs.docx.bytes + docs.xlsx.bytes + docs.pdf.bytes,
        entries: docs.text.entries + docs.docx.entries + docs.xlsx.entries + docs.pdf.entries,
        slot: 6,
      },
      { key: 'dir', label: t('目录缓存'), bytes: usage.dirBytes, entries: usage.dirEntries, slot: 7 },
    ]
    return all.filter((slice) => slice.bytes > 0)
  }, [docs, t, usage.dirBytes, usage.dirEntries, usage.thumbBytes, usage.thumbEntries])

  const total = slices.reduce((sum, slice) => sum + slice.bytes, 0)

  const geometry = useMemo(() => {
    const visible = slices.filter((slice) => slice.bytes > 0)
    let angle = -Math.PI / 2
    const result = new Map<
      string,
      { start: number; end: number; mid: number; path: string; anchor: [number, number] }
    >()
    for (const slice of visible) {
      const sweep = (slice.bytes / total) * Math.PI * 2
      const start = angle
      const end = angle + sweep
      angle = end
      const pad = visible.length > 1 ? Math.min(SLICE_GAP, sweep / 4) : 0
      const mid = (start + end) / 2
      result.set(slice.key, {
        start,
        end,
        mid,
        path: slicePath(start + pad, end - pad),
        anchor: polar(R_MID, mid),
      })
    }
    return result
  }, [slices, total])

  if (!slices.length || total <= 0) {
    return (
      <div className="dragon-cache-pie is-empty" role="group" aria-label={t('本地缓存分布')}>
        <div className="dragon-cache-pie-chart">
          <svg
            width={SIZE}
            height={SIZE}
            viewBox={`0 0 ${SIZE} ${SIZE}`}
            role="img"
            aria-label={t('本地缓存分布图')}
          >
            <circle
              cx={CX}
              cy={CY}
              r={R_MID}
              fill="none"
              stroke="var(--dragon-border)"
              strokeWidth={R_OUT - R_IN}
            />
            <text x={CX} y={CY - 3} textAnchor="middle" className="dragon-cache-pie-total-label">
              {t('总计')}
            </text>
            <text x={CX} y={CY + 17} textAnchor="middle" className="dragon-cache-pie-total-value">
              {formatBytes(0)}
            </text>
          </svg>
        </div>
        <span className="dragon-cache-pie-empty-text">{t('暂无本地缓存')}</span>
      </div>
    )
  }

  const activeSlice = active ? slices.find((slice) => slice.key === active.key) : null

  const pointerOnChart = (event: MouseEvent): [number, number] => {
    const rect = chartRef.current?.getBoundingClientRect()
    if (!rect) return [CX, CY]
    return [event.clientX - rect.left, event.clientY - rect.top]
  }

  const clampX = (x: number) => Math.min(Math.max(x, 70), SIZE - 70)

  const showAtPointer = (key: string, event: MouseEvent) => {
    const [x, y] = pointerOnChart(event)
    setActive({ key, x, y })
  }

  const showAtAnchor = (key: string, event: FocusEvent) => {
    // 键盘聚焦扇区时把提示气泡放在扇区中点上。
    if (event.currentTarget instanceof SVGElement) {
      const anchor = geometry.get(key)?.anchor
      if (anchor) setActive({ key, x: anchor[0], y: anchor[1] })
    }
  }

  return (
    <div
      className={`dragon-cache-pie${active ? ' is-hovering' : ''}`}
      role="group"
      aria-label={t('本地缓存分布')}
    >
      <div className="dragon-cache-pie-chart" ref={chartRef}>
        <svg
          width={SIZE}
          height={SIZE}
          viewBox={`0 0 ${SIZE} ${SIZE}`}
          role="img"
          aria-label={t('本地缓存分布图')}
        >
          {slices.length === 1 ? (
            <circle
              className={`dragon-cache-pie-slice${active?.key === slices[0].key ? ' is-active' : ''}`}
              cx={CX}
              cy={CY}
              r={R_MID}
              fill="none"
              stroke={seriesColor(slices[0].slot)}
              strokeWidth={R_OUT - R_IN}
              tabIndex={0}
              role="graphics-symbol"
              aria-label={`${slices[0].label} ${formatBytes(slices[0].bytes)} ${formatPercent(1)}`}
              onMouseEnter={(event) => showAtPointer(slices[0].key, event)}
              onMouseMove={(event) => showAtPointer(slices[0].key, event)}
              onMouseLeave={() => setActive(null)}
              onFocus={(event) => showAtAnchor(slices[0].key, event)}
              onBlur={() => setActive(null)}
            />
          ) : (
            slices.map((slice) => {
              const shape = geometry.get(slice.key)
              if (!shape) return null
              return (
                <path
                  key={slice.key}
                  className={`dragon-cache-pie-slice${active?.key === slice.key ? ' is-active' : ''}`}
                  d={shape.path}
                  fill={seriesColor(slice.slot)}
                  tabIndex={0}
                  role="graphics-symbol"
                  aria-label={`${slice.label} ${formatBytes(slice.bytes)} ${formatPercent(slice.bytes / total)}`}
                  onMouseEnter={(event) => showAtPointer(slice.key, event)}
                  onMouseMove={(event) => showAtPointer(slice.key, event)}
                  onMouseLeave={() => setActive(null)}
                  onFocus={(event) => showAtAnchor(slice.key, event)}
                  onBlur={() => setActive(null)}
                />
              )
            })
          )}
          <text x={CX} y={CY - 3} textAnchor="middle" className="dragon-cache-pie-total-label">
            {t('总计')}
          </text>
          <text x={CX} y={CY + 17} textAnchor="middle" className="dragon-cache-pie-total-value">
            {formatBytes(total)}
          </text>
        </svg>
        {active && activeSlice && (
          <div
            className="dragon-cache-pie-tooltip"
            role="status"
            style={{
              left: clampX(active.x),
              top: active.y,
              transform:
                active.y < CY
                  ? 'translate(-50%, 12px)'
                  : 'translate(-50%, calc(-100% - 12px))',
            }}
          >
            <span className="dragon-cache-pie-tooltip-swatch" style={{ background: seriesColor(activeSlice.slot) }} />
            <span>{activeSlice.label}</span>
            <strong>{formatBytes(activeSlice.bytes)}</strong>
            <span className="dragon-cache-pie-tooltip-percent">
              {formatPercent(activeSlice.bytes / total)}
            </span>
          </div>
        )}
      </div>
      <ul className="dragon-cache-pie-legend">
        {slices.map((slice) => (
          <li
            key={slice.key}
            className={`dragon-cache-pie-legend-item${active?.key === slice.key ? ' is-active' : ''}`}
          >
            <span className="dragon-cache-pie-swatch" style={{ background: seriesColor(slice.slot) }} />
            <span className="dragon-cache-pie-legend-label" title={slice.label}>
              {slice.label}
            </span>
            <span className="dragon-cache-pie-legend-value">{formatBytes(slice.bytes)}</span>
            <span className="dragon-cache-pie-legend-percent">
              {formatPercent(slice.bytes / total)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
