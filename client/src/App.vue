<script setup lang="ts">
/**
 * 应用外壳（桌面端三栏布局）
 *
 *   ┌──────────┬─────────────────────────┐
 *   │          │ TopBar（sticky）        │
 *   │ SideNav  ├─────────────────────────┤
 *   │ (sticky) │ <router-view>           │
 *   └──────────┴─────────────────────────┘
 *
 * 与旧版的差别：
 * - 桌面端用常驻左栏 SideNav + 顶栏 TopBar，不再有展开/收起的抽屉
 * - 窄屏（≤768px）左栏换成底栏 MobileNav，顶栏动作区收敛，
 *   内容区留出底栏 + 设备安全区的高度，不然最后一张卡永远点不到
 * - 登录页走独立全屏布局（不进三栏壳）
 */
import { computed, watch, nextTick } from 'vue'
import { useRoute } from 'vue-router'
// Element Plus 的默认语言包是英文。按需引入模式下没有 app.use(ElementPlus, { locale })，
// 所以组件内部的文案会直接用默认的 en —— 中文站点上 el-select 会显示 "No data"、
// el-upload 会显示 "Click to upload"。归因时 en.mjs 实打实进了首屏 chunk。
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import SideNav from '@/components/SideNav.vue'
import MobileNav from '@/components/MobileNav.vue'
import TopBar from '@/components/TopBar.vue'
import ErrorBoundary from '@/components/ErrorBoundary.vue'
import { useAuthStore } from '@/stores/auth'
import { connectWs, disconnectWs } from '@/composables/useWebSocket'
import { useUserSettings } from '@/composables/useUserSettings'

const route = useRoute()
const auth = useAuthStore()

/**
 * 偏好要在**全局**加载一次，而不是等设置页打开才拉。
 *
 * 因为偏好要影响的不只是设置页：主题、密度、首页落点、内容过滤
 * 全站都读它。等进设置页才加载的话，用户第一次打开首页会先看到
 * 一瞬的默认样式再跳到真实设置 —— 那种「闪一下」比加载慢更难受。
 */
const { load: loadSettings } = useUserSettings()
loadSettings()

/** 登录页不套三栏壳：全屏居中更符合登录表单的阅读节奏 */
const isAuthPage = computed(() => route.name === 'login')

/**
 * 登录态变化时开关 WebSocket —— 放在 App 这一层统一管，
 * 免得每个用到聊天的组件都要自己 connect/disconnect，容易漏。
 */
watch(
  () => auth.token,
  (token) => {
    if (token) connectWs()
    else disconnectWs()
  },
  { immediate: true }
)

// 路由切换时回到顶部（避免从详情页返回时还停在列表中部）
// 仅在 path 变化时触发；同 path 的 query 变化保留滚动位置
watch(
  () => route.path,
  () => {
    nextTick(() => window.scrollTo({ top: 0, behavior: 'auto' }))
  }
)
</script>

<template>
  <!--
    el-config-provider 必须包住**所有**页面，而不是只包设置页。
    它是 provide/inject 注入：登录页的 el-input、发布页的 el-upload、
    任何一处的 el-select 空状态文案都从这里取语言包。
    放在顶层还顺带避免了「某些页面忘了包」的漏网。
  -->
  <el-config-provider :locale="zhCn">
    <!-- ===== 独立全屏页（登录） ===== -->
    <div v-if="isAuthPage" class="standalone">
      <ErrorBoundary>
        <router-view />
      </ErrorBoundary>
    </div>

    <!-- ===== 桌面三栏 ===== -->
    <div v-else class="shell">
      <SideNav />

      <div class="shell-body">
        <TopBar />

        <main class="content">
          <!--
            内容换页：blur 交叉溶解（beUI 的第三个支柱）。
            :key 用 fullPath 而不是 path —— 首页「发现 ↔ 关注」只差 query，
            没有 key 的话 Vue 会复用同一个组件、不触发过渡。
            mode="out-in"：旧页先淡出、新页再淡入，避免两页叠在同一位置
            导致滚动高度瞬间翻倍（文档塌/涨会把 scrollTop 压回顶部）。
          -->
          <Transition name="page-swap" mode="out-in">
            <!--
              必须有一层带 key 的真实 DOM 包裹：ErrorBoundary 正常态是
              <slot /> 透传（Fragment 无根元素），Transition 拿不到 DOM 节点
              就没法挂 page-swap-* class —— 实测过，直接包 ErrorBoundary
              时过渡完全不触发。这层 div 就是过渡的锚点。
            -->
            <div :key="route.fullPath" class="page-wrap">
              <ErrorBoundary>
                <router-view />
              </ErrorBoundary>
            </div>
          </Transition>
        </main>
      </div>

      <!-- 只在窄屏显示（组件内部按同一断点用 CSS 控制） -->
      <MobileNav />
    </div>
  </el-config-provider>
</template>

<style scoped>
.shell {
  display: flex;
  min-height: 100vh;
}

.shell-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.content {
  flex: 1;
  padding: 24px 24px 48px;
}

.page-wrap {
  /*
   * 过渡锚点：让 filter 作用于整页内容，且不改变文档流高度。
   *
   * 2026-12-11：will-change 不再常驻。常驻会让这层永远占着一个 GPU 合成层，
   * 移动端一屏几十张卡全在层里重采样，掉帧的根源就在这。
   * 改成只在过渡真正开始的那一刻挂（见下方 enter-active / leave-active），
   * 过渡结束浏览器自动回收 — 合成层只在需要的 160ms 内存在。
   */
}

/* 只在过渡期间提升为合成层，结束后释放 */
.page-swap-enter-active,
.page-swap-leave-active {
  will-change: opacity, filter, transform;
}

/* ===== 内容换页：blur 交叉溶解 =====
 * 进慢出快：离开 160ms（快，不让旧页赖着），进来 280ms（慢，内容渐显）。
 * blur 6px 足够让「换了一页」可感知，再大就像加载失败。
 * 位移 6px 是极轻的方向提示，不抢药丸滑动的戏。
 * prefers-reduced-motion 由 motion.css 的全局兜底把时长压到 0.01ms。
 */
.page-swap-leave-active,
.page-swap-enter-active {
  transition:
    opacity var(--dur-standard) var(--ease-out-expo),
    filter var(--dur-standard) var(--ease-out-expo),
    transform var(--dur-standard) var(--ease-out-expo);
}
.page-swap-leave-active {
  transition-duration: var(--dur-fast);
  transition-timing-function: ease-in;
}
.page-swap-leave-to {
  opacity: 0;
  filter: blur(6px);
  transform: translateY(-6px);
}
.page-swap-enter-from {
  opacity: 0;
  filter: blur(6px);
  transform: translateY(6px);
}

.standalone {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
}

/* 断点与 SideNav / MobileNav / TopBar 保持一致：改就要一起改 */
@media (max-width: 768px) {
  .content {
    padding: 16px 12px calc(76px + env(safe-area-inset-bottom, 0px));
  }

  /*
   * 移动端 tab 切换不丝滑的根因（2026-12-11）：
   * 1) 整页 blur(6px) 要在移动端 GPU 上对整屏像素做高斯模糊 —— 掉帧大户；
   * 2) out-in 串行：旧页淡出 160ms + 新页淡入 280ms = 440ms 的空窗，
   *    用户点了 tab 后先看着空白，才慢慢显出新页，主观上就是「卡」。
   *
   * 移动端改成：不模糊、不位移，只做极短的透明度交叉。
   * 时长压到 90ms（--dur-instant），一次切换总耗时 180ms，体感接近即时。
   * 桌面端保留 blur + 原时长 —— 桌面 GPU 扛得住，那套动效是设计的一部分。
   */
  .page-swap-enter-active,
  .page-swap-leave-active {
    transition: opacity var(--dur-instant) linear !important;
  }

  .page-swap-leave-to,
  .page-swap-enter-from {
    filter: none !important;
    transform: none !important;
  }
}
</style>
