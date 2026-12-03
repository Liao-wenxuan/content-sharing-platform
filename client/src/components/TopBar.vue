<script setup lang="ts">
/**
 * 桌面端顶部栏
 *
 * 布局：搜索框（撑满）+ 站内 AI 入口。
 *
 * 2026-12-03 精简：原来右侧还有「发布笔记 / 主题切换 / 消息铃铛 / 用户菜单」，
 * 它们每一个在侧栏或设置页都另有入口 —— 一个功能两个入口，既冗杂又容易
 * 让人以为是两个不同功能。现在全站遵循「一个功能一个入口」：
 * 发布 → 侧栏/底栏；主题 → 设置页；消息 → 侧栏；个人/设置/退出 → 侧栏或设置页。
 *
 * 通知轮询仍在这里跑：侧栏「消息」项的未读角标要它更新，铃铛 UI 删了
 * 不等于订阅也删掉。
 *
 * 搜索：输入时下拉给出「笔记 / 话题 / 用户」三类建议，回车进 /search?q=xxx。
 * 搜索词和 URL 双向同步，所以结果页点顶栏的返回 / 后退 / 刷新都不会串味。
 * 下拉是自己写的面板而不是 el-autocomplete：内容要分三组、每组样式不同，
 * 套组件反而更绕，而且需要完整的 ↑↓ / Enter / Esc 键盘导航。
 */
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Search, Clock, PriceTag, TrendCharts, Delete } from '@element-plus/icons-vue'
import { postsApi, type SuggestResponse } from '@/api/posts'
import { useAuthStore } from '@/stores/auth'
import { useSearchHistory } from '@/composables/useSearchHistory'
import { useNotifications } from '@/composables/useNotifications'
import { topicPath } from '@/api/topics'
import AiEntry from '@/components/AiEntry.vue'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const {
  history,
  save: saveHistory,
  remove: removeHistory,
  clear: clearHistory
} = useSearchHistory()
const { start: startNotifications, stop: stopNotifications } = useNotifications()

/**
 * 通知轮询：铃铛 UI 删了，但侧栏「消息」项的未读角标还需要它。
 * 这里只管订阅开关，不再拉预览列表（那是铃铛面板独有的）。
 */
onMounted(() => {
  if (auth.isLoggedIn) startNotifications()
})

// 登录 / 登出（含刷新后恢复登录态）时重新决定要不要订阅
watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (loggedIn) startNotifications()
    else stopNotifications()
  }
)

const keyword = ref('')
const focused = ref(false)
const wrapRef = ref<HTMLElement | null>(null)
const suggest = ref<SuggestResponse>({ query: '', hotTopics: [], posts: [], topics: [], users: [] })
const activeIndex = ref(-1)

/** URL 上的 q 是唯一真源，输入框只是它的投影 */
const urlQuery = computed(() => (typeof route.query.q === 'string' ? route.query.q : ''))

watch(
  urlQuery,
  (q) => {
    keyword.value = q
  },
  { immediate: true }
)

/** 面板只在「有焦点」且「有可展示内容」时出现 */
const panelVisible = computed(() => focused.value && groups.value.length > 0)

/** 展平成一条线性列表，键盘 ↑↓ 直接按下标走 */
type Row =
  | { kind: 'history'; value: string }
  | { kind: 'topic'; value: string; count?: number }
  | { kind: 'post'; value: string; id: number; cover: string | null }
  | { kind: 'user'; value: string; id: number; avatar: string | null }

const rows = computed<Row[]>(() => {
  const q = keyword.value.trim()
  const out: Row[] = []
  // 没输入时先给历史和热门话题，让下拉一打开就有东西
  if (!q) {
    for (const h of history.value) out.push({ kind: 'history', value: h })
    for (const t of suggest.value.hotTopics)
      out.push({ kind: 'topic', value: t.tag, count: t.count })
    return out
  }
  for (const t of suggest.value.topics) out.push({ kind: 'topic', value: t })
  for (const p of suggest.value.posts)
    out.push({ kind: 'post', value: p.content, id: p.id, cover: p.cover })
  for (const u of suggest.value.users)
    out.push({ kind: 'user', value: u.nickname, id: u.id, avatar: u.avatar })
  return out
})

/** 按类型分组渲染，顺序与 rows 一致（键盘下标才对得上） */
const groups = computed(() => {
  const buckets: { kind: Row['kind']; title: string; items: Row[] }[] = [
    { kind: 'history', title: '最近搜索', items: [] },
    { kind: 'topic', title: '话题', items: [] },
    { kind: 'post', title: '笔记', items: [] },
    { kind: 'user', title: '用户', items: [] }
  ]
  const byKind = Object.fromEntries(buckets.map((b) => [b.kind, b.items]))
  for (const r of rows.value) byKind[r.kind].push(r)
  return buckets.filter((b) => b.items.length > 0)
})

function isRowActive(row: Row) {
  return rows.value[activeIndex.value] === row
}

// ===== 请求建议 =====
let reqSeq = 0

async function loadSuggest(q: string) {
  const seq = ++reqSeq
  try {
    const res = await postsApi.suggest({ q })
    // 过期响应直接丢：快速连打时后到的旧请求不能覆盖新结果
    if (seq !== reqSeq) return
    suggest.value = res
  } catch {
    if (seq === reqSeq)
      suggest.value = { query: q, hotTopics: [], posts: [], topics: [], users: [] }
  }
}

let debounceTimer: ReturnType<typeof setTimeout> | undefined

function onInput() {
  activeIndex.value = -1
  clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => loadSuggest(keyword.value.trim()), 250)
}

function onFocus() {
  focused.value = true
  // 打开时也拉一次：没输入要拿热门话题填面板
  loadSuggest(keyword.value.trim())
}

function onBlur() {
  // 延迟关闭：否则 mousedown 在面板里的点击会先触发 blur，点了没反应
  setTimeout(() => {
    focused.value = false
    activeIndex.value = -1
  }, 150)
}

// ===== 交互 =====
function onSearch() {
  const kw = keyword.value.trim()
  if (!kw) {
    if (route.name === 'search') router.push({ name: 'search' })
    return
  }
  saveHistory(kw)
  focused.value = false
  if (route.name !== 'search' || urlQuery.value !== kw) {
    router.push({ name: 'search', query: { q: kw } })
  }
}

function onClear() {
  keyword.value = ''
  activeIndex.value = -1
  suggest.value = { query: '', hotTopics: [], posts: [], topics: [], users: [] }
  if (route.name === 'search') router.push({ name: 'search' })
}

/** 选中一条建议：话题进话题页、笔记进详情、用户进主页、历史和其余按关键词搜 */
function pickRow(row: Row) {
  focused.value = false
  if (row.kind === 'post') {
    router.push(`/post/${row.id}`)
    return
  }
  if (row.kind === 'user') {
    router.push(`/profile/${row.id}`)
    return
  }
  if (row.kind === 'topic') {
    // 点话题直接进话题页，不跳搜索结果。
    // 用户点的是「这个话题」，不是「用这个词搜一遍」——
    // 跳搜索页会让他再多点一次才能看到同一批笔记
    router.push(topicPath(row.value))
    return
  }
  keyword.value = row.value
  saveHistory(row.value)
  router.push({ name: 'search', query: { q: row.value } })
}

/** 只有下拉开着时才拦方向键，否则要留给页面滚动 */
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    focused.value = false
    activeIndex.value = -1
    return
  }
  if (!panelVisible.value) return
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % rows.value.length
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    activeIndex.value = (activeIndex.value - 1 + rows.value.length) % rows.value.length
  } else if (e.key === 'Enter') {
    e.preventDefault()
    if (activeIndex.value >= 0 && rows.value[activeIndex.value]) {
      pickRow(rows.value[activeIndex.value])
    } else {
      onSearch()
    }
  }
}

function onHistoryRemove(value: string) {
  removeHistory(value)
  loadSuggest(keyword.value.trim())
}

function onHistoryClear() {
  clearHistory()
  loadSuggest(keyword.value.trim())
}

// 路由一变就收起面板，避免切页后下拉还挂在旧页面上
watch(
  () => route.fullPath,
  () => {
    focused.value = false
    activeIndex.value = -1
  }
)

// 组件卸载时清掉挂着的定时器
watch(
  () => wrapRef.value,
  () => {
    nextTick(() => {
      document.addEventListener('click', onOutsideClick)
    })
  },
  { immediate: true }
)

function onOutsideClick(e: MouseEvent) {
  if (wrapRef.value && !wrapRef.value.contains(e.target as Node)) {
    focused.value = false
    activeIndex.value = -1
  }
}
</script>

<template>
  <header class="top-bar">
    <!-- 搜索 + 建议下拉 -->
    <div ref="wrapRef" class="search-wrap" @keydown="onKeydown">
      <el-input
        v-model="keyword"
        class="search-input"
        placeholder="搜索你感兴趣的内容"
        :prefix-icon="Search"
        clearable
        @input="onInput"
        @focus="onFocus"
        @blur="onBlur"
        @keyup.enter="onSearch"
        @clear="onClear"
      />

      <!-- Transition 而不是纯 v-if：面板是「出现」和「消失」两件事，
           离开用更快的曲线（快进快出），不然收起时会有一段拖沓的尾巴 -->
      <Transition name="panel">
        <div v-if="panelVisible" class="suggest-panel">
          <template v-for="g in groups" :key="g.kind">
            <div class="group-title">{{ g.title }}</div>
            <button
              v-for="row in g.items"
              :key="`${g.kind}-${'id' in row ? row.id : row.value}`"
              type="button"
              class="suggest-row"
              :class="{ active: isRowActive(row) }"
              @mousedown.prevent="pickRow(row)"
            >
              <!-- 笔记：封面缩略图 -->
              <img
                v-if="row.kind === 'post'"
                class="row-cover"
                :src="row.cover || ''"
                alt=""
                @error="($event.target as HTMLImageElement).style.visibility = 'hidden'"
              />
              <!-- 用户：头像 -->
              <el-avatar
                v-else-if="row.kind === 'user'"
                class="row-avatar"
                :size="24"
                :src="row.avatar || undefined"
                alt=""
              >
                {{ row.value.slice(0, 1) }}
              </el-avatar>
              <el-icon v-else class="row-icon">
                <component :is="row.kind === 'history' ? Clock : PriceTag" />
              </el-icon>

              <span class="row-text">{{ row.value }}</span>

              <span v-if="row.kind === 'topic' && row.count" class="row-count">
                {{ row.count }} 篇
              </span>
              <el-button
                v-else-if="row.kind === 'history'"
                link
                class="row-del"
                @click.stop="onHistoryRemove(row.value)"
              >
                <el-icon><component :is="Delete" /></el-icon>
              </el-button>
            </button>
          </template>

          <!-- 只有一个清空按钮时挂在面板底部 -->
          <div v-if="history.length && !keyword.trim()" class="panel-footer">
            <el-button link size="small" @click="onHistoryClear">
              <el-icon><component :is="Delete" /></el-icon> 清空搜索历史
            </el-button>
            <span class="panel-hint">
              <el-icon><component :is="TrendCharts" /></el-icon> ↑↓ 选择 · Enter 打开 · Esc 关闭
            </span>
          </div>
        </div>
      </Transition>
    </div>

    <!-- 顶栏动作区：只留站内 AI。
         发布/主题/消息/用户菜单全部去重到侧栏与设置页，见文件头注释。 -->
    <div class="bar-actions">
      <AiEntry />
    </div>
  </header>
</template>

<style scoped>
.top-bar {
  position: sticky;
  top: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 16px;
  height: var(--top-bar-height);
  padding: 0 24px;
  background: var(--background);
  border-bottom: 1px solid var(--border);
}

/* ===== 搜索 ===== */
.search-wrap {
  position: relative;
  flex: 0 1 480px;
}

.search-input {
  width: 100%;
}

.suggest-panel {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  max-height: 420px;
  overflow-y: auto;
  padding: 6px;
  background: var(--background);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  box-shadow: 0 8px 28px rgb(0 0 0 / 28%);
}

/* 进场慢收、离场快走：出现时给一段「展开」的阅读时间，
   消失时别让人等 —— 快进慢停用在离场会显得拖沓 */
.panel-enter-active {
  transition:
    opacity var(--dur-standard) var(--ease-out-expo),
    transform var(--dur-standard) var(--ease-out-expo);
}

.panel-leave-active {
  transition:
    opacity var(--dur-fast) var(--ease-in-out-quart),
    transform var(--dur-fast) var(--ease-in-out-quart);
}

.panel-enter-from,
.panel-leave-to {
  opacity: 0;
  transform: translateY(-6px) scale(0.98);
}

.group-title {
  padding: 8px 10px 4px;
  font-size: var(--fs-xs);
  font-weight: 600;
  color: var(--muted-foreground);
  letter-spacing: 0.02em;
}

.suggest-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--foreground);
  font-size: var(--fs-base);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.suggest-row:hover,
.suggest-row.active {
  background: var(--muted);
}

.row-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-icon {
  flex-shrink: 0;
  font-size: var(--fs-md);
  color: var(--muted-foreground);
}

.row-cover,
.row-avatar {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-sm);
  object-fit: cover;
  background: var(--muted);
}

.row-avatar {
  border-radius: var(--radius-full);
}

.row-count {
  flex-shrink: 0;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
}

.row-del {
  flex-shrink: 0;
  opacity: 0;
}

.suggest-row:hover .row-del {
  opacity: 1;
}

.panel-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 4px;
  padding: 8px 10px 4px;
  border-top: 1px solid var(--border);
}

.panel-hint {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
}

/* ===== 右侧动作区 ===== */
.bar-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 10px;
}

/*
 * 窄屏：搜索框撑满，AI 入口收在右侧。
 * ⚠️ 不要在这里改 height：--top-bar-height 还被详情页 / 会话页 /
 *    收藏页拿去算 sticky 偏移和高度，只改组件高度会让它们全部错位。
 */
@media (max-width: 768px) {
  .top-bar {
    padding: 0 12px;
    gap: 8px;
  }

  .search-wrap {
    flex: 1 1 auto;
    min-width: 0;
  }
}
</style>
