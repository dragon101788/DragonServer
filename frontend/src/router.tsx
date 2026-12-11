import { createHashRouter, RouterProvider } from 'react-router-dom'
import AppShell from './components/layout/AppShell'
import FilesView from './views/FilesView'

const router = createHashRouter([
  {
    path: '/',
    element: <AppShell />,
    children: [
      { index: true, element: <FilesView /> },
      { path: '*', element: <FilesView /> },
    ],
  },
])

export function AppRouter() {
  return <RouterProvider router={router} />
}
