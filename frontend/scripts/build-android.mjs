import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const frontendDir = resolve(scriptDir, '..')
const rootDir = resolve(frontendDir, '..')
const androidDir = join(frontendDir, 'android')

const isWindows = process.platform === 'win32'
const defaultJavaHome = isWindows
  ? 'C:\\Program Files\\Eclipse Adoptium\\jdk-21.0.13.10002-hotspot'
  : ''
const javaHome = process.env.JAVA_HOME || defaultJavaHome
const androidHome =
  process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || (isWindows ? 'D:\\Android\\Sdk' : '')

if (!javaHome || !existsSync(javaHome)) {
  console.error('找不到 JDK 21。请设置 JAVA_HOME 指向 JDK 21 安装目录。')
  console.error('示例: winget install EclipseAdoptium.Temurin.21.JDK')
  process.exit(1)
}

if (!androidHome || !existsSync(androidHome)) {
  console.error('找不到 Android SDK。请设置 ANDROID_HOME 指向 SDK 目录。')
  console.error('需要 platform-tools、platforms;android-36、build-tools;36.0.0。')
  process.exit(1)
}

if (!existsSync(androidDir)) {
  console.error('android/ 不存在，请先运行 npx cap add android。')
  process.exit(1)
}

const env = {
  ...process.env,
  JAVA_HOME: javaHome,
  ANDROID_HOME: androidHome,
  ANDROID_SDK_ROOT: androidHome,
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'inherit',
    shell: isWindows,
  })
  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

// local.properties 是 gitignored 的本机配置
writeFileSync(
  join(androidDir, 'local.properties'),
  `sdk.dir=${androidHome.replace(/\\/g, '\\\\')}\n`,
  'utf8',
)

// APK 内置前端：资源用根路径，WebView 的起点是 https://localhost/
run(isWindows ? 'npm.cmd' : 'npm', ['run', 'build:app'], frontendDir)
run(isWindows ? 'npx.cmd' : 'npx', ['cap', 'sync', 'android'], frontendDir)
run(
  isWindows ? join(androidDir, 'gradlew.bat') : './gradlew',
  ['assembleDebug', '--no-daemon'],
  androidDir,
)

const apk = join(androidDir, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk')
if (!existsSync(apk)) {
  console.error(`构建完成但没有找到 APK: ${apk}`)
  process.exit(1)
}

const target = join(rootDir, 'DragonFiles-debug.apk')
copyFileSync(apk, target)

// 发布产物统一放进 release/，文件名带版本号
const gradleText = readFileSync(join(androidDir, 'app', 'build.gradle'), 'utf8')
const versionName = gradleText.match(/versionName\s+"([^"]+)"/)?.[1] ?? 'dev'
const releaseDir = join(rootDir, 'release')
mkdirSync(releaseDir, { recursive: true })
const releaseTarget = join(releaseDir, `DragonFiles-${versionName}-debug.apk`)
copyFileSync(apk, releaseTarget)
console.log(`\nAPK 已生成: ${target}`)
console.log(`发布产物: ${releaseTarget}`)
