import { AGENT_USER_MESSAGE_MAX_CHARS } from '@image-playground/shared'
import { accountRequired, requireAccount } from '../../../auth/loginPrompt'
import { queuePendingSubmission } from '../../../auth/pendingSubmission'
import { i18next } from '../../../i18n'
import { isClientCapabilityEnabled } from '../../../lib/clientCapabilities'
import { useStore } from '../../../store'
import { useVideoStore } from '../../video/store'
import type { VideoDraft } from '../../video/types'
import { agentPanelPresent } from '../panelLayout'
import { useAgentStore } from '../store'
import { fillAgentComposer } from './composerFill'
import { currentProjectDraft } from './projectLifecycle'
import { type AgentDraft, draftForSubmit } from './references'

/** 画布的生成栏要等切过去挂上才能接话；挂载在下一帧到几帧之间，最多等这么久。 */
async function fillWhenMounted(text: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (fillAgentComposer(text)) return true
    // apps/web 的 lib target 还没到 es2024，这里用不了 Promise.withResolvers。
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}

/**
 * 首屏「画布」档的发送：新建一个画布项目、切过去，把首屏输入框里的话和参考图作为第一轮发出去。
 * 输入框只在服务端收下之后才清空——发失败了那句话还在原地，用户不用重打。
 */
export async function startCanvasFromComposer(
  savedDraft?: AgentDraft,
  experience: 'chat' | 'canvas' = 'canvas',
  mode: 'image' | 'video' = 'image',
  videoDraft: VideoDraft | undefined = mode === 'video'
    ? structuredClone(useVideoStore.getState().draft)
    : undefined,
): Promise<boolean> {
  const { prompt, inputImages } = useStore.getState()
  const draft: AgentDraft = savedDraft ?? {
    prompt,
    references: inputImages.map((image) => ({ id: image.id, dataUrl: image.dataUrl })),
  }
  const submission = draftForSubmit(draft)
  if (!submission.text) return false
  // 超了字数的这句话服务端一定拒收：在首屏就说，不先建一个空项目再在里面报错。
  if (submission.text.length > AGENT_USER_MESSAGE_MAX_CHARS) {
    useStore
      .getState()
      .showToast(
        i18next.t('error.textTooLong', { ns: 'agent', max: AGENT_USER_MESSAGE_MAX_CHARS }),
        'error',
      )
    return false
  }
  // Do not create and navigate to an empty project before asking the visitor to log in.
  if (agentPanelPresent() && isClientCapabilityEnabled('billing:credits') && accountRequired()) {
    await queuePendingSubmission({ kind: 'heroCanvas', draft, experience, mode, videoDraft })
    requireAccount()
    return false
  }
  if (videoDraft) useVideoStore.setState({ draft: videoDraft })
  const agent = useAgentStore.getState()
  // 空壳项目会被复用，不会为每一句话堆一个空项目；有内容的就新建。
  if (!(await agent.createProject(mode, true, experience))) return false
  useStore.getState().setAppMode('canvas')
  if (!agentPanelPresent()) {
    // 没有智能体的部署：画布只有直出生成栏，这句话填进去由用户按下生成；参考图走画布选区，不带。
    if (!(await fillWhenMounted(submission.text))) return false
    if (useStore.getState().prompt === draft.prompt) useStore.getState().setPrompt('')
    return true
  }
  useAgentStore.getState().setMode(mode)
  // 新项目的对话输入框：服务端没收下（图太大、选区无效、网络断了…）时这句话连同参考图放回这里，
  // 与对话输入框里发失败同一个收场——错误卡说原因，草稿留着改完再发，不会凭空没了。
  const projectDraft = currentProjectDraft(useAgentStore.getState().conversationId)
  if (mode === 'video') {
    useStore.setState((state) => ({
      projectCreationTargets: {
        ...state.projectCreationTargets,
        [projectDraft.key]: 'video',
      },
    }))
  }
  let returnedId: string | undefined
  const result = await useAgentStore.getState().send(
    submission.text,
    submission.references,
    () => {
      // 卡片上点「重试」发出去了：放回输入框的那份就不要再留着，免得再发一遍。
      if (returnedId) void projectDraft.acceptSubmission(returnedId)
      const store = useStore.getState()
      if (store.prompt === draft.prompt) {
        store.setPrompt('')
        store.clearInputImages()
      }
    },
    mode,
    undefined,
    undefined,
    undefined,
    async (unsent) => {
      await projectDraft.ready
      returnedId = unsent.id
      return projectDraft.returnUnsent({ ...draft, submission: unsent })
    },
  )
  return result !== 'cancelled'
}
