import type { PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react'
import { useEffect, useRef, useState } from 'react'
import { describeError, i18next, UserFacingError, useTranslation } from '../i18n'
import { canvasToBlob, loadImage } from '../lib/canvasImage'
import { storeImage } from '../lib/db'
import {
  assertUsableMaskCoverage,
  classifyMaskAlpha,
  expandMaskSelection,
  fillMaskLasso,
  isUsableMaskLasso,
  maskPaintOperation,
} from '../lib/mask'
import { prepareMaskTargetDataUrl } from '../lib/maskPreprocess'
import {
  clampViewTransform,
  clientPointToCanvasPoint,
  getComfortableInitialTransform,
  getPinchTransform,
  type Point,
  type ViewTransform,
  zoomAtPoint,
} from '../lib/viewportTransform'
import { ensureImageCached, useStore } from '../store'
import Overlay from './patterns/Overlay'
import { Button } from './ui/button'
import { Icon } from './ui/icon'
import { Slider } from './ui/slider'

type Tool = 'lasso' | 'brush' | 'eraser'

interface CanvasSize {
  width: number
  height: number
}

interface SliderAnchor {
  left: number
  bottom: number
}

interface PinchGesture {
  startTransform: ViewTransform
  startCentroid: Point
  startDistance: number
}

interface PanGesture {
  pointerId: number
  startPoint: Point
  startTransform: ViewTransform
}

const DEFAULT_VIEW_TRANSFORM: ViewTransform = { scale: 1, x: 0, y: 0 }

function getCanvasPoint(
  canvas: HTMLCanvasElement,
  event: ReactPointerEvent<HTMLCanvasElement>,
): Point {
  return clientPointToCanvasPoint(
    canvas.getBoundingClientRect(),
    { x: event.clientX, y: event.clientY },
    { width: canvas.width, height: canvas.height },
  )
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function centroid(a: Point, b: Point): Point {
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
  }
}

function firstTwoPointers(points: Map<number, Point>): [Point, Point] | null {
  const values = Array.from(points.values())
  return values.length >= 2 ? [values[0], values[1]] : null
}

function fillWhiteMask(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new UserFacingError(i18next.t('mask.canvasUnsupported', { ns: 'composer' }))
  ctx.globalCompositeOperation = 'source-over'
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
}

function drawMaskImageToCanvas(maskImage: HTMLImageElement, maskCanvas: HTMLCanvasElement) {
  const maskAspect = maskImage.naturalWidth / maskImage.naturalHeight
  const canvasAspect = maskCanvas.width / maskCanvas.height
  if (Math.abs(maskAspect - canvasAspect) > 0.001) {
    throw new UserFacingError(i18next.t('mask.sizeMismatch', { ns: 'composer' }))
  }

  const maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true })
  if (!maskCtx) throw new UserFacingError(i18next.t('mask.canvasUnsupported', { ns: 'composer' }))
  maskCtx.clearRect(0, 0, maskCanvas.width, maskCanvas.height)
  maskCtx.imageSmoothingEnabled = true
  maskCtx.imageSmoothingQuality = 'high'
  maskCtx.drawImage(maskImage, 0, 0, maskCanvas.width, maskCanvas.height)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () =>
      reject(
        reader.error ?? new UserFacingError(i18next.t('mask.exportFailed', { ns: 'composer' })),
      )
    reader.readAsDataURL(blob)
  })
}

export default function MaskEditorModal() {
  const { t } = useTranslation(['composer', 'common'])
  const imageId = useStore((s) => s.maskEditorImageId)
  const setMaskEditorImageId = useStore((s) => s.setMaskEditorImageId)
  const session = useStore((s) => s.maskEditorSession)
  const setConfirmDialog = useStore((s) => s.setConfirmDialog)
  const showToast = useStore((s) => s.showToast)

  const imageCanvasRef = useRef<HTMLCanvasElement>(null)
  const previewCanvasRef = useRef<HTMLCanvasElement>(null)
  const maskCanvasRef = useRef<HTMLCanvasElement>(null)
  const cursorCanvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const baseFrameRef = useRef<HTMLDivElement>(null)
  const brushSizeControlRef = useRef<HTMLDivElement>(null)
  const brushSizeButtonRef = useRef<HTMLButtonElement>(null)
  const brushSizePanelRef = useRef<HTMLDivElement>(null)
  const maskInfoTimerRef = useRef<number | null>(null)
  const activePointerIdRef = useRef<number | null>(null)
  const lastPointRef = useRef<Point | null>(null)
  const lassoPointsRef = useRef<Point[]>([])
  const pointerPositionsRef = useRef<Map<number, Point>>(new Map())
  const pinchGestureRef = useRef<PinchGesture | null>(null)
  const panGestureRef = useRef<PanGesture | null>(null)
  const undoStackRef = useRef<ImageData[]>([])
  const redoStackRef = useRef<ImageData[]>([])
  const editDepthRef = useRef(0)
  const cleanEditDepthRef = useRef<number | null>(0)
  const pendingStrokeRestoreRef = useRef<{
    editDepth: number
    cleanEditDepth: number | null
    shiftedUndo: ImageData | null
    redoStack: ImageData[]
  } | null>(null)
  const previewFrameRef = useRef<number | null>(null)
  const saveTokenRef = useRef(0)
  const savingRef = useRef(false)
  const sessionIdRef = useRef(0)
  const activeSessionIdRef = useRef(0)
  const viewTransformRef = useRef<ViewTransform>(DEFAULT_VIEW_TRANSFORM)

  const [sourceDataUrl, setSourceDataUrl] = useState('')
  const [size, setSize] = useState<CanvasSize | null>(null)
  const [tool, setTool] = useState<Tool>('lasso')
  const [brushSize, setBrushSize] = useState(64)
  const [showBrushControls, setShowBrushControls] = useState(false)
  const [viewTransform, setViewTransform] = useState<ViewTransform>(DEFAULT_VIEW_TRANSFORM)
  const [isLoading, setIsLoading] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [historyState, setHistoryState] = useState({ undo: 0, redo: 0 })
  const [hoverPoint, setHoverPoint] = useState<Point | null>(null)
  const [isPointerOverCanvas, setIsPointerOverCanvas] = useState(false)
  const [isAltKeyPressed, setIsAltKeyPressed] = useState(false)
  const [isPanning, setIsPanning] = useState(false)
  const [sliderAnchor, setSliderAnchor] = useState<SliderAnchor | null>(null)
  const [showMaskInfo, setShowMaskInfo] = useState(false)

  const close = () => {
    if (isSaving || savingRef.current) return
    const hasUnsavedChanges =
      cleanEditDepthRef.current === null || editDepthRef.current !== cleanEditDepthRef.current
    if (hasUnsavedChanges) {
      setConfirmDialog({
        title: t('mask.discardTitle'),
        message: t('mask.discardMessage'),
        confirmText: t('mask.discardConfirm'),
        tone: 'danger',
        action: () => setMaskEditorImageId(null),
      })
      return
    }
    setMaskEditorImageId(null)
  }
  useEffect(
    () => () => {
      if (maskInfoTimerRef.current != null) {
        window.clearTimeout(maskInfoTimerRef.current)
      }
    },
    [],
  )

  const showMaskInfoPopover = () => setShowMaskInfo(true)

  const hideMaskInfoPopover = () => {
    setShowMaskInfo(false)
    clearMaskInfoTimer()
  }

  const clearMaskInfoTimer = () => {
    if (maskInfoTimerRef.current != null) {
      window.clearTimeout(maskInfoTimerRef.current)
      maskInfoTimerRef.current = null
    }
  }

  const startMaskInfoTouch = () => {
    maskInfoTimerRef.current = window.setTimeout(() => {
      setShowMaskInfo(true)
      maskInfoTimerRef.current = null
    }, 450)
  }

  // 遮罩存哪、怎么清，一概由开会话的那一方决定。
  const removeMask = session?.onRemove

  const handleRemoveMask = () => {
    if (!removeMask || !isReady || isSaving || savingRef.current) return
    setConfirmDialog({
      title: t('mask.remove'),
      message: t('mask.removeMessage'),
      tone: 'danger',
      action: async () => {
        if (savingRef.current) return
        savingRef.current = true
        setIsSaving(true)
        try {
          await removeMask()
          setMaskEditorImageId(null)
          showToast(t('mask.removed'), 'success')
        } catch (err) {
          showToast(describeError(err), 'error')
        } finally {
          savingRef.current = false
          setIsSaving(false)
        }
      },
    })
  }

  function commitViewTransform(nextTransform: ViewTransform) {
    const frame = baseFrameRef.current
    const clamped = frame
      ? clampViewTransform(nextTransform, { width: frame.clientWidth, height: frame.clientHeight })
      : nextTransform
    viewTransformRef.current = clamped
    setViewTransform(clamped)
  }

  function resetViewTransform() {
    const frame = baseFrameRef.current
    const stage = stageRef.current
    const isCompactLayout = window.matchMedia('(max-width: 1023px)').matches
    if (!frame || !stage) {
      commitViewTransform(DEFAULT_VIEW_TRANSFORM)
      return
    }

    commitViewTransform(
      getComfortableInitialTransform(
        { width: frame.clientWidth, height: frame.clientHeight },
        { width: stage.clientWidth, height: stage.clientHeight },
        isCompactLayout,
      ),
    )
  }

  function cancelActiveStroke() {
    if (activePointerIdRef.current == null) return
    if (lassoPointsRef.current.length) {
      lassoPointsRef.current = []
      renderPreview()
    } else {
      const previous = undoStackRef.current.pop()
      const restore = pendingStrokeRestoreRef.current
      if (restore) {
        if (restore.shiftedUndo) undoStackRef.current.unshift(restore.shiftedUndo)
        redoStackRef.current = restore.redoStack
        editDepthRef.current = restore.editDepth
        cleanEditDepthRef.current = restore.cleanEditDepth
      } else if (previous) {
        editDepthRef.current = Math.max(0, editDepthRef.current - 1)
      }
      if (previous) restoreMask(previous)
    }
    pendingStrokeRestoreRef.current = null
    activePointerIdRef.current = null
    lastPointRef.current = null
    syncHistoryState()
  }

  function beginPinchGesture() {
    const pointers = firstTwoPointers(pointerPositionsRef.current)
    const frame = baseFrameRef.current
    if (!pointers || !frame) return

    const rect = frame.getBoundingClientRect()
    const startCentroid = centroid(pointers[0], pointers[1])
    pinchGestureRef.current = {
      startTransform: viewTransformRef.current,
      startCentroid: {
        x: startCentroid.x - rect.left,
        y: startCentroid.y - rect.top,
      },
      startDistance: distance(pointers[0], pointers[1]),
    }
  }

  function updatePinchGesture() {
    const pointers = firstTwoPointers(pointerPositionsRef.current)
    const gesture = pinchGestureRef.current
    const frame = baseFrameRef.current
    if (!pointers || !gesture || !frame) return

    const rect = frame.getBoundingClientRect()
    const nextCentroid = centroid(pointers[0], pointers[1])
    commitViewTransform(
      getPinchTransform({
        startTransform: gesture.startTransform,
        startCentroid: gesture.startCentroid,
        nextCentroid: {
          x: nextCentroid.x - rect.left,
          y: nextCentroid.y - rect.top,
        },
        startDistance: gesture.startDistance,
        nextDistance: distance(pointers[0], pointers[1]),
        viewportSize: { width: frame.clientWidth, height: frame.clientHeight },
      }),
    )
  }

  function syncHistoryState() {
    setHistoryState({
      undo: undoStackRef.current.length,
      redo: redoStackRef.current.length,
    })
  }

  function renderPreviewNow() {
    const maskCanvas = maskCanvasRef.current
    const previewCanvas = previewCanvasRef.current
    if (!maskCanvas || !previewCanvas) return

    const previewCtx = previewCanvas.getContext('2d')
    if (!previewCtx) return

    previewFrameRef.current = null
    previewCtx.save()
    previewCtx.clearRect(0, 0, previewCanvas.width, previewCanvas.height)
    previewCtx.globalCompositeOperation = 'source-over'
    previewCtx.fillStyle = 'rgba(59, 130, 246, 0.58)'
    previewCtx.fillRect(0, 0, previewCanvas.width, previewCanvas.height)
    previewCtx.globalCompositeOperation = 'destination-out'
    previewCtx.drawImage(maskCanvas, 0, 0)
    const path = lassoPointsRef.current
    if (path.length > 1) {
      previewCtx.globalCompositeOperation = 'source-over'
      previewCtx.beginPath()
      previewCtx.moveTo(path[0]!.x, path[0]!.y)
      for (const point of path.slice(1)) previewCtx.lineTo(point.x, point.y)
      previewCtx.closePath()
      previewCtx.fillStyle = 'rgba(59, 130, 246, 0.35)'
      previewCtx.fill('evenodd')
      previewCtx.lineWidth = 2 / viewTransformRef.current.scale
      previewCtx.strokeStyle = '#fff'
      previewCtx.stroke()
    }
    previewCtx.restore()
  }

  function renderPreview() {
    if (previewFrameRef.current != null) return
    previewFrameRef.current = window.requestAnimationFrame(renderPreviewNow)
  }

  function updateCursor(point: Point | null) {
    const cursorCanvas = cursorCanvasRef.current
    const stage = stageRef.current
    const frame = baseFrameRef.current
    const maskCanvas = maskCanvasRef.current
    const ctx = cursorCanvas?.getContext('2d')
    if (!cursorCanvas || !ctx || !stage || !frame || !maskCanvas) return

    const dpr = window.devicePixelRatio || 1
    const width = stage.clientWidth
    const height = stage.clientHeight
    if (
      cursorCanvas.width !== Math.round(width * dpr) ||
      cursorCanvas.height !== Math.round(height * dpr)
    ) {
      cursorCanvas.width = Math.round(width * dpr)
      cursorCanvas.height = Math.round(height * dpr)
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    if (!point) return

    const scale = viewTransformRef.current.scale
    const stageRect = stage.getBoundingClientRect()
    const frameRect = frame.getBoundingClientRect()
    const frameLeft = frameRect.left - stageRect.left
    const frameTop = frameRect.top - stageRect.top
    const x =
      frameLeft +
      (point.x / maskCanvas.width) * frame.clientWidth * scale +
      viewTransformRef.current.x
    const y =
      frameTop +
      (point.y / maskCanvas.height) * frame.clientHeight * scale +
      viewTransformRef.current.y
    const radius =
      tool === 'lasso' ? 3 : (brushSize / 2 / maskCanvas.width) * frame.clientWidth * scale

    ctx.save()
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)'
    ctx.stroke()

    ctx.strokeStyle = 'rgba(0, 0, 0, 0.4)'
    ctx.beginPath()
    ctx.arc(x, y, radius + 1, 0, Math.PI * 2)
    ctx.stroke()

    ctx.beginPath()
    ctx.arc(x, y, Math.max(0, radius - 1), 0, Math.PI * 2)
    ctx.stroke()

    const crosshairSize = 5
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)'
    ctx.beginPath()
    ctx.moveTo(x - crosshairSize, y)
    ctx.lineTo(x + crosshairSize, y)
    ctx.moveTo(x, y - crosshairSize)
    ctx.lineTo(x, y + crosshairSize)
    ctx.stroke()

    ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)'
    ctx.beginPath()
    ctx.moveTo(x - crosshairSize, y)
    ctx.lineTo(x + crosshairSize, y)
    ctx.moveTo(x, y - crosshairSize)
    ctx.lineTo(x, y + crosshairSize)
    ctx.stroke()
    ctx.restore()
  }

  function getViewportCenterCanvasPoint(): Point | null {
    const frame = baseFrameRef.current
    const maskCanvas = maskCanvasRef.current
    if (!frame || !maskCanvas) return null

    const transform = viewTransformRef.current
    return {
      x:
        ((frame.clientWidth / 2 - transform.x) / transform.scale / frame.clientWidth) *
        maskCanvas.width,
      y:
        ((frame.clientHeight / 2 - transform.y) / transform.scale / frame.clientHeight) *
        maskCanvas.height,
    }
  }

  function pushUndoSnapshot(trackForCancel = false) {
    const canvas = maskCanvasRef.current
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    if (!canvas || !ctx) return

    const prevEditDepth = editDepthRef.current
    const prevCleanEditDepth = cleanEditDepthRef.current
    const prevRedoStack = trackForCancel ? [...redoStackRef.current] : []
    if (
      redoStackRef.current.length > 0 &&
      cleanEditDepthRef.current !== null &&
      cleanEditDepthRef.current > editDepthRef.current
    ) {
      cleanEditDepthRef.current = null
    }
    undoStackRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height))
    editDepthRef.current += 1
    let shiftedUndo: ImageData | null = null
    if (undoStackRef.current.length > 40) {
      shiftedUndo = undoStackRef.current.shift() ?? null
      if (
        cleanEditDepthRef.current !== null &&
        editDepthRef.current - undoStackRef.current.length > cleanEditDepthRef.current
      ) {
        cleanEditDepthRef.current = null
      }
    }
    pendingStrokeRestoreRef.current = trackForCancel
      ? {
          editDepth: prevEditDepth,
          cleanEditDepth: prevCleanEditDepth,
          shiftedUndo,
          redoStack: prevRedoStack,
        }
      : null
    redoStackRef.current = []
    syncHistoryState()
  }

  function restoreMask(imageData: ImageData) {
    const canvas = maskCanvasRef.current
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    if (!canvas || !ctx) return

    ctx.putImageData(imageData, 0, 0)
    renderPreview()
  }

  function paintOperation(nextTool: Tool): GlobalCompositeOperation {
    return maskPaintOperation(
      nextTool === 'lasso' ? 'brush' : nextTool,
      session?.keepSemantics ?? false,
    )
  }

  function drawAt(point: Point, nextTool = tool) {
    const canvas = maskCanvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return

    ctx.save()
    ctx.globalCompositeOperation = paintOperation(nextTool)
    ctx.fillStyle = '#fff'
    ctx.beginPath()
    ctx.arc(point.x, point.y, brushSize / 2, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
    renderPreview()
  }

  function drawStroke(from: Point, to: Point, nextTool = tool) {
    const canvas = maskCanvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return

    ctx.save()
    ctx.globalCompositeOperation = paintOperation(nextTool)
    ctx.strokeStyle = '#fff'
    ctx.lineWidth = brushSize
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x, to.y)
    ctx.stroke()
    ctx.restore()
    renderPreview()
  }

  useEffect(() => {
    if (!imageId) {
      activeSessionIdRef.current = 0
      return
    }

    const nextSessionId = sessionIdRef.current + 1
    sessionIdRef.current = nextSessionId
    activeSessionIdRef.current = nextSessionId

    return () => {
      if (activeSessionIdRef.current === nextSessionId) {
        activeSessionIdRef.current = 0
      }
    }
  }, [imageId])

  useEffect(() => {
    if (!imageId) {
      if (previewFrameRef.current != null) {
        window.cancelAnimationFrame(previewFrameRef.current)
        previewFrameRef.current = null
      }
      setSourceDataUrl('')
      setSize(null)
      setIsLoading(false)
      pointerPositionsRef.current.clear()
      pinchGestureRef.current = null
      panGestureRef.current = null
      setIsPanning(false)
      viewTransformRef.current = DEFAULT_VIEW_TRANSFORM
      setViewTransform(DEFAULT_VIEW_TRANSFORM)
      undoStackRef.current = []
      redoStackRef.current = []
      editDepthRef.current = 0
      cleanEditDepthRef.current = 0
      pendingStrokeRestoreRef.current = null
      syncHistoryState()
      return
    }

    const targetImageId = imageId
    setTool(session?.keepSemantics ? 'brush' : 'lasso')
    lassoPointsRef.current = []
    let cancelled = false
    setIsLoading(true)
    setSourceDataUrl('')
    setSize(null)
    undoStackRef.current = []
    redoStackRef.current = []
    editDepthRef.current = 0
    cleanEditDepthRef.current = 0
    pendingStrokeRestoreRef.current = null
    syncHistoryState()

    async function loadCanvases() {
      try {
        const dataUrl = session?.targetDataUrl ?? (await ensureImageCached(targetImageId))
        if (cancelled) return
        if (!dataUrl) {
          showToast(t('mask.imageMissing'), 'error')
          setMaskEditorImageId(null)
          return
        }

        const preparedTarget = await prepareMaskTargetDataUrl(dataUrl)
        const image = await loadImage(preparedTarget.dataUrl)
        if (cancelled) return

        const nextSize = { width: preparedTarget.width, height: preparedTarget.height }
        const imageCanvas = imageCanvasRef.current
        const previewCanvas = previewCanvasRef.current
        const maskCanvas = maskCanvasRef.current
        if (!imageCanvas || !previewCanvas || !maskCanvas) return

        for (const canvas of [imageCanvas, previewCanvas, maskCanvas]) {
          canvas.width = nextSize.width
          canvas.height = nextSize.height
        }

        const imageCtx = imageCanvas.getContext('2d')
        if (!imageCtx) throw new UserFacingError(t('mask.canvasUnsupported'))
        imageCtx.clearRect(0, 0, imageCanvas.width, imageCanvas.height)
        imageCtx.drawImage(image, 0, 0)

        fillWhiteMask(maskCanvas)

        const initialMask = session?.maskDataUrl ?? null
        if (initialMask) {
          try {
            const draftImage = await loadImage(initialMask)
            if (cancelled) return
            drawMaskImageToCanvas(draftImage, maskCanvas)
          } catch (err) {
            fillWhiteMask(maskCanvas)
            showToast(t('mask.draftLoadFailed', { reason: describeError(err) }), 'error')
          }
        }

        renderPreview()
        setSourceDataUrl(preparedTarget.dataUrl)
        setSize(nextSize)
        if (preparedTarget.wasResized) {
          showToast(
            t('mask.resized', {
              original: `${preparedTarget.originalWidth}×${preparedTarget.originalHeight}`,
              resized: `${preparedTarget.width}×${preparedTarget.height}`,
            }),
            'info',
          )
        }
        requestAnimationFrame(() => resetViewTransform())
      } catch (err) {
        if (!cancelled) {
          showToast(describeError(err), 'error')
          setMaskEditorImageId(null)
        }
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }

    void loadCanvases()

    return () => {
      cancelled = true
      if (previewFrameRef.current != null) {
        window.cancelAnimationFrame(previewFrameRef.current)
        previewFrameRef.current = null
      }
      activePointerIdRef.current = null
      lastPointRef.current = null
      pointerPositionsRef.current.clear()
      pinchGestureRef.current = null
      panGestureRef.current = null
      setIsPanning(false)
    }
  }, [imageId, session, setMaskEditorImageId, showToast])

  useEffect(() => {
    if (isAltKeyPressed) {
      updateCursor(null)
    } else if (showBrushControls && !isPointerOverCanvas && size) {
      updateCursor(getViewportCenterCanvasPoint())
    } else {
      updateCursor(hoverPoint)
    }
  }, [
    brushSize,
    tool,
    viewTransform,
    hoverPoint,
    isPointerOverCanvas,
    showBrushControls,
    size,
    isAltKeyPressed,
  ])

  const isReady = Boolean(sourceDataUrl && size && !isLoading)

  const handleUndo = () => {
    if (!isReady || isSaving || activePointerIdRef.current !== null) return
    const canvas = maskCanvasRef.current
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    const previous = undoStackRef.current.pop()
    if (!canvas || !ctx || !previous) return

    redoStackRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height))
    editDepthRef.current -= 1
    restoreMask(previous)
    syncHistoryState()
  }

  const handleRedo = () => {
    if (!isReady || isSaving || activePointerIdRef.current !== null) return
    const canvas = maskCanvasRef.current
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    const next = redoStackRef.current.pop()
    if (!canvas || !ctx || !next) return

    undoStackRef.current.push(ctx.getImageData(0, 0, canvas.width, canvas.height))
    editDepthRef.current += 1
    restoreMask(next)
    syncHistoryState()
  }

  const undoRedoRef = useRef<{ undo: () => void; redo: () => void }>({
    undo: handleUndo,
    redo: handleRedo,
  })
  useEffect(() => {
    undoRedoRef.current = { undo: handleUndo, redo: handleRedo }
  })

  useEffect(() => {
    if (!imageId) return

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.altKey) setIsAltKeyPressed(true)
      if (event.defaultPrevented || useStore.getState().confirmDialog) return
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        const key = event.key.toLowerCase()
        if (key === 'z' && !event.shiftKey) {
          event.preventDefault()
          undoRedoRef.current.undo()
        } else if ((key === 'z' && event.shiftKey) || key === 'y') {
          event.preventDefault()
          undoRedoRef.current.redo()
        }
      }
    }
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Alt') setIsAltKeyPressed(false)
    }
    const handleBlur = () => setIsAltKeyPressed(false)

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('keyup', handleKeyUp)
    window.addEventListener('blur', handleBlur)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('keyup', handleKeyUp)
      window.removeEventListener('blur', handleBlur)
    }
  }, [imageId])

  useEffect(() => {
    if (!imageId) {
      setShowBrushControls(false)
      setSliderAnchor(null)
      setShowMaskInfo(false)
      clearMaskInfoTimer()
    }
  }, [imageId])

  useEffect(() => {
    if (!imageId || (!showBrushControls && !showMaskInfo)) return
    const dismissPopover = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.keyCode === 229 ||
        useStore.getState().confirmDialog
      )
        return
      event.preventDefault()
      event.stopImmediatePropagation()
      setShowBrushControls(false)
      setSliderAnchor(null)
      setShowMaskInfo(false)
      clearMaskInfoTimer()
    }
    window.addEventListener('keydown', dismissPopover, true)
    return () => window.removeEventListener('keydown', dismissPopover, true)
  }, [imageId, showBrushControls, showMaskInfo])

  useEffect(() => {
    if (!showBrushControls) return

    const closeBrushControls = (event: PointerEvent) => {
      const control = brushSizeControlRef.current
      const panel = brushSizePanelRef.current
      if (control?.contains(event.target as Node)) return
      if (panel?.contains(event.target as Node)) return
      setShowBrushControls(false)
      setSliderAnchor(null)
    }

    document.addEventListener('pointerdown', closeBrushControls, true)
    return () => document.removeEventListener('pointerdown', closeBrushControls, true)
  }, [showBrushControls])

  useEffect(() => {
    const frame = baseFrameRef.current
    if (!frame || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(() => {
      commitViewTransform(viewTransformRef.current)
    })
    observer.observe(frame)
    return () => observer.disconnect()
  }, [size])

  if (!imageId) return null

  const canUndo = historyState.undo > 0 && isReady && !isSaving
  const canRedo = historyState.redo > 0 && isReady && !isSaving
  const isZoomed =
    viewTransform.scale > 1.01 || Math.abs(viewTransform.x) > 1 || Math.abs(viewTransform.y) > 1

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!isReady || isSaving || (event.pointerType !== 'touch' && event.button !== 0)) return
    event.preventDefault()
    setShowBrushControls(false)
    setSliderAnchor(null)
    const canvas = event.currentTarget

    if (event.altKey) {
      if (!canvas.hasPointerCapture(event.pointerId)) {
        canvas.setPointerCapture(event.pointerId)
      }
      panGestureRef.current = {
        pointerId: event.pointerId,
        startPoint: { x: event.clientX, y: event.clientY },
        startTransform: viewTransformRef.current,
      }
      setIsPanning(true)
      updateCursor(null)
      return
    }

    pointerPositionsRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (!canvas.hasPointerCapture(event.pointerId)) {
      canvas.setPointerCapture(event.pointerId)
    }

    if (pointerPositionsRef.current.size >= 2) {
      cancelActiveStroke()
      beginPinchGesture()
      return
    }

    activePointerIdRef.current = event.pointerId
    const point = getCanvasPoint(canvas, event)
    lastPointRef.current = point
    if (tool === 'lasso') {
      lassoPointsRef.current = [point]
      renderPreview()
    } else {
      pushUndoSnapshot(true)
      drawAt(point)
    }
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const point = getCanvasPoint(event.currentTarget, event)
    if (event.pointerType !== 'touch') {
      setIsPointerOverCanvas(true)
      setHoverPoint(point)
      updateCursor(event.altKey || isAltKeyPressed ? null : point)
    }

    const panGesture = panGestureRef.current
    if (panGesture?.pointerId === event.pointerId) {
      const frame = baseFrameRef.current
      if (!frame) return

      event.preventDefault()
      commitViewTransform({
        scale: panGesture.startTransform.scale,
        x: panGesture.startTransform.x + event.clientX - panGesture.startPoint.x,
        y: panGesture.startTransform.y + event.clientY - panGesture.startPoint.y,
      })
      return
    }

    if (pointerPositionsRef.current.has(event.pointerId)) {
      pointerPositionsRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    }
    if (pinchGestureRef.current && pointerPositionsRef.current.size >= 2) {
      event.preventDefault()
      updatePinchGesture()
      return
    }
    if (
      activePointerIdRef.current !== event.pointerId ||
      !lastPointRef.current ||
      !isReady ||
      isSaving
    )
      return
    event.preventDefault()
    if (lassoPointsRef.current.length) {
      if (distance(lassoPointsRef.current[lassoPointsRef.current.length - 1]!, point) >= 1)
        lassoPointsRef.current.push(point)
      renderPreview()
    } else drawStroke(lastPointRef.current, point)
    lastPointRef.current = point
  }

  const handlePointerLeave = () => {
    setIsPointerOverCanvas(false)
    setHoverPoint(null)
    updateCursor(null)
  }

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!event.altKey || !isReady || isSaving) return

    const frame = baseFrameRef.current
    if (!frame) return

    event.preventDefault()
    const rect = frame.getBoundingClientRect()
    const point = {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    }
    const scaleFactor = Math.exp(-event.deltaY * 0.002)
    commitViewTransform(
      zoomAtPoint(viewTransformRef.current, point, viewTransformRef.current.scale * scaleFactor, {
        width: frame.clientWidth,
        height: frame.clientHeight,
      }),
    )
  }

  const finishStroke = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current === event.pointerId) {
      if (event.type !== 'pointerup') cancelActiveStroke()
      else {
        const points = lassoPointsRef.current
        if (points.length) points.push(getCanvasPoint(event.currentTarget, event))
        const ctx = maskCanvasRef.current?.getContext('2d')
        if (isUsableMaskLasso(points) && ctx) {
          pushUndoSnapshot()
          fillMaskLasso(ctx, points, session?.keepSemantics ?? false)
        }
        lassoPointsRef.current = []
        pendingStrokeRestoreRef.current = null
        activePointerIdRef.current = null
        lastPointRef.current = null
        renderPreview()
      }
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId)
    pointerPositionsRef.current.delete(event.pointerId)

    if (pinchGestureRef.current) {
      if (pointerPositionsRef.current.size >= 2) beginPinchGesture()
      else pinchGestureRef.current = null
    }

    if (panGestureRef.current?.pointerId === event.pointerId) {
      panGestureRef.current = null
      setIsPanning(false)
    }

    if (activePointerIdRef.current === event.pointerId) {
      activePointerIdRef.current = null
      lastPointRef.current = null
      if (hoverPoint) updateCursor(hoverPoint)
    }
  }

  const expandRadius = size ? Math.max(1, Math.round(Math.min(size.width, size.height) / 50)) : 0
  const handleExpand = () => {
    const canvas = maskCanvasRef.current
    const ctx = canvas?.getContext('2d', { willReadFrequently: true })
    if (!canvas || !ctx || !isReady || isSaving || activePointerIdRef.current !== null) return
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height)
    if (!expandMaskSelection(pixels, expandRadius)) {
      if (classifyMaskAlpha(pixels) === 'empty')
        showToast(i18next.t('mask.emptySelection', { ns: 'lib' }), 'info')
      return
    }
    pushUndoSnapshot()
    restoreMask(pixels)
  }

  const handleClear = () => {
    const canvas = maskCanvasRef.current
    if (!canvas || !isReady || isSaving) return

    pushUndoSnapshot()
    fillWhiteMask(canvas)
    renderPreview()
  }

  const handleSave = async () => {
    const canvas = maskCanvasRef.current
    const savingSessionId = activeSessionIdRef.current
    if (
      !canvas ||
      !sourceDataUrl ||
      !imageId ||
      !session ||
      !isReady ||
      isSaving ||
      savingRef.current ||
      !savingSessionId
    )
      return

    savingRef.current = true
    const token = ++saveTokenRef.current
    const savingImageId = imageId
    try {
      setIsSaving(true)
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) throw new UserFacingError(t('mask.canvasUnsupported'))
      if (!session.keepSemantics)
        assertUsableMaskCoverage(
          classifyMaskAlpha(ctx.getImageData(0, 0, canvas.width, canvas.height)),
        )
      const blob = await canvasToBlob(canvas, 'image/png')
      const maskDataUrl = await blobToDataUrl(blob)
      const workingTargetId = await storeImage(sourceDataUrl, 'upload')
      if (
        saveTokenRef.current !== token ||
        activeSessionIdRef.current !== savingSessionId ||
        useStore.getState().maskEditorImageId !== savingImageId
      )
        return

      await session.onSave({
        maskDataUrl,
        targetImageId: workingTargetId,
        targetDataUrl: sourceDataUrl,
      })
      setMaskEditorImageId(null)
      showToast(t('mask.saved'), 'success')
    } catch (err) {
      if (
        saveTokenRef.current !== token ||
        activeSessionIdRef.current !== savingSessionId ||
        useStore.getState().maskEditorImageId !== savingImageId
      )
        return
      showToast(describeError(err), 'error')
    } finally {
      if (saveTokenRef.current === token) {
        savingRef.current = false
        setIsSaving(false)
      }
    }
  }

  const toggleBrushControls = () => {
    const rect = brushSizeButtonRef.current?.getBoundingClientRect()
    if (!rect) return

    setIsPointerOverCanvas(false)
    setHoverPoint(null)
    if (size) updateCursor(getViewportCenterCanvasPoint())

    setSliderAnchor({
      left: rect.left + rect.width / 2,
      bottom: window.innerHeight - rect.top + 8,
    })
    setShowBrushControls((value) => !value)
  }

  return (
    <>
      <Overlay
        onClose={close}
        tier="raised"
        backdrop="none"
        layout="fill"
        label={t('mask.panelTitle')}
      >
        <div className="relative flex h-full w-full flex-col bg-card animate-modal-in">
          {/* Header */}
          <div className="flex-none flex items-center justify-between px-4 py-3 border-b border-border bg-card z-20">
            <div className="flex items-center gap-3">
              <Button
                onClick={close}
                disabled={isSaving}
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                aria-label={t('common:action.cancel')}
                title={t('common:action.cancel')}
              >
                <Icon name="close" />
              </Button>
              <div className="relative flex items-center gap-1.5">
                <h2 className="text-xl font-semibold text-foreground" id="mask-editor-title">
                  {t('mask.panelTitle')}
                </h2>
                <Button
                  type="button"
                  onClick={() => setShowMaskInfo((v) => !v)}
                  onMouseEnter={showMaskInfoPopover}
                  onMouseLeave={hideMaskInfoPopover}
                  onTouchStart={startMaskInfoTouch}
                  onTouchEnd={clearMaskInfoTimer}
                  onTouchCancel={hideMaskInfoPopover}
                  variant="ghost"
                  size="icon-xs"
                  className="text-muted-foreground"
                  aria-label={t('mask.infoLabel')}
                  aria-expanded={showMaskInfo}
                  title={t('mask.infoLabel')}
                >
                  <Icon name="info" />
                </Button>
                {showMaskInfo && (
                  <div className="absolute left-0 top-full mt-2 w-64 rounded-xl border border-border/80 bg-card px-3 py-2 text-xs leading-5 text-muted-foreground shadow-lg">
                    <div className="absolute -top-1.5 left-16 h-3 w-3 rotate-45 border-l border-t border-border/80 bg-card" />
                    {session?.keepSemantics ? t('mask.infoTextKeep') : t('mask.infoText')}
                  </div>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              {removeMask && (
                <Button
                  onClick={handleRemoveMask}
                  disabled={!isReady || isSaving}
                  variant="destructive"
                  size="sm"
                >
                  {t('mask.remove')}
                </Button>
              )}
              <Button onClick={handleSave} disabled={!isReady || isSaving} size="sm">
                {isSaving ? t('mask.saving') : t('common:action.save')}
              </Button>
            </div>
          </div>

          {/* Workspace */}
          {!session?.keepSemantics && (
            <div className="flex items-center justify-center gap-3 border-b border-border px-4 py-2">
              <p className="m-0 text-xs text-muted-foreground" aria-live="polite">
                {tool === 'lasso'
                  ? t('mask.hintLasso')
                  : tool === 'brush'
                    ? t('mask.hintBrush')
                    : t('mask.hintEraser')}{' '}
                · {t('mask.hintSelectionColor')}
              </p>
              <Button
                variant="outline"
                size="xs"
                onClick={handleExpand}
                disabled={!isReady || isSaving || (!canUndo && !session?.maskDataUrl)}
              >
                {t('mask.expand', { pixels: expandRadius })}
              </Button>
            </div>
          )}
          <div
            ref={stageRef}
            className="flex-1 relative flex items-center justify-center overflow-hidden bg-muted/50 dark:bg-black/50 p-0 pb-20 sm:p-6 sm:pb-24"
            style={{ containerType: 'size' }}
          >
            {isLoading && (
              <div className="absolute inset-0 z-20 flex items-center justify-center bg-card/50 text-sm text-muted-foreground backdrop-blur-sm">
                {t('mask.loading')}
              </div>
            )}
            <div
              ref={baseFrameRef}
              className="relative max-h-full max-w-full sm:rounded-xl shadow-inner sm:ring-1 ring-hairline touch-none dark:bg-black/50"
              onWheel={handleWheel}
              style={{
                aspectRatio: size ? `${size.width} / ${size.height}` : '1 / 1',
                width: size ? `min(100%, 100cqh * ${size.width / size.height})` : '520px',
                maxHeight: '100%',
              }}
            >
              <div
                className="absolute inset-0 will-change-transform"
                style={{
                  transform: `matrix(${viewTransform.scale}, 0, 0, ${viewTransform.scale}, ${viewTransform.x}, ${viewTransform.y})`,
                  transformOrigin: '0 0',
                }}
              >
                <canvas ref={imageCanvasRef} className="absolute inset-0 h-full w-full" />
                <canvas
                  ref={previewCanvasRef}
                  className="absolute inset-0 h-full w-full pointer-events-none"
                />
                <canvas
                  ref={maskCanvasRef}
                  className="absolute inset-0 h-full w-full touch-none select-none opacity-0"
                  style={{
                    cursor: isPanning
                      ? 'grabbing'
                      : isAltKeyPressed
                        ? 'grab'
                        : hoverPoint
                          ? 'none'
                          : 'crosshair',
                  }}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={finishStroke}
                  onPointerCancel={finishStroke}
                  onLostPointerCapture={finishStroke}
                  onPointerLeave={handlePointerLeave}
                />
              </div>
            </div>
            <canvas
              ref={cursorCanvasRef}
              className="absolute inset-0 h-full w-full pointer-events-none"
            />
          </div>

          {/* Footer Toolbar */}
          <div className="absolute bottom-4 sm:bottom-8 left-1/2 -translate-x-1/2 flex items-center justify-center z-20 pointer-events-none w-full px-2 sm:px-4">
            <div className="flex items-center gap-2 sm:gap-4 px-2 sm:px-3 py-1.5 sm:py-2 bg-card/95 backdrop-blur-md border border-border/80 rounded-2xl sm:rounded-2xl shadow-popover pointer-events-auto">
              <div className="flex items-center gap-1.5 sm:gap-3">
                <div className="flex items-center bg-muted/80 p-1 rounded-xl sm:rounded-2xl">
                  {!session?.keepSemantics && (
                    <Button
                      variant={tool === 'lasso' ? 'secondary' : 'ghost'}
                      size="sm"
                      aria-pressed={tool === 'lasso'}
                      onClick={() => setTool('lasso')}
                      disabled={!isReady || isSaving}
                    >
                      {t('mask.lasso')}
                    </Button>
                  )}
                  <Button
                    variant={tool === 'brush' ? 'secondary' : 'ghost'}
                    size="sm"
                    aria-pressed={tool === 'brush'}
                    onClick={() => setTool('brush')}
                    disabled={!isReady || isSaving}
                    title={session?.keepSemantics ? t('mask.brushKeep') : t('mask.brush')}
                    aria-label={session?.keepSemantics ? t('mask.brushKeep') : t('mask.brush')}
                  >
                    <Icon name="brush" />
                    <span className="hidden sm:inline">
                      {session?.keepSemantics ? t('mask.brushKeepLabel') : t('mask.brush')}
                    </span>
                  </Button>
                  <Button
                    variant={tool === 'eraser' ? 'secondary' : 'ghost'}
                    size="sm"
                    aria-pressed={tool === 'eraser'}
                    onClick={() => setTool('eraser')}
                    disabled={!isReady || isSaving}
                    title={session?.keepSemantics ? t('mask.eraserKeep') : t('mask.eraser')}
                    aria-label={session?.keepSemantics ? t('mask.eraserKeep') : t('mask.eraser')}
                  >
                    <Icon name="erase" />
                    <span className="hidden sm:inline">{t('mask.eraserLabel')}</span>
                  </Button>
                </div>

                {tool !== 'lasso' && (
                  <div
                    ref={brushSizeControlRef}
                    className="relative flex items-center justify-center"
                  >
                    <Button
                      ref={brushSizeButtonRef}
                      onClick={toggleBrushControls}
                      variant={showBrushControls ? 'secondary' : 'outline'}
                      size="icon-sm"
                      aria-label={t('mask.brushSize')}
                      aria-expanded={showBrushControls}
                      disabled={!isReady || isSaving}
                      title={t('mask.brushSize')}
                    >
                      <span className="text-sm font-semibold tracking-tight">{brushSize}</span>
                    </Button>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-0.5 sm:gap-2 sm:ml-1">
                <Button
                  onClick={handleUndo}
                  disabled={!canUndo}
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  title={t('mask.undo')}
                  aria-label={t('mask.undo')}
                >
                  <Icon name="undo" />
                </Button>
                <Button
                  onClick={handleRedo}
                  disabled={!canRedo}
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  title={t('mask.redo')}
                  aria-label={t('mask.redo')}
                >
                  <Icon name="redo" />
                </Button>
                <div className="w-px h-4 sm:h-5 bg-muted mx-1"></div>
                <Button
                  onClick={resetViewTransform}
                  disabled={!isReady || isSaving || !isZoomed}
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  title={t('mask.resetView')}
                  aria-label={t('mask.resetView')}
                >
                  <Icon name="fit" />
                </Button>
                <Button
                  onClick={handleClear}
                  disabled={!isReady || isSaving}
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  title={t('mask.clear')}
                  aria-label={t('mask.clear')}
                >
                  <Icon name="clear" />
                </Button>
              </div>
            </div>
          </div>
        </div>
        {showBrushControls && sliderAnchor && (
          <div
            ref={brushSizePanelRef}
            className="fixed z-[100] h-44 w-14 -translate-x-1/2 px-4 py-6 bg-card rounded-xl shadow-popover border border-border"
            style={{ left: sliderAnchor.left, bottom: sliderAnchor.bottom }}
          >
            <Slider
              orientation="vertical"
              aria-label={t('mask.brushSize')}
              min={8}
              max={220}
              value={[brushSize]}
              onValueChange={([nextSize]) => {
                setBrushSize(nextSize)
                if (!isPointerOverCanvas && size) updateCursor(getViewportCenterCanvasPoint())
              }}
              disabled={!isReady || isSaving}
            />
          </div>
        )}
      </Overlay>
    </>
  )
}
