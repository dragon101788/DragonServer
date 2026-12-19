import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Alert, Button, Modal, Select, Spin, message } from 'antd'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { basicSetup } from 'codemirror'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { indentWithTab } from '@codemirror/commands'
import { oneDark } from '@codemirror/theme-one-dark'
import { html } from '@codemirror/lang-html'
import { css } from '@codemirror/lang-css'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { xml } from '@codemirror/lang-xml'
import { python } from '@codemirror/lang-python'
import { sql } from '@codemirror/lang-sql'
import { yaml } from '@codemirror/lang-yaml'
import { Save, X } from 'lucide-react'
import type { Entry } from '../../api/types'
import { isApiError } from '../../api/http'
import { readTextFile, writeTextFile } from '../../api/text'
import { dirname } from '../../api/webdav'
import { invalidateDirs } from '../../cache/dirInvalidation'

const ENCODING_OPTIONS = [
  { label: 'UTF-8', value: 'utf-8' },
  { label: 'UTF-8 (BOM)', value: 'utf-8-sig' },
  { label: 'GB18030 / GBK', value: 'gb18030' },
  { label: 'Big5', value: 'big5' },
  { label: 'UTF-16LE', value: 'utf-16le' },
  { label: 'UTF-16LE (BOM)', value: 'utf-16le-bom' },
  { label: 'UTF-16BE', value: 'utf-16be' },
  { label: 'UTF-16BE (BOM)', value: 'utf-16be-bom' },
]

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index > 0 ? name.slice(index + 1).toLowerCase() : ''
}

/** 按扩展名选择 CodeMirror 语言包；未覆盖的格式按纯文本编辑。 */
function editorLanguage(name: string): Extension[] {
  switch (extensionOf(name)) {
    case 'html':
    case 'htm':
    case 'vue':
    case 'svelte':
      return [html()]
    case 'xml':
    case 'svg':
      return [xml()]
    case 'css':
    case 'scss':
    case 'less':
      return [css()]
    case 'js':
    case 'mjs':
    case 'cjs':
      return [javascript()]
    case 'jsx':
      return [javascript({ jsx: true })]
    case 'ts':
      return [javascript({ typescript: true })]
    case 'tsx':
      return [javascript({ typescript: true, jsx: true })]
    case 'json':
    case 'jsonc':
    case 'jsonl':
    case 'ndjson':
    case 'geojson':
    case 'ipynb':
      return [json()]
    case 'md':
    case 'markdown':
      return [markdown()]
    case 'py':
      return [python()]
    case 'sql':
      return [sql()]
    case 'yml':
    case 'yaml':
      return [yaml()]
    default:
      return []
  }
}

interface TextEditorProps {
  entry: Entry
  onClose: () => void
  onSaved?: () => void
}

/**
 * 在线文本编辑器：全屏浮层 + CodeMirror。
 * 内容读写走 /api/text（按原编码保存），避免 GBK 文件被写成乱码。
 */
export function TextEditor({ entry, onClose, onSaved }: TextEditorProps) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const baseMtimeRef = useRef<number | undefined>(undefined)
  const saveRef = useRef<(force?: boolean) => void>(() => {})

  const [encoding, setEncoding] = useState('utf-8')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)

  const query = useQuery({
    queryKey: ['text-edit', entry.path],
    queryFn: () => readTextFile(entry.path),
    retry: false,
    // 编辑期间不要因为窗口聚焦/重连重新拉取，否则会覆盖正在编辑的内容。
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })

  const encodingOptions = useMemo(() => {
    const list = [...ENCODING_OPTIONS]
    if (encoding && !list.some((item) => item.value === encoding)) {
      list.unshift({ label: t('{{encoding}}（原编码）', { encoding: encoding.toUpperCase() }), value: encoding })
    }
    return list
  }, [encoding, t])

  const save = useCallback(
    async (force = false) => {
      const view = viewRef.current
      if (!view || saving) return
      setSaving(true)
      try {
        const result = await writeTextFile(
          entry.path,
          view.state.doc.toString(),
          encoding,
          baseMtimeRef.current,
          force,
        )
        baseMtimeRef.current = result.mtime
        setDirty(false)
        message.success(t('已保存'))
        void queryClient.invalidateQueries({ queryKey: ['preview-bytes', entry.path] })
        void queryClient.invalidateQueries({ queryKey: ['preview-text', entry.path] })
        invalidateDirs([dirname(entry.path)])
        void queryClient.invalidateQueries({ queryKey: ['quota'] })
        onSaved?.()
      } catch (error) {
        if (isApiError(error) && error.status === 409) {
          Modal.confirm({
            title: t('文件已被其他程序修改'),
            content: t('磁盘上的内容在打开后发生了变化。继续保存会覆盖最新版本。'),
            okText: t('仍然覆盖'),
            okButtonProps: { danger: true },
            cancelText: t('取消'),
            onOk: () => saveRef.current(true),
          })
        } else {
          message.error(error instanceof Error ? error.message : t('保存失败'))
        }
      } finally {
        setSaving(false)
      }
    },
    [encoding, entry.path, onSaved, queryClient, saving, t],
  )

  useEffect(() => {
    saveRef.current = save
  }, [save])

  // 数据到达后创建 CodeMirror 实例；切换文件时整体重建。
  useEffect(() => {
    const host = hostRef.current
    if (!host || !query.data) return
    setEncoding(query.data.encoding)
    baseMtimeRef.current = query.data.mtime
    setDirty(false)

    const state = EditorState.create({
      doc: query.data.text,
      extensions: [
        basicSetup,
        ...editorLanguage(entry.name),
        oneDark,
        EditorView.lineWrapping,
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              saveRef.current(false)
              return true
            },
          },
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) setDirty(true)
        }),
      ],
    })
    const view = new EditorView({ state, parent: host })
    viewRef.current = view
    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [entry.name, entry.path, query.data])

  const requestClose = useCallback(() => {
    if (!dirty) {
      onClose()
      return
    }
    Modal.confirm({
      title: t('放弃未保存的修改？'),
      content: t('关闭后本次修改不会保留。'),
      okText: t('放弃修改'),
      okButtonProps: { danger: true },
      cancelText: t('继续编辑'),
      onOk: onClose,
    })
  }, [dirty, onClose, t])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      // 有弹窗时交给弹窗自己处理，避免叠一层确认框。
      if (document.querySelector('.ant-modal-wrap')) return
      requestClose()
    }
    window.addEventListener('keydown', onKeyDown)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [requestClose])

  const renderBody = () => {
    if (query.isLoading) {
      return (
        <div className="dragon-doc-loading">
          <Spin size="large" />
        </div>
      )
    }
    if (query.isError) {
      return (
        <div className="dragon-doc-loading">
          <Alert
            type="error"
            showIcon
            message={t('打开文件失败')}
            description={query.error instanceof Error ? query.error.message : String(query.error)}
          />
        </div>
      )
    }
    return <div ref={hostRef} className="dragon-text-editor-host" />
  }

  return (
    <div
      className="dragon-doc-viewer dragon-text-editor"
      role="dialog"
      aria-modal="true"
      aria-label={entry.name}
    >
      <div className="dragon-doc-header">
        <span className="dragon-doc-title" title={entry.path}>
          {entry.name}
        </span>
        <div className="dragon-doc-actions">
          {dirty && <span className="dragon-text-editor-dirty">{t('未保存')}</span>}
          <Select
            size="small"
            value={encoding}
            options={encodingOptions}
            onChange={setEncoding}
            popupMatchSelectWidth={false}
            aria-label={t('保存编码')}
          />
          <Button
            type="primary"
            size="small"
            icon={<Save size={15} />}
            loading={saving}
            onClick={() => void save(false)}
          >
            {t('保存')}
          </Button>
          <Button
            type="text"
            icon={<X size={19} />}
            aria-label={t('关闭')}
            onClick={requestClose}
          />
        </div>
      </div>
      <div className="dragon-doc-body dragon-text-editor-body">{renderBody()}</div>
    </div>
  )
}
