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
  if (!url || (task.status !== 'running' && task.deliveryStatus !== 'retryable')) return children
  const failed = task.status === 'error'
  return (
    <>
      <img
        ref={generationResultRef<HTMLImageElement>(task.bffRequestId, surface, undefined, true)}
        src={url}
        alt=""
        draggable={false}
        className={
          failed && surface === 'detail'
            ? 'pointer-events-none mx-auto mb-2 max-h-32 max-w-full object-contain'
            : `pointer-events-none size-full ${surface === 'detail' ? 'object-contain' : 'object-cover'}`
        }
      />
      {!(failed && surface === 'detail') && (
        <span className="pointer-events-none absolute bottom-2 right-2 rounded-sm bg-black/55 p-1 text-white">
          {failed ? (
            <Icon name="error" size="xs" />
          ) : (
            <Icon name="loading" size="xs" className="animate-spin" />
          )}
        </span>
      )}
    </>
  )
}
