import axios, {
  type AxiosInstance,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { ElMessage } from 'element-plus'
import type { ApiResult, TokenResponse } from '@/types/api'

/**
 * axios 封装。
 *
 * 四件事：统一 baseURL / 注入 token / 统一错误提示与 401 自动刷新 /
 * 区分"凭证确认失效"与"暂时性失败"（后者绝不动本地登录态）。
 */

const ACCESS_KEY = 'codelkup_access_token'
/** 旧版 localStorage 键（access 与 refresh 曾存这里）—— 升级 #3 后不再写入，只负责清理 */
const LEGACY_LOCAL_KEYS = ['codelkup_access_token', 'codelkup_refresh_token']

/**
 * 会话痕迹（**不是凭证**）：只表示"这台浏览器登录过"，用于新标签页判断
 * 要不要试一次 Cookie 续期。
 *
 * ⚠️ 为什么需要它：accessToken 在 sessionStorage 里（每个标签页独立），
 *    新标签页天生读不到；而 refreshToken 在 HttpOnly Cookie 里，**同源共享**，
 *    新标签页也照样带着。若"没有 access 就无条件试刷新"，每个游客的每次首访
 *    都要打一次注定失败的 /auth/refresh —— 白花一次往返，还要占掉刷新接口的
 *    IP 限流额度（默认 120 次/小时/IP，共用出口 IP 的场景很容易被游客吃光）。
 *    有了这个痕迹，只有真正登录过的浏览器才会去续期。
 *
 * 它被清掉只影响"下次是否尝试恢复"，真正的登录态仍由服务端
 * （Cookie + /users/me）说了算 —— 与"不在前端解码 JWT"的口径一致。
 */
const SESSION_HINT_KEY = 'codelkup_has_session'

/* ==================== token 存取 ==================== */

/**
 * accessToken 存 sessionStorage（每标签页独立、关标签页即失效）；
 * refreshToken **不再落任何本地存储** —— 第五轮审计 #3：它改由后端下发
 * HttpOnly Cookie 承载（Path=/api/auth），JS 永远读不到，XSS 也偷不走。
 * 续期完全走 Cookie（见 requestNewAccessToken），前端只负责带着 accessToken 发请求。
 */
export const tokenStorage = {
  getAccess: () => sessionStorage.getItem(ACCESS_KEY),
  setAccess(access: string) {
    sessionStorage.setItem(ACCESS_KEY, access)
    // 拿到 access 就意味着"这个浏览器有会话"，顺手立个痕迹（新标签页靠它决定是否续期）
    localStorage.setItem(SESSION_HINT_KEY, '1')
  },
  /** 这台浏览器是否登录过（新标签页据此决定要不要试一次 Cookie 续期） */
  hasSessionHint: () => localStorage.getItem(SESSION_HINT_KEY) === '1',
  clear() {
    sessionStorage.removeItem(ACCESS_KEY)
    localStorage.removeItem(SESSION_HINT_KEY)
    // 顺手清掉旧版遗留（升级前 access/refresh 都写在 localStorage 里）
    LEGACY_LOCAL_KEYS.forEach((k) => localStorage.removeItem(k))
  },
}

/**
 * 请求配置（在 axios 原生配置上追加本项目自己的标志位）。
 *
 * `silent`：失败不弹全局提示，由调用方自行处理 —— 用于"后台自动行为"
 * （草稿自动保存等）。这类请求失败时都有降级路径（本地草稿兜底），
 * 弹提示既不解决任何问题，又会在自动保存的节拍上反复打扰用户。
 */
export interface RequestConfig extends AxiosRequestConfig {
  silent?: boolean
}

/* ==================== 请求实例 ==================== */

/** 普通请求超时 */
const REQUEST_TIMEOUT = 15000
/**
 * 刷新超时单独一条，且比普通请求短：
 * 刷新卡住时**所有**等它重放的请求都会一起卡住，用户的等待感是"整站无响应"，
 * 而不是"某个操作慢"。宁可早点判失败、让用户重试。
 *
 * ⚠️ 这里必须显式写：刷新用的是裸 axios（绕开拦截器防递归），
 *    裸实例不继承下面这个 timeout —— 此前就漏了，断网时刷新会一直挂着。
 */
const REFRESH_TIMEOUT = 10000

const http: AxiosInstance = axios.create({
  baseURL: '/api',
  timeout: REQUEST_TIMEOUT,
  headers: { 'Content-Type': 'application/json' },
})

http.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  const token = tokenStorage.getAccess()
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

/**
 * ⚠️ 触发刷新的判据必须是**业务码**，不能只看 HTTP 状态码。
 *
 * 本项目后端把业务失败也返回 HTTP 200 + code（见后端 SecurityHandlers），
 * 凭证失效同样是 `200 + 40101/40102/40103`。此前这里只判 `status === 401`，
 * 于是这条刷新链路**从不触发** —— token 一过期就直接表现为"未登录"，
 * 而"401 并发刷新串行化"这段设计等于没生效。
 *
 * 40104（邮箱或密码错误）/40105（封禁）不在列表里：密码错不该去刷 token。
 */
const AUTH_EXPIRED_CODES = [40101, 40102, 40103]

/** 登录 / 刷新接口自身的失败不触发刷新，否则会互相递归 */
function isAuthEndpoint(url?: string): boolean {
  return !!url && (url.includes('/auth/login') || url.includes('/auth/refresh'))
}

function isAuthExpired(body: unknown): boolean {
  const code = (body as ApiResult<unknown> | undefined)?.code
  return typeof code === 'number' && AUTH_EXPIRED_CODES.includes(code)
}

/* ==================== 失败归类 ==================== */

/**
 * 失败的两类，处理方式必须分开：
 *
 * - `invalid`：服务端**明确**说凭证不行（业务码 40101/40102/40103、HTTP 401）
 *   → 清本地凭证、跳登录页。再保留也没有意义。
 * - `transient`：**没拿到明确答复**（断网、超时、5xx、限流、响应格式异常）
 *   → 绝不能清凭证。凭证可能完全有效，只是这一次没问出来。
 *
 * 此前 `catch {}` 一把梭地清 token，于是"地铁里刷新了一下页面"就等于被登出；
 * 而清掉的 refresh 在 HttpOnly Cookie 里其实还在，用户却要重新输密码。
 */
export type SessionFailure = 'invalid' | 'transient'

export function classifySessionFailure(error: unknown): SessionFailure {
  const err = error as { code?: unknown; response?: { status?: number } } | null | undefined
  // 业务码（request() 抛出的、刷新业务失败时我们挂上去的）是数字；
  // axios 自己的网络错误码是字符串（'ECONNABORTED' 等），不会误判成凭证失效。
  if (typeof err?.code === 'number' && AUTH_EXPIRED_CODES.includes(err.code)) {
    return 'invalid'
  }
  if (err?.response?.status === 401) {
    return 'invalid'
  }
  return 'transient'
}

/* ==================== 凭证刷新 ==================== */

/**
 * 换新 accessToken。
 *
 * 第五轮审计 #3：refresh 走 HttpOnly Cookie —— 这里**不再带 body**，
 * 后端从 Cookie 取（同源请求浏览器自动携带；Cookie 的 Path=/api/auth 已限定）。
 * 用裸 axios，绕开拦截器，避免刷新失败时再次触发刷新（死循环）。
 *
 * ⚠️ 裸 axios 不继承 http 实例的 timeout/baseURL，超时必须自己给（见 REFRESH_TIMEOUT）。
 */
async function requestNewAccessToken(): Promise<string> {
  const { data } = await axios.post<ApiResult<TokenResponse>>(
    '/api/auth/refresh',
    {},
    { timeout: REFRESH_TIMEOUT, headers: { 'Content-Type': 'application/json' } },
  )
  if (data.code !== 0 || !data.data?.accessToken) {
    // 业务码必须一路带到上层：40102 是"凭证确认失效"，42901（限流）之类只是"暂时失败"，
    // 两者对本地登录态的处理完全相反。
    const err = new Error(data.message || 'REFRESH_FAILED') as Error & { code?: number }
    err.code = data.code
    throw err
  }
  // 只存 access；新的 refresh 由后端续写回 Cookie（响应里的 refreshToken 不再落盘）
  tokenStorage.setAccess(data.data.accessToken)
  return data.data.accessToken
}

/**
 * 并发失效的处理：
 * 若多个请求同时失效，不能各自去刷新（refreshToken 是单槽位，
 * 且刷新会轮换 token，并发刷新会互相把对方的新 token 顶掉）。
 * 因此用一个共享 Promise 把并发请求串起来，只刷新一次。
 *
 * ⚠️ 与旧实现的差别：清空时机从"第一个等待者退出时"改成"这一次刷新 settle 时"。
 *    settle 后立刻清空，是因为**失败不能被缓存** —— 断网导致刷新失败后，
 *    网络恢复时下一个请求必须能重新发起刷新，而不是拿到同一个已失败的结果。
 *    成功场景两者等价（新 token 已写进 sessionStorage）。
 */
let refreshPromise: Promise<string> | null = null

function refreshAccessToken(): Promise<string> {
  if (!refreshPromise) {
    const pending = requestNewAccessToken()
    refreshPromise = pending
    void pending
      .finally(() => {
        if (refreshPromise === pending) {
          refreshPromise = null
        }
      })
      // finally 派生出的 Promise 会继承原始 rejection，这里吃掉避免 unhandledRejection；
      // 真正的错误仍由调用方 await 拿到
      .catch(() => {})
  }
  return refreshPromise
}

export type SessionRestoreResult = 'restored' | 'invalid' | 'transient' | 'none'

/**
 * 新标签页的会话恢复。
 *
 * accessToken 在 sessionStorage（每标签页独立），所以新标签页一打开就是"没有 access"；
 * 但 refresh 在 HttpOnly Cookie 里，同源共享 —— 只要 Cookie 还在，就能换回 access。
 * 不利用这一点，用户每开一个新标签页都要重新登录。
 *
 * 三种落点：
 * - `restored`：拿到了新 access（或本来就有）
 * - `none`：这台浏览器没登录过 → 游客，**一个请求都不发**
 * - `invalid`：Cookie 已被服务端判失效 → 清痕迹，游客
 * - `transient`：网络/服务端暂时不可用 → 保留痕迹，下次再试
 */
export async function restoreSession(): Promise<SessionRestoreResult> {
  if (tokenStorage.getAccess()) {
    return 'restored'
  }
  if (!tokenStorage.hasSessionHint()) {
    return 'none'
  }
  try {
    await refreshAccessToken()
    return 'restored'
  } catch (error) {
    if (classifySessionFailure(error) === 'invalid') {
      tokenStorage.clear()
      return 'invalid'
    }
    // 断网：痕迹留着 —— 否则网络一抖，这个标签页就永久退回游客
    return 'transient'
  }
}

/** 刷新失败且原因不明时抛这个：调用方据此知道"别清凭证，等会儿再试" */
export class SessionUnavailableError extends Error {
  constructor() {
    super('网络异常，暂时无法校验登录状态')
    this.name = 'SessionUnavailableError'
  }
}

/**
 * "暂时性失败"提示的去抖：并发十个请求同时失效时，不该弹十条一模一样的红条。
 * 5 秒窗口只留一条 —— 足够让用户看到，又不至于刷屏。
 */
let lastTransientNoticeAt = 0

function notifyTransientAuthFailure(silent: boolean) {
  if (silent) return
  const now = Date.now()
  if (now - lastTransientNoticeAt < 5000) return
  lastTransientNoticeAt = now
  ElMessage.error('网络异常，暂时无法校验登录状态，请稍后重试')
}

function forceLogout() {
  // 用 replace 而非 href，避免用户点返回又回到需要登录的页面
  if (!location.pathname.startsWith('/login')) {
    location.replace('/login?redirect=' + encodeURIComponent(location.pathname))
  }
}

/**
 * 凭证失效的收尾。
 *
 * ⚠️ 只有"本来登录着"（本地还存着 accessToken）才跳登录页：
 * 游客访问公开接口时也可能拿不到凭证，若一律重定向，
 * 未登录用户打开首页就会被弹到 /login。
 * （#3 后"是否登录过"的判据从 refresh 换成 access —— refresh 已不落本地。）
 */
function onAuthExpired() {
  const wasLoggedIn = !!tokenStorage.getAccess()
  tokenStorage.clear()
  if (wasLoggedIn) {
    forceLogout()
  }
}

/**
 * 刷新并重放的结果。
 *
 * 之所以是四态而不是 `响应 | null`：调用方要据此决定**动不动本地凭证**。
 * 旧实现里"刷新失败"只有一个 null，于是网络抖动也走登出分支。
 */
type ReplayOutcome =
  /** 刷新成功、原请求已重放 */
  | { status: 'replayed'; response: AxiosResponse }
  /** 服务端明确否定凭证（40102/40103/401）→ 该清该跳 */
  | { status: 'invalid' }
  /** 刷新因网络/5xx/限流失败 → 结果未知，凭证一个字节都不许动 */
  | { status: 'transient' }
  /** 本地本来就没有 access（游客）→ 没有会话可续，也不算失效 */
  | { status: 'anonymous' }

/**
 * 用 HttpOnly Cookie 里的 refreshToken 换新 accessToken 并**重放**原请求。
 */
async function refreshAndReplay(
  config: InternalAxiosRequestConfig & { _retried?: boolean },
): Promise<ReplayOutcome> {
  if (!tokenStorage.getAccess()) {
    return { status: 'anonymous' }
  }
  // 已重放过一次还被判失效：服务端仍然不认，就是真失效了（也防住无限重放）
  if (config._retried) {
    return { status: 'invalid' }
  }
  config._retried = true

  let newToken: string
  try {
    newToken = await refreshAccessToken()
  } catch (error) {
    return classifySessionFailure(error) === 'invalid'
      ? { status: 'invalid' }
      : { status: 'transient' }
  }

  config.headers.Authorization = `Bearer ${newToken}`
  try {
    return { status: 'replayed', response: await http.request(config) }
  } catch (error) {
    // 刷新成功但重放失败：同样按错误性质分流，别把网络问题算成登出
    return classifySessionFailure(error) === 'invalid'
      ? { status: 'invalid' }
      : { status: 'transient' }
  }
}

http.interceptors.response.use(
  // ---- 成功分支：HTTP 200 也可能是"凭证失效"（业务码 401xx）----
  async (response: AxiosResponse) => {
    const config = response.config as InternalAxiosRequestConfig & { _retried?: boolean }

    if (isAuthExpired(response.data) && !isAuthEndpoint(config.url)) {
      const outcome = await refreshAndReplay(config)
      if (outcome.status === 'replayed') {
        return outcome.response
      }
      if (outcome.status === 'transient') {
        // 结果未知：把这次失败**换成**"暂时无法校验"，
        // 而不是继续把 40101 当结论传下去 —— 否则上层会据此清凭证
        notifyTransientAuthFailure(isSilent(config))
        throw new SessionUnavailableError()
      }
      onAuthExpired()
    }

    return response
  },
  // ---- 失败分支：HTTP 层错误（网关/直连等返回真实 401 时走这里，逻辑同上）----
  async (error) => {
    const { response, config } = error
    const originalRequest = config as InternalAxiosRequestConfig & { _retried?: boolean }

    if (response?.status === 401 && !isAuthEndpoint(originalRequest.url)) {
      const outcome = await refreshAndReplay(originalRequest)
      if (outcome.status === 'replayed') {
        return outcome.response
      }
      if (outcome.status === 'transient') {
        notifyTransientAuthFailure(isSilent(originalRequest))
        return Promise.reject(new SessionUnavailableError())
      }
      onAuthExpired()
    }

    // ---- 其余错误统一提示 ----
    const bizCode = response?.data?.code
    const message =
      response?.data?.message ||
      (response?.status === 403
        ? '没有权限执行此操作'
        : response?.status === 404
          ? '请求的资源不存在'
          : response?.status >= 500
            ? '服务器开小差了，请稍后再试'
            : '网络异常，请检查连接')

    // 403/404 之类的偶发错误不打扰用户；真正需要用户知晓的才弹提示
    // （silent 请求一律不弹：它们失败后的收尾由调用方负责）
    if ((![403, 404].includes(response?.status) || bizCode) && !isSilent(originalRequest)) {
      ElMessage.error(message)
    }

    return Promise.reject(error)
  },
)

/** 静默请求判定：标记位随 axios 合并后的 config 一路带到错误分支 */
function isSilent(config?: AxiosRequestConfig): boolean {
  return (config as RequestConfig | undefined)?.silent === true
}

/* ==================== 业务层解包 ==================== */

/**
 * 发起请求并直接返回 data。
 *
 * 后端约定 HTTP 200 + code!==0 也算业务失败，
 * 所以这里再判一次 code，把业务错误统一抛出去。
 */
export async function request<T>(config: RequestConfig): Promise<T> {
  const response = await http.request<ApiResult<T>>(config)
  const body = response.data

  if (body.code !== 0) {
    const err = new Error(body.message || '请求失败') as Error & { code?: number }
    err.code = body.code

    // ⚠️ 业务失败必须在这里提示，不能指望 axios 的失败分支：
    //    后端约定"业务失败也返回 HTTP 200 + code"（见 SecurityHandlers），
    //    那条失败分支永远不会走到 —— 不在这里弹，用户看到的就是"点了没反应"。
    //    实测踩过：密码输错登录、改密时原密码填错，界面都毫无反馈
    //    （更糟的是各处 catch 里都写着"拦截器已统一提示"，于是谁也没提示）。
    //    只有凭证失效的 40101/40102/40103 除外 —— 它们由上面的刷新/跳登录流程统一处理，
    //    这里再弹一次就是重复打扰；silent 请求（自动保存等）也除外。
    if (!isAuthExpired(body) && !config.silent) {
      ElMessage.error(err.message)
    }
    throw err
  }
  return body.data
}

/**
 * GET。
 *
 * 第三个参数留给 `silent` 这类"请求级开关"（页脚统计这类后台自动行为要用：
 * 失败时不能弹全局红条）。展开顺序刻意让 method / url / params 排在 config 之后 ——
 * config 只能补充开关，改不了"这是一次 GET 到这个地址"本身。
 */
export const get = <T>(url: string, params?: object, config?: RequestConfig) =>
  request<T>({ ...config, method: 'GET', url, params })

export const post = <T>(url: string, data?: object) =>
  request<T>({ method: 'POST', url, data })

export const put = <T>(url: string, data?: object) =>
  request<T>({ method: 'PUT', url, data })

export const del = <T>(url: string, params?: object) =>
  request<T>({ method: 'DELETE', url, params })

/** 上传（multipart），单独一个方法是因为要覆盖 Content-Type */
export const upload = <T>(url: string, formData: FormData) =>
  request<T>({
    method: 'POST',
    url,
    data: formData,
    headers: { 'Content-Type': 'multipart/form-data' },
  })

export default http
