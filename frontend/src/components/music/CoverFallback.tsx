import { useEffect, useRef } from 'react'

interface CoverFallbackProps {
  playing: boolean
  analyser: AnalyserNode | null
  hue: number
}

const TAU = Math.PI * 2
const PARTICLES = 26

interface Particle {
  x: number
  y: number
  size: number
  speed: number
  phase: number
  hueShift: number
  alpha: number
}

function roundRect(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width / 2, height / 2)
  context.beginPath()
  context.moveTo(x + r, y)
  context.arcTo(x + width, y, x + width, y + height, r)
  context.arcTo(x + width, y + height, x, y + height, r)
  context.arcTo(x, y + height, x, y, r)
  context.arcTo(x, y, x + width, y, r)
  context.closePath()
}

/** 无封面时的动画封面：旋转黑胶、频谱光环、均衡器和漂浮光点。 */
export function CoverFallback({ playing, analyser, hue }: CoverFallbackProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playingRef = useRef(playing)
  const analyserRef = useRef(analyser)
  const hueRef = useRef(hue)

  useEffect(() => {
    playingRef.current = playing
  }, [playing])

  useEffect(() => {
    analyserRef.current = analyser
  }, [analyser])

  useEffect(() => {
    hueRef.current = hue
  }, [hue])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const context = canvas.getContext('2d')
    if (!context) return

    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
    const bins = new Uint8Array(128)
    const particles: Particle[] = []
    for (let index = 0; index < PARTICLES; index += 1) {
      particles.push({
        x: Math.random(),
        y: Math.random(),
        size: 0.8 + Math.random() * 2.2,
        speed: 0.01 + Math.random() * 0.03,
        phase: Math.random() * TAU,
        hueShift: Math.random() * 80 - 20,
        alpha: 0.12 + Math.random() * 0.35,
      })
    }

    let width = 0
    let height = 0
    let frame = 0
    let last = performance.now()
    let angle = 0
    let smoothHue = hueRef.current

    const resize = () => {
      const ratio = Math.min(2, window.devicePixelRatio || 1)
      width = canvas.clientWidth
      height = canvas.clientHeight
      canvas.width = Math.max(1, Math.round(width * ratio))
      canvas.height = Math.max(1, Math.round(height * ratio))
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw)
      const dt = Math.min(48, Math.max(0, now - last))
      last = now
      if (!width || !height) return

      const targetHue = hueRef.current
      const hueDiff = ((targetHue - smoothHue + 540) % 360) - 180
      smoothHue = (smoothHue + hueDiff * 0.045 + 360) % 360
      const currentHue = smoothHue

      const isPlaying = playingRef.current
      const source = analyserRef.current
      let energy = 0.16 + Math.sin(now / 1000) * 0.04
      let bass = energy
      if (source) {
        source.getByteFrequencyData(bins)
        let low = 0
        for (let index = 0; index < 12; index += 1) low += bins[index]
        bass = low / 12 / 255
        let total = 0
        for (const value of bins) total += value
        energy = total / bins.length / 255
      } else if (isPlaying) {
        // 原生播放器拿不到频谱，用叠加正弦波伪造律动。
        energy = 0.28 + Math.sin(now / 520) * 0.1 + Math.sin(now / 233) * 0.05
        bass = 0.3 + Math.sin(now / 430) * 0.14
      }

      if (!reduceMotion) {
        angle += dt * 0.00032 * (isPlaying ? 1 : 0.16)
      }

      const cx = width / 2
      const cy = height / 2
      const radius = Math.min(width, height) / 2
      const vinylRadius = radius * 0.8

      context.clearRect(0, 0, width, height)

      // 背景：随色相变化的深色渐变。
      const backdrop = context.createRadialGradient(cx, cy * 0.82, radius * 0.08, cx, cy, radius * 1.35)
      backdrop.addColorStop(0, `hsl(${currentHue}, 62%, ${17 + energy * 9}%)`)
      backdrop.addColorStop(0.55, `hsl(${currentHue + 28}, 52%, 10%)`)
      backdrop.addColorStop(1, `hsl(${currentHue + 58}, 46%, 4%)`)
      context.fillStyle = backdrop
      context.fillRect(0, 0, width, height)

      // 两团缓慢漂移的色光。
      if (!reduceMotion) {
        const glows = [
          { shift: 36, speed: 0.00023, alpha: 0.34 },
          { shift: 178, speed: 0.00019, alpha: 0.26 },
        ]
        for (const glow of glows) {
          const gx = cx + Math.sin(now * glow.speed + glow.shift) * radius * 0.36
          const gy = cy + Math.cos(now * glow.speed * 1.35 + glow.shift) * radius * 0.3
          const gradient = context.createRadialGradient(gx, gy, 0, gx, gy, radius * 0.8)
          gradient.addColorStop(
            0,
            `hsla(${currentHue + glow.shift}, 92%, 68%, ${glow.alpha * (0.5 + energy)})`,
          )
          gradient.addColorStop(1, `hsla(${currentHue + glow.shift}, 92%, 60%, 0)`)
          context.fillStyle = gradient
          context.fillRect(0, 0, width, height)
        }
      }

      // 唱片外发光。
      const halo = context.createRadialGradient(cx, cy, vinylRadius * 0.55, cx, cy, vinylRadius * 1.32)
      halo.addColorStop(0, `hsla(${currentHue}, 95%, 65%, ${0.16 + energy * 0.26})`)
      halo.addColorStop(1, `hsla(${currentHue}, 95%, 60%, 0)`)
      context.fillStyle = halo
      context.beginPath()
      context.arc(cx, cy, vinylRadius * 1.32, 0, TAU)
      context.fill()

      // 黑胶盘面。
      context.save()
      context.translate(cx, cy)
      const disc = context.createRadialGradient(0, 0, vinylRadius * 0.18, 0, 0, vinylRadius)
      disc.addColorStop(0, `hsla(${currentHue}, 26%, 13%, 0.98)`)
      disc.addColorStop(0.7, 'rgba(7, 10, 16, 0.98)')
      disc.addColorStop(1, 'rgba(3, 5, 9, 0.99)')
      context.beginPath()
      context.arc(0, 0, vinylRadius, 0, TAU)
      context.fillStyle = disc
      context.fill()

      // 同心纹路。
      for (let index = 1; index <= 15; index += 1) {
        const ringRadius = vinylRadius * (0.3 + (0.66 * index) / 15)
        context.beginPath()
        context.arc(0, 0, ringRadius, 0, TAU)
        context.strokeStyle = `rgba(255, 255, 255, ${index % 4 === 0 ? 0.05 : 0.022})`
        context.lineWidth = 1
        context.stroke()
      }

      // 旋转的盘面高光。
      context.rotate(angle)
      const supportsConic = typeof context.createConicGradient === 'function'
      if (supportsConic) {
        const sheen = context.createConicGradient(0, 0, 0)
        sheen.addColorStop(0, 'rgba(255, 255, 255, 0.15)')
        sheen.addColorStop(0.06, 'rgba(255, 255, 255, 0.02)')
        sheen.addColorStop(0.28, 'rgba(255, 255, 255, 0)')
        sheen.addColorStop(0.56, 'rgba(255, 255, 255, 0)')
        sheen.addColorStop(0.74, 'rgba(255, 255, 255, 0.09)')
        sheen.addColorStop(0.82, 'rgba(255, 255, 255, 0)')
        sheen.addColorStop(1, 'rgba(255, 255, 255, 0)')
        context.beginPath()
        context.arc(0, 0, vinylRadius, 0, TAU)
        context.fillStyle = sheen
        context.fill()
      }
      context.beginPath()
      context.arc(0, 0, vinylRadius * 0.93, -0.95, -0.34)
      context.strokeStyle = `hsla(${currentHue + 40}, 92%, 82%, ${0.2 + energy * 0.35})`
      context.lineWidth = Math.max(1.2, radius * 0.008)
      context.stroke()
      context.restore()

      // 环绕唱片的频谱刻度（原生播放没有 analyser，用合成波形代替）。
      if (isPlaying) {
        const ticks = 72
        for (let index = 0; index < ticks; index += 1) {
          let value: number
          if (source) {
            value = bins[Math.floor((index / ticks) * bins.length)] / 255
          } else {
            value =
              0.5 +
              Math.sin(now / 310 + index * 0.52) * 0.26 +
              Math.sin(now / 170 + index * 1.27) * 0.16
            value = Math.max(0, Math.min(1, value))
          }
          if (value < 0.04) continue
          const tickAngle = (index / ticks) * TAU - Math.PI / 2 + angle * 0.35
          const inner = vinylRadius * 1.03
          const outer = inner + radius * (0.02 + value * 0.11)
          context.beginPath()
          context.moveTo(cx + Math.cos(tickAngle) * inner, cy + Math.sin(tickAngle) * inner)
          context.lineTo(cx + Math.cos(tickAngle) * outer, cy + Math.sin(tickAngle) * outer)
          context.strokeStyle = `hsla(${currentHue + index * 1.1}, 95%, 72%, ${0.35 + value * 0.5})`
          context.lineWidth = Math.max(1.4, radius * 0.012)
          context.lineCap = 'round'
          context.stroke()
        }
      }

      // 随低音轻微呼吸的外圈。
      context.beginPath()
      context.arc(cx, cy, vinylRadius * 1.015 + bass * radius * 0.02, 0, TAU)
      context.strokeStyle = `hsla(${currentHue + 18}, 96%, 70%, ${0.22 + bass * 0.5})`
      context.lineWidth = Math.max(1.2, radius * 0.006)
      context.stroke()

      // 中央标签。
      const labelRadius = vinylRadius * 0.3
      const label = context.createRadialGradient(
        cx - labelRadius * 0.32,
        cy - labelRadius * 0.32,
        labelRadius * 0.08,
        cx,
        cy,
        labelRadius,
      )
      label.addColorStop(0, `hsl(${currentHue}, 88%, 70%)`)
      label.addColorStop(1, `hsl(${currentHue + 34}, 82%, 38%)`)
      context.beginPath()
      context.arc(cx, cy, labelRadius, 0, TAU)
      context.fillStyle = label
      context.fill()
      context.beginPath()
      context.arc(cx, cy, labelRadius, 0, TAU)
      context.strokeStyle = 'rgba(255, 255, 255, 0.4)'
      context.lineWidth = 1
      context.stroke()

      // 标签里的均衡器柱。
      const barCount = 5
      const barWidth = labelRadius * 0.15
      const barGap = barWidth * 0.95
      const totalWidth = barCount * barWidth + (barCount - 1) * barGap
      for (let index = 0; index < barCount; index += 1) {
        let level: number
        if (!isPlaying) {
          // 暂停时收回成一条平静的小波形。
          level = 0.16 + (index % 3) * 0.07
        } else if (source) {
          level = bins[3 + index * 4] / 255
        } else {
          level = 0.5 + Math.sin(now / 240 + index * 1.15) * 0.32
        }
        level = Math.max(0.12, Math.min(1, level))
        const barHeight = labelRadius * (0.22 + level * 0.85)
        const barX = cx - totalWidth / 2 + index * (barWidth + barGap)
        context.fillStyle = 'rgba(255, 255, 255, 0.92)'
        roundRect(context, barX, cy - barHeight / 2, barWidth, barHeight, barWidth / 2)
        context.fill()
      }

      // 中心轴孔。
      context.beginPath()
      context.arc(cx, cy, Math.max(1.6, radius * 0.016), 0, TAU)
      context.fillStyle = 'rgba(8, 11, 16, 0.9)'
      context.fill()

      // 漂浮光点。
      for (const particle of particles) {
        if (!reduceMotion && isPlaying) {
          particle.y -= particle.speed * dt * 0.0016
          particle.phase += dt * 0.0011
          particle.x += Math.sin(particle.phase) * dt * 0.00002
          if (particle.y < -0.05) {
            particle.y = 1.05
            particle.x = Math.random()
          }
        }
        context.globalAlpha = particle.alpha * (isPlaying ? 0.7 + energy * 0.9 : 0.4)
        context.fillStyle = `hsl(${currentHue + particle.hueShift}, 95%, 80%)`
        context.beginPath()
        context.arc(particle.x * width, particle.y * height, particle.size, 0, TAU)
        context.fill()
      }
      context.globalAlpha = 1
    }

    frame = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [])

  return <canvas ref={canvasRef} className="dragon-cover-fallback" aria-hidden="true" />
}
