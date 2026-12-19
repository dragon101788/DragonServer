import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Alert,
  App as AntdApp,
  Button,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Space,
  Spin,
  Switch,
  Tag,
} from 'antd'
import {
  Eraser,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Square,
  Trash2,
} from 'lucide-react'
import {
  addProgram,
  addTask,
  getServiceLogs,
  getTaskLogs,
  listPrograms,
  listServices,
  listTasks,
  removeProgram,
  removeTask,
  runTask,
  serviceAction,
  stopTask,
  streamSupervisorEvents,
  updateProgram,
  updateTask,
  type SupervisorEvent,
  type SupervisorProgram,
  type SupervisorService,
  type SupervisorTask,
  type SupervisorTaskSchedule,
} from '../../api/supervisor'
import i18n from '../../i18n'

type PaneKind = 'service' | 'task'

interface LogRow {
  text: string
  error: boolean
  ts: string
}

interface ServiceFormValues {
  name: string
  display_name?: string
  mode: 'path' | 'command'
  path?: string
  args?: string
  command?: string
  cwd?: string
  port?: number | null
  url?: string
  health_type: 'tcp' | 'http' | 'none'
  health_path?: string
  startup_with_windows?: boolean
  env?: string
}

interface TaskFormValues {
  id?: string
  name: string
  kind: 'python' | 'command'
  path?: string
  args?: string
  command?: string
  cwd?: string
  env?: string
  timeout_sec?: number
  enabled?: boolean
  once?: boolean
  once_at?: string
  schedule_type: string
  hour?: number
  minute?: number
  weekday?: number
  interval_sec?: number
  cron?: string
  startup_delay_sec?: number
  run_on_start?: boolean
}

const SERVICE_DEFAULTS: ServiceFormValues = {
  name: '',
  mode: 'path',
  health_type: 'tcp',
  health_path: '/',
  startup_with_windows: false,
  env: '',
}

function defaultOnceAt(): string {
  const moment = new Date()
  moment.setDate(moment.getDate() + 1)
  moment.setHours(8, 0, 0, 0)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${moment.getFullYear()}-${pad(moment.getMonth() + 1)}-${pad(moment.getDate())}T${pad(moment.getHours())}:${pad(moment.getMinutes())}`
}

function taskDefaults(): TaskFormValues {
  return {
    id: '',
    name: '',
    kind: 'python',
    path: '',
    args: '',
    command: '',
    cwd: '',
    env: '',
    timeout_sec: 1200,
    enabled: true,
    once: false,
    once_at: defaultOnceAt(),
    schedule_type: 'daily',
    hour: 3,
    minute: 30,
    weekday: 0,
    interval_sec: 3600,
    cron: '30 3 * * *',
    startup_delay_sec: 120,
    run_on_start: true,
  }
}

function cleanLogText(value: unknown): string {
  return String(value || '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r/g, '')
}

function formatLogRow(text: unknown, ts?: unknown): LogRow {
  const clean = cleanLogText(text)
  const hasOwnTs =
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(clean) ||
    /^\[\d{2}:\d{2}:\d{2}\]/.test(clean)
  let tsText = ''
  if (!hasOwnTs) {
    try {
      tsText = new Date(
        typeof ts === 'number' ? ts : Date.now(),
      ).toLocaleTimeString('zh-CN', { hour12: false })
    } catch {
      tsText = ''
    }
  }
  return {
    text: clean,
    error: /error|traceback|exception|failed/i.test(clean),
    ts: tsText ? `[${tsText}] ` : '',
  }
}

function serviceStatusClass(service?: SupervisorService): string {
  if (!service) return ''
  if (!service.running) return 'stopped'
  if (service.healthy === false) return 'unhealthy'
  return 'running'
}

function serviceStatusLabel(service?: SupervisorService): [string, string] {
  if (!service) return ['—', '']
  if (!service.running) return [i18n.t('已停止'), 'default']
  if (service.healthy === false) return [i18n.t('异常'), 'orange']
  return [i18n.t('正常'), 'green']
}

function taskStatusClass(task?: SupervisorTask): string {
  if (!task || !task.enabled) return ''
  if (task.running) return 'running'
  const result = task.state?.last_result
  if (result === 'failed' || result === 'timeout') return 'unhealthy'
  if (result === 'ok') return 'running'
  return ''
}

function taskStatusLabel(task?: SupervisorTask): [string, string] {
  if (!task) return ['—', 'default']
  if (!task.enabled) return [i18n.t('已禁用'), 'default']
  if (task.running) return [i18n.t('运行中'), 'green']
  const result = task.state?.last_result
  if (result === 'failed') return [i18n.t('失败'), 'red']
  if (result === 'timeout') return [i18n.t('超时'), 'red']
  if (result === 'stopped') return [i18n.t('已停止'), 'orange']
  if (result === 'ok') return [i18n.t('上次成功'), 'green']
  return [i18n.t('等待'), 'default']
}

function taskLastLabel(task?: SupervisorTask): string {
  const result = task?.state?.last_result
  if (!result) return i18n.t('未运行')
  const labels: Record<string, string> = {
    ok: i18n.t('成功'),
    failed: i18n.t('失败'),
    timeout: i18n.t('超时'),
    stopped: i18n.t('已停止'),
    skipped: i18n.t('跳过'),
  }
  const when = task?.state?.last_run ? String(task.state.last_run).slice(5) : ''
  return `${labels[result] || result}${when ? ` ${when}` : ''}`
}

function parseEnv(raw?: string): Record<string, string> {
  const text = String(raw || '').trim()
  if (!text) return {}
  const value = JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(i18n.t('环境变量必须是 JSON 对象'))
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      String(item),
    ]),
  )
}

function defaultServiceHost(): string {
  try {
    return new URL(window.location.origin).hostname.replace(/^\[|\]$/g, '') || '127.0.0.1'
  } catch {
    return '127.0.0.1'
  }
}

function taskScheduleToForm(schedule?: SupervisorTaskSchedule): TaskFormValues {
  const base = taskDefaults()
  if (!schedule) return base
  const once = schedule.type === 'once'
  return {
    ...base,
    once,
    once_at: once ? String(schedule.at || '').slice(0, 16) : base.once_at,
    schedule_type: once ? 'daily' : schedule.type || 'daily',
    hour: Number(schedule.hour ?? base.hour),
    minute: Number(schedule.minute ?? base.minute),
    weekday: Number(schedule.weekday ?? base.weekday),
    interval_sec: Number(schedule.interval_sec ?? base.interval_sec),
    cron: schedule.cron || base.cron,
    startup_delay_sec: Number(schedule.startup_delay_sec ?? base.startup_delay_sec),
    run_on_start: schedule.run_on_start !== false,
  }
}

export default function SupervisorPanel({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const { message, modal } = AntdApp.useApp()
  const queryClient = useQueryClient()
  const [pane, setPane] = useState<PaneKind>('service')
  const [selectedService, setSelectedService] = useState<string | null>(null)
  const [selectedTask, setSelectedTask] = useState<string | null>(null)
  const [logs, setLogs] = useState<LogRow[]>([])
  const [logLoading, setLogLoading] = useState(false)
  const [logError, setLogError] = useState('')
  const [paused, setPaused] = useState(false)
  const [liveConnected, setLiveConnected] = useState(false)
  const [busy, setBusy] = useState('')

  const [serviceOpen, setServiceOpen] = useState(false)
  const [editingService, setEditingService] = useState<string | null>(null)
  const [serviceError, setServiceError] = useState('')
  const [savingService, setSavingService] = useState(false)
  const [serviceForm] = Form.useForm<ServiceFormValues>()
  const serviceMode = Form.useWatch('mode', serviceForm)
  const serviceHealthType = Form.useWatch('health_type', serviceForm)

  const [taskOpen, setTaskOpen] = useState(false)
  const [editingTask, setEditingTask] = useState<string | null>(null)
  const [taskError, setTaskError] = useState('')
  const [savingTask, setSavingTask] = useState(false)
  const [taskForm] = Form.useForm<TaskFormValues>()
  const taskOnce = Form.useWatch('once', taskForm)
  const taskKind = Form.useWatch('kind', taskForm)
  const taskScheduleType = Form.useWatch('schedule_type', taskForm)

  const consoleRef = useRef<HTMLPreElement | null>(null)
  const autoScrollRef = useRef(true)
  const logEpochRef = useRef(0)
  const selectionRef = useRef({ pane, selectedService, selectedTask })
  selectionRef.current = { pane, selectedService, selectedTask }
  const pausedRef = useRef(paused)
  pausedRef.current = paused

  const servicesQuery = useQuery({
    queryKey: ['supervisor-services'],
    queryFn: listServices,
    enabled: active,
    refetchInterval: active ? 5000 : false,
  })
  const programsQuery = useQuery({
    queryKey: ['supervisor-programs'],
    queryFn: listPrograms,
    enabled: active,
  })
  const tasksQuery = useQuery({
    queryKey: ['supervisor-tasks'],
    queryFn: listTasks,
    enabled: active,
    refetchInterval: active ? 5000 : false,
  })
  const services = servicesQuery.data || []
  const programs = programsQuery.data || []
  const tasks = tasksQuery.data || []

  const selectedServiceData = useMemo(
    () => services.find((item) => item.name === selectedService),
    [services, selectedService],
  )
  const selectedTaskData = useMemo(
    () => tasks.find((item) => item.id === selectedTask),
    [tasks, selectedTask],
  )

  const sortedServices = useMemo(
    () => [...services].sort((a, b) => String(a.name).localeCompare(String(b.name))),
    [services],
  )
  const sortedTasks = useMemo(
    () => [...tasks].sort((a, b) => String(a.name).localeCompare(String(b.name))),
    [tasks],
  )

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['supervisor-services'] })
    void queryClient.invalidateQueries({ queryKey: ['supervisor-programs'] })
    void queryClient.invalidateQueries({ queryKey: ['supervisor-tasks'] })
  }

  // 首次进入 / 数据变化后保证有可选项。
  useEffect(() => {
    if (!active) return
    if (pane === 'service') {
      if (selectedService && services.some((item) => item.name === selectedService)) return
      const preferred =
        sortedServices.find((item) => item.running) || sortedServices[0]
      if (preferred) {
        setSelectedService(preferred.name)
      } else if (sortedTasks.length) {
        setPane('task')
        setSelectedTask(sortedTasks[0].id)
      }
    } else {
      if (selectedTask && tasks.some((item) => item.id === selectedTask)) return
      if (sortedTasks.length) {
        setSelectedTask(sortedTasks[0].id)
      } else if (sortedServices.length) {
        setPane('service')
        setSelectedService(
          sortedServices.find((item) => item.running)?.name || sortedServices[0].name,
        )
      }
    }
  }, [active, pane, selectedService, selectedTask, services, tasks, sortedServices, sortedTasks])

  // 加载选中项的历史日志。
  useEffect(() => {
    if (!active) return
    const key = pane === 'service' ? selectedService : selectedTask
    if (!key) {
      setLogs([])
      setLogLoading(false)
      setLogError('')
      return
    }
    const epoch = ++logEpochRef.current
    setLogLoading(true)
    setLogError('')
    autoScrollRef.current = true
    const request = pane === 'service' ? getServiceLogs(key, 500) : getTaskLogs(key, 500)
    request
      .then((lines) => {
        if (epoch !== logEpochRef.current) return
        setLogs(lines.map((line) => formatLogRow(line)))
        setLogLoading(false)
      })
      .catch((error: unknown) => {
        if (epoch !== logEpochRef.current) return
        setLogs([])
        setLogLoading(false)
        setLogError(error instanceof Error ? error.message : t('读取日志失败'))
      })
  }, [active, pane, selectedService, selectedTask])

  // 实时事件：状态刷新 + 当前选中项的增量日志。
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    let stopped = false
    let waitTimer: number | undefined

    const handleEvent = (event: SupervisorEvent) => {
      const selection = selectionRef.current
      if (event.type === 'status') {
        void queryClient.invalidateQueries({ queryKey: ['supervisor-services'] })
        void queryClient.invalidateQueries({ queryKey: ['supervisor-programs'] })
        return
      }
      if (event.type === 'task-status') {
        void queryClient.invalidateQueries({ queryKey: ['supervisor-tasks'] })
        return
      }
      if (event.type === 'task-log') {
        if (pausedRef.current) return
        if (selection.pane !== 'task' || event.task !== selection.selectedTask) return
        setLogs((previous) => {
          const next = [...previous, formatLogRow(event.line, event.ts)]
          return next.length > 1500 ? next.slice(-1500) : next
        })
        return
      }
      if (event.type === 'log') {
        if (pausedRef.current) return
        if (selection.pane !== 'service' || event.name !== selection.selectedService) return
        setLogs((previous) => {
          const next = [...previous, formatLogRow(event.line, event.ts)]
          return next.length > 1500 ? next.slice(-1500) : next
        })
      }
    }

    const loop = async () => {
      while (!stopped && !controller.signal.aborted) {
        try {
          await streamSupervisorEvents(handleEvent, controller.signal, () => {
            if (!stopped) setLiveConnected(true)
          })
          setLiveConnected(false)
        } catch {
          if (controller.signal.aborted) return
          setLiveConnected(false)
        }
        if (stopped) return
        await new Promise<void>((resolve) => {
          waitTimer = window.setTimeout(resolve, 3000)
          controller.signal.addEventListener(
            'abort',
            () => {
              window.clearTimeout(waitTimer)
              resolve()
            },
            { once: true },
          )
        })
      }
    }
    void loop()

    return () => {
      stopped = true
      controller.abort()
      if (waitTimer) window.clearTimeout(waitTimer)
      setLiveConnected(false)
    }
  }, [active, queryClient])

  useEffect(() => {
    if (!autoScrollRef.current) return
    const frame = window.requestAnimationFrame(() => {
      const node = consoleRef.current
      if (node) node.scrollTop = node.scrollHeight
    })
    return () => window.cancelAnimationFrame(frame)
  }, [logs])

  const handleLogScroll = () => {
    const node = consoleRef.current
    if (!node) return
    autoScrollRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80
  }

  const selectService = (name: string) => {
    setPane('service')
    setSelectedService(name)
    setSelectedTask(null)
    setLogs([])
    setLogError('')
  }

  const selectTask = (id: string) => {
    setPane('task')
    setSelectedTask(id)
    setSelectedService(null)
    setLogs([])
    setLogError('')
  }

  const confirm = (title: string, content: string): Promise<boolean> =>
    new Promise((resolve) => {
      modal.confirm({
        title,
        content,
        okText: t('删除'),
        cancelText: t('取消'),
        okButtonProps: { danger: true },
        onOk: () => resolve(true),
        onCancel: () => resolve(false),
      })
    })

  const actService = async (action: 'start' | 'stop' | 'restart') => {
    if (!selectedService) return
    setBusy(`service:${action}`)
    try {
      const result = await serviceAction(selectedService, action)
      const labels = { start: t('启动'), stop: t('停止'), restart: t('重启') }
      message.success(
        result.ok
          ? t('{{action}}成功：{{name}}', { action: labels[action], name: selectedService })
          : t('{{action}}未执行：{{name}}', { action: labels[action], name: selectedService }),
      )
      refreshAll()
    } catch (error) {
      message.error(t('操作失败：{{error}}', {
        error: error instanceof Error ? error.message : t('请求失败'),
      }))
    } finally {
      setBusy('')
    }
  }

  const deleteService = async (name: string) => {
    if (!(await confirm(
      t('删除服务「{{name}}」？', { name }),
      t('只会移除配置，不会删除项目文件。'),
    ))) return
    setBusy(`service:delete:${name}`)
    try {
      await removeProgram(name)
      message.success(t('已删除 {{name}}', { name }))
      setSelectedService(null)
      refreshAll()
    } catch (error) {
      message.error(t('删除失败：{{error}}', {
        error: error instanceof Error ? error.message : t('请求失败'),
      }))
    } finally {
      setBusy('')
    }
  }

  const actTask = async (action: 'run' | 'stop' | 'toggle') => {
    if (!selectedTaskData) return
    setBusy(`task:${action}`)
    try {
      if (action === 'run') {
        const result = await runTask(selectedTaskData.id)
        message.success(result.started
          ? t('已开始运行 {{name}}', { name: selectedTaskData.name })
          : t('任务已在运行'))
      } else if (action === 'stop') {
        const result = await stopTask(selectedTaskData.id)
        message.success(result.stopped
          ? t('已请求停止 {{name}}', { name: selectedTaskData.name })
          : t('任务未在运行'))
      } else {
        await updateTask(selectedTaskData.id, { enabled: !selectedTaskData.enabled })
        message.success(t('{{state}} {{name}}', {
          state: selectedTaskData.enabled ? t('已禁用') : t('已启用'),
          name: selectedTaskData.name,
        }))
      }
      refreshAll()
    } catch (error) {
      message.error(t('操作失败：{{error}}', {
        error: error instanceof Error ? error.message : t('请求失败'),
      }))
    } finally {
      setBusy('')
    }
  }

  const deleteTask = async (task: SupervisorTask) => {
    if (!(await confirm(
      t('删除计划任务「{{name}}」？', { name: task.name }),
      t('日志会保留，配置会被移除。'),
    ))) return
    setBusy(`task:delete:${task.id}`)
    try {
      await removeTask(task.id)
      message.success(t('已删除任务 {{name}}', { name: task.name }))
      setSelectedTask(null)
      refreshAll()
    } catch (error) {
      message.error(t('删除失败：{{error}}', {
        error: error instanceof Error ? error.message : t('请求失败'),
      }))
    } finally {
      setBusy('')
    }
  }

  const openServiceModal = (name: string | null) => {
    serviceForm.resetFields()
    if (name) {
      const program: SupervisorProgram | undefined =
        programs.find((item) => item.name === name) ||
        (selectedServiceData && selectedServiceData.name === name
          ? (selectedServiceData as unknown as SupervisorProgram)
          : undefined)
      const source = program || ({} as SupervisorProgram)
      const mode: 'path' | 'command' =
        source.command && !source.path ? 'command' : 'path'
      serviceForm.setFieldsValue({
        name,
        display_name: source.display_name || '',
        mode,
        path: source.path || '',
        args: source.args || '',
        command: source.command || '',
        cwd: source.cwd || '',
        port: source.port ?? null,
        url: source.url || '',
        health_type: (source.health?.type as ServiceFormValues['health_type']) || 'tcp',
        health_path: source.health?.path || '/',
        startup_with_windows: Boolean(source.startup_with_windows),
        env:
          source.env && Object.keys(source.env).length
            ? JSON.stringify(source.env, null, 2)
            : '',
      })
    } else {
      serviceForm.setFieldsValue({ ...SERVICE_DEFAULTS })
    }
    setEditingService(name)
    setServiceError('')
    setServiceOpen(true)
  }

  const saveService = async () => {
    let values: ServiceFormValues
    try {
      values = await serviceForm.validateFields()
    } catch {
      return
    }
    setSavingService(true)
    setServiceError('')
    try {
      const env = parseEnv(values.env)
      const name = String(values.name || '').trim()
      if (!name) throw new Error(t('服务名称不能为空'))
      const mode = values.mode === 'command' ? 'command' : 'path'
      const path = String(values.path || '').trim()
      const command = String(values.command || '').trim()
      if (mode === 'path' && !path) throw new Error(t('程序路径不能为空'))
      if (mode === 'command' && !command) throw new Error(t('命令行不能为空'))
      const port =
        values.port === null || values.port === undefined
          ? null
          : Number(values.port)
      if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        throw new Error(t('端口必须在 1-65535 之间'))
      }
      const healthType = values.health_type || 'tcp'
      const body: Record<string, unknown> = {
        name,
        display_name: String(values.display_name || '').trim() || name,
        cwd: String(values.cwd || '').trim(),
        env,
        startup_with_windows: Boolean(values.startup_with_windows),
        health: {
          type: healthType,
          timeout: 30,
          ...(healthType === 'http'
            ? { path: String(values.health_path || '').trim() || '/' }
            : {}),
        },
        url:
          String(values.url || '').trim() ||
          (port ? `http://${defaultServiceHost()}:${port}` : ''),
      }
      if (port) body.port = port
      if (mode === 'command') {
        body.kind = 'command'
        body.command = command
        body.path = ''
        body.args = ''
      } else {
        const lower = path.toLowerCase()
        body.kind = lower.endsWith('.py')
          ? 'python'
          : lower.endsWith('.bat') || lower.endsWith('.cmd')
            ? 'bat'
            : lower.endsWith('.exe')
              ? 'exe'
              : 'command'
        body.path = path
        body.args = String(values.args || '').trim()
        body.command = ''
      }

      if (editingService) {
        await updateProgram(editingService, body)
        message.success(t('已更新 {{name}}', { name }))
      } else {
        await addProgram(body)
        message.success(t('已添加 {{name}}', { name }))
      }
      setServiceOpen(false)
      refreshAll()
      setPane('service')
      setSelectedService(name)
      setSelectedTask(null)
    } catch (error) {
      if ((error as { errorFields?: unknown })?.errorFields) return
      setServiceError(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSavingService(false)
    }
  }

  const openTaskModal = (task: SupervisorTask | null) => {
    taskForm.resetFields()
    taskForm.setFieldsValue(
      task
        ? {
            ...taskScheduleToForm(task.schedule),
            id: task.id,
            name: task.name,
            kind: task.kind,
            path: task.path || '',
            args: task.args || '',
            command: task.command || '',
            cwd: task.cwd || '',
            env:
              task.env && Object.keys(task.env).length
                ? JSON.stringify(task.env, null, 2)
                : '',
            timeout_sec: task.timeout_sec || 1200,
            enabled: Boolean(task.enabled),
          }
        : taskDefaults(),
    )
    setEditingTask(task?.id ?? null)
    setTaskError('')
    setTaskOpen(true)
  }

  const saveTask = async () => {
    let values: TaskFormValues
    try {
      values = await taskForm.validateFields()
    } catch {
      return
    }
    setSavingTask(true)
    setTaskError('')
    try {
      const env = parseEnv(values.env)
      const name = String(values.name || '').trim()
      if (!name) throw new Error(t('任务名称不能为空'))
      const kind: 'python' | 'command' = values.kind === 'command' ? 'command' : 'python'
      const path = String(values.path || '').trim()
      const command = String(values.command || '').trim()
      if (kind === 'python' && !path) throw new Error(t('Python 任务需要脚本路径'))
      if (kind === 'command' && !command) throw new Error(t('命令行任务需要 command'))

      let schedule: Record<string, unknown>
      if (values.once) {
        const at = String(values.once_at || '').trim()
        if (!at) throw new Error(t('一次性任务需要选择执行时间'))
        schedule = {
          type: 'once',
          at: at.length === 16 ? `${at}:00` : at,
          run_on_start: true,
        }
      } else {
        schedule = {
          type: values.schedule_type || 'daily',
          hour: Number(values.hour ?? 3),
          minute: Number(values.minute ?? 30),
          weekday: Number(values.weekday ?? 0),
          interval_sec: Number(values.interval_sec ?? 3600),
          cron: String(values.cron || '').trim(),
          run_on_start: Boolean(values.run_on_start),
          startup_delay_sec: Number(values.startup_delay_sec ?? 120),
        }
      }

      const payload: Record<string, unknown> = {
        name,
        enabled: Boolean(values.enabled),
        kind,
        path: kind === 'python' ? path : '',
        args: kind === 'python' ? String(values.args || '').trim() : '',
        command: kind === 'command' ? command : '',
        cwd: String(values.cwd || '').trim(),
        env,
        timeout_sec: Number(values.timeout_sec ?? 1200),
        schedule,
      }
      const desiredId = String(values.id || '').trim()
      if (!editingTask && desiredId) payload.id = desiredId

      const saved = editingTask
        ? await updateTask(editingTask, payload)
        : await addTask(payload)
      message.success(editingTask
        ? t('已更新任务 {{name}}', { name })
        : t('已添加任务 {{name}}', { name }))
      setTaskOpen(false)
      refreshAll()
      setPane('task')
      setSelectedTask(String(saved.id || editingTask || desiredId))
      setSelectedService(null)
    } catch (error) {
      if ((error as { errorFields?: unknown })?.errorFields) return
      setTaskError(error instanceof Error ? error.message : t('保存失败'))
    } finally {
      setSavingTask(false)
    }
  }

  const selectedTitle = pane === 'service'
    ? selectedServiceData?.display_name || selectedServiceData?.name || t('选择服务')
    : selectedTaskData?.name || t('选择计划任务')
  const selectedMeta = pane === 'service'
    ? selectedServiceData
      ? [
          selectedServiceData.name,
          selectedServiceData.kind,
          selectedServiceData.port
            ? t('端口 {{port}}', { port: selectedServiceData.port })
            : '',
          selectedServiceData.url || '',
        ].filter(Boolean).join(' · ')
      : t('左侧选择服务查看实时日志')
    : selectedTaskData
      ? [
          selectedTaskData.schedule_text,
          selectedTaskData.kind,
          selectedTaskData.next_run
            ? t('下次 {{time}}', { time: String(selectedTaskData.next_run).slice(0, 16).replace('T', ' ') })
            : '',
          t('上次 {{value}}', { value: taskLastLabel(selectedTaskData) }),
        ].filter(Boolean).join(' · ')
      : t('左侧选择计划任务查看实时日志')
  const selectedBadge = pane === 'service'
    ? serviceStatusLabel(selectedServiceData)
    : taskStatusLabel(selectedTaskData)
  const selectedClass = pane === 'service'
    ? serviceStatusClass(selectedServiceData)
    : taskStatusClass(selectedTaskData)
  const loadError =
    servicesQuery.error || programsQuery.error || tasksQuery.error || null

  return (
    <div className="ss-sup-panel">
      {loadError && (
        <Alert
          type="error"
          showIcon
          message={t('读取 8804 监管数据失败')}
          description={loadError instanceof Error ? loadError.message : String(loadError)}
          action={
            <Button size="small" onClick={() => refreshAll()}>
              {t('重试')}
            </Button>
          }
        />
      )}

      <div className="ss-sup-layout">
        <div className="ss-sup-list-pane">
          <div className="ss-sup-list-head">
            <div className="ss-sup-tabs">
              <button
                type="button"
                className={`ss-sup-tab${pane === 'service' ? ' active' : ''}`}
                onClick={() => setPane('service')}
              >
                {t('服务')} <span className="ss-sup-count">{services.length}</span>
              </button>
              <button
                type="button"
                className={`ss-sup-tab${pane === 'task' ? ' active' : ''}`}
                onClick={() => setPane('task')}
              >
                {t('计划任务')} <span className="ss-sup-count">{tasks.length}</span>
              </button>
            </div>
            <Button
              size="small"
              type="primary"
              icon={<Plus size={13} />}
              onClick={() => (pane === 'service' ? openServiceModal(null) : openTaskModal(null))}
            >
              {t('添加')}
            </Button>
          </div>

          <div className="ss-sup-list">
            {pane === 'service' ? (
              servicesQuery.isLoading ? (
                <div className="ss-sup-center"><Spin size="small" /></div>
              ) : sortedServices.length ? (
                sortedServices.map((service) => {
                  const [label] = serviceStatusLabel(service)
                  return (
                    <button
                      key={service.name}
                      type="button"
                      className={`ss-sup-item${selectedService === service.name && pane === 'service' ? ' active' : ''}`}
                      onClick={() => selectService(service.name)}
                    >
                      <span className={`ss-sup-dot ${serviceStatusClass(service)}`} />
                      <span className="ss-sup-item-main">
                        <span className="ss-sup-item-name">
                          {service.display_name || service.name}
                        </span>
                        <span className="ss-sup-item-meta">
                          {[
                            service.name,
                            service.port ? t('端口 {{port}}', { port: service.port }) : '',
                            !service.running
                              ? t('已停止')
                              : service.healthy === false
                                ? t('异常')
                                : t('运行中'),
                          ].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      <span className="ss-sup-item-state">{label}</span>
                    </button>
                  )
                })
              ) : (
                <div className="ss-sup-center">{t('暂无托管服务')}</div>
              )
            ) : tasksQuery.isLoading ? (
              <div className="ss-sup-center"><Spin size="small" /></div>
            ) : sortedTasks.length ? (
              sortedTasks.map((task) => {
                const [label] = taskStatusLabel(task)
                return (
                  <button
                    key={task.id}
                    type="button"
                    className={`ss-sup-item${selectedTask === task.id && pane === 'task' ? ' active' : ''}`}
                    onClick={() => selectTask(task.id)}
                  >
                    <span className={`ss-sup-dot ${taskStatusClass(task)}`} />
                    <span className="ss-sup-item-main">
                      <span className="ss-sup-item-name">{task.name}</span>
                      <span className="ss-sup-item-meta">
                        {[task.schedule_text || '', taskLastLabel(task)].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <span className="ss-sup-item-state">{label}</span>
                  </button>
                )
              })
            ) : (
              <div className="ss-sup-center">{t('暂无计划任务')}</div>
            )}
          </div>
        </div>

        <div className="ss-sup-log-pane">
          <div className="ss-sup-log-head">
            <div className="ss-sup-log-title">
              <span className={`ss-sup-dot ${selectedClass}`} />
              <div className="ss-sup-log-title-main">
                <strong>{selectedTitle}</strong>
                <span>{selectedMeta}</span>
              </div>
              {(selectedServiceData || selectedTaskData) && (
                <Tag color={selectedBadge[1]}>{selectedBadge[0]}</Tag>
              )}
            </div>
            <Space size={4} wrap>
              {pane === 'service' ? (
                <>
                  <Button
                    size="small"
                    icon={<Play size={13} />}
                    disabled={!selectedServiceData || selectedServiceData.running}
                    loading={busy === 'service:start'}
                    onClick={() => void actService('start')}
                  >
                    {t('启动')}
                  </Button>
                  <Button
                    size="small"
                    icon={<Square size={13} />}
                    disabled={!selectedServiceData?.running}
                    loading={busy === 'service:stop'}
                    onClick={() => void actService('stop')}
                  >
                    {t('停止')}
                  </Button>
                  <Button
                    size="small"
                    icon={<RotateCw size={13} />}
                    disabled={!selectedServiceData}
                    loading={busy === 'service:restart'}
                    onClick={() => void actService('restart')}
                  >
                    {t('重启')}
                  </Button>
                  <Button
                    size="small"
                    icon={<Pencil size={13} />}
                    disabled={!selectedServiceData}
                    onClick={() => selectedService && openServiceModal(selectedService)}
                  >
                    {t('编辑')}
                  </Button>
                  <Button
                    size="small"
                    danger
                    icon={<Trash2 size={13} />}
                    disabled={!selectedServiceData}
                    loading={busy.startsWith('service:delete:')}
                    onClick={() => selectedService && void deleteService(selectedService)}
                  >
                    {t('删除')}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    size="small"
                    icon={<Play size={13} />}
                    disabled={!selectedTaskData || selectedTaskData.running || !selectedTaskData.enabled}
                    loading={busy === 'task:run'}
                    onClick={() => void actTask('run')}
                  >
                    {t('运行')}
                  </Button>
                  <Button
                    size="small"
                    icon={<Square size={13} />}
                    disabled={!selectedTaskData?.running}
                    loading={busy === 'task:stop'}
                    onClick={() => void actTask('stop')}
                  >
                    {t('停止')}
                  </Button>
                  <Button
                    size="small"
                    disabled={!selectedTaskData}
                    loading={busy === 'task:toggle'}
                    onClick={() => void actTask('toggle')}
                  >
                    {selectedTaskData?.enabled ? t('禁用') : t('启用')}
                  </Button>
                  <Button
                    size="small"
                    icon={<Pencil size={13} />}
                    disabled={!selectedTaskData}
                    onClick={() => selectedTaskData && openTaskModal(selectedTaskData)}
                  >
                    {t('编辑')}
                  </Button>
                  <Button
                    size="small"
                    danger
                    icon={<Trash2 size={13} />}
                    disabled={!selectedTaskData}
                    loading={busy.startsWith('task:delete:')}
                    onClick={() => selectedTaskData && void deleteTask(selectedTaskData)}
                  >
                    {t('删除')}
                  </Button>
                </>
              )}
            </Space>
          </div>

          <div className="ss-sup-log-toolbar">
            <span className={`ss-sup-live ${liveConnected ? 'online' : 'offline'}`}>
              {liveConnected ? t('实时连接') : t('重连中…')}
            </span>
            <span className="ss-sup-log-stats">
              {t('{{count}} 行', { count: logs.length })} · {paused ? t('已暂停') : t('实时')}
            </span>
            <Space size={4}>
              <Button
                size="small"
                icon={paused ? <Play size={12} /> : <Pause size={12} />}
                onClick={() => setPaused((value) => !value)}
              >
                {paused ? t('继续') : t('暂停')}
              </Button>
              <Button size="small" icon={<Eraser size={12} />} onClick={() => setLogs([])}>
                {t('清空')}
              </Button>
            </Space>
          </div>

          <pre className="ss-sup-console" ref={consoleRef} onScroll={handleLogScroll}>
            {logLoading ? (
              <span className="console-empty">{t('加载最近日志…')}</span>
            ) : logError ? (
              <span className="console-empty">{t('读取日志失败：{{error}}', { error: logError })}</span>
            ) : logs.length ? (
              logs.map((row, index) => (
                <span key={index} className={`line${row.error ? ' error' : ''}`}>
                  {row.ts && <span className="ts">{row.ts}</span>}
                  {row.text}
                </span>
              ))
            ) : (
              <span className="console-empty">
                {pane === 'service'
                  ? t('（暂无日志，等待实时输出…）')
                  : t('（暂无任务日志，运行一次后显示）')}
              </span>
            )}
          </pre>
        </div>
      </div>

      <Modal
        title={editingService ? t('编辑服务 · {{name}}', { name: editingService }) : t('添加服务')}
        open={serviceOpen}
        onCancel={() => setServiceOpen(false)}
        onOk={() => void saveService()}
        okText={t('保存')}
        cancelText={t('取消')}
        confirmLoading={savingService}
        width={680}
        forceRender
      >
        <Form form={serviceForm} layout="vertical" requiredMark={false}>
          <Space wrap size={12} style={{ width: '100%' }}>
            <Form.Item
              name="name"
              label={t('服务名称')}
              rules={[{ required: true, message: t('服务名称不能为空') }]}
              style={{ minWidth: 220 }}
            >
              <Input disabled={Boolean(editingService)} placeholder={t('例如 MyService')} />
            </Form.Item>
            <Form.Item name="display_name" label={t('显示名称')} style={{ minWidth: 220 }}>
              <Input placeholder={t('留空则同服务名称')} />
            </Form.Item>
          </Space>
          <Space wrap size={12} style={{ width: '100%' }}>
            <Form.Item name="mode" label={t('启动方式')} style={{ minWidth: 180 }}>
              <Select
                options={[
                  { value: 'path', label: t('程序路径 + 参数') },
                  { value: 'command', label: t('命令行') },
                ]}
              />
            </Form.Item>
            <Form.Item name="port" label={t('端口')}>
              <InputNumber min={1} max={65535} placeholder={t('可选')} />
            </Form.Item>
            <Form.Item name="url" label={t('访问地址')} style={{ minWidth: 220 }}>
              <Input placeholder={t('留空则按端口生成')} />
            </Form.Item>
          </Space>
          {serviceMode === 'command' ? (
            <Form.Item
              name="command"
              label={t('命令行')}
              rules={[{ required: true, message: t('命令行不能为空') }]}
            >
              <Input placeholder={t('例如 node start.js 或 python main.py --port 9001')} />
            </Form.Item>
          ) : (
            <>
              <Form.Item
                name="path"
                label={t('程序路径')}
                rules={[{ required: true, message: t('程序路径不能为空') }]}
              >
                <Input placeholder="main.py / D:\\app\\server.exe / start.bat" />
              </Form.Item>
              <Form.Item name="args" label={t('启动参数')}>
                <Input placeholder={t('--port 9001（程序路径模式）')} />
              </Form.Item>
            </>
          )}
          <Space wrap size={12} style={{ width: '100%' }}>
            <Form.Item name="cwd" label={t('工作目录')} style={{ minWidth: 260 }}>
              <Input placeholder={t('绝对路径或相对项目根目录')} />
            </Form.Item>
            <Form.Item name="health_type" label={t('健康检查')} style={{ minWidth: 160 }}>
              <Select
                options={[
                  { value: 'tcp', label: 'TCP' },
                  { value: 'http', label: 'HTTP' },
                  { value: 'none', label: t('不检查') },
                ]}
              />
            </Form.Item>
            {serviceHealthType === 'http' && (
              <Form.Item name="health_path" label={t('HTTP 健康路径')}>
                <Input placeholder="/" />
              </Form.Item>
            )}
          </Space>
          <Form.Item name="startup_with_windows" label={t('随 Windows / 启动器自启')} valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item
            name="env"
            label={t('环境变量（JSON，可选）')}
            rules={[
              {
                validator: (_, value) => {
                  if (!value) return Promise.resolve()
                  try {
                    const parsed = JSON.parse(value)
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                      return Promise.reject(new Error(t('环境变量必须是 JSON 对象')))
                    }
                    return Promise.resolve()
                  } catch {
                    return Promise.reject(new Error(t('环境变量必须是合法 JSON')))
                  }
                },
              },
            ]}
          >
            <Input.TextArea rows={3} placeholder='{"NODE_ENV":"production"}' />
          </Form.Item>
        </Form>
        {serviceError && (
          <Alert type="error" showIcon message={serviceError} style={{ marginTop: 8 }} />
        )}
      </Modal>

      <Modal
        title={editingTask ? t('编辑任务 · {{id}}', { id: editingTask }) : t('添加计划任务')}
        open={taskOpen}
        onCancel={() => setTaskOpen(false)}
        onOk={() => void saveTask()}
        okText={t('保存')}
        cancelText={t('取消')}
        confirmLoading={savingTask}
        width={720}
        forceRender
      >
        <Form form={taskForm} layout="vertical" requiredMark={false}>
          <Space wrap size={12} style={{ width: '100%' }}>
            <Form.Item name="id" label={t('任务 ID')} style={{ minWidth: 180 }}>
              <Input disabled={Boolean(editingTask)} placeholder={t('留空自动生成')} />
            </Form.Item>
            <Form.Item
              name="name"
              label={t('显示名称')}
              rules={[{ required: true, message: t('任务名称不能为空') }]}
              style={{ minWidth: 220 }}
            >
              <Input placeholder={t('例如 每日备份')} />
            </Form.Item>
            <Form.Item name="kind" label={t('执行方式')} style={{ minWidth: 160 }}>
              <Select
                options={[
                  { value: 'python', label: t('Python 脚本') },
                  { value: 'command', label: t('命令行') },
                ]}
              />
            </Form.Item>
            <Form.Item name="timeout_sec" label={t('超时（秒）')}>
              <InputNumber min={10} max={86400} />
            </Form.Item>
          </Space>
          {taskKind === 'command' ? (
            <Form.Item
              name="command"
              label={t('命令行')}
              rules={[{ required: true, message: t('命令行任务需要 command') }]}
            >
              <Input placeholder={t('例如 node backup.js 或 powershell -File backup.ps1')} />
            </Form.Item>
          ) : (
            <>
              <Form.Item
                name="path"
                label={t('脚本路径')}
                rules={[{ required: true, message: t('Python 任务需要脚本路径') }]}
              >
                <Input placeholder={t('scripts/ssl_renew.py 或绝对路径')} />
              </Form.Item>
              <Form.Item name="args" label={t('脚本参数')}>
                <Input placeholder={t('--force（可留空）')} />
              </Form.Item>
            </>
          )}
          <Form.Item name="cwd" label={t('工作目录')}>
            <Input placeholder={t('留空为项目根目录')} />
          </Form.Item>
          <Space wrap size={20} style={{ marginBottom: 8 }}>
            <Form.Item name="once" label={t('一次性任务')} valuePropName="checked" style={{ marginBottom: 8 }}>
              <Switch />
            </Form.Item>
            <Form.Item name="enabled" label={t('启用')} valuePropName="checked" style={{ marginBottom: 8 }}>
              <Switch />
            </Form.Item>
          </Space>
          {taskOnce ? (
            <Form.Item
              name="once_at"
              label={t('一次性执行时间')}
              rules={[{ required: true, message: t('请选择执行时间') }]}
            >
              <Input type="datetime-local" />
            </Form.Item>
          ) : (
            <>
              <Space wrap size={12} style={{ width: '100%' }}>
                <Form.Item name="schedule_type" label={t('调度方式')} style={{ minWidth: 170 }}>
                  <Select
                    options={[
                      { value: 'manual', label: t('仅手动') },
                      { value: 'startup', label: t('8804 启动时') },
                      { value: 'interval', label: t('固定间隔') },
                      { value: 'daily', label: t('每天') },
                      { value: 'weekly', label: t('每周') },
                      { value: 'cron', label: t('Cron 表达式') },
                    ]}
                  />
                </Form.Item>
                {(taskScheduleType === 'daily' || taskScheduleType === 'weekly') && (
                  <Form.Item name="hour" label={t('小时')}>
                    <InputNumber min={0} max={23} />
                  </Form.Item>
                )}
                {(taskScheduleType === 'daily' || taskScheduleType === 'weekly') && (
                  <Form.Item name="minute" label={t('分钟')}>
                    <InputNumber min={0} max={59} />
                  </Form.Item>
                )}
                {taskScheduleType === 'weekly' && (
                  <Form.Item name="weekday" label={t('星期')}>
                    <Select
                      options={[
                        { value: 0, label: t('周一') },
                        { value: 1, label: t('周二') },
                        { value: 2, label: t('周三') },
                        { value: 3, label: t('周四') },
                        { value: 4, label: t('周五') },
                        { value: 5, label: t('周六') },
                        { value: 6, label: t('周日') },
                      ]}
                    />
                  </Form.Item>
                )}
                {taskScheduleType === 'interval' && (
                  <Form.Item name="interval_sec" label={t('间隔（秒）')}>
                    <InputNumber min={30} max={31536000} />
                  </Form.Item>
                )}
                {taskScheduleType === 'startup' && (
                  <Form.Item name="startup_delay_sec" label={t('启动后延迟（秒）')}>
                    <InputNumber min={0} max={86400} />
                  </Form.Item>
                )}
                {taskScheduleType === 'cron' && (
                  <Form.Item name="cron" label={t('Cron（分 时 日 月 周）')} style={{ minWidth: 240 }}>
                    <Input placeholder="30 3 * * *" />
                  </Form.Item>
                )}
              </Space>
              {['interval', 'daily', 'weekly', 'cron'].includes(taskScheduleType) && (
                <Form.Item
                  name="run_on_start"
                  label={t('8804 启动时补跑（错过计划时间后）')}
                  valuePropName="checked"
                >
                  <Switch />
                </Form.Item>
              )}
            </>
          )}
          <Form.Item
            name="env"
            label={t('环境变量（JSON，可选）')}
            rules={[
              {
                validator: (_, value) => {
                  if (!value) return Promise.resolve()
                  try {
                    const parsed = JSON.parse(value)
                    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                      return Promise.reject(new Error(t('环境变量必须是 JSON 对象')))
                    }
                    return Promise.resolve()
                  } catch {
                    return Promise.reject(new Error(t('环境变量必须是合法 JSON')))
                  }
                },
              },
            ]}
          >
            <Input.TextArea rows={3} placeholder='{"KEY":"value"}' />
          </Form.Item>
        </Form>
        {taskError && (
          <Alert type="error" showIcon message={taskError} style={{ marginTop: 8 }} />
        )}
      </Modal>
    </div>
  )
}
