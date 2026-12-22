<script setup lang="ts">
/**
 * 登录页（全屏，无导航）。
 *
 * 表单验证：前端只做"必填 / 格式"这类能在本地判定的校验，
 *          "邮箱是否存在 / 密码是否正确"一律交给后端 ——
 *          前端无法也不知道答案，而且后端做了防枚举（统一报"邮箱或密码错误"）。
 */
import { onMounted, reactive, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage, type FormInstance, type FormRules } from 'element-plus'
import { useAuthStore } from '@/stores/auth'
import { systemApi, type DemoLoginVO } from '@/api/system'
import type { LoginRequest } from '@/types/api'

const auth = useAuthStore()
const router = useRouter()
const route = useRoute()

const formRef = ref<FormInstance>()
const loading = ref(false)

const form = reactive<LoginRequest>({
  email: '',
  password: '',
})

const rules: FormRules<LoginRequest> = {
  email: [
    { required: true, message: '请输入邮箱', trigger: 'blur' },
    { type: 'email', message: '邮箱格式不正确', trigger: 'blur' },
  ],
  password: [
    { required: true, message: '请输入密码', trigger: 'blur' },
    { min: 8, message: '密码至少 8 位', trigger: 'blur' },
  ],
}

/**
 * 演示账号。
 *
 * 为什么值得单独做：这个站点的第一读者是面试官/陌生访客，他们打开后大概率停在登录页 ——
 * 手里没有任何账号，只能看到一个空表单。真实反馈就是"这站打不开/进不去"，
 * 而其实服务一切正常。账号由后端 /system/config 决定是否下发，前端不写死任何凭据。
 */
const demoLogin = ref<DemoLoginVO | null>(null)

onMounted(async () => {
  try {
    const cfg = await systemApi.config()
    demoLogin.value = cfg.demoLogin ?? null
  } catch {
    // 静默失败：这只是"提示"，拿不到也不影响用户自己输账号登录
  }
})

function fillDemo() {
  if (!demoLogin.value) return
  form.email = demoLogin.value.email
  form.password = demoLogin.value.password
  // 填错后留下的红色校验信息要立刻消失，否则用户会以为"填了还是错的"
  formRef.value?.clearValidate()
}

async function onSubmit() {
  if (!formRef.value) return
  const valid = await formRef.value.validate().catch(() => false)
  if (!valid) return

  loading.value = true
  try {
    await auth.login({ email: form.email.trim(), password: form.password })
    ElMessage.success(`欢迎回来，${auth.user?.nickname || ''}`)

    // 登录后回到被拦截前的页面；没有则回首页
    // 纵深防御（安全审计 informational）：显式只接受站内路径 —— vue-router 现在会按
    // 站内路径解析裸字符串，但那是框架的隐式行为；显式校验后，将来升级路由库语义
    // 也不会把 `//evil.com` 这类值当成可导航目标
    const redirect = route.query.redirect as string | undefined
    // 反斜杠归一（安全审计 run-1 加固）：浏览器按 URL 规范把 special scheme 的 `\`
    // 视作 `/`，`redirect=/\evil.com` 能绕过 startsWith('//')；先归一为 '/' 再判。
    const normalized = redirect?.replace(/\\/g, '/')
    const safeRedirect =
      normalized && normalized.startsWith('/') && !normalized.startsWith('//') ? normalized : null
    router.replace(safeRedirect || { name: 'home' })
  } catch {
    // 错误提示已由 request 拦截器统一弹出，这里只需恢复按钮状态
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="auth-page">
    <div class="auth-card">
      <!-- 品牌 -->
      <RouterLink :to="{ name: 'home' }" class="auth-brand">
        <span class="brand-mark" aria-hidden="true">
          <img src="/brand-mark.svg?v=2" alt="" width="30" height="30" />
        </span>
        <span class="brand-name">Codelkup</span>
      </RouterLink>

      <h1 class="auth-title">登录账号</h1>
      <p class="auth-sub">继续参与开发者技术讨论</p>

      <el-form
        ref="formRef"
        :model="form"
        :rules="rules"
        label-position="top"
        size="large"
        class="auth-form"
        @submit.prevent="onSubmit"
      >
        <el-form-item label="邮箱" prop="email">
          <el-input
            v-model="form.email"
            type="email"
            placeholder="you@example.com"
            autocomplete="email"
            clearable
          />
        </el-form-item>

        <el-form-item label="密码" prop="password">
          <el-input
            v-model="form.password"
            type="password"
            placeholder="请输入密码"
            autocomplete="current-password"
            show-password
          />
        </el-form-item>

        <!-- ⚠️ 按钮只保留 native-type="submit"（回车与点击都走表单的 @submit.prevent）：
             此前同时写了 @click + 输入框 @keyup.enter + 表单 @submit.prevent，
             一次点击会触发**两次** onSubmit → 两个登录请求、两条相同提示；
             注册页同理，且会白白消耗两次注册限流额度。 -->
        <el-button
          type="primary"
          class="auth-submit"
          :loading="loading"
          native-type="submit"
        >
          登录
        </el-button>
      </el-form>

      <!-- 演示账号提示（仅站点显式开启时由后端下发） -->
      <div v-if="demoLogin" class="auth-demo">
        <div class="auth-demo-head">
          <span class="auth-demo-title">演示账号</span>
          <el-button link type="primary" size="small" @click="fillDemo">一键填入</el-button>
        </div>
        <div class="auth-demo-row">
          <span class="auth-demo-key">邮箱</span>
          <code class="auth-demo-val">{{ demoLogin.email }}</code>
        </div>
        <div class="auth-demo-row">
          <span class="auth-demo-key">密码</span>
          <code class="auth-demo-val">{{ demoLogin.password }}</code>
        </div>
      </div>

      <p class="auth-foot">
        还没有账号？
        <RouterLink :to="{ name: 'register', query: route.query }">立即注册</RouterLink>
      </p>
    </div>
  </div>
</template>

<style scoped>
.auth-page {
  display: grid;
  place-items: center;
  min-height: 100vh;
  padding: var(--space-6);
  /* v6：浅色下全屏纯色会显得"空"，顶部给一层 9% 蓝的淡光（品牌区氛围），
     用令牌而非写死色值；往下完全交给底色，不干扰表单 */
  background:
    radial-gradient(640px 300px at 50% 0%, var(--color-accent-soft), transparent 70%),
    var(--color-background);
}

.auth-card {
  width: 100%;
  max-width: 400px;
  padding: var(--space-8);
  background: var(--color-card);
  border: 1px solid var(--color-border-subtle);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
}

.auth-brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-6);
  font-size: var(--text-lg);
  font-weight: 700;
  color: var(--color-foreground);
  letter-spacing: -0.02em;
}

.brand-mark {
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
}

.brand-mark img {
  display: block;
  width: 100%;
  height: 100%;
  filter: drop-shadow(0 1px 2px rgba(15, 23, 42, 0.18));
}

.auth-title {
  font-size: var(--text-xl);
}

.auth-sub {
  margin-top: var(--space-2);
  font-size: var(--text-sm);
  color: var(--color-muted-foreground);
}

.auth-form {
  margin-top: var(--space-6);
}

.auth-submit {
  width: 100%;
  margin-top: var(--space-2);
}

.auth-foot {
  margin-top: var(--space-5);
  text-align: center;
  font-size: var(--text-sm);
  color: var(--color-muted-foreground);
}

.auth-demo {
  margin-top: var(--space-5);
  padding: var(--space-3) var(--space-4);
  background: var(--color-accent-soft);
  border: 1px dashed var(--color-border-subtle);
  border-radius: var(--radius-md);
}

.auth-demo-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: var(--space-2);
}

.auth-demo-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--color-foreground);
}

.auth-demo-row {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  font-size: var(--text-sm);
  line-height: 1.9;
}

.auth-demo-key {
  flex: 0 0 2.5rem;
  color: var(--color-muted-foreground);
}

.auth-demo-val {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--color-foreground);
  word-break: break-all;
}

@media (max-width: 480px) {
  .auth-card {
    padding: var(--space-6);
  }
}
</style>
