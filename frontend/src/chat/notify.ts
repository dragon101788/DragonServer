/**
 * 回合完成 / AI 提问提示音：用 Web Audio 实时合成，不依赖任何音频文件，离线可用。
 *
 * 移动端 WebView（以及桌面 Chrome）要求 AudioContext 在用户手势之后才能出声，
 * 所以发送消息、切换开关这类真实点击里会调用 unlockTurnSound() 预热。
 *
 * 音色都经过压缩器输出，峰值抬高也不会削波，保证「明显但不刺耳」。
 */

const ENABLED_KEY = 'dragon.chat.turnSound'
const PRESET_KEY = 'dragon.chat.turnSoundPreset'

export type TurnSoundPreset = 'chime' | 'bell' | 'triple' | 'deep'

export interface TurnSoundOption {
  value: TurnSoundPreset
  label: string
  description: string
}

export const TURN_SOUND_OPTIONS: TurnSoundOption[] = [
  { value: 'chime', label: '清脆', description: '两声上行叮咚，短促清晰' },
  { value: 'bell', label: '铃音', description: '带泛音的铃声，余音更长' },
  { value: 'triple', label: '三连', description: '连续三声，最不容易错过' },
  { value: 'deep', label: '低沉', description: '低音双响，安静环境更柔和' },
]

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

export function turnSoundSupported(): boolean {
  if (typeof window === 'undefined') return false
  return Boolean(
    window.AudioContext
    || (window as unknown as { webkitAudioContext?: unknown }).webkitAudioContext,
  )
}

/** 在用户手势里调用，让后续异步播放不再被自动播放策略拦下。 */
export function unlockTurnSound() {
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

type Voice = (context: AudioContext, master: AudioNode) => void

const PRESETS: Record<TurnSoundPreset, Voice> = {
  chime(context, master) {
    const now = context.currentTime + 0.02
    tone(context, master, 880, now, 0.22, 0.55)
    tone(context, master, 1318.5, now + 0.12, 0.42, 0.5)
  },
  bell(context, master) {
    const now = context.currentTime + 0.02
    tone(context, master, 1046.5, now, 0.9, 0.45)
    tone(context, master, 2093, now, 0.6, 0.24)
    tone(context, master, 3136, now, 0.38, 0.14)
  },
  triple(context, master) {
    const now = context.currentTime + 0.02
    tone(context, master, 784, now, 0.3, 0.5)
    tone(context, master, 1046.5, now + 0.14, 0.3, 0.52)
    tone(context, master, 1318.5, now + 0.28, 0.36, 0.55)
  },
  deep(context, master) {
    const now = context.currentTime + 0.02
    tone(context, master, 392, now, 0.7, 0.55, 'triangle')
    tone(context, master, 587.33, now + 0.16, 0.6, 0.48)
  },
}

/** 播放指定音色；不传则使用当前保存的选择。开关状态由调用方判断。 */
export function playTurnSound(preset: TurnSoundPreset = readTurnSoundPreset()) {
  const context = getContext()
  if (!context) return
  const fire = () => {
    // 压缩器兜底，多音叠加时峰值再高也不会削波。
    const master = context.createGain()
    master.gain.value = 1
    const compressor = context.createDynamicsCompressor()
    compressor.threshold.value = -14
    compressor.knee.value = 24
    compressor.ratio.value = 8
    compressor.attack.value = 0.003
    compressor.release.value = 0.25
    master.connect(compressor)
    compressor.connect(context.destination)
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
