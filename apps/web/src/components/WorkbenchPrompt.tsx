import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import AgentSkillBadge from '../features/agent/components/AgentSkillBadge'
import { useAssetSlots } from '../features/agent/components/useAssetSlots'
import { getLeadingAgentSkill } from '../features/agent/lib/agentSkillMentions'
import { referenceImageLimit } from '../features/agent/lib/attachmentUploads'
import { agentComposerFillPrompt, useComposerFillTarget } from '../features/agent/lib/composerFill'
import type { useAgentSkills } from '../features/agent/lib/useAgentSkills'
import {
  type AtMentionValue,
  buildAtMentionGroups,
  buildBatchAtMentionGroups,
  getAssetNamesByImageId,
} from '../features/library/lib/assetMentions'
import { buildTemplateMenuGroups, getSlashTemplateQuery } from '../features/library/lib/templates'
import { useLibraryStore } from '../features/library/store'
import { useTranslation } from '../i18n'
import { batchMentionReferenceIds, batchSharedMax } from '../lib/batchGenerate'
import { getSafeBoundingClientRect } from '../lib/domRect'
import { compressUploadFiles } from '../lib/imageFiles'
import { MAX_IMAGE_BYTES } from '../lib/inputImageLimit'
import { syncMentionTagSelection } from '../lib/promptEditorDom'
import { computePromptHeight } from '../lib/promptHeight'
import {
  createMentionLabels,
  getAtImageQuery,
  getSelectedImageMentionLabel,
  type MentionLabelResolver,
} from '../lib/promptImageMentions'
import { getPromptSlotNames } from '../lib/promptSlots'
import {
  type ReferenceAdmission,
  type ReferenceDraft,
  referenceRefusalMessage,
} from '../lib/referenceDraft'
import { storeImageFromFile, useStore } from '../store'
import type { InputImage } from '../types'
import type { creationModeOf } from './creation/composerMode'
import MediaImage from './MediaImage'
import PromptEditor, { type PromptEditorApi, usePromptEditor } from './PromptEditor'
import SlotValuePopover from './SlotValuePopover'
import SuggestionMenu, { useSuggestionMenu } from './SuggestionMenu'
import { Button } from './ui/button'
import { Icon } from './ui/icon'

interface WorkbenchPromptProps {
  editorRef: RefObject<PromptEditorApi | null>
  imagesRef: RefObject<HTMLDivElement | null>
  attachmentRevision: RefObject<number>
  creationMode: ReturnType<typeof creationModeOf>
  skills: ReturnType<typeof useAgentSkills>
  mentionLabels: MentionLabelResolver
  admission: ReferenceAdmission
  batchMergeLimit: number
  maskPreviewUrl: string
  referencesExpanded: boolean
  isBatchMode: boolean
  toCanvas: boolean
  submitReady: boolean
  submit: () => void
  handlePromoteLoopToShared: (
    index: number,
    insert: boolean,
    range?: { start: number; end: number },
  ) => void
}

// 草稿同步写入 store，光标、候选菜单和文本布局只更新编辑器。
export function WorkbenchPrompt({
  editorRef,
  imagesRef,
  attachmentRevision,
  creationMode,
  skills,
  mentionLabels,
  admission,
  batchMergeLimit,
  maskPreviewUrl,
  referencesExpanded,
  isBatchMode,
  toCanvas,
  submitReady,
  submit,
  handlePromoteLoopToShared,
}: WorkbenchPromptProps) {
  const { t } = useTranslation('composer')
  const prompt = useStore((s) => s.prompt)
  const setPrompt = useStore((s) => s.setPrompt)
  const inputImages = useStore((s) => s.inputImages)
  const assets = useLibraryStore((s) => s.assets)
  const attachAsset = useLibraryStore((s) => s.attachAsset)
  const templates = useLibraryStore((s) => s.templates)
  const applyTemplate = useLibraryStore((s) => s.applyTemplate)
  const slotValues = useStore((s) => s.slotValues)
  const setSlotValues = useStore((s) => s.setSlotValues)
  const maskDraft = useStore((s) => s.maskDraft)
  const prevHeightRef = useRef(42)
  const [openSlot, setOpenSlot] = useState<{ name: string; left: number } | null>(null)
  const batchSharedImages = useStore((s) => s.batchSharedImages)
  const enterSubmit = useStore((s) => s.settings.enterSubmit)
  const acceptsReferences = admission.acceptsReferences
  const leadingSkill = useMemo(() => getLeadingAgentSkill(prompt, skills), [prompt, skills])
  const mentionReferenceIds = useMemo(
    () =>
      isBatchMode
        ? batchMentionReferenceIds(batchSharedImages)
        : inputImages.map((image) => image.id),
    [isBatchMode, batchSharedImages, inputImages],
  )
  const renderBatchMention = useCallback(
    (imageIndex: number, label: string): ReactNode => {
      if (!isBatchMode || imageIndex === 0) return null
      const shared = batchSharedImages[imageIndex - 1]
      if (!shared) return null
      return (
        <span className="creation-batch-mention-shared">
          <MediaImage src={shared.dataUrl} alt="" />
          <span>{label}</span>
        </span>
      )
    },
    [isBatchMode, batchSharedImages],
  )
  // 开头的 `/技能` 要变成带图标的胶囊，与画布输入框同一种呈现——用户从资产页「用智能体创建」
  // 跳过来看到的不该是一行裸文本。名字还在打的时候不提升，否则菜单会被胶囊关在外面。
  const skillInvocation = toCanvas ? leadingSkill : null
  const skillCommand = skillInvocation?.rest ? skillInvocation.command : null
  // 菜单要用编辑器报的查询，编辑器的按键又要先问菜单——这一环用 ref 断开。
  const menusRef = useRef<{
    open: () => void
    handleKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => boolean
  }>({ open: () => {}, handleKeyDown: () => false })
  // 素材位只出现在对话 / 画布档：起手句只往智能体的第一轮里填。
  const admissionRef = useRef(admission)
  admissionRef.current = admission
  const assetNames = useMemo(() => getAssetNamesByImageId(assets), [assets])
  const renderSlot = useAssetSlots<ReferenceDraft>({
    read: () => {
      const state = useStore.getState()
      return { prompt: state.prompt, references: state.inputImages }
    },
    write: (draft) =>
      useStore.setState({ prompt: draft.prompt, inputImages: [...draft.references] }),
    admission: () => admissionRef.current,
    refusalMessage: referenceRefusalMessage,
    fromAsset: (image) => image,
    fromFiles: async (files) => {
      const fitted = await compressUploadFiles(
        files,
        toCanvas ? referenceImageLimit().imageBytes : MAX_IMAGE_BYTES,
      )
      const images: InputImage[] = []
      for (const file of fitted) images.push(await storeImageFromFile(file))
      return images
    },
    imageName: (image) => assetNames[image.id],
    // 批量生图采用「0=当前图，1..k=共用参考」双区坐标系，禁止普通单区素材位写入覆盖。
    accepting: () => useStore.getState().createTarget !== 'batch',
  })

  const promptEditor = usePromptEditor({
    value: prompt,
    labels: mentionLabels,
    // 引用的序号由条的顺序定义，所以这份 id 必须与 `mentionLabels` 同一条参考图列表、同一个顺序。
    referenceIds: mentionReferenceIds,
    onChange: setPrompt,
    slotValues,
    command: skillCommand,
    commandLabel: skillInvocation?.skill.title,
    commandChip: skillInvocation && <AgentSkillBadge skill={skillInvocation.skill} />,
    parseCommand: getSlashTemplateQuery,
    renderMention: isBatchMode ? renderBatchMention : undefined,
    renderSlot: isBatchMode ? undefined : renderSlot,
    onEdit: () => menusRef.current.open(),
    onKeyDown: (event) => {
      if (menusRef.current.handleKeyDown(event)) return
      if (event.key !== 'Enter') return
      const isModifier = event.ctrlKey || event.metaKey
      if (enterSubmit) {
        if (event.shiftKey) promptEditor.insertText('\n')
        else if (submitReady) submit()
        return
      }
      if (isModifier) {
        if (submitReady) submit()
        return
      }
      promptEditor.insertText('\n')
    },
    onPaste: (event) => {
      // 图片走 usePasteImageFiles 那条路，别让它再往提示词里塞一份。
      if (Array.from(event.clipboardData.items ?? []).some((one) => one.type.startsWith('image/')))
        event.preventDefault()
    },
  })
  const atMentionGroups =
    promptEditor.query?.kind === 'mention'
      ? isBatchMode
        ? buildBatchAtMentionGroups({
            query: promptEditor.query.query,
            loopImages: inputImages,
            sharedImages: batchSharedImages,
            canPromote: batchSharedImages.length < batchSharedMax(batchMergeLimit),
          })
        : buildAtMentionGroups({
            query: promptEditor.query.query,
            inputImages,
            assets,
            canAttachAssets: acceptsReferences,
          })
      : []
  const templateMenuGroups =
    promptEditor.query?.kind === 'command'
      ? buildTemplateMenuGroups({ query: promptEditor.query.query, templates })
      : []
  const replaceRangeWithImageMention = useCallback(
    (start: number, end: number, imageIndex: number, nextLabelFor?: MentionLabelResolver) => {
      promptEditor.replaceRange(start, end, getSelectedImageMentionLabel(imageIndex), nextLabelFor)
    },
    [promptEditor.replaceRange],
  )
  useImperativeHandle(editorRef, () => promptEditor, [promptEditor])
  const selectAtMentionOption = useCallback(
    async (value: AtMentionValue) => {
      // 选中的这一刻重新问一次光标：菜单开着的时候用户还可能移动它。
      const cursor = promptEditor.cursor()
      const query = getAtImageQuery(promptEditor.visible, cursor)
      if (!query) return

      if (value.type === 'image') {
        replaceRangeWithImageMention(query.start, cursor, value.index)
        return
      }
      if (value.type === 'batchCurrent') {
        replaceRangeWithImageMention(query.start, cursor, 0)
        return
      }
      if (value.type === 'batchShared') {
        replaceRangeWithImageMention(query.start, cursor, value.index + 1)
        return
      }
      if (value.type === 'batchPromoteLoop') {
        handlePromoteLoopToShared(value.index, true, { start: query.start, end: cursor })
        return
      }

      const imageIndex = await attachAsset(value.id, admission)
      if (imageIndex == null) return
      // 附加后参考图与素材的最近使用都变了，胶囊标签得按新状态算，否则光标落错位置。
      const nextLabels = createMentionLabels(
        useStore.getState().inputImages,
        getAssetNamesByImageId(useLibraryStore.getState().assets),
      )
      replaceRangeWithImageMention(query.start, cursor, imageIndex, nextLabels)
    },
    [
      admission,
      attachAsset,
      handlePromoteLoopToShared,
      promptEditor.cursor,
      promptEditor.visible,
      replaceRangeWithImageMention,
    ],
  )

  const atImageMenu = useSuggestionMenu({
    groups: atMentionGroups,
    onSelect: (value: AtMentionValue) => void selectAtMentionOption(value),
    onClose: promptEditor.blur,
  })

  const selectTemplateOption = useCallback(
    (id: string) => {
      const cursor = promptEditor.cursor()
      const query = getSlashTemplateQuery(promptEditor.visible, cursor)
      if (!query) return

      // 先抹掉 `/关键词`，否则套用会把它当成未保存的输入而弹覆盖确认框。
      promptEditor.replaceRange(query.start, cursor, '')
      void applyTemplate(id)
    },
    [applyTemplate, promptEditor.cursor, promptEditor.replaceRange, promptEditor.visible],
  )

  const templateMenu = useSuggestionMenu({
    groups: templateMenuGroups,
    onSelect: selectTemplateOption,
    onClose: promptEditor.blur,
  })

  menusRef.current = {
    open: () => {
      atImageMenu.open()
      templateMenu.open()
    },
    handleKeyDown: (event) => atImageMenu.handleKeyDown(event) || templateMenu.handleKeyDown(event),
  }

  // 首页对话 / 画布档的输入框就是智能体的第一轮：起手句点进来，技能变成开头的胶囊，示例词选中。
  useComposerFillTarget(
    {
      read: () => useStore.getState().prompt,
      write: (content) => {
        const { prompt, selection } = agentComposerFillPrompt(content)
        if (content.clearReferences) {
          attachmentRevision.current += 1
          useStore.getState().clearInputImages()
        }
        setPrompt(prompt)
        promptEditor.select(selection.start, selection.end)
        return prompt
      },
    },
    toCanvas,
  )

  const handleClearPrompt = useCallback(() => {
    setPrompt('')
    atImageMenu.dismiss()
    templateMenu.dismiss()
    promptEditor.focusAt(0)
  }, [atImageMenu.dismiss, templateMenu.dismiss, promptEditor.focusAt, setPrompt])
  const adjustTextareaHeight = useCallback(() => {
    const el = promptEditor.ref.current
    if (!el) return

    // 卡片内除 textarea 外的固定占用（图片 thumbs + 参数行 + padding 等），用于把
    // textarea 上限限制到「视口 40% 减开销」。
    const stacked = el.closest('.creation-body')?.getBoundingClientRect().width
      ? getComputedStyle(el.closest('.creation-body')!).flexDirection === 'column'
      : false
    const imagesHeight = stacked ? (imagesRef.current?.offsetHeight ?? 0) : 0
    const fixedOverhead = imagesHeight + 140

    // 参考图展开时，样式把提示词收到一行。测量前先去掉 min-height，
    // 否则 scrollHeight 仍是收起时那块空写区，行内 height 会把它锁回去。
    const referencesOpen = Boolean(
      el
        .closest('.creation-body')
        ?.querySelector('.creation-reference-stack[data-expanded="true"]'),
    )
    // 1. 关闭过渡动画，设高度为 0 以获取真实的文本内容高度
    el.style.transition = 'none'
    el.style.height = '0'
    if (referencesOpen) el.style.minHeight = '0'
    el.style.overflowY = 'hidden'
    const { targetH, scroll } = computePromptHeight({
      scrollH: el.scrollHeight,
      innerHeight: window.innerHeight,
      fixedOverhead,
      ...(referencesOpen ? { minH: 0 } : {}),
    })
    if (referencesOpen) el.style.minHeight = ''

    // A second layout is only needed to start an actual height transition.
    if (targetH !== prevHeightRef.current) {
      el.style.height = prevHeightRef.current + 'px'
      void el.offsetHeight
    }

    // 3. 恢复平滑过渡，并设置目标高度
    el.style.transition =
      targetH === prevHeightRef.current
        ? 'border-color 200ms, box-shadow 200ms'
        : 'height 150ms ease, border-color 200ms, box-shadow 200ms'
    el.style.height = targetH + 'px'
    el.style.overflowY = scroll ? 'auto' : 'hidden'

    prevHeightRef.current = targetH
  }, [promptEditor.ref])

  const heightRafRef = useRef<number | null>(null)
  const scheduleTextareaHeight = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') {
      adjustTextareaHeight()
      return
    }
    if (heightRafRef.current !== null) cancelAnimationFrame(heightRafRef.current)
    heightRafRef.current = requestAnimationFrame(() => {
      heightRafRef.current = null
      adjustTextareaHeight()
    })
  }, [adjustTextareaHeight])

  useEffect(() => {
    scheduleTextareaHeight()
  }, [
    prompt,
    inputImages,
    referencesExpanded,
    Boolean(maskDraft),
    maskPreviewUrl,
    scheduleTextareaHeight,
  ])

  useEffect(
    () => () => {
      if (heightRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(heightRafRef.current)
        heightRafRef.current = null
      }
    },
    [],
  )

  useEffect(() => {
    if (openSlot && !getPromptSlotNames(prompt).includes(openSlot.name)) setOpenSlot(null)
  }, [prompt, openSlot])
  useEffect(() => {
    window.addEventListener('resize', adjustTextareaHeight)
    return () => window.removeEventListener('resize', adjustTextareaHeight)
  }, [adjustTextareaHeight])
  return (
    <div className="relative">
      {openSlot && (
        <SlotValuePopover
          key={openSlot.name}
          name={openSlot.name}
          values={slotValues[openSlot.name] ?? []}
          offsetLeft={openSlot.left}
          onChange={(values) => setSlotValues(openSlot.name, values)}
          onClose={() => setOpenSlot(null)}
        />
      )}
      {atImageMenu.visible && (
        <SuggestionMenu
          groups={atMentionGroups}
          activeIndex={atImageMenu.activeIndex}
          offsetLeft={promptEditor.query?.left ?? 0}
          onActiveIndexChange={atImageMenu.setActiveIndex}
          onSelect={atImageMenu.select}
        />
      )}
      {templateMenu.visible && (
        <SuggestionMenu
          groups={templateMenuGroups}
          activeIndex={templateMenu.activeIndex}
          offsetLeft={promptEditor.query?.left ?? 0}
          onActiveIndexChange={templateMenu.setActiveIndex}
          onSelect={templateMenu.select}
        />
      )}
      <PromptEditor
        editor={promptEditor}
        placeholder={
          isBatchMode ? t('studio.placeholders.batch') : t(`studio.placeholders.${creationMode}`)
        }
        className={prompt.length > 0 ? 'creation-prompt creation-prompt-filled' : 'creation-prompt'}
        style={{ maxHeight: 'none' }}
        role="textbox"
        aria-label={t('studio.prompt')}
        onClick={(e) => {
          const el = e.currentTarget
          const target = e.target as HTMLElement
          const slotTag = target.closest<HTMLElement>('.slot-tag')
          if (slotTag?.dataset.slotName) {
            const name = slotTag.dataset.slotName
            const chipRect = getSafeBoundingClientRect(slotTag)
            const editorRect = getSafeBoundingClientRect(el)
            setOpenSlot(
              openSlot?.name === name || !chipRect || !editorRect
                ? null
                : { name, left: chipRect.left - editorRect.left },
            )
            return
          }
          const mentionTag = target.closest<HTMLElement>('.mention-tag')
          if (mentionTag) {
            const sel = window.getSelection()
            if (sel) {
              const range = document.createRange()
              range.selectNode(mentionTag)
              sel.removeAllRanges()
              sel.addRange(range)
              syncMentionTagSelection(el)
            }
            return
          }

          syncMentionTagSelection(el)
        }}
      />
      {prompt.length > 0 && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleClearPrompt}
          className="absolute right-1 top-1 text-muted-foreground"
          title={t('editor.clearPrompt')}
          aria-label={t('editor.clearPrompt')}
        >
          <Icon name="close" />
        </Button>
      )}
    </div>
  )
}
