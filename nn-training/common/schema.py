"""
Canonical NN training schema — SINGLE SOURCE OF TRUTH shared with the TS side.

The TS exporter (`src/nn/obs-encoder.ts`) MUST produce tensors that obey this
exact layout, and the TS runtime inference (`src/nn/infer.ts`) MUST consume
weights exported by `weights_io.save_weights_json` in this exact format.

Keep this file and `src/nn/obs-encoder.ts` in lock-step. Any change here is a
schema MAJOR bump (see `OBS_SCHEMA_MAJOR` below) and forces a full re-export of
all npy shards (plan NN-M0 exit rule, nn2 P0-2).
"""

# ---- Observation spatial tensor ----
# v7 (OBS_SCHEMA_MAJOR=7): 16 → 17, ch16 dist_enemy（plan/r5-next.plan.md §3.4 单通道版）。
# ch17 dist_pickup / s46 best_pickup_value 本波不做（E0b′ 判 ch17 冗余，见
# reports/r5-p0-measurements-20261101.md §11）。
OBS_CHANNELS = 17  # plan §1.1 (0..13) + v3: 14 hit_to_kill, 15 spawning + v7: 16 dist_enemy
BOARD = 26  # GRID — 26x26 sub-block grid
OBS_SHAPE = (OBS_CHANNELS, BOARD, BOARD)

# ---- Scalar feature vector ----
# v2 (OBS_SCHEMA_MAJOR=2): item-inventory scalars removed (guard/frenzy/
# rewind stock, frenzyActive, frenzyShotsLeft) — 24 → 19 (plan AI-No-Items
# Warmstart M2 ②). SCALAR_X_INDICES renumbered [20,23] → [15,18].
# v3 (OBS_SCHEMA_MAJOR=3): 19 → 30 (s19..s29，obs-schema-v3.plan.md v4.0 §3.3 定稿)。
# v5 (OBS_SCHEMA_MAJOR=5): 30 → 40 (s30..s39，plan/obs-v5-vector-gap.plan.md §2.3 冻结)。
# v6 (OBS_SCHEMA_MAJOR=6): 40 → 46 (s40..s45，plan/nn-capability-upgrade.plan.md §4-B2)。
#   **0–39 序号/语义一字不动（只追加）**。
SCALAR_DIM = 46

# ---- Action heads (v2: item head REMOVED — AI 不使用主动道具) ----
# legacy 5/2 pair — still the default contract for BC/PPO corpora until the
# v6 corpus migration lands (plan/nn-capability-upgrade.plan.md §4-B1).
MOVE_DIM = 5  # stop/up/down/left/right (B案: index 0 = STOP)
FIRE_DIM = 2  # hold-state: 0=release, 1=hold
MASK_DIM = MOVE_DIM + FIRE_DIM  # 7

# ---- v6 action heads (B1, opt-in: presence of `hold_head.*` in weights) ----
# Three independent heads replace the 5/2 pair. The switch is the model's hold
# head, not a global constant, so archived 5/2 checkpoints keep loading in both
# runtimes (TS `ModelLike.usesHoldFire3`, Python `StudentNet.action_v6`).
#   hold : 0 = advance, 1 = turn-only (no forward motion)
#   move : up / down / left / right (no STOP class)
#   fire : 0 = none, 1 = fire before the turn, 2 = fire after the turn
HOLD_DIM = 2
MOVE4_DIM = 4
FIRE3_DIM = 3
MASK_V6_DIM = HOLD_DIM + MOVE4_DIM + FIRE3_DIM  # 9
MOVE_LABEL_SEMANTICS_V6 = "hold_move4_fire3"  # twin of src/nn/action-space-v6.ts

# Move-label semantics version (plan/new-era-stop.plan.md #7).
# Index 0 used to mean "keep current heading"; B案 redefines it as **STOP** — the
# same byte `a_move==0` is now physically opposite. This tag enters
# `biz.config.corpus_identity_fp`, so every policy rollout shard produced under the
# old mapping is a *foreign lineage* (rejected by D14 in every funnel) while
# BC/demo shards stay valid — their null→0 labels were always physically correct,
# and `bc_corpus_identity_fp` deliberately does not include this tag.
# MUST match `src/nn/action-space.ts::MOVE_LABEL_SEMANTICS` (twin-anchored tests).
MOVE_LABEL_SEMANTICS = "stop0"

# Schema major version. Written into every npy shard manifest and into the
# exported weights file. Bump +1 on ANY channel/scalar/action layout change.
#
# v4 (plan/policy-spatial-head.plan.md §4 Step 2 S0-b, 2026-10-05)：新增
# POLICY_EXTRA(9) 张量（观测流新增一张量 ⇒ 旧代码读不了 ⇒ MAJOR 是云端快拒门；
# 指纹只防语义错位、MAJOR 防版本混跑，两道门管不同的事）。
# v5 (plan/obs-v5-vector-gap.plan.md, 2026-10-12)：POLICY_EXTRA 9→37、SCALAR_DIM 30→40，
# 且 critic（value 头）改吃与策略头同一份 `pf` ⇒ 旧权重（value 宽 128）与新 schema 同废。
# DECISIONS.md §2026-10-12-goalnn-obs-v5-critic-superset（推翻「critic 输入集不动」）。
# v7 (plan/r5-next.plan.md §3.4, 2026-11-01)：OBS_CHANNELS 16→17（ch16 dist_enemy）⇒
# 旧语料/旧权重全废，全量重导；旧权重迁移见 worker/scripts/migrate_obs_channel.py。
OBS_SCHEMA_MAJOR = 7

# ---- Channel index map (plan §1.1 + v3: 14/15) ----
# 全局规则（hy E1 / dsf A2，实施者必读）：
#   · 所有 grid 通道是 uint8——浮点幅值必须 ×255 取整（或量化成档）后写入；
#   · bullet 通道是**混合基记法** (speedBucket<<3) + (owner<<2) + (d+1)——
#     **全程加法**（d+1=4 占 bit2 与 owner 位重叠，字面 OR 会令 player-right
#     ≡ enemy-right），禁止照抄位域直觉用 OR。
CH = {
    "terrain_brick": 0,
    "terrain_steel": 1,
    "terrain_water": 2,
    "terrain_forest": 3,
    "terrain_ice": 4,
    "base": 5,  # eagle (=2) + ring cells (=1)
    "self": 6,  # player tank
    "enemy_basic": 7,  # (bonus<<6) + (tier<<3) + (d+1)，1..100——bonus 位在 bit6（A1）
    "enemy_fast": 8,
    "enemy_power": 9,
    "enemy_armor": 10,
    "bullet": 11,  # 混合基：1..32（speedBucket 见 BULLET_SPEED_BUCKETS_PX）
    "powerup": 12,  # (lifeBucket<<4) | (1+enumIndex)，1..63
    "wave_heat": 13,  # projected spawns in next K ticks per spawn point（N 点通用）
    "hit_to_kill": 14,  # min(9, ceil(hp/damage))——随玩家星级重算（live damage，禁缓存）
    "spawning": 15,  # 生成中敌倒计时 0..255
    # v7：多源 BFS（单位成本）到最近激活敌的路距；钢/水不可通行、砖按 1 步。
    # 编码 ch = d < 0 ? 255 : min(254, round(255·d/dRef))；无激活敌 ⇒ 全 0（缺席=0）。
    "dist_enemy": 16,
}

# ---- PowerUpType declaration order (src/types.ts:20-38, plan §1.1 ch12) ----
# MUST match the `export type PowerUpType` literal union order EXACTLY.
POWERUP_ORDER = [
    "star",
    "bomb",
    "shield",
    "freeze",
    "tank",
    "fence",
    "boat",
    "guard",
    "frenzy",
    "sacrifice",
    "rewind",
    "repair",
    "emp",
    "decoy",
    "mine",
]
POWERUP_ENUM = {name: i for i, name in enumerate(POWERUP_ORDER)}  # 0..14
if len(POWERUP_ORDER) != 15:
    raise RuntimeError("PowerUpType has exactly 15 members")

# ---- Enemy kind -> channel offset (relative to CH.enemy_basic) ----
KIND_INDEX = {"basic": 0, "fast": 1, "power": 2, "armor": 3}

# ---- Intelligence tier -> tierCode (plan §1.1 ch7-10) ----
TIER_INDEX = {"none": 0, "rookie": 1, "soldier": 2, "veteran": 3, "commander": 4}

# ---- Direction -> dirIdx (constants.ts DIR_DX/DY order) ----
DIR_INDEX = {"up": 0, "down": 1, "left": 2, "right": 3}
DIR_FROM_INDEX = ["up", "down", "left", "right"]

# ---- Scalar layout (plan §1.2 + v3: 30 floats，定稿 obs-schema-v3.plan.md §3.3) ----
# Indices that flip sign under mirrorX (relative-direction x-components).
# v3：15/18 保留，29 = vx 冰面横向速度（s28 vy 不翻）。
# v5：新增 33（pickupRelX；s34 pickupRelY 是 y 分量，不翻）。
SCALAR_X_INDICES = [15, 18, 29, 33]

# ---- POLICY_EXTRA 布局（v4 冻结 0–8；v5 追加 9–36，plan/obs-v5-vector-gap.plan.md §2.2）----
# 37 维方向直方图（**独立张量**，不进 scalars；去给走位/开火头；v5 起 value 头也吃同一份 pf）：
#   0..3   前/后/左/右 威胁计数（19px 命中带 + 遮挡），min(n,4)/4；
#   4..7   前/后/左/右 命中距离 clamp01(px/416)，打不到 ⇒ 1.5 哨兵；
#   8      包夹度 min(左,右,4)/4；
#   9..12  各向连续可走地形格数 /8（corridorCells）；
#   13..16 各向最近逼近无遮挡敌弹 TTI /60，无弹 ⇒ 1.5；
#   17..20 各向同轴（19px）+ 无遮挡敌数（不要求瞄准）min(n,4)/4；
#   21..24 各向首个阻弹地形距离 px/416，无阻弹/出界 ⇒ 1.5；
#   25..27 老家上/左/右逼近敌数 min(n,4)/4（**世界坐标**）；
#   28..30 老家各侧环墙完好比例（上 /4、左/右 /2）；
#   31     最近威胁敌到基地 TTI /300，无 ⇒ 1.5；
#   32..33 该威胁敌相对玩家的单位向量（X 在 mirrorX 下取负）；
#   34..36 各侧最近敌车曼哈顿格距 /12，无敌 ⇒ 1.5。
# 方位 = 玩家相对（前 = 炮口朝向）；25–36 是世界坐标族。dtype = float32（与 scalars 同族）。
POLICY_EXTRA_DIM = 57
POLICY_EXTRA_LAYOUT = [
    (0, "threatFront"),
    (1, "threatBack"),
    (2, "threatLeft"),
    (3, "threatRight"),
    (4, "hitDistFront"),
    (5, "hitDistBack"),
    (6, "hitDistLeft"),
    (7, "hitDistRight"),
    (8, "pincer"),
    (9, "corrF"),
    (10, "corrB"),
    (11, "corrL"),
    (12, "corrR"),
    (13, "ttiF"),
    (14, "ttiB"),
    (15, "ttiL"),
    (16, "ttiR"),
    (17, "laneEF"),
    (18, "laneEB"),
    (19, "laneEL"),
    (20, "laneER"),
    (21, "blkF"),
    (22, "blkB"),
    (23, "blkL"),
    (24, "blkR"),
    (25, "baseThreatU"),
    (26, "baseThreatL"),
    (27, "baseThreatR"),
    (28, "baseRingU"),
    (29, "baseRingL"),
    (30, "baseRingR"),
    (31, "baseThreatTTI"),
    (32, "baseThreatRelX"),
    (33, "baseThreatRelY"),
    (34, "baseEnemyDistU"),
    (35, "baseEnemyDistL"),
    (36, "baseEnemyDistR"),
    # ---- v6 追加（plan §4-B2/B3/B4）----
    (37, "threatTankFront"),
    (38, "threatTankBack"),
    (39, "threatTankLeft"),
    (40, "threatTankRight"),
    (41, "prevActionUp"),
    (42, "prevActionDown"),
    (43, "prevActionLeft"),
    (44, "prevActionRight"),
    (45, "lastHitUp"),
    (46, "lastHitDown"),
    (47, "lastHitLeft"),
    (48, "lastHitRight"),
    (49, "enemyFacingUp"),
    (50, "enemyFacingDown"),
    (51, "enemyFacingLeft"),
    (52, "enemyFacingRight"),
    (53, "leadHitFront"),
    (54, "leadHitBack"),
    (55, "leadHitLeft"),
    (56, "leadHitRight"),
]
def _check_layout(name: str, layout: list[tuple[int, str]], dim: int) -> None:
    """模块级布局不变量：`python -O` 下 `assert` 会消失，这里必须显式 raise。"""
    if len(layout) != dim:
        raise RuntimeError(f"{name}: expected {dim} entries, got {len(layout)}")
    indices = sorted(i for i, _ in layout)
    if indices != list(range(dim)):
        raise RuntimeError(f"{name}: indices must be 0..{dim - 1}, got {indices}")


_check_layout("POLICY_EXTRA_LAYOUT", POLICY_EXTRA_LAYOUT, POLICY_EXTRA_DIM)

# mirrorX：左右语义维**互换**（计数/距离的镜像不是取负）。
# ⚠ 命名：plan §4-S0b 所称 `EXTRA_X_INDICES` 即本表——因这些维语义是「左右互换」而非
# 标量族的「x 分量取负」，实现为 swap 对。TS 侧 POLICY_EXTRA_MIRROR_SWAPS 逐字同表。
EXTRA_MIRROR_SWAPS = [
    (2, 3),  # 左/右威胁计数
    (6, 7),  # 左/右命中距离
    (11, 12),  # corr
    (15, 16),  # tti
    (19, 20),  # laneE
    (23, 24),  # blk
    (26, 27),  # baseThreat
    (29, 30),  # baseRing
    (35, 36),  # baseEnemyDist
    (39, 40),  # v6 threatTank 左/右
    (43, 44),  # v6 prevAction 左/右
    (47, 48),  # v6 lastHitDir 左/右
    (51, 52),  # v6 enemyFacing 左/右
    (55, 56),  # v6 leadHit 左/右
]
# v5：mirrorX 的**取负**维（相对向量的 x 分量）——swap 表达不了符号，故与上表分家；
# 指纹末段由此从三字段扩为四字段（`dim|names|swaps|neg`）。
# 对标量族是 `SCALAR_X_INDICES`（同族不同表）。TS 侧 `POLICY_EXTRA_MIRROR_NEG` 逐字同表。
EXTRA_MIRROR_NEG = [32]

# ---- P′-5 entity token schema（与 src/nn/obs-encoder.ts 逐字同表）----
# 17 槽 = base 1 + enemy 4 + enemyBullet 6 + playerBullet 2 + powerup 4；
# 每槽 16 维（5 类 one-hot + 相对位置/速度/朝向 + vital/threat/align/tier/aux）。
# 槽位顺序与特征序都是 shard 语义的一部分，禁止重排。
ENTITY_SCHEMA_MAJOR = 1
ENTITY_TOKENS = 17
ENTITY_FEAT_DIM = 16
ENTITY_TYPE_NAMES = ("enemy", "enemyBullet", "playerBullet", "powerup", "base")
ENTITY_FEATURE_NAMES = (
    "enemy",
    "enemyBullet",
    "playerBullet",
    "powerup",
    "base",
    "dx",
    "dy",
    "vx",
    "vy",
    "dirX",
    "dirY",
    "vital",
    "threat",
    "align",
    "tier",
    "aux",
)
ENTITY_SLOT_LAYOUT = (
    ("base", 1),
    ("enemy", 4),
    ("enemyBullet", 6),
    ("playerBullet", 2),
    ("powerup", 4),
)
ENTITY_FEAT = {name: i for i, name in enumerate(ENTITY_FEATURE_NAMES)}
if len(ENTITY_FEATURE_NAMES) != ENTITY_FEAT_DIM:
    raise RuntimeError(f"ENTITY_FEATURE_NAMES must have {ENTITY_FEAT_DIM} entries")
if sum(count for _, count in ENTITY_SLOT_LAYOUT) != ENTITY_TOKENS:
    raise RuntimeError(f"ENTITY_SLOT_LAYOUT must sum to {ENTITY_TOKENS}")
if {t for t, _ in ENTITY_SLOT_LAYOUT} != set(ENTITY_TYPE_NAMES):
    raise RuntimeError("ENTITY_SLOT_LAYOUT types must cover ENTITY_TYPE_NAMES")

SCALAR_LAYOUT = [
    (0, "slack"),  # min enemy killSlack, normalized 0..1
    (1, "baseDeadline"),  # min enemyDamageDeadline, normalized 0..1
    (2, "lives"),  # lives / 3（跨 tier OOD 注记：1 命 tier 恒 0.333、2 命起手 0.667）
    (3, "level"),  # player star level, clamped /3
    (4, "fireProgress"),  # 0..1 cooldown progress (nextFireInterval)
    (5, "turnCooldownRemaining"),  # 0..1 (turnCooldownMs - elapsed)/cd
    (6, "ringCompleteness"),  # intact ring cells / 8
    (7, "enemiesOnField"),  # alive enemies / MAX_ENEMIES_ALIVE（生成中敌不算）
    (8, "spawnQueueRemaining"),  # remaining queue / enemiesTotal
    (9, "tier_none"),  # fraction of enemies at tier none（生成中敌不算——定案）
    (10, "tier_rookie"),
    (11, "tier_soldier"),
    (12, "tier_veteran"),
    (13, "tier_commander"),
    (14, "nearestEnemyDist"),  # normalized 0..1 by field diagonal
    (15, "nearestEnemyRelX"),  # dx/dist, -1..1  (FLIPS on mirrorX)
    (16, "nearestEnemyRelY"),  # dy/dist, -1..1
    (17, "nearestBaseDist"),  # normalized 0..1
    (18, "nearestBaseRelX"),  # dx/dist, -1..1  (FLIPS on mirrorX)
    # ---- v3 新增（obs-schema-v3.plan.md v4.0 §3.3 定稿）----
    (19, "playerHp"),  # clamp01(hp/maxHp)——ratio 定案（raw 量纲离群）
    (20, "playerShield"),  # clamp01(min(shieldTimer, RESPAWN_SHIELD_MS)/RESPAWN_SHIELD_MS)
    (21, "freeze"),  # clamp01(freezeTimer / POWERUP_DURATION_MS)
    (22, "stuck"),  # clamp01(stuckTicks / 900)——World 字段，共享判定 stuck-detect.ts
    (23, "boat"),  # boatTimer > 0 ? 1 : 0
    (24, "baseHp"),  # clamp01(baseHp/baseMaxHp) 无条件——无基地关恒 1.0 不变化（v3.1）
    (25, "fence"),  # fenceExpireFrame !== undefined ? 1 : 0
    (26, "score"),  # clamp01(score / 20000)（全难度计分非恒 0）
    (27, "emp"),  # clamp01(empTimer / EMP_DURATION_MS)
    (28, "iceVy"),  # vy/speed，[-1,1]（不 clamp01，同 s15/16 惯例）
    (29, "iceVx"),  # vx/speed，[-1,1]（x 分量 ⇒ SCALAR_X_INDICES）
    # ---- v5 新增（plan/obs-v5-vector-gap.plan.md §2.3）----
    (30, "moving"),  # player.moving ? 1 : 0（顶墙推 vs STOP 的区分位）
    (31, "myBullets"),  # 玩家本人在飞弹数 min(n,2)/2（allegiance==='player'；S7 p99=1 ⇒ /2）
    (32, "pickupDist"),  # !alive?0 : raw<0?1.5:raw/50（raw = 中心格曼哈顿，哨兵 -1）
    (33, "pickupRelX"),  # 到最近拾取的 dx/d（无/死亡 = 0；FLIPS on mirrorX）
    (34, "pickupRelY"),  # 到最近拾取的 dy/d（无/死亡 = 0）
    (35, "wallDist"),  # 到边界格距 /13
    (36, "cornerDist"),  # 到四角锚点切比雪夫距 /10
    (37, "baseRelY"),  # 到基地 dy/d（补 s18 缺的 y；无基地 = 0）
    (38, "basePressure"),  # sampleBasePressure(enemiesOnly) 同公式；无基地 = 0
    (39, "nearestEnemyApproach"),  # 最近敌径向接近速度 −(V·u)/3，clamp[-1,1]
    # ---- v6 新增（plan §4-B2；只追加）----
    (40, "prevActionHold"),  # 上一拍请求 = turn-only
    (41, "prevActionFireNone"),
    (42, "prevActionFireBeforeTurn"),
    (43, "prevActionFireAfterTurn"),
    (44, "ticksSinceHit"),  # 最近挨打距今 /300（从未 ⇒ 1.0）
    (45, "nearestEnemyBeyond"),  # (E−P)·facing / |E−P|；>0 = 我在它后方
]
_check_layout("SCALAR_LAYOUT", SCALAR_LAYOUT, SCALAR_DIM)

# ---- Decision-tick condition category (plan §1.3) ----
COND_TURN = 0
COND_FIRE = 1
COND_ITEM = 2
COND_SUBSAMPLE = 3

# ---- mirrorX direction-channel set (channels whose value encodes a dirIdx) ----
DIRECTION_CHANNELS = {
    CH["self"],
    CH["enemy_basic"],
    CH["enemy_fast"],
    CH["enemy_power"],
    CH["enemy_armor"],
    CH["bullet"],
}

# ---- v3 弹速档（ch11 混合基高位，C10）----
# 真弹速源 = bulletSpeedCps 表（config/speed.ts baseBulletSpeedPxPerTick），
# **非** profile.projectileSpeed——规格初稿 {40,45,50,70} 前提勘误（那是能力维度，
# 与实际弹速脱钩）。桶边界按 px/tick「慢→快」序数划分：
#   modern 实测：armor 3.60 / power 3.80 / basic 4.00 / fast+player 4.20-4.60 px/tick；
#   classic power 重弹 8.0 px/tick 自然落最高档（快弹语义，方向正确）。
BULLET_SPEED_BUCKETS_PX = [3.7, 3.9, 4.1]
SPAWN_COUNTDOWN_MS = 1000
# v7 ch16 dist_enemy 的归一化分母（格；= BOARD）。TS 侧 DIST_ENEMY_DREF 逐字对齐。
DIST_ENEMY_DREF = 26


def _fnv1a(s: str) -> str:
    h = 0x811C9DC5
    for ch in s:
        h = ((h ^ ord(ch)) * 0x01000193) & 0xFFFFFFFF
    return format(h, "08x")


#: entity token 布局指纹（与 src/nn/obs-encoder.ts::ENTITY_FINGERPRINT 同串）。
ENTITY_FINGERPRINT = _fnv1a(
    "|".join(
        [
            f"v{ENTITY_SCHEMA_MAJOR}",
            str(ENTITY_TOKENS),
            str(ENTITY_FEAT_DIM),
            ",".join(ENTITY_TYPE_NAMES),
            ",".join(ENTITY_FEATURE_NAMES),
            ",".join(f"{t}:{n}" for t, n in ENTITY_SLOT_LAYOUT),
        ]
    )
)


# SCHEMA_FINGERPRINT（hy X4）：双端一致性机器锚——TS 侧 obs-encoder.ts 逐字对齐
# 同一 payload（字段序/连接符一致）；任何常量变动指纹必变 ⇒ 双端单测红 +
# 写进 npy shard manifest。派生公式的正确性由单测另锁，指纹只钉「常量身份」。
_FINGERPRINT_PARTS = [
    f"v{OBS_SCHEMA_MAJOR}",
    str(OBS_SCHEMA_MAJOR),
    str(OBS_CHANNELS),
    str(SCALAR_DIM),
    str(BOARD),
    ",".join(str(i) for i in SCALAR_X_INDICES),
    # 标量**语义**序列（hy X4 / obs spec §3.4-7）：只钉维度会让「交换 s19/s20 含义」
    # 这类漏同步指纹不变——30 个名字进 payload，TS 侧 SCALAR_NAMES 逐字对齐。
    ",".join(name for _, name in SCALAR_LAYOUT),
    "|".join(str(v) for v in CH.values()),  # TS 侧逐元素 push → '|' 连接（勿改 ','）
    ",".join(POWERUP_ORDER),
    ",".join(str(b) for b in BULLET_SPEED_BUCKETS_PX),
    str(SPAWN_COUNTDOWN_MS),
    str(600),  # WAVE_HEAT_TICKS（TS const，plan §1.1 ch13）
    str(DIST_ENEMY_DREF),  # v7 ch16 dRef（TS 侧同名常量；决定观测字节）
    # POLICY_EXTRA 身份（v4，一项）：维度 + 语义名序 + 镜像互换对。
    # TS 侧同串：`[String(POLICY_EXTRA_DIM), POLICY_EXTRA_NAMES.join(","), SWAPS.map([a,b]=>"a:b").join(",")].join("|")`。
    # v5：末段由三字段扩为四字段（`dim|names|swaps|neg`）——TS 侧同串。
    "|".join(
        [
            str(POLICY_EXTRA_DIM),
            ",".join(name for _, name in POLICY_EXTRA_LAYOUT),
            ",".join(f"{a}:{b}" for a, b in EXTRA_MIRROR_SWAPS),
            ",".join(str(i) for i in EXTRA_MIRROR_NEG),
        ]
    ),
]
SCHEMA_FINGERPRINT = _fnv1a("|".join(_FINGERPRINT_PARTS))
