import {
  ATTRACT_IDLE_MS,
  attractIdleAction,
  nextAttractStage,
  type AttractMode,
} from './attractPolicy'
import { STAGES } from '../config/stages'
import { t } from '../i18n'
import type { Game, UserBattleModes } from './Game'

// ================================================================
// AttractController — 后台演示（attract mode）
//
// 规则（产品口径，决策在 attractPolicy.ts 里钉死）：
//   · 停在开始菜单 20s 无操作 → 开一局固定 督战×2 的演示；
//   · 前台开始菜单始终覆盖（UIState.attract 让 Presentation 强制显示菜单，
//     HUD / player 面板 / FPS 徽标隐藏）；
//   · keydown / pointerdown（触屏点按走 pointerdown）→ 立刻暂停演示：World
//     驻留成 'menu'，实体保留，菜单输入 / 覆盖层自然接管；pointermove /
//     wheel / touchstart 不算「操作」（不暂停、也不重置空闲计时）；
//   · 再停 20s → 原局继续；
//   · 离开页面（切 tab / 最小化 / 切应用：visibilitychange + blur）→ 暂停
//     正在跑的演示；回来（visible + focus）立即续跑；
//   · 通关 → 推进下一关（走 loadStage，携带残机 / 分数 / 星级；末关绕回
//     菜单选关）；失败 → 满状态重打当前演示关。
//
// 与前台设置彻底解耦（两条独立的局，互不写入对方配置）：
//   · 用户的前置战斗模式（督战 / 躺赢）存放在**本控制器的 userModes**里，
//     由 Control Center 的切换同步（recordUserModesFromWorld）；演示期间
//     世界被置 X2 也不影响这份配置；
//   · 演示自己初始化自己：startGame + ensureDualSpectate（固定 X2），不看
//    也不改用户配置；
//   · 用户开局时（NEW GAME / RESUME → stopForRealGame）才用 userModes
//     **独立初始化**世界（Game.applyUserModes），与演示毫无共享状态；
//   · 演示暂停只是驻留（world.state='menu'），不做任何「恢复用户设置」的
//     动作 —— 那才是耦合。
//
// 录音 / 自动快照 / 音效一律在 attract 期间抑制（见 GameLoop 门禁）：演示是
// 垫场局，不能污染回放库、手动存档位与玩家的高分记录（高分保存额外由
// SimulationEffects 的 `!w.ui.attract` 挡住）。
// ================================================================

export class AttractController {
  private mode: AttractMode = 'off'
  private timer: ReturnType<typeof setTimeout> | null = null
  private attached = false
  /** 演示关卡游标（与菜单选关 ui.selectedStage 解耦；仅在空闲启动时同步）。 */
  private demoStage = 0
  /** 浏览器窗口是否失焦（切到其它应用也会触发 blur）。 */
  private windowBlurred = false
  /** 演示是被「离开页面」自动暂停的（区别于用户主动按键暂停，回来要立即续跑）。 */
  private pausedByLeave = false
  /**
   * 用户的前台战斗模式（督战 / 躺赢）。这是用户配置的**唯一存放处**：
   * 演示把世界置 X2 时不动它；开局时由 stopForRealGame → applyUserModes
   * 独立初始化到世界里。初始值 = 新页面的默认（全关）。
   */
  private userModes: UserBattleModes = { spectate: false, dual: false, coop: false }

  constructor(private g: Game) {}

  /** 演示是否占用前台（running 或 paused）。 */
  get isActive(): boolean {
    return this.mode !== 'off'
  }

  /** 演示正在跑（world.state='playing'）。 */
  get isRunning(): boolean {
    return this.mode === 'running'
  }

  /** 演示被用户操作暂停（world.state='menu'）。 */
  get isPaused(): boolean {
    return this.mode === 'paused'
  }

  // ---- 生命周期 ----

  /**
   * 注册全局活动监听并武装空闲计时器。由 LoopController.start 在
   * `input.attach` 之后调用 —— keydown 监听因此排在 Input 自己之后，
   * 触发键已被记录进 justPressed，可同帧路由给菜单。
   *
   * 「操作」口径 = keydown + pointerdown（触屏点按同样触发 pointerdown）。
   * pointermove / wheel / touchstart 不监听：只移动鼠标或滚轮不该把演示
   * 暂停下来。
   */
  attach(): void {
    if (this.attached) return
    this.attached = true
    window.addEventListener('keydown', this.onKeyDown)
    // capture：先在窗口层暂停，随后的 click 才落回「已停的游戏 + 菜单」上。
    window.addEventListener('pointerdown', this.onPointerDown, true)
    // 离开页面（切 tab / 最小化 / 切应用）暂停演示；回来继续。
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    window.addEventListener('blur', this.onWindowBlur)
    window.addEventListener('focus', this.onWindowFocus)
    this.armIdle()
  }

  detach(): void {
    if (!this.attached) return
    this.attached = false
    window.removeEventListener('keydown', this.onKeyDown)
    window.removeEventListener('pointerdown', this.onPointerDown, true)
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    window.removeEventListener('blur', this.onWindowBlur)
    window.removeEventListener('focus', this.onWindowFocus)
    this.clearTimer()
  }

  /**
   * 进入开始菜单（boot / resetToMenu）：退出演示并重新计时 —— 用户下次
   * 停留 20s 又会看到演示。（用户配置由 Game.resetToMenu 末尾刷新。）
   */
  enterMenu(): void {
    this.mode = 'off'
    this.demoStage = 0
    this.g.world.ui.attract = false
    this.clearTimer()
    this.armIdle()
  }

  /**
   * 用户开始了真实对局（NEW GAME / RESUME / 回放 / 探针）：演示彻底让位，
   * 计时器暂停。运行中被直接叫停的极端路径（拖放回放等）先驻留。世界本身
   * 由各自入口接手（快照 / 回放 / 探针），这里不做多余写入。
   */
  stopForRealGame(): void {
    if (this.mode === 'running') {
      this.mode = 'paused'
      this.g.world.state = 'menu'
    }
    this.mode = 'off'
    this.g.world.ui.attract = false
    this.clearTimer()
  }

  /**
   * NEW GAME 专用：用**用户自己的配置独立初始化**世界（与演示毫无共享状态）。
   * startGame 清标志后，pending 让第一拍仍按用户模式生效。
   */
  initUserGame(): void {
    this.g.applyUserModes(this.userModes)
  }

  // ---- 用户在演示占用期间的「配置操作」（只改用户配置，不碰驻留的世界）----

  /** 演示占用期间点控制中心「督战」：在用户配置上循环 OFF → x1 → x2 → OFF。 */
  handleSpectateCycle(): void {
    const m = this.userModes
    let toastKey: 'toast.spectateOn' | 'toast.spectateDualOn' | 'toast.spectateOff'
    if (!m.spectate) {
      m.spectate = true
      m.dual = false
      toastKey = 'toast.spectateOn'
    } else if (!m.dual) {
      m.dual = true
      toastKey = 'toast.spectateDualOn'
    } else {
      m.spectate = false
      m.dual = false
      toastKey = 'toast.spectateOff'
    }
    this.g.presentation.ui.notify(t(toastKey), 'info')
    this.g.presentation.ui.controlCenter.setSpectateState(
      !m.spectate ? 'off' : m.dual ? 'dual' : 'single',
    )
  }

  /** 演示占用期间点控制中心「躺赢」：只改用户配置（与督战互斥）。 */
  handleCoopToggle(): void {
    const m = this.userModes
    m.coop = !m.coop
    if (m.coop) {
      m.spectate = false
      m.dual = false
    }
    this.g.presentation.ui.notify(t(m.coop ? 'toast.coopOn' : 'toast.coopOff'), 'info')
    this.g.presentation.ui.controlCenter.setCoopState(m.coop)
    this.g.presentation.ui.controlCenter.setSpectateState(
      !m.spectate ? 'off' : m.dual ? 'dual' : 'single',
    )
  }

  /** 从世界同步用户配置（正常路径下世界就是用户配置的载体）。 */
  recordUserModesFromWorld(): void {
    const w = this.g.world
    this.userModes = { spectate: w.spectate, dual: w.spectateDual, coop: w.coop }
  }

  // ---- 演示活动 ----

  private onKeyDown = (_e: KeyboardEvent): void => {
    if (!this.g.running || this.g._hidden) return
    this.noteActivity()
    if (this.mode !== 'running') return
    this.pauseDemo()
    // 触发本次暂停的那一下按键直接走菜单语义（第一下 Arrow/Enter 就能导航/开局）。
    this.g.handleStateInput()
    this.g.input.endFrame()
    this.g.refreshStaticScreen()
  }

  private onPointerDown = (): void => {
    if (!this.g.running || this.g._hidden) return
    this.noteActivity()
    if (this.mode === 'running') this.pauseDemo()
  }

  // ---- 页面离开 / 回来（切 tab、最小化、切应用）----

  /** 窗口失焦 = 切到其它应用（alt-tab 不一定触发 visibilitychange）。 */
  private onWindowBlur = (): void => {
    this.windowBlurred = true
    this.refreshPresence()
  }

  private onWindowFocus = (): void => {
    this.windowBlurred = false
    this.refreshPresence()
  }

  private onVisibilityChange = (): void => {
    this.refreshPresence()
  }

  /** 页面当前是否「用户看不见」（tab 隐藏或窗口失焦）。 */
  private away(): boolean {
    return document.hidden || this.windowBlurred
  }

  /**
   * 离开 → 暂停正在跑的演示（记下是自动暂停）；回来 → 立即续跑。
   * 用户主动按键暂停的演示不算自动暂停，回来仍按「再停 20s」规则恢复。
   */
  private refreshPresence(): void {
    if (!this.g.running) return
    if (this.away()) {
      if (this.mode === 'running') {
        this.pauseDemo()
        this.pausedByLeave = true
      }
      return
    }
    if (this.pausedByLeave) {
      this.pausedByLeave = false
      this.resumeDemo()
      return
    }
    // 从后台回到前台：重新武装空闲计时（菜单到点启动 / 暂停中的演示到点续跑）。
    this.armIdle()
  }

  /** 记录活动并（重新）武装 20s 空闲计时器。 */
  private noteActivity(): void {
    this.armIdle()
  }

  private armIdle(): void {
    this.clearTimer()
    if (!this.g.running) return
    this.timer = setTimeout(() => this.onIdle(), ATTRACT_IDLE_MS)
  }

  private clearTimer(): void {
    if (this.timer === null) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private onIdle(): void {
    this.timer = null
    const action = attractIdleAction(this.env())
    if (action === 'start') {
      // 新一轮演示：从用户当前菜单选关出发（只读，不回写 ui.selectedStage）。
      this.demoStage = this.g.world.ui.selectedStage
      this.launchDemo()
    } else if (action === 'resume') {
      this.resumeDemo()
    }
  }

  /** 空闲策略的输入快照（全部来自 Game 公开字段）。 */
  private env() {
    const w = this.g.world
    const ui = this.g.presentation.ui
    return {
      mode: this.mode,
      state: w.state,
      hidden: this.away(),
      snapshotBrowserOpen: ui.snapshotBrowser.isOpen(),
      replayBrowserOpen: ui.replayBrowser.isOpen(),
      controlsOpen: ui.isControlsOpen(),
      playbackActive: !!this.g.playback,
      probeActive: this.g.probe.isActive,
    }
  }

  // ---- 启动 / 推进 / 暂停 / 恢复 / 终局 ----

  /**
   * 开一局后台演示：fresh seed → 当前难度/主题/演示关卡 → 演示自己的
   * 督战×2 初始化（startGame + ensureDualSpectate）。用户配置存在
   * userModes 里，与此完全无关。
   */
  private launchDemo(): void {
    const w = this.g.world
    this.mode = 'running'
    w.ui.attract = true
    this.g.recorder.reset()
    w.rerollSeed()
    // 清掉上一局残留的事件队列（例如通关那一拍的 stage_clear），否则重开后
    // Presentation 会再闪一下旧事件。
    w.consumeEvents()
    w.startGame(w.difficultyKey, w.themeKey, this.demoStage)
    this.g.ensureDualSpectate()
    this.g.presentation.reset()
    this.g.presentation.markNeedsRender()
    this.g.lastTime = performance.now()
    this.g.scheduleFrame()
  }

  /**
   * 通关推进：走正常进程的 `loadStage`，**携带残机 / 分数 / 星级**进入下一关
   * （P2 按 `lives2` 规则由 loadStageData 重生）。不 reroll seed —— 演示是
   * 连续的一局，不是一个一个新开局。
   */
  private advanceDemo(): void {
    const w = this.g.world
    this.mode = 'running'
    w.ui.attract = true
    // 清掉通关那一拍的残留事件（stage_clear / 爆炸），否则推进后闪一下旧事件。
    w.consumeEvents()
    w.loadStage(this.demoStage)
    // 让下一拍的关卡切换检测器把这次推进当成「换关」：重置 Rule AI 的逐关缓存
    // （centralBreachRisk / 关卡适应参数）。不置 -1 的话，检测器要等再下一拍
    // 才生效，新关第一拍会带着上一关的缓存开车。
    this.g.prevStageIndex = -1
    // 保险：补齐演示驾驶输入 / P2（loadStage 后 P2 可能因没命缺席）。
    this.g.ensureDualSpectate()
    this.g.presentation.reset()
    this.g.presentation.markNeedsRender()
    this.g.lastTime = performance.now()
    this.g.scheduleFrame()
  }

  private pauseDemo(): void {
    if (this.mode !== 'running') return
    const w = this.g.world
    this.mode = 'paused'
    // 驻留：实体保留，state='menu' 让菜单路径自然接管（见类头注释）。
    // 不动任何用户配置 —— 那份配置在 userModes 里，与驻留的世界无关。
    w.state = 'menu'
    this.g.presentation.markNeedsRender()
    this.g.presentation.updateUI(w)
    this.g.scheduleFrame()
  }

  private resumeDemo(): void {
    if (this.mode !== 'paused') return
    const w = this.g.world
    this.mode = 'running'
    w.state = 'playing'
    // 演示驾驶装回来（幂等）。
    this.g.ensureDualSpectate()
    // 暂停期间 rAF 完全停下，lastTime 已过期；清零避免恢复瞬间追帧。
    this.g.accumulator = 0
    this.g.lastTime = performance.now()
    this.g.presentation.markNeedsRender()
    this.g.scheduleFrame()
  }

  /**
   * 终局处理（由 GameLoop 的 attract 终局分支调用，此时可能正处于 stageclear /
   * gameover 的世界态）：
   *  - 'advance'（通关）→ 演示游标推进到下一关（末关绕回菜单选关），走
   *    loadStage 携带残机 / 分数继续打；
   *  - 'retry'（失败）→ 游标不动，满状态重打当前演示关。
   * 两种情况都保持 running；`ui.selectedStage` 全程不被写入。
   */
  handleTerminal(action: 'advance' | 'retry'): void {
    if (this.mode === 'off') return
    if (action === 'advance') {
      this.demoStage = nextAttractStage(
        this.demoStage,
        STAGES.length,
        this.g.world.ui.selectedStage,
      )
      this.advanceDemo()
    } else {
      this.launchDemo()
    }
  }
}
