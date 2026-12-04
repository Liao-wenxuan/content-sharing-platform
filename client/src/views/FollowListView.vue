<script setup lang="ts">
/**
 * 粉丝 / 关注列表
 *
 * 一个页面两个 Tab（query.tab 切换），因为两个列表的 UI 完全一样，
 * 拆成两个页面会多出一份几乎逐字重复的模板。
 *
 * 为什么 Tab 放 query 而不是组件局部 state：
 * 用户从主页点「粉丝」进来、点「关注」再切回来时，Tab 和滚动位置
 * 都得保持；放进 query 还能直接分享链接（「他有多少粉丝」是会被问的问题）。
 *
 * 列表每一行自带 isFollowing / isFollowedBy / followerCount / bio / followedAt，
 * 后端一次给全，所以行内关注、互关标签、回关决策都不发额外请求。
 *
 * 搜索和筛选是**本地**的：粉丝/关注规模通常几十到几百，分页加载到手的数据
 * 直接过滤就够，没必要为「筛选互关」再加一个后端参数 + 一套分页状态。
 * 代价是没加载的分页筛不到 —— 列表底部的「加载更多」会把它们带进来。
 */
import { ref, computed, watch, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { followsApi, type FollowUser } from '@/api/follows'
import { useAuthStore } from '@/stores/auth'
import { useToastStore } from '@/stores/toast'
import { useLoginHint } from '@/utils/login-hint'
import { formatRelative } from '@/utils/format'
import EmptyState from '@/components/EmptyState.vue'

type TabKey = 'followers' | 'following'
/** all=全部，mutual=互相关注，pending=关注了 TA 但 TA 没回关（仅粉丝页有用） */
type FilterKey = 'all' | 'mutual' | 'pending'

const route = useRoute()
const auth = useAuthStore()
const toast = useToastStore()
const { promptLogin } = useLoginHint()

const targetId = computed<number | null>(() => {
  const num = Number(route.params.id)
  return Number.isInteger(num) && num > 0 ? num : null
})

const isOwner = computed(() => auth.user?.id === targetId.value)

const activeTab = computed<TabKey>(() =>
  route.query.tab === 'following' ? 'following' : 'followers'
)

const list = ref<FollowUser[]>([])
const total = ref(0)
const page = ref(1)
const hasMore = ref(false)
const loading = ref(false)
const errorMsg = ref('')
/** 正在提交的行 id，防止同一行连点 */
const busyId = ref<number | null>(null)

const PAGE_SIZE = 20

// ===== 搜索 / 筛选 / 批量选择 =====
const keyword = ref('')
const filter = ref<FilterKey>('all')
/** 勾选要批量取关的 id。只在「我的关注」页出现，Set 便于就地增删 */
const selected = ref<Set<number>>(new Set())
const batching = ref(false)
/** 批量失败要留在页面上：toast 一闪而过，用户会以为「选了但没反应」 */
const batchError = ref('')

/** 搜索 + 筛选后的列表，模板只渲染这个 */
const visibleList = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return list.value.filter((u) => {
    if (q && !u.nickname.toLowerCase().includes(q) && !(u.bio || '').toLowerCase().includes(q)) {
      return false
    }
    if (filter.value === 'mutual' && !u.isFollowedBy) return false
    if (filter.value === 'pending' && !(u.isFollowedBy && !u.isFollowing)) return false
    return true
  })
})

/** 有搜索/筛选时，空态文案要说清是「筛不出来」而不是「一个人都没有」 */
const isFiltering = computed(() => !!keyword.value.trim() || filter.value !== 'all')

const emptyTitle = computed(() => {
  if (isFiltering.value) return '没有符合条件的人'
  return activeTab.value === 'followers'
    ? isOwner.value
      ? '还没有粉丝'
      : '还没有人关注 TA'
    : isOwner.value
      ? '还没有关注任何人'
      : 'TA 还没有关注任何人'
})

/** 批量操作只在「看自己的关注列表」时有意义 —— 粉丝列表取关会误伤别人 */
const canBatch = computed(() => isOwner.value && activeTab.value === 'following')

const allSelected = computed(
  () =>
    canBatch.value &&
    visibleList.value.length > 0 &&
    visibleList.value.every((u) => selected.value.has(u.id))
)

function toggleSelect(id: number) {
  if (!selected.value.has(id)) selected.value.add(id)
  else selected.value.delete(id)
  // Set 是引用类型，直接改不会被 Vue 察觉，换一个新 Set 触发响应式
  selected.value = new Set(selected.value)
}

function toggleSelectAll() {
  selected.value = allSelected.value ? new Set() : new Set(visibleList.value.map((u) => u.id))
}

async function batchUnfollow() {
  const ids = [...selected.value]
  if (!ids.length || batching.value) return
  if (!auth.isLoggedIn) {
    promptLogin('取关')
    return
  }
  batching.value = true
  batchError.value = ''
  try {
    const res = await followsApi.batchUnfollow(ids)
    list.value = list.value.filter((u) => !selected.value.has(u.id))
    total.value = Math.max(0, total.value - res.removed)
    selected.value = new Set()
    toast.show(`已取关 ${res.removed} 人`, 'success')
  } catch {
    batchError.value = '批量取关失败，请重试'
    toast.show(batchError.value, 'error')
  } finally {
    batching.value = false
  }
}

async function load(reset: boolean) {
  const id = targetId.value
  if (!id) {
    errorMsg.value = '用户 id 无效'
    return
  }

  if (reset) {
    page.value = 1
    list.value = []
    errorMsg.value = ''
    keyword.value = ''
    filter.value = 'all'
    selected.value = new Set()
  }
  loading.value = true

  try {
    const data =
      activeTab.value === 'followers'
        ? await followsApi.followers(id, { page: page.value, pageSize: PAGE_SIZE })
        : await followsApi.following(id, { page: page.value, pageSize: PAGE_SIZE })
    list.value = reset ? data.list : [...list.value, ...data.list]
    total.value = data.pagination.total
    hasMore.value = data.pagination.hasMore
  } catch (err: any) {
    errorMsg.value = err?.response?.data?.message || '加载失败'
  } finally {
    loading.value = false
  }
}

function loadMore() {
  if (loading.value || !hasMore.value) return
  page.value += 1
  void load(false)
}

/** 行内关注 / 取关：就地改这一行，成功后用服务端计数对齐顶部数字 */
async function toggleRow(user: FollowUser) {
  if (busyId.value !== null) return
  if (!auth.isLoggedIn) {
    // 这个页面是公开的，游客也会看到行内的关注按钮。
    // 只提示不跳转的话，游客站在别人的粉丝列表前无路可走 ——
    // 提示 + 送去登录页，登录完回到这一页。
    promptLogin('关注')
    return
  }

  busyId.value = user.id
  const next = !user.isFollowing
  // 乐观更新：互关标签跟着一起翻转，不用等服务端
  user.isFollowing = next
  if (!next) user.isFollowedBy = false
  try {
    const res = next ? await followsApi.follow(user.id) : await followsApi.unfollow(user.id)
    // 只在「我关注的人」列表里取关才会让列表变短
    if (activeTab.value === 'following' && !next) {
      list.value = list.value.filter((u) => u.id !== user.id)
      selected.value.delete(user.id)
      selected.value = new Set(selected.value)
      total.value = Math.max(0, total.value - 1)
    } else {
      total.value = res.followerCount
    }
  } catch {
    user.isFollowing = !next
    toast.show(next ? '关注失败' : '取消关注失败', 'error')
  } finally {
    busyId.value = null
  }
}

function avatarText(nickname: string): string {
  return nickname?.[0]?.toUpperCase() || '?'
}

onMounted(() => load(true))

// 切 Tab 或换用户：整页重载（搜索/筛选/勾选一并清空，见 load(reset)）
watch([activeTab, targetId], () => load(true))
</script>

<template>
  <div class="follow-list">
    <!-- 页头和消息 / 发布 / 收藏页同一套：标题+副标题在左，统计数字在右，
         纯文本不套白底卡。之前是「标题内联小数字 + 整行下边框」，
         和其余页面放一起看明显不是一种页面。 -->
    <div class="head">
      <div class="head-line">
        <div class="head-copy">
          <h1 class="title">{{ activeTab === 'followers' ? '粉丝' : '关注' }}</h1>
          <p class="subtitle">
            {{ activeTab === 'followers' ? '关注了这个账号的所有人' : '这个账号关注的所有人' }}
          </p>
        </div>
        <div class="head-stats" aria-label="关系概览">
          <span
            ><b>{{ total }}</b> {{ activeTab === 'followers' ? '位粉丝' : '位关注' }}</span
          >
        </div>
      </div>
    </div>

    <el-tabs :model-value="activeTab" class="tabs">
      <el-tab-pane label="粉丝" name="followers" />
      <el-tab-pane label="关注" name="following" />
    </el-tabs>

    <!-- 搜索框 + 筛选 chips：列表只有几行时也显示，避免筛选状态消失后无处取消 -->
    <div v-if="!errorMsg && list.length > 0" class="toolbar">
      <el-input
        v-model="keyword"
        class="search"
        size="small"
        clearable
        placeholder="搜昵称或简介"
      />
      <div class="filters">
        <button
          type="button"
          class="chip"
          :class="{ active: filter === 'all' }"
          @click="filter = 'all'"
        >
          全部
        </button>
        <button
          type="button"
          class="chip"
          :class="{ active: filter === 'mutual' }"
          @click="filter = 'mutual'"
        >
          互关
        </button>
        <button
          v-if="activeTab === 'followers'"
          type="button"
          class="chip"
          :class="{ active: filter === 'pending' }"
          @click="filter = 'pending'"
        >
          未回关
        </button>
      </div>
    </div>

    <EmptyState v-if="errorMsg" variant="error" :title="errorMsg" />

    <EmptyState v-else-if="loading && list.length === 0" variant="loading" title="加载中..." />

    <div v-else-if="list.length === 0" class="content-panel is-blank">
      <EmptyState variant="empty" :title="emptyTitle" />
    </div>

    <div v-else class="content-panel is-list">
      <!-- 批量操作条：只在我自己的关注列表出现。全选作用于「当前筛选结果」，
           不会因为搜索框里筛掉几个人就误伤看不见的行 -->
      <div v-if="canBatch" class="batch-bar">
        <label class="select-all">
          <input type="checkbox" :checked="allSelected" @change="toggleSelectAll" />
          <span>全选当前列表</span>
        </label>
        <span class="batch-count">已选 {{ selected.size }} 人</span>
        <el-button
          size="small"
          type="danger"
          plain
          :disabled="selected.size === 0"
          :loading="batching"
          @click="batchUnfollow"
        >
          批量取关
        </el-button>
      </div>
      <p v-if="batchError" class="batch-error">{{ batchError }}</p>

      <ul v-if="visibleList.length" class="rows">
        <li
          v-for="u in visibleList"
          :key="u.id"
          class="row"
          :class="{ 'is-selected': selected.has(u.id) }"
        >
          <label v-if="canBatch" class="row-check">
            <input type="checkbox" :checked="selected.has(u.id)" @change="toggleSelect(u.id)" />
          </label>

          <router-link :to="`/profile/${u.id}`" class="row-link">
            <el-avatar :size="44" :src="u.avatar || undefined" alt="">
              {{ avatarText(u.nickname) }}
            </el-avatar>
            <div class="row-info">
              <div class="row-name">
                {{ u.nickname }}
                <span v-if="u.isFollowedBy" class="mutual-tag">互相关注</span>
              </div>
              <p v-if="u.bio" class="row-bio">{{ u.bio }}</p>
              <div class="row-meta">
                {{ u.postCount }} 篇笔记 · {{ u.followerCount }} 粉丝 ·
                {{ formatRelative(u.followedAt) }}关注
              </div>
            </div>
          </router-link>

          <el-button
            v-if="u.id !== auth.user?.id"
            size="small"
            round
            :type="u.isFollowing ? 'default' : 'primary'"
            :plain="!u.isFollowing"
            :loading="busyId === u.id"
            @click="toggleRow(u)"
          >
            {{ u.isFollowing ? '已关注' : '关注' }}
          </el-button>
        </li>
      </ul>

      <EmptyState v-else variant="empty" :title="emptyTitle" />

      <div v-if="hasMore && !isFiltering" class="more">
        <el-button :loading="loading" @click="loadMore">加载更多</el-button>
      </div>
      <p v-else-if="hasMore && isFiltering" class="more-hint">
        当前只搜索了已加载的 {{ list.length }} 人
      </p>
    </div>
  </div>
</template>

<style scoped>
/* 2026-12-04：铺满可用宽度，和消息 / 发布 / 收藏 / 设置页对齐。
   之前是 max-width:1080px + margin auto，整页挤在中间一条，
   从侧栏切过来时明显能看出「这一页不一样」。
   App.vue 的 .content 已有 24px 顶部留白，这里只留底部，
   否则标题比其它页低一截（收藏页踩过同样的坑）。 */
.follow-list {
  width: 100%;
  padding-bottom: 48px;
}

/* 页头：和消息 / 发布 / 收藏同一套 —— 标题+副标题在左，统计在右，
   纯文本大数字不套白底卡。不加下边框：Tab 自带的 nav 线就是收口，
   再叠一条会变成两条平行线（消息页注释里记着这个教训）。 */
.head {
  margin-bottom: 20px;
}

.head-line {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
}

.head-copy {
  min-width: 0;
}

.title {
  margin: 0;
  font-size: var(--fs-display);
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--foreground);
}

.head-stats {
  display: flex;
  gap: 18px;
  flex-wrap: wrap;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
  white-space: nowrap;
}

.head-stats b {
  margin-right: 3px;
  font-size: var(--fs-md);
  font-weight: 700;
  color: var(--foreground);
  font-variant-numeric: tabular-nums;
}

.subtitle {
  margin: 6px 0 0;
  font-size: var(--fs-base);
  color: var(--muted-foreground);
}

.tabs {
  margin-bottom: 14px;
}

/* ===== 搜索 + 筛选 ===== */
.toolbar {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 14px;
}

.search {
  flex: 0 1 260px;
}

.filters {
  display: flex;
  align-items: center;
  gap: 6px;
}

/*
 * 筛选 chip 自己写而不是 el-radio-group：
 * 三个纯文字按钮用 Element 的 radio 会带一圈没必要的边框和选中圆点，
 * 这里要的是「轻巧的一行标签」。
 */
.chip {
  padding: 5px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--muted-foreground);
  font-size: var(--fs-xs);
  font-family: inherit;
  cursor: pointer;
  transition:
    background var(--dur-fast) var(--ease-out-expo),
    color var(--dur-fast) var(--ease-out-expo);
}

.chip:hover {
  background: var(--muted);
  color: var(--foreground);
}

.chip.active {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-foreground, #fff);
}

/* ===== 批量取关条 ===== */
.batch-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  margin-bottom: 6px;
  border-radius: var(--radius-md);
  background: var(--muted);
}

.select-all,
.row-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
}

.select-all input,
.row-check input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
  cursor: pointer;
}

.batch-count {
  margin-left: auto;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
  font-variant-numeric: tabular-nums;
}

.batch-error {
  margin: 6px 12px 0;
  font-size: var(--fs-xs);
  color: var(--danger, #f56c6c);
}

/*
 * 列表收进有边界的面板：只有 1 位粉丝时不会变成「一条横线 + 整页纯黑」。
 * 行改成卡片式节奏（内边距 + hover 底色），信息密度更稳。
 */
.content-panel {
  padding: 8px 16px 14px;
  background: color-mix(in srgb, var(--surface-1) 55%, transparent);
  border: 1px solid var(--border-soft);
  border-radius: var(--radius-lg);
}

/*
 * 只有空态才需要固定高度让插图居中；有内容时容器随行数自适应。
 * 之前 min-height 挂在通用 .content-panel 上，1 个关注时下方空 300px，
 * 像一个没装满的柜子 —— 评审指出的「未完成感」就来自这里。
 */
.content-panel.is-blank {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 380px;
}

.rows {
  list-style: none;
  margin: 0;
  padding: 0;
}

.row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 12px;
  border-bottom: 1px solid var(--border-soft);
  border-radius: var(--radius-md);
  /* 用户列表是「行」不是陈列卡：只统一 hover 面到新变量族，不套完整卡面 */
  transition: background var(--dur-fast) var(--ease-out-expo);
}

.row:hover {
  background: var(--card-face-hover);
}

.row.is-selected {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.row:last-child {
  border-bottom: none;
}

.row-link {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
  text-decoration: none;
  color: inherit;
}

.row-info {
  min-width: 0;
}

.row-name {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--fs-md);
  color: var(--foreground);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 互关标签：只有双方都关注才出现，用描边而不是实心底，避免抢昵称的视线 */
.mutual-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-full);
  color: var(--accent);
  font-size: var(--fs-2xs);
  font-weight: 500;
}

/* 简介：一句话说清「这人是谁」，是回关决策最有用的信息 */
.row-bio {
  margin: 3px 0 0;
  font-size: var(--fs-xs);
  color: var(--foreground);
  opacity: 0.78;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-meta {
  margin-top: 2px;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
  font-variant-numeric: tabular-nums;
}

.more {
  display: flex;
  justify-content: center;
  padding: 18px 0 4px;
  border-top: 1px solid var(--border-soft);
}

.more-hint {
  margin: 0;
  padding: 14px 0 4px;
  text-align: center;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
}

/* 窄屏标题和统计并排会挤成一团，和收藏页同断点改成纵向 */
@media (max-width: 860px) {
  .head-line {
    flex-direction: column;
    align-items: flex-start;
    gap: 12px;
  }

  .head-stats {
    align-self: stretch;
  }
}

@media (max-width: 640px) {
  .content-panel {
    padding: 6px 8px 10px;
  }

  .row {
    padding: 12px 8px;
  }

  .toolbar {
    flex-wrap: wrap;
    gap: 8px;
  }

  .search {
    flex-basis: 100%;
  }

  .batch-bar {
    flex-wrap: wrap;
  }
}
</style>
