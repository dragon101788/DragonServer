import { lazy, Suspense } from 'react'
import { Spin } from 'antd'
import { createHashRouter, RouterProvider } from 'react-router-dom'
import AppShell from './components/layout/AppShell'
import RouteErrorPage from './views/RouteErrorPage'

const FilesView = lazy(() => import('./views/FilesView'))
const LoginPage = lazy(() => import('./views/LoginPage'))

function RouteFallback() {
  return (
    <div className="dragon-route-loading">
      <Spin />
    </div>
  )
}

function FilesPage() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <FilesView />
    </Suspense>
  )
}

function LoginRoute() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <LoginPage />
    </Suspense>
  )
}

const router = createHashRouter([
  {
    path: '/',
    element: <AppShell />,
    errorElement: <RouteErrorPage />,
    children: [
      { index: true, element: <FilesPage /> },
      { path: '_login', element: <LoginRoute /> },
      { path: '*', element: <FilesPage /> },
    ],
  },
])

export function AppRouter() {
  return <RouterProvider router={router} />
}
