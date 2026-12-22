import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { authApi, userApi } from '@/api/user'
import { classifySessionFailure, restoreSession, tokenStorage } from '@/utils/request'
import type { CurrentUserVO, LoginRequest, RegisterRequest, UserVO } from '@/types/api'

/**
 * 认证状态。
 *
 * ⚠️ 关键设计：**不在前端解码 JWT 判断登录态**。
 *    accessToken 存 sessionStorage（refresh 在 HttpOnly Cookie 里，第五轮审计 #3），
 *    但"是否已登录"以"能否成功调用 /users/me"为准 ——
 *    token 可能已过期、被登出拉黑、或被封禁，只有服务端说了算。
 *    启动时调用 fetchCurrentUser() 做一次真实校验。
 *
 * ⚠️ 并且要把"凭证确认失效"与"暂时没问出来"分清（2026-12 修复）：
 *    只有前者才清本地登录态；后者（断网 / 5xx / 限流）保留 token，
 *    等下一次导航或刷新页面时自动重试 —— 否则地铁里切一下网络就等于被登出。
 */
export const useAuthStore = defineStore('auth', () => {
  const user = ref<CurrentUserVO | null>(null)
  const initialized = ref(false)
  /**
   * 上次校验"因网络原因没问出来"（不是"确认未登录"）。
   * 路由守卫据此换一条提示、并在进入需登录页面前再试一次。
   */
  const sessionUnavailable = ref(false)

  const isLoggedIn = computed(() => user.value !== null)
  const isAdmin = computed(() => user.value?.role === 2)
  const canModerate = computed(() => (user.value?.role ?? 0) >= 1)

  /** 登录 */
  async function login(payload: LoginRequest) {
    const res = await authApi.login(payload)
    tokenStorage.setAccess(res.accessToken)
    sessionUnavailable.value = false
    user.value = await userApi.getMe()
    return res
  }

  /** 注册（后端注册即返回 token，等于自动登录） */
  async function register(payload: RegisterRequest) {
    const res = await authApi.register(payload)
    tokenStorage.setAccess(res.accessToken)
    sessionUnavailable.value = false
    user.value = await userApi.getMe()
    return res
  }

  /** 登出：先通知后端拉黑 token，再清本地。失败也要清本地，避免卡在登录态 */
  async function logout() {
    try {
      await authApi.logout()
    } catch {
      // 忽略：token 可能已失效，本地清理才是关键
    } finally {
      tokenStorage.clear()
      user.value = null
      sessionUnavailable.value = false
    }
  }

  /**
   * 拉取当前用户（应用启动 / 进入需登录页面 / 网络恢复后重试都走这里）。
   *
   * 三种"没登录"必须分开，否则用户会被莫名登出：
   *   1. 从没登录过（本地无 access、也无登录痕迹）→ 游客，一个请求都不发；
   *   2. 凭证确认失效（业务码 401xx / HTTP 401）→ 清凭证，游客；
   *   3. 网络/服务端暂时不可用 → **保留凭证**，只标记 sessionUnavailable。
   */
  async function fetchCurrentUser(): Promise<UserVO | null> {
    sessionUnavailable.value = false

    try {
      // 新标签页：sessionStorage 里没有 access，但 refresh 在 HttpOnly Cookie 里（同源共享）
      if (!tokenStorage.getAccess()) {
        const restored = await restoreSession()
        if (restored === 'transient') {
          sessionUnavailable.value = true
          user.value = null
          return null
        }
        if (restored !== 'restored') {
          // none（游客）/ invalid（Cookie 已失效并被清掉）
          user.value = null
          return null
        }
      }

      try {
        // silent：这是后台校验，不是用户操作。失败提示交给守卫（见 router）
        user.value = await userApi.getMe({ silent: true })
        return user.value
      } catch (error) {
        // 只有"服务端明说凭证不行"才清；网络问题进行到底也不动凭证
        if (classifySessionFailure(error) === 'invalid') {
          tokenStorage.clear()
        } else {
          sessionUnavailable.value = true
        }
        user.value = null
        return null
      }
    } finally {
      initialized.value = true
    }
  }

  /** 局部更新用户信息（资料编辑/换头像后调用，省一次请求） */
  function patchUser(patch: Partial<CurrentUserVO>) {
    if (user.value) {
      user.value = { ...user.value, ...patch }
    }
  }

  return {
    user,
    initialized,
    sessionUnavailable,
    isLoggedIn,
    isAdmin,
    canModerate,
    login,
    register,
    logout,
    fetchCurrentUser,
    patchUser,
  }
})
