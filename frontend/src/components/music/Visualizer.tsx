import { useEffect, useRef } from 'react'

interface VisualizerProps {
  playing: boolean
  analyser: AnalyserNode | null
  hue: number
}

interface Particle {
  x: number
  y: number
  size: number
  speed: number
  drift: number
  alpha: number
}

export function Visualizer({ playing, analyser, hue }: VisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playingRef = useRef(playing)
  const analyserRef = useRef(analyser)

  useEffect(() => {
    playingRef.current = playing
  }, [playing])

  useEffect(() => {
    analyserRef.current = analyser
  }, [analyser])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const context = canvas.getContext('2d')
    if (!context) return

    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    let width = 0
    let height = 0
    let frame = 0
    let start = performance.now()
    const particles: Particle[] = []
    const bins = new Uint8Array(128)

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

    for (let index = 0; index < 46; index += 1) {
      particles.push({
        x: Math.random(),
        y: Math.random(),
        size: 0.6 + Math.random() * 2.4,
        speed: 0.004 + Math.random() * 0.018,
        drift: Math.random() * Math.PI * 2,
        alpha: 0.12 + Math.random() * 0.4,
      })
    }

    const draw = (now: number) => {
      const time = (now - start) / 1000
      frame = requestAnimationFrame(draw)
      if (!width || !height) return
      context.clearRect(0, 0, width, height)

      const isPlaying = playingRef.current
      const source = analyserRef.current
      let energy = 0
      if (source) {
        source.getByteFrequencyData(bins)
        let total = 0
        for (const value of bins) total += value
        energy = total / bins.length / 255
      }

      if (!reduceMotion) {
        // 两团缓慢漂移的色光，给封面一层呼吸感。
        const glow = context.createRadialGradient(
          width * (0.28 + Math.sin(time * 0.12) * 0.05),
          height * (0.34 + Math.cos(time * 0.1) * 0.04),
          0,
          width * 0.32,
          height * 0.38,
          Math.max(width, height) * 0.62,
        )
        glow.addColorStop(0, `hsla(${hue}, 92%, 68%, ${0.16 + energy * 0.16})`)
        glow.addColorStop(0.55, `hsla(${hue + 38}, 88%, 58%, 0.06)`)
        glow.addColorStop(1, 'hsla(220, 40%, 10%, 0)')
        context.fillStyle = glow
        context.fillRect(0, 0, width, height)

        const glow2 = context.createRadialGradient(
          width * (0.72 + Math.cos(time * 0.14) * 0.05),
          height * (0.62 + Math.sin(time * 0.11) * 0.04),
          0,
          width * 0.7,
          height * 0.6,
          Math.max(width, height) * 0.5,
        )
        glow2.addColorStop(0, `hsla(${hue + 150}, 85%, 62%, ${0.1 + energy * 0.12})`)
        glow2.addColorStop(1, 'hsla(220, 40%, 10%, 0)')
        context.fillStyle = glow2
        context.fillRect(0, 0, width, height)
      }

      // 漂浮粒子
      context.save()
      for (const particle of particles) {
        if (!reduceMotion && isPlaying) {
          particle.y -= particle.speed * 0.016
          particle.drift += 0.006
          particle.x += Math.sin(particle.drift + time * 0.5) * 0.0006
          if (particle.y < -0.05) {
            particle.y = 1.05
            particle.x = Math.random()
          }
        }
        context.globalAlpha = particle.alpha * (isPlaying ? 0.65 + energy * 0.9 : 0.45)
        context.fillStyle = `hsl(${hue + (particle.size > 2 ? 40 : 0)}, 92%, 76%)`
        context.beginPath()
        context.arc(particle.x * width, particle.y * height, particle.size, 0, Math.PI * 2)
        context.fill()
      }
      context.restore()

      if (source && isPlaying) {
        const bars = 52
        const barWidth = width / bars
        const base = height * 0.94
        const maxHeight = height * 0.2
        for (let index = 0; index < bars; index += 1) {
          const value = bins[Math.floor((index / bars) * bins.length)] / 255
          const barHeight = Math.max(1.5, value * maxHeight)
          const gradient = context.createLinearGradient(0, base - barHeight, 0, base)
          gradient.addColorStop(
            0,
            `hsla(${hue + index * 0.8}, 95%, 70%, ${0.55 + value * 0.35})`,
          )
          gradient.addColorStop(1, `hsla(${hue + index * 0.8 + 30}, 95%, 55%, 0.02)`)
          context.fillStyle = gradient
          context.fillRect(
            index * barWidth + barWidth * 0.22,
            base - barHeight,
            barWidth * 0.56,
            barHeight,
          )
        }
      }
    }

    frame = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [hue])

  return <canvas ref={canvasRef} className="dragon-music-visualizer" aria-hidden="true" />
}
