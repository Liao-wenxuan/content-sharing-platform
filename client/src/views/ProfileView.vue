<script setup lang="ts">
/**
 * 个人主页（桌面端）
 *
 * 布局改造：
 * - 移动端顶部条里的「☰ 打开侧边栏」按钮已删除（桌面端侧栏常驻）
 * - 顶栏 / 关注按钮 → ElButton；编辑弹窗 → ElDialog + ElForm
 * - 笔记 / 评论 / 收藏 / 赞过 → ElTabs；公开 / 私密 / 合集 → ElRadioGroup
 * - 右侧新增「你可能感兴趣的人」栏，利用桌面端的横向空间
 * - 关注按钮 / 粉丝数 / 推荐关注全部接真接口（此前是本地 ref + 写死 mock）
 */
import { ref, onMounted, onBeforeUnmount, watch, computed, nextTick } from 'vue'
import { GAP, computeColCount, distributeToColumns } from '@/utils/masonry'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from '@/utils/element'
import {
  Star,
  ChatDotRound,
  Edit,
  Plus,
  Camera,
  Loading,
  User,
  ArrowRight,
  ArrowLeft
} from '@element-plus/icons-vue'
import { useAuthStore } from '@/stores/auth'
import { authApi } from '@/api/auth'
import { postsApi, type Post, type LikedPost } from '@/api/posts'
import { followsApi, type FollowSuggestion } from '@/api/follows'
import {
  favoritesApi,
  type FavoriteFolder,
  type FavoritedPost,
  type FolderFilter
} from '@/api/favorites'
import { commentsApi, type MyCommentItem } from '@/api/comments'
import { useFollow } from '@/composables/useFollow'
import { useChatEntry } from '@/composables/useChatEntry'
import { useImageField } from '@/composables/useImageField'
import { NICKNAME_MAX_LENGTH, AVATAR_MAX_EDGE, COVER_MAX_EDGE, IMAGE_QUALITY } from '@/constants'
import { isValidImageUrl } from '@/utils/image'
import { useRelativeTime } from '@/composables/useRelativeTime'
import EmptyState from '@/components/EmptyState.vue'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const { formatTime } = useRelativeTime()

const profileUser = ref<{
  id: number
  nickname: string
  avatar: string | null
  cover: string | null
  bio?: string
} | null>(null)
const posts = ref<Post[]>([])
const loading = ref(false)
const errorMsg = ref('')
const total = ref(0)

// ===== TAB：笔记 / 评论 / 收藏 / 赞过 =====
type TabKey = 'posts' | 'comments' | 'favorites' | 'likes'
const activeTab = ref<TabKey>('posts')

const tabs: { key: TabKey; label: string }[] = [
  { key: 'posts', label: '笔记' },
  { key: 'comments', label: '评论' },
  { key: 'favorites', label: '收藏' },
  { key: 'likes', label: '赞过' }
]

// ===== 子筛选：公开 / 私密 =====
// 「合集」这一档摘掉了：它一直是个点了只会显示「即将上线」的按钮。
// 按项目自己的判据 —— 会被人点到的占位比没有更糟 —— 在真做出来之前不该摆在这儿。
// 私密是真的了：posts.visibility 落库，服务端强制过滤，非本人查直接 403。
type Scope = 'public' | 'private'
const activeScope = ref<Scope>('public')

/** 只有本人有「私密」这一栏 —— 别人的私密笔记连入口都不该出现 */
const scopes = computed<{ key: Scope; label: string }[]>(() =>
  isOwner.value
    ? [
        { key: 'public', label: '公开' },
        { key: 'private', label: '私密' }
      ]
    : [{ key: 'public', label: '公开' }]
)

// ===== 收藏 tab =====
// 收藏是私密内容：接口只给本人看，所以别人主页这一栏只显示「私密」占位，
// 不能给一个空列表 —— 那会让人以为对方一条收藏都没有。
const favPosts = ref<FavoritedPost[]>([])
const favFolders = ref<FavoriteFolder[]>([])
const favFilter = ref<FolderFilter>('all')
const favTotal = ref(0)
const favLoading = ref(false)
/** 已经取过一次，才让 tab 标题显示数字，避免未加载时闪一个 0 */
const favLoaded = ref(false)

async function loadFavorites() {
  if (!isOwner.value) return
  favLoading.value = true
  try {
    // 夹列表和收藏列表一起拉：收藏数随时会变（刚收藏 / 刚移走），
    // 少一次往返换来计数永远新鲜，比省一个请求划算
    const [foldersRes, page] = await Promise.all([
      favoritesApi.folders(),
      favoritesApi.list({ folderId: favFilter.value, pageSize: 50 })
    ])
    favFolders.value = foldersRes.list
    favPosts.value = page.list
    favTotal.value = page.pagination.total
    favLoaded.value = true
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || '加载收藏失败')
  } finally {
    favLoading.value = false
  }
}

// ===== 赞过 tab =====
// 点赞是私下动作：接口只对本人开放，别人主页这一栏显示「私密」占位
const likedPosts = ref<LikedPost[]>([])
const likedTotal = ref(0)
const likedLoading = ref(false)
const likedLoaded = ref(false)

async function loadLiked() {
  if (!isOwner.value || likedLoading.value) return
  likedLoading.value = true
  try {
    const res = await postsApi.getMyLikes({ pageSize: 50 })
    likedPosts.value = res.list
    likedTotal.value = res.pagination.total
    likedLoaded.value = true
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || '加载赞过的笔记失败')
  } finally {
    likedLoading.value = false
  }
}

// ===== 评论 tab =====
// 每条评论带它所在的笔记摘要：用户来这里是想「找回我说过的话」，
// 只给一句评论正文点不回原帖，这个列表就一文不值
const myComments = ref<MyCommentItem[]>([])
const myCommentsTotal = ref(0)
const commentsLoading = ref(false)
const commentsLoaded = ref(false)

async function loadMyComments() {
  if (!isOwner.value || commentsLoading.value) return
  commentsLoading.value = true
  try {
    const res = await commentsApi.listMine({ pageSize: 50 })
    myComments.value = res.list
    myCommentsTotal.value = res.pagination.total
    commentsLoaded.value = true
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || '加载评论失败')
  } finally {
    commentsLoading.value = false
  }
}

// ===== 编辑 dialog =====
const showEditModal = ref(false)
const editNickname = ref('')
const editAvatar = ref('')
const editCover = ref('')
const editBio = ref('')
/** 与后端 users.ts 的 BIO_MAX_LENGTH 保持一致，前后端同时拦 */
const BIO_MAX_LENGTH = 100
const editSubmitting = ref(false)
const editError = ref('')

/**
 * 头像和封面的上传流程，各一份。
 *
 * 之前这两个字段只能填图片链接 —— 用户得自己找图床、
 * 传上去、再把链接贴回来。发布笔记那条路已经有上传 + 压缩了，
 * 这里没接上，等于同一个项目里两套做法。
 *
 * 压缩参数按用途分：头像显示 72px、封面是 1080px 宽的横条，
 * 用同一个上限要么头像太大，要么封面不够清晰。
 */
const avatarField = useImageField({
  maxEdge: AVATAR_MAX_EDGE,
  quality: 0.85,
  label: '头像'
})
const coverField = useImageField({
  maxEdge: COVER_MAX_EDGE,
  quality: IMAGE_QUALITY,
  label: '封面'
})

// 模板里要用到的是 ref 本身，顶层 ref 在模板里会自动 unwrap ——
// 藏在对象属性里的 ref 不会（avatarField.uploading 会是 Ref 对象而不是布尔值）
const { uploading: avatarUploading, progress: avatarProgress, error: avatarError } = avatarField
const { uploading: coverUploading, progress: coverProgress, error: coverError } = coverField

/** 链接填得对不对（空串 = 不设，合法） */
const avatarUrlValid = computed(() => isValidImageUrl(editAvatar.value))
const coverUrlValid = computed(() => isValidImageUrl(editCover.value))

const targetId = computed<number | null>(() => {
  const id = route.params.id
  if (id === 'me') {
    return auth.user?.id ?? null
  }
  const num = Number(id)
  return isNaN(num) || num <= 0 ? null : num
})

const isOwner = computed(
  () => auth.user !== null && profileUser.value !== null && auth.user.id === profileUser.value.id
)

// ===== 关注关系（真数据）=====
// 状态和副作用全在 useFollow 里：乐观更新 → 服务端权威计数回填 → 失败回滚
const {
  isFollowing,
  isFollowedBy,
  followerCount,
  followingCount,
  loading: followLoading,
  load: loadRelation,
  toggle: toggleFollowRaw
} = useFollow(targetId)

/**
 * 「给这个人发消息」的完整流程：门槛 → 确认 → 关注 → 直接开聊。
 *
 * 关注和私信的顺序由这里决定 —— 用户点的是「发消息」，
 * 就该一步到位，而不是被要求先去做另一件事再回来。
 */
const { start: startChat } = useChatEntry({
  peerId: targetId,
  nickname: computed(() => profileUser.value?.nickname ?? null),
  follow: () => toggleFollowRaw()
})

/** 本人主页不显示关注按钮，所以「互相关注」标签只在他人主页有意义 */
const showMutual = computed(() => !isOwner.value && isFollowing.value && isFollowedBy.value)

/** 获赞与收藏：目前只累计获赞，收藏数等收藏模块落地后并进来 */
const likeCountTotal = computed(() => posts.value.reduce((sum, p) => sum + (p.likeCount ?? 0), 0))

/**
 * 个性徽章：全部从真实数据算，有门槛才亮 —— 人人都有就等于没有。
 * 数据不够就一个都不显示，绝不为了「丰富」去造假的身份标签。
 */
const badges = computed(() => {
  const n = posts.value.length
  const likes = likeCountTotal.value
  const fans = followerCount.value
  const out: { label: string; icon: string }[] = []
  if (n >= 10) out.push({ label: '创作达人', icon: '✦' })
  if (likes >= 100) out.push({ label: '高赞作者', icon: '♥' })
  if (fans >= 5) out.push({ label: '人气用户', icon: '✧' })
  if (n === 0) out.push({ label: '新来的', icon: '○' })
  return out
})

async function toggleFollow() {
  const changed = await toggleFollowRaw()
  // 推荐卡是页面加载时拿的快照：刚关注上的人还留在里面会显得很蠢，
  // 直接从卡片里摘掉，跟推荐卡上的「关注」按钮走同一套处理
  if (changed && targetId.value) {
    suggested.value = suggested.value.filter((u) => u.id !== targetId.value)
  }
}

// ===== 你可能感兴趣的人（真数据，替换掉原来的写死 mock）=====
const suggested = ref<FollowSuggestion[]>([])
/** 已经推给用户看过的人，换一批时要排除掉 */
const seenSuggestionIds = ref<number[]>([])
const loadingSuggestions = ref(false)
const suggestBusy = ref<number | null>(null)

async function loadSuggestions(exclude: number[] = []) {
  if (!auth.isLoggedIn) return
  loadingSuggestions.value = true
  try {
    const { list } = await followsApi.suggestions(3, exclude)
    // 排除后一个人都不剩（关注的人已经比候选还多）→ 整块收起来，
    // 留一个空卡片只会让人以为是加载失败
    if (list.length === 0) {
      suggested.value = []
      return
    }
    suggested.value = list
    seenSuggestionIds.value = [...new Set([...exclude, ...list.map((u) => u.id)])]
  } catch {
    // 拉不到就整块不显示，空着比报错体面
    suggested.value = []
  } finally {
    loadingSuggestions.value = false
  }
}

/** 换一批：把看过的 id 传给后端排除掉 */
function refreshSuggestions() {
  loadSuggestions(seenSuggestionIds.value)
}

/** 从推荐卡直接关注：只翻这一行的按钮，不动主页顶部的大按钮（那是另一个人的） */
async function followSuggested(userId: number) {
  if (suggestBusy.value !== null) return
  suggestBusy.value = userId
  try {
    await followsApi.follow(userId)
    // 关注过的人不再出现在推荐里，直接从卡片上摘掉
    suggested.value = suggested.value.filter((u) => u.id !== userId)
  } catch {
    ElMessage.error('关注失败')
  } finally {
    suggestBusy.value = null
  }
}

function goFollowList(tab: 'followers' | 'following') {
  const id = profileUser.value?.id
  if (!id) return
  router.push({ name: 'follow-list', params: { id: String(id) }, query: { tab } })
}

/**
 * 别人的主页是「路过」的页面：从搜索、笔记详情、关注列表点进来，
 * 却没有返回入口，手机上只能靠浏览器的返回键（几乎没人发现）。
 *
 * 优先 back 回到真正的来处（搜索结果 / 详情页 / 列表），而不是一律 push('/')——
 * 那会把人丢回首页，刚才在找谁全忘了。
 * 直接拿链接打开（没有历史栈）时 back 会跳出站点，所以兜底回首页。
 * 与 LoginView / NotFoundView 的 goBack 同一套判断。
 */
function goBack() {
  if (window.history.length > 1) router.back()
  else router.push('/')
}

/**
 * 去和这个人私聊。
 *
 * 门槛是「先关注才能发起」，但这里**不把人赶回「关注」按钮** ——
 * 那样等于让用户自己拼两步（先关注、再回来找发消息），
 * 而他的意图明明是「给这个人发消息」。
 *
 * 完整流程在 useChatEntry 里（未关注 → 确认 → 关注 → 直接开聊），
 * 抽成 composable 是为了能脱离组件测。
 */
function goChat() {
  void startChat()
}
// ===== 小红书号 =====
const xhsIdCopyState = ref<'idle' | 'copied'>('idle')

async function copyXhsId() {
  const id = profileUser.value?.id
  if (!id) return
  try {
    await navigator.clipboard.writeText(String(id))
    xhsIdCopyState.value = 'copied'
    setTimeout(() => (xhsIdCopyState.value = 'idle'), 1500)
  } catch {
    /* 剪贴板不可用（http / 权限）静默 */
  }
}

// ===== 未登录占位态 =====
// 路由层已放行 /profile/me，未登录时不再跳转登录页，
// 而是展示「登录后查看我的主页」占位 + 登录入口。
const notLoggedIn = computed(
  () => route.params.id === 'me' && !auth.isLoggedIn && targetId.value === null
)

function goLogin() {
  router.push({ path: '/login', query: { redirect: route.fullPath } })
}

// ===== 加载 =====
async function loadProfile() {
  const id = targetId.value
  if (id === null) {
    // 未登录访问「我」→ 走占位态，不报错也不跳登录
    if (route.params.id === 'me' && !auth.isLoggedIn) {
      loading.value = false
      errorMsg.value = ''
      profileUser.value = null
      posts.value = []
      return
    }
    errorMsg.value = '用户 id 无效'
    return
  }

  loading.value = true
  errorMsg.value = ''
  posts.value = []
  profileUser.value = null
  activeTab.value = 'posts'
  activeScope.value = 'public'

  try {
    const data =
      id === auth.user?.id ? await postsApi.getMyPosts() : await postsApi.getUserPosts(id)
    profileUser.value = data.user
    posts.value = data.list
    total.value = data.total
  } catch (err: any) {
    if (err?.response?.status === 404) {
      errorMsg.value = '用户不存在'
    } else {
      errorMsg.value = err?.response?.data?.message || '加载失败'
    }
  } finally {
    loading.value = false
  }

  // 关注关系单独拉：即使帖子接口挂了，主页的关注按钮也应该显示正确状态
  await loadRelation()
}

// ===== 编辑 dialog =====
function openEdit() {
  if (!profileUser.value) return
  editNickname.value = profileUser.value.nickname
  editAvatar.value = profileUser.value.avatar || ''
  editCover.value = profileUser.value.cover || ''
  editBio.value = profileUser.value.bio || ''
  editError.value = ''
  avatarField.reset()
  coverField.reset()
  showEditModal.value = true
}

function closeEdit() {
  showEditModal.value = false
  editSubmitting.value = false
  editError.value = ''
}

/**
 * 选好一张图 → 压缩 → 上传 → 回填链接。
 *
 * **回填而不是「传完直接存」是有意的**：用户看得见填进去的是什么，
 * 也能在保存前改成别的。悄悄替他决定用哪张图，比让他看一眼更糟。
 */
async function onAvatarChange(uploadFile: { raw?: File }) {
  const file = uploadFile?.raw
  if (!file) return
  const url = await avatarField.upload(file)
  if (url) editAvatar.value = url
}

async function onCoverChange(uploadFile: { raw?: File }) {
  const file = uploadFile?.raw
  if (!file) return
  const url = await coverField.upload(file)
  if (url) editCover.value = url
}

async function submitEdit() {
  const nickname = editNickname.value.trim()
  if (!nickname) {
    editError.value = '昵称不能为空'
    return
  }
  if (nickname.length > NICKNAME_MAX_LENGTH) {
    editError.value = `昵称不能超过 ${NICKNAME_MAX_LENGTH} 字`
    return
  }

  // 链接格式不对就别提交 —— 服务端只查长度（≤1000），
  // 存进去之后主页上就是一张裂图，用户还以为功能坏了。
  if (!avatarUrlValid.value) {
    editError.value = '头像链接格式不对，需要 http(s) 开头的图片地址'
    return
  }
  if (!coverUrlValid.value) {
    editError.value = '封面链接格式不对，需要 http(s) 开头的图片地址'
    return
  }
  if (editBio.value.length > BIO_MAX_LENGTH) {
    editError.value = `简介不能超过 ${BIO_MAX_LENGTH} 字`
    return
  }

  // 还在上传就保存，存下去的是空链接
  if (avatarField.uploading.value || coverField.uploading.value) {
    editError.value = '图片还在上传，等上传完再保存'
    return
  }

  editSubmitting.value = true
  editError.value = ''
  try {
    const updated = await authApi.updateProfile({
      nickname,
      avatar: editAvatar.value.trim() || null,
      cover: editCover.value.trim() || null,
      bio: editBio.value.trim() || null
    })

    profileUser.value = {
      id: updated.id,
      nickname: updated.nickname,
      avatar: updated.avatar,
      cover: updated.cover,
      bio: updated.bio || ''
    }
    auth.user = {
      ...auth.user!,
      nickname: updated.nickname,
      avatar: updated.avatar,
      cover: updated.cover,
      bio: updated.bio || ''
    }

    closeEdit()
    ElMessage.success('资料已更新')
  } catch (err: any) {
    editError.value = err?.response?.data?.message || '保存失败，请重试'
  } finally {
    editSubmitting.value = false
  }
}

// ===== 直接改头像 / 封面（本人主页，点相机即改）=====
// 跟「编辑资料」弹窗走同一套压缩 + 上传，区别是这里传完直接落库，
// 不用先打开弹窗、再点保存。封面 / 头像本就是独立资源，
// 没必要为了换一张图把昵称也跟着提交一遍（服务端也是局部更新）。
const coverInput = ref<HTMLInputElement | null>(null)
const avatarInput = ref<HTMLInputElement | null>(null)

function pickCover() {
  coverInput.value?.click()
}

function pickAvatar() {
  avatarInput.value?.click()
}

async function onCoverPicked(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = '' // 清空，允许重复选同一张
  if (!file) return
  const url = await coverField.upload(file)
  if (url) await saveCover(url)
}

async function onAvatarPicked(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = '' // 清空，允许重复选同一张
  if (!file) return
  const url = await avatarField.upload(file)
  if (url) await saveAvatar(url)
}

async function saveCover(url: string) {
  try {
    const updated = await authApi.updateProfile({ cover: url })
    if (profileUser.value) {
      profileUser.value = { ...profileUser.value, cover: updated.cover }
    }
    if (auth.user) {
      auth.user = { ...auth.user, cover: updated.cover }
    }
    ElMessage.success('封面已更新')
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || '封面更新失败，请重试')
  }
}

async function saveAvatar(url: string) {
  try {
    const updated = await authApi.updateProfile({ avatar: url })
    if (profileUser.value) {
      profileUser.value = { ...profileUser.value, avatar: updated.avatar }
    }
    if (auth.user) {
      auth.user = { ...auth.user, avatar: updated.avatar }
    }
    ElMessage.success('头像已更新')
  } catch (err: any) {
    ElMessage.error(err?.response?.data?.message || '头像更新失败，请重试')
  }
}

// ===== 工具函数 =====
function avatarText(nickname?: string): string {
  return nickname?.[0]?.toUpperCase() || '?'
}

onMounted(() => {
  loadProfile()
  loadSuggestions()
})

watch(
  () => route.params.id,
  () => loadProfile()
)

// 登录状态变化（如从占位态点登录后回来）→ 重新加载
watch(
  () => auth.isLoggedIn,
  () => loadProfile()
)

// 收藏是懒加载的：只有真的切到那一栏才发请求，
// 逛别人主页时不会替他把收藏接口也打一遍。
// 评论 / 赞过同理：都是只对本人开放的数据，而且只在第一次切到时取一次
watch(activeTab, (tab) => {
  if (tab === 'favorites' && isOwner.value && !favLoaded.value) loadFavorites()
  if (tab === 'likes' && isOwner.value && !likedLoaded.value) loadLiked()
  if (tab === 'comments' && isOwner.value && !commentsLoaded.value) loadMyComments()
})

// 切走时丢弃已加载标记，下次进来重新取（期间赞了 / 评论了 / 收藏了都能看到新的）
watch(activeTab, (tab, prev) => {
  if (prev === 'favorites' && tab !== 'favorites') favLoaded.value = false
  if (prev === 'likes' && tab !== 'likes') likedLoaded.value = false
  if (prev === 'comments' && tab !== 'comments') commentsLoaded.value = false
})

// ===== tab 切换的位置稳定 =====
// 内容区高度在「瀑布流 1500px ↔ loading 320px」之间骤变，
// 文档总高一旦缩到「当前滚动位置 + 视口」以内，浏览器会把 scrollTop
// 往回压（最坏直接归零），视觉上就是整页上下晃。
//
// 两层防线：
// 1. 高度锁定 —— 切换瞬间把旧面板的实际高度借给新面板当 min-height，
//    文档总高全程不缩，滚动位置天然稳定；数据到达后内容自然撑开
//    （只会变高、不会变矮），锁定值留着不碍事，等下次切换时再刷新。
//    副作用：从高内容切到空态时面板下半段留白，空态本身居中显示，
//    比整页跳动体感好得多。
// 2. 滚动锚定兜底 —— 以 tabs 栏为锚，切换前后它相对视口的位置必须
//    一致，差多少补多少（瞬时修正；文档没塌时它才是主力）。
const panelRef = ref<HTMLElement | null>(null)
const panelLockedMinHeight = ref(0)
const tabsRef = ref<{ $el?: HTMLElement } | null>(null)

watch(activeTab, async () => {
  // pre-flush 阶段旧面板还在 DOM 里，正好量它的高度
  const el = panelRef.value
  if (el) panelLockedMinHeight.value = el.offsetHeight

  const tabsEl = tabsRef.value?.$el
  if (!tabsEl) return
  const topBefore = tabsEl.getBoundingClientRect().top
  await nextTick()
  const delta = tabsEl.getBoundingClientRect().top - topBefore
  if (Math.abs(delta) > 1) window.scrollBy(0, Math.round(delta))
})

// ===== 笔记栏 / 收藏栏 / 赞过栏共用同一套卡片网格 =====
// FavoritedPost / LikedPost 都继承自 Post，所以同一个 v-for 能渲染三种列表，
// 不用把网格模板抄三份（抄了就一定会各自漂移）
const isFavTab = computed(() => activeTab.value === 'favorites')
const showFavPrivate = computed(() => isFavTab.value && !isOwner.value)
const showFavLoading = computed(() => isFavTab.value && isOwner.value && favLoading.value)
const isLikedTab = computed(() => activeTab.value === 'likes')
/** 评论 / 赞过对别人是私密数据：数据源只有本人能查 */
const isPrivateOnlyTab = computed(
  () => (isFavTab.value || isLikedTab.value || activeTab.value === 'comments') && !isOwner.value
)
const gridPosts = computed<Post[]>(() => {
  if (isFavTab.value) return favPosts.value
  if (isLikedTab.value) return likedPosts.value
  return posts.value
})

/**
 * 笔记/收藏/赞过共用瀑布流：和首页同一套最短列优先分列。
 *
 * 原来用 CSS grid + ratio-(index%3)：grid 每行行高由最高的卡决定，
 * 矮卡下面空一片，视觉上还是等高网格（用户说「我要多列瀑布式」）。
 * 这里按容器宽度算列数，再按 6 档封面比例把每张卡塞进当前最矮的列，
 * 卡片高度真正错落，且屏幕阅读顺序仍是逐列从上到下。
 */
const gridRef = ref<HTMLElement | null>(null)
const gridWidth = ref(0)
let gridObserver: ResizeObserver | null = null

/**
 * 个人页比首页多一条右侧栏，内容区窄一截；用更小的列宽下限才能保持
 * 和原来 CSS grid 一样的 4 列（原来 minmax(200px,1fr) 也是约 4 列）。
 * 首页用默认 232px，这里传 180px，755px 内容区就出 4 列。
 */
const PROFILE_MIN_COL_WIDTH = 180
const gridCols = computed(() => computeColCount(gridWidth.value, PROFILE_MIN_COL_WIDTH))
const gridColWidth = computed(() => (gridWidth.value - GAP * (gridCols.value - 1)) / gridCols.value)
/** 分列结果：每列一个数组，模板按列渲染，列内高度自然错落。
 *  ratio 由 distributeToColumns 按 7 档循环给出（含 16:9 横图，增加错落感） */
const masonryColumns = computed(() =>
  distributeToColumns(gridPosts.value, gridCols.value, gridColWidth.value)
)

function measureGrid() {
  if (gridRef.value) gridWidth.value = gridRef.value.clientWidth
}

/** 数据到了 .post-grid 才渲染（v-else），所以 observer 必须等 DOM 出现再挂；
 *  只在 onMounted 挂的话首屏 gridPosts 为空、ref 还是 null，宽度永远测不到。
 *  切 tab / 空态切换会换掉这个元素，所以每次先断旧再挂新。 */
function observeGrid() {
  gridObserver?.disconnect()
  gridObserver = null
  if (typeof ResizeObserver === 'undefined' || !gridRef.value) return
  gridObserver = new ResizeObserver(measureGrid)
  gridObserver.observe(gridRef.value)
}

onMounted(() => {
  nextTick(() => {
    measureGrid()
    observeGrid()
  })
})

// 笔记/收藏/赞过切换、异步数据到达、空态→有数据，都会让 grid 元素重新出现
watch([gridPosts, activeTab], () =>
  nextTick(() => {
    measureGrid()
    observeGrid()
  })
)

onBeforeUnmount(() => {
  gridObserver?.disconnect()
  gridObserver = null
})
/** tab 标题带上数量（本人视角才有数字，别人的收藏/评论看不到） */
function tabLabel(tab: { key: TabKey; label: string }): string {
  if (tab.key === 'posts') return `${tab.label} ${total.value}`
  if (tab.key === 'favorites' && isOwner.value && favLoaded.value) {
    return `${tab.label} ${favTotal.value}`
  }
  if (tab.key === 'likes' && isOwner.value && likedLoaded.value) {
    return `${tab.label} ${likedTotal.value}`
  }
  if (tab.key === 'comments' && isOwner.value && commentsLoaded.value) {
    return `${tab.label} ${myCommentsTotal.value}`
  }
  return tab.label
}

// ===== 空状态提示（按 tab/scope 给出差异化描述）=====
const emptyHint = computed(() => {
  if (activeTab.value === 'comments') return '还没有发过评论'
  if (activeTab.value === 'favorites') return '还没有收藏任何笔记'
  if (activeTab.value === 'likes') return '还没有赞过任何笔记'
  if (activeScope.value === 'private') return '还没有私密笔记，发布时可以选「仅自己可见」'
  return '还没有内容'
})

/**
 * 切换「公开 / 私密」要重新取数，而不是在前端把两个列表过滤一遍 ——
 * 前端过滤的前提是「私密的也在手里」，那等于把私密内容发给所有人再藏起来。
 */
watch(activeScope, async (scope) => {
  const id = targetId.value
  if (id === null || activeTab.value !== 'posts') return
  try {
    const data =
      id === auth.user?.id
        ? await postsApi.getMyPosts(scope)
        : await postsApi.getUserPosts(id, scope)
    posts.value = data.list
    total.value = data.total
  } catch {
    posts.value = []
    total.value = 0
  }
})
</script>

<template>
  <div class="profile">
    <!-- ===== 未登录占位态 ===== -->
    <el-card v-if="notLoggedIn" shadow="never" class="guest-card">
      <el-empty description="登录后查看你的主页">
        <el-button type="primary" @click="goLogin">立即登录</el-button>
      </el-empty>
    </el-card>

    <EmptyState v-else-if="loading" variant="loading" title="加载主页..." />

    <EmptyState
      v-else-if="errorMsg"
      variant="error"
      :title="errorMsg"
      action="回到首页"
      @action="router.push('/')"
    />

    <template v-else-if="profileUser">
      <!-- ===== 封面 ===== -->
      <!-- 默认背景图常驻：没有用户封面时显示默认图，有了封面 <img> 会盖在上面 -->
      <div class="profile-cover">
        <img v-if="profileUser.cover" :src="profileUser.cover" alt="主页封面" />
        <!-- 别人的主页才需要返回：这是「路过」的页面，得有来路可回。
             本人的主页是导航常驻项，再加返回钮反而是噪声。 -->
        <button
          v-if="!isOwner"
          type="button"
          class="cover-back"
          aria-label="返回上一页"
          title="返回上一页"
          @click="goBack"
        >
          <el-icon><component :is="ArrowLeft" /></el-icon>
        </button>
        <button
          v-if="isOwner"
          type="button"
          class="cover-edit"
          :disabled="coverUploading"
          :aria-label="profileUser.cover ? '更换封面' : '上传封面'"
          :title="profileUser.cover ? '更换封面' : '上传封面'"
          @click="pickCover"
        >
          <el-icon v-if="coverUploading"><component :is="Loading" class="spin" /></el-icon>
          <el-icon v-else><component :is="Camera" /></el-icon>
        </button>
      </div>

      <div class="profile-grid">
        <!-- ================= 左栏：资料 + 内容 ================= -->
        <div class="main-col">
          <!-- 资料卡 -->
          <el-card shadow="never" class="info-card">
            <div class="info-body">
              <!--
                头像的 src **必须绑** —— 不绑的话用户存进去的头像地址
                永远不显示，页面上永远只有昵称首字，
                而数据库里确实存了那个地址（界面上却看不出来）。
              -->
              <div class="avatar-wrap">
                <el-avatar :size="88" :src="profileUser.avatar || undefined" class="avatar" alt="">
                  {{ avatarText(profileUser.nickname) }}
                </el-avatar>
                <button
                  v-if="isOwner"
                  type="button"
                  class="avatar-edit"
                  :disabled="avatarUploading"
                  :aria-label="profileUser.avatar ? '更换头像' : '上传头像'"
                  :title="profileUser.avatar ? '更换头像' : '上传头像'"
                  @click="pickAvatar"
                >
                  <el-icon v-if="avatarUploading"><component :is="Loading" class="spin" /></el-icon>
                  <el-icon v-else><component :is="Camera" /></el-icon>
                </button>
              </div>

              <div class="info-main">
                <div class="nickname-row">
                  <h1 class="nickname">{{ profileUser.nickname }}</h1>

                  <el-button
                    v-if="isOwner"
                    type="primary"
                    plain
                    round
                    size="small"
                    :icon="Edit"
                    class="edit-btn"
                    @click="openEdit"
                  >
                    编辑资料
                  </el-button>
                  <el-button
                    v-else
                    type="primary"
                    plain
                    round
                    size="small"
                    :loading="followLoading"
                    @click="toggleFollow"
                  >
                    {{ isFollowing ? '已关注' : '关注' }}
                  </el-button>

                  <!--
                    私信入口。
                    门槛是「先关注才能发起」，但按钮**始终可点** ——
                    disabled 的按钮点了没反应，用户既不知道为什么被挡，
                    也不知道该点旁边的「关注」才能解开。
                    所以改成：点「发消息」→ 确认一下 → 关注并直接开聊。
                    本人主页和游客不显示（游客连登录态都没有）。
                  -->
                  <el-button
                    v-if="!isOwner && auth.isLoggedIn"
                    size="small"
                    round
                    plain
                    class="chat-btn"
                    @click="goChat"
                  >
                    发消息
                  </el-button>

                  <!-- 互相关注：只有「我也关注了对方」且「对方也关注我」才亮，
                       单独一方关注不显示，否则会误导成双向关系 -->
                  <el-tag
                    v-if="showMutual"
                    size="small"
                    type="danger"
                    effect="light"
                    round
                    class="mutual-tag"
                  >
                    互相关注
                  </el-tag>
                </div>

                <div class="xhs-id">
                  <span>小红书号：{{ profileUser.id }}</span>
                  <el-button link size="small" class="copy-btn" @click="copyXhsId">
                    {{ xhsIdCopyState === 'copied' ? '已复制' : '复制' }}
                  </el-button>
                </div>

                <!-- 个性徽章：数据够才显示，hover 有抬起反馈 -->
                <div v-if="badges.length" class="badges">
                  <span v-for="b in badges" :key="b.label" class="badge" :title="b.label">
                    <span class="badge-icon">{{ b.icon }}</span
                    >{{ b.label }}
                  </span>
                </div>

                <!-- 简介：关注/粉丝列表里也展示同一句话，资料卡是它的「家」 -->
                <p v-if="profileUser.bio" class="profile-bio">{{ profileUser.bio }}</p>

                <!-- 关注/粉丝做成带图标的卡片入口：数字不再是纯文本，
                     hover 抬起 + 箭头提示可点，一眼看出这里能进去 -->
                <div class="stats">
                  <button
                    type="button"
                    class="stat stat-link stat-card"
                    :aria-label="`查看${isOwner ? '我的' : 'TA 的'}关注列表`"
                    @click="goFollowList('following')"
                  >
                    <el-icon class="stat-icon"><component :is="User" /></el-icon>
                    <b>{{ followingCount }}</b>
                    <span class="stat-label">关注</span>
                    <el-icon class="stat-arrow"><component :is="ArrowRight" /></el-icon>
                  </button>
                  <button
                    type="button"
                    class="stat stat-link stat-card"
                    :aria-label="`查看${isOwner ? '我的' : 'TA 的'}粉丝列表`"
                    @click="goFollowList('followers')"
                  >
                    <el-icon class="stat-icon"><component :is="Star" /></el-icon>
                    <b>{{ followerCount }}</b>
                    <span class="stat-label">粉丝</span>
                    <el-icon class="stat-arrow"><component :is="ArrowRight" /></el-icon>
                  </button>
                  <span class="stat stat-static"
                    ><b>{{ likeCountTotal }}</b> 获赞与收藏</span
                  >
                </div>
              </div>
            </div>
          </el-card>

          <!-- 内容区 -->
          <!--
            tab 右侧的控制条。
            原本这里是 <el-tabs> 的 #extra 插槽，但 Element Plus 2.14.6
            的 el-tabs 根本没有 extra 插槽（只有 add-icon 和 default），
            写在那里的东西会被静默丢弃 —— 公开/私密/合集 切换器因此一直没显示过。
            改成 tabs 上方自己一行，右对齐，不依赖任何插槽。
          -->
          <!-- ⚠️ 这一行必须常驻，不能 v-if 掉。
               控制条只在笔记/收藏 tab 有内容，但整行移除会让 tabs
               上下位移约 60px（24 margin + 24 控件 + 12 margin）——
               这就是切 tab 时页面上下晃的主要来源。
               行保留、高度固定，tabs 的位置在任何 tab 下都纹丝不动。 -->
          <div class="tabs-bar">
            <el-radio-group v-if="activeTab === 'posts'" v-model="activeScope" size="small">
              <el-radio-button v-for="s in scopes" :key="s.key" :value="s.key">
                {{ s.label }}
              </el-radio-button>
            </el-radio-group>

            <!-- 收藏夹筛选只在本人主页出现：别人的收藏本来就看不到 -->
            <div v-else-if="isFavTab && isOwner" class="fav-filter">
              <el-select v-model="favFilter" size="small" @change="loadFavorites">
                <el-option label="全部收藏" value="all" />
                <el-option label="未分类" value="unclassified" />
                <el-option
                  v-for="f in favFolders"
                  :key="f.id"
                  :label="`${f.name}（${f.postCount}）`"
                  :value="f.id"
                />
              </el-select>
              <el-button size="small" text @click="router.push('/favorites')">
                管理收藏夹
              </el-button>
            </div>
          </div>

          <el-tabs ref="tabsRef" v-model="activeTab" class="content-tabs">
            <el-tab-pane
              v-for="tab in tabs"
              :key="tab.key"
              :label="tabLabel(tab)"
              :name="tab.key"
            />
          </el-tabs>

          <!-- 收藏 / 赞过 / 评论都只对本人开放：别人看只给「私密」占位，
               不能给空列表 —— 空列表会让人以为对方一条都没有 -->
          <!-- 内容收进有边界的面板：空态不再孤零零漂在纯色背景里 -->
          <!-- :key 让面板在切 tab 时重建，配合 panel-in 动画做内容淡入。
               tab 内部的 loading→数据 到达不换 key，不会二次闪烁。
               min-height 由切换瞬间的旧面板高度锁入（见 watch(activeTab) 注释），
               文档不塌，滚动位置就不被浏览器压走 -->
          <div
            ref="panelRef"
            :key="activeTab"
            class="content-panel"
            :style="panelLockedMinHeight ? { minHeight: `${panelLockedMinHeight}px` } : undefined"
          >
            <EmptyState
              v-if="showFavPrivate"
              icon="🔒"
              title="TA 的收藏是私密的"
              hint="收藏只有本人可见"
            />

            <EmptyState
              v-else-if="isPrivateOnlyTab && !isFavTab"
              icon="🔒"
              :title="activeTab === 'likes' ? 'TA 赞过的内容是私密的' : 'TA 的评论是私密的'"
              hint="只有本人可见"
            />

            <EmptyState
              v-else-if="isFavTab && showFavLoading"
              variant="loading"
              title="加载收藏..."
            />

            <EmptyState
              v-else-if="isLikedTab && likedLoading"
              variant="loading"
              title="加载赞过的笔记..."
            />

            <EmptyState
              v-else-if="activeTab === 'comments' && commentsLoading"
              variant="loading"
              title="加载评论..."
            />

            <!-- 评论 tab：不是网格，每条要带「发在哪篇笔记下」——找不回原帖的评论列表没有意义 -->
            <template v-else-if="activeTab === 'comments'">
              <el-empty v-if="myComments.length === 0" :description="emptyHint" />
              <ul v-else class="my-comment-list">
                <li v-for="c in myComments" :key="c.id" class="my-comment-row">
                  <router-link class="my-comment-post" :to="`/post/${c.post.id}`">
                    <img
                      v-if="c.post.imageThumbs?.length"
                      :src="c.post.imageThumbs[0]"
                      alt=""
                      loading="lazy"
                    />
                    <span v-else class="my-comment-blank">纯文字</span>
                  </router-link>
                  <div class="my-comment-body">
                    <p class="my-comment-text">
                      <span v-if="c.isReply" class="my-comment-reply-tag">回复</span>{{ c.content }}
                    </p>
                    <p class="my-comment-meta">
                      <router-link class="my-comment-source" :to="`/post/${c.post.id}`">
                        {{ c.post.content }}
                      </router-link>
                      <span class="my-comment-time">{{ formatTime(c.createdAt) }}</span>
                    </p>
                  </div>
                </li>
              </ul>
            </template>

            <el-empty v-else-if="gridPosts.length === 0" :description="emptyHint" />

            <!-- 瀑布流：按最短列优先分列，列内卡片高度错落。
                 用 ref 监听容器宽度算列数，和首页 PostMasonry 同一套工具函数。 -->
            <div v-else ref="gridRef" class="post-grid">
              <div v-for="(col, colIndex) in masonryColumns" :key="colIndex" class="post-col">
                <router-link
                  v-for="item in col"
                  :key="item.post.id"
                  :to="`/post/${item.post.id}`"
                  class="post-link"
                >
                  <el-card shadow="never" class="post-card" body-class="post-body">
                    <div class="cover" :class="`ratio-${item.ratio}`">
                      <img
                        v-if="item.post.imageUrls?.length"
                        :src="item.post.imageUrls[0]"
                        :alt="`${item.post.author?.nickname} 的笔记封面`"
                        loading="lazy"
                      />
                      <span v-else class="cover-blank">纯文字</span>
                    </div>
                    <p class="content">{{ item.post.content }}</p>
                    <div class="post-meta">
                      <span class="stat">
                        <el-icon><component :is="Star" /></el-icon>{{ item.post.likeCount }}
                      </span>
                      <span class="stat">
                        <el-icon><component :is="ChatDotRound" /></el-icon
                        >{{ item.post.commentCount }}
                      </span>
                      <span class="time">{{ formatTime(item.post.createdAt) }}</span>
                    </div>
                  </el-card>
                </router-link>
              </div>
            </div>
          </div>
        </div>

        <!-- ================= 右栏 ================= -->
        <aside class="side-col">
          <el-card shadow="never" class="side-card">
            <template #header><span class="side-title">常用功能</span></template>
            <div class="side-actions">
              <el-button class="side-btn" :icon="Plus" @click="router.push('/publish')">
                发布新笔记
              </el-button>
              <el-button class="side-btn" @click="router.push('/history')">浏览记录</el-button>
            </div>
          </el-card>

          <el-card
            v-if="suggested.length > 0"
            v-loading="loadingSuggestions"
            shadow="never"
            class="side-card"
          >
            <template #header>
              <span class="side-title">你可能感兴趣的人</span>
              <el-button link size="small" @click="refreshSuggestions">换一批</el-button>
            </template>
            <ul class="suggest-list">
              <li v-for="u in suggested" :key="u.id" class="suggest-item">
                <router-link :to="`/profile/${u.id}`" class="suggest-link">
                  <el-avatar :size="36" :src="u.avatar || undefined" class="avatar-sm" alt="">
                    {{ avatarText(u.nickname) }}
                  </el-avatar>
                </router-link>
                <div class="suggest-info">
                  <router-link :to="`/profile/${u.id}`" class="suggest-name">
                    {{ u.nickname }}
                  </router-link>
                  <div class="suggest-count">{{ u.followerCount }} 粉丝 · {{ u.postCount }} 篇</div>
                </div>
                <el-button
                  size="small"
                  type="primary"
                  plain
                  round
                  :loading="suggestBusy === u.id"
                  @click="followSuggested(u.id)"
                >
                  关注
                </el-button>
              </li>
            </ul>
          </el-card>
        </aside>
      </div>
    </template>

    <!-- 直接改头像 / 封面的隐藏文件选择器：按钮触发 click，改完即传即存 -->
    <input
      ref="coverInput"
      type="file"
      accept="image/*"
      aria-label="选择主页封面图片"
      class="visually-hidden"
      @change="onCoverPicked"
    />
    <input
      ref="avatarInput"
      type="file"
      accept="image/*"
      aria-label="选择头像图片"
      class="visually-hidden"
      @change="onAvatarPicked"
    />

    <!-- ===== 编辑资料 dialog ===== -->
    <el-dialog
      v-model="showEditModal"
      title="编辑资料"
      width="440px"
      :close-on-click-modal="false"
      @close="closeEdit"
    >
      <el-form label-position="top">
        <el-form-item label="昵称" required :error="editError">
          <el-input
            v-model="editNickname"
            :maxlength="NICKNAME_MAX_LENGTH"
            show-word-limit
            placeholder="给自己起个名字"
          />
        </el-form-item>
        <!--
          头像和封面：上传和贴链接两种入口并存。

          之前只有「贴链接」—— 用户得自己找图床、传上去、再把链接贴回来。
          同一个项目里发布笔记那条路已经有上传 + 压缩了，
          这里没接上等于同一个产品里两套做法。

          两种入口都留着：有人就是想用已有的图床链接，
          上来就让人家必须传文件是另一种强人所难。
        -->
        <el-form-item label="头像">
          <div class="image-field">
            <el-avatar :size="56" :src="editAvatar || undefined" class="image-preview" alt="">
              {{ avatarText(editNickname) }}
            </el-avatar>
            <div class="image-field-body">
              <div class="image-field-actions">
                <el-upload
                  :auto-upload="false"
                  :show-file-list="false"
                  accept="image/*"
                  :on-change="onAvatarChange"
                >
                  <el-button size="small" :loading="avatarUploading">
                    {{ editAvatar ? '换一张' : '上传图片' }}
                  </el-button>
                </el-upload>
                <el-progress
                  v-if="avatarUploading"
                  :percentage="avatarProgress"
                  :stroke-width="4"
                  class="upload-progress"
                />
              </div>
              <el-input
                v-model="editAvatar"
                placeholder="或粘贴图片链接"
                clearable
                :error="!avatarUrlValid"
              />
              <p v-if="!avatarUrlValid" class="image-field-error">
                链接要以 http:// 或 https:// 开头
              </p>
              <p v-if="avatarError" class="image-field-error">{{ avatarError }}</p>
            </div>
          </div>
        </el-form-item>

        <el-form-item label="主页封面">
          <div class="image-field">
            <div class="cover-preview" :class="{ 'is-empty': !editCover }">
              <img v-if="editCover" :src="editCover" alt="封面预览" />
              <span v-else>暂无封面</span>
            </div>
            <div class="image-field-body">
              <div class="image-field-actions">
                <el-upload
                  :auto-upload="false"
                  :show-file-list="false"
                  accept="image/*"
                  :on-change="onCoverChange"
                >
                  <el-button size="small" :loading="coverUploading">
                    {{ editCover ? '换一张' : '上传图片' }}
                  </el-button>
                </el-upload>
                <el-progress
                  v-if="coverUploading"
                  :percentage="coverProgress"
                  :stroke-width="4"
                  class="upload-progress"
                />
              </div>
              <el-input
                v-model="editCover"
                placeholder="或粘贴图片链接"
                clearable
                :error="!coverUrlValid"
              />
              <p v-if="!coverUrlValid" class="image-field-error">
                链接要以 http:// 或 https:// 开头
              </p>
              <p v-if="coverError" class="image-field-error">{{ coverError }}</p>
            </div>
          </div>
        </el-form-item>

        <!-- 简介：关注/粉丝列表里唯一能说明「这人是谁」的字段，留空显示兜底文案。
             放在最后，避免打乱昵称/头像/封面三个输入框的既有顺序 -->
        <el-form-item label="简介">
          <el-input
            v-model="editBio"
            type="textarea"
            :rows="2"
            :maxlength="BIO_MAX_LENGTH"
            show-word-limit
            placeholder="一句话介绍一下自己"
          />
        </el-form-item>
      </el-form>

      <template #footer>
        <el-button @click="closeEdit">取消</el-button>
        <el-button type="primary" :loading="editSubmitting" @click="submitEdit">保存</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
/* 2026-11-26：铺满可用宽度，不再挤在 1080px 中间。 */
.profile {
  width: 100%;
}

.guest-card {
  padding: 40px 0;
}

/* ===== 编辑资料：图片字段 =====
   预览 + 上传 + 贴链接三件套并排。
   预览放在左边，因为「我要换的是这张」是用户点上传按钮时脑子里想的事 —— */
.image-field {
  display: flex;
  gap: 14px;
  align-items: flex-start;
}

.image-preview {
  flex: none;
  border: 1px solid var(--border);
}

.image-field-body {
  flex: 1;
  min-width: 0;
}

.image-field-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
}

.image-field-actions .el-progress {
  flex: 1;
  min-width: 0;
}

.image-field-error {
  margin: 6px 0 0;
  font-size: var(--fs-xs);
  color: var(--el-color-danger);
}

.cover-preview {
  flex: none;
  width: 132px;
  height: 72px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--muted);
  color: var(--muted-foreground);
  font-size: var(--fs-xs);
}

.cover-preview img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

/* ===== 封面 ===== */
/* 顶部封面必须独占一个类名：帖子网格里的缩略图也叫 .cover，
   两个同名规则互相覆盖会把这里的背景图冲掉、相机按钮也失去定位祖先 */
.profile-cover {
  position: relative;
  /* 2026-11-22 沉浸横幅：168 → 180px。多出的 12px 让头像是「压在横幅下沿」
     而不是「贴着横幅底边」，配合 .profile-grid 的 -56px 上浮才有层次 */
  height: 180px;
  border-radius: var(--radius-lg);
  overflow: hidden;
  background-color: var(--surface-2);
  /* 由 Vite 处理资源路径与 data URI 转义。之前拼进内联 :style 的
     url(...) 会被 data URI 里的特殊字符弄成无效声明，computed 值是 none */
  background-image: url('../assets/default-cover.svg');
  background-size: cover;
  background-position: center;
  margin-bottom: 20px;
}

/*
 * 细网格纹理层：给默认封面加一层「蓝图」质感，和资料 HUD 语言呼应。
 * 用 ::after 而不是改 SVG —— 用户上传封面时 <img> 是 DOM 中的兄弟节点，
 * 默认 z-index 相同、文档顺序在后，会自然盖住这层纹理；
 * 而默认封面（只有 background-image）则能透出网格。
 * 纯装饰，不挡相机按钮（按钮 z-index 更高）。
 */
.profile-cover::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  /* 2026-11-26：网格纹理 + 右下角砖红光晕，给封面一点品牌温度。
     只是静态渐变，不加动画 —— 花哨的闪烁会毁掉内容社区的安静感。 */
  background-image:
    radial-gradient(circle at 85% 115%, var(--accent-muted) 0%, transparent 55%),
    linear-gradient(rgba(255, 255, 255, 0.045) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.045) 1px, transparent 1px);
  background-size:
    100% 100%,
    28px 28px,
    28px 28px;
}

.profile-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  /* 用户上传的封面要盖住 ::after 网格纹理。
     伪元素默认绘制在普通流内容之上，img 不提层的话网格会浮在用户照片上。 */
  position: relative;
  z-index: 1;
}

/* 返回钮：压在封面左上角的玻璃圆钮，和右上角的封面编辑钮对称。
   只在别人的主页出现——那才是需要「回到来处」的路过页。 */
.cover-back {
  position: absolute;
  top: 12px;
  left: 12px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  font-size: var(--fs-lg);
  color: var(--foreground);
  background: var(--glass-bg-strong);
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  cursor: pointer;
  opacity: 0.82;
  backdrop-filter: blur(6px);
  transition:
    opacity 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease,
    background 0.15s ease;
}

.cover-back:hover {
  opacity: 1;
  color: var(--accent-foreground);
  background: var(--accent);
  border-color: var(--accent);
}

.cover-back:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* 默认封面图常驻在背景上（内联 background-image），用户封面 <img> 会盖住它；
   没有用户封面时不留空白，而是一张干净的渐变默认图 */
.cover-edit {
  position: absolute;
  top: 12px;
  right: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  font-size: var(--fs-md);
  color: var(--foreground);
  background: var(--glass-bg-strong);
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  cursor: pointer;
  opacity: 0.82;
  backdrop-filter: blur(6px);
  transition:
    opacity 0.15s ease,
    color 0.15s ease,
    border-color 0.15s ease,
    background 0.15s ease;
}

.cover-edit:hover:not(:disabled) {
  opacity: 1;
  color: var(--accent-foreground);
  background: var(--accent);
  border-color: var(--accent);
}

.cover-edit:disabled {
  cursor: wait;
}

/* ===== 双栏 ===== */
.profile-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 300px;
  gap: 24px;
  align-items: start;
  /* 两栏一起上浮压住封面底边：封面从「悬空横幅」变成资料区的背景板，
     不再出现封面横跨两栏、下面内容却只占左半的脱节感 */
  position: relative;
  z-index: 1;
  margin-top: -56px;
}

/* 视口不够宽时右栏落到下方 */
@media (max-width: 1100px) {
  .profile-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .side-col {
    position: static;
  }
}

.main-col {
  min-width: 0;
}

/* ===== 资料卡 ===== */
/* 编辑按钮绝对定位到卡片右上角，不再挤在昵称旁边抢标题的位置 */
.info-card {
  position: relative;
  border: 1px solid var(--border-soft);
}

.info-body {
  display: flex;
  gap: 20px;
  align-items: flex-start;
}

.avatar {
  background: var(--surface-3);
  color: var(--foreground);
  /* 原来是 --fs-display(32px)：首字比昵称还大，层级整个反了 */
  font-size: var(--fs-xl);
  font-weight: 600;
  /* 2026-11-22 沉浸横幅：头像 72 → 88px（模板 :size），描边 3 → 4px。
     4px 描边把头像从横幅上「切」出来，是重叠层次感的关键。 */
  border: 4px solid var(--card);
  box-shadow: var(--shadow-md);
  flex-shrink: 0;
}

/* 头像外层：相对定位，让相机按钮能贴在右下角 */
.avatar-wrap {
  position: relative;
  flex-shrink: 0;
  line-height: 0;
}

.avatar-edit {
  position: absolute;
  right: -4px;
  bottom: -4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  font-size: var(--fs-sm);
  color: var(--foreground);
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition:
    color 0.15s ease,
    border-color 0.15s ease,
    background 0.15s ease;
}

.avatar-edit:hover:not(:disabled) {
  color: var(--accent-foreground);
  background: var(--accent);
  border-color: var(--accent);
}

.avatar-edit:disabled {
  cursor: wait;
}

.info-main {
  flex: 1;
  min-width: 0;
}

.nickname-row {
  display: flex;
  align-items: center;
  gap: 12px;
  /* 给右上角的编辑按钮让出一条安全带，昵称长了也不会撞上 */
  padding-right: 108px;
}

.edit-btn {
  position: absolute;
  top: 16px;
  right: 16px;
}

.nickname {
  margin: 0;
  font-size: var(--fs-xl);
  font-weight: 700;
  letter-spacing: -0.01em;
  line-height: 1.35;
}

.xhs-id {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  font-size: var(--fs-sm);
  color: var(--muted-foreground);
}

/* 个人简介：资料卡上生物信息，关注/粉丝列表里复用同一句话 */
.profile-bio {
  margin: 12px 0 0;
  max-width: 640px;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--muted-foreground);
  white-space: pre-wrap;
}

/* ===== 个性徽章（2026-11-26）=====
   数据达标才显示，砖红描边 + hover 抬起，和全站强调色同源。 */
.badges {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 11px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-full);
  color: var(--accent);
  background: var(--accent-muted);
  font-size: 11px;
  font-weight: 600;
  cursor: default;
  transition:
    transform 0.2s var(--ease-out-expo, ease),
    box-shadow 0.2s var(--ease-out-expo, ease);
}
.badge:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-sm);
}
.badge-icon {
  font-size: 12px;
}

.copy-btn {
  padding: 0;
  height: auto;
}

/* 统计改成带竖线分隔的三块：数字放大、标签退后，
   不再是一整行糊在一起的小字。
   2026-11-22 沉浸横幅：上下各加一条细线，把数据从资料区里「框」成
   一条独立档案带；竖线间距 22 → 26px，和横幅的留白节奏对齐。 */
.stats {
  display: flex;
  align-items: center;
  gap: 0;
  margin-top: 18px;
  padding: 14px 0;
  border-top: 1px solid var(--border-soft);
  border-bottom: 1px solid var(--border-soft);
  font-size: var(--fs-sm);
  color: var(--muted-foreground);
}

.stats .stat {
  padding: 0 26px;
  border-left: 1px solid var(--border-soft);
  white-space: nowrap;
}

.stats .stat:first-child {
  padding-left: 0;
  border-left: none;
}

.stat b {
  color: var(--foreground);
  font-size: var(--fs-lg);
  font-weight: 700;
  margin-right: 4px;
  font-variant-numeric: tabular-nums;
}

/*
 * 关注 / 粉丝卡片入口（2026-11-30）
 * 之前是「5 关注  2 粉丝」两个纯文本，可点不可点全靠猜。
 * 现在做成真正的小卡片：图标定语义、箭头提示可去、hover 抬起 + 描边点亮。
 * 注意 stat-card 同时带 stat 类，这里的 padding/border 必须覆盖
 * 上面 .stats .stat 的边框规则（同特异性，靠顺序取胜）。
 */
.stats .stat-card {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin: -6px 10px -6px 0;
  padding: 7px 13px;
  border: 1px solid var(--border);
  border-left: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--surface-1) 60%, transparent);
  font: inherit;
  color: var(--muted-foreground);
  cursor: pointer;
  transition:
    background-color 0.18s ease,
    border-color 0.18s ease,
    transform 0.18s var(--ease-out-expo, ease);
}

.stat-card .stat-icon {
  font-size: var(--fs-md);
  color: var(--muted-foreground);
  transition: color 0.18s ease;
}

.stat-card b {
  margin-right: 0;
}

.stat-arrow {
  margin-left: 2px;
  font-size: var(--fs-xs);
  opacity: 0;
  transform: translateX(-3px);
  transition:
    opacity 0.18s ease,
    transform 0.18s var(--ease-out-expo, ease);
}

.stat-card:hover {
  border-color: var(--accent);
  background: var(--accent-muted);
  transform: translateY(-2px);
}

.stat-card:hover b,
.stat-card:hover .stat-icon {
  color: var(--accent);
}

.stat-card:hover .stat-arrow {
  opacity: 1;
  transform: translateX(0);
}

/* 键盘可达：focus 也要看得见，不能只靠 hover */
.stat-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* 获赞与收藏是统计，不是入口，保持纯展示 */
.stat-static {
  margin-left: auto;
}

.mutual-tag {
  flex-shrink: 0;
}

.suggest-link {
  flex-shrink: 0;
  display: inline-flex;
}

/* 昵称是 router-link，但要保持和纯文本一样的默认态（无下划线、无蓝字） */
.suggest-name {
  color: var(--foreground);
  text-decoration: none;
}

.suggest-name:hover {
  color: var(--accent);
}

/* ===== 内容区 ===== */
/* 内容面板给 tabs 下方一个稳定容器：空态居中、有内容时自然撑开，
   底部不会再是一整片没有边界的空白 */
.content-panel {
  display: flex;
  flex-direction: column;
  min-height: 320px;
  padding: 20px 22px 24px;
  border: 1px solid var(--border-soft);
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--surface-1) 55%, transparent);
  /* tab 切换时整个面板以 :key 重建，入场给一个短促的淡入上移，
     内容替换不再是无过渡的硬切（reduced-motion 由 motion.css 全局兜底） */
  animation: panel-in var(--dur-standard) var(--ease-out-expo);
}

@keyframes panel-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

/* 单个空态元素用 margin:auto 在 flex 列里水平垂直居中；
   有笔记时不匹配这些类，网格照常顶部排列 */
.content-panel :deep(.el-empty),
.content-panel :deep(.empty-state) {
  margin: auto;
}

.content-tabs {
  margin-top: 24px;
}

/* tab 右侧的控制条：Element Plus 2.14 的 el-tabs 没有 extra 插槽，只能自己占一行。
   行常驻（控件按 tab 显隐），min-height 锁定 —— 若整行 v-if 掉，
   切到评论/赞过时 tabs 会整体上移一行，切回来再落下，页面跟着晃。 */
.tabs-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 24px;
  min-height: 24px;
}

/* 有了控制条，tabs 自身的上边距让出来，否则两者贴太近 */
.tabs-bar + .content-tabs {
  margin-top: 12px;
}

.fav-filter {
  display: flex;
  align-items: center;
  gap: 10px;
}

.fav-filter :deep(.el-select) {
  width: 180px;
}

.content-tabs :deep(.el-tabs__header) {
  margin-bottom: 16px;
}

.content-tabs :deep(.el-tabs__item) {
  font-size: var(--fs-md);
}

/* ===== 笔记瀑布流 =====
 * 不用 CSS grid：行高由该行最高卡决定，矮卡下面空一片，看着还是等高网格。
 * 这里外层 flex 平均分列，每列内部竖直堆叠、高度各走各的 —— 真瀑布流。
 * 列数由 JS 按容器宽度算（computeColCount），和首页 PostMasonry 一致。 */
.post-grid {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  width: 100%;
}

.post-col {
  display: flex;
  flex-direction: column;
  gap: 16px;
  flex: 1 1 0;
  min-width: 0;
}

/* ===== 评论 tab：左侧笔记小图 + 右侧「我说的话」===== */
.my-comment-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.my-comment-row {
  display: flex;
  gap: 12px;
  padding: 14px 0;
  border-bottom: 1px solid var(--border-soft);
}

.my-comment-row:last-child {
  border-bottom: none;
}

.my-comment-post {
  flex-shrink: 0;
  width: 72px;
  height: 54px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--surface-2);
}

.my-comment-post img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.my-comment-blank {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  font-size: var(--fs-2xs);
  color: var(--text-3);
}

.my-comment-body {
  flex: 1;
  min-width: 0;
}

.my-comment-text {
  margin: 0;
  font-size: var(--fs-base);
  color: var(--foreground);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.my-comment-reply-tag {
  margin-right: 6px;
  padding: 1px 6px;
  font-size: var(--fs-2xs);
  color: var(--text-on-accent);
  background: var(--accent);
  border-radius: var(--radius-full);
}

.my-comment-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 6px 0 0;
  font-size: var(--fs-xs);
  color: var(--text-3);
  min-width: 0;
}

.my-comment-source {
  color: var(--text-2);
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.my-comment-source:hover {
  color: var(--accent);
}

.my-comment-time {
  flex-shrink: 0;
}

.post-link {
  display: block;
  color: inherit;
}

/*
 * 个人主页笔记卡（2026-11-16 对齐陈列卡语言）。
 * el-card 默认面/描边沿用旧 token，和首页新陈列卡不同档；这里 deep 覆盖到
 * --card-face* 变量族，静止态就有独立面，hover 上浮 4px + 描边转苔绿。
 */
.post-card {
  border-color: var(--card-face-border) !important;
  background: var(--card-face) !important;
  border-radius: var(--radius-md) !important;
  transition:
    transform var(--dur-standard) var(--ease-out-expo),
    border-color var(--dur-fast) var(--ease-out-expo),
    background-color var(--dur-fast) var(--ease-out-expo);
}

.post-link:hover .post-card {
  transform: translateY(-4px);
  border-color: var(--card-face-border-hover) !important;
  background: var(--card-face-hover) !important;
}

/* 封面内嵌到卡面里，和首页陈列卡一致：留 8px 呼吸，圆角收一档形成内外层次 */
.post-body {
  padding: var(--card-face-pad) !important;
}

.cover {
  width: 100%;
  aspect-ratio: 1 / 1;
  background: var(--muted);
  overflow: hidden;
  border-radius: var(--radius-sm);
}

/* 7 档比例和 utils/masonry.ts 的 RATIOS 一一对应（分列高度估算靠它）。
   原来只有 3 档，分列函数按 7 档估算高度、CSS 却只认 3 档，
   两边对不上会让「最短列」算错，瀑布流底部参差不齐。 */
.ratio-0 {
  aspect-ratio: 1 / 1;
}
.ratio-1 {
  aspect-ratio: 3 / 4;
}
.ratio-2 {
  aspect-ratio: 4 / 5;
}
.ratio-3 {
  aspect-ratio: 3 / 5;
}
.ratio-4 {
  aspect-ratio: 2 / 3;
}
.ratio-5 {
  aspect-ratio: 5 / 6;
}
.ratio-6 {
  aspect-ratio: 16 / 9;
}

.cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  transition: transform 0.3s ease;
}

.post-link:hover .cover img {
  transform: scale(1.05);
}

.cover-blank {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  font-size: var(--fs-sm);
  color: var(--muted-foreground);
}

.content {
  /* 卡面已有 --card-face-pad 内边距，这里只留上下呼吸，不再左右缩进 */
  margin: 10px 0 8px;
  font-size: var(--fs-sm);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.post-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0;
  font-size: var(--fs-xs);
  color: var(--muted-foreground);
  font-variant-numeric: tabular-nums;
}

.post-meta .stat {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.post-meta .time {
  margin-left: auto;
}

/* ===== 右栏 ===== */
.side-col {
  position: sticky;
  top: calc(var(--top-bar-height) + 24px);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.side-title {
  font-weight: 600;
  font-size: var(--fs-base);
}

.side-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.side-btn {
  width: 100%;
  justify-content: flex-start;
  margin-left: 0;
}

.suggest-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.suggest-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 0;
}

.suggest-item + .suggest-item {
  border-top: 1px solid var(--border);
}

.avatar-sm {
  background: var(--muted);
  color: var(--foreground);
  font-size: var(--fs-sm);
  flex-shrink: 0;
}

.suggest-info {
  flex: 1;
  min-width: 0;
}

.suggest-name {
  font-size: var(--fs-sm);
  font-weight: 500;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.suggest-count {
  font-size: var(--fs-2xs);
  color: var(--muted-foreground);
  margin-top: 2px;
}

/* 隐藏的文件选择器：可聚焦、可被 JS 触发 click，但视觉上不可见 */
.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* 上传中的旋转图标 */
.spin {
  animation: csp-spin 0.9s linear infinite;
}

@keyframes csp-spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

/* 窄屏：统计三块收紧并允许换行，否则「获赞与收藏」会被裁出屏幕 */
@media (max-width: 768px) {
  .profile-cover {
    height: 140px;
  }

  .profile-grid {
    margin-top: -40px;
  }

  .nickname-row {
    padding-right: 96px;
  }

  .edit-btn {
    top: 12px;
    right: 12px;
  }

  .stats {
    flex-wrap: wrap;
    row-gap: 10px;
    margin-top: 14px;
  }

  .stats .stat {
    padding: 0 12px;
    font-size: var(--fs-xs);
  }

  .stats .stat-card {
    margin: 0 6px 0 0;
    padding: 6px 10px;
  }

  .stat-arrow {
    display: none;
  }

  .stat-static {
    margin-left: 0;
  }

  .content-panel {
    min-height: 260px;
    padding: 16px 14px 20px;
  }
}
</style>
