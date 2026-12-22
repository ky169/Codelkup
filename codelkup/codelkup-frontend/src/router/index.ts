import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { tokenStorage } from '@/utils/request'
import { ElMessage } from 'element-plus'

/**
 * 路由表。
 *
 * meta 约定：
 * - requiresAuth: 需要登录
 * - requiresAdmin: 需要管理员
 * - title: 页面标题
 * - hideHeader: 不显示顶部导航（登录/注册这类全屏页用）
 */
const routes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'home',
    component: () => import('@/views/home/HomeView.vue'),
    meta: { title: '首页' },
  },
  {
    path: '/posts/:id(\\d+)',
    name: 'post-detail',
    component: () => import('@/views/post/PostDetailView.vue'),
    meta: { title: '帖子详情' },
  },
  {
    path: '/publish',
    name: 'post-create',
    component: () => import('@/views/post/PostEditorView.vue'),
    meta: { title: '发布帖子', requiresAuth: true },
  },
  {
    path: '/posts/:id(\\d+)/edit',
    name: 'post-edit',
    component: () => import('@/views/post/PostEditorView.vue'),
    meta: { title: '编辑帖子', requiresAuth: true },
  },
  {
    // 板块总览：与 /boards/:slug 是两件事 —— 前者是"有哪些板块"，后者是"某板块下的帖子"
    path: '/boards',
    name: 'boards',
    component: () => import('@/views/board/BoardListView.vue'),
    meta: { title: '板块' },
  },
  {
    path: '/boards/:slug',
    name: 'board',
    component: () => import('@/views/home/HomeView.vue'),
    meta: { title: '板块' },
  },
  {
    // 问答专区：type=1（提问）的独立落点。后端 type/solved 早已支持，这里只是给它一级入口
    path: '/questions',
    name: 'questions',
    component: () => import('@/views/question/QuestionListView.vue'),
    meta: { title: '问答' },
  },
  {
    path: '/tags',
    name: 'tags',
    component: () => import('@/views/tag/TagListView.vue'),
    meta: { title: '标签' },
  },
  {
    path: '/tags/:id(\\d+)',
    name: 'tag-detail',
    component: () => import('@/views/tag/TagDetailView.vue'),
    meta: { title: '标签' },
  },
  {
    // 关注流：独立落点（此前只是首页的 ?sort=following 排序 tab）
    path: '/following',
    name: 'following',
    component: () => import('@/views/feed/FollowingView.vue'),
    meta: { title: '关注', requiresAuth: true },
  },
  {
    path: '/search',
    name: 'search',
    component: () => import('@/views/search/SearchView.vue'),
    meta: { title: '搜索' },
  },
  {
    path: '/notifications',
    name: 'notifications',
    component: () => import('@/views/notification/NotificationView.vue'),
    meta: { title: '通知', requiresAuth: true },
  },
  {
    path: '/users/:id(\\d+)',
    name: 'user-profile',
    component: () => import('@/views/user/UserProfileView.vue'),
    meta: { title: '个人主页' },
  },
  {
    // 关注 / 粉丝列表：两条路由共用一个组件，tab 由路由名决定（可分享、可前进后退）
    path: '/users/:id(\\d+)/followers',
    name: 'user-followers',
    component: () => import('@/views/user/UserConnectionsView.vue'),
    meta: { title: '粉丝' },
  },
  {
    path: '/users/:id(\\d+)/followees',
    name: 'user-followees',
    component: () => import('@/views/user/UserConnectionsView.vue'),
    meta: { title: '关注' },
  },
  {
    // 声望榜（公开接口，游客可见）
    path: '/ranking',
    name: 'ranking',
    component: () => import('@/views/user/RankingView.vue'),
    meta: { title: '排行榜' },
  },
  {
    path: '/settings',
    name: 'settings',
    component: () => import('@/views/user/SettingsView.vue'),
    meta: { title: '账号设置', requiresAuth: true },
  },
  {
    // 我的收藏：登录后可用。路径用 /me/collections 与后端 /api/users/me/collections 对齐
    path: '/me/collections',
    name: 'my-collections',
    component: () => import('@/views/me/CollectionsView.vue'),
    meta: { title: '我的收藏', requiresAuth: true },
  },
  {
    // 草稿箱：服务端草稿（登录后编辑器自动推送的跨设备副本）。
    // 只列云端那份 —— 本地草稿是编辑器内部的写前日志，不在这里重复展示
    path: '/me/drafts',
    name: 'my-drafts',
    component: () => import('@/views/me/DraftsView.vue'),
    meta: { title: '我的草稿', requiresAuth: true },
  },
  {
    // 管理端：置顶/加精与计数重建。守卫是双重的 —— 前端 requiresAdmin 只负责体验，
    // 真正的边界在后端（@PreAuthorize("hasRole('ADMIN')")）
    path: '/admin',
    name: 'admin',
    component: () => import('@/views/admin/AdminView.vue'),
    meta: { title: '管理端', requiresAuth: true, requiresAdmin: true },
  },
  {
    path: '/login',
    name: 'login',
    component: () => import('@/views/auth/LoginView.vue'),
    meta: { title: '登录', hideHeader: true },
  },
  {
    path: '/register',
    name: 'register',
    component: () => import('@/views/auth/RegisterView.vue'),
    meta: { title: '注册', hideHeader: true },
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'not-found',
    component: () => import('@/views/error/NotFoundView.vue'),
    meta: { title: '页面不存在' },
  },
]

const router = createRouter({
  history: createWebHistory(),
  routes,
  // 切换页面回到顶部；浏览器前进后退保留位置
  scrollBehavior(_to, _from, savedPosition) {
    return savedPosition ?? { top: 0 }
  },
})

router.beforeEach(async (to) => {
  const auth = useAuthStore()

  // 首次进入应用时校验一次登录态（token 可能已过期/被拉黑）
  if (!auth.initialized) {
    await auth.fetchCurrentUser()
  }

  if (to.meta.requiresAuth && !auth.isLoggedIn) {
    // 上次校验是"因网络没问出来"而不是"确认未登录"：进页面前再试一次，
    // 网络刚好恢复时用户就不必重新登录了
    if (auth.sessionUnavailable) {
      await auth.fetchCurrentUser()
    }
    if (auth.isLoggedIn) {
      return true
    }
    if (auth.sessionUnavailable) {
      // 仍然问不出来 ≠ 没登录（Cookie 可能完全有效），别把人丢进登录表单
      ElMessage.error('网络异常，暂时无法确认登录状态，请检查网络后重试')
      return true
    }
    ElMessage.warning('请先登录')
    return { name: 'login', query: { redirect: to.fullPath } }
  }

  if (to.meta.requiresAdmin && !auth.isAdmin) {
    ElMessage.error('需要管理员权限')
    return { name: 'home' }
  }

  // 打开登录/注册页时，若这台浏览器登录过（有会话痕迹），先试一次 Cookie 恢复：
  // 新标签页 / 网关抖动后误判为未登录时，这是最后一道自动补救。
  if ((to.name === 'login' || to.name === 'register') && !auth.isLoggedIn && tokenStorage.hasSessionHint()) {
    await auth.fetchCurrentUser()
  }

  // 已登录时不该再看到登录/注册页
  if ((to.name === 'login' || to.name === 'register') && auth.isLoggedIn) {
    // 回到最初想去的地方。
    // ⚠️ 只接受站内路径（挡掉 //evil.com 这类协议相对地址），
    //    且不能指回登录/注册页本身 —— 否则守卫会自我重定向成死循环。
    const redirect = typeof to.query.redirect === 'string' ? to.query.redirect : ''
    const safe = redirect.startsWith('/') && !redirect.startsWith('//')
    const backToAuthPage = /^\/(login|register)(?:[/?#]|$)/.test(redirect)
    return safe && !backToAuthPage ? redirect : { name: 'home' }
  }

  return true
})

router.afterEach((to) => {
  const base = 'Codelkup'
  document.title = to.meta.title ? `${to.meta.title} · ${base}` : base
})

export default router
