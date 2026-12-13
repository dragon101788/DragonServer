import { useTranslation } from 'react-i18next'
import { CheckCircle2, Circle, ListTodo, Loader2 } from 'lucide-react'
import type { TodoItem } from './types'

export default function TodoPanel({ todos }: { todos: TodoItem[] }) {
  const { t } = useTranslation()
  if (!todos.length) return null
  const done = todos.filter((item) => item.status === 'completed').length
  return (
    <div className="dragon-todo-panel">
      <div className="dragon-todo-head">
        <ListTodo size={14} />
        <span>{t('任务清单')}</span>
        <span className="dragon-todo-count">
          {done}/{todos.length}
        </span>
      </div>
      <ul className="dragon-todo-list">
        {todos.map((item, index) => {
          const status = item.status || 'pending'
          const text =
            status === 'in_progress' && item.activeForm ? item.activeForm : item.content
          return (
            <li key={`${item.content}-${index}`} className={`dragon-todo-item ${status}`}>
              {status === 'completed' ? (
                <CheckCircle2 size={14} />
              ) : status === 'in_progress' ? (
                <Loader2 size={14} className="dragon-spin" />
              ) : (
                <Circle size={14} />
              )}
              <span>{text}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
