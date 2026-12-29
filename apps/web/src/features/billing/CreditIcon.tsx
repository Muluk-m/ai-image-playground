import type { CSSProperties } from 'react'
import { cn, Icon } from '../../lib/privateHost'

export function CreditIcon({ className, style }: { className: string; style?: CSSProperties }) {
  return (
    <span className={cn('inline-flex shrink-0', className)} style={style} aria-hidden="true">
      <Icon name="credits" className="h-full w-full" />
    </span>
  )
}
