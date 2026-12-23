import { BarChart3, Blocks, BrainCircuit, Code2, FileText, LayoutDashboard, ListTodo, MessageSquareText, Presentation, Settings2, UserRound, WandSparkles } from 'lucide-react'

export const primaryNavigationItems = [
  { label: 'Dashboard', icon: LayoutDashboard },
  { label: 'AI Assistant', icon: MessageSquareText },
  { label: 'My Tasks', icon: ListTodo },
  { label: 'Personal Memory', icon: BrainCircuit },
  { label: 'PDF Tools', icon: FileText },
  { label: 'Image Studio', icon: WandSparkles },
  { label: 'Settings', icon: Settings2 },
]

// These existing workspaces remain available as secondary tools so the
// focused assistant navigation does not make working features unreachable.
export const secondaryNavigationItems = [
  { label: 'Coding Assistant', icon: Code2 },
  { label: 'Presentations', icon: Presentation },
  { label: 'Models', icon: Blocks },
  { label: 'Analytics', icon: BarChart3 },
]

export const accountNavigationItem = { label: 'Account', icon: UserRound }
export const navigationItems = [...primaryNavigationItems, ...secondaryNavigationItems, accountNavigationItem]
