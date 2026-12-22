import { get } from '@/utils/request'

/** 演示账号：只有站点显式开启（codelkup.demo-login）时才会下发 */
export interface DemoLoginVO {
  email: string
  password: string
}

/** 站点公开配置（无需登录） */
export interface SiteConfigVO {
  /** 注册开关（PRE-MORTEM T0-2）：false 时注册接口返回 40304，注册页显示"暂未开放" */
  registrationEnabled: boolean
  /** 演示账号（可选）：用来让陌生访客/面试官一眼知道该输什么，而不是对着一堆空表单发愣 */
  demoLogin?: DemoLoginVO | null
}

/**
 * 系统站点配置 API。
 *
 * 为什么单独一个文件：与后端 HealthController 的分组一致（系统域），
 * 不属于 user / post 任何一个领域文件。
 */
export const systemApi = {
  /** 公开站点配置（游客可读） */
  config: () => get<SiteConfigVO>('/system/config'),
}
