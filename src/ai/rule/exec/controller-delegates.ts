import type { GoalController } from './controller'
import {
  opportunisticFire as opportunisticFireFn,
  cellCanShoot as cellCanShootFn,
  shotAlongHasEnemy as shotAlongHasEnemyFn,
  forwardEnemyLane as forwardEnemyLaneFn,
  sideShotProb as sideShotProbFn,
  onRoute as onRouteFn,
  sideShotBest as sideShotBestFn,
  beginTurnFire as beginTurnFireFn,
  holdTurnFire as holdTurnFireFn,
  endTurnFire as endTurnFireFn,
  blindScoreFor as blindScoreForFn,
  futureLeadScore as futureLeadScoreFn,
  crossWaitBest as crossWaitBestFn,
  crossWaitFor as crossWaitForFn,
  dodgedShotHitsBase as dodgedShotHitsBaseFn,
  tryDirectFire as tryDirectFireFn,
  preFireEntry as preFireEntryFn,
  enemyEnteringSoon as enemyEnteringSoonFn,
  nearestLaneDir as nearestLaneDirFn,
  routeOf as routeOfFn,
  routeShotTick as routeShotTickFn,
  routeLaneDir as routeLaneDirFn,
  nearLaneEnemy as nearLaneEnemyFn,
  fireGate as fireGateFn,
  laneHasEnemy as laneHasEnemyFn,
  classifyBlocked as classifyBlockedFn,
  footprintBlocked as footprintBlockedFn,
  openLaneDir as openLaneDirFn,
  clearRun as clearRunFn,
  carveLaneDir as carveLaneDirFn,
  breachWorthwhile as breachWorthwhileFn,
  committedShotCanHit as committedShotCanHitFn,
  alignedShotExists as alignedShotExistsFn,
  coverHoldTicks as coverHoldTicksFn,
  localCoverAction as localCoverActionFn,
} from './fire-control.ts'
import {
  drive as driveFn,
  driveImpl as driveImplFn,
  freezeDrive as freezeDriveFn,
  freezeStepShrinks as freezeStepShrinksFn,
  muzzleClipDir as muzzleClipDirFn,
  unlockStep as unlockStepFn,
  replan as replanFn,
} from './drive.ts'
import {
  huntLaneHold as huntLaneHoldFn,
  imminentLaneCount as imminentLaneCountFn,
  laneGate as laneGateFn,
  coverStepDir as coverStepDirFn,
  laneStepDir as laneStepDirFn,
  laneCoversFootprint as laneCoversFootprintFn,
  laneCoversLeading as laneCoversLeadingFn,
  fireStepDir as fireStepDirFn,
  holdFireUnsafe as holdFireUnsafeFn,
  fireCooldownLeftTicks as fireCooldownLeftTicksFn,
  pickSafeEntryDir as pickSafeEntryDirFn,
  safeStep as safeStepFn,
  sidestepAround as sidestepAroundFn,
} from './step-guards.ts'
import {
  updateBaseAlert as updateBaseAlertFn,
  maybeBaseFallback as maybeBaseFallbackFn,
  maybeRescueBase as maybeRescueBaseFn,
  stallCheck as stallCheckFn,
  updateDetour as updateDetourFn,
  fenceActive as fenceActiveFn,
  shielded as shieldedFn,
  standingAtGoal as standingAtGoalFn,
} from './goal-runtime.ts'
import {
  currentGoalDefend as currentGoalDefendFn,
  controllerEndgameFlankActive as endgameFlankActiveFn,
  inDefendPeriod as inDefendPeriodFn,
  defendingOnTheWay as defendingOnTheWayFn,
  defendingBottomRowTravel as defendingBottomRowTravelFn,
  travelDirOf as travelDirOfFn,
  playerEnemyDist as playerEnemyDistFn,
  baseAheadThreat as baseAheadThreatFn,
  controllerCellShootsBase as cellShootsBaseFn,
  soloHuntActive as soloHuntActiveFn,
  spatialGoal as spatialGoalFn,
  escortHold as escortHoldFn,
  liveEnemies as liveEnemiesFn,
  baseCritical as baseCriticalFn,
  noLosStepTowardThreat as noLosStepTowardThreatFn,
} from './stance-selector.ts'
import {
  updateSuperItems as updateSuperItemsFn,
  wasItemPressed as wasItemPressedFn,
  itemSlackTicks as itemSlackTicksFn,
} from './super-items.ts'
import { type BaseMove } from '../survival/survival'
import { ControllerState } from './controller-state'
import { type Direction } from '../../../constants'
import { type RoutePoint } from '../../route-predict'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/pathfind'

export class ControllerDelegates extends ControllerState {
  opportunisticFire(player: Tank): boolean {
    return opportunisticFireFn(this as unknown as GoalController, player)
  }

  cellCanShoot(cell: Cell, from: Direction | null): boolean {
    return cellCanShootFn(this as unknown as GoalController, cell, from)
  }

  shotAlongHasEnemy(player: Tank, dir: Direction): boolean {
    return shotAlongHasEnemyFn(this as unknown as GoalController, player, dir)
  }

  forwardEnemyLane(player: Tank): Tank | null {
    return forwardEnemyLaneFn(this as unknown as GoalController, player)
  }

  sideShotProb(player: Tank, enemies: Tank[], dir: Direction): number {
    return sideShotProbFn(this as unknown as GoalController, player, enemies, dir)
  }

  onRoute(player: Tank, e: Tank): boolean {
    return onRouteFn(this as unknown as GoalController, player, e)
  }

  sideShotBest(
    player: Tank,
    enemies: Tank[],
    dir: Direction,
  ): { prob: number; dist: number; score: number } {
    return sideShotBestFn(this as unknown as GoalController, player, enemies, dir)
  }

  beginTurnFire(player: Tank, pathDir: Direction): boolean {
    return beginTurnFireFn(this as unknown as GoalController, player, pathDir)
  }

  holdTurnFire(player: Tank): void {
    void holdTurnFireFn(this as unknown as GoalController, player)
  }

  endTurnFire(): void {
    void endTurnFireFn(this as unknown as GoalController)
  }

  blindScoreFor(player: Tank, enemies: Tank[], dir: Direction): number {
    return blindScoreForFn(this as unknown as GoalController, player, enemies, dir)
  }

  futureLeadScore(player: Tank, enemies: Tank[], dir: Direction, delay: number): number {
    return futureLeadScoreFn(this as unknown as GoalController, player, enemies, dir, delay)
  }

  crossWaitBest(player: Tank, enemies: Tank[]): { dir: Direction; d: number } | null {
    return crossWaitBestFn(this as unknown as GoalController, player, enemies)
  }

  crossWaitFor(player: Tank, enemies: Tank[], dir: Direction, limit = -1): number {
    return crossWaitForFn(this as unknown as GoalController, player, enemies, dir, limit)
  }

  dodgedShotHitsBase(player: Tank, dir: Direction, enemy?: Tank): boolean {
    return dodgedShotHitsBaseFn(this as unknown as GoalController, player, dir, enemy)
  }

  tryDirectFire(player: Tank, goalType: number): boolean {
    return tryDirectFireFn(this as unknown as GoalController, player, goalType)
  }

  preFireEntry(player: Tank, dir: Direction, enemies: readonly Tank[]): boolean {
    return preFireEntryFn(this as unknown as GoalController, player, dir, enemies)
  }

  enemyEnteringSoon(player: Tank, dir: Direction, enemies: readonly Tank[], lead: number): boolean {
    return enemyEnteringSoonFn(this as unknown as GoalController, player, dir, enemies, lead)
  }

  nearestLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    return nearestLaneDirFn(this as unknown as GoalController, player, enemies)
  }

  routeOf(enemy: Tank): RoutePoint[] {
    return routeOfFn(this as unknown as GoalController, enemy)
  }

  routeShotTick(player: Tank, enemy: Tank, dir: Direction): number {
    return routeShotTickFn(this as unknown as GoalController, player, enemy, dir)
  }

  routeLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    return routeLaneDirFn(this as unknown as GoalController, player, enemies)
  }

  nearLaneEnemy(player: Tank, dir: Direction, enemies: readonly Tank[], cells: number): boolean {
    return nearLaneEnemyFn(this as unknown as GoalController, player, dir, enemies, cells)
  }

  fireGate(player: Tank, dir: Direction, enemies: readonly Tank[]): boolean {
    return fireGateFn(this as unknown as GoalController, player, dir, enemies)
  }

  laneHasEnemy(player: Tank, dir: Direction, enemies: readonly Tank[], maxAlong = 16): boolean {
    return laneHasEnemyFn(this as unknown as GoalController, player, dir, enemies, maxAlong)
  }

  classifyBlocked(player: Tank, enemies: readonly Tank[]): void {
    void classifyBlockedFn(this as unknown as GoalController, player, enemies)
  }

  footprintBlocked(enemy: Tank, t: number): boolean {
    return footprintBlockedFn(this as unknown as GoalController, enemy, t)
  }

  openLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    return openLaneDirFn(this as unknown as GoalController, player, enemies)
  }

  clearRun(player: Tank, dir: Direction): number {
    return clearRunFn(this as unknown as GoalController, player, dir)
  }

  carveLaneDir(player: Tank, enemies: readonly Tank[]): Direction | null {
    return carveLaneDirFn(this as unknown as GoalController, player, enemies)
  }

  breachWorthwhile(player: Tank, dir: Direction): boolean {
    return breachWorthwhileFn(this as unknown as GoalController, player, dir)
  }

  committedShotCanHit(player: Tank, dir: Direction): boolean {
    return committedShotCanHitFn(this as unknown as GoalController, player, dir)
  }

  alignedShotExists(player: Tank, target: Tank, dir: Direction): boolean {
    return alignedShotExistsFn(this as unknown as GoalController, player, target, dir)
  }

  coverHoldTicks(px: number, py: number, enemy: Tank, dir: Direction): number {
    return coverHoldTicksFn(this as unknown as GoalController, px, py, enemy, dir)
  }

  localCoverAction(player: Tank): Direction | 'stay' | null {
    return localCoverActionFn(this as unknown as GoalController, player)
  }

  drive(player: Tank): BaseMove {
    return driveFn(this as unknown as GoalController, player)
  }

  driveImpl(player: Tank): void {
    void driveImplFn(this as unknown as GoalController, player)
  }

  freezeDrive(player: Tank, enemy: Tank): boolean {
    return freezeDriveFn(this as unknown as GoalController, player, enemy)
  }

  freezeStepShrinks(player: Tank, dir: Direction, enemy: Tank): boolean {
    return freezeStepShrinksFn(this as unknown as GoalController, player, dir, enemy)
  }

  muzzleClipDir(player: Tank, dir: Direction): boolean {
    return muzzleClipDirFn(this as unknown as GoalController, player, dir)
  }

  unlockStep(player: Tank, tracked: Tank | undefined): Direction | null {
    return unlockStepFn(this as unknown as GoalController, player, tracked)
  }

  replan(from: Cell, to: Cell, detour = false): boolean {
    return replanFn(this as unknown as GoalController, from, to, detour)
  }

  huntLaneHold(player: Tank, dir: Direction): boolean {
    return huntLaneHoldFn(this as unknown as GoalController, player, dir)
  }

  imminentLaneCount(cells: Cell[], readyTicks: number, maxCells: number): number {
    return imminentLaneCountFn(this as unknown as GoalController, cells, readyTicks, maxCells)
  }

  laneGate(player: Tank, dir: Direction): boolean {
    return laneGateFn(this as unknown as GoalController, player, dir)
  }

  coverStepDir(player: Tank): Direction | null {
    return coverStepDirFn(this as unknown as GoalController, player)
  }

  laneStepDir(player: Tank, pref: Direction): Direction | null {
    return laneStepDirFn(this as unknown as GoalController, player, pref)
  }

  laneCoversFootprint(cell: Cell): boolean {
    return laneCoversFootprintFn(this as unknown as GoalController, cell)
  }

  laneCoversLeading(cell: Cell, dir: Direction): boolean {
    return laneCoversLeadingFn(this as unknown as GoalController, cell, dir)
  }

  fireStepDir(player: Tank, pref: Direction): Direction | null {
    return fireStepDirFn(this as unknown as GoalController, player, pref)
  }

  holdFireUnsafe(player: Tank): boolean {
    return holdFireUnsafeFn(this as unknown as GoalController, player)
  }

  fireCooldownLeftTicks(player: Tank): number {
    return fireCooldownLeftTicksFn(this as unknown as GoalController, player)
  }

  pickSafeEntryDir(player: Tank, pref: Direction, goal: Cell): Direction | null {
    return pickSafeEntryDirFn(this as unknown as GoalController, player, pref, goal)
  }

  safeStep(player: Tank, pref: Direction): Direction {
    return safeStepFn(this as unknown as GoalController, player, pref)
  }

  sidestepAround(player: Tank, dir: Direction): Direction | null {
    return sidestepAroundFn(this as unknown as GoalController, player, dir)
  }

  updateBaseAlert(): void {
    void updateBaseAlertFn(this as unknown as GoalController)
  }

  maybeBaseFallback(): void {
    void maybeBaseFallbackFn(this as unknown as GoalController)
  }

  maybeRescueBase(): void {
    void maybeRescueBaseFn(this as unknown as GoalController)
  }

  stallCheck(player: Tank): boolean {
    return stallCheckFn(this as unknown as GoalController, player)
  }

  updateDetour(player: Tank): void {
    void updateDetourFn(this as unknown as GoalController, player)
  }

  fenceActive(): boolean {
    return fenceActiveFn(this as unknown as GoalController)
  }

  shielded(player: Tank | null | undefined): boolean {
    return shieldedFn(this as unknown as GoalController, player)
  }

  standingAtGoal(player: Tank): boolean {
    return standingAtGoalFn(this as unknown as GoalController, player)
  }

  currentGoalDefend(): boolean {
    return currentGoalDefendFn(this as unknown as GoalController)
  }

  endgameFlankActive(player: Tank, enemy: Tank | null | undefined): boolean {
    return endgameFlankActiveFn(this as unknown as GoalController, player, enemy)
  }

  inDefendPeriod(): boolean {
    return inDefendPeriodFn(this as unknown as GoalController)
  }

  defendingOnTheWay(player: Tank): boolean {
    return defendingOnTheWayFn(this as unknown as GoalController, player)
  }

  defendingBottomRowTravel(player: Tank, tracked: Tank | undefined): boolean {
    return defendingBottomRowTravelFn(this as unknown as GoalController, player, tracked)
  }

  travelDirOf(player: Tank): Direction | null {
    return travelDirOfFn(this as unknown as GoalController, player)
  }

  playerEnemyDist(player: Tank, enemy: Tank): number {
    return playerEnemyDistFn(this as unknown as GoalController, player, enemy)
  }

  baseAheadThreat(cells = this.huntBaseAheadCells): Tank | null {
    return baseAheadThreatFn(this as unknown as GoalController, cells)
  }

  cellShootsBase(col: number, row: number): boolean {
    return cellShootsBaseFn(this as unknown as GoalController, col, row)
  }

  soloHuntActive(): boolean {
    return soloHuntActiveFn(this as unknown as GoalController)
  }

  spatialGoal(type: number): boolean {
    return spatialGoalFn(this as unknown as GoalController, type)
  }

  escortHold(player: Tank, enemy: Tank): boolean {
    return escortHoldFn(this as unknown as GoalController, player, enemy)
  }

  liveEnemies(): Tank[] {
    return liveEnemiesFn(this as unknown as GoalController)
  }

  baseCritical(tracked: Tank | undefined): boolean {
    return baseCriticalFn(this as unknown as GoalController, tracked)
  }

  noLosStepTowardThreat(player: Tank): boolean {
    return noLosStepTowardThreatFn(this as unknown as GoalController, player)
  }

  updateSuperItems(player: Tank): void {
    void updateSuperItemsFn(this as unknown as GoalController, player)
  }

  wasItemPressed(kind?: 'guard' | 'frenzy' | 'rewind'): boolean {
    return wasItemPressedFn(this as unknown as GoalController, kind)
  }

  itemSlackTicks(): number {
    return itemSlackTicksFn(this as unknown as GoalController)
  }
}
