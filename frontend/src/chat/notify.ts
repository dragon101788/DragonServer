/**
 * 回合完成 / AI 提问提示音：
 * - Android 客户端里通过原生桥走系统「通知」音频流（USAGE_NOTIFICATION），
 *   跟随通知音量而不是媒体音量；
 * - 浏览器 / 桌面端用 Web Audio 实时合成（走媒体输出，无文件依赖、离线可用），
 *   移动端 WebView（以及桌面 Chrome）要求 AudioContext 在用户手势之后才能出声，
 *   所以发送消息、切换开关这类真实点击里会调用 unlockTurnSound() 预热。
 *
 * 音色由基音 + 二/三次泛音叠加，适配手机小扬声器（低频弱、中高频更容易听清）；
 * 末端用限幅式压缩器防止多音叠加削波，音量滑杆控制总线增益。
 */

const ENABLED_KEY = 'dragon.chat.turnSound'
const PRESET_KEY = 'dragon.chat.turnSoundPreset'
const VOLUME_KEY = 'dragon.chat.turnSoundVolume'

export type TurnSoundPreset = 'chime' | 'bell' | 'triple' | 'deep' | 'alert'

export interface TurnSoundOption {
  value: TurnSoundPreset
  label: string
  description: string
}

export const TURN_SOUND_OPTIONS: TurnSoundOption[] = [
  { value: 'chime', label: '清脆', description: '三声上行叮咚，清晰明亮' },
  { value: 'bell', label: '铃音', description: '双次敲铃，带泛音与长余音' },
  { value: 'triple', label: '三连', description: '连续三声，最不容易错过' },
  { value: 'deep', label: '低沉', description: '低音双响并带中高泛音，安静环境更柔和' },
  { value: 'alert', label: '强提醒', description: '四声长响，最响亮最持久' },
]

/** 默认音量（0-100）。 */
export const DEFAULT_TURN_SOUND_VOLUME = 75

let audioContext: AudioContext | null = null

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  if (audioContext) return audioContext
  const ctor = window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!ctor) return null
  try {
    audioContext = new ctor()
  } catch {
    audioContext = null
  }
  return audioContext
}

/** Android 原生桥是否支持通知音频流播放。 */
function hasAndroidNotificationBridge(): boolean {
  return typeof window !== 'undefined'
    && typeof window.DragonAndroid?.playNotificationSound === 'function'
}

/** 当前环境是否通过系统通知音频流播放（而非 Web Audio 的媒体输出）。 */
export function turnSoundUsesNotificationStream(): boolean {
  return hasAndroidNotificationBridge()
}

export function turnSoundSupported(): boolean {
  if (typeof window === 'undefined') return false
  if (hasAndroidNotificationBridge()) return true
  return Boolean(
    window.AudioContext
    || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext,
  )
}

/** 在用户手势里调用，让后续异步播放不再被自动播放策略拦下。 */
export function unlockTurnSound() {
  // 原生通知音频流不受 Web Audio 自动播放策略限制，无需预热 AudioContext。
  if (hasAndroidNotificationBridge()) return
  const context = getContext()
  if (context && context.state === 'suspended') {
    void context.resume().catch(() => undefined)
  }
}

function tone(
  context: AudioContext,
  target: AudioNode,
  frequency: number,
  start: number,
  duration: number,
  peak: number,
  type: OscillatorType = 'sine',
) {
  const oscillator = context.createOscillator()
  const gain = context.createGain()
  oscillator.type = type
  oscillator.frequency.setValueAtTime(frequency, start)
  // 指数包络：起音快、衰减自然，避免爆音。
  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.exponentialRampToValueAtTime(peak, start + 0.008)
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration)
  oscillator.connect(gain)
  gain.connect(target)
  oscillator.start(start)
  oscillator.stop(start + duration + 0.02)
}

/** 带二、三次泛音的音符，基音用三角波增强存在感，泛音让它更亮更远。 */
function note(
  context: AudioContext,
  target: AudioNode,
  frequency: number,
  start: number,
  duration: number,
  peak: number,
  type: OscillatorType = 'triangle',
) {
  tone(context, target, frequency, start, duration, peak, type)
  tone(context, target, frequency * 2, start, duration * 0.55, peak * 0.35, 'sine')
  tone(context, target, frequency * 3, start, duration * 0.3, peak * 0.15, 'sine')
}

type Voice = (context: AudioContext, master: AudioNode) => void

const PRESETS: Record<TurnSoundPreset, Voice> = {
  chime(context, master) {
    const now = context.currentTime + 0.02
    note(context, master, 1046.5, now, 0.42, 0.58)
    note(context, master, 1318.5, now + 0.17, 0.48, 0.6)
    note(context, master, 1568, now + 0.34, 1.05, 0.64)
  },
  bell(context, master) {
    const now = context.currentTime + 0.02
    note(context, master, 1046.5, now, 1.6, 0.6)
    note(context, master, 880, now + 0.55, 1.15, 0.55)
  },
  triple(context, master) {
    const now = context.currentTime + 0.02
    note(context, master, 784, now, 0.42, 0.56)
    note(context, master, 1046.5, now + 0.2, 0.46, 0.58)
    note(context, master, 1318.5, now + 0.4, 1.0, 0.62)
  },
  deep(context, master) {
    const now = context.currentTime + 0.02
    note(context, master, 392, now, 1.1, 0.62)
    note(context, master, 587.33, now + 0.24, 1.0, 0.56)
  },
  alert(context, master) {
    const now = context.currentTime + 0.02
    note(context, master, 1318.5, now, 0.28, 0.62)
    note(context, master, 1046.5, now + 0.16, 0.3, 0.62)
    note(context, master, 1318.5, now + 0.32, 0.32, 0.64)
    note(context, master, 1568, now + 0.5, 1.35, 0.68)
  },
}

/** 滑杆 0-100 映射到总线增益；100% 约 1.5 倍驱动，配合末端限幅器接近满幅输出。 */
function volumeToGain(volume: number): number {
  const clamped = Math.min(100, Math.max(0, volume))
  return (clamped / 100) * 1.5
}

/**
 * 播放指定音色；不传则使用当前保存的选择和音量。开关状态由调用方判断。
 * 试听时可以显式传入音量，避免滑杆状态尚未写入存储。
 */
export function playTurnSound(
  preset: TurnSoundPreset = readTurnSoundPreset(),
  volume: number = readTurnSoundVolume(),
) {
  // Android 客户端：交给原生层用 USAGE_NOTIFICATION 播放，走通知音量。
  if (hasAndroidNotificationBridge()) {
    try {
      const nativeVolume = Math.min(100, Math.max(0, volume))
      if (window.DragonAndroid?.playNotificationSound?.(preset, nativeVolume)) return
    } catch {
      // 桥调用异常时回退到 Web Audio，保证仍能出声。
    }
  }
  const context = getContext()
  if (!context) return
  const fire = () => {
    const master = context.createGain()
    master.gain.value = volumeToGain(volume)
    // 峰值限幅器：阈值接近满幅、高压缩比，多音叠加时只压峰值不整体压低音量。
    const limiter = context.createDynamicsCompressor()
    limiter.threshold.value = -1
    limiter.knee.value = 0
    limiter.ratio.value = 12
    limiter.attack.value = 0.002
    limiter.release.value = 0.12
    master.connect(limiter)
    limiter.connect(context.destination)
    ;(PRESETS[preset] || PRESETS.chime)(context, master)
  }
  if (context.state === 'suspended') {
    void context.resume().then(fire).catch(() => undefined)
    return
  }
  fire()
}

/** 完成提示音开关，保存在当前设备（默认开启）。 */
export function readTurnSound(): boolean {
  try {
    const raw = localStorage.getItem(ENABLED_KEY)
    return raw === null ? true : raw === '1'
  } catch {
    return true
  }
}

export function writeTurnSound(value: boolean) {
  try {
    localStorage.setItem(ENABLED_KEY, value ? '1' : '0')
  } catch {
    // 隐私模式下 localStorage 不可用，忽略即可。
  }
}

export function readTurnSoundPreset(): TurnSoundPreset {
  try {
    const raw = localStorage.getItem(PRESET_KEY)
    if (raw && TURN_SOUND_OPTIONS.some((item) => item.value === raw)) {
      return raw as TurnSoundPreset
    }
  } catch {
    /* ignore */
  }
  return 'chime'
}

export function writeTurnSoundPreset(value: TurnSoundPreset) {
  try {
    localStorage.setItem(PRESET_KEY, value)
  } catch {
    /* ignore */
  }
}

export function readTurnSoundVolume(): number {
  try {
    const raw = localStorage.getItem(VOLUME_KEY)
    if (raw !== null) {
      const value = Number(raw)
      if (Number.isFinite(value)) {
        return Math.min(100, Math.max(0, Math.round(value)))
      }
    }
  } catch {
    /* ignore */
  }
  return DEFAULT_TURN_SOUND_VOLUME
}

export function writeTurnSoundVolume(value: number) {
  try {
    const clamped = Math.min(100, Math.max(0, Math.round(value)))
    localStorage.setItem(VOLUME_KEY, String(clamped))
  } catch {
    /* ignore */
  }
}
