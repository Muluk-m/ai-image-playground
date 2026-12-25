import type {
  ProductSurface,
  StageAuthorizationSubmission,
  TaskErrorType,
  TaskProgressPhase,
} from '@image-playground/shared'
import { requireAccount } from '../auth/loginPrompt'
import { describeError, i18next } from '../i18n'
import type { AppSettings, TaskParams } from '../types'
import { callImageApi, resumeQueueImageApi } from './api'
import { clientProfileToApiProfile, getActiveApiProfile } from './apiProfiles'
import { showAppToast } from './appStorePort'
import { getModelCapabilities } from './channels/profileSelectors'
import { getPublicChannels } from './channels/publicChannels'
import { reloadQueueImages } from './channels/queueClient'
import type { ClientProfile } from './channels/types'
import { isClientCapabilityEnabled } from './clientCapabilities'
import { mediaIdentity, resolveMediaSource } from './cloudMedia'
import { awaitGenerationVisible, settleGenerationVisible } from './generationVisibility'
import type { CallApiResult } from './imageApiShared'
import { composerImageRate, preparedComposerImageRate } from './imageCharge'
import { trackProductEvent } from './posthog'
import {
  getPrivateSubmissionGuard,
  notifyPrivateSubmissionAccepted,
  notifyPrivateSubmissionError,
  notifyPrivateSubmissionSettled,
} from './privateOverlay'
import {
  ImageDeliveryError,
  type ImageDeliveryStatus,
  isTaskCancelled,
  taskErrorText,
  taskErrorTypeOf,
} from './taskError'

/**
 * 生成任务的生命周期：门禁 → 扇出 → 幂等键 → 受理 → 队列 → 出片 / 失败 → 结算通知。
 * 工作台与画布原本各写一份，几份已经对不上（重试跳过门禁、画布续跑不刷余额也不映射错误码）。
 * 这里是唯一一份，宿主只在 seam 上实现 `GenerationSink`：一条任务在它那边长什么样、
 * 结果怎么落，由宿主自己决定；能不能发、发几条、带什么幂等键、什么时候通知 overlay，由这里决定。
 */

/** 计价口径：按哪个模型、发多少份判门禁。图片按张数，视频按秒数 × 倍率。 */
export interface GenerationCharge {
  model: string
  quantity: number
  unitMultiplier?: number
}

/** 上游给回来的可恢复句柄。宿主要把它落进持久记录，刷新后才接得回去。 */
export type GenerationReference =
  /** BFF 队列的 request_id：有它就能跳过 submit 续 poll。 */
  { kind: 'queue'; requestId: string }

/** 终局失败：分类 + 按分类映射好的人话（ADR-0006：按码判，不把上游原文糊给用户）。 */
export interface GenerationFailure {
  error: unknown
  code: TaskErrorType | undefined
  text: string
  /** 平台上被取消，不算失败。 */
  cancelled?: true
  /** 服务端已完成，下载或宿主写入失败。 */
  deliveryStatus?: ImageDeliveryStatus
}

/** 这次提交里的一份变体：一句**要发出去的**提示词配一组输入图。 */
export interface GenerationVariant<C> {
  /**
   * 真正送给上游的提示词——标注指令前缀、透明输出改写、`@图N` 还原都已经拼好。
   * 宿主记录里存的那句人话不归这里管，随 `context` 走。
   */
  prompt: string
  inputImageDataUrls: string[]
  maskDataUrl?: string
  /** module 不看、原样交回 `open` 的东西：画布的放置锚点、工作台的遮罩 id 与人话提示词。 */
  context: C
}

/** 起一批生成要知道的全部。 */
export interface GenerationSpec<C> {
  stageAuthorization?: StageAuthorizationSubmission
  member?: boolean
  outputRetention?: 'candidate'
  settings: AppSettings
  /** 这次用的配置档案（已定模型）：门禁按它的模型计价，扇出按它的能力决定。 */
  profile: ClientProfile
  /** 整批的数量口径；`n` 是「要几张」，拆不拆成多条由扇出规则决定。 */
  params: TaskParams
  variants: GenerationVariant<C>[]
  /** 幂等键；只在这次恰好开一条任务时复用，多条各自新铸（共用会被 BFF 去重折叠成一次生成）。 */
  clientRequestId?: string
  /**
   * 每条任务被服务端受理（建成队列任务）或提交失败时决议，不等出图结束。
   * 提交按钮要锁到这一刻，而不是只锁一个短定时器。
   */
  onAcknowledged?: (ack: Promise<void>) => void
}

/** 扇出之后的一条任务：这一条发什么、带什么幂等键，`params.n` 已经折好。 */
export interface GenerationUnit<C> {
  stageAuthorization?: StageAuthorizationSubmission
  outputRetention?: 'candidate'
  prompt: string
  params: TaskParams
  inputImageDataUrls: string[]
  maskDataUrl?: string
  clientRequestId: string
  /**
   * 这一条是同一份变体扇出的第几条（0 起）。宿主按条开记录时要用它排开：画布只为整批
   * 预留了一个框，第二条起再落在同一处就是一摞互相挡着的占位框。
   */
  index: number
  context: C
}

/** 重发要带的东西。工作台的输入图只存 id，位图得现从 IndexedDB 读回来。 */
export interface GenerationResend {
  /** 送给上游的那句：输入图的张数会改写 `@图N`，所以与输入图一起给。 */
  prompt: string
  inputImageDataUrls: string[]
  maskDataUrl?: string
}

/** 一条已经有宿主记录的任务要接着跑什么。 */
export interface GenerationResumption {
  outputRetention?: 'candidate'
  settings: AppSettings
  /** 续 poll 那条路送给上游的那句。重发那条路由 `resend` 一并给。 */
  prompt: string
  params: TaskParams
  /** 有它就跳过 submit 直接续 poll（不重传输入图）。 */
  requestId?: string
  /**
   * 没有 requestId 时重提交要带的东西（BFF 按幂等键去重，不会双份消耗上游配额）。
   * **现取这件事放在 module 里**：取不到也是这一次提交失败，要与请求失败走同一条
   * 标错 + 结算通知，调用方自己 await 再 catch 就会漏掉那两个通知。
   * 不给就是照原样重发一条文生图。
   */
  resend?: () => Promise<GenerationResend>
  clientRequestId?: string
}

/**
 * 一趟生成的终局口。结果类型是参数：画布视频那条路走的是另一套队列协议（提交视频请求 →
 * 等输出元信息 → 抽封面帧），产物不是 `CallApiResult`，但通知与错误码映射要与图片同一套。
 */
export interface GenerationOutcomeReport<H, R> {
  /** 出片。宿主落盘失败单独归为交付失败；任务已删或已取消、产物没有落下时返回 false。 */
  delivered(handle: H, result: R): void | boolean | Promise<void | boolean>
  failed(handle: H, failure: GenerationFailure): void
}

/** 宿主记录（工作台任务行 / 画布占位框）在生命周期各处的回写口。 */
export interface GenerationReport<H> extends GenerationOutcomeReport<H, CallApiResult> {
  /** 产品事件里的来源；不写按工作台算。 */
  surface?: ProductSurface
  /** 上游受理，交回可恢复句柄。宿主必须把它写进**持久**记录。 */
  accepted(handle: H, reference: GenerationReference): void
  /**
   * 宿主记录已落盘。module 等它落定再发请求：先有记录再有请求，中途刷新才恢复得回来。
   * 宿主记录本来就是同步的（画布占位框）就不必实现。
   */
  persisted?(handle: H): Promise<void> | void
  /** 队列阶段推进。长任务只写「生成中」会让人以为卡死了。 */
  progress(handle: H, phase: TaskProgressPhase): void
}

/** 起一批生成时还要能开记录：`open` 同步返回句柄（画布要求占位框在第一个 await 之前出现）。 */
export interface GenerationSink<H, C> extends GenerationReport<H> {
  open(unit: GenerationUnit<C>): H
  /**
   * 有就由它决定什么时候真正发出（排队限并发）；没有就立刻发。
   * 决定不发时必须调用 `acknowledge`，否则整批的受理等待不会结束，提交按钮会一直锁着。
   */
  schedule?(handle: H, send: () => Promise<void>, acknowledge: () => void): void
}

/**
 * 能不能发：内置渠道先看账号（弹出来的登录框本身是反馈，不再叠 toast），再看计费门禁。
 * 被拦下时说明原因并把出路（充值面板等）一并给出来。
 */
export function admitGeneration(
  source: ClientProfile['source'],
  charge: GenerationCharge,
): boolean {
  // 生成走平台渠道，要经 BFF 的队列，没账号发不出去。
  if (source === 'builtin-edge' && !requireAccount()) return false
  const guard = getPrivateSubmissionGuard(charge)
  if (!guard.blocked) return true
  showAppToast(guard.disabledReason ?? i18next.t('submit.blocked', { ns: 'store' }), 'error')
  guard.blockedAction?.run()
  return false
}

/** 浏览器层的请求没发出去（断网、连接被拒）：fetch 抛的 TypeError，各浏览器文案不同。 */
function isNetworkFailure(err: unknown): boolean {
  return (
    err instanceof TypeError &&
    /failed to fetch|networkerror|load failed|network request failed/i.test(err.message)
  )
}

/**
 * 失败 → 可行动的人话。带分类的按分类出文案，内容安全拒绝有自己的出路（改写提示词）；
 * 没有分类的（提交被拒、断网等）用错误本身那句，那些已经是本地化文案。
 * 宿主要按码分支（工作台详情弹窗）就读 `code`，不必再认一遍文案。
 */
export function generationFailure(err: unknown): GenerationFailure {
  const code = taskErrorTypeOf(err)
  return {
    error: err,
    code,
    ...(isTaskCancelled(err) ? { cancelled: true as const } : {}),
    text: generationFailureText(err, code),
  }
}

function generationFailureText(err: unknown, code: TaskErrorType | undefined): string {
  if (code) return taskErrorText(code)
  if (isNetworkFailure(err)) return i18next.t('detail.networkFailed', { ns: 'task' })
  return describeError(err)
}

/**
 * 扇出规则，全仓唯一一份：
 * - 计费内置渠道整批走一条 BFF 任务，积分预留才是原子的；
 * - 其余只有**显式声明**原生 n 的模型才把 n 交给上游；
 * - 都不是就按份拆成多条，每条 n=1。
 */
function fanOutOf(profile: ClientProfile, params: TaskParams): number {
  const billed = profile.source === 'builtin-edge' && isClientCapabilityEnabled('billing:credits')
  const nativeCount = getModelCapabilities(profile, getPublicChannels())?.has('n') === true
  return billed || nativeCount ? 1 : Math.max(1, params.n)
}

/**
 * 起一批生成：门禁没过就一条也不开（返回空数组，反馈已经给过）。过了就把每一条的宿主记录
 * **同步**开出来再逐条异步跑，所以调用方 `void` 一下即返回，占位框 / 任务行立刻出现。
 */
export function startGeneration<H, C>(spec: GenerationSpec<C>, sink: GenerationSink<H, C>): H[] {
  if (spec.variants.length === 0) {
    spec.onAcknowledged?.(Promise.resolve())
    return []
  }
  const quantity = Math.max(1, spec.params.n)
  const model = clientProfileToApiProfile(spec.profile).model
  // 门禁按整批的量判，否则积分不够时会先发一半再报错。倍率与提交时的 imageRateMultiplier 一致。
  if (
    !admitGeneration(spec.profile.source, {
      model,
      quantity: quantity * spec.variants.length,
      // 阶段授权的任务在服务端先收到基础档再计价，门禁按同一口径，不按原始高档参数误拦。
      unitMultiplier: spec.stageAuthorization
        ? preparedComposerImageRate(model, spec.params, spec.member)
        : composerImageRate(model, spec.params),
    })
  ) {
    spec.onAcknowledged?.(Promise.resolve())
    return []
  }

  const fanOut = fanOutOf(spec.profile, spec.params)
  const params = fanOut === 1 ? spec.params : { ...spec.params, n: 1 }
  // 幂等键逐任务唯一：多条任务共用一个键会被 BFF 去重折叠成一次生成。
  // 同一次提交的自动重试必须沿用这个键；只有用户再点一次才新铸。
  const reusable = spec.variants.length * fanOut === 1 ? spec.clientRequestId : undefined
  const handles: H[] = []
  const acknowledgements: Promise<void>[] = []
  for (const variant of spec.variants) {
    for (let index = 0; index < fanOut; index++) {
      const unit: GenerationUnit<C> = {
        outputRetention: spec.outputRetention,
        stageAuthorization: spec.stageAuthorization,
        prompt: variant.prompt,
        params,
        inputImageDataUrls: variant.inputImageDataUrls,
        ...(variant.maskDataUrl ? { maskDataUrl: variant.maskDataUrl } : {}),
        clientRequestId: reusable ?? crypto.randomUUID(),
        index,
        context: variant.context,
      }
      const handle = sink.open(unit)
      handles.push(handle)
      const { send, acknowledged, acknowledge } = runUnit(spec.settings, unit, handle, sink)
      acknowledgements.push(acknowledged)
      if (sink.schedule) sink.schedule(handle, send, acknowledge)
      else void send()
    }
  }
  spec.onAcknowledged?.(Promise.all(acknowledgements).then(() => undefined))
  return handles
}

/**
 * 接着跑一条已经有宿主记录的任务：有 requestId 就跳过 submit 续 poll（不重传输入图），
 * 只有幂等键就照原样重提交，BFF 按键去重。通知与错误码映射与首次提交同一套。
 */
export function resumeGeneration<H>(
  input: GenerationResumption,
  handle: H,
  report: GenerationReport<H>,
): Promise<void> {
  if (!input.requestId) {
    const clientRequestId = input.clientRequestId ?? crypto.randomUUID()
    const resend = input.resend
    const { send } = runUnit(
      input.settings,
      async () => {
        const sent = await resend?.()
        return {
          outputRetention: input.outputRetention,
          prompt: sent?.prompt ?? input.prompt,
          params: input.params,
          inputImageDataUrls: sent?.inputImageDataUrls ?? [],
          ...(sent?.maskDataUrl ? { maskDataUrl: sent.maskDataUrl } : {}),
          clientRequestId,
          index: 0,
          context: undefined,
        }
      },
      handle,
      report,
    )
    return send()
  }
  const requestId = input.requestId
  return superviseGeneration(
    handle,
    report,
    () =>
      resumeQueueImageApi(
        {
          settings: input.settings,
          prompt: input.prompt,
          params: input.params,
          // 续跑不重传输入图：它们本来就没随记录持久化。
          inputImageDataUrls: [],
          onQueueStatus: (phase) => report.progress(handle, phase),
        },
        requestId,
      ),
    { surface: report.surface ?? 'workbench', taskId: requestId },
  )
}

function runUnit<H>(
  settings: AppSettings,
  source: GenerationUnit<unknown> | (() => Promise<GenerationUnit<unknown>>),
  handle: H,
  report: GenerationReport<H>,
): { send: () => Promise<void>; acknowledged: Promise<void>; acknowledge: () => void } {
  let settled = false
  let settle: () => void = () => {}
  const acknowledged = new Promise<void>((resolve) => {
    settle = resolve
  })
  const acknowledge = () => {
    if (settled) return
    settled = true
    settle()
  }
  const send = () => {
    const journey: GenerationJourney = {
      surface: report.surface ?? 'workbench',
      startedAt: performance.now(),
    }
    return superviseGeneration(handle, report, () => submitAndWait(journey), journey)
  }
  const submitAndWait = async (journey: GenerationJourney) => {
    try {
      journey.model = clientProfileToApiProfile(getActiveApiProfile(settings)).model
      // 要发的东西可能得现取（续跑时输入图只存了 id，位图在 IndexedDB 里）：取不到也是
      // 本次提交失败，与请求失败同一条标错和结算通知路径。
      const unit = typeof source === 'function' ? await source() : source
      // 落盘失败也是本次提交失败：必须走同一条标错和结算通知路径，不能留一条永久 running 的任务。
      await report.persisted?.(handle)
      return await callImageApi({
        settings,
        outputRetention: unit.outputRetention,
        stageAuthorization: unit.stageAuthorization,
        prompt: unit.prompt,
        params: unit.params,
        // 云媒体里的图按身份交给 BFF，由服务端读字节、按同一口径压缩；带遮罩时要像素对齐，
        // 软遮罩降级也得在本机画标注图，所以仍取原图。
        inputImageDataUrls: await Promise.all(
          unit.inputImageDataUrls.map((source) =>
            !unit.maskDataUrl && mediaIdentity(source)
              ? source
              : resolveMediaSource(source, 'original', true),
          ),
        ),
        ...(unit.maskDataUrl ? { maskDataUrl: unit.maskDataUrl } : {}),
        clientRequestId: unit.clientRequestId,
        onQueueSubmitted: (requestId) => {
          report.accepted(handle, { kind: 'queue', requestId })
          journey.taskId = requestId
          journey.acceptedAt = performance.now()
          if (journey.surface === 'workbench' && journey.startedAt !== undefined)
            awaitGenerationVisible(requestId, journey.startedAt)
          trackProductEvent('generation_submitted', {
            task_id: requestId,
            surface: journey.surface,
            model: journey.model ?? '',
            output_count: unit.params.n,
            reference_count: unit.inputImageDataUrls.length,
            masked: Boolean(unit.maskDataUrl),
            submit_ms: Math.round(journey.acceptedAt - (journey.startedAt ?? 0)),
          })
          notifyPrivateSubmissionAccepted()
          acknowledge()
        },
        onQueueStatus: (phase) => report.progress(handle, phase),
      })
    } finally {
      // 受理回调里已经决议过则这是空操作。提交失败、测试替身或不叫 onQueueSubmitted 的
      // 路径也要在这里解锁，不能让按钮一直转圈。
      acknowledge()
    }
  }
  return { send, acknowledged, acknowledge }
}

/** 图已经在服务端，只是上次没取回来：重取一遍再交付，不重新生成。 */
export function redeliverGeneration<H>(
  handle: H,
  report: GenerationReport<H>,
  requestId: string,
): Promise<void> {
  return superviseGeneration(handle, report, () => reloadQueueImages(requestId), {
    surface: report.surface ?? 'workbench',
    taskId: requestId,
  })
}

/** 一趟生成的埋点上下文，受理后补上任务号。不给就不报（视频那条路由服务端的终态事件覆盖）。 */
export interface GenerationJourney {
  surface: ProductSurface
  model?: string
  startedAt?: number
  taskId?: string
  acceptedAt?: number
}

function trackOutcome(journey: GenerationJourney, failure?: GenerationFailure): void {
  const { taskId, acceptedAt, startedAt, surface } = journey
  if (taskId) settleGenerationVisible(taskId)
  if (failure?.cancelled) return
  if (!taskId) {
    if (failure && startedAt !== undefined)
      trackProductEvent('generation_submit_failed', {
        surface,
        model: journey.model ?? '',
        error_type: failure.code ?? (isNetworkFailure(failure.error) ? 'network' : 'unknown'),
        submit_ms: Math.round(performance.now() - startedAt),
      })
    return
  }
  const common = { task_id: taskId, surface, resumed: acceptedAt === undefined }
  if (!failure)
    trackProductEvent('generation_delivered', {
      ...common,
      ...(acceptedAt === undefined ? {} : { wait_ms: Math.round(performance.now() - acceptedAt) }),
    })
  // 任务本身失败由服务端的 generation_finished 报，这里只报「出了图但没到手」。
  else if (failure.deliveryStatus)
    trackProductEvent('generation_delivery_failed', {
      ...common,
      delivery_status: failure.deliveryStatus,
    })
}

/**
 * 终局收口，全仓唯一一份：出片交给宿主，失败先通知 overlay 再把映射好的文案交给宿主，
 * 结算通知无论如何都要发（顶栏余额与提交门禁停在发起之前那一份就是个 bug）。
 * 图片走 `startGeneration` / `resumeGeneration` 自然经过这里；画布视频那条路自带队列协议，
 * 它把自己那趟请求交给这里包住，收尾语义因此与图片一致。
 */
export async function superviseGeneration<H, R>(
  handle: H,
  report: GenerationOutcomeReport<H, R>,
  call: () => Promise<R>,
  journey?: GenerationJourney,
): Promise<void> {
  let received = false
  try {
    const result = await call()
    received = true
    const landed = await report.delivered(handle, result)
    if (journey && landed !== false) trackOutcome(journey)
    else if (journey?.taskId) settleGenerationVisible(journey.taskId)
  } catch (err) {
    const failure = generationFailure(err)
    if (err instanceof ImageDeliveryError) failure.deliveryStatus = err.deliveryStatus
    else if (received) failure.deliveryStatus = 'retryable'
    else notifyPrivateSubmissionError(err)
    if (journey) trackOutcome(journey, failure)
    report.failed(handle, failure)
  } finally {
    // 预扣此刻已经结算（成功扣费、失败退回），顶栏余额与提交门禁跟着刷新。
    notifyPrivateSubmissionSettled()
  }
}
