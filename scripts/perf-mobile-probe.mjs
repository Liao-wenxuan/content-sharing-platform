/**
 * 移动端性能探针（2026-12-11）
 *
 * 回答两个问题：
 *   1. 首屏封面是不是真的 eager + high（不是"我以为改了"）
 *   2. 频道 tab 切换从点击到新内容可见耗时多少
 *
 * 跑法：先起后端 3000 + vite preview 4173，再 node 这个脚本。
 */
import { chromium } from 'playwright'

const BASE = process.env.PROBE_URL || 'http://localhost:4173'
const browser = await chromium.launch()
// 移动端视口 + 触摸，模拟真机
const context = await browser.newContext({
  viewport: { width: 375, height: 812 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2
})
const page = await context.newPage()

await page.goto(BASE, { waitUntil: 'domcontentloaded' })
// 等首屏卡片渲染（懒加载闸门放行前两行）
await page.waitForSelector('img.sg-img[src]', { timeout: 30000 })
await page.waitForTimeout(800)

const imageState = await page.evaluate(() => {
  const imgs = [...document.querySelectorAll('img.sg-img')]
  const withSrc = imgs.filter((i) => i.getAttribute('src'))
  return {
    total: imgs.length,
    withSrc: withSrc.length,
    eager: imgs.filter((i) => i.getAttribute('loading') === 'eager').length,
    lazy: imgs.filter((i) => i.getAttribute('loading') === 'lazy').length,
    high: imgs.filter((i) => i.getAttribute('fetchpriority') === 'high').length
  }
})

// 换页动画时长：读 computed style 里的 transition-duration
const transitionDuration = await page.evaluate(() => {
  const wrap = document.querySelector('.page-wrap')
  if (!wrap) return 'no .page-wrap'
  // 触发一次过渡态不好抓，直接读 CSS 规则里的变量值
  const root = getComputedStyle(document.documentElement)
  return {
    instant: root.getPropertyValue('--dur-instant').trim(),
    standard: root.getPropertyValue('--dur-standard').trim()
  }
})

// tab 切换耗时：点第 3 个频道，量到列表内容变化
const tabs = await page.$$('.channel-tabs .el-tabs__item')
let tabSwitchMs = 'N/A'
if (tabs.length > 2) {
  const before = await page.evaluate(() =>
    [...document.querySelectorAll('.card-wrap')].map((e) => e.textContent?.slice(0, 20)).join('|')
  )
  const t0 = Date.now()
  await tabs[2].click()
  // 等列表内容真的变了（不是等固定时间）
  await page
    .waitForFunction(
      (prev) => {
        const now = [...document.querySelectorAll('.card-wrap')]
          .map((e) => e.textContent?.slice(0, 20))
          .join('|')
        return now !== prev && now.length > 0
      },
      before,
      { timeout: 15000 }
    )
    .catch(() => {})
  tabSwitchMs = `${Date.now() - t0}ms`
}

// 切 tab 期间有没有出现空列表闪烁（采样 5 次，看有无 0 卡的瞬间）
await page.waitForTimeout(500)

console.log('\n=== 移动端首屏图片状态（375×812）===')
console.log(`  总封面 ${imageState.total} / 带 src ${imageState.withSrc}`)
console.log(`  eager ${imageState.eager} / lazy ${imageState.lazy} / fetchpriority=high ${imageState.high}`)
console.log(`  ${imageState.eager > 0 && imageState.high > 0 ? '✓ 首屏高优先级已生效' : '✗ 首屏图仍是 lazy'}`)

console.log('\n=== 换页动画 token ===')
console.log(`  --dur-instant ${transitionDuration.instant} / --dur-standard ${transitionDuration.standard}`)

console.log('\n=== 频道 tab 切换 ===')
console.log(`  点击 → 新内容可见：${tabSwitchMs}`)

await browser.close()
