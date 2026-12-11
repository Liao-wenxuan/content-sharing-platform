import { computed, ref } from 'vue'
import { ElMessage } from '@/utils/element'
import { feedApi, type FeedbackAction, type FeedItem, type FeedResponse } from '@/api/feed'
import type { Post } from '@/api/posts'

declare global {
  interface Window {
    /** index.html 在 HTML 解析阶段发出的首屏预取，参数自带描述以免两边常量漂移 */
    __sgFeedPrefetch?: {
      category: string
      limit: number
      cursor: number
      promise: Promise<unknown>
    }
  }
}

/**
 * 认领 HTML 阶段预取的那一份首页数据（一次性）。
 *
 * 按**参数**比对而不是共用一个魔法 key：预取脚本把请求长什么样一起挂在
 * window 上，将来改了频道/条数，这边会自动认不出来并退回正常请求，
 * 不会出现「一边改了参数，另一边还在吃旧快照」。
 *
 * delete 是刻意的：预取只对首次首屏有效，之后的刷新 / 换一批 / 切分类
 * 都该走正常请求，不能反复吃同一份可能已经过期的结果。
 */
function takePrefetch(categoryName: string, reset: boolean): Promise<unknown> | null {
  if (!reset || typeof window === 'undefined') return null
  const entry = window.__sgFeedPrefetch
  if (!entry || entry.category !== categoryName || entry.limit !== 30 || entry.cursor !== 0) {
    return null
  }
  delete window.__sgFeedPrefetch
  return entry.promise
}

/**
 * 推荐流的会话状态
 *
 * 为什么不做成 store：推荐会话是「一次连续下滑」的产物，
 * 跨页面保留它反而会让用户切到别的页面再回来，看到的还是几分钟前的排序。
 * 组件一挂载就是新会话，符合直觉。
 *
 * 真正的难点不在状态，在于**翻页**。这里刻意不用 page/pageSize：
 * 服务端已经冻结了排序，游标只要记住「读到第几个」，
 * 客户端就永远拿不到重复的内容 —— 用 offset 的话，
 * 服务端每返回一次新数据，之前累积的 items 就要整体重排。
 */
export function useFeed(category: () => string) {
  const items = ref<FeedItem[]>([])
  const sessionId = ref<string | null>(null)
  const nextCursor = ref<number | null>(null)
  const hasMore = ref(false)
  const loading = ref(false)
  const loadingMore = ref(false)
  const errorMsg = ref('')

  /** 推荐分降序 —— 这就是「推荐」的含义，也是最容易断的一条 */
  const posts = computed<Post[]>(() => items.value.map((i) => i.post))

  /** postId → 推荐理由，传给卡片组件显示 */
  const reasons = computed<Record<number, string>>(() => {
    const map: Record<number, string> = {}
    for (const item of items.value) {
      if (item.reason) map[item.post.id] = item.reason
    }
    return map
  })

  async function fetchPage(reset: boolean) {
    // 2026-12-11：reset 不再立刻清空 items。
    // 原来这里先 items.value = []，触发骨架屏 → 数据回来再铺满，
    // 用户切频道时看到的是「旧内容消失 → 空白 → 新内容」三段式，主观上就是卡顿。
    // 改成保留旧列表直到新数据到达：切频道时旧卡片稳定留在原位，
    // 新数据一到整体替换，视觉上是一次交叉而非闪烁。
    // 首次加载时 items 本来就是空的，骨架屏照常显示 —— 不受影响。
    if (reset) {
      sessionId.value = null
      nextCursor.value = null
    }
    loading.value = reset
    loadingMore.value = !reset
    errorMsg.value = ''

    try {
      // 预取失败（网络/500/解析异常）时 boot 脚本会 resolve null，
      // 这里就安静地退回正常请求 —— 不能让「优化」变成一个新的失败路径。
      const prefetch = takePrefetch(category(), reset)
      const prefetched = prefetch ? ((await prefetch) as FeedResponse | null) : null
      const data: FeedResponse =
        prefetched ??
        (await feedApi.get({
          category: category(),
          limit: 30,
          sessionId: sessionId.value,
          cursor: reset ? 0 : nextCursor.value
        }))
      // reset 用新数据整体替换（不清旧列表等我方数据到齐）；
      // loadMore 才走追加 + 去重。两条路分开，避免把「换频道」误当成分页。
      if (reset) {
        items.value = data.items
      } else {
        const known = new Set(items.value.map((i) => i.post.id))
        const fresh = data.items.filter((i) => !known.has(i.post.id))
        items.value = [...items.value, ...fresh]
      }

      sessionId.value = data.sessionId
      nextCursor.value = data.nextCursor
      hasMore.value = data.hasMore
    } catch (err: any) {
      errorMsg.value = err?.response?.data?.message || '推荐流加载失败'
    } finally {
      loading.value = false
      loadingMore.value = false
    }
  }

  const reload = () => fetchPage(true)

  async function loadMore() {
    if (loadingMore.value || !hasMore.value || nextCursor.value === null) return
    await fetchPage(false)
  }

  /**
   * 「换一批」：丢掉当前会话重新排一次。
   *
   * 必须新建会话而不是重新拉第一页 —— 同一个 sessionId 再取一遍
   * 拿到的是同一份快照，页面看起来毫无变化。
   */
  const reshuffle = () => fetchPage(true)

  /**
   * 不感兴趣。
   *
   * 先本地移除再发请求：屏蔽是**立刻可感知**的操作，
   * 等网络往返回来再消失，用户会觉得没点上，很可能再点一次。
   * 请求失败再回滚 —— 宁可让它晚点回来，也不能让一次失败悄悄吞掉用户的选择。
   */
  async function dismiss(postId: number, action: FeedbackAction = 'not_interested') {
    const index = items.value.findIndex((i) => i.post.id === postId)
    if (index === -1) return
    const removed = items.value[index]
    items.value = items.value.filter((i) => i.post.id !== postId)

    try {
      await feedApi.feedback(postId, action)
      ElMessage.success(action === 'not_author' ? '以后不给你推荐这位作者' : '已减少这类内容推荐')
    } catch {
      items.value.splice(index, 0, removed)
      ElMessage.error('操作失败，请重试')
    }
  }

  return {
    posts,
    items,
    reasons,
    loading,
    loadingMore,
    errorMsg,
    hasMore,
    reload,
    loadMore,
    reshuffle,
    dismiss
  }
}
