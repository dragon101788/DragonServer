import { useEffect, useRef, useState } from 'react'

interface CoverFallbackProps {
  playing: boolean
  analyser: AnalyserNode | null
  hue: number
}

type CoverVariant = 'vinyl' | 'aurora' | 'kaleido' | 'galaxy'

const VARIANTS: CoverVariant[] = ['vinyl', 'aurora', 'kaleido', 'galaxy']
let lastVariant: CoverVariant | null = null

/** 随机选一种无封面动画，并尽量避免和上一次重复。 */
function pickCoverVariant(): CoverVariant {
  const pool = VARIANTS.filter((item) => item !== lastVariant)
  const chosen = pool[Math.floor(Math.random() * pool.length)] || VARIANTS[0]
  lastVariant = chosen
  return chosen
}

const TAU = Math.PI * 2

interface Particle {
  x: number
  y: number
  size: number
  speed: number
  phase: number
  hueShift: number
  alpha: number
}

interface Star {
  radius: number
  angle: number
  speed: number
  size: number
  hueShift: number
  alpha: number
  twinkle: number
}

interface Frame {
  ctx: CanvasRenderingContext2D
  width: number
  height: number
  hue: number
  energy: number
  bass: number
  playing: boolean
  reduceMotion: boolean
  now: number
  dt: number
  angle: number
  bins: Uint8Array
  hasAnalyser: boolean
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

function makeParticles(count: number): Particle[] {
  const particles: Particle[] = []
  for (let index = 0; index < count; index += 1) {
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
  return particles
}

function makeStars(count: number): Star[] {
  const stars: Star[] = []
  const arms = 4
  for (let index = 0; index < count; index += 1) {
    const radius = 0.08 + Math.pow(Math.random(), 0.75) * 0.92
    const arm = index % arms
    const jitter = (Math.random() - 0.5) * 0.85
    stars.push({
      radius,
      angle: (arm / arms) * TAU + radius * 5.2 + jitter,
      speed: 0.35 + (1 - radius) * 1.25 + Math.random() * 0.25,
      size: 0.7 + Math.random() * 2.1,
      hueShift: Math.random() * 70 - 20,
      alpha: 0.35 + Math.random() * 0.55,
      twinkle: Math.random() * TAU,
    })
  }
  return stars
}

function sampleSpectrum(frame: Frame, index: number, total: number): number {
  if (frame.hasAnalyser) {
    const bin = Math.min(
      frame.bins.length - 1,
      Math.floor((index / total) * frame.bins.length),
    )
    return frame.bins[bin] / 255
  }
  if (!frame.playing) return 0.15
  const value =
    0.5 +
    Math.sin(frame.now / 310 + index * 0.52) * 0.26 +
    Math.sin(frame.now / 170 + index * 1.27) * 0.16
  return Math.max(0, Math.min(1, value))
}

function drawBackdrop(frame: Frame, glow = 1) {
  const { ctx, width, height, hue, energy } = frame
  const radius = Math.min(width, height) / 2
  const backdrop = ctx.createRadialGradient(
    width / 2,
    height * 0.42,
    radius * 0.08,
    width / 2,
    height / 2,
    radius * 1.4,
  )
  backdrop.addColorStop(0, `hsl(${hue}, 62%, ${15 + energy * 9}%)`)
  backdrop.addColorStop(0.55, `hsl(${hue + 28}, 52%, 9%)`)
  backdrop.addColorStop(1, `hsl(${hue + 58}, 46%, 4%)`)
  ctx.fillStyle = backdrop
  ctx.fillRect(0, 0, width, height)

  if (glow > 0 && !frame.reduceMotion) {
    const glows = [
      { shift: 36, speed: 0.00023, alpha: 0.34 },
      { shift: 178, speed: 0.00019, alpha: 0.26 },
    ]
    for (const item of glows) {
      const gx = width / 2 + Math.sin(frame.now * item.speed + item.shift) * radius * 0.36
      const gy = height / 2 + Math.cos(frame.now * item.speed * 1.35 + item.shift) * radius * 0.3
      const gradient = ctx.createRadialGradient(gx, gy, 0, gx, gy, radius * 0.8)
      gradient.addColorStop(
        0,
        `hsla(${hue + item.shift}, 92%, 68%, ${item.alpha * glow * (0.5 + energy)})`,
      )
      gradient.addColorStop(1, `hsla(${hue + item.shift}, 92%, 60%, 0)`)
      ctx.fillStyle = gradient
      ctx.fillRect(0, 0, width, height)
    }
  }
}

function drawParticles(frame: Frame, particles: Particle[]) {
  const { ctx, width, height, hue, energy, playing, reduceMotion, dt } = frame
  for (const particle of particles) {
    if (!reduceMotion && playing) {
      particle.y -= particle.speed * dt * 0.0016
      particle.phase += dt * 0.0011
      particle.x += Math.sin(particle.phase) * dt * 0.00002
      if (particle.y < -0.05) {
        particle.y = 1.05
        particle.x = Math.random()
      }
    }
    ctx.globalAlpha = particle.alpha * (playing ? 0.7 + energy * 0.9 : 0.4)
    ctx.fillStyle = `hsl(${hue + particle.hueShift}, 95%, 80%)`
    ctx.beginPath()
    ctx.arc(particle.x * width, particle.y * height, particle.size, 0, TAU)
    ctx.fill()
  }
  ctx.globalAlpha = 1
}

/** 黑胶唱片：旋转盘面 + 频谱刻度 + 标签均衡器。 */
function drawVinyl(frame: Frame, particles: Particle[]) {
  const { ctx, width, height, hue: currentHue, energy, bass, playing: isPlaying } = frame
  const { angle, hasAnalyser, bins, now } = frame
  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) / 2
  const vinylRadius = radius * 0.8

  ctx.clearRect(0, 0, width, height)
  drawBackdrop(frame)

  // 唱片外发光。
  const halo = ctx.createRadialGradient(cx, cy, vinylRadius * 0.55, cx, cy, vinylRadius * 1.32)
  halo.addColorStop(0, `hsla(${currentHue}, 95%, 65%, ${0.16 + energy * 0.26})`)
  halo.addColorStop(1, `hsla(${currentHue}, 95%, 60%, 0)`)
  ctx.fillStyle = halo
  ctx.beginPath()
  ctx.arc(cx, cy, vinylRadius * 1.32, 0, TAU)
  ctx.fill()

  // 黑胶盘面。
  ctx.save()
  ctx.translate(cx, cy)
  const disc = ctx.createRadialGradient(0, 0, vinylRadius * 0.18, 0, 0, vinylRadius)
  disc.addColorStop(0, `hsla(${currentHue}, 26%, 13%, 0.98)`)
  disc.addColorStop(0.7, 'rgba(7, 10, 16, 0.98)')
  disc.addColorStop(1, 'rgba(3, 5, 9, 0.99)')
  ctx.beginPath()
  ctx.arc(0, 0, vinylRadius, 0, TAU)
  ctx.fillStyle = disc
  ctx.fill()

  // 同心纹路。
  for (let index = 1; index <= 15; index += 1) {
    const ringRadius = vinylRadius * (0.3 + (0.66 * index) / 15)
    ctx.beginPath()
    ctx.arc(0, 0, ringRadius, 0, TAU)
    ctx.strokeStyle = `rgba(255, 255, 255, ${index % 4 === 0 ? 0.05 : 0.022})`
    ctx.lineWidth = 1
    ctx.stroke()
  }

  // 旋转的盘面高光。
  ctx.rotate(angle)
  const supportsConic = typeof ctx.createConicGradient === 'function'
  if (supportsConic) {
    const sheen = ctx.createConicGradient(0, 0, 0)
    sheen.addColorStop(0, 'rgba(255, 255, 255, 0.15)')
    sheen.addColorStop(0.06, 'rgba(255, 255, 255, 0.02)')
    sheen.addColorStop(0.28, 'rgba(255, 255, 255, 0)')
    sheen.addColorStop(0.56, 'rgba(255, 255, 255, 0)')
    sheen.addColorStop(0.74, 'rgba(255, 255, 255, 0.09)')
    sheen.addColorStop(0.82, 'rgba(255, 255, 255, 0)')
    sheen.addColorStop(1, 'rgba(255, 255, 255, 0)')
    ctx.beginPath()
    ctx.arc(0, 0, vinylRadius, 0, TAU)
    ctx.fillStyle = sheen
    ctx.fill()
  }
  ctx.beginPath()
  ctx.arc(0, 0, vinylRadius * 0.93, -0.95, -0.34)
  ctx.strokeStyle = `hsla(${currentHue + 40}, 92%, 82%, ${0.2 + energy * 0.35})`
  ctx.lineWidth = Math.max(1.2, radius * 0.008)
  ctx.stroke()
  ctx.restore()

  // 环绕唱片的频谱刻度（原生播放没有 analyser，用合成波形代替）。
  if (isPlaying) {
    const ticks = 72
    for (let index = 0; index < ticks; index += 1) {
      let value: number
      if (hasAnalyser) {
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
      ctx.beginPath()
      ctx.moveTo(cx + Math.cos(tickAngle) * inner, cy + Math.sin(tickAngle) * inner)
      ctx.lineTo(cx + Math.cos(tickAngle) * outer, cy + Math.sin(tickAngle) * outer)
      ctx.strokeStyle = `hsla(${currentHue + index * 1.1}, 95%, 72%, ${0.35 + value * 0.5})`
      ctx.lineWidth = Math.max(1.4, radius * 0.012)
      ctx.lineCap = 'round'
      ctx.stroke()
    }
  }

  // 随低音轻微呼吸的外圈。
  ctx.beginPath()
  ctx.arc(cx, cy, vinylRadius * 1.015 + bass * radius * 0.02, 0, TAU)
  ctx.strokeStyle = `hsla(${currentHue + 18}, 96%, 70%, ${0.22 + bass * 0.5})`
  ctx.lineWidth = Math.max(1.2, radius * 0.006)
  ctx.stroke()

  // 中央标签。
  const labelRadius = vinylRadius * 0.3
  const label = ctx.createRadialGradient(
    cx - labelRadius * 0.32,
    cy - labelRadius * 0.32,
    labelRadius * 0.08,
    cx,
    cy,
    labelRadius,
  )
  label.addColorStop(0, `hsl(${currentHue}, 88%, 70%)`)
  label.addColorStop(1, `hsl(${currentHue + 34}, 82%, 38%)`)
  ctx.beginPath()
  ctx.arc(cx, cy, labelRadius, 0, TAU)
  ctx.fillStyle = label
  ctx.fill()
  ctx.beginPath()
  ctx.arc(cx, cy, labelRadius, 0, TAU)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)'
  ctx.lineWidth = 1
  ctx.stroke()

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
    } else if (hasAnalyser) {
      level = bins[3 + index * 4] / 255
    } else {
      level = 0.5 + Math.sin(now / 240 + index * 1.15) * 0.32
    }
    level = Math.max(0.12, Math.min(1, level))
    const barHeight = labelRadius * (0.22 + level * 0.85)
    const barX = cx - totalWidth / 2 + index * (barWidth + barGap)
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)'
    roundRect(ctx, barX, cy - barHeight / 2, barWidth, barHeight, barWidth / 2)
    ctx.fill()
  }

  // 中心轴孔。
  ctx.beginPath()
  ctx.arc(cx, cy, Math.max(1.6, radius * 0.016), 0, TAU)
  ctx.fillStyle = 'rgba(8, 11, 16, 0.9)'
  ctx.fill()

  drawParticles(frame, particles)
}

/** 极光流带：多层声波丝绸横贯画面，随低音起伏。 */
function drawAurora(frame: Frame, particles: Particle[]) {
  const { ctx, width, height, hue, energy, bass, now, angle, playing } = frame
  ctx.clearRect(0, 0, width, height)
  drawBackdrop(frame, 1.15)

  const bands = 5
  ctx.save()
  ctx.globalCompositeOperation = 'lighter'
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let band = 0; band < bands; band += 1) {
    const layer = (band + 0.5) / bands
    const yBase = height * (0.16 + layer * 0.68)
    const amplitude = height * (0.055 + 0.055 * ((band % 3) / 2)) + energy * height * 0.06
    const phase = now * 0.00055 * (0.75 + band * 0.17) + band * 1.63 + angle * 0.4
    const gradient = ctx.createLinearGradient(0, 0, width, 0)
    gradient.addColorStop(0, `hsla(${hue + band * 24}, 95%, 68%, 0)`)
    gradient.addColorStop(0.25, `hsla(${hue + band * 24 + 18}, 95%, 68%, 0.5)`)
    gradient.addColorStop(0.7, `hsla(${hue + band * 24 + 46}, 95%, 64%, 0.42)`)
    gradient.addColorStop(1, `hsla(${hue + band * 24 + 70}, 95%, 62%, 0)`)

    const trace = () => {
      ctx.beginPath()
      const steps = 60
      for (let step = 0; step <= steps; step += 1) {
        const t = step / steps
        const x = -width * 0.04 + t * width * 1.08
        const y =
          yBase +
          Math.sin(t * TAU * (1.1 + band * 0.19) + phase) * amplitude +
          Math.sin(t * TAU * 2.3 - phase * 0.65 + band) * amplitude * 0.38 +
          Math.sin(now / (900 + band * 130) + t * 4 + band) * bass * height * 0.07
        if (step === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
    }

    const strokeWidth = Math.max(6, height * (0.035 + band * 0.012))
    ctx.strokeStyle = gradient
    ctx.globalAlpha = 0.16 + energy * 0.12
    ctx.lineWidth = strokeWidth * 2.6
    trace()
    ctx.stroke()

    ctx.globalAlpha = 0.3 + energy * 0.35
    ctx.lineWidth = strokeWidth * 0.55
    trace()
    ctx.stroke()

    // 高光细线，增强丝绸质感。
    ctx.globalAlpha = playing ? 0.62 : 0.4
    ctx.lineWidth = Math.max(1, strokeWidth * 0.12)
    ctx.strokeStyle = `hsla(${hue + band * 24 + 50}, 100%, 86%, 0.8)`
    trace()
    ctx.stroke()
  }
  ctx.restore()

  // 低音时在底部泛起的柔光。
  const bassGlow = ctx.createRadialGradient(
    width * 0.5,
    height * 1.05,
    0,
    width * 0.5,
    height * 1.05,
    height * 0.75,
  )
  bassGlow.addColorStop(0, `hsla(${hue + 30}, 95%, 62%, ${0.15 + bass * 0.28})`)
  bassGlow.addColorStop(1, `hsla(${hue + 30}, 95%, 62%, 0)`)
  ctx.fillStyle = bassGlow
  ctx.fillRect(0, 0, width, height)

  drawParticles(frame, particles)
}

/** 曼陀罗声波花：旋转对称的花瓣随频谱开合。 */
function drawKaleido(frame: Frame, particles: Particle[]) {
  const { ctx, width, height, hue, energy, bass, now, playing, angle, reduceMotion } = frame
  ctx.clearRect(0, 0, width, height)
  drawBackdrop(frame, 0.75)

  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) / 2
  const symmetry = 8
  const layers = 3
  const breathe = 1 + bass * 0.14 + energy * 0.08
  const motion = reduceMotion ? 0 : now * 0.00008 * (playing ? 1 : 0.15)

  ctx.save()
  ctx.translate(cx, cy)
  ctx.rotate(angle * 0.35 + motion)
  ctx.globalCompositeOperation = 'lighter'

  // 外层光圈。
  ctx.beginPath()
  ctx.arc(0, 0, radius * 0.9 * breathe, 0, TAU)
  ctx.strokeStyle = `hsla(${hue + 20}, 95%, 72%, ${0.18 + energy * 0.3})`
  ctx.lineWidth = Math.max(1, radius * 0.008)
  ctx.stroke()

  for (let layer = 0; layer < layers; layer += 1) {
    const baseLength = radius * (0.3 + layer * 0.19) * breathe
    const openness = (layer + 1) / layers
    for (let segment = 0; segment < symmetry; segment += 1) {
      const value = sampleSpectrum(frame, segment * layers + layer, symmetry * layers)
      const length = baseLength * (0.55 + value * 0.65 + energy * 0.22)
      const spread = radius * (0.1 + 0.09 * openness) * (0.55 + value * 0.55)
      const strokeHue = hue + layer * 38 + segment * 9

      ctx.save()
      ctx.rotate((segment / symmetry) * TAU + layer * (Math.PI / symmetry) * 0.45)
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.bezierCurveTo(length * 0.3, -spread, length * 0.82, -spread * 0.8, length, 0)
      ctx.bezierCurveTo(length * 0.82, spread * 0.8, length * 0.3, spread, 0, 0)
      ctx.closePath()

      const fill = ctx.createLinearGradient(0, 0, length, 0)
      fill.addColorStop(0, `hsla(${strokeHue}, 95%, 68%, ${0.05 + value * 0.08})`)
      fill.addColorStop(0.65, `hsla(${strokeHue + 28}, 95%, 64%, ${0.16 + value * 0.24})`)
      fill.addColorStop(1, `hsla(${strokeHue + 55}, 96%, 70%, ${0.08 + value * 0.18})`)
      ctx.fillStyle = fill
      ctx.fill()
      ctx.strokeStyle = `hsla(${strokeHue + 20}, 95%, 76%, ${0.3 + value * 0.45})`
      ctx.lineWidth = Math.max(1, radius * 0.007)
      ctx.stroke()

      // 花瓣尖上的光点。
      ctx.beginPath()
      ctx.arc(length, 0, Math.max(1.4, radius * (0.012 + value * 0.014)), 0, TAU)
      ctx.fillStyle = `hsla(${strokeHue + 40}, 100%, 86%, ${0.5 + value * 0.5})`
      ctx.fill()
      ctx.restore()
    }
  }

  // 中央花蕊。
  const coreRadius = radius * (0.15 + bass * 0.04)
  const core = ctx.createRadialGradient(0, 0, 0, 0, 0, coreRadius * 1.6)
  core.addColorStop(0, `hsla(${hue + 20}, 100%, 86%, ${0.55 + energy * 0.35})`)
  core.addColorStop(0.55, `hsla(${hue + 40}, 95%, 62%, ${0.22 + energy * 0.25})`)
  core.addColorStop(1, `hsla(${hue + 60}, 95%, 55%, 0)`)
  ctx.fillStyle = core
  ctx.beginPath()
  ctx.arc(0, 0, coreRadius * 1.6, 0, TAU)
  ctx.fill()
  ctx.restore()

  // 外圈随频谱起伏的刻度环。
  ctx.save()
  ctx.translate(cx, cy)
  ctx.rotate(-motion * 0.6)
  const ticks = 64
  for (let index = 0; index < ticks; index += 1) {
    const value = sampleSpectrum(frame, index, ticks)
    if (value < 0.06) continue
    const tickAngle = (index / ticks) * TAU
    const inner = radius * 0.94
    const outer = inner + radius * (0.02 + value * 0.1)
    ctx.beginPath()
    ctx.moveTo(Math.cos(tickAngle) * inner, Math.sin(tickAngle) * inner)
    ctx.lineTo(Math.cos(tickAngle) * outer, Math.sin(tickAngle) * outer)
    ctx.strokeStyle = `hsla(${hue + index * 1.4}, 96%, 74%, ${0.3 + value * 0.5})`
    ctx.lineWidth = Math.max(1.2, radius * 0.009)
    ctx.lineCap = 'round'
    ctx.stroke()
  }
  ctx.restore()

  drawParticles(frame, particles)
}

/** 星轨星系：旋转的旋臂粒子围绕中央光核，低音时整体脉动。 */
function drawGalaxy(frame: Frame, stars: Star[]) {
  const { ctx, width, height, hue, energy, bass, now, playing, reduceMotion, dt, angle } = frame
  ctx.clearRect(0, 0, width, height)
  drawBackdrop(frame, 0.5)

  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) / 2
  const tilt = -0.38 + Math.sin(angle * 0.2) * 0.08
  const pulse = 1 + bass * 0.1 + energy * 0.06

  // 星系盘面光晕。
  const disc = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius * 0.92)
  disc.addColorStop(0, `hsla(${hue + 15}, 95%, 70%, ${0.24 + energy * 0.25})`)
  disc.addColorStop(0.42, `hsla(${hue + 45}, 88%, 56%, ${0.1 + energy * 0.12})`)
  disc.addColorStop(1, `hsla(${hue + 80}, 80%, 40%, 0)`)
  ctx.fillStyle = disc
  ctx.beginPath()
  ctx.arc(cx, cy, radius * 0.92, 0, TAU)
  ctx.fill()

  ctx.save()
  ctx.translate(cx, cy)
  ctx.rotate(tilt)
  ctx.scale(1, 0.62)
  ctx.globalCompositeOperation = 'lighter'

  // 两条旋臂参考环。
  for (let ring = 1; ring <= 3; ring += 1) {
    ctx.beginPath()
    ctx.arc(0, 0, radius * (0.28 + ring * 0.2) * pulse, 0, TAU)
    ctx.strokeStyle = `hsla(${hue + ring * 18}, 95%, 72%, ${0.08 + energy * 0.08})`
    ctx.lineWidth = 1
    ctx.stroke()
  }

  const spin = angle * 0.55
  for (const star of stars) {
    if (!reduceMotion && playing) {
      star.angle += dt * 0.00009 * star.speed * (1 + energy * 1.6)
    }
    const starAngle = star.angle + spin * (0.45 + (1 - star.radius) * 0.9)
    const twinkle = reduceMotion
      ? 1
      : 0.72 + Math.sin(now / 520 + star.twinkle) * 0.28
    const r =
      radius * 0.88 * star.radius * pulse +
      Math.sin(now / 420 + star.twinkle) * bass * radius * 0.018
    const x = Math.cos(starAngle) * r
    const y = Math.sin(starAngle) * r
    const size = star.size * (0.8 + energy * 1.3)

    ctx.globalAlpha = star.alpha * twinkle * (0.65 + energy * 0.55)
    ctx.fillStyle = `hsl(${hue + star.hueShift}, 96%, 78%)`
    ctx.beginPath()
    ctx.arc(x, y, size, 0, TAU)
    ctx.fill()

    // 靠近外圈的大粒子带一条短拖尾。
    if (star.radius > 0.5 && star.size > 1.6) {
      ctx.globalAlpha *= 0.35
      ctx.strokeStyle = `hsl(${hue + star.hueShift}, 96%, 76%)`
      ctx.lineWidth = Math.max(1, size * 0.7)
      ctx.beginPath()
      ctx.arc(0, 0, r, starAngle - 0.1, starAngle)
      ctx.stroke()
    }
  }
  ctx.restore()

  // 中央光核。
  const coreRadius = radius * (0.19 + bass * 0.05)
  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreRadius * 1.7)
  core.addColorStop(0, `hsla(${hue + 30}, 100%, 92%, ${0.85 + energy * 0.15})`)
  core.addColorStop(0.3, `hsla(${hue + 20}, 96%, 68%, ${0.55 + energy * 0.3})`)
  core.addColorStop(1, `hsla(${hue + 60}, 95%, 55%, 0)`)
  ctx.fillStyle = core
  ctx.beginPath()
  ctx.arc(cx, cy, coreRadius * 1.7, 0, TAU)
  ctx.fill()

  // 外圈声波刻度。
  ctx.save()
  ctx.translate(cx, cy)
  const ticks = 56
  for (let index = 0; index < ticks; index += 1) {
    const value = sampleSpectrum(frame, index, ticks)
    if (value < 0.06) continue
    const tickAngle = (index / ticks) * TAU - Math.PI / 2 + angle * 0.25
    const inner = radius * 0.86
    const outer = inner + radius * (0.015 + value * 0.08)
    ctx.beginPath()
    ctx.moveTo(Math.cos(tickAngle) * inner, Math.sin(tickAngle) * inner)
    ctx.lineTo(Math.cos(tickAngle) * outer, Math.sin(tickAngle) * outer)
    ctx.strokeStyle = `hsla(${hue + index * 1.2}, 95%, 74%, ${0.28 + value * 0.48})`
    ctx.lineWidth = Math.max(1.2, radius * 0.009)
    ctx.lineCap = 'round'
    ctx.stroke()
  }
  ctx.restore()
}

/** 无封面时的动画封面：随机选用黑胶、极光、曼陀罗或星系动画。 */
export function CoverFallback({ playing, analyser, hue }: CoverFallbackProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playingRef = useRef(playing)
  const analyserRef = useRef(analyser)
  const hueRef = useRef(hue)
  const [variant] = useState<CoverVariant>(pickCoverVariant)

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
    const particles = makeParticles(26)
    const stars = makeStars(150)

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

      const state: Frame = {
        ctx: context,
        width,
        height,
        hue: currentHue,
        energy,
        bass,
        playing: isPlaying,
        reduceMotion,
        now,
        dt,
        angle,
        bins,
        hasAnalyser: Boolean(source),
      }

      if (variant === 'vinyl') {
        drawVinyl(state, particles)
      } else if (variant === 'aurora') {
        drawAurora(state, particles)
      } else if (variant === 'kaleido') {
        drawKaleido(state, particles)
      } else {
        drawGalaxy(state, stars)
      }
    }

    frame = requestAnimationFrame(draw)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [variant])

  return (
    <canvas
      ref={canvasRef}
      className="dragon-cover-fallback"
      data-variant={variant}
      aria-hidden="true"
    />
  )
}
