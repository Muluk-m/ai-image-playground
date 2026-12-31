import {
  AGENT_USER_MESSAGE_MAX_CHARS,
  gifSpriteExceedsLimit,
  isBlankPrompt,
  isGptImage26Model,
  MASK_ERASE_INSTRUCTION,
  parseImageSize,
  SYNC_PROMPT_MAX_LENGTH,
  videoPromptRejection,
  videoRateMultiplier,
  videoRequestRejection,
} from '@image-playground/shared'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import AgentParamsChip from '../features/agent/components/AgentParamsChip'
import { getLeadingAgentSkill } from '../features/agent/lib/agentSkillMentions'
import {
  attachmentUploadErrorMessage,
  canRetryAttachmentUpload,
  formatImageLimit,
} from '../features/agent/lib/attachmentUploadErrors'
import {
  referenceImageLimit,
  referenceSourceTooLarge,
} from '../features/agent/lib/attachmentUploads'
import { startCanvasFromComposer } from '../features/agent/lib/heroHandoff'
import type { AgentDraft } from '../features/agent/lib/references'
import { useAgentSkills } from '../features/agent/lib/useAgentSkills'
import { uploadsBlockSend, useComposerUploads } from '../features/agent/lib/useComposerUploads'
import CanvasVideoParams from '../features/canvas/components/CanvasVideoParams'
import NodeAssetPicker from '../features/canvas/components/NodeAssetPicker'
import { useActiveLook } from '../features/library/lib/activeLook'
import { getAssetNamesByImageId } from '../features/library/lib/assetMentions'
import {
  cancelLookSubmission,
  checkLookSubmission,
  submitWithLook,
  useLookSubmission,
} from '../features/library/lib/lookSubmit'
import { useLibraryStore } from '../features/library/store'
import { videoRejectionText } from '../features/video/lib/labels'
import { useVideoStore } from '../features/video/store'
import { useImageInputScope } from '../hooks/useImageInputScope'
import { usePasteImageFiles } from '../hooks/usePasteImageFiles'
import { describeError, useTranslation } from '../i18n'
import { clientProfileToApiProfile, getActiveApiProfile } from '../lib/apiProfiles'
import {
  BATCH_GENERATE_MAX,
  batchCredits,
  batchSharedAdmission,
  batchSharedMax,
  createBatchMentionLabels,
  oversizedReferenceIndexes,
  oversizedReferenceMessage,
  quickGenerateAdmission,
} from '../lib/batchGenerate'
import { createMaskPreviewDataUrl } from '../lib/canvasImage'
import { getStoredChannels, subscribeChannels } from '../lib/channels/channelStore'
import { getPublicChannels } from '../lib/channels/publicChannels'
import { videoModelOptions } from '../lib/channels/videoChannels'
import { getAttachmentLimits } from '../lib/clientCapabilities'
import { confirmImageBatch } from '../lib/confirmImageBatch'
import { getSafeBoundingClientRect } from '../lib/domRect'
import { useGptPremiumLocked } from '../lib/gptPremium'
import { image26DegradeNoticeKey, quotedGptMultiplier, quotedImage26Degrade } from '../lib/gptQuote'
import { directAvailableForModel } from '../lib/imageCharge'
import {
  compressUploadFiles,
  filesFromFolderInput,
  imageNeedsUploadCompression,
} from '../lib/imageFiles'
import { MAX_IMAGE_BYTES, MAX_IMAGE_MB } from '../lib/inputImageLimit'
import { createLongPress } from '../lib/longPress'
import {
  getChangedParams,
  getParamCapabilities,
  normalizeParamsForSettings,
} from '../lib/paramCompatibility'
import { trackEvent } from '../lib/posthog'
import { usePrivateSubmissionGuard } from '../lib/privateOverlay'
import {
  createMentionLabels,
  getSelectedImageMentionLabel,
  getVisiblePrompt,
  type MentionLabelResolver,
  replaceImageMentionsForApi,
} from '../lib/promptImageMentions'
import { getSubmissionImageCount } from '../lib/promptSlots'
import {
  CANVAS_HANDOFF_ADMISSION,
  referenceAdmission,
  referenceRefusal,
  referenceRefusalMessage,
  referenceTally,
} from '../lib/referenceDraft'
import { videoRequestFromMeta } from '../lib/taskVideo'
import { useUnusableReferences } from '../lib/unusableReferences'
import { cn } from '../lib/utils'
import { storeImageFromFile, submitTask, submitVideoTask, useStore } from '../store'
import type { InputImage } from '../types'
import { Hint } from './assistant-ui/elements/tooltip-icon-button'
import { BatchDualZone } from './creation/BatchDualZone'
import { BatchExamplesPopover } from './creation/BatchExamplesPopover'
import {
  CreationBody,
  CreationFrame,
  CreationSend,
  CreationToolbar,
} from './creation/CreationFrame'
import { CreationReferenceStack } from './creation/CreationReferenceStack'
import { agentModeOf, creationModeOf } from './creation/composerMode'
import HomeTargetPicker from './creation/HomeTargetPicker'
import { MultiSceneHint } from './creation/MultiSceneHint'
import { useReferenceDisplay } from './creation/referenceDisplay'
import { LookCapsule } from './LookChips'
import ParamControls from './ParamControls'
import type { PromptEditorApi } from './PromptEditor'
import ContextMenu, { ContextMenuItem } from './patterns/ContextMenu'
import SubmissionBillingAction from './SubmissionBillingAction'
import { Button } from './ui/button'
import { Icon } from './ui/icon'
import { WorkbenchPrompt } from './WorkbenchPrompt'

function DraftSceneHint(props: {
  imageCount: number
  creationMode: ReturnType<typeof creationModeOf>
}) {
  const prompt = useStore((s) => s.prompt)
  return <MultiSceneHint {...props} prompt={prompt} />
}

function useIsMobile() {
  const [isMobile, setIsMobile] = useState(window.innerWidth < 640)
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < 640)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return isMobile
}

/** 发送被受理后，再留这一小段转圈再清空输入框，避免成功得太快时输入被立刻抹掉。按钮锁不靠它。 */
const BATCH_SEND_FEEDBACK_MS = 500

// 与 workspace_ready 一样按页面计一次。空白输入框首次可发送包含用户输入时间，单独分组。
let composerStart: { at: number; hadPrompt: boolean; sentReady: boolean } | undefined

// Keep the editor synchronous. Each picker subscribes to its own store fields.
const StableParamControls = memo(ParamControls)
const StableAgentParams = memo(AgentParamsChip)
const StableVideoParams = memo(CanvasVideoParams)
const StableTargetPicker = memo(HomeTargetPicker)

export default function InputBar({ inline = false }: { inline?: boolean } = {}) {
  const { t, i18n } = useTranslation([
    'composer',
    'common',
    'agent',
    'lib',
    'library',
    'task',
    'store',
    'video',
  ])
  const editorRef = useRef<PromptEditorApi>(null)
  const setPrompt = useStore((s) => s.setPrompt)
  const inputImages = useStore((s) => s.inputImages)
  const removeInputImage = useStore((s) => s.removeInputImage)
  const params = useStore((s) => s.params)
  const setParams = useStore((s) => s.setParams)
  const settings = useStore((s) => s.settings)
  const setShowSettings = useStore((s) => s.setShowSettings)
  const setLightboxImageId = useStore((s) => s.setLightboxImageId)
  const showToast = useStore((s) => s.showToast)
  const startNamingAsset = useLibraryStore((s) => s.startNaming)
  const assets = useLibraryStore((s) => s.assets)
  const loadAssets = useLibraryStore((s) => s.loadAssets)
  const loadTemplates = useLibraryStore((s) => s.loadTemplates)
  const maskDraft = useStore((s) => s.maskDraft)
  const clearMaskDraft = useStore((s) => s.clearMaskDraft)
  const setMaskEditorImageId = useStore((s) => s.setMaskEditorImageId)
  const moveInputImage = useStore((s) => s.moveInputImage)

  const [referencesExpanded] = useReferenceDisplay()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const imagesRef = useRef<HTMLDivElement>(null)

  const [isDragging, setIsDragging] = useState(false)
  const [compressionHintVisible, setCompressionHintVisible] = useState(false)
  const [sizeHintVisible, setSizeHintVisible] = useState(false)
  const [qualityHintVisible, setQualityHintVisible] = useState(false)
  const [imageHintId, setImageHintId] = useState<string | null>(null)
  const [maskPreviewUrl, setMaskPreviewUrl] = useState('')
  const [thumbMenu, setThumbMenu] = useState<{
    index: number
    imageId: string
    x: number
    y: number
  } | null>(null)
  // 附件按钮弹的「图片 / 文件夹」二选一，与画布工具条那颗回形针同一套菜单。
  const [attachMenu, setAttachMenu] = useState<{ x: number; y: number } | null>(null)
  const [libraryPickerZone, setLibraryPickerZone] = useState<'loop' | 'shared' | null>(null)
  const attachZoneRef = useRef<'loop' | 'shared'>('loop')
  const [justMovedSharedId, setJustMovedSharedId] = useState<string | null>(null)
  const [batchSending, setBatchSending] = useState(false)
  // 回车和按钮共用这把锁：点下去一直锁到服务端受理或失败，上传参考图期间不能再发一条。
  const batchSendingRef = useRef(false)
  const [imageDragIndex, setImageDragIndex] = useState<number | null>(null)
  const [imageDragOverIndex, setImageDragOverIndex] = useState<number | null>(null)
  const [touchDragPreview, setTouchDragPreview] = useState<{
    src: string
    x: number
    y: number
  } | null>(null)
  const imageDragIndexRef = useRef<number | null>(null)
  const imageTouchDragRef = useRef({
    index: null as number | null,
    startX: 0,
    startY: 0,
    moved: false,
  })
  const imageDragOverIndexRef = useRef<number | null>(null)
  const imageDragPreviewRef = useRef<HTMLElement | null>(null)
  const suppressImageClickRef = useRef(false)
  const thumbLongPressTargetRef = useRef<{ index: number; imageId: string } | null>(null)
  const thumbLongPress = useMemo(
    () =>
      createLongPress(({ x, y }) => {
        const target = thumbLongPressTargetRef.current
        if (!target) return
        suppressImageClickRef.current = true
        setThumbMenu({ index: target.index, imageId: target.imageId, x, y })
      }),
    [],
  )
  useEffect(() => () => thumbLongPress.cancel(), [thumbLongPress])
  const imageHintLockedRef = useRef(false)
  const imageHintReleaseRef = useRef<(() => void) | null>(null)
  const maskConflictNoticeShownRef = useRef(false)
  const compressionHintTimerRef = useRef<number | null>(null)
  const sizeHintTimerRef = useRef<number | null>(null)
  const qualityHintTimerRef = useRef<number | null>(null)
  const imageHintTimerRef = useRef<number | null>(null)
  const dragCounter = useRef(0)
  const isMobile = useIsMobile()

  const activeProfile = useMemo(() => getActiveApiProfile(settings), [settings])
  const activeView = useMemo(() => clientProfileToApiProfile(activeProfile), [activeProfile])
  const storedChannels = useSyncExternalStore(subscribeChannels, getStoredChannels)
  const slotVariants = useStore((s) => getSubmissionImageCount(s.prompt, s.slotValues, 1))
  const submitImageCount = slotVariants * Math.max(1, params.n)
  // 首屏「智能创作 / 画布创作」档交给新建项目第一轮（走智能体）；图片生成、批量生图、视频生成留在首页直出。
  const createTarget = useStore((s) => s.createTarget)
  const isBatchMode = inline && createTarget === 'batch'
  const isVideoMode = inline && createTarget === 'video'
  const toCanvas = inline && createTarget !== 'generate' && createTarget !== 'batch' && !isVideoMode
  const generateLabel =
    !isVideoMode && submitImageCount > 1
      ? t('submit.generateCount', { count: submitImageCount })
      : t('common:action.generate')
  const videoDraft = useVideoStore((s) => s.draft)
  const videoOption = useMemo(() => {
    if (!isVideoMode) return null
    void storedChannels
    const options = videoModelOptions()
    return options.find((item) => item.modelId === videoDraft.model) ?? options[0] ?? null
  }, [isVideoMode, videoDraft.model, storedChannels])
  const hasSubmitApiConfig = isVideoMode
    ? Boolean(videoOption)
    : activeProfile.source === 'builtin-edge' || Boolean(activeView.apiKey)
  const batchSharedImages = useStore((s) => s.batchSharedImages)
  const batchZoneNotice = useStore((s) => s.batchZoneNotice)
  // 挂着模板胶囊时提交走模板组装（素材条数要与素材位对上），不走批量生图。
  const activeLook = useActiveLook((s) => s.look)
  const modelAdmission = useMemo(() => referenceAdmission(activeProfile), [activeProfile])
  const batchMergeLimit = modelAdmission.limit
  const batchActive = isBatchMode && !maskDraft && !activeLook && modelAdmission.acceptsReferences
  const batchNoEditSupport =
    isBatchMode && !maskDraft && !activeLook && !modelAdmission.acceptsReferences
  const batchSharedLimit = batchSharedMax(batchMergeLimit)
  const batchSharedOverflow =
    isBatchMode && !maskDraft && !activeLook && batchSharedImages.length > batchSharedLimit
  const batchNeedsLoopImages = isBatchMode && !maskDraft && !activeLook && inputImages.length === 0
  const batchNoEditNotice = batchNoEditSupport
    ? referenceRefusalMessage('noEdit', batchMergeLimit)
    : null
  const batchSharedOverflowNotice = batchSharedOverflow
    ? referenceRefusalMessage('overflow', batchSharedLimit)
    : null
  const generateOverflow =
    !isBatchMode &&
    !isVideoMode &&
    !toCanvas &&
    !maskDraft &&
    !activeLook &&
    inputImages.length > batchMergeLimit
  const videoPromptNotice = useStore((s) => {
    if (!isVideoMode || !videoOption || isBlankPrompt(s.prompt)) return null
    const rejection = videoPromptRejection(videoOption.modelId, s.prompt.trim())
    return rejection ? videoRejectionText(rejection) : null
  })
  const videoNotice = useMemo(() => {
    if (!isVideoMode) return null
    if (!videoOption) return t('video:error.noModel')
    if (inputImages.length > 2) return t('video:home.maxTwoFrames')
    const req = videoRequestFromMeta(
      {
        durationSeconds: videoDraft.duration,
        aspectRatio: videoDraft.aspectRatio,
        resolution: videoDraft.resolution,
        ...(videoDraft.voices?.length ? { voices: [...videoDraft.voices] } : {}),
      },
      inputImages.length,
    )
    const rejection = videoRequestRejection(videoOption.modelId, req, inputImages.length)
    return rejection ? videoRejectionText(rejection) : videoPromptNotice
  }, [isVideoMode, videoOption, inputImages.length, videoDraft, videoPromptNotice, t])
  // 逐张生成每张遍历原图按 n=1 出图，提示词槽展开几条就再乘几条，与实际发出的任务数一致。
  const batchImageCount = batchActive ? inputImages.length * slotVariants : 0
  const batchTaskCountOverflow = batchActive && batchImageCount > BATCH_GENERATE_MAX
  const batchTaskOverflowNotice = batchTaskCountOverflow
    ? t('store:submit.batchLimit', { max: BATCH_GENERATE_MAX })
    : null
  // GPT 直连按实际会执行的档计价。非会员，以及交给智能体的请求，服务端收到 ≤2K、非高画质。
  // Gemini 先按会员身份收口，再按渠道开放档位计价。
  const honorsSize = getParamCapabilities(activeProfile, params.output_format).size
  const quoteDirect = directAvailableForModel(activeView.model)
  const premium = useGptPremiumLocked(activeView.model, honorsSize)
  const quoteRequest = { ...params, ...(maskDraft ? { mask: true } : {}) }
  const unitMultiplier = quotedGptMultiplier(
    activeView.model,
    quoteRequest,
    !toCanvas && premium.highQuality,
    premium.member,
    quoteDirect,
  )
  const quoteDegrade = isVideoMode
    ? null
    : quotedImage26Degrade(activeView.model, quoteRequest, quoteDirect)
  const submissionGuard = usePrivateSubmissionGuard(
    isVideoMode && videoOption
      ? {
          model: videoOption.modelId,
          quantity: videoDraft.duration,
          unitMultiplier: videoRateMultiplier(videoOption.modelId, videoDraft.resolution),
        }
      : {
          model: activeView.model,
          quantity: batchActive ? batchImageCount : submitImageCount,
          unitMultiplier,
        },
  )
  // 按钮上的积分按单张报价 × 张数算，与逐张扣费同一口径。
  const perImageGuard = usePrivateSubmissionGuard({
    model: activeView.model,
    quantity: 1,
    unitMultiplier,
  })
  const batchTotalCredits = batchActive
    ? batchCredits(batchImageCount, perImageGuard.estimatedCredits)
    : undefined
  const image26 = !isVideoMode && isGptImage26Model(activeView.model)
  const image26Unavailable = useMemo(() => {
    if (!image26) return false
    return getPublicChannels().some((channel) =>
      channel.models.some((model) => model.id === activeView.model && model.unavailable),
    )
  }, [image26, activeView.model])
  // 参考图随请求一起发，单张超限会在发出后失败：选图时就标出来、拦住发送。快速生成按归档上限；
  // 交给智能体的按这一档部署下发的单张上限（服务端配置），不让超限的图发出去再失败。
  const oversizedIndexes = useMemo(
    () =>
      toCanvas
        ? inputImages.flatMap((image, index) =>
            referenceSourceTooLarge(image.dataUrl) ? [index] : [],
          )
        : oversizedReferenceIndexes(inputImages),
    [toCanvas, inputImages],
  )
  const oversizedNotice = !oversizedIndexes.length
    ? null
    : toCanvas
      ? t('image.referenceTooLarge', {
          index: oversizedIndexes.map((index) => index + 1).join('、'),
          maxSize: formatImageLimit(referenceImageLimit().imageBytes),
        })
      : oversizedReferenceMessage(oversizedIndexes)
  // 交给智能体的参考图与对话页输入框同一套上传：挂上就开始传、传失败就地标出并拦住发送。
  // 否则坏图要等点了发送、新项目已经建好才报错，留下一个空对话（BUG-27）。
  const uploadReferences = useMemo(
    () => (toCanvas ? inputImages.map((image) => ({ dataUrl: image.dataUrl })) : []),
    [toCanvas, inputImages],
  )
  const { unreadable, uploadExcluded } = useMemo(() => {
    const unreadable: number[] = []
    let uploadExcluded = oversizedIndexes
    inputImages.forEach((image, index) => {
      if (image.restoreFailed) unreadable.push(index)
      if (toCanvas && !image.dataUrl) {
        if (uploadExcluded === oversizedIndexes) uploadExcluded = [...oversizedIndexes]
        uploadExcluded.push(index)
      }
    })
    return { unreadable, uploadExcluded }
  }, [toCanvas, inputImages, oversizedIndexes])
  const uploads = useComposerUploads(uploadReferences, uploadExcluded)
  const { pendingCount: uploadsPending, blocked: uploadsBlocked, stackProgress } = uploads
  const canvasSubmittingRef = useRef(false)
  const [canvasSubmitting, setCanvasSubmitting] = useState(false)
  // 快速生成不在选图时上传：每张图在本机解一次，坏图与智能创作上传时同一套标法（BUG-59）。
  const quickImages = useMemo(() => (toCanvas ? [] : inputImages), [toCanvas, inputImages])
  const quickCheck = useUnusableReferences(quickImages)
  // 传失败的那几张（超限的另算）：缩略图上标红、出「!」、× 常显；能重传的再给一个「重试」。
  const failedIndexes = toCanvas
    ? [...uploads.failedIndexes, ...unreadable]
    : [...quickCheck.failures.keys(), ...unreadable].filter(
        (index) => !oversizedIndexes.includes(index),
      )
  const failureCode = (index: number) =>
    inputImages[index]?.restoreFailed
      ? 'attachment_read_failed'
      : toCanvas
        ? uploads.items[index]?.error
        : quickCheck.failures.get(index)
  const retryableIndexes = failedIndexes.filter((index) =>
    canRetryAttachmentUpload(failureCode(index)),
  )
  // 每张失败图的原因都要看得到：超限那句之外，坏图、超时各说一句，标明是第几张（BUG-44）。
  const uploadDetailLines = failedIndexes.map((index) =>
    t('composer:studio.referenceIssue', {
      index: index + 1,
      reason: attachmentUploadErrorMessage(failureCode(index), getAttachmentLimits()),
    }),
  )
  // 用不了的图（超限的、传失败的）一视同仁：× 常显，「移除」一并删掉（BUG-49）。
  const unusableIndexes = [...new Set([...oversizedIndexes, ...failedIndexes])].sort(
    (a, b) => a - b,
  )
  const removeUnusableLabel =
    unusableIndexes.length > 1
      ? t('composer:studio.removeUnusableReferences')
      : unusableIndexes.length === 1
        ? t('composer:studio.removeReference', { index: unusableIndexes[0]! + 1 })
        : undefined
  // 从后往前删，前面的序号不会跟着挪；提示词里对这几张的 @ 引用由 removeInputImage 一并收拾。
  const removeUnusable = () => {
    for (const index of [...unusableIndexes].reverse()) useStore.getState().removeInputImage(index)
  }
  // 参考图条顶部和输入框下方用同一句：每张用不了的图都列出来，不另起一行（BUG-44）。
  // 原因按图片顺序排：超限的那句放在它最靠前那张的位置，不总排第一（第 15 轮）。
  const referenceNotice =
    [
      ...(oversizedNotice ? [{ index: oversizedIndexes[0]!, text: oversizedNotice }] : []),
      ...failedIndexes.map((index, at) => ({ index, text: uploadDetailLines[at]! })),
    ]
      .sort((a, b) => a.index - b.index)
      .map((line) => line.text)
      .join('\n') || null
  const uploadProgress =
    uploadsPending > 0
      ? t('composer:studio.uploadProgress', {
          ready: uploadReferences.length - uploadsPending - uploads.failedIndexes.length,
          total: uploadReferences.length,
        })
      : null
  // 生成模式挂着模板胶囊时：素材条数要与素材位对上。画布档不管它（那是智能体的事）。
  const lookSubmitting = useLookSubmission((s) => s.submitting)
  const lookCancellable = useLookSubmission((s) => s.cancellable)
  const libraryAssets = useLibraryStore((s) => s.assets)
  const lookCheck = useMemo(
    () => (activeLook ? checkLookSubmission(activeLook, inputImages, libraryAssets) : null),
    [activeLook, inputImages, libraryAssets],
  )
  const lookBody = activeLook?.record?.body ?? activeLook?.skill?.template?.body ?? ''
  const promptBlank = useStore((s) => isBlankPrompt(s.prompt))
  // 画布里这句话会作为智能体消息发出，上限更紧；生成档以云端历史能存下的长度为准。快到上限才显示字数。
  const promptMax = toCanvas ? AGENT_USER_MESSAGE_MAX_CHARS : SYNC_PROMPT_MAX_LENGTH
  // 画布发出去的是图片胶囊换成 `[image N]` 之后的文字，按发送时的样子计数。
  // 带模板时模板正文要到发送那一刻才组装好，这里只数输入的部分，超长由服务端拒绝。
  const promptLength = useStore((s) => {
    const length = toCanvas
      ? replaceImageMentionsForApi(s.prompt, s.inputImages.length).trim().length
      : s.prompt.length
    return length >= promptMax * 0.8 ? length : 0
  })
  const promptTooLong = promptLength > promptMax
  const showPromptCount = promptLength >= promptMax * 0.8
  const gifSize = image26 && params.output_format === 'gif' ? parseImageSize(params.size) : null
  const gifNotice =
    !toCanvas &&
    gifSize &&
    gifSpriteExceedsLimit(gifSize.width, gifSize.height, params.frame_count ?? 6)
      ? t('lib:dispatch.gifSpriteLimit')
      : null
  const oversizedSharedIndexes = useMemo(
    () => (isBatchMode ? oversizedReferenceIndexes(batchSharedImages) : []),
    [isBatchMode, batchSharedImages],
  )
  const quickSharedImages = useMemo(
    () => (isBatchMode ? batchSharedImages : []),
    [isBatchMode, batchSharedImages],
  )
  const quickSharedCheck = useUnusableReferences(quickSharedImages)
  const failedSharedIndexes = useMemo(
    () =>
      isBatchMode
        ? batchSharedImages.flatMap((image, index) =>
            (image.restoreFailed || quickSharedCheck.failures.has(index)) &&
            !oversizedSharedIndexes.includes(index)
              ? [index]
              : [],
          )
        : [],
    [isBatchMode, batchSharedImages, quickSharedCheck.failures, oversizedSharedIndexes],
  )
  const sharedFailedLines = failedSharedIndexes.map((index) =>
    t('composer:studio.referenceIssue', {
      index: index + 1,
      reason: attachmentUploadErrorMessage(
        batchSharedImages[index]?.restoreFailed
          ? 'attachment_read_failed'
          : quickSharedCheck.failures.get(index),
        getAttachmentLimits(),
      ),
    }),
  )
  const sharedReferenceNotice =
    [
      ...(oversizedSharedIndexes.length
        ? [
            {
              index: oversizedSharedIndexes[0]!,
              text: oversizedReferenceMessage(oversizedSharedIndexes),
            },
          ]
        : []),
      ...failedSharedIndexes.map((index, at) => ({ index, text: sharedFailedLines[at]! })),
    ]
      .sort((a, b) => a.index - b.index)
      .map((line) => line.text)
      .join('\n') || null
  const canSubmit = Boolean(
    (!promptBlank || (!isVideoMode && activeLook)) &&
      hasSubmitApiConfig &&
      !submissionGuard.blocked &&
      !videoNotice &&
      (!isVideoMode ? !gifNotice : true) &&
      !generateOverflow &&
      !batchNoEditSupport &&
      !batchSharedOverflow &&
      !batchTaskCountOverflow &&
      !batchNeedsLoopImages &&
      (isVideoMode || (lookCheck?.ok ?? true)) &&
      oversizedIndexes.length === 0 &&
      oversizedSharedIndexes.length === 0 &&
      failedIndexes.length === 0 &&
      failedSharedIndexes.length === 0 &&
      quickCheck.pending === 0 &&
      quickSharedCheck.pending === 0,
  )
  const creationMode = creationModeOf(createTarget, { inline })
  const apiReady = toCanvas || hasSubmitApiConfig
  const restoring =
    inputImages.some((image) => !image.dataUrl && !image.restoreFailed) ||
    (isBatchMode && batchSharedImages.some((image) => !image.dataUrl && !image.restoreFailed))
  // 技能只有画布里的智能体认得。生成档开头挂着 `/技能` 时不提交：否则这行命令会被当成提示词直接拿去出图。
  const skills = useAgentSkills(agentModeOf(creationMode))
  const skillNeedsCanvas = useStore(
    (s) => !toCanvas && Boolean(getLeadingAgentSkill(s.prompt, skills)),
  )
  // 模板准备中按钮变成停止：只有点按钮才取消，回车不取消、也不发新的一条。
  const submitReady =
    !restoring &&
    unreadable.length === 0 &&
    !lookSubmitting &&
    !promptTooLong &&
    (toCanvas
      ? !promptBlank && !oversizedNotice && !uploadsBlocked
      : canSubmit && !skillNeedsCanvas)
  // 提交按钮悬停时说明为什么点不了；画布档不看出图的 API 配置，也就没有这些原因。
  const promptMissing = promptBlank && (toCanvas || isVideoMode || !activeLook)
  const batchBlockingNotice =
    batchNoEditNotice ?? batchSharedOverflowNotice ?? batchTaskOverflowNotice
  const blockedByReferences =
    referenceNotice ?? sharedReferenceNotice ?? (uploadsBlocked ? uploadProgress : null)
  const submitBlockedTip =
    videoNotice ??
    (!isVideoMode ? gifNotice : null) ??
    (generateOverflow
      ? t('batch.overflowInImageMode', { max: batchMergeLimit, count: inputImages.length })
      : batchBlockingNotice
        ? batchBlockingNotice
        : batchNeedsLoopImages
          ? t('batch.needLoopImages')
          : blockedByReferences
            ? blockedByReferences
            : promptTooLong
              ? t('submit.promptTooLong', { max: promptMax.toLocaleString() })
              : skillNeedsCanvas
                ? t('submit.skillNeedsCanvas')
                : !toCanvas && (!hasSubmitApiConfig || submissionGuard.blocked)
                  ? (submissionGuard.disabledReason ?? t('submit.noModel'))
                  : promptMissing
                    ? t('submit.promptRequired')
                    : null)
  const submit = () => {
    if (
      image26Unavailable ||
      videoNotice ||
      (!isVideoMode && gifNotice) ||
      lookSubmitting ||
      batchSendingRef.current
    )
      return
    if (toCanvas) {
      if (canvasSubmittingRef.current) return
      // 发的就是点击这一刻的草稿：重传期间用户再改文字或附件，这次就作罢，由他重新发送。
      const { prompt: draftPrompt, inputImages: images } = useStore.getState()
      const draft: AgentDraft = {
        prompt: draftPrompt,
        references: images.map((image) => ({ id: image.id, dataUrl: image.dataUrl })),
      }
      if (
        images.some((image) => !image.dataUrl || referenceSourceTooLarge(image.dataUrl)) ||
        uploadsBlockSend(draft.references)
      )
        return
      canvasSubmittingRef.current = true
      setCanvasSubmitting(true)
      void (async () => {
        try {
          await startCanvasFromComposer(
            draft,
            createTarget === 'chat' ? 'chat' : 'canvas',
            agentModeOf(creationMode),
          )
        } finally {
          canvasSubmittingRef.current = false
          setCanvasSubmitting(false)
        }
      })()
    } else if (isVideoMode) {
      batchSendingRef.current = true
      setBatchSending(true)
      const hold = new Promise((resolve) => setTimeout(resolve, BATCH_SEND_FEEDBACK_MS))
      void submitVideoTask({ holdClear: hold })
        .catch(() => {
          showToast(t('video:error.submitFailed'), 'error')
        })
        .finally(() => {
          batchSendingRef.current = false
          setBatchSending(false)
        })
    } else if (activeLook) void submitWithLook(activeLook, lookBody)
    else {
      // 点下去这一刻就锁住按钮，直到服务端受理或提交失败；失败才解锁，好让用户再试。
      // 第二下点击或回车在锁住期间不再发出第二条任务（双击会建两条任务、扣两次费）。
      batchSendingRef.current = true
      setBatchSending(true)
      const hold = new Promise((resolve) => setTimeout(resolve, BATCH_SEND_FEEDBACK_MS))
      void submitTask({ holdClear: hold }).finally(() => {
        batchSendingRef.current = false
        setBatchSending(false)
      })
    }
  }
  const onSubmitClick = () => {
    if (lookSubmitting && lookCancellable) cancelLookSubmission()
    else if (lookSubmitting) return
    else if (apiReady) submit()
    else setShowSettings(true)
  }
  const submitDisabled =
    image26Unavailable ||
    (lookSubmitting && !lookCancellable) ||
    (!lookSubmitting && apiReady && (!submitReady || batchSending || canvasSubmitting))
  const sendReady = apiReady && !submitDisabled && !lookSubmitting
  const referenceCount = inputImages.length + (isBatchMode ? batchSharedImages.length : 0)
  const guardBlocked = !toCanvas && submissionGuard.blocked
  useEffect(() => {
    if (!apiReady || composerStart?.sentReady) return
    const now = Math.round(performance.now())
    if (!composerStart) {
      composerStart = { at: now, hadPrompt: !promptBlank, sentReady: false }
      trackEvent({
        event: 'composer_ready',
        properties: {
          duration_ms: now,
          has_prompt: !promptBlank,
          input_image_count: referenceCount,
          restoring,
          send_ready: sendReady,
          guard_blocked: guardBlocked,
        },
      })
    }
    if (!sendReady) return
    composerStart.sentReady = true
    trackEvent({
      event: 'composer_send_ready',
      properties: {
        duration_ms: now,
        wait_ms: now - composerStart.at,
        had_prompt: composerStart.hadPrompt,
        input_image_count: referenceCount,
        mode: creationMode,
      },
    })
  }, [apiReady, promptBlank, referenceCount, restoring, sendReady, guardBlocked, creationMode])
  // 写好了提示词却发不出去的原因。只报稳定代码；余额加载中、图片上传中这类等一等就好的不算。
  const submitBlockedCode =
    toCanvas || promptBlank || restoring
      ? null
      : !hasSubmitApiConfig
        ? 'no_model'
        : submissionGuard.blocked
          ? (submissionGuard.reasonCode ?? null)
          : promptTooLong
            ? 'prompt_too_long'
            : videoNotice || (!isVideoMode && gifNotice)
              ? 'invalid_params'
              : batchNoEditNotice
                ? 'edit_unsupported'
                : generateOverflow || batchBlockingNotice
                  ? 'batch_limit'
                  : batchNeedsLoopImages
                    ? 'missing_references'
                    : referenceNotice || sharedReferenceNotice
                      ? 'invalid_reference'
                      : skillNeedsCanvas
                        ? 'skill_needs_canvas'
                        : null
  const blockedSurface = isVideoMode ? 'video' : isBatchMode ? 'batch' : 'workbench'
  const blockedModel = isVideoMode ? videoOption?.modelId : activeView.model
  const reportedBlockRef = useRef<string | null>(null)
  useEffect(() => {
    if (sendReady) reportedBlockRef.current = null
    if (!submitBlockedCode || reportedBlockRef.current === submitBlockedCode) return
    // 停留一秒才算被拦住，切模型时一闪而过的不报；恢复可发送之前同一原因只报一次。
    const timer = setTimeout(() => {
      reportedBlockRef.current = submitBlockedCode
      trackEvent({
        event: 'submit_blocked',
        properties: {
          reason_code: submitBlockedCode,
          surface: blockedSurface,
          model: blockedModel ?? null,
        },
      })
    }, 1_000)
    return () => clearTimeout(timer)
  }, [submitBlockedCode, sendReady, blockedSurface, blockedModel])
  const submitLabel =
    lookSubmitting && lookCancellable
      ? t('common:action.cancel')
      : lookSubmitting || batchSending || canvasSubmitting
        ? t('submit.submitting')
        : toCanvas
          ? t('submit.startCanvas')
          : isVideoMode
            ? generateLabel
            : maskDraft
              ? t('submit.maskEdit')
              : batchActive
                ? batchTotalCredits === undefined
                  ? t('batch.sendLabel', { count: batchImageCount })
                  : t('batch.sendLabelCredits', {
                      count: batchImageCount,
                      credits: batchTotalCredits.toLocaleString(),
                    })
                : generateLabel
  const submitShortcut = (() => {
    const coarse =
      typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches ?? false)
    if (coarse) return null
    if (settings.enterSubmit) return 'Enter'
    const isMac =
      typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform ?? '')
    return isMac ? '⌘+Enter' : 'Ctrl+Enter'
  })()
  const submitTitle =
    submissionGuard.disabledReason ??
    (toCanvas
      ? t('submit.startCanvas')
      : hasSubmitApiConfig
        ? submitShortcut
          ? !isVideoMode && maskDraft
            ? t('submit.maskEditShortcut', { shortcut: submitShortcut })
            : t('submit.generateShortcut', { shortcut: submitShortcut })
          : !isVideoMode && maskDraft
            ? t('submit.maskEdit')
            : generateLabel
        : t('submit.noModel'))
  // 参考图入口按附图那条准入规则显隐：认不认参考图、条还放不放得下，由 `lib/referenceDraft`
  // 判一次，附图与禁用态不会各说各话。首屏「画布」档附的图是交给画布第一轮的，那一轮用哪个
  // 模型由服务端定，所以只剩条的上限管着。
  // 批量生图模式放得下 50 张遍历原图；普通图片生成与遮罩/模板只按模型的合并上限（16 张）。
  const admission = toCanvas
    ? CANVAS_HANDOFF_ADMISSION
    : isVideoMode
      ? {
          acceptsReferences: Boolean(videoOption?.support.firstFrame),
          limit: videoOption?.support.lastFrame ? 2 : videoOption?.support.firstFrame ? 1 : 0,
        }
      : isBatchMode
        ? quickGenerateAdmission(modelAdmission)
        : modelAdmission
  const sharedAdmission = useMemo(() => batchSharedAdmission(modelAdmission), [modelAdmission])
  const acceptsReferences = admission.acceptsReferences
  // 遮罩是出图那一刻的事，始终归生图模型：画布档和视频档不带遮罩。
  const supportsMask = !isVideoMode && modelAdmission.acceptsReferences
  const atImageLimit = inputImages.length >= admission.limit
  const attachDisabled = atImageLimit || !acceptsReferences
  const attachDisabledReason = referenceRefusalMessage(
    acceptsReferences ? 'overflow' : 'noEdit',
    admission.limit,
  )
  const maskTargetImage = maskDraft
    ? (inputImages.find((img) => img.id === maskDraft.targetImageId) ?? null)
    : null
  // 序号胶囊的显示标签随界面语言变；批量模式下 index 0 固定为 `@当前图`，1..k 为 `@参考1..k`。
  const mentionLabels = useMemo(
    () =>
      isBatchMode
        ? createBatchMentionLabels(batchSharedImages)
        : createMentionLabels(inputImages, getAssetNamesByImageId(assets)),
    [isBatchMode, batchSharedImages, inputImages, assets, i18n.language],
  )
  const replaceRangeWithImageMention = useCallback(
    (start: number, end: number, imageIndex: number, nextLabelFor?: MentionLabelResolver) => {
      editorRef.current?.replaceRange(
        start,
        end,
        getSelectedImageMentionLabel(imageIndex),
        nextLabelFor,
      )
    },
    [],
  )
  const insertImageMentionAtCursor = useCallback(
    (imageIndex: number, nextLabelFor?: MentionLabelResolver) => {
      const cursor = editorRef.current?.cursor()
      if (cursor != null) replaceRangeWithImageMention(cursor, cursor, imageIndex, nextLabelFor)
    },
    [replaceRangeWithImageMention],
  )
  const handlePromoteLoopToShared = useCallback(
    (loopIndex: number, insertMention: boolean, replaceRange?: { start: number; end: number }) => {
      const before = useStore.getState()
      const snapshot = {
        prompt: before.prompt,
        inputImages: [...before.inputImages],
        batchSharedImages: [...before.batchSharedImages],
      }
      const moved = before.promoteInputImageToShared(loopIndex)
      if (!moved) return
      setJustMovedSharedId(moved.image.id)
      const nextLabels = createBatchMentionLabels(useStore.getState().batchSharedImages)
      if (insertMention) {
        if (replaceRange) {
          replaceRangeWithImageMention(
            replaceRange.start,
            replaceRange.end,
            moved.mentionIndex,
            nextLabels,
          )
        } else {
          insertImageMentionAtCursor(moved.mentionIndex, nextLabels)
        }
      }
      useStore.getState().setBatchZoneNotice({
        message: insertMention
          ? t('batch.promotedNotice', { n: moved.sharedIndex + 1 })
          : t('batch.promotedDragNotice', { n: moved.sharedIndex + 1 }),
        snapshot,
      })
    },
    [insertImageMentionAtCursor, replaceRangeWithImageMention, t],
  )
  const handleDemoteSharedToLoop = useCallback(
    (sharedIndex: number) => {
      const before = useStore.getState()
      const snapshot = {
        prompt: before.prompt,
        inputImages: [...before.inputImages],
        batchSharedImages: [...before.batchSharedImages],
      }
      const moved = before.demoteSharedImageToInput(sharedIndex)
      if (!moved) return
      useStore.getState().setBatchZoneNotice({
        message: moved.hadCitation ? t('batch.demotedClearedNotice') : t('batch.demotedNotice'),
        snapshot,
      })
    },
    [t],
  )
  const attachmentRevision = useRef(0)

  useEffect(() => {
    if (!justMovedSharedId) return
    const timer = window.setTimeout(() => setJustMovedSharedId(null), 1800)
    return () => window.clearTimeout(timer)
  }, [justMovedSharedId])

  useEffect(() => {
    if (!isBatchMode) setJustMovedSharedId(null)
  }, [isBatchMode])

  useEffect(() => {
    const normalizedParams = normalizeParamsForSettings(params, settings, {
      hasInputImages: inputImages.length > 0,
    })
    const patch = getChangedParams(params, normalizedParams)
    if (Object.keys(patch).length) {
      setParams(patch)
    }
  }, [inputImages.length, params, settings, setParams])

  useEffect(
    () => () => {
      if (compressionHintTimerRef.current != null) {
        window.clearTimeout(compressionHintTimerRef.current)
      }
      if (qualityHintTimerRef.current != null) {
        window.clearTimeout(qualityHintTimerRef.current)
      }
      if (sizeHintTimerRef.current != null) {
        window.clearTimeout(sizeHintTimerRef.current)
      }
      if (imageHintTimerRef.current != null) {
        window.clearTimeout(imageHintTimerRef.current)
      }
      imageHintReleaseRef.current?.()
    },
    [],
  )

  useEffect(() => {
    let cancelled = false
    if (!maskDraft || !maskTargetImage) {
      setMaskPreviewUrl('')
      return
    }

    createMaskPreviewDataUrl(maskTargetImage.dataUrl, maskDraft.maskDataUrl)
      .then((url) => {
        if (!cancelled) setMaskPreviewUrl(url)
      })
      .catch(() => {
        if (!cancelled) setMaskPreviewUrl('')
      })

    return () => {
      cancelled = true
    }
  }, [maskDraft, maskTargetImage?.id, maskTargetImage?.dataUrl])

  const showCompressionHint = () => setCompressionHintVisible(true)

  const hideCompressionHint = () => {
    setCompressionHintVisible(false)
    clearCompressionHintTimer()
  }

  const clearCompressionHintTimer = () => {
    if (compressionHintTimerRef.current != null) {
      window.clearTimeout(compressionHintTimerRef.current)
      compressionHintTimerRef.current = null
    }
  }

  const startCompressionHintTouch = () => {
    compressionHintTimerRef.current = window.setTimeout(() => {
      setCompressionHintVisible(true)
      compressionHintTimerRef.current = null
    }, 450)
  }

  const showQualityHint = () => {
    if (activeView.codexCli) setQualityHintVisible(true)
  }

  const showSizeHint = () => {
    /* no-op */
  }

  const hideSizeHint = () => {
    setSizeHintVisible(false)
    clearSizeHintTimer()
  }

  const clearSizeHintTimer = () => {
    if (sizeHintTimerRef.current != null) {
      window.clearTimeout(sizeHintTimerRef.current)
      sizeHintTimerRef.current = null
    }
  }

  const startSizeHintTouch = () => {
    /* no-op */
  }

  const hideQualityHint = () => {
    setQualityHintVisible(false)
    clearQualityHintTimer()
  }

  const clearQualityHintTimer = () => {
    if (qualityHintTimerRef.current != null) {
      window.clearTimeout(qualityHintTimerRef.current)
      qualityHintTimerRef.current = null
    }
  }

  const startQualityHintTouch = () => {
    if (!activeView.codexCli) return
    qualityHintTimerRef.current = window.setTimeout(() => {
      setQualityHintVisible(true)
      qualityHintTimerRef.current = null
    }, 450)
  }

  const clearImageHintTimer = () => {
    if (imageHintTimerRef.current != null) {
      window.clearTimeout(imageHintTimerRef.current)
      imageHintTimerRef.current = null
    }
  }

  const showImageHint = (id: string) => setImageHintId(id)

  const hideImageHint = () => {
    if (imageHintLockedRef.current) return
    setImageHintId(null)
    clearImageHintTimer()
  }

  const hideLockedImageHint = () => {
    imageHintLockedRef.current = false
    imageHintReleaseRef.current?.()
    imageHintReleaseRef.current = null
    setImageHintId(null)
    clearImageHintTimer()
  }

  const showImageHintUntilRelease = (id: string) => {
    if (imageHintLockedRef.current) {
      setImageHintId(id)
      return
    }
    imageHintLockedRef.current = true
    setImageHintId(id)
    const release = () => {
      window.removeEventListener('mouseup', release)
      window.removeEventListener('pointerup', release)
      window.removeEventListener('dragend', release)
      if (imageHintReleaseRef.current === release) {
        imageHintReleaseRef.current = null
        imageHintLockedRef.current = false
        setImageHintId(null)
        clearImageHintTimer()
      }
    }
    imageHintReleaseRef.current = release
    window.addEventListener('mouseup', release)
    window.addEventListener('pointerup', release)
    window.addEventListener('dragend', release)
  }

  const handleFiles = (files: FileList | File[], zoneOverride?: 'loop' | 'shared') => {
    const revision = attachmentRevision.current
    const accepted = Array.from(files).filter((f) => f.type.startsWith('image/'))
    if (accepted.length === 0) return
    const targetZone = isBatchMode ? (zoneOverride ?? attachZoneRef.current) : 'loop'
    const targetAdmission = targetZone === 'shared' ? sharedAdmission : admission
    const targetImages = targetZone === 'shared' ? batchSharedImages : inputImages
    // 这一把文件是一组：放不下就一张都不落，免得用户拖进去十张只见前几张、还得自己数少了哪几张。
    // 所以先问一次准入——答案是「不行」就别往 image store 写，那几张谁也不会再用。这一把还是
    // 文件，只报得出张数；生成模式本来也没有「按 id 发」那一档，每张都要随请求带上。
    const refusal = referenceRefusal(
      referenceTally(targetImages, targetAdmission),
      { total: accepted.length },
      targetAdmission,
    )
    if (refusal) {
      useStore
        .getState()
        .showToast(referenceRefusalMessage(refusal, targetAdmission.limit), 'error')
      return
    }
    const importAll = async () => {
      if (revision !== attachmentRevision.current) return
      try {
        // 普通图不先等压缩：这次读取要在同一次点击里开始，灵感填充清掉草稿时才能作废。
        const fitted = accepted.some(imageNeedsUploadCompression)
          ? await compressUploadFiles(
              accepted,
              toCanvas ? referenceImageLimit().imageBytes : MAX_IMAGE_BYTES,
            )
          : accepted
        if (revision !== attachmentRevision.current) return
        const images: InputImage[] = []
        for (const file of fitted) images.push(await storeImageFromFile(file))
        if (revision !== attachmentRevision.current) return
        if (targetZone === 'shared') {
          if (useStore.getState().createTarget !== 'batch') return
          useStore.getState().attachBatchSharedImages(images, targetAdmission)
        } else {
          useStore.getState().attachInputImages(images, targetAdmission)
        }
      } catch (err) {
        useStore.getState().showToast(t('image.addFailed', { reason: describeError(err) }), 'error')
      }
    }
    // 确认摆在准入之后：整组本来就进不来的时候再弹一个框，用户点完才发现是白点。
    confirmImageBatch(accepted.length, () => void importAll())
  }

  const handleFilesRef = useRef(handleFiles)
  handleFilesRef.current = handleFiles

  /** 附件按钮的两个入口共用：文件已在 handleFiles 里同步取走，清空 input 才能再选同一批。 */
  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    handleFilesRef.current(e.target.files || [])
    e.target.value = ''
  }

  const openAttachMenu = (
    e: React.MouseEvent<HTMLButtonElement>,
    zone: 'loop' | 'shared' = 'loop',
  ) => {
    attachZoneRef.current = zone
    const rect = getSafeBoundingClientRect(e.currentTarget)
    // 输入条贴着视口底：从按钮上沿往上开，ContextMenu 自己会按实测高度夹回视口。
    setAttachMenu(rect ? { x: rect.left, y: rect.top - 8 } : { x: e.clientX, y: e.clientY })
  }

  const dragActive = useImageInputScope() === 'image'
  usePasteImageFiles('image', (files) => void handleFilesRef.current(files, 'loop'))

  // 拖拽图片 - 监听整个页面
  useEffect(() => {
    // 素材面板自己是落点，它开着时全屏遮罩既抢不到 drop，也等不到熄灭它的 dragleave。
    if (!dragActive) {
      dragCounter.current = 0
      setIsDragging(false)
      return
    }

    const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes('Files'))

    const handleDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      dragCounter.current++
      setIsDragging(true)
    }

    const handleDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
    }

    const handleDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      dragCounter.current = Math.max(0, dragCounter.current - 1)
      if (dragCounter.current === 0) {
        setIsDragging(false)
      }
    }

    const handleDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      dragCounter.current = 0
      setIsDragging(false)
      const files = e.dataTransfer?.files
      if (files && files.length > 0) {
        handleFilesRef.current(files, 'loop')
      }
    }

    const handleDragEnd = () => {
      dragCounter.current = 0
      setIsDragging(false)
    }

    document.addEventListener('dragenter', handleDragEnter)
    document.addEventListener('dragover', handleDragOver)
    document.addEventListener('dragleave', handleDragLeave)
    document.addEventListener('drop', handleDrop)
    document.addEventListener('dragend', handleDragEnd)

    return () => {
      document.removeEventListener('dragenter', handleDragEnter)
      document.removeEventListener('dragover', handleDragOver)
      document.removeEventListener('dragleave', handleDragLeave)
      document.removeEventListener('drop', handleDrop)
      document.removeEventListener('dragend', handleDragEnd)
    }
  }, [dragActive])

  // 素材名要参与 `@` 候选与胶囊标签、模板名要参与 `/` 候选，不能等到用户打开面板才读。
  useEffect(() => {
    void loadAssets()
    void loadTemplates()
  }, [loadAssets, loadTemplates])

  const getTouchDropIndex = (touch: React.Touch) => {
    const target = document
      .elementFromPoint(touch.clientX, touch.clientY)
      ?.closest<HTMLElement>('[data-input-image-index]')
    if (!target) return null
    const idx = Number(target.dataset.inputImageIndex)
    if (!Number.isInteger(idx)) return null
    const rect = getSafeBoundingClientRect(target)
    if (!rect) return null
    return touch.clientX < rect.left + rect.width / 2 ? idx : idx + 1
  }

  const normalizeImageDropIndex = (idx: number) => {
    const minIdx = maskTargetImage ? 1 : 0
    return Math.max(minIdx, Math.min(inputImages.length, idx))
  }

  const isBeforeMaskDropArea = (clientX: number) => {
    if (!maskTargetImage) return false
    const maskEl = document.querySelector<HTMLElement>('[data-input-image-index="0"]')
    if (!maskEl) return false
    const rect = getSafeBoundingClientRect(maskEl)
    if (!rect) return false
    return clientX < rect.left + rect.width / 2
  }

  const resetImageDrag = () => {
    setImageDragIndex(null)
    setImageDragOverIndex(null)
    imageDragIndexRef.current = null
    imageDragOverIndexRef.current = null
    imageTouchDragRef.current = { index: null, startX: 0, startY: 0, moved: false }
    setTouchDragPreview(null)
    imageDragPreviewRef.current?.remove()
    imageDragPreviewRef.current = null
    hideImageHint()
  }

  useEffect(() => {
    if (!touchDragPreview) return
    const previousOverflow = document.body.style.overflow
    const previousOverscroll = document.body.style.overscrollBehavior
    document.body.style.overflow = 'hidden'
    document.body.style.overscrollBehavior = 'none'
    return () => {
      document.body.style.overflow = previousOverflow
      document.body.style.overscrollBehavior = previousOverscroll
    }
  }, [touchDragPreview])

  const getDataTransferDragIndex = (e: React.DragEvent) => {
    const value = e.dataTransfer.getData('text/plain')
    const idx = Number(value)
    return Number.isInteger(idx) ? idx : null
  }

  const setImageDragTarget = (idx: number | null, clientX?: number) => {
    const fromIdx = imageDragIndexRef.current
    if (
      fromIdx !== null &&
      maskTargetImage &&
      (idx === 0 || (clientX != null && isBeforeMaskDropArea(clientX)))
    ) {
      showImageHint(maskTargetImage.id)
      imageDragOverIndexRef.current = null
      setImageDragOverIndex(null)
      return
    }

    if (fromIdx !== null) hideImageHint()
    const normalizedIdx = idx == null ? null : normalizeImageDropIndex(idx)
    const isNoopTarget =
      fromIdx !== null &&
      normalizedIdx !== null &&
      (normalizedIdx === fromIdx || normalizedIdx === fromIdx + 1)
    const nextIdx = isNoopTarget ? null : normalizedIdx
    imageDragOverIndexRef.current = nextIdx
    setImageDragOverIndex(nextIdx)
  }

  const renderImageThumb = (img: (typeof inputImages)[number], idx: number) => {
    const isMaskTarget = maskDraft?.targetImageId === img.id
    // 坏图（超限的、传失败的）× 常显：不用先悬停才找得到删除入口（BUG-49）。
    const isUnusable = unusableIndexes.includes(idx)
    const canRetry = retryableIndexes.includes(idx)
    const isUploading = uploads.items[idx]?.uploading ?? false
    const uploadPercent = uploads.items[idx]?.progress
    const canEdit = !maskTargetImage || isMaskTarget
    const imageHintText = isMaskTarget ? t('image.maskFirstHint') : ''
    const displaySrc = isMaskTarget && maskPreviewUrl ? maskPreviewUrl : img.dataUrl
    const isImageDragging = imageDragIndex === idx
    const isLast = idx === inputImages.length - 1
    const showDropBefore = imageDragOverIndex === idx && imageDragIndex !== idx
    const showDropAfter =
      imageDragOverIndex === inputImages.length && isLast && imageDragIndex !== idx

    const handleDragStart = (e: React.DragEvent) => {
      if (isMaskTarget) {
        showImageHintUntilRelease(img.id)
        e.preventDefault()
        return
      }
      hideImageHint()
      imageDragIndexRef.current = idx
      setImageDragIndex(idx)
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', String(idx))
      const preview = document.createElement('div')
      preview.style.cssText =
        'position:fixed;left:-1000px;top:-1000px;width:72px;height:72px;border-radius:12px;overflow:hidden;box-shadow:0 4px 12px rgba(0,0,0,0.25);'
      const previewImg = document.createElement('img')
      previewImg.src = displaySrc
      previewImg.style.cssText = 'width:72px;height:72px;object-fit:cover;display:block;'
      preview.appendChild(previewImg)
      document.body.appendChild(preview)
      imageDragPreviewRef.current = preview
      e.dataTransfer.setDragImage(preview, 26, 26)
    }

    const handleDragOver = (e: React.DragEvent) => {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      const fromIdx = imageDragIndexRef.current
      if (fromIdx === null || fromIdx === idx) return
      const rect = getSafeBoundingClientRect(e.currentTarget)
      if (!rect) return
      setImageDragTarget(e.clientX < rect.left + rect.width / 2 ? idx : idx + 1, e.clientX)
    }

    const handleDrop = (e: React.DragEvent) => {
      e.preventDefault()
      const fromIdx = imageDragIndexRef.current ?? getDataTransferDragIndex(e)
      const toIdx = imageDragOverIndexRef.current
      if (fromIdx !== null && toIdx !== null) {
        moveInputImage(fromIdx, toIdx)
      }
      resetImageDrag()
    }

    const handleTouchStart = (e: React.TouchEvent) => {
      const touch = e.touches[0]
      thumbLongPressTargetRef.current = { index: idx, imageId: img.id }
      thumbLongPress.start({ x: touch.clientX, y: touch.clientY })
      imageTouchDragRef.current = {
        index: idx,
        startX: touch.clientX,
        startY: touch.clientY,
        moved: false,
      }
      if (isMaskTarget) return
      imageDragIndexRef.current = idx
      setTouchDragPreview(null)
    }

    const handleTouchMove = (e: React.TouchEvent) => {
      const touch = e.touches[0]
      thumbLongPress.move({ x: touch.clientX, y: touch.clientY })
      const touchDrag = imageTouchDragRef.current
      if (touchDrag.index === null) return

      if (isMaskTarget) {
        if (
          Math.abs(touch.clientX - touchDrag.startX) > 6 ||
          Math.abs(touch.clientY - touchDrag.startY) > 6
        ) {
          e.preventDefault()
          showImageHintUntilRelease(img.id)
        }
        return
      }

      touchDrag.moved = true
      clearImageHintTimer()
      setImageHintId(null)
      suppressImageClickRef.current = true
      e.preventDefault()
      setImageDragIndex(touchDrag.index)
      setTouchDragPreview({ src: displaySrc, x: touch.clientX, y: touch.clientY })
      const dropIndex = getTouchDropIndex(touch)
      setImageDragTarget(dropIndex, touch.clientX)
    }

    const handleTouchEnd = (e: React.TouchEvent) => {
      const touchDrag = imageTouchDragRef.current
      thumbLongPress.cancel()
      clearImageHintTimer()
      if (touchDrag.index !== null && imageDragOverIndexRef.current !== null) {
        e.preventDefault()
        moveInputImage(touchDrag.index, imageDragOverIndexRef.current)
      }
      // 抬手后紧跟的 click 要被吞掉（拖拽落位、长按开菜单都不该再开灯箱），下一轮宏任务才复位。
      window.setTimeout(() => {
        suppressImageClickRef.current = false
      }, 0)
      resetImageDrag()
      hideLockedImageHint()
    }

    const handleTouchCancel = () => {
      thumbLongPress.cancel()
      suppressImageClickRef.current = false
      hideLockedImageHint()
      resetImageDrag()
    }

    return (
      <div
        key={img.id}
        data-input-image-index={idx}
        className={`relative group inline-block h-[72px] w-[72px] shrink-0 self-start transition-opacity ${isImageDragging ? 'opacity-40' : ''}`}
        style={{ touchAction: isMaskTarget ? 'auto' : 'none' }}
        draggable={!isMobile}
        onMouseLeave={hideImageHint}
        onDragStart={handleDragStart}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        onDragEnd={resetImageDrag}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onContextMenu={(e) => {
          e.preventDefault()
          setThumbMenu({ index: idx, imageId: img.id, x: e.clientX, y: e.clientY })
        }}
      >
        {showDropBefore && (
          <div className="absolute -left-[5px] top-0 bottom-0 w-[2px] bg-primary rounded-full z-40 shadow-sm pointer-events-none" />
        )}
        {showDropAfter && (
          <div className="absolute -right-[5px] top-0 bottom-0 w-[2px] bg-primary rounded-full z-40 shadow-sm pointer-events-none" />
        )}
        <Hint
          sideOffset={16}
          disableHoverableContent
          tooltip={
            imageHintText || (
              <img
                src={displaySrc}
                alt={mentionLabels(idx) ?? ''}
                className="creation-reference-preview-image"
              />
            )
          }
          className={imageHintText ? undefined : 'creation-reference-preview'}
          open={imageHintText ? imageHintId === img.id && (!isMobile || isMaskTarget) : undefined}
        >
          <div
            className={`creation-reference-frame relative w-[72px] h-[72px] rounded-xl overflow-hidden shadow-sm cursor-grab active:cursor-grabbing select-none ${
              oversizedIndexes.includes(idx) || isUnusable
                ? 'border-2 border-destructive'
                : isMaskTarget
                  ? 'border-2 border-primary'
                  : 'border border-border'
            }`}
            data-oversized={oversizedIndexes.includes(idx) || undefined}
            role="button"
            tabIndex={0}
            aria-label={mentionLabels(idx) ?? undefined}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
              e.preventDefault()
              e.currentTarget.click()
            }}
            onClick={() => {
              if (suppressImageClickRef.current) return
              if (isMaskTarget) {
                setMaskEditorImageId(img.id)
                return
              }
              if (maskTargetImage && !maskConflictNoticeShownRef.current) {
                maskConflictNoticeShownRef.current = true
                showToast(t('image.onlyOneMask'), 'info')
              }
              setLightboxImageId(
                img.id,
                inputImages.map((i) => i.id),
              )
            }}
          >
            {displaySrc && (
              <div className="h-full w-full overflow-hidden">
                <img
                  src={displaySrc}
                  className="w-full h-full object-cover hover:opacity-90 transition-opacity pointer-events-none"
                  alt=""
                />
              </div>
            )}
            {(oversizedIndexes.includes(idx) || isUnusable) && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-10 grid place-items-center bg-background/55 text-destructive"
              >
                <Icon name="error" size="lg" />
              </span>
            )}
            {isUploading && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-1 bg-background/55 text-foreground"
              >
                <Icon
                  name="loading"
                  size="lg"
                  className="animate-spin motion-reduce:animate-none"
                />
                {uploadPercent !== undefined && (
                  <span className="text-label-sm leading-3 tabular-nums">{uploadPercent}%</span>
                )}
              </span>
            )}
            {isMaskTarget && (
              // design-allow arbitrary-font: 72px 缩略图角标，DESIGN.md 允许 7–9px
              <span className="absolute left-1 top-1 rounded bg-primary/90 px-1.5 py-0.5 text-[8px] leading-none text-primary-foreground font-semibold tracking-wider backdrop-blur-sm z-10 pointer-events-none">
                MASK
              </span>
            )}
            {/* design-allow arbitrary-font: 72px 缩略图上的序号角标 */}
            <span className="absolute bottom-1 left-1 flex h-4 w-4 items-center justify-center rounded-full bg-black/55 text-[9px] font-semibold text-white backdrop-blur-sm z-10 pointer-events-none">
              {idx + 1}
            </span>
          </div>
        </Hint>
        {/* 遮罩入口对所有支持 edit（图生图）的模型开放：声明原生 mask 的模型走
              images/edits inpaint；其余模型在 callImageApi 降级为「原图+高亮标注图」软遮罩 */}
        {canRetry ? (
          // 超时、断网这类可重试的失败：同位置换成常显的「重试」，点了只重传这一张（BUG-41）。
          <Hint
            tooltip={t('agent:composer.retryUpload')}
            side="bottom"
            disableHoverableContent
            className="creation-reference-action-hint"
          >
            <Button
              type="button"
              variant="ghost"
              className="creation-reference-retry absolute bottom-0 right-0 z-20 h-6 w-6 rounded-sm bg-black/55 p-0 hover:bg-black/70"
              onClick={(e) => {
                e.stopPropagation()
                uploads.retry(idx)
              }}
              aria-label={t('agent:composer.retryUploadAria', {
                label: mentionLabels(idx) ?? String(idx + 1),
              })}
            >
              <Icon name="refresh" size="xs" className="text-white" />
            </Button>
          </Hint>
        ) : (
          canEdit &&
          supportsMask && (
            <Hint
              tooltip={isMaskTarget ? t('mask.title') : t('image.addMask')}
              side="bottom"
              disableHoverableContent
              className="creation-reference-action-hint"
            >
              <Button
                type="button"
                variant="ghost"
                className="creation-reference-mask absolute bottom-0 right-0 z-20 h-6 w-6 rounded-sm bg-black/55 p-0 opacity-0 transition-opacity hover:bg-black/70 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                onClick={(e) => {
                  e.stopPropagation()
                  setMaskEditorImageId(img.id)
                }}
                title={isMaskTarget ? t('mask.title') : t('image.addMask')}
                aria-label={isMaskTarget ? t('mask.title') : t('image.addMask')}
              >
                <Icon name="brush" size="xs" className="text-white" />
              </Button>
            </Hint>
          )
        )}
        {isVideoMode && idx < 2 && (
          <span className="pointer-events-none absolute inset-x-0.5 bottom-0.5 z-10 rounded-sm bg-black/55 px-1 py-0.5 text-center text-label-sm leading-none text-white">
            {idx === 0 ? t('video:frameSlot.first') : t('video:frameSlot.last')}
          </span>
        )}
        <Hint
          tooltip={t('common:action.remove')}
          side="right"
          disableHoverableContent
          className="creation-reference-action-hint"
        >
          <Button
            type="button"
            variant="ghost"
            aria-label={t('composer:studio.removeReference', { index: idx + 1 })}
            className={`creation-reference-remove transition-opacity ${
              isUnusable
                ? ''
                : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100'
            }`}
            onClick={(e) => {
              e.stopPropagation()
              removeInputImage(idx)
            }}
          >
            <Icon name="close" size="xs" />
          </Button>
        </Hint>
      </div>
    )
  }

  const renderImageThumbs = () => {
    return (
      <div className="contents">
        <div className="contents">{inputImages.map((img, idx) => renderImageThumb(img, idx))}</div>
        {isVideoMode && inputImages.length === 2 && (
          <Hint tooltip={t('video:home.swapFrames')}>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('video:home.swapFrames')}
              className="self-center text-muted-foreground"
              onClick={() => useStore.getState().moveInputImage(1, 0)}
            >
              <Icon name="replace" size="xs" />
            </Button>
          </Hint>
        )}
        {touchDragPreview?.src &&
          createPortal(
            <div
              className="fixed z-[140] h-[72px] w-[72px] overflow-hidden rounded-xl shadow-xl pointer-events-none opacity-90"
              style={{
                left: touchDragPreview.x,
                top: touchDragPreview.y,
                transform: 'translate(-50%, -50%)',
              }}
            >
              <img src={touchDragPreview.src} className="h-full w-full object-cover" alt="" />
            </div>,
            document.body,
          )}
        {thumbMenu && (
          <ContextMenu x={thumbMenu.x} y={thumbMenu.y} onClose={() => setThumbMenu(null)}>
            <ContextMenuItem
              icon={<Icon name="link" />}
              label={t('image.insertMention')}
              onClick={() => {
                insertImageMentionAtCursor(thumbMenu.index)
                setThumbMenu(null)
              }}
            />
            <ContextMenuItem
              icon={<Icon name="assets" />}
              label={t('image.saveAsAsset')}
              onClick={() => {
                startNamingAsset(thumbMenu.imageId)
                setThumbMenu(null)
              }}
            />
          </ContextMenu>
        )}
      </div>
    )
  }

  return (
    <>
      {/* 全屏拖拽遮罩 */}
      {isDragging && (
        <div className="fixed inset-0 z-[100] bg-card/60 backdrop-blur-md flex flex-col items-center justify-center pointer-events-none">
          <div className="flex flex-col items-center gap-4 p-8 rounded-3xl">
            <div
              className={`w-20 h-20 rounded-full border-2 border-dashed flex items-center justify-center ${
                atImageLimit
                  ? 'bg-destructive/10 dark:bg-destructive/10 border-destructive'
                  : 'bg-primary/10 border-primary'
              }`}
            >
              {atImageLimit ? (
                <Icon name="blocked" size="lg" className="text-destructive" />
              ) : (
                <Icon name="image" size="lg" className="text-primary" />
              )}
            </div>
            <div className="text-center">
              {atImageLimit ? (
                <>
                  <p className="text-xl font-semibold text-destructive">
                    {t('image.limitReached', { count: admission.limit, mb: MAX_IMAGE_MB })}
                  </p>
                  <p className="text-sm text-muted-foreground mt-1">{t('image.limitHint')}</p>
                </>
              ) : (
                <>
                  <p className="text-xl font-semibold text-foreground">{t('image.dropToAdd')}</p>
                  <p className="text-sm text-muted-foreground mt-1">
                    {t('image.dropFormats', { count: admission.limit, mb: MAX_IMAGE_MB })}
                  </p>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      <div
        data-input-bar
        className={
          inline
            ? 'studio-history-composer relative z-10 mx-auto w-full max-w-4xl'
            : 'studio-history-composer fixed bottom-4 z-30 max-w-4xl -translate-x-1/2 px-3 transition-all duration-300 sm:bottom-6 sm:px-4'
        }
        style={
          inline
            ? undefined
            : {
                left: 'calc(50% + var(--app-sidebar-width) / 2)',
                width: 'calc(100% - var(--app-sidebar-width))',
              }
        }
      >
        {isBatchMode && batchZoneNotice && (
          <div className="creation-batch-undo-banner" role="status" data-testid="batch-zone-notice">
            <span>{batchZoneNotice.message}</span>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary"
                onClick={() => {
                  setJustMovedSharedId(null)
                  useStore.getState().undoBatchZoneNotice()
                }}
              >
                {t('batch.undo')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('settings.close')}
                className="text-muted-foreground hover:text-foreground"
                onClick={() => useStore.getState().setBatchZoneNotice(null)}
              >
                <Icon name="close" size="xs" />
              </Button>
            </div>
          </div>
        )}
        <CreationFrame ref={cardRef} className={isDragging ? 'ring-2 ring-primary' : ''}>
          <CreationBody
            referencesRef={imagesRef}
            references={
              isBatchMode ? (
                <BatchDualZone
                  loopImages={inputImages}
                  sharedImages={batchSharedImages}
                  mergeLimit={batchMergeLimit}
                  oversizedLoopIndexes={oversizedIndexes}
                  oversizedSharedIndexes={oversizedSharedIndexes}
                  failedLoopIndexes={failedIndexes}
                  failedSharedIndexes={failedSharedIndexes}
                  disabled={batchSending}
                  canAttach={acceptsReferences}
                  justMovedSharedId={justMovedSharedId}
                  onAddLoop={(event) => openAttachMenu(event, 'loop')}
                  onAddShared={(event) => openAttachMenu(event, 'shared')}
                  onRemoveLoop={(idx) => useStore.getState().removeInputImage(idx)}
                  onRemoveShared={(idx) => useStore.getState().removeBatchSharedImage(idx)}
                  onClearLoop={() => {
                    const before = useStore.getState()
                    const count = before.inputImages.length
                    if (count === 0) return
                    const snapshot = {
                      prompt: before.prompt,
                      inputImages: [...before.inputImages],
                      batchSharedImages: [...before.batchSharedImages],
                    }
                    before.clearInputImages()
                    useStore.getState().setBatchZoneNotice({
                      message: t('batch.clearedLoopNotice', { count }),
                      snapshot,
                    })
                  }}
                  onClearShared={() => {
                    const before = useStore.getState()
                    const count = before.batchSharedImages.length
                    if (count === 0) return
                    const snapshot = {
                      prompt: before.prompt,
                      inputImages: [...before.inputImages],
                      batchSharedImages: [...before.batchSharedImages],
                    }
                    before.clearBatchSharedImages()
                    useStore.getState().setBatchZoneNotice({
                      message: t('batch.clearedSharedNotice', { count }),
                      snapshot,
                    })
                  }}
                  onInsertCurrentMention={() => insertImageMentionAtCursor(0)}
                  onInsertSharedMention={(sharedIdx) => insertImageMentionAtCursor(sharedIdx + 1)}
                  onPromoteLoopToShared={handlePromoteLoopToShared}
                  onDemoteSharedToLoop={handleDemoteSharedToLoop}
                  onPreviewImage={(id, list) => setLightboxImageId(id, list)}
                  onDropFiles={(zone, files) => {
                    dragCounter.current = 0
                    setIsDragging(false)
                    handleFilesRef.current(files, zone)
                  }}
                />
              ) : (
                <CreationReferenceStack
                  count={inputImages.length}
                  failed={Boolean(referenceNotice)}
                  uploading={!referenceNotice && Boolean(uploadProgress)}
                  progress={stackProgress}
                  status={referenceNotice ?? uploadProgress ?? undefined}
                  onRemoveFailed={removeUnusableLabel ? removeUnusable : undefined}
                  removeFailedLabel={removeUnusableLabel}
                  showUploadingStatus={false}
                  onClear={() => useStore.getState().clearInputImages()}
                  previews={inputImages
                    .slice(-3)
                    .map((image) => <img key={image.id} src={image.dataUrl} alt="" />)}
                  add={
                    <Button
                      variant="ghost"
                      className="creation-add"
                      aria-label={t('studio.addReference')}
                      aria-disabled={attachDisabled || undefined}
                      title={attachDisabled ? attachDisabledReason : undefined}
                      onClick={(event) => !attachDisabled && openAttachMenu(event, 'loop')}
                    >
                      <Icon name="add" />
                      <span>{t('studio.reference')}</span>
                    </Button>
                  }
                >
                  {renderImageThumbs()}
                </CreationReferenceStack>
              )
            }
          >
            {/* 输入框 */}
            {activeLook && !toCanvas && !isVideoMode && (
              <LookCapsule
                look={activeLook}
                issue={lookCheck && !lookCheck.ok ? lookCheck : null}
                onRemove={() => useActiveLook.getState().set(null)}
              />
            )}
            <WorkbenchPrompt
              editorRef={editorRef}
              imagesRef={imagesRef}
              attachmentRevision={attachmentRevision}
              creationMode={creationMode}
              skills={skills}
              mentionLabels={mentionLabels}
              admission={admission}
              batchMergeLimit={batchMergeLimit}
              maskPreviewUrl={maskPreviewUrl}
              referencesExpanded={referencesExpanded}
              isBatchMode={isBatchMode}
              toCanvas={toCanvas}
              submitReady={submitReady}
              submit={submit}
              handlePromoteLoopToShared={handlePromoteLoopToShared}
            />
          </CreationBody>
          <DraftSceneHint
            imageCount={batchActive ? batchImageCount : submitImageCount}
            creationMode={creationMode}
          />
          {generateOverflow && (
            <div
              className="creation-multi-scene-hint items-center"
              role="status"
              data-testid="generate-overflow-hint"
            >
              <p className="creation-multi-scene-hint-text">
                {t('batch.overflowInImageMode', {
                  max: batchMergeLimit,
                  count: inputImages.length,
                })}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="shrink-0 bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary"
                onClick={() => useStore.getState().setCreateTarget('batch')}
              >
                {t('batch.switchToBatch')}
              </Button>
            </div>
          )}
          <CreationToolbar
            mode={inline ? <StableTargetPicker /> : undefined}
            status={
              // 参考区展开时原因句已在参考图上方，输入框下不再重复一遍；批量双区没有折叠条，始终在下方展示。
              videoNotice ||
              (!isVideoMode && gifNotice) ||
              batchBlockingNotice ||
              sharedReferenceNotice ||
              (referenceNotice &&
                (isBatchMode || !(referencesExpanded && inputImages.length > 0))) ? (
                <span role="alert" className="text-xs leading-snug text-destructive">
                  {videoNotice ??
                    (!isVideoMode ? gifNotice : null) ??
                    batchBlockingNotice ??
                    sharedReferenceNotice ??
                    referenceNotice}
                </span>
              ) : (
                <>
                  {maskDraft && promptBlank && !activeLook && !toCanvas && !isVideoMode && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setPrompt(MASK_ERASE_INSTRUCTION)}
                    >
                      {t('mask.eraseSelection')}
                    </Button>
                  )}
                  {showPromptCount && (
                    <span
                      className={cn(
                        'text-xs tabular-nums',
                        promptTooLong ? 'text-destructive' : 'text-muted-foreground',
                      )}
                    >
                      {promptLength.toLocaleString()}/{promptMax.toLocaleString()}
                    </span>
                  )}
                  <SubmissionBillingAction
                    blockedAction={submissionGuard.blockedAction}
                    className="text-xs"
                  />
                  {quoteDegrade && (
                    <span className="text-xs leading-snug text-muted-foreground">
                      {t(image26DegradeNoticeKey(quoteDegrade.kind), { ns: 'task' })}
                    </span>
                  )}
                </>
              )
            }
            action={
              <Hint
                tooltip={
                  submitBlockedTip || (submitTitle !== submitLabel ? submitTitle : undefined)
                }
              >
                <span className="inline-flex">
                  <CreationSend
                    autoTooltip={false}
                    cost={batchImageCount > 0 ? batchTotalCredits?.toLocaleString() : undefined}
                    streaming={lookSubmitting}
                    busy={batchSending || canvasSubmitting}
                    onClick={onSubmitClick}
                    disabled={submitDisabled}
                    aria-description={submitTitle !== submitLabel ? submitTitle : undefined}
                    aria-label={submitLabel}
                  />
                </span>
              </Hint>
            }
          >
            {creationMode === 'video' ? (
              <StableVideoParams hasFirstFrame={inputImages.length > 0} />
            ) : creationMode === 'agent' ? (
              <StableAgentParams />
            ) : (
              <>
                <StableParamControls
                  showCount
                  fixedCount={batchActive ? batchImageCount : undefined}
                />
                {isBatchMode && (
                  <BatchExamplesPopover
                    loopImages={inputImages}
                    sharedImages={batchSharedImages}
                    mergeLimit={batchMergeLimit}
                    taskCount={batchImageCount}
                    slotVariants={slotVariants}
                    totalCredits={batchImageCount > 0 ? batchTotalCredits : undefined}
                    onApplyPrompt={(nextPrompt) => {
                      setPrompt(nextPrompt)
                      editorRef.current?.focusAt(getVisiblePrompt(nextPrompt, mentionLabels).length)
                    }}
                  />
                )}
              </>
            )}
          </CreationToolbar>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            aria-label={t('image.attachImages')}
            onChange={handleFileUpload}
          />
          <input
            ref={folderInputRef}
            type="file"
            // React 的类型里没有这个非标准属性，但 Chrome / Edge / Safari / Firefox 都支持。
            {...{ webkitdirectory: '' }}
            multiple
            className="hidden"
            aria-label={t('image.attachFolder')}
            onChange={(e) => {
              // 文件夹选出来的是数组快照，排完序再交给同一条入口，清空 input 才能重选同一个文件夹。
              const { files } = filesFromFolderInput(e.target.files)
              e.target.value = ''
              handleFilesRef.current(files)
            }}
          />
          {attachMenu && (
            <ContextMenu x={attachMenu.x} y={attachMenu.y} onClose={() => setAttachMenu(null)}>
              <ContextMenuItem
                icon={<Icon name="images" />}
                label={t('image.attachImages')}
                onClick={() => {
                  setAttachMenu(null)
                  fileInputRef.current?.click()
                }}
              />
              <ContextMenuItem
                icon={<Icon name="folder" />}
                label={t('image.attachFolder')}
                onClick={() => {
                  setAttachMenu(null)
                  folderInputRef.current?.click()
                }}
              />
              <ContextMenuItem
                icon={<Icon name="assets" />}
                label={t('studio.library')}
                onClick={() => {
                  const zone = isBatchMode ? attachZoneRef.current : 'loop'
                  setAttachMenu(null)
                  setLibraryPickerZone(zone)
                }}
              />
            </ContextMenu>
          )}
          {libraryPickerZone && (
            <NodeAssetPicker
              description={t('library:panel.pickToAttach')}
              onClose={() => setLibraryPickerZone(null)}
              onChoose={(asset, imageId) => {
                const zone = libraryPickerZone
                const targetAdmission = zone === 'shared' ? sharedAdmission : admission
                const revision = attachmentRevision.current
                setLibraryPickerZone(null)
                void useLibraryStore
                  .getState()
                  .attachAsset(asset.id, targetAdmission, {
                    targetZone: zone,
                    imageId,
                    shouldCommit: () => revision === attachmentRevision.current,
                  })
                  .catch(() => {
                    showToast(t('library:toast.assetImageMissing'), 'error')
                  })
              }}
            />
          )}
        </CreationFrame>
      </div>
    </>
  )
}
