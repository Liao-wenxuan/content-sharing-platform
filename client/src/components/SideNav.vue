<script setup lang="ts">
/**
 * 桌面端左侧固定导航。
 *
 * 只放「需要反复切换」的主干入口：搜索在顶栏（带即时建议下拉）。
 * 消息在侧栏和顶栏铃铛各有一个入口 —— 铃铛负责「扫一眼未读」，
 * 侧栏负责「我要进去处理」，两边共用同一份未读状态，数字不会打架。
 *
 * ≤768px 整栏隐藏，交给 MobileNav 的底部导航 ——
 * 216px 的常驻左栏在 375 宽下会把内容挤成一条，折叠不了就只能换形态。
 */
import { computed, ref, watch, onMounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Compass, EditPen, User, Setting, Star, Collection, Bell } from '@element-plus/icons-vue'
import { useAuthStore } from '@/stores/auth'
import { useWebSocket } from '@/composables/useWebSocket'
import { useNotifications } from '@/composables/useNotifications'
import { measurePill, pillStyle, type PillRect } from '@/utils/pill-indicator'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
// 和顶栏铃铛用同一份单例状态：通知未读 + 私信未读。
// 这里只读不订阅 —— 拉数和 WS 订阅由 TopBar 统一管，侧栏不重复 connect。
const { unreadTotal: chatUnread } = useWebSocket()
const { unreadCount: notifyUnread } = useNotifications()
const messageUnread = computed(() => chatUnread.value + notifyUnread.value)

interface NavItem {
  path: string
  label: string
  icon: unknown
  /** 需要登录才显示（未登录点进去也只会被路由守卫弹回登录页） */
  requiresAuth?: boolean
}

const navItems: NavItem[] = [
  { path: '/', label: '发现', icon: Compass },
  // 2026-12-04：「关注」从关注流改成「我关注的博主列表」。
  // 小红书语义 —— 点关注先看到人，再点进 TA 的主页；不再是订阅内容流。
  // path 用占位符 :me，渲染时替换成 auth.user.id（requiresAuth 保证已登录）。
  { path: '/follows/:me?tab=following', label: '关注', icon: Star, requiresAuth: true },
  { path: '/publish', label: '发布', icon: EditPen, requiresAuth: true },
  { path: '/messages', label: '消息', icon: Bell, requiresAuth: true },
  // 收藏夹管理页：主页「收藏」tab 只管看，整理归类放这里
  { path: '/favorites', label: '收藏', icon: Collection, requiresAuth: true },
  { path: '/profile/me', label: '我的', icon: User },
  { path: '/settings', label: '设置', icon: Setting, requiresAuth: true }
]

/** 把 `/follows/:me` 占位符换成当前用户 id，供菜单渲染和 activeMenu 对齐 */
const myFollowPath = computed(() => `/follows/${auth.user?.id ?? 0}?tab=following`)

const visibleItems = computed(() =>
  navItems
    .map((item) =>
      item.path === '/follows/:me?tab=following' ? { ...item, path: myFollowPath.value } : item
    )
    .filter((item) => !item.requiresAuth || auth.isLoggedIn)
)

/**
 * 当前高亮的菜单项。
 *
 * 早期版本给 NavItem 加了个 match() 让「发现」优先匹配，
 * 结果发现项的 match 在**所有**非关注路由上都返回 true，
 * find() 第一个就命中，于是 /favorites、/settings 全被高亮成「发现」。
 * match() 这种「靠第一个 true 决定结果」的写法太容易误伤，
 * 改成按 path 穷举，每个分支都能一眼看出该高亮谁。
 */
const activeMenu = computed(() => {
  const path = route.path
  if (path === '/') return '/'
  if (path.startsWith('/profile')) return '/profile/me'
  // 关注列表页现在就是「关注」入口本身，直接高亮它。
  // 别人主页的关注列表（/follows/42）也高亮「关注」——语义上仍属关注域。
  if (path.startsWith('/follows')) return myFollowPath.value
  // 消息页有侧栏入口了，?tab=chat 之类的 query 不影响：菜单 index 只看 path
  if (path.startsWith('/messages')) return '/messages'
  // 笔记详情和搜索的入口不在侧栏，回落高亮「发现」保持连贯
  if (path.startsWith('/post')) return '/'
  if (path.startsWith('/search')) return '/'
  // 兴趣画像的入口在「设置 → 内容偏好调节」，不在侧栏。  // 但从首页「这些推荐是怎么来的？」点进来时，侧栏要有个去处，
  // 否则这一页侧栏全灭，用户不知道自己在哪
  if (path.startsWith('/interest')) return '/settings'
  return path
})

/**
 * 侧栏底部只有一个入口：未登录时是「登录 / 注册」。
 *
 * ⚠️ 这里原来还有一条 logout 分支（auth.logout() + toast + 跳回首页），
 * 但模板里从来没有任何地方调用它 —— 退出登录在顶栏的账号菜单
 * （TopBar.vue）和设置页（SettingsView.vue）里各有一处。
 * 一个永远走不到的分支比没有更糟：它让人以为侧栏管退出登录，
 * 读代码的人还得去模板里找一遍才能确认它不生效。已删。
 */
function handleCommand(command: string) {
  if (command === 'login') {
    router.push({ name: 'login', query: { redirect: route.fullPath } })
  }
}

/**
 * ===== 药丸指示器（beUI 的 shared layoutId 思路）=====
 *
 * 为什么不用 CSS 给 active 项画背景：那样切页时是「旧块消失 + 新块出现」，
 * 两次突变。这里只放一个绝对定位药丸 DOM，量出 active 项位置写 transform，
 * 同一个节点从旧项滑到新项 —— 连续运动才是 layoutId 的手感。
 *
 * 什么时候要重新量：
 * - activeMenu 变（切页）
 * - visibleItems 变（登录/退出，菜单项数量从 5 变 7，所有项位置都挪了）
 * - 挂载后（首次 DOM 出现）
 * - 字体加载完（菜单项高度会被字体撑变，此时旧测量值就不准了）
 */
const menuRef = ref<{ $el?: HTMLElement } | null>(null)
const pillRect = ref<PillRect | null>(null)
const pillComputedStyle = computed(() => pillStyle(pillRect.value))

async function updatePill() {
  await nextTick()
  const el = menuRef.value?.$el as HTMLElement | undefined
  pillRect.value = measurePill(el, activeMenu.value)
}

watch([activeMenu, visibleItems], updatePill)
onMounted(() => {
  void updatePill()
  // 字体加载会改菜单项高度；fonts.ready 在不支持的浏览器里直接跳过
  document.fonts?.ready.then(updatePill).catch(() => {})
  window.addEventListener('resize', updatePill)
})
</script>

<template>
  <aside class="side-nav">
    <!-- 品牌区 -->
    <div class="brand">
      <span class="brand-mark">拾</span>
      <span class="brand-name">内容社区</span>
    </div>

    <!-- 主导航 -->
    <el-menu ref="menuRef" :default-active="activeMenu" :router="true" class="nav-menu">
      <!-- 药丸：同一个 DOM 节点在菜单项之间滑动，不是每项各画一个背景 -->
      <span class="nav-pill" :style="pillComputedStyle" aria-hidden="true" />
      <el-menu-item
        v-for="item in visibleItems"
        :key="item.path"
        :index="item.path"
        :data-nav-index="item.path"
      >
        <!-- 未读角标挂在图标上（导航角标惯例：贴图标右上），不是挂在文字上——
             后者会把红点推到菜单项中部，看着像飘在半空 -->
        <el-badge
          v-if="item.path === '/messages' && messageUnread > 0"
          :value="messageUnread"
          :max="99"
          class="nav-badge"
        >
          <el-icon><component :is="item.icon" /></el-icon>
        </el-badge>
        <el-icon v-else><component :is="item.icon" /></el-icon>
        <span>{{ item.label }}</span>
      </el-menu-item>
    </el-menu>

    <!-- 底部：登录入口 / 创作引导 -->
    <div class="side-footer">
      <template v-if="auth.isLoggedIn">
        <p class="footer-tip">记录当下，分享生活</p>
      </template>
      <el-button v-else class="login-btn" @click="handleCommand('login')"> 登录 / 注册 </el-button>
    </div>
  </aside>
</template>

<style scoped>
.side-nav {
  width: var(--side-nav-width);
  flex-shrink: 0;
  height: 100vh;
  position: sticky;
  top: 0;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--border);
  background: var(--background);
  padding: 20px 12px;
}

/* ===== 品牌 ===== */
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px 20px;
}

.brand-mark {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-md);
  background: var(--accent);
  color: #fff;
  font-weight: 700;
  font-size: var(--fs-md);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.brand-name {
  font-size: var(--fs-md);
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--foreground);
}

/* ===== 导航 ===== */
.nav-menu {
  border-right: none;
  flex: 1;
  /* 药丸以菜单容器为定位参照。el-menu 本身是 ul，position 默认 static */
  position: relative;
}

/*
 * beUI 药丸指示器：一个绝对定位的 span，在菜单项之间 spring 滑动。
 *
 * 手感参数走 --spring-snappy（linear() 采样，1.1 过冲后回落），
 * 不用 cubic-bezier —— 后者表达不了「冲过头再回来」的物理感。
 * 420ms 对应项目 --dur-medium（内容换场那一档）。
 *
 * z-index 0：药丸在底层，菜单项文字/图标在上层。
 * pointer-events: none：不挡菜单项的点击和 hover。
 */
.nav-pill {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  z-index: 0;
  pointer-events: none;
  border-radius: var(--radius-sm);
  background: var(--accent-muted);
  transition:
    transform 420ms var(--spring-snappy),
    height 420ms var(--spring-snappy),
    opacity var(--dur-fast) ease;
}

.nav-menu :deep(.el-menu-item) {
  position: relative;
  z-index: 1;
  height: 42px;
  line-height: 42px;
  border-radius: var(--radius-sm);
  margin-bottom: 2px;
  font-size: var(--fs-base);
  font-weight: 500;
  color: var(--text-2);
  transition: color var(--dur-fast) var(--ease-out-expo);
}

/*
 * 选中态只改文字（底色交给药丸）。
 * 之前是「灰底 + 左描边」：药丸滑过来时旧块要消失、新块要出现，
 * 两个矩形各自突变，看着像闪烁。现在药丸是连续的，文字颜色跟着变即可。
 */
.nav-menu :deep(.el-menu-item.is-active) {
  background: transparent !important;
  color: var(--accent);
  font-weight: 600;
  box-shadow: none;
  /* Element Plus 的 active 态还画了 2px 实线 border-left（不是 box-shadow、
     也不是 ::before）。药丸接管选中表达后必须清掉，否则左边多一条竖线。 */
  border-left-color: transparent;
}

/* Element Plus 给 is-active 画了一条 ::before 左竖条（老设计留下的）。
   药丸接管选中表达后它就是多余的第三条线，必须显式清掉 ——
   只改 box-shadow 不管用，那是另一套机制。 */
.nav-menu :deep(.el-menu-item.is-active::before) {
  display: none;
}

/* hover 只变文字，不给背景 —— 否则鼠标准过的那一项会和药丸叠出两块底色 */
.nav-menu :deep(.el-menu-item:hover) {
  background: transparent !important;
  color: var(--text-1);
}

/* 消息项的未读角标：收进 42px 高的行里，别让红点贴到隔壁项 */
.nav-menu :deep(.nav-badge) {
  display: inline-flex;
  align-items: center;
}

.nav-menu :deep(.nav-badge .el-badge__content) {
  /* badge 包的是图标。EP 默认 transform 把角标右移自身半宽多，红点会飘到
     图标右边 ~14px；用 right 往回推，让红点中心落在图标右上角。 */
  top: 0;
  right: 14px;
  border: none;
  font-size: var(--fs-2xs);
}

/* 选中项 hover 时不要把强调色冲掉 */
.nav-menu :deep(.el-menu-item.is-active:hover) {
  color: var(--accent);
}

/* ===== 底部 =====
 * 2026-11-24 换轨：去掉顶部分隔线，登录入口从「后台面板的独立区块」
 * 变成导航的自然延续；也不再用实心砖红，让顶栏「发布笔记」是全站唯一主按钮。 */
.side-footer {
  padding-top: 16px;
}

.footer-tip {
  margin: 0;
  padding: 0 8px;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
  line-height: 1.6;
}

.login-btn {
  width: 100%;
  font-weight: 600;
}

/* 与 App.vue / MobileNav.vue / TopBar.vue 同一个断点 */
@media (max-width: 768px) {
  .side-nav {
    display: none;
  }
}
</style>
