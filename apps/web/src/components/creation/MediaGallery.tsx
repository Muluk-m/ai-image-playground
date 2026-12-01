import type { ReactNode } from 'react'
import ProjectCover from '../../features/canvas/components/ProjectCover'
import { useTranslation } from '../../i18n'
import MediaImage from '../MediaImage'
import { Button } from '../ui/button'
import { Icon } from '../ui/icon'
import { OverflowText } from '../ui/overflowTitle'
import type { CreationReference } from './draft'

export function AssetGallery({
  items,
  selected,
  onToggle,
  onPreview,
}: {
  items: readonly CreationReference[]
  selected: ReadonlySet<string>
  onToggle: (id: string) => void
  onPreview: (item: CreationReference) => void
}) {
  const { t } = useTranslation('composer')
  return (
    <div className="creation-asset-grid">
      {items.map((item) => (
        <div key={item.id} className="creation-asset-tile" data-selected={selected.has(item.id)}>
          <Button
            variant="ghost"
            type="button"
            onClick={() => onPreview(item)}
            aria-label={`${t('studio.preview')} ${item.name}`}
          >
            <MediaImage src={item.src} alt={item.name} loading="lazy" />
            {item.kind === 'video' && (
              <span className="creation-play-badge">
                <Icon name="play" />
              </span>
            )}
          </Button>
          <Button
            variant="secondary"
            className="creation-asset-select"
            aria-label={`${t('studio.select')} ${item.name}`}
            aria-pressed={selected.has(item.id)}
            onClick={() => onToggle(item.id)}
          >
            {selected.has(item.id) && <Icon name="check" />}
          </Button>
        </div>
      ))}
    </div>
  )
}
export interface CreationProject {
  id: string
  name: string
  date: string
  kind: 'image' | 'video' | 'agent'
  cover?: string
}
export function ProjectCardSurface({
  cover,
  name,
  date,
  onOpen,
  menu,
  disabled,
  label,
  selected = false,
  selecting = false,
  onToggleSelect,
  selectAriaLabel,
}: {
  cover: ReactNode
  name: string
  date: ReactNode
  onOpen: () => void
  menu: ReactNode
  disabled?: boolean
  label?: string
  selected?: boolean
  selecting?: boolean
  onToggleSelect?: () => void
  selectAriaLabel?: string
}) {
  return (
    <article
      className="creation-project-card"
      data-selected={selected ? 'true' : undefined}
      data-selecting={selecting ? 'true' : undefined}
    >
      <Button
        variant="ghost"
        type="button"
        className="creation-project-open"
        onClick={selecting && onToggleSelect ? onToggleSelect : onOpen}
        disabled={disabled}
        aria-label={selecting && selectAriaLabel ? selectAriaLabel : label}
        aria-pressed={selecting ? selected : undefined}
      >
        <div className="creation-project-cover">{cover}</div>
        <div className="creation-project-info">
          <OverflowText as="h3" text={name} />
          <p>{date}</p>
        </div>
      </Button>
      {onToggleSelect &&
        (selecting ? (
          <span
            aria-hidden="true"
            className="creation-project-select pointer-events-none inline-flex items-center justify-center"
          >
            {selected && <Icon name="check" size="xs" />}
          </span>
        ) : (
          <Button
            variant="secondary"
            type="button"
            autoTooltip={false}
            className="creation-project-select"
            disabled={disabled}
            aria-label={selectAriaLabel}
            aria-pressed={selected}
            onClick={onToggleSelect}
          >
            {selected && <Icon name="check" size="xs" />}
          </Button>
        ))}
      {!selecting && menu}
    </article>
  )
}
export function ProjectCard({
  project,
  onOpen,
  onMenu,
}: {
  project: CreationProject
  onOpen: () => void
  onMenu: () => void
}) {
  const { t } = useTranslation('composer')
  return (
    <ProjectCardSurface
      name={project.name}
      date={project.date}
      onOpen={onOpen}
      cover={
        <>
          <ProjectCover source={project.cover} chat={project.kind === 'agent'} fit="cover" />
          {project.kind === 'video' && (
            <span className="creation-play-badge">
              <Icon name="play" />
            </span>
          )}
        </>
      }
      menu={
        <Button
          variant="ghost"
          className="creation-project-menu"
          size="icon"
          aria-label={`${t('studio.projectActions')} ${project.name}`}
          onClick={onMenu}
        >
          <Icon name="more" />
        </Button>
      }
    />
  )
}
export function NewProjectCard({ onCreate }: { onCreate: () => void }) {
  const { t } = useTranslation('composer')
  return (
    <article className="creation-project-card">
      <Button variant="ghost" type="button" className="creation-project-open" onClick={onCreate}>
        <div className="creation-project-cover creation-new-project">
          <Icon name="add" />
          <span>{t('studio.start')}</span>
        </div>
        <div className="creation-project-info">
          <h3>{t('studio.newProject')}</h3>
        </div>
      </Button>
    </article>
  )
}
