import type { ReactNode } from 'react'
import { generationResultRef } from '../lib/generationAnalytics'
import { useGenerationPreview } from '../store/generationPreview'
import type { TaskRecord } from '../types'
import { Icon } from './ui/icon'

export function GenerationPreview({
  task,
  surface,
  children,
}: {
  task: TaskRecord
  surface: 'history' | 'detail' | 'library'
  children: ReactNode
}) {
  const url = useGenerationPreview(task.id)
  if (!url) return children
  return (
    <>
      <img
        ref={generationResultRef<HTMLImageElement>(task.bffRequestId, surface, undefined, true)}
        src={url}
        alt=""
        draggable={false}
        className={`pointer-events-none size-full ${surface === 'detail' ? 'object-contain' : 'object-cover'}`}
      />
      <span className="pointer-events-none absolute bottom-2 right-2 rounded-sm bg-black/55 p-1 text-white">
        <Icon name="loading" size="xs" className="animate-spin" />
      </span>
    </>
  )
}
