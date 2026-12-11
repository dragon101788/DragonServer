import { Outlet } from 'react-router-dom'

/**
 * 全局外壳只负责路由出口。
 * 文件浏览器的路径条、目录树、状态信息全部由 FilesView 按视图自行组织，
 * 避免 iframe / 移动端被固定 header 和侧栏占用空间。
 */
export default function AppShell() {
  return <Outlet />
}
