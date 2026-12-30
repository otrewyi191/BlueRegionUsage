/**
 * 面板 <-> worker 协议声明（两端共用）。
 * 面板与 worker 都通过类型声明合并获得端到端类型；运行时不加载任何逻辑。
 */
import type { SnapshotPayload } from './format'

export interface SaveConfigInput {
  /** 留空 / 省略表示保留现有 Key */
  apiKey?: string
  /** 0 / null 表示不限额；undefined 表示不改动该限额 */
  dailyCreditLimit?: number | null
  weeklyCreditLimit?: number | null
  monthlyCreditLimit?: number | null
  /** 留空字符串表示恢复内置默认网关；undefined 表示不改动 */
  baseUrl?: string
}

export interface SaveConfigResult {
  ok: boolean
  message: string
}

export {}

declare module 'orca' {
  interface PluginRequests {
    /** 拉取用量快照；cacheOnly=true 只读本地/内存缓存不访问网关；force=true 强制刷新今日数据 */
    'bru.snapshot': { input: { force?: boolean; cacheOnly?: boolean }; output: SnapshotPayload }
    /** 保存个人配置（API Key 写入 Orca 加密密钥；限额 / 网关写入插件设置） */
    'bru.saveConfig': { input: SaveConfigInput; output: SaveConfigResult }
  }
  interface PluginPanelEvents {
    /** worker 后台刷新 / 配置保存后推送给已打开面板 */
    'bru.updated': SnapshotPayload
  }
}
