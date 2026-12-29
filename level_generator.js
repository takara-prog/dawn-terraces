// level_generator.js — 面を種（数字）から自動で作る
//
// 目的: 「ひらかれた田」の面を、種ごとに決まった形で無限に作る。同じ種なら必ず同じ面になる。
// 作り方（解ける形から組み立てる）:
//   1) 左上の台地に湧き水。右へ下る段々に、田んぼを 1〜3 枚並べる（上の田からあふれた水が次の田へ）。
//   2) 田と田の間の「寄り道」や田の床に、障害を入れる。最低1つは必ず入れる。
//        吸い込み穴（坂の終わり・先の畦は高い）… 土を盛って塞ぐ
//        ひび割れ（田の床の穴）… 土を盛って塞ぐ
//        石の壁（下は土）    … 壁の下にトンネルを掘る
//      障害とは別に、最後の田の手前へ「水車と水門」を足すことがある（田が1〜2枚のとき）。
//      水が水車まで届けば門は勝手に開くので、これだけでは障害に数えない。
//   3) 障害ごとに、それを解く手本の筆（referenceStrokes）も一緒に作る。盛る土は右端の土の山から掘る。
//   4) 半分の確率で左右を反転する。
// 解けるかどうかは、ここでは保証しない。level_verifier.js のボットが実際に水を流して確かめ、
// 合格した種だけを遊びに出す（main.js と level_verifier_worker.js）。
// 他ファイルとの関係: 部品は level_building_kit.js。返す形は levels.js と同じ。

import { TerrainGrid, MATERIAL_STONE } from "./terrain.js";
import { createSeededRandom } from "./simulation_cpu.js";
import { laySoilGround, buildStonePaddy, buildSinkhole, buildSoilMound, buildWaterGate } from "./level_building_kit.js";
import { WORLD_WIDTH_CELLS } from "./shared_constants.js";
import { chooseGeneratedSceneryName } from "./scenery.js";

const REFERENCE_BRUSH_RADIUS = 5;
/** 湧き水の台地の幅 */
const PLATEAU_WIDTH_CELLS = 56;
/** 右端に残す、土の山の場所の幅 */
const MOUND_AREA_WIDTH_CELLS = 40;
/** 石の壁の厚さ・上端・土に埋まる深さ（厚く深いとトンネルが長い U 字になり、水が細くしか通らない＝2026-12-25 種6・84） */
const BARRIER_WALL_THICKNESS = 8;
const BARRIER_WALL_TOP_Y = 18;
const BARRIER_WALL_BURIED_DEPTH = 7;
/** 吸い込み穴の内幅・その先の田の畦をどれだけ高くするか（水が穴を飛び越えても畦に当たって落ちる） */
const SINKHOLE_INNER_WIDTH = 12;
const SINKHOLE_WALL_THICKNESS = 3;
const WALL_RISE_AFTER_SINKHOLE = 8;
/** ひび割れの内幅（細いと排水が流れ込みに追いつかず、何もしなくても満ちてしまう＝2026-12-08 ボットで発見） */
const CRACK_INNER_WIDTH = 12;
/** トンネルの手本の筆の間隔（間があくと水が通りにくい） */
const TUNNEL_STROKE_SPACING = 4;
/** 壁の真下の、2段目の筆の深さ（壁の下端から） */
const TUNNEL_SECOND_ROW_DEPTH = 11;

/** 水車と水門の区間（左から：助走・水車・石の壁の門） */
const WHEEL_SECTION_WIDTH = 48;
const WHEEL_SECTION_DROP = 5;
const WHEEL_OFFSET_X = 20;
const WHEEL_RADIUS_CELLS = 10;
const GATE_WALL_THICKNESS = 8;
const GATE_WALL_HEIGHT_ABOVE_GROUND = 56;
const GATE_WALL_BURIED_DEPTH = 18;
const GATE_OPENING_HEIGHT = 16;
/** 水車の区間を足す割合（田の枚数ごと。3枚の面には場所がない）と、2枚の面で足すときの寄り道の幅 */
const WHEEL_CHANCE_BY_PADDY_COUNT = { 1: 0.5, 2: 0.4, 3: 0 };
const APPROACH_WIDTH_BEFORE_WHEEL = 34;

const WATER_WHEEL_LABEL = "水車と水門";
const OBSTACLE_LABELS = { sinkhole: "吸い込み穴", crack: "ひび割れた田", barrier: "石の壁" };

/** min 以上 max 以下の整数 */
function randomInteger(nextRandomUnit, minimum, maximum) {
  return minimum + Math.floor(nextRandomUnit() * (maximum - minimum + 1));
}

/** 2点の間に、一定間隔で筆を並べる */
function strokesAlongPath(pathPointList, mode) {
  const strokes = [];
  for (let pointIndex = 0; pointIndex + 1 < pathPointList.length; pointIndex++) {
    const [startX, startY] = pathPointList[pointIndex];
    const [endX, endY] = pathPointList[pointIndex + 1];
    const stepCount = Math.max(1, Math.ceil(Math.hypot(endX - startX, endY - startY) / TUNNEL_STROKE_SPACING));
    for (let stepIndex = pointIndex === 0 ? 0 : 1; stepIndex <= stepCount; stepIndex++) {
      const amount = stepIndex / stepCount;
      strokes.push({ mode, centerX: startX + (endX - startX) * amount, centerY: startY + (endY - startY) * amount, radiusCells: REFERENCE_BRUSH_RADIUS });
    }
  }
  return strokes;
}

/** 幅12の穴の口を土で塞ぐ手本の筆（下の段を2つ並べ、上を1つ） */
function strokesToPlugHole(centerX, topY) {
  return [
    { mode: "place", centerX: centerX - 3, centerY: topY + 4, radiusCells: REFERENCE_BRUSH_RADIUS },
    { mode: "place", centerX: centerX + 3, centerY: topY + 4, radiusCells: REFERENCE_BRUSH_RADIUS },
    { mode: "place", centerX, centerY: topY - 1, radiusCells: REFERENCE_BRUSH_RADIUS },
  ];
}

/** 折れ線の地表の、x での高さ */
function surfaceHeightAt(surfacePointList, worldX) {
  for (let pointIndex = 0; pointIndex + 1 < surfacePointList.length; pointIndex++) {
    const [startX, startY] = surfacePointList[pointIndex];
    const [endX, endY] = surfacePointList[pointIndex + 1];
    if (worldX >= startX && worldX <= endX) return endX === startX ? startY : startY + (endY - startY) * (worldX - startX) / (endX - startX);
  }
  return surfacePointList[surfacePointList.length - 1][1];
}

/** 水車と水門の区間の、地表の線と置き場所を決める（まだ地形は変えない） */
function planWheelSection(startX, startY) {
  const endX = startX + WHEEL_SECTION_WIDTH;
  const endY = startY + WHEEL_SECTION_DROP;
  const surfacePoints = [[startX, startY], [endX - GATE_WALL_THICKNESS, endY], [endX, endY]];
  const wheelCenterX = startX + WHEEL_OFFSET_X;
  const wheelCenterY = Math.floor(surfaceHeightAt(surfacePoints, wheelCenterX)) - WHEEL_RADIUS_CELLS - 1;
  return { kind: "wheel", endX, endY, surfacePoints, wheelCenterX, wheelCenterY };
}

/** 水車と水門の区間の石の壁と門を作り、水車と門の表に足す（地形と2つの配列を書きかえる） */
function buildWheelSection(terrain, wheelSection, waterWheels, gates) {
  const { endX, endY, wheelCenterX, wheelCenterY } = wheelSection;
  const wallLeft = endX - GATE_WALL_THICKNESS;
  terrain.fillRectangle(wallLeft, endY - GATE_WALL_HEIGHT_ABOVE_GROUND, endX - 1, endY + GATE_WALL_BURIED_DEPTH, MATERIAL_STONE);
  gates.push(buildWaterGate(terrain, { left: wallLeft, right: endX, topY: endY - GATE_OPENING_HEIGHT, bottomY: endY }));
  waterWheels.push({ centerX: wheelCenterX, centerY: wheelCenterY, radiusCells: WHEEL_RADIUS_CELLS, turnDirection: 1, gateIndex: gates.length - 1 });
}

/**
 * 種から面を作る。
 * @param {number} seed - 1 以上の整数
 * @returns {object} 面の状態（levels.js と同じ形）
 */
export function generateLevel(seed) {
  const nextRandomUnit = createSeededRandom(seed * 7919 + 13);
  const paddyCount = randomInteger(nextRandomUnit, 1, 3);
  // 水車を足すかどうかは別のさいころで決める（ほかの部分の乱数の順番を変えないため）
  const hasWaterWheel = createSeededRandom(seed * 104729 + 7)() < WHEEL_CHANCE_BY_PADDY_COUNT[paddyCount];
  const plateauY = randomInteger(nextRandomUnit, 62, 78);

  // ---- 横の割り振り：台地 → [寄り道 + 田] × 枚数 → 土の山 ----
  const segmentWidth = (WORLD_WIDTH_CELLS - PLATEAU_WIDTH_CELLS - MOUND_AREA_WIDTH_CELLS) / paddyCount;
  const segmentPlans = [];
  for (let segmentIndex = 0; segmentIndex < paddyCount; segmentIndex++) {
    const hasWheelHere = hasWaterWheel && segmentIndex === paddyCount - 1;
    const needsNarrowApproach = hasWheelHere && paddyCount > 1; // 2枚の面では、水車の分だけ寄り道を狭くし、障害は置かない
    const rolledApproachWidth = Math.round(Math.min(64, Math.max(34, segmentWidth * (0.32 + nextRandomUnit() * 0.12))));
    const approachWidth = needsNarrowApproach ? APPROACH_WIDTH_BEFORE_WHEEL : rolledApproachWidth;
    const obstacleRoll = nextRandomUnit();
    let approachObstacle = "none";
    if (needsNarrowApproach) approachObstacle = "none";
    else if (obstacleRoll < 0.35) approachObstacle = "sinkhole";
    else if (obstacleRoll < 0.6 && approachWidth >= 40) approachObstacle = "barrier";
    // 吸い込み穴の区間は、穴と畦のぶん田が右へずれる。その幅を田から引かないと、右端の土の山の場所が無くなる
    // （2026-12-08 種3：山がほぼ作られず、手本の土が足りなかった）
    const sinkholeExtraWidth = approachObstacle === "sinkhole" ? SINKHOLE_INNER_WIDTH + SINKHOLE_WALL_THICKNESS : 0;
    const wheelSectionWidth = hasWheelHere ? WHEEL_SECTION_WIDTH : 0;
    const paddyInteriorWidth = Math.round(Math.min(96, segmentWidth - approachWidth - 8 - sinkholeExtraWidth - wheelSectionWidth));
    const crackRoll = nextRandomUnit();
    segmentPlans.push({
      approachWidth, paddyInteriorWidth, approachObstacle, hasWheelHere,
      hasCrack: crackRoll < 0.25 && !needsNarrowApproach,
      approachDrop: randomInteger(nextRandomUnit, 8, 15),  // 吸い込み穴の区間は下で 12 以上にする
      paddyDepth: randomInteger(nextRandomUnit, 18, 24),
    });
  }
  // 障害が1つも無ければ、どこかに吸い込み穴を入れる（何もしなくても解ける面を作らないため）
  if (segmentPlans.every((plan) => plan.approachObstacle === "none" && !plan.hasCrack)) {
    const lastCandidateIndex = hasWaterWheel && paddyCount > 1 ? paddyCount - 2 : paddyCount - 1;
    segmentPlans[randomInteger(nextRandomUnit, 0, lastCandidateIndex)].approachObstacle = "sinkhole";
  }

  // ---- 地表の線と、田・障害の置き場所を決める ----
  const surfacePointList = [[0, plateauY], [PLATEAU_WIDTH_CELLS, plateauY]];
  const placements = []; // 地面を敷いた後に作るもの
  let cursorX = PLATEAU_WIDTH_CELLS;
  let currentSurfaceY = plateauY;
  for (const plan of segmentPlans) {
    const hasSinkhole = plan.approachObstacle === "sinkhole";
    // 吸い込み穴の区間：塞いだ後の溜まり（畦の高さ）が、上流の田の水口より低くなるよう、下りを大きくする
    const approachDrop = hasSinkhole ? Math.max(plan.approachDrop, WALL_RISE_AFTER_SINKHOLE + 4) : plan.approachDrop;
    const approachEndX = cursorX + plan.approachWidth;
    const approachEndY = currentSurfaceY + approachDrop;
    surfacePointList.push([approachEndX, approachEndY]);
    let leftWallTopY = approachEndY;
    let interiorLeft = approachEndX + 4;
    if (hasSinkhole) {
      // 坂の終わりに穴、その先に高い畦
      placements.push({ kind: "sinkhole", centerX: approachEndX + SINKHOLE_INNER_WIDTH / 2, topY: approachEndY });
      leftWallTopY = approachEndY - WALL_RISE_AFTER_SINKHOLE;
      const sinkholeEndX = approachEndX + SINKHOLE_INNER_WIDTH + SINKHOLE_WALL_THICKNESS;
      interiorLeft = sinkholeEndX + 4;
      // 穴の幅だけ地表を平らにする。ここから先の畦へ斜めに上げると、穴の口の上に薄い土の膜がふたのように残り、
      // 何もしなくても水が田まで届いてしまう（2026-12-25 種12・33 の画像で発見）
      surfacePointList.push([sinkholeEndX, approachEndY]);
    } else if (plan.approachObstacle === "barrier") {
      placements.push({ kind: "barrier", wallLeft: Math.round(cursorX + plan.approachWidth * 0.42) });
    }
    if (plan.hasWheelHere) {
      const sectionStartX = interiorLeft - 4;
      const wheelSection = planWheelSection(sectionStartX, leftWallTopY);
      surfacePointList.push(...wheelSection.surfacePoints);
      placements.push(wheelSection);
      leftWallTopY = wheelSection.endY;
      interiorLeft = wheelSection.endX + 4;
    }
    const rightWallTopY = leftWallTopY + 4;
    const interiorRight = interiorLeft + plan.paddyInteriorWidth;
    const floorY = rightWallTopY + plan.paddyDepth;
    surfacePointList.push([interiorRight + 4, rightWallTopY]);
    placements.push({ kind: "paddy", interiorLeft, interiorRight, floorY, leftWallTopY, rightWallTopY, hasCrack: plan.hasCrack });
    cursorX = interiorRight + 4;
    currentSurfaceY = rightWallTopY;
  }
  surfacePointList.push([WORLD_WIDTH_CELLS, currentSurfaceY]);

  // ---- 地形を作る ----
  const terrain = new TerrainGrid();
  laySoilGround(terrain, surfacePointList);
  terrain.fillRectangle(0, plateauY - 26, 6, plateauY, MATERIAL_STONE); // 台地の左の石の背（水がすぐ左へ逃げないように）
  const paddyRectangles = [];
  const digStrokes = [];
  const placeStrokes = [];
  const obstacleNames = [];
  const waterWheels = [];
  const gates = [];
  for (const placement of placements) {
    if (placement.kind === "paddy") {
      paddyRectangles.push(buildStonePaddy(terrain, placement));
      if (placement.hasCrack) {
        const crackCenterX = Math.round((placement.interiorLeft + placement.interiorRight) / 2);
        buildSinkhole(terrain, { centerX: crackCenterX, topY: placement.floorY, innerWidth: CRACK_INNER_WIDTH });
        placeStrokes.push(...strokesToPlugHole(crackCenterX, placement.floorY));
        obstacleNames.push(OBSTACLE_LABELS.crack);
      }
    } else if (placement.kind === "sinkhole") {
      buildSinkhole(terrain, { centerX: placement.centerX, topY: placement.topY, innerWidth: SINKHOLE_INNER_WIDTH, wallThickness: SINKHOLE_WALL_THICKNESS });
      placeStrokes.push(...strokesToPlugHole(placement.centerX, placement.topY));
      obstacleNames.push(OBSTACLE_LABELS.sinkhole);
    } else if (placement.kind === "barrier") {
      const wallLeft = placement.wallLeft;
      const wallRight = wallLeft + BARRIER_WALL_THICKNESS - 1;
      const upstreamSurfaceY = surfaceHeightAt(surfacePointList, wallLeft - 7);
      const downstreamSurfaceY = surfaceHeightAt(surfacePointList, wallRight + 7);
      const wallBottomY = Math.round(surfaceHeightAt(surfacePointList, wallLeft) + BARRIER_WALL_BURIED_DEPTH);
      terrain.fillRectangle(wallLeft, BARRIER_WALL_TOP_Y, wallRight, wallBottomY, MATERIAL_STONE);
      digStrokes.push(...strokesAlongPath([
        [wallLeft - 7, upstreamSurfaceY + 3], [wallLeft + 1, wallBottomY + 6],
        [wallRight - 1, wallBottomY + 6], [wallRight + 7, downstreamSurfaceY + 3],
      ], "dig"));
      // 壁の真下は、もう一段掘って広げる（1段だけだと水が細く、下の田が満ちるまで長くかかる＝2026-12-25 種37）
      digStrokes.push(...strokesAlongPath([
        [wallLeft - 1, wallBottomY + TUNNEL_SECOND_ROW_DEPTH], [wallRight + 1, wallBottomY + TUNNEL_SECOND_ROW_DEPTH],
      ], "dig"));
      obstacleNames.push(OBSTACLE_LABELS.barrier);
    } else if (placement.kind === "wheel") {
      buildWheelSection(terrain, placement, waterWheels, gates);
      obstacleNames.push(WATER_WHEEL_LABEL);
    }
  }

  // 盛る土の材料：右端の土の山（盛る障害があるときだけ）
  if (placeStrokes.length > 0) {
    const moundBaseLeft = cursorX + 6;
    const moundBaseRight = Math.min(WORLD_WIDTH_CELLS + 4, moundBaseLeft + MOUND_AREA_WIDTH_CELLS);
    const moundTopY = currentSurfaceY - 28;
    buildSoilMound(terrain, { baseLeft: moundBaseLeft, baseRight: moundBaseRight, baseY: currentSurfaceY, topY: moundTopY, topWidth: 14 });
    const moundCenterX = (moundBaseLeft + moundBaseRight) / 2;
    const neededDigStrokeCount = Math.ceil(placeStrokes.length * 1.2) + 1;
    for (let strokeIndex = 0; strokeIndex < neededDigStrokeCount; strokeIndex++) {
      const row = Math.floor(strokeIndex / 3);
      const column = strokeIndex % 3;
      digStrokes.push({ mode: "dig", centerX: moundCenterX + (column - 1) * 9, centerY: moundTopY + 5 + row * 8, radiusCells: REFERENCE_BRUSH_RADIUS });
    }
  }

  let levelState = {
    levelIdentifier: `generated-${seed}`,
    levelName: `ひらかれた田　その${seed}`,
    hintText: `この田には ${[...new Set(obstacleNames)].join("・")} があります。`,
    sceneryName: chooseGeneratedSceneryName(seed),
    terrain,
    springs: [{ x: 30, y: plateauY - 40, radius: 3, velocityX: 0, velocityY: 10, flowAreaPerSecond: 200 + 20 * paddyCount }],
    waterWheels,
    gates,
    paddyRectangles,
    referenceStrokes: [...digStrokes, ...placeStrokes],
  };
  if (nextRandomUnit() < 0.5) levelState = mirrorLevelHorizontally(levelState);
  return levelState;
}

/** 左右を反転した面を返す（地形・田の枠・湧き水・水車・水門・手本すべて） */
function mirrorLevelHorizontally(levelState) {
  const mirrorRectangle = (rectangle) => ({
    left: WORLD_WIDTH_CELLS - rectangle.right, right: WORLD_WIDTH_CELLS - rectangle.left, top: rectangle.top, bottom: rectangle.bottom,
  });
  const mirroredTerrain = new TerrainGrid();
  const sourceCells = levelState.terrain.materialCells;
  const rowCount = sourceCells.length / WORLD_WIDTH_CELLS;
  for (let cellY = 0; cellY < rowCount; cellY++) {
    for (let cellX = 0; cellX < WORLD_WIDTH_CELLS; cellX++) {
      mirroredTerrain.materialCells[cellY * WORLD_WIDTH_CELLS + (WORLD_WIDTH_CELLS - 1 - cellX)] = sourceCells[cellY * WORLD_WIDTH_CELLS + cellX];
    }
  }
  mirroredTerrain.markChanged();
  return {
    ...levelState,
    terrain: mirroredTerrain,
    springs: levelState.springs.map((spring) => ({ ...spring, x: WORLD_WIDTH_CELLS - spring.x })),
    waterWheels: levelState.waterWheels.map((waterWheel) => ({ ...waterWheel, centerX: WORLD_WIDTH_CELLS - waterWheel.centerX, turnDirection: -waterWheel.turnDirection })),
    gates: levelState.gates.map(mirrorRectangle),
    paddyRectangles: levelState.paddyRectangles.map(mirrorRectangle),
    referenceStrokes: levelState.referenceStrokes.map((stroke) => ({ ...stroke, centerX: WORLD_WIDTH_CELLS - stroke.centerX })),
  };
}
