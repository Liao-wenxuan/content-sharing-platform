/**
 * 演示数据种子脚本
 *
 * 背景：
 *  1. 早期用 PowerShell 灌种子时终端编码把中文打成了 ASCII `?`（库里存的就是
 *     0x3f 字节，原始文本不可恢复），这批坏行要先清掉。
 *  2. 原来配图是开发时传的代码截图，和「美食 / 穿搭 / 旅行」这些标题完全对不上。
 *     现在改用 uploads/demo/ 下按频道挑选的真实照片（Unsplash 公开图床，
 *     可免费商用），每篇笔记的图和标题、频道一一对应。
 *
 * 幂等：重复执行会先删掉上一次种子写入的笔记，再重新灌。
 * 安全性：只删「演示用户发的」和「内容里含连续两个以上 ?」的行，不碰真实数据。
 *
 * 用法：node server/seed.mjs
 */
import Database from 'better-sqlite3'
import bcrypt from 'bcryptjs'
import { readdirSync, existsSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs'
import { join, basename } from 'node:path'

const path = (p) => new URL(p, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
// DB_PATH 和 server/src/lib/db.ts 保持一致，容器里两者必须指向同一个库
const DB_PATH = process.env.DB_PATH || path('./data.db')
const UPLOAD_DIR = path('./uploads/')
const DEMO_DIR = UPLOAD_DIR + 'demo/'

/*
 * 先把 schema 触发出来，再开库。
 *
 * server/src/lib/db.ts 的建表是**懒执行**的 —— initSchema() 在第一次真的
 * 碰到数据库时才跑。于是磁盘上的 data.db 可能还没有最新的表/列，
 * 而这个脚本是直接开库写数据的，绕过了那次 initSchema。
 *
 * 不做这一步的话，加了一列之后的报错长这样：
 *   SqliteError: table posts has no column named visibility
 * 完全看不出「其实是后端还没用新代码跑过」。
 *
 * 做法和 scripts/ensure-schema.mjs 一样：打一个必然碰库的公开接口。
 * 后端连不上就明说，而不是让下面报一句看不懂的 SQL 错误。
 */
try {
  await fetch('http://localhost:3000/api/posts/feed?page=1&pageSize=1')
} catch {
  console.log('⚠ 连不上后端（localhost:3000），schema 不会被初始化。')
  console.log('  如果下面报「no such column」或「no such table」，先起后端再重试：')
  console.log('    cd server && npm run dev')
}

const db = new Database(DB_PATH)
db.pragma('foreign_keys = ON')

// ---------- 1. 图片索引：按 d 前缀查文件 ----------
//
// demo 配图是 `npm run seed:photos` 从 Unsplash 下载到 uploads/demo/ 的，
// 而 uploads/ 整个被 gitignore 排除 —— 所以在一个新 clone 里
// （以及 CI 的 runner 上）这个目录**根本不存在**。
//
// 第一版直接 readdirSync(DEMO_DIR)，于是在新 clone 上 seed 直接 ENOENT 崩掉，
// 后面所有「话题 / 关注 / 点赞」的数据都种不下去。
// 但也不能就这么降级成 0 张图：**e2e 断言的是有图的页面**。
// 摘录一次真实失败（把 e2e 搬进 CI 的第二轮）：
//
//   topic-smoke: 库里没有同时满足「有封面」和「有相关话题」的话题。
//     已尝试：美食(无封面)、游戏(无封面)、穿搭(无封面) …… 12 个话题全部无封面
//   comment / view-history: 零失败请求 -> HTTP 404（/uploads/demo/* 根本不存在）
//
// 「没有图」不是「少个装饰」，而是让一半的断言失去意义 ——
// 元素不渲染 → 测不到 → 回归门形同虚设。
//
// 所以缺图时**就地生成占位图**。用 SVG 是因为它是纯文本：
// 一个字节的二进制都不用往仓库里塞，也不涉及把 Unsplash 的照片
// 提交进公开仓库的授权问题。命名沿用 d<N>- 前缀，
// 下面那段索引逻辑一行都不用改。
function generatePlaceholders(count = 12) {
  mkdirSync(DEMO_DIR, { recursive: true })
  const hues = [18, 42, 96, 150, 186, 208, 246, 274, 310, 340, 8, 62]
  for (let i = 1; i <= count; i++) {
    const h = hues[i - 1]
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="720" viewBox="0 0 960 720">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="hsl(${h} 32% 26%)"/>` +
      `<stop offset="1" stop-color="hsl(${(h + 38) % 360} 28% 14%)"/>` +
      `</linearGradient></defs>` +
      `<rect width="960" height="720" fill="url(#g)"/>` +
      `<text x="480" y="368" text-anchor="middle" font-family="sans-serif" ` +
      `font-size="64" fill="hsl(${h} 30% 78%)">演示配图 ${i}</text>` +
      `</svg>`
    writeFileSync(join(DEMO_DIR, `d${i}-placeholder.svg`), svg, 'utf8')
  }
  return count
}

const photos = new Map()
const thumbs = new Map()
if (!existsSync(DEMO_DIR)) {
  const n = generatePlaceholders()
  console.log(`uploads/demo/ 不存在，已生成 ${n} 张占位图（npm run seed:photos 可换成真照片）`)
}
if (existsSync(DEMO_DIR)) {
  for (const f of readdirSync(DEMO_DIR)) {
    const m = /^d(\d+)-/.exec(f)
    if (!m) continue
    photos.set(`d${m[1]}`, `/uploads/demo/${f}`)
    // 缩略图可选：gen-demo-thumbs.mjs 生成过才有。缺了不强凑——
    // image_thumbs 长度和 image_urls 对不上比 NULL 更糟（前端按位对齐），
    // NULL 时服务端会回退到原图 URL，只是慢一点，不会错位。
    const thumb = `/uploads/demo/${basename(f, '.jpg')}_thumb.webp`
    if (existsSync(join(DEMO_DIR, basename(thumb)))) {
      thumbs.set(`d${m[1]}`, thumb)
    }
  }
  console.log(`可用配图 ${photos.size} 张（缩略图 ${thumbs.size} 张）`)
} else {
  console.log(
    `可用配图 0 张（${DEMO_DIR} 不存在）——\n` +
      '  笔记/话题/关注仍会完整写入，只有封面图缺失。\n' +
      '  需要配图的话跑：npm run seed:photos'
  )
}

const img = (key) => photos.get(key) || null
const imgs = (...keys) => {
  const list = keys.map(img).filter(Boolean)
  return list.length ? JSON.stringify(list) : null
}
// 缩略图数组和 image_urls 必须逐位对齐（同样的 key 过滤 + 顺序）；
// 有任何一张缺缩略图就整体回 NULL——服务端/前端会回退原图，慢但不会错位
const imgThumbs = (...keys) => {
  const present = keys.filter((k) => photos.get(k))
  if (!present.length) return null
  const ts = present.map((k) => thumbs.get(k) ?? null)
  return ts.every(Boolean) ? JSON.stringify(ts) : null
}

// ---------- 2. 清理 ----------
const NICKNAMES = [
  '一只柚子',
  '晚风与鹿',
  '厨房里的西西弗',
  '每天早睡计划',
  '胶片质感研究所',
  '拿铁不加糖'
]

const placeholders = NICKNAMES.map(() => '?').join(',')
const demoIds = db
  .prepare(`SELECT id FROM users WHERE nickname IN (${placeholders})`)
  .all(...NICKNAMES)
  .map((r) => r.id)

let cleaned = 0
if (demoIds.length) {
  // 先清关联的点赞/评论（外键是 CASCADE，但显式删更清楚）
  db.prepare(
    `DELETE FROM likes WHERE post_id IN (SELECT id FROM posts WHERE user_id IN (${demoIds
      .map(() => '?')
      .join(',')}))`
  ).run(...demoIds)
  db.prepare(
    `DELETE FROM comments WHERE post_id IN (SELECT id FROM posts WHERE user_id IN (${demoIds
      .map(() => '?')
      .join(',')}))`
  ).run(...demoIds)
  const r = db
    .prepare(`DELETE FROM posts WHERE user_id IN (${demoIds.map(() => '?').join(',')})`)
    .run(...demoIds)
  cleaned += r.changes
  console.log(`清理上次种子笔记 ${r.changes} 条`)
}

const corrupt = db.prepare(`SELECT id FROM posts WHERE content LIKE '%??%'`).all()
for (const row of corrupt) {
  db.prepare('DELETE FROM comments WHERE post_id = ?').run(row.id)
  db.prepare('DELETE FROM likes WHERE post_id = ?').run(row.id)
  db.prepare('DELETE FROM posts WHERE id = ?').run(row.id)
}
cleaned += corrupt.length
console.log(`清理编码损坏笔记 ${corrupt.length} 条`)

// ---------- 1.5 视频素材 ----------
//
// 演示视频随仓库分发在 server/data/（uploads/ 被 gitignore，data/ 没有），
// seed 时复制进 uploads —— 和「seed:photos 下载图片」是同一个思路：
// 让 `node seed.mjs` 一条命令之后，演示站就是一个**能直接看**的状态。
//
// 2026-12-04：原来只有一支 Big Buck Bunny（demo.mp4），5 篇视频笔记
// 全放同一段画面，太假。新增 4 支原创生成的短视频，按稳定文件名分发。
const VIDEO_DIR = UPLOAD_DIR + 'demo/video/'
const VIDEO_ASSETS = [
  // [源文件名, 目标文件名, 封面文字]
  ['demo-video.mp4', 'demo.mp4', '演示视频 · Big Buck Bunny (CC-BY)'],
  ['demo-videos/coffee.mp4', 'coffee.mp4', '燕麦拿铁分层'],
  ['demo-videos/dandelion.mp4', 'dandelion.mp4', '风吹散蒲公英'],
  ['demo-videos/desk.mp4', 'desk.mp4', '桌面归位'],
  ['demo-videos/seaside.mp4', 'seaside.mp4', '海边清晨']
]
if (!existsSync(VIDEO_DIR)) mkdirSync(VIDEO_DIR, { recursive: true })
for (const [srcName, destName, posterLabel] of VIDEO_ASSETS) {
  const src = path('./data/' + srcName)
  const dest = VIDEO_DIR + destName
  if (!existsSync(src)) {
    console.log(`⚠ server/data/${srcName} 不存在，${destName} 将指向 404`)
    continue
  }
  if (!existsSync(dest)) {
    copyFileSync(src, dest)
    console.log(`演示视频已就位：/uploads/demo/video/${destName}`)
  }
  // 海报：视频封面直接给一张 SVG（<video poster> 接受任何图片 URL）
  const posterPath = VIDEO_DIR + destName.replace('.mp4', '-poster.svg')
  if (!existsSync(posterPath)) {
    // 4 支新视频的封面已经随仓库放在 data/demo-videos/*-poster.svg，直接复制；
    // 老的 demo.mp4 没有对应文件，就地生成兜底封面。
    const srcPoster = path('./data/demo-videos/' + destName.replace('.mp4', '-poster.svg'))
    if (existsSync(srcPoster)) {
      copyFileSync(srcPoster, posterPath)
    } else {
      writeFileSync(
        posterPath,
        `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1f2430"/>
      <stop offset="1" stop-color="#3d3347"/>
    </linearGradient>
  </defs>
  <rect width="800" height="500" fill="url(#g)"/>
  <circle cx="400" cy="238" r="52" fill="rgba(255,255,255,0.14)"/>
  <path d="M384 208 L384 268 L436 238 Z" fill="#fff"/>
  <text x="400" y="336" text-anchor="middle" font-family="sans-serif" font-size="24"
        fill="rgba(255,255,255,0.85)">${posterLabel}</text>
</svg>`,
        'utf8'
      )
    }
  }
}

// ---------- 3. 演示用户 ----------
//
// 凭据是**公开**的：README 首屏写的就是这一组，招聘方 / 面试官拿它直接登录。
//
// 这里原来给的是随机密码，注释还写着「这些账号只能进不能登」——
// 那条注释当时是对的，但它是站在「自用」立场写的：演示数据只要长得像就行，
// 谁登进去不重要。一旦这个站要给人看，它就是最贵的一处设计错误：
// 精心造的关注图、粉丝、笔记全锁在登录墙后面，而门没有把手。
//
// 所以现在：邮箱固定、密码固定、**已存在的账号也强制拉回这组凭据**
// （老库重跑 seed 时，密码不跟着改的话 README 里那行就是错的 —— 比不写更糟）。
const DEMO_PASSWORD = process.env.DEMO_PASSWORD || 'csp-demo-2026'
const demoEmail = (i) => `demo${i + 1}@csp.local`

const insertUser = db.prepare(
  `INSERT OR IGNORE INTO users (email, password_hash, nickname) VALUES (?, ?, ?)`
)
const findUser = db.prepare('SELECT id FROM users WHERE nickname = ?')
const findEmail = db.prepare('SELECT id FROM users WHERE email = ?')
const syncPassword = db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`)
const syncEmail = db.prepare(`UPDATE users SET email = ? WHERE id = ?`)
const demoHash = bcrypt.hashSync(DEMO_PASSWORD, 10)

const userIds = []
for (const [i, nick] of NICKNAMES.entries()) {
  const email = demoEmail(i)
  const hit = findUser.get(nick)
  if (hit) {
    syncPassword.run(demoHash, hit.id)
    // 邮箱只在没被别人占着时才改，否则 UNIQUE 会把整个 seed 打挂
    const taken = findEmail.get(email)
    if (!taken || taken.id === hit.id) syncEmail.run(email, hit.id)
    userIds.push(hit.id)
    continue
  }
  insertUser.run(email, demoHash, nick)
  userIds.push(findUser.get(nick).id)
}
console.log(`演示账号就绪：${userIds.length} 个，统一密码 ${DEMO_PASSWORD}`)

// ---------- 3.5 关注关系 ----------
// 没有关注图的话，关注流 / 粉丝列表 / 推荐关注全是空的，演示时看不出效果。
// 这里手工编一张：0 号（一只柚子）是「主视角」，他关注了大部分人，
// 另外几个人之间也互相关注，好让粉丝数不是清一色的 0。
// （0 自己不关注任何人，这样「我的关注」和「我的粉丝」是两个不同的数）
const FOLLOWS = [
  [0, 1],
  [0, 2],
  [0, 3],
  [0, 4],
  [0, 5],
  [1, 0],
  [1, 2],
  [1, 4],
  [2, 0],
  [2, 3],
  [3, 1],
  [3, 5],
  [4, 0],
  [4, 3],
  [5, 0],
  [5, 2],
  [5, 4]
]
// 先清掉演示用户之间的旧关注，保证重复执行幂等
db.prepare(
  `DELETE FROM follows
    WHERE follower_id IN (${userIds.map(() => '?').join(',')})
      AND followee_id IN (${userIds.map(() => '?').join(',')})`
).run(...userIds, ...userIds)

const insertFollow = db.prepare(
  `INSERT OR IGNORE INTO follows (follower_id, followee_id) VALUES (?, ?)`
)
let followCount = 0
for (const [a, b] of FOLLOWS) {
  if (a === b) continue
  insertFollow.run(userIds[a], userIds[b])
  followCount++
}
console.log(`关注关系就绪：${followCount} 条`)

// ---------- 4. 笔记：图片与频道严格对应 ----------
const POSTS = [
  // 穿搭
  { tag: '穿搭', c: '衣柜只剩 12 件｜早上再也没站在衣柜前发呆 😭', i: ['d2', 'd14'], u: 0 },
  { tag: '穿搭', c: '今年最好用的叠穿公式｜内搭短+廓形外套，直筒裤收尾', i: ['d3'], u: 1 },
  { tag: '穿搭', c: '155 小个子避雷｜这 3 种裤型真的显矮 10cm', i: ['d4'], u: 2 },
  { tag: '穿搭', c: '风衣别只配牛仔裤！这 5 套我穿了一整季 🧥', i: ['d3', 'd2'], u: 5 },

  // 美食
  { tag: '美食', c: '3 块钱复刻楼下 28 的燕麦拿铁｜打工人续命 ☕', i: ['d1'], u: 2 },
  { tag: '美食', c: '周末备餐 2 小时｜工作日再也没为吃啥搏斗过', i: ['d6', 'd5'], u: 3 },
  { tag: '美食', c: '空气炸锅 15 分钟夜宵｜香味把室友从房间勾出来', i: ['d7'], u: 0 },
  { tag: '美食', c: '去了 6 次才敢写｜这家店到底值不值得排队', i: ['d8'], u: 4 },
  { tag: '美食', c: '一周备餐不重样｜食材清单一次列清楚 🥗', i: ['d5', 'd6'], u: 5 },

  // 旅行
  { tag: '旅行', c: '不出城 city walk｜这条路线随便拍都是机位 📷', i: ['d11'], u: 1 },
  { tag: '旅行', c: '走过这条白拱廊｜终于懂为啥有人专程来', i: ['d13'], u: 4 },
  { tag: '旅行', c: '出差行李越收越轻｜最后固定成这 9 样 🧳', i: ['d11', 'd13'], u: 3 },

  // 健身
  { tag: '健身', c: '肩颈僵硬别硬扛｜睡前 3 个动作救回来 🧘', i: ['d24'], u: 0 },
  { tag: '健身', c: '健身满 30 天｜体重只掉 2 斤，但我决定继续', i: ['d25'], u: 5 },
  { tag: '健身', c: '新手第一次进健身房｜没请私教也练明白了', i: ['d26'], u: 2 },
  { tag: '健身', c: '通勤顺便骑车，风大的时候记得戴头盔', i: ['d27'], u: 1 },

  // 职场
  { tag: '职场', c: '应届生第一份工作，这 5 件事越早做越好', i: ['d17'], u: 1 },
  { tag: '职场', c: '团队协作工具怎么选，我们踩过的坑都在这', i: ['d18', 'd19'], u: 3 },
  { tag: '职场', c: '面试被问「你有什么想问我们」，其实是在考你', i: ['d20'], u: 4 },
  { tag: '职场', c: '实习期最后一天才发现，我早该这样记录工作', i: ['d19'], u: 0 },

  // 家居
  { tag: '家居', c: '10㎡ 出租屋改造，没打孔没换地板，退租还能还原', i: ['d10'], u: 5 },
  { tag: '家居', c: '出租屋厨房灯光改造：显色 + 亮度 + 色温三项搞定', i: ['d9'], u: 0 },

  // 游戏
  { tag: '游戏', c: '新手入坑前必看的 5 个设定，别再裸装硬打了', i: ['d30', 'd31'], u: 4 },
  { tag: '游戏', c: '手柄比键鼠强在哪？换了三个月我给个真实对比', i: ['d32'], u: 2 },
  { tag: '游戏', c: '周末通宵三小时，这几款联机游戏不坑队友', i: ['d33'], u: 1 },
  { tag: '游戏', c: '复古主机情怀党，客厅摆一台真的会上瘾', i: ['d35'], u: 5 },
  { tag: '游戏', c: '独立游戏推荐｜这三款通关后我愣了很久', i: ['d36'], u: 3 },

  // 影视
  { tag: '影视', c: '周末刷完这部冷门剧，结局看完愣了十分钟', i: ['d29'], u: 2 },
  { tag: '影视', c: '今年最被低估的三部剧，评分都不到 7.5', i: ['d29'], u: 4 },

  // 彩妆
  { tag: '彩妆', c: '黄黑皮闭眼入的 4 支口红｜显白不拔干，通勤能扛一天', i: ['d15'], u: 5 },
  { tag: '彩妆', c: '化妆 8 年才明白：底妆薄比厚好看一百倍', i: ['d16'], u: 0 },

  // 情感
  { tag: '情感', c: '谈了一年才发现不合的三个信号，第一个最容易忽略', i: ['d21'], u: 1 },
  { tag: '情感', c: '开始独居后，我终于学会了跟自己的情绪相处', i: ['d23'], u: 3 },

  // 视频
  { tag: '视频', c: '用手机拍出电影感，记住这 3 个设置就够了', i: ['d12'], u: 5 },
  { tag: '视频', c: '剪辑新手最容易犯的 5 个毛病，第 3 个我改了半年', i: ['d12'], u: 2 },

  // 推荐
  { tag: '推荐', c: '认真整理了一份「今年买过最值的东西」清单', i: ['d22'], u: 0 },
  { tag: '推荐', c: '每天 20 分钟，这 6 件小事改变了我的生活节奏', i: ['d10', 'd9'], u: 1 },
  { tag: '推荐', c: '换了 5 台键盘之后，我说说打字到底值不值得折腾', i: ['d20'], u: 3 },
  { tag: '推荐', c: '把桌面清空之后，我的工作效率肉眼可见地提升了', i: ['d20', 'd22'], u: 5 }
]

const insertPost = db.prepare(
  `INSERT INTO posts (user_id, content, image_urls, image_thumbs, topic_tag, created_at)
   VALUES (?, ?, ?, ?, ?, datetime('now', ?))`
)
const lastId = db.prepare('SELECT last_insert_rowid() AS id')
const like = db.prepare('INSERT OR IGNORE INTO likes (user_id, post_id) VALUES (?, ?)')
const favorite = db.prepare('INSERT OR IGNORE INTO favorites (user_id, post_id) VALUES (?, ?)')

let n = 0
let noImage = 0
for (const p of POSTS) {
  const urls = imgs(...p.i)
  if (!urls) noImage++
  insertPost.run(userIds[p.u], p.c, urls, imgThumbs(...p.i), p.tag, `-${n * 41} minutes`)
  n++
  const id = lastId.get().id
  // 给部分笔记补点赞，让首页数字不至于全是 0
  if (n % 3 !== 0) {
    like.run(userIds[(p.u + 1) % userIds.length], id)
  }
  if (n % 4 === 0) {
    like.run(userIds[(p.u + 2) % userIds.length], id)
  }
}

const total = db.prepare('SELECT COUNT(*) AS c FROM posts').get().c
const withImg = db
  .prepare(`SELECT COUNT(*) AS c FROM posts WHERE image_urls IS NOT NULL AND image_urls != '[]'`)
  .get().c

// ---------- 视频演示笔记 ----------
// 独立于上面的 POSTS 循环：media_type/video_url 是新列，走单独一条 INSERT，
// 失败也不影响前面的图文数据（老库没迁移成功时给出人话提示）。
//
// 2026-12-04：4 支不同画面的原创短视频，不再是一支兔子视频改 5 个标题。
// 标题用小红书风格的「具体场景 + 情绪钩子」。
// 注意：topic_tag 不用「视频」而用真实频道名。
// 推荐打分里 topic 命中占大头，tag='视频' 不在任何人的兴趣画像里，
// 4 支新片会被排到快照 rank 27+（首屏 12 条根本看不到）。
// 视频是承载形式，不是内容主题 —— 咖啡就该归美食。
const VIDEO_NOTES = [
  ['coffee', '美食', '3 块钱的燕麦拿铁｜倒咖啡那一层分层真的看呆了 ☕',
   '早上试了一次「先冰 → 再燕麦奶 → 最后沿杯壁慢注咖啡」，分层比店里还好看。\n\n拍了 5 秒记录咖啡缓慢沉下去的过程，比成品还让人满足。关键是慢，沿杯壁贴着倒，直接冲进去就变成一整杯颜色了。\n\n成本：黑咖啡 1.5 + 燕麦奶 1.5，楼下同款 28。'],
  ['dandelion', '旅行', '10 秒短片｜风吹散蒲公英那半秒，我按了录制 🎥',
   '不是什么大片，就是周末在河边用手机拍的 10 秒。风来的时候蒲公英全散了，那一瞬间突然觉得值得按下录制键。\n\n心得：别急着移动镜头。固定住，让被拍的东西自己动，画面反而更有力量。我一开始追着拍了七八条，全糊了。\n\n没有调色，原声里还有风声和远处车流。这种不完美的现场感，后期加什么滤镜都做不出来。'],
  ['desk', '家居', '桌面归位那 5 秒｜强迫症看完直接舒适了 🧹',
   '周末收拾书桌，顺手拍了段归位的视频。\n\n散了一桌的书、笔记本、数据线，一件件放回固定位置的过程，比收拾完的成品还解压。吸引我的不是「整齐」，是每样东西都有自己该在的地方。\n\n收纳方法大家都懂，卡住的是「从哪开始」。我的做法是只收桌面这一层，不碰抽屉——5 分钟能做完的事才容易坚持。'],
  ['seaside', '旅行', '海边清晨的 5 秒｜浪花声比白噪音还好用 🌊',
   '出差早起，酒店离海很近，就走过去坐了一会儿。\n\n录了 5 秒：浪花一遍遍推上来又退回去，远处天是粉紫色的。没配乐，原声只有海浪和一点风。后来发现这段比任何白噪音 App 都能让我静下来。\n\n旅行最值钱的不是打卡的景点，是这种计划外的、什么都不用做的清晨。']
]
let written = 0
for (let i = 0; i < VIDEO_NOTES.length; i++) {
  const [name, tag, title, body] = VIDEO_NOTES[i]
  if (!existsSync(VIDEO_DIR + name + '.mp4')) continue
  try {
    db.prepare(
      `INSERT INTO posts (user_id, content, topic_tag, visibility, media_type, video_url, video_poster, created_at)
       VALUES (?, ?, ?, 'public', 'video', ?, ?, datetime('now', '+${i} minutes'))`
    ).run(
      userIds[(i + 1) % userIds.length],
      title + '\n\n' + body,
      tag,
      `/uploads/demo/video/${name}.mp4`,
      `/uploads/demo/video/${name}-poster.svg`
    )
    // 热度分：游客视角没有兴趣画像，topic/author 分都是 0，
    // 纯靠新鲜度会和另外 40 篇同分、被 id 顺序挤到 rank 27+。
    // 补 5 赞 + 2 收藏让视频进首屏（raw=11 → log1p(11)*3≈7.4 分）。
    const videoId = lastId.get().id
    for (let k = 0; k < 5; k++) {
      like.run(userIds[(k + 1) % userIds.length], videoId)
    }
    favorite.run(userIds[1], videoId)
    favorite.run(userIds[4], videoId)
    written++
  } catch (e) {
    console.log(`⚠ 视频笔记写入失败（后端 schema 可能没迁移）: ${e.message}`)
    break
  }
}
if (written) console.log(`已写入 ${written} 条视频笔记（4 支不同画面）`)
console.log(`库内共 ${total} 条，其中 ${withImg} 条有配图`)

db.close()
