// EmptyState: the one pattern for no-data / no-result / denied blocks
// (icon + title + body + optional primary action), lifted from the Audit
// trail's inline block so every surface renders empties the same way.
// `compact` is for list rows and detail subsections, where a centred
// page-size block would crowd the surrounding content. Loading states
// are not empties and never render through this component.
import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

interface EmptyStateProps {
  icon?: LucideIcon
  title: string
  body?: string
  action?: ReactNode
  compact?: boolean
}

export default function EmptyState({ icon: Icon, title, body, action, compact = false }: EmptyStateProps) {
  if (compact) {
    return (
      <div className="flex items-center gap-3 px-2 py-3" data-testid="empty-state">
        {Icon && <Icon size={20} className="text-antique shrink-0" aria-hidden="true" />}
        <div className="min-w-0">
          <div className="text-cream text-sm">{title}</div>
          {body && <p className="text-antique text-sm">{body}</p>}
          {action && <div className="mt-2">{action}</div>}
        </div>
      </div>
    )
  }
  return (
    <div className="text-center py-12" data-testid="empty-state">
      {Icon && <Icon size={48} className="mx-auto text-antique mb-4" aria-hidden="true" />}
      <div className="text-cream-dark mb-2">{title}</div>
      {body && <p className="text-antique text-sm">{body}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}
