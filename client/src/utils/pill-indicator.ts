/**
 * 导航药丸指示器的纯计算。
 *
 * beUI 的 shared layoutId 思路在 Vue/CSS 里的落地方式：
 * 不用 framer-motion，只放**一个**绝对定位药丸，量出当前 active 项
 * 相对菜单容器的位置，写进 transform；靠 CSS spring 缓动滑过去。
 * 元素在不同状态间是同一个 DOM 节点在移动，不是销毁重建 —— 这就是
 * 「shared layoutId」的视觉本质：create/destroy 做不到连续滑动。
 *
 * 纯函数是为了让单测能喂假 rect，不必挂载整套 Element Plus 菜单
 * （jsdom 里所有 offsetTop/height 都是 0，挂载了也测不出位置计算）。
 */

export interface PillRect {
  /** active 项顶边相对容器顶边的距离（px） */
  top: number
  /** active 项自身高度（px） */
  height: number
}

/**
 * 从菜单 DOM 里量出 active 项的位置。
 *
 * @param container 菜单容器（el-menu 的根 ul）
 * @param activeIndex 当前 active 项的 index（这里用 nav path）
 * @param itemSelector 菜单项选择器；传出去是为了测试能喂自己的 DOM 结构
 */
export function measurePill(
  container: HTMLElement | null,
  activeIndex: string,
  itemSelector = '.el-menu-item'
): PillRect | null {
  if (!container || !activeIndex) return null
  const items = Array.from(container.querySelectorAll<HTMLElement>(itemSelector))
  // 用 data-nav-index 对，而不是 nth-child：菜单项会随登录态增减
  // （未登录时 5 项，登录后 7 项），按下标对会错位。
  const target = items.find((el) => el.dataset.navIndex === activeIndex)
  if (!target) return null

  const containerTop = container.getBoundingClientRect().top
  const targetRect = target.getBoundingClientRect()
  // getBoundingClientRect 含页面滚动偏移，两个相减正好抵消
  return {
    top: targetRect.top - containerTop,
    height: targetRect.height
  }
}

/** 把测量结果转成可直接绑到 style 的对象。没量到时透明，避免药丸闪在 (0,0) */
export function pillStyle(rect: PillRect | null): Record<string, string | number> {
  if (!rect || rect.height <= 0) {
    return { transform: 'translateY(0px)', height: '0px', opacity: 0 }
  }
  return {
    transform: `translateY(${Math.round(rect.top)}px)`,
    height: `${Math.round(rect.height)}px`,
    opacity: 1
  }
}
