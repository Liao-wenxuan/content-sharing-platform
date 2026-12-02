/**
 * 详情页「←」返回钮的来处判断
 *
 * 这个判断单独抽成纯函数测，而不是挂载整页：
 * 详情页依赖 posts / comments / viewHistory / favorite / follow 五六个 API，
 * 为了测一行 history.state 判断全部 mock 一遍，测试比被测代码长十倍，
 * 而且任何一个 API 改签名都会让它误报红。
 *
 * 钉住的真实行为：
 * - 从站内点进来（个人页 / 首页 / 搜索）→ history.state.back 有值 → back() 回真正的来处
 * - 直接打开链接或外站跳进来 → back 为 null → 兜底 push('/')，不把人送出站
 * - history.length > 1 不能当判据：直开链接时它也 >1
 */

import { describe, it, expect } from 'vitest'
import { hasInAppHistory } from '@/utils/navigation'

describe('hasInAppHistory', () => {
  it('站内导航留下的 back 字段 → 有来处，可以 back()', () => {
    // Vue Router 从个人页 push 到详情后，history.state 实测长这样
    expect(
      hasInAppHistory({
        back: '/profile/me',
        current: '/post/1129',
        forward: null,
        replaced: false,
        position: 3,
        scroll: null
      })
    ).toBe(true)
  })

  it('直接打开链接时 back 为 null → 没来处，必须兜底回首页', () => {
    expect(
      hasInAppHistory({
        back: null,
        current: '/post/1129',
        forward: null,
        replaced: true,
        position: 1,
        scroll: null
      })
    ).toBe(false)
  })

  it('state 为 null 或非对象时不炸，一律当作没来处', () => {
    expect(hasInAppHistory(null)).toBe(false)
    expect(hasInAppHistory(undefined)).toBe(false)
    expect(hasInAppHistory('')).toBe(false)
    expect(hasInAppHistory({})).toBe(false)
  })

  it('back 是对象/数字等真值时也算有来处（不假设一定是字符串路径）', () => {
    // Vue Router 的 back 在不同版本可能是位置编号，不该用 typeof === 'string' 卡死
    expect(hasInAppHistory({ back: 2 })).toBe(true)
    expect(hasInAppHistory({ back: { name: 'home' } })).toBe(true)
  })
})
