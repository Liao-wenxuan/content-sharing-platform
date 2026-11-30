import { Router, type Request, type Response } from 'express'
import db from '../lib/db'
import { requireAuth, optionalAuth } from '../middleware/auth'
import { writeLimiter } from '../middleware/rateLimit'
import { toISO } from '../lib/time'
import { NICKNAME_MAX_LENGTH } from '../constants'
import { createNotification } from '../lib/notify'
import { isProfileVisible } from '../lib/settings'
import { thumbsFromRow, mediaFromRow } from '../lib/postImages'

const router = Router()

// ===== PUT /me 修改当前用户资料（昵称 / 头像 / 封面 / 简介）=====
// body 可以包含 nickname / avatar / cover / bio 中的任意字段，部分更新
const BIO_MAX_LENGTH = 100

router.put('/me', requireAuth, (req: Request, res: Response) => {
  try {
    const userId = req.userId
    if (!userId) return res.status(401).json({ message: '未登录' })

    const { nickname, avatar, cover, bio } = req.body as {
      nickname?: string
      avatar?: string | null
      cover?: string | null
      bio?: string | null
    }

    // ===== 字段校验 =====
    if (nickname !== undefined) {
      if (typeof nickname !== 'string' || nickname.trim() === '') {
        return res.status(400).json({ message: '昵称不能为空' })
      }
      if (nickname.length > NICKNAME_MAX_LENGTH) {
        return res.status(400).json({ message: `昵称不能超过 ${NICKNAME_MAX_LENGTH} 字` })
      }
    }
    if (avatar !== undefined && avatar !== null) {
      if (typeof avatar !== 'string') {
        return res.status(400).json({ message: '头像格式错误' })
      }
      if (avatar.length > 1000) {
        return res.status(400).json({ message: '头像 URL 过长' })
      }
    }
    if (cover !== undefined && cover !== null) {
      if (typeof cover !== 'string') {
        return res.status(400).json({ message: '封面格式错误' })
      }
      if (cover.length > 1000) {
        return res.status(400).json({ message: '封面 URL 过长' })
      }
    }
    if (bio !== undefined && bio !== null) {
      if (typeof bio !== 'string') {
        return res.status(400).json({ message: '简介格式错误' })
      }
      if (bio.length > BIO_MAX_LENGTH) {
        return res.status(400).json({ message: `简介不能超过 ${BIO_MAX_LENGTH} 字` })
      }
    }

    // ===== 动态构造 UPDATE（部分更新）=====
    const updates: string[] = []
    const params: any[] = []
    if (nickname !== undefined) {
      updates.push('nickname = ?')
      params.push(nickname.trim())
    }
    if (avatar !== undefined) {
      updates.push('avatar = ?')
      params.push(avatar)
    }
    if (cover !== undefined) {
      updates.push('cover = ?')
      params.push(cover)
    }
    if (bio !== undefined) {
      updates.push('bio = ?')
      params.push(bio?.trim() || null)
    }

    if (updates.length === 0) {
      return res.status(400).json({ message: '没有可更新的字段' })
    }

    params.push(userId)
    db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params)

    // ===== 返回更新后的 user（前端 auth store 用来刷新状态）=====
    const user = db
      .prepare('SELECT id, nickname, avatar, cover, bio FROM users WHERE id = ?')
      .get(userId) as any

    res.json({
      id: user.id,
      nickname: user.nickname,
      avatar: user.avatar,
      cover: user.cover,
      bio: user.bio
    })
  } catch (err: any) {
    console.error('[Update Profile Error]', err)
    res.status(500).json({ message: err.message || '更新失败' })
  }
})

// ===== POST /follows/batch-unfollow —— 批量取关 =====
//
// 为什么需要批量接口而不是前端循环调 DELETE /:id/follow：
// 单条取关挂了 writeLimiter（20/min），勾 20 个人批量取关必然撞 429，
// 最后变成「取关了一半」—— 而且前端根本不知道哪几条成功了。
// 这里一次请求、一条 SQL、事务内完成，整批要么全成功要么全失败。
//
// ⚠️ 必须注册在 /:id/follow 之前：Express 按顺序匹配，
//    字面量路径若排在动态段后面会被 /:id/... 抢先吃掉。
router.post('/follows/batch-unfollow', writeLimiter, requireAuth, (req: Request, res: Response) => {
  try {
    const me = req.userId
    if (typeof me !== 'number') return res.status(401).json({ message: '未登录' })

    const { ids } = req.body as { ids?: unknown }
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ message: '请选择要取关的用户' })
    }
    if (ids.length > 50) {
      return res.status(400).json({ message: '一次最多取关 50 人' })
    }
    // 逐项校验：宁可整批拒绝，也不要「悄悄跳过几个」造成界面与数据不一致
    if (!ids.every((id) => typeof id === 'number' && Number.isInteger(id) && id > 0)) {
      return res.status(400).json({ message: '用户 id 不合法' })
    }

    const stmt = db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?')
    const removed = db.transaction((userIds: number[]) => {
      let count = 0
      for (const id of userIds) count += stmt.run(me, id).changes
      return count
    })
    const count = removed(ids as number[])

    res.json({ removed: count })
  } catch (err: any) {
    console.error('[Batch Unfollow Error]', err)
    res.status(500).json({ message: err.message || '批量取关失败' })
  }
})

// ===== GET /chat-suggestions 可能想和你聊的人 =====
// 聊天空状态专用：一列表全是「还没有会话」等于让用户自己找路，
// 给出几个「点头像就能开聊」的人才是有产品感的空状态。
// 必须注册在 /:id/posts 前面（虽然段数不同不会撞，但保持字面量优先的惯例）
router.get('/chat-suggestions', requireAuth, (req: Request, res: Response) => {
  try {
    const me = req.userId
    if (typeof me !== 'number') return res.status(401).json({ message: '未登录' })

    const limit = Math.min(12, Math.max(1, Number(req.query.limit) || 6))

    // 只推「我关注了、而且还没聊过」的人。
    //
    // 口径必须和私信准入门槛一致（canStartChat）：推荐一个我根本不能私聊的人，
    // 点头像只会撞一堵墙 —— 空状态推荐不是「随便推几个好看的人」，
    // 是「推几个点得动的人」。
    //
    // JOIN follows 顺带排除了自己：follows 上有 CHECK (follower_id <> followee_id)，
    // 所以「我关注我自己」这行根本不存在。
    const rows = db
      .prepare(
        `SELECT u.id, u.nickname, u.avatar,
                (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id AND p.visibility = 'public') AS post_count
         FROM users u
         JOIN follows f ON f.followee_id = u.id AND f.follower_id = @me
         WHERE NOT EXISTS (
           SELECT 1 FROM conversations c
           WHERE (c.user_a_id = @me AND c.user_b_id = u.id)
              OR (c.user_b_id = @me AND c.user_a_id = u.id)
         )
         ORDER BY post_count DESC, u.id ASC
         LIMIT @limit`
      )
      .all({ me, limit }) as any[]

    res.json({
      list: rows.map((r) => ({
        id: r.id,
        nickname: r.nickname,
        avatar: r.avatar,
        postCount: r.post_count
      })),
      // 我关注的人一共几个 —— 前端靠它区分两种「空」：
      // 「你还没关注任何人」和「你关注的人都聊过了」。
      // 只给 list 的话这两种都长成空数组，文案只能瞎猜。
      followingTotal: (
        db.prepare(`SELECT COUNT(*) AS c FROM follows WHERE follower_id = ?`).get(me) as any
      ).c
    })
  } catch (err: any) {
    console.error('[Chat Suggestions Error]', err)
    res.status(500).json({ message: err.message || '获取推荐用户失败' })
  }
})

// ===== GET /follow-suggestions 推荐关注 =====
// 个人主页「你可能感兴趣的人」。原来是前端写死的一组 mock，
// 现在换成真数据：排除自己和已关注的人，按「有多少人关注ta」排 ——
// 影响力比笔记数更能代表「值得关注」，笔记数只当同分时的 tie-break。
// 以后真要上推荐算法，替换的只是这个 ORDER BY。
router.get('/follow-suggestions', requireAuth, (req: Request, res: Response) => {
  try {
    const me = req.userId
    if (typeof me !== 'number') return res.status(401).json({ message: '未登录' })

    const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 6))

    // exclude：前端「换一批」时把已经推过的 id 传回来，避免每次都推同一批人。
    // 白名单化处理成占位符，不拼字符串 —— 逗号分隔的数字仍然要逐个 parseInt 校验，
    // 校验不过的直接丢掉，宁可少几个也不能让脏值进 SQL。
    const exclude = String(req.query.exclude ?? '')
      .split(',')
      .map((s) => parseInt(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0)

    const excludePlaceholders = exclude.map(() => '?').join(',')
    const excludeSql = exclude.length ? `AND u.id NOT IN (${excludePlaceholders})` : ''

    const rows = db
      .prepare(
        `SELECT u.id, u.nickname, u.avatar,
                (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id AND p.visibility = 'public') AS post_count,
                (SELECT COUNT(*) FROM follows f WHERE f.followee_id = u.id) AS follower_count
         FROM users u
         WHERE u.id <> @me
           AND NOT EXISTS (
             SELECT 1 FROM follows f
             WHERE f.follower_id = @me AND f.followee_id = u.id
           )
           ${excludeSql}
         ORDER BY follower_count DESC, post_count DESC, u.id ASC
         LIMIT @limit`
      )
      .all({ me, limit, ...exclude }) as any[]

    res.json({
      list: rows.map((r) => ({
        id: r.id,
        nickname: r.nickname,
        avatar: r.avatar,
        postCount: r.post_count,
        followerCount: r.follower_count
      }))
    })
  } catch (err: any) {
    console.error('[Follow Suggestions Error]', err)
    res.status(500).json({ message: err.message || '获取推荐用户失败' })
  }
})

// ===== GET /me/posts 当前用户的帖子列表 =====
// 必须注册在 /:id/posts 前面！Express 按顺序匹配，"me" 是字面量优先于 :id 参数
router.get('/me/posts', requireAuth, (req: Request, res: Response) => {
  try {
    const userId = req.userId
    if (!userId) {
      return res.status(401).json({ message: '未登录' })
    }

    const user = db
      .prepare('SELECT id, nickname, avatar, cover, bio FROM users WHERE id = ?')
      .get(userId) as any

    if (!user) {
      return res.status(404).json({ message: '用户不存在' })
    }

    const scope = String(req.query.scope ?? 'public')
    const visibilityClause =
      scope === 'private' ? "visibility = 'private'" : "visibility = 'public'"

    const rows = db
      .prepare(
        `
      SELECT id, user_id, content, image_urls, image_thumbs, topic_tag, visibility, media_type, video_url, video_poster, created_at
      FROM posts
      WHERE user_id = ? AND ${visibilityClause}
      ORDER BY created_at DESC, id DESC
    `
      )
      .all(userId) as any[]

    res.json({
      user: {
        id: user.id,
        nickname: user.nickname,
        avatar: user.avatar,
        cover: user.cover,
        bio: user.bio || ''
      },
      scope,
      list: rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        content: row.content,
        imageUrls: row.image_urls ? JSON.parse(row.image_urls) : [],
        imageThumbs: thumbsFromRow(row),
        topicTag: row.topic_tag,
        visibility: row.visibility,
        ...mediaFromRow(row),
        createdAt: toISO(row.created_at)
      })),
      total: rows.length
    })
  } catch (err: any) {
    console.error('[Get My Posts Error]', err)
    res.status(500).json({ message: err.message || '获取我的帖子失败' })
  }
})

// ===== GET /me/likes —— 我赞过的笔记（分页）=====
/**
 * 主页「赞过」tab 的数据源。
 *
 * 可见性和「我的收藏」用同一条规则：别人的私密笔记不能出现
 * （正常流程赞不到别人的私密笔记，但「转私密」发生在点赞之后时，
 * 列表里留着它就是一条点进去 404 的死链接）。
 */
router.get('/me/likes', requireAuth, (req: Request, res: Response) => {
  try {
    const userId = req.userId
    if (!userId) return res.status(401).json({ message: '未登录' })

    const page = Math.max(1, parseInt(String(req.query.page)) || 1)
    const pageSize = Math.min(50, Math.max(1, parseInt(String(req.query.pageSize)) || 20))
    const offset = (page - 1) * pageSize

    const params: any = { me: userId, pageSize, offset }
    const where = `l.user_id = @me AND (p.visibility <> 'private' OR p.user_id = @me)`

    const total = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM likes l JOIN posts p ON p.id = l.post_id WHERE ${where}`
        )
        .get(params) as any
    ).c

    const rows = db
      .prepare(
        `SELECT p.id, p.user_id, p.content, p.image_urls, p.image_thumbs, p.topic_tag,
                p.visibility, p.media_type, p.video_url, p.video_poster, p.created_at,
                l.created_at AS liked_at,
                u.nickname AS author_nickname, u.avatar AS author_avatar,
                (SELECT COUNT(*) FROM likes l2 WHERE l2.post_id = p.id) AS like_count,
                (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id AND c.deleted_at IS NULL) AS comment_count
         FROM likes l
         JOIN posts p ON p.id = l.post_id
         JOIN users u ON u.id = p.user_id
         WHERE ${where}
         ORDER BY l.created_at DESC, l.post_id DESC
         LIMIT @pageSize OFFSET @offset`
      )
      .all(params) as any[]

    res.json({
      list: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        content: r.content,
        imageUrls: r.image_urls ? JSON.parse(r.image_urls) : [],
        imageThumbs: thumbsFromRow(r),
        topicTag: r.topic_tag,
        visibility: r.visibility,
        ...mediaFromRow(r),
        createdAt: toISO(r.created_at),
        likedAt: toISO(r.liked_at),
        likeCount: r.like_count,
        commentCount: r.comment_count,
        author: { id: r.user_id, nickname: r.author_nickname, avatar: r.author_avatar }
      })),
      pagination: { page, pageSize, total, hasMore: offset + rows.length < total }
    })
  } catch (err: any) {
    console.error('[Get My Likes Error]', err)
    res.status(500).json({ message: err.message || '获取赞过的笔记失败' })
  }
})

// ===== GET /me/comments —— 我发过的评论（带笔记上下文，分页）=====
/**
 * 主页「评论」tab 的数据源。
 *
 * 和笔记网格不同，评论列表每一项都要能回答「这条评论是发在哪篇笔记下」，
 * 所以每一项带一个 post 摘要（标题即正文、第一张缩略图），点进去就是原帖。
 * 笔记被删 / 转私密的评论不出现 —— 留着就是一条点进去 404 的死链。
 */
router.get('/me/comments', requireAuth, (req: Request, res: Response) => {
  try {
    const userId = req.userId
    if (!userId) return res.status(401).json({ message: '未登录' })

    const page = Math.max(1, parseInt(String(req.query.page)) || 1)
    const pageSize = Math.min(50, Math.max(1, parseInt(String(req.query.pageSize)) || 20))
    const offset = (page - 1) * pageSize

    const params: any = { me: userId, pageSize, offset }
    const where = `c.user_id = @me AND c.deleted_at IS NULL
                   AND (p.visibility <> 'private' OR p.user_id = @me)`

    const total = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM comments c JOIN posts p ON p.id = c.post_id WHERE ${where}`
        )
        .get(params) as any
    ).c

    const rows = db
      .prepare(
        `SELECT c.id, c.post_id, c.parent_id, c.content, c.created_at,
                p.content AS post_content, p.image_thumbs AS post_thumbs, p.topic_tag AS post_topic,
                u.nickname AS author_nickname
         FROM comments c
         JOIN posts p ON p.id = c.post_id
         JOIN users u ON u.id = p.user_id
         WHERE ${where}
         ORDER BY c.created_at DESC, c.id DESC
         LIMIT @pageSize OFFSET @offset`
      )
      .all(params) as any[]

    res.json({
      list: rows.map((r) => ({
        id: r.id,
        postId: r.post_id,
        parentId: r.parent_id,
        content: r.content,
        createdAt: toISO(r.created_at),
        isReply: r.parent_id !== null,
        post: {
          id: r.post_id,
          content: r.post_content,
          imageThumbs: thumbsFromRow({ image_thumbs: r.post_thumbs }),
          topicTag: r.post_topic,
          authorNickname: r.author_nickname
        }
      })),
      pagination: { page, pageSize, total, hasMore: offset + rows.length < total }
    })
  } catch (err: any) {
    console.error('[Get My Comments Error]', err)
    res.status(500).json({ message: err.message || '获取我的评论失败' })
  }
})

// ===== 关注关系 =====
// 四个动词拆成明确的 REST 资源，而不是一个 POST /toggle：
//   POST   /:id/follow    关注
//   DELETE /:id/follow    取关
//   GET    /:id/relation  我和这个人的关系（一次拿全，前端不用发四个请求）
//   GET    /:id/followers | /:id/following   列表（分页）
// 前端要的是"点了立刻翻转状态"的能力，用 toggle 接口会让调用方无法区分
// 「本来就没关注」和「刚取关」，乐观更新写不出来。

/** 解析并校验路径里的 :id，同时把两种错误码分开给调用方 */
function parseUserId(raw: unknown): number | null {
  // Express 5 + path-to-regexp v8: req.params.x 类型是 string | string[]，运行时是 string
  const id = parseInt(String(raw))
  return Number.isNaN(id) || id <= 0 ? null : id
}

function getCounts(userId: number) {
  const row = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM follows WHERE followee_id = @id) AS follower_count,
         (SELECT COUNT(*) FROM follows WHERE follower_id = @id) AS following_count`
    )
    .get({ id: userId }) as { follower_count: number; following_count: number }
  return { followerCount: row.follower_count, followingCount: row.following_count }
}

function userExists(id: number): boolean {
  return !!db.prepare('SELECT 1 FROM users WHERE id = ? LIMIT 1').get(id)
}

// POST /:id/follow —— 关注（幂等：重复点不会多出一条）
router.post('/:id/follow', writeLimiter, requireAuth, (req: Request, res: Response) => {
  try {
    const me = req.userId
    if (typeof me !== 'number') return res.status(401).json({ message: '未登录' })

    const targetId = parseUserId(req.params.id)
    if (!targetId) return res.status(400).json({ message: '用户 id 不合法' })

    // 必须在 INSERT 之前判掉：CHECK 约束虽然也拦得住自关注，
    // 但 INSERT OR IGNORE 会把违反约束也当"忽略"静默跳过，
    // 结果就是用户点了没反应、接口还返回 200
    if (targetId === me) {
      return res.status(400).json({ message: '不能关注自己' })
    }
    if (!userExists(targetId)) {
      return res.status(404).json({ message: '用户不存在' })
    }

    const info = db
      .prepare(`INSERT OR IGNORE INTO follows (follower_id, followee_id) VALUES (?, ?)`)
      .run(me, targetId)

    // 同 likes：只有真正新增了一条关注边才通知。
    // 重复关注如果也通知，被关注者的通知会被重新置成未读 —— 红点长亮。
    if (info.changes > 0) {
      createNotification({ userId: targetId, actorId: me, type: 'follow' })
    }

    res.json({ following: true, ...getCounts(targetId) })
  } catch (err: any) {
    console.error('[Follow Error]', err)
    res.status(500).json({ message: err.message || '关注失败' })
  }
})

// DELETE /:id/follow —— 取关（幂等：没关注过也不报错）
router.delete('/:id/follow', writeLimiter, requireAuth, (req: Request, res: Response) => {
  try {
    const me = req.userId
    if (typeof me !== 'number') return res.status(401).json({ message: '未登录' })

    const targetId = parseUserId(req.params.id)
    if (!targetId) return res.status(400).json({ message: '用户 id 不合法' })

    db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').run(me, targetId)

    res.json({ following: false, ...getCounts(targetId) })
  } catch (err: any) {
    console.error('[Unfollow Error]', err)
    res.status(500).json({ message: err.message || '取消关注失败' })
  }
})

// GET /:id/relation —— 我和对方的关注状态 + 双方计数
// optionalAuth：未登录也能看公开的粉丝/关注数，只是 isFollowing 恒为 false
router.get('/:id/relation', optionalAuth, (req: Request, res: Response) => {
  try {
    const targetId = parseUserId(req.params.id)
    if (!targetId) return res.status(400).json({ message: '用户 id 不合法' })
    if (!userExists(targetId)) return res.status(404).json({ message: '用户不存在' })

    const me = typeof req.userId === 'number' ? req.userId : null
    let isFollowing = false
    let isFollowedBy = false
    if (me !== null && me !== targetId) {
      isFollowing = !!db
        .prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ? LIMIT 1')
        .get(me, targetId)
      isFollowedBy = !!db
        .prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ? LIMIT 1')
        .get(targetId, me)
    }

    res.json({ userId: targetId, isFollowing, isFollowedBy, ...getCounts(targetId) })
  } catch (err: any) {
    console.error('[Get Relation Error]', err)
    res.status(500).json({ message: err.message || '获取关注状态失败' })
  }
})

/**
 * 粉丝 / 关注列表
 *
 * 两个方向共用一个实现，只差 JOIN 里的表别名方向：
 *   followers：f.followee_id = target，谁关注了 target
 *   following：f.follower_id = target，target 关注了谁
 *
 * 列表里的每一项都带上「我是否关注了这个人」，这样列表里的关注按钮
 * 不用再逐行发请求 —— 20 行的列表就是 20 个请求，首屏直接卡住。
 *
 * 同样道理，展示所需的其他字段也一次性带全：
 *   - isFollowedBy（对方是否也关注我）→ 互关标签，回关决策的关键
 *   - followerCount → 对方影响力，光看笔记数判断不了值不值得回关
 *   - bio → 一句话简介，列表里唯一能说明「这人是谁」的东西
 *   - followedAt → 「互相关注 3 天了」这类时间感
 * 这四项全是相关子查询，20 行规模下开销可忽略，换来的是零 N+1 请求。
 */
function followList(
  targetId: number,
  me: number | null,
  direction: 'followers' | 'following',
  page: number,
  pageSize: number
) {
  const joinCol = direction === 'followers' ? 'f.followee_id' : 'f.follower_id'
  const otherIdCol = direction === 'followers' ? 'f.follower_id' : 'f.followee_id'
  // 排序用的裸列名（不带表别名），拼到 ORDER BY 里
  const otherBareCol = direction === 'followers' ? 'follower_id' : 'followee_id'
  const offset = (page - 1) * pageSize

  const rows = db
    .prepare(
      `SELECT u.id, u.nickname, u.avatar, u.bio,
              (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id AND p.visibility = 'public') AS post_count,
              (SELECT COUNT(*) FROM follows fc WHERE fc.followee_id = u.id) AS follower_count,
              EXISTS(SELECT 1 FROM follows mine
                     WHERE mine.follower_id = @me AND mine.followee_id = u.id) AS is_following,
              EXISTS(SELECT 1 FROM follows back
                     WHERE back.follower_id = u.id AND back.followee_id = @me) AS is_followed_by,
              f.created_at AS followed_at
       FROM follows f
       JOIN users u ON u.id = ${otherIdCol}
       WHERE ${joinCol} = @target
       ORDER BY f.created_at DESC, f.${otherBareCol} DESC
       LIMIT @pageSize OFFSET @offset`
    )
    .all({ target: targetId, me: me ?? -1, pageSize, offset }) as any[]

  const total = (
    db.prepare(`SELECT COUNT(*) AS c FROM follows f WHERE ${joinCol} = ?`).get(targetId) as any
  ).c

  return {
    list: rows.map((r) => ({
      id: r.id,
      nickname: r.nickname,
      avatar: r.avatar,
      bio: r.bio || '',
      postCount: r.post_count,
      followerCount: r.follower_count,
      // SQLite 的 'YYYY-MM-DD HH:mm:ss' 直传给 new Date() 在 Safari 会解析失败，
      // 统一转 ISO 再出接口（项目其他地方也是这么处理的）
      followedAt: toISO(r.followed_at),
      // 未登录时 me = -1，两个 EXISTS 永远为假 —— 关注按钮和互关标签都不显示
      isFollowing: me !== null ? !!r.is_following : false,
      isFollowedBy: me !== null ? !!r.is_followed_by : false
    })),
    pagination: { page, pageSize, total, hasMore: offset + rows.length < total }
  }
}

router.get('/:id/followers', optionalAuth, (req: Request, res: Response) => {
  try {
    const targetId = parseUserId(req.params.id)
    if (!targetId) return res.status(400).json({ message: '用户 id 不合法' })
    if (!userExists(targetId)) return res.status(404).json({ message: '用户不存在' })

    const page = Math.max(1, parseInt(String(req.query.page)) || 1)
    const pageSize = Math.min(50, Math.max(1, parseInt(String(req.query.pageSize)) || 20))
    res.json(
      followList(
        targetId,
        typeof req.userId === 'number' ? req.userId : null,
        'followers',
        page,
        pageSize
      )
    )
  } catch (err: any) {
    console.error('[Get Followers Error]', err)
    res.status(500).json({ message: err.message || '获取粉丝列表失败' })
  }
})

router.get('/:id/following', optionalAuth, (req: Request, res: Response) => {
  try {
    const targetId = parseUserId(req.params.id)
    if (!targetId) return res.status(400).json({ message: '用户 id 不合法' })
    if (!userExists(targetId)) return res.status(404).json({ message: '用户不存在' })

    const page = Math.max(1, parseInt(String(req.query.page)) || 1)
    const pageSize = Math.min(50, Math.max(1, parseInt(String(req.query.pageSize)) || 20))
    res.json(
      followList(
        targetId,
        typeof req.userId === 'number' ? req.userId : null,
        'following',
        page,
        pageSize
      )
    )
  } catch (err: any) {
    console.error('[Get Following Error]', err)
    res.status(500).json({ message: err.message || '获取关注列表失败' })
  }
})

// ===== GET /:id/posts 指定用户的帖子列表（公开） =====
/*
 * ⚠️ 这里是 `optionalAuth` 而不是裸路由：
 * 隐私判断需要知道「访问者是谁」，而游客也要能看公开主页。
 * 用 requireAuth 会把游客挡在外面，用裸路由则 req.userId 永远是 undefined，
 * 于是「本人访问自己私密主页」也会被 404 —— 那完全讲不通。
 */
router.get('/:id/posts', optionalAuth, (req: Request, res: Response) => {
  try {
    const id = parseInt(String(req.params.id))
    if (isNaN(id) || id <= 0) {
      return res.status(400).json({ message: '用户 id 不合法' })
    }

    const user = db
      .prepare('SELECT id, nickname, avatar, cover, bio, settings FROM users WHERE id = ?')
      .get(id) as any

    if (!user) {
      return res.status(404).json({ message: '用户不存在' })
    }
    // 简介是公开资料的一部分：关注/粉丝列表和资料卡显示的是同一个 bio，
    // 这里漏掉的话个人页 refresh 一次简介就没了

    /*
     * 隐私：账号设置为「主页不公开」时，**非本人**看不到他的主页。
     *
     * ⚠️ 返回 404 而不是 403：
     * 403 等于确认「这个用户存在，而且他把自己设成私密了」——
     * 那本身就是个可枚举的信息。而「访问一个不存在的主页」对调用方
     * 应该是同一种感觉。跟项目里「改别人的资源返回 404」是同一条判据。
     *
     * ⚠️ 判断放在服务端而不是前端：
     * 前端隐藏入口的话，任何人直接访问 `/user/123` 还是能看到 ——
     * 隐私开关必须由持有数据的那一端强制。
     */
    if (!isProfileVisible(user.settings, user.id, req.userId)) {
      return res.status(404).json({ message: '该用户已设置为私密' })
    }

    // 主页的「公开 / 私密」两个筛选。私密只有本人能查 —— 不是前端隐藏入口，
    // 而是这里直接拒。判据同 profile 隐私开关：谁能看到这条数据，只能由服务端定。
    const isOwner = typeof req.userId === 'number' && req.userId === id
    const scope = String(req.query.scope ?? 'public')
    if (scope === 'private' && !isOwner) {
      return res.status(403).json({ message: '只能查看自己的私密笔记' })
    }
    const visibilityClause =
      scope === 'private' ? "visibility = 'private'" : "visibility = 'public'"

    const rows = db
      .prepare(
        `
      SELECT id, user_id, content, image_urls, image_thumbs, topic_tag, visibility, media_type, video_url, video_poster, created_at
      FROM posts
      WHERE user_id = ? AND ${visibilityClause}
      ORDER BY created_at DESC, id DESC
    `
      )
      .all(id) as any[]

    res.json({
      user: {
        id: user.id,
        nickname: user.nickname,
        avatar: user.avatar,
        cover: user.cover,
        bio: user.bio || ''
      },
      scope,
      list: rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        content: row.content,
        imageUrls: row.image_urls ? JSON.parse(row.image_urls) : [],
        imageThumbs: thumbsFromRow(row),
        topicTag: row.topic_tag,
        visibility: row.visibility,
        ...mediaFromRow(row),
        createdAt: toISO(row.created_at)
      })),
      total: rows.length
    })
  } catch (err: any) {
    console.error('[Get User Posts Error]', err)
    res.status(500).json({ message: err.message || '获取用户帖子失败' })
  }
})

export default router
