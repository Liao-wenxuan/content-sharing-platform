/**
 * 判断 history.state 里有没有「站内来处」。
 *
 * 为什么不用 window.history.length > 1：
 * 直接打开链接、从外站跳进来时 length 也 >1，拿它当"有来处"会把人
 * router.back() 送出站。Vue Router 在 history.state.back 里记着真正的
 * 站内上一页（实测：站内 push 后是 '/profile/me'，直开链接时是 null）。
 *
 * 抽成纯函数是为了单测能直接喂 state，不用挂载整页 mock 十几个 API。
 */
export function hasInAppHistory(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    'back' in state &&
    (state as { back: unknown }).back != null
  )
}
