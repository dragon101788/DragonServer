export type MusicMode = 'order' | 'loop' | 'one' | 'shuffle'

export interface MusicTrack {
  /** 虚拟路径（云盘或本机），用于重建带鉴权的播放地址。 */
  path: string
  name: string
  /** 文件元数据（用于本地缓存版本号；老持久化数据可能缺失）。 */
  size?: number
  modified?: string
  title: string
  artist: string
  album: string
  duration: number
}

export interface TrackInfo {
  title: string
  artist: string
  album: string
  /** 内嵌封面（blob:）或文件夹缩略图 URL；失败时前端用渐变兜底。 */
  coverUrl: string
}

export interface LyricLine {
  time: number
  text: string
}

export interface MusicLyrics {
  path: string
  lines: LyricLine[]
  /** 有时间轴才能做当前行高亮和点词跳转。 */
  timed: boolean
  source: 'sidecar' | 'embedded' | 'online' | 'none'
}

export interface EngineSnapshot {
  playing: boolean
  position: number
  duration: number
  index: number
  volume: number
  mode: MusicMode
  /** 当前已装载的媒体路径；空表示引擎还没装载。 */
  loadedPath?: string
}

export const MODE_ORDER: MusicMode[] = ['order', 'loop', 'one', 'shuffle']

export const MODE_LABEL: Record<MusicMode, string> = {
  order: '顺序播放',
  loop: '列表循环',
  one: '单曲循环',
  shuffle: '随机播放',
}
