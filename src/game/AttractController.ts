import {
  ATTRACT_IDLE_MS,
  attractIdleAction,
  nextAttractStage,
  type AttractMode,
} from './attractPolicy'
import { STAGES } from '../config/stages'
import type { Game } from './Game'

// ================================================================
// AttractController — 后台演示（attract mode）
//
// 规则（产品口径，决策在 attractPolicy.ts 里钉死）：
//   · 停在开始菜单 20s 无操作 → 按当前设置开一局 督战×2（Rule AI 开两车）；
//   · 前台开始菜单始终覆盖（UIState.attract 让 Presentation 强制显示菜单，
//     HUD / player 面板 / FPS 徽标隐藏）；
//   · keydown / pointerdown（触屏点按走 pointerdown）→ 立刻暂停演示：World
//     驻留成 'menu'，实体保留，菜单输入 / 覆盖层自然接管；pointermove /
//     wheel / touchstart 不算「操作」（不暂停、也不重置空闲计时）；
//   · 再停 20s → 原局继续；
//   · 离开页面（切 tab / 最小化 / 切应用：visibilitychange + blur）→ 暂停
//     正在跑的演示；回来（visible + focus）立即续跑。用户主动按键暂停的不算，
//     仍按「再停 20s」恢复；离开期间计时器到点也不做任何自动动作。
//   · 通关 → 推进下一关（走 loadStage，携带残机 / 分数 / 星级；末关绕回
//     菜单选关）；失败 → 满状态重打当前演示关。
//     演示关卡游标独立于菜单：`ui.selectedStage` 永不被演示改写（前台菜单
//     始终显示用户自己选的关），只在空闲启动新一轮时作为起点读一次。
//
// 为什么暂停用 world.state='menu' 而不是 'paused'：菜单的键盘导航与鼠标
// 点击守卫都以 state==='menu' 为前提（MenuController / MenuScreen actions），
// 置 'menu' 让整套既有菜单路径原样可用；World 生命周期由 Game 层控制器接管
// 是有先例的（probe/setup.ts 直接置 'menu'，PlaybackController 直接置
// 'playing' —— AGENTS §2.1 的文档化例外）。恢复时置回 'playing'。
//
// 录音 / 自动快照 / 音效一律在 attract 期间抑制（见 GameLoop 门禁）：演示是
// 垫场局，不能污染回放库、手动存档位与玩家的高分记录（高分保存本身已被
// `!w.spectate` 挡住）。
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

  constructor(private g: Game) {}

  /** 演示是否占用前台（running 或 paused）。UIManager / GameLoop 门禁读它。 */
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
   * 停留 20s 又会看到演示。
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
   * 计时器暂停 —— 对局期间不得在背后开演示。同时清掉演示遗留的 Rule AI
   * 输入：真实流程各自接线，残留的 `ruleInput` 会被 `liveInput2` 误当成
   * P2 输入（coop 路径）。
   */
  stopForRealGame(): void {
    const w = this.g.world
    this.mode = 'off'
    w.ui.attract = false
    this.clearTimer()
    this.g.ruleInput = null
    this.g.ruleInput2 = null
    this.g.autoFireInput = null
    this.g.simulation.clearPendingCoopToggle()
    this.g.simulation.clearPendingSpectateToggle()
    this.g.wireLiveInputs()
  }

  // ---- 用户活动 ----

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
    const ui = this.g.presentation.ui
    return {
      mode: this.mode,
      state: this.g.world.state,
      hidden: this.away(),
      snapshotBrowserOpen: ui.snapshotBrowser.isOpen(),
      replayBrowserOpen: ui.replayBrowser.isOpen(),
      controlsOpen: ui.isControlsOpen(),
      playbackActive: !!this.g.playback,
      probeActive: this.g.probe.isActive,
    }
  }

  // ---- 启动 / 暂停 / 恢复 / 终局 ----

  /**
   * 开一局后台演示：fresh seed → 当前难度/主题/演示关卡 → 督战双玩家。
   * `startGame` 会把即时 spectate 标志清回 false（World.startGame 的既有语义），
   * 所以装配放在 `startGame` **之后**做一次即可：既立起即时标志（第一拍就是
   * Rule AI 开车），又放好 pending 开关（Simulation 第一拍重放，双保险）。
   * 录音显式 reset 一次防止旧会话残留。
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
    // 用演示游标，而不是菜单选关 —— 通关后菜单显示保持不变。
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
    // 保险：spectate 标志在 loadStage 后本就保留；再装一次补齐输入/ P2 接线。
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
