import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ATTRACT_IDLE_MS,
  attractIdleAction,
  attractTerminalAction,
  nextAttractStage,
  type AttractEnv,
} from '../src/game/attractPolicy'
import type { GameState } from '../src/types'
import { createUIState } from '../src/game/UIState'
import { World } from '../src/game/World'

/**
 * 后台演示（attract mode）策略表。
 *
 * 计时器/监听器/DOM 都在 AttractController（不可无头实例化），所以把「什么条件下
 * 启动 / 恢复 / 不动」和「终局是否重启」两个决策抽成纯函数钉在这里 —— 与
 * tests/recovery-screen-flow.test.ts（uiFlowGates）、tests/probe-lifecycle.test.ts
 * 同一套路：决策是纯的，接线被源码守卫/集成验证。
 */

const base: AttractEnv = {
  mode: 'off',
  state: 'menu',
  hidden: false,
  snapshotBrowserOpen: false,
  replayBrowserOpen: false,
  controlsOpen: false,
  playbackActive: false,
  probeActive: false,
}

describe('attract idle policy', () => {
  it('空闲阈值 = 20s', () => {
    expect(ATTRACT_IDLE_MS).toBe(20_000)
  })

  it('初始菜单空闲 → 启动演示', () => {
    expect(attractIdleAction(base)).toBe('start')
  })

  it('演示暂停中再空闲 → 恢复演示（继续，不重开）', () => {
    expect(attractIdleAction({ ...base, mode: 'paused' })).toBe('resume')
  })

  it('演示运行中 → 不动（运行中不会被 activity 之外的东西打断）', () => {
    expect(attractIdleAction({ ...base, mode: 'running' })).toBe('none')
  })

  it('非菜单状态一律不动（不能打断真实游戏 / 结算 / 恢复）', () => {
    const states: GameState[] = [
      'playing',
      'paused',
      'stageclear',
      'gameover',
      'victory',
      'recovery',
    ]
    for (const state of states) {
      expect(attractIdleAction({ ...base, state })).toBe('none')
    }
  })

  it('有前台 Modal / 回放 / 探针时不动（不抢前台、不在后台偷偷跑）', () => {
    expect(attractIdleAction({ ...base, snapshotBrowserOpen: true })).toBe('none')
    expect(attractIdleAction({ ...base, replayBrowserOpen: true })).toBe('none')
    expect(attractIdleAction({ ...base, controlsOpen: true })).toBe('none')
    expect(attractIdleAction({ ...base, playbackActive: true })).toBe('none')
    expect(attractIdleAction({ ...base, probeActive: true })).toBe('none')
    // 暂停中的演示同样不被恢复（例如回放浏览器打开着）。
    expect(attractIdleAction({ ...base, mode: 'paused', replayBrowserOpen: true })).toBe('none')
  })

  it('页面离开（切 tab / 切应用）期间不做任何自动动作', () => {
    // 即使满足启动条件，离开时也不启动；暂停中的演示也不被计时器恢复。
    expect(attractIdleAction({ ...base, hidden: true })).toBe('none')
    expect(attractIdleAction({ ...base, hidden: true, mode: 'paused' })).toBe('none')
    expect(attractIdleAction({ ...base, hidden: true, mode: 'running' })).toBe('none')
  })
})

describe('attract terminal policy', () => {
  it('通关（进入 stageclear 的那一拍）→ advance：进入下一关', () => {
    expect(attractTerminalAction('stageclear', 'playing')).toBe('advance')
  })

  it('失败（进入 gameover 的那一拍）→ retry：重打当前演示关', () => {
    expect(attractTerminalAction('gameover', 'playing')).toBe('retry')
  })

  it('持续停在终局态 → 不重复触发（只在这条边沿上动作一次）', () => {
    expect(attractTerminalAction('stageclear', 'stageclear')).toBeNull()
    expect(attractTerminalAction('gameover', 'gameover')).toBeNull()
  })

  it('正常游戏中 / 其它转换 → 无动作', () => {
    expect(attractTerminalAction('playing', 'menu')).toBeNull()
    expect(attractTerminalAction('playing', 'stageclear')).toBeNull()
    expect(attractTerminalAction('victory', 'playing')).toBeNull()
  })
})

describe('nextAttractStage（演示关卡游标）', () => {
  it('通关推进到下一关', () => {
    expect(nextAttractStage(0, 35, 0)).toBe(1)
    expect(nextAttractStage(33, 35, 7)).toBe(34)
  })

  it('打通最后一关 → 绕回菜单选关（home），而不是越界', () => {
    expect(nextAttractStage(34, 35, 7)).toBe(7)
    expect(nextAttractStage(34, 35, 0)).toBe(0)
  })
})

/**
 * 接线守卫（同 tests/probe-lifecycle.test.ts 的套路）：决策在纯模块里，
 * 调用点必须真的消费它 —— 防止有人把判定重新内联回 GameLoop / 控制器。
 */
describe('wiring — 调用点使用被测策略', () => {
  const ROOT = join(import.meta.dir, '..')
  const LOOP = readFileSync(join(ROOT, 'src/game/GameLoop.ts'), 'utf8')
  const CONTROLLER = readFileSync(join(ROOT, 'src/game/AttractController.ts'), 'utf8')
  const UIMANAGER = readFileSync(join(ROOT, 'src/presentation/ui/UIManager.ts'), 'utf8')
  const GAME = readFileSync(join(ROOT, 'src/game/Game.ts'), 'utf8')
  const SIMEFF = readFileSync(join(ROOT, 'src/game/SimulationEffects.ts'), 'utf8')
  const GAMEMENU = readFileSync(join(ROOT, 'src/game/GameMenu.ts'), 'utf8')

  it('空闲动作与终局动作都路由到 attractPolicy', () => {
    expect(CONTROLLER).toContain('attractIdleAction(')
    expect(LOOP).toContain('attractTerminalAction(')
    expect(LOOP).toMatch(/attractTerminalAction\([\s\S]{0,300}handleTerminal\(/)
    // 演示关卡推进走纯函数，且启动用 demoStage 而不是菜单选关。
    expect(CONTROLLER).toContain('nextAttractStage(')
    expect(CONTROLLER).toContain('startGame(w.difficultyKey, w.themeKey, this.demoStage)')
    // 通关推进走 loadStage（携带残机/分数），不是一切重来。
    expect(CONTROLLER).toContain('w.loadStage(this.demoStage)')
    // 前台菜单选关永不被演示改写（只允许读，不允许写）。
    expect(CONTROLLER).not.toContain('ui.selectedStage =')
  })

  it('演示期间录音 / 自动快照被门禁（不得污染回放库与存档）', () => {
    expect(LOOP).toContain('!this.g.attract.isActive')
  })

  it('演示期间不保存高分（不再依赖 w.spectate 隐形，显式挡 world.ui.attract）', () => {
    expect(SIMEFF).toContain('!w.ui.attract')
  })

  it('UIManager 用 world.ui.attract 强制菜单屏并隐藏 FPS', () => {
    expect(UIMANAGER).toContain('world.ui.attract')
  })

  it('演示装配走 ensureDualSpectate（固定 X2）；暂停不恢复任何用户设置（无耦合）', () => {
    const start = GAME.indexOf('ensureDualSpectate(): void {')
    expect(start).toBeGreaterThan(-1)
    const body = GAME.slice(start, GAME.indexOf('\n  }', start))
    expect(body).not.toContain('setSpectateState')
    expect(body).not.toContain('controlCenter')
    // 演示自己初始化自己：启动 / 推进 / 恢复都装 X2。
    expect(CONTROLLER).toMatch(/private launchDemo[\s\S]{0,900}ensureDualSpectate\(\)/)
    expect(CONTROLLER).toMatch(/private resumeDemo[\s\S]{0,600}ensureDualSpectate\(\)/)
    // 暂停只是驻留：不做快照/恢复（用户配置在 userModes，独立存放）。
    expect(CONTROLLER).not.toContain('restoreUserModes')
    expect(CONTROLLER).toMatch(
      /userModes: UserBattleModes = \{ spectate: false, dual: false, coop: false \}/,
    )
  })

  it('演示占用期间点「督战/躺赢」只改用户配置（Game 拦截 → controller）', () => {
    expect(GAME).toContain('this.attract.handleSpectateCycle()')
    expect(GAME).toContain('this.attract.handleCoopToggle()')
    expect(CONTROLLER).toMatch(/handleSpectateCycle\(\)[\s\S]{0,900}setSpectateState\(/)
    expect(CONTROLLER).toMatch(/handleCoopToggle\(\)[\s\S]{0,900}setCoopState\(/)
  })

  it('NEW GAME：initUserGame 用 userModes 独立初始化世界（与演示无关）', () => {
    expect(CONTROLLER).toMatch(
      /initUserGame\(\): void \{[\s\S]{0,300}applyUserModes\(this\.userModes\)/,
    )
    // 只有 NEW GAME 走它；RESUME / 回放 / 探针保持各自的状态来源。
    expect(GAMEMENU).toContain('this.g.attract.initUserGame()')
    expect(GAME).toContain('recordUserModesFromWorld')
    expect(GAME).toContain('this.attract.recordUserModesFromWorld()')
  })

  it('页面离开/回来：监听 visibilitychange + blur/focus，离开暂停、回来续跑', () => {
    expect(CONTROLLER).toContain("addEventListener('visibilitychange'")
    expect(CONTROLLER).toContain("addEventListener('blur'")
    expect(CONTROLLER).toContain("addEventListener('focus'")
    // 自动暂停标记区分「离开导致」与「用户主动暂停」。
    expect(CONTROLLER).toContain('pausedByLeave')
  })

  it('暂停只是驻留（不写世界、不恢复用户设置），回来重新装 X2', () => {
    expect(CONTROLLER).toMatch(/private pauseDemo[\s\S]{0,700}w\.state = 'menu'/)
    expect(CONTROLLER).toMatch(/private resumeDemo[\s\S]{0,600}ensureDualSpectate\(\)/)
    // pauseDemo 体内不得出现 applyUserModes / setSpectateState（那是耦合）。
    const start = CONTROLLER.indexOf('private pauseDemo(): void {')
    const body = CONTROLLER.slice(start, CONTROLLER.indexOf('\n  }', start))
    expect(body).not.toContain('applyUserModes')
    expect(body).not.toContain('setSpectateState')
  })

  it('活动口径 = keydown + pointerdown（移动鼠标 / 滚轮 / 触摸滑动不算操作）', () => {
    expect(CONTROLLER).toContain("addEventListener('keydown'")
    expect(CONTROLLER).toContain("addEventListener('pointerdown'")
    expect(CONTROLLER).not.toContain("'pointermove'")
    expect(CONTROLLER).not.toContain("'wheel'")
    expect(CONTROLLER).not.toContain("'touchstart'")
  })
})

describe('attract 标志的默认值与生命周期', () => {
  it('createUIState 默认不启用演示', () => {
    expect(createUIState().attract).toBe(false)
  })

  it('World.resetToMenu 复位 attract（回到菜单即让位真实流程）', () => {
    const w = new World()
    w.ui.attract = true
    w.resetToMenu()
    expect(w.ui.attract).toBe(false)
  })
})

/**
 * 演示「通关携带残机/分数进入下一关」依赖的就是 World.loadStage 的既有语义
 * （与真实对局过关同一条路径）。这里把它钉住，防止将来 loadStage 改成重开
 * 语义时演示悄悄变成每关满状态重打。
 */
describe('attract 推进语义依据（World.loadStage 过关携带）', () => {
  it('过关保留分数 / 残机 / 星级，并按残机重开玩家', () => {
    const w = new World()
    w.startGame('classic', 'modern', 0)
    w.score = 1234
    w.lives = 2
    w.playerLevel = 2
    w.loadStage(1)
    expect(w.stageIndex).toBe(1)
    expect(w.state).toBe('playing')
    expect(w.score).toBe(1234)
    expect(w.lives).toBe(2)
    expect(w.playerLevel).toBe(2)
    expect(w.player).not.toBeNull()
  })

  it('督战双玩家：P2 按剩余命在新关重生；没命则不上场', () => {
    const w = new World()
    w.startGame('classic', 'modern', 0)
    w.spectateDual = true
    w.enablePlayer2()
    expect(w.player2).not.toBeNull()
    w.loadStage(1)
    expect(w.player2).not.toBeNull() // lives2 > 0 ⇒ 重生

    w.disablePlayer2()
    w.loadStage(2)
    expect(w.player2).toBeNull() // lives2 = 0 ⇒ 不上场
  })
})
