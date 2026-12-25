/** panel/countdown.ts — 到点倒数 + 取消（askFinish 状态独立成小工厂，行为不变）。 */
export interface CountdownHandle {
  countdown(text: string, seconds: number): Promise<boolean>
  /** 取消进行中的倒计时（销毁 / 新倒计时覆盖时调用）。 */
  cancel(): void
}

export function createCountdown(
  ask: HTMLElement,
  askText: HTMLElement,
  askCancel: HTMLElement,
  before?: () => void,
): CountdownHandle {
  let askFinish: ((ok: boolean) => void) | null = null

  function countdown(text: string, seconds: number): Promise<boolean> {
    before?.()
    askFinish?.(false) // 同拍只留一个倒计时（新的覆盖旧的）
    ask.hidden = false
    let left = Math.max(0, Math.floor(seconds))
    askText.textContent = left > 0 ? `${text}（${left}s）` : text
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setInterval> | null = null
      const finish = (ok: boolean): void => {
        if (askFinish !== finish) return
        askFinish = null
        if (timer !== null) clearInterval(timer)
        ask.hidden = true
        askCancel.removeEventListener('click', onCancel)
        resolve(ok)
      }
      const onCancel = (): void => finish(false)
      askFinish = finish
      askCancel.addEventListener('click', onCancel)
      if (left <= 0) {
        finish(true)
        return
      }
      timer = setInterval(() => {
        left -= 1
        if (left <= 0) {
          finish(true)
          return
        }
        askText.textContent = `${text}（${left}s）`
      }, 1000)
    })
  }

  return {
    countdown,
    cancel() {
      askFinish?.(false)
    },
  }
}
