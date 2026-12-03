/**
 * 侧栏药丸指示器的位置计算
 *
 * 纯函数单测，不挂载 Element Plus 菜单：jsdom 里 getBoundingClientRect
 * 恒为 0，挂载了也测不出「量对位置」这件事。这里自己造 DOM + 打桩 rect，
 * 把真正容易错的两件事钉住：
 * 1. 用 data-nav-index 对而不是按下标 —— 登录态一变菜单项数量就变
 * 2. 两个 rect 相减消掉页面滚动偏移
 */

import { describe, it, expect } from 'vitest'
import { measurePill, pillStyle } from '@/utils/pill-indicator'

/** 造一个容器 + 若干菜单项，rect 用固定数值打桩 */
function makeMenu(activeIndex: string, scrollTop = 0) {
  const container = document.createElement('ul')
  const paths = ['/', '/publish', '/messages', '/profile/me']
  for (const path of paths) {
    const li = document.createElement('li')
    li.className = 'el-menu-item'
    li.dataset.navIndex = path
    container.appendChild(li)
  }
  container.getBoundingClientRect = () =>
    ({
      top: 100 - scrollTop,
      height: 200,
      left: 0,
      right: 200,
      bottom: 300 - scrollTop,
      width: 200,
      x: 0,
      y: 100 - scrollTop,
      toJSON: () => ({})
    }) as DOMRect
  // 每项 42px 高、2px 间隔，从容器顶部 8px 开始
  Array.from(container.children).forEach((li, i) => {
    li.getBoundingClientRect = () =>
      ({
        top: 108 + i * 44 - scrollTop,
        height: 42,
        left: 0,
        right: 200,
        bottom: 150 + i * 44 - scrollTop,
        width: 200,
        x: 0,
        y: 108 + i * 44 - scrollTop,
        toJSON: () => ({})
      }) as DOMRect
  })
  return container
}

describe('measurePill', () => {
  it('按 data-nav-index 找 active 项，不靠下标', () => {
    const menu = makeMenu('/messages')
    expect(measurePill(menu, '/messages')).toEqual({ top: 8 + 2 * 44, height: 42 })
  })

  it('页面滚动后两个 rect 相减，位置依然准确', () => {
    const menu = makeMenu('/profile/me', 300)
    // 不是 108+3*44-300 = -24 这种绝对值，而是相对容器的 8+3*44
    expect(measurePill(menu, '/profile/me')).toEqual({ top: 8 + 3 * 44, height: 42 })
  })

  it('active 项不在菜单里（登录态变化中途）返回 null，不把药丸闪到 0,0', () => {
    const menu = makeMenu('/')
    expect(measurePill(menu, '/settings')).toBeNull()
    expect(measurePill(menu, '')).toBeNull()
    expect(measurePill(null, '/')).toBeNull()
  })

  it('自定义 itemSelector 生效（测试替身用 stub class）', () => {
    const menu = document.createElement('ul')
    const item = document.createElement('div')
    item.className = 'el-menu-item-stub'
    item.dataset.navIndex = '/publish'
    menu.appendChild(item)
    menu.getBoundingClientRect = () => ({ top: 50, ...{} }) as DOMRect
    item.getBoundingClientRect = () => ({ top: 62, height: 42 }) as DOMRect
    expect(measurePill(menu, '/publish', '.el-menu-item-stub')).toEqual({ top: 12, height: 42 })
  })
})

describe('pillStyle', () => {
  it('量到位置时输出 transform/height/opacity，交给 CSS spring 滑过去', () => {
    expect(pillStyle({ top: 96, height: 42 })).toEqual({
      transform: 'translateY(96px)',
      height: '42px',
      opacity: 1
    })
  })

  it('没量到或高度为 0 时透明收起，不在左上角留一块', () => {
    expect(pillStyle(null).opacity).toBe(0)
    expect(pillStyle({ top: 0, height: 0 }).opacity).toBe(0)
  })

  it('小数位置四舍五入，避免亚像素抖动', () => {
    expect(pillStyle({ top: 95.6, height: 41.8 })).toEqual({
      transform: 'translateY(96px)',
      height: '42px',
      opacity: 1
    })
  })
})
