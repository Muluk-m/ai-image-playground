import raw from './config.json'
import type { ModelSpec } from './schema'
import { parseModelCatalog } from './validate'

/**
 * 模型能力目录（ADR 0027）：每个图片模型支持的档位、比例、张数、参考图和计价倍率。
 *
 * 数据在 config.json，结构在 schema.ts（生成 schema.json）。导入本模块时即校验，不合法直接抛错，
 * BFF 启动会因此失败，而不是带着错的能力上线。
 *
 * 目录只描述模型本身，不描述「这台部署能不能用」：启用哪些模型仍由 channels.json + env 决定，
 * 启停和单价仍在价目表。BFF 在 `/api/channels` 的图片模型上附带 `family` 与 `image`（见 publish.ts），前端暂时还不读。
 */
export const MODEL_CATALOG: readonly ModelSpec[] = parseModelCatalog(raw).models

const BY_ID: ReadonlyMap<string, ModelSpec> = new Map(MODEL_CATALOG.map((spec) => [spec.id, spec]))

/** 按 id 查目录；不在目录里的模型返回 undefined，调用方按「能力未知」处理。 */
export function findCatalogModel(id: string): ModelSpec | undefined {
  return BY_ID.get(id)
}

/** 查询模型的成本分层展示标签（draft / standard / flagship）；未登记返回 undefined。 */
export function modelCostTier(id: string): ModelSpec['costTier'] {
  return BY_ID.get(id)?.costTier
}

export * from './publish'
export * from './resolve'
export * from './schema'
export { modelCatalogProblems, parseModelCatalog } from './validate'
