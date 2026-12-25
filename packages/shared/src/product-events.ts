/**
 * 产品事件表：PostHog 里所有业务事件的唯一来源，事件名和属性都在这里登记，前后端共用。
 *
 * - 成败、注册、付款以服务端为准（{@link ServerProductEvents}）；浏览器只报用户感知（{@link ClientProductEvents}）。
 * - 两边用 `task_id` 关联。属性名用 snake_case，耗时一律毫秒、以 `_ms` 结尾。
 * - 不放提示词、文件名、邮箱、金额明细或上游原始报错。
 */
export type ProductSurface = 'workbench' | 'canvas'

export interface ClientProductEvents {
  /** 工作台首次挂载。各值都是距导航开始的毫秒数，差值即该启动阶段的耗时。 */
  workspace_ready: {
    ready_ms: number
    runtime_config_ms?: number
    modules_ms?: number
    capabilities_ms?: number
    account_ms?: number
    account_data_ms?: number
    workspace_ms?: number
  }
  /** 服务端已受理一条生成。`submit_ms`：从发起到受理，含上传参考图。 */
  generation_submitted: {
    task_id: string
    surface: ProductSurface
    model: string
    output_count: number
    reference_count: number
    masked: boolean
    submit_ms: number
  }
  /** 没受理就失败：断网、额度不足、参数被拒等。 */
  generation_submit_failed: {
    surface: ProductSurface
    model: string
    error_type: string
    submit_ms: number
  }
  /** 产物已经放进作品或画布。`wait_ms`：从受理到此刻；刷新后接着等的不给（起点已丢）。 */
  generation_delivered: {
    task_id: string
    surface: ProductSurface
    resumed: boolean
    wait_ms?: number
  }
  /**
   * 工作台里第一张产物真正画到屏幕上。`total_ms`：从发起到此刻，本链路的核心指标。
   * 页面在后台或图片不在视口里时不报；画布没有单一的「看见」时刻，用 `generation_delivered`。
   */
  generation_visible: { task_id: string; total_ms: number }
  /** 服务端已出图，但浏览器没取回来或没存下。 */
  generation_delivery_failed: {
    task_id: string
    surface: ProductSurface
    resumed: boolean
    delivery_status: string
  }
  /** 作品导出或视频下载走完，按原件计数；用户取消的不报。 */
  output_downloaded: { count: number; failed_count: number }
  /** 已经放进编辑器、输入框或画布；中途失败的不报。 */
  output_reused: { action: 'edit' | 'reuse_config' | 'canvas' }
  /** 灵感封面的缩略图加载失败后，换原图的结局。 */
  inspiration_cover_fallback: { item_id: string; outcome: 'recovered' | 'failed' }
}

export interface ServerProductEvents {
  generation_finished: {
    task_id: string
    model: string
    status: 'completed' | 'failed' | 'cancelled'
    error_type?: string
    upstream_calls: number
    /** 从提交到终态，含排队与重试。 */
    total_ms?: number
  }
  account_registered: { method: string }
  order_completed: { order_id: string }
}

export type ClientProductEvent = keyof ClientProductEvents
export type ServerProductEvent = keyof ServerProductEvents
