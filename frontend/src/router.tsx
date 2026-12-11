import { lazy, Suspense } from 'react'
import { Spin } from 'antd'
import { createHashRouter, RouterProvider } from 'react-router-dom'
import AppShell from './components/layout/AppShell'

const FilesView = lazy(() => import('./views/FilesView'))

function FilesPage() {
  return (
    <Suspense
      fallback={
        <div className="dragon-route-loading">
          <Spin />
        </div>
      }
    >
      <FilesView />
    </Suspense>
  )
}

const router = createHashRouter([
  {
    path: '/',
    element: <AppShell />,
    children: [
      { index: true, element: <FilesPage /> },
      { path: '*', element: <FilesPage /> },
    ],
  },
])

export function AppRouter() {
  return <RouterProvider router={router} />
}
