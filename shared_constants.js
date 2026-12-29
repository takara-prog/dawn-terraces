// shared_constants.js — 12「夜明けの棚田」の共通の決まりごと（数値の正本）
//
// 目的: GPU 版の水（simulation_gpu.js）と CPU 版の水（simulation_cpu.js）、
//       描画（renderer_*.js）、面（levels.js / level_generator.js）、確認（level_verifier.js）が
//       同じ数値を使うように、ここに一か所でまとめる。
// 単位: 「世界の1マス」= 地形の1セル。世界は横 WORLD_WIDTH_CELLS × 縦 WORLD_HEIGHT_CELLS。
//       y は下向きが正（画面と同じ）。時間は秒。
// 注意: 水の計算の安定性はこの数値の組み合わせで決まる。変えるときは必ずボット確認をやり直す。

/** 世界の横幅（地形セル数） */
export const WORLD_WIDTH_CELLS = 384;
/** 世界の高さ（地形セル数） */
export const WORLD_HEIGHT_CELLS = 216;

/** 地形の種類（Uint8 の値） */
export const MATERIAL_AIR = 0;
export const MATERIAL_SOIL = 1;   // 掘れる・盛れる土
export const MATERIAL_STONE = 2;  // 掘れない石（田んぼの畦・岩盤）
export const MATERIAL_GATE = 3;   // 閉じている水門の板（掘れない。水車が回ると下から空気に変わる）

/** 1つの面に置ける数の上限（GPU のバッファの大きさを決めるため、固定にする） */
export const MAXIMUM_PADDY_COUNT = 4;
export const MAXIMUM_WATER_WHEEL_COUNT = 4;
export const MAXIMUM_SPRING_COUNT = 2;

/** 水の計算（MLS-MPM 法）の物理定数。世界の単位で書く */
export const WATER_PHYSICS = Object.freeze({
  gravityCellsPerSecondSquared: 180,   // 重力。大きいほど速く落ちる
  bulkModulus: 20000,                  // 水の硬さ（圧力 = 硬さ ×（密度 − 1））。大きいほど縮まないが、細かい時間刻みが必要
  velocityLimitCellsPerSecond: 250,    // 速さの上限（暴れ防止）
  courantSafetyFactor: 0.3,            // 1刻みで進んでよい距離 = この割合 × 格子幅
  particlesPerGridCellArea: 4,         // 格子1マスあたりの粒の数（粒の面積 = 格子幅² / 4）
  restDensity: 1.0,                    // 静かな水の密度（粒の質量 = 粒の面積 × 1）
  // 圧力は 0 未満にしない＝水が引っぱり合わない（しぶきが自然に散る）。
  // 経緯: 最初は体積比 J を毎刻み積み上げる方式だったが、細かい格子でゆらぎが「縮む向き」に溜まり、
  //       水深が半分になった（2026-12-08 実測 13.2/25）。毎刻み格子から密度を測る方式に変えた。
});

/** 実行環境ごとの格子の細かさ（格子幅 = 世界セル何個分か） */
export const GPU_GRID_SPACING_CELLS = 0.5;  // GPU 版：世界1セルを 2×2 の格子に割る
export const CPU_GRID_SPACING_CELLS = 2.0;  // CPU 版（予備）：世界 2×2 セルを格子1つに

/** GPU 版の粒の上限（2^18）。CPU 版は粒の面積が16倍なので 1/16 程度で同じ水量 */
export const GPU_MAXIMUM_PARTICLE_COUNT = 262144;
export const CPU_MAXIMUM_PARTICLE_COUNT = 16384;

/** 1フレームで進める計算刻みの上限（重い PC で固まらないように） */
export const MAXIMUM_SUBSTEPS_PER_FRAME = 48;
/** 描画1回の標準の時間（秒）。実際に進める時間は、main.js が画面の更新間隔から決める */
export const SIMULATION_SECONDS_PER_FRAME = 1 / 60;

/** 田んぼの判定 */
export const PADDY_FILL_RATIO_REQUIRED = 0.7;     // 田んぼの枠の面積のうち、水が占めるべき割合
export const CLEAR_HOLD_SECONDS = 1.5;            // 全部の田んぼが満ちた状態をこの秒数保てばクリア

/** 星の基準（「動かした土」= 掘ったセル数。面ごとの手本の掘った量を基準にする） */
export const STAR_THREE_RATIO_OF_REFERENCE = 1.3;  // 手本の 1.3 倍以内なら 3 つ星
export const STAR_TWO_RATIO_OF_REFERENCE = 2.2;    // 2.2 倍以内なら 2 つ星（それ以上は 1 つ星）

/** 夜（夜明け前）の地形の明るさ（朝を 1 とする割合）。GPU 版と予備の絵で共通。空の暗さは変えずに、地面だけ読みやすくする */
export const NIGHT_TERRAIN_LIGHT_LEVEL = 0.62;

/** 水車と水門（water_machines.js が使う。遊び・ボットで共通） */
export const WATER_MACHINE_RULES = Object.freeze({
  minimumTurningFlow: 25,            // これより弱い流れでは回らない（世界セル²/秒。湧き水は 180〜260）
  fullSpeedFlow: 160,                // この流れで、いちばん速く回る
  maximumTurnRadiansPerSecond: 5.0,  // いちばん速い回り方（1秒に約0.8回転）
  turnEasingPerSecond: 2.5,          // 回る速さが、流れに追いつく速さ
  flowAreaToOpenGate: 520,           // 水門が開き切るまでに、水車を通る水の量（世界セル²。約3〜5秒ぶん）
});

/** 筆（掘る・盛る）の半径（世界セル） */
export const BRUSH_RADIUS_CELLS = 5;
/** 土を盛れない範囲：湧き口・水車の半径に足す幅 */
export const SPRING_PROTECTION_MARGIN_CELLS = 3;
export const WHEEL_PROTECTION_MARGIN_CELLS = 1;

/** 支えのない土の崩れ方（soil_collapse.js が使う。遊び・ボット・手本で共通） */
export const SOIL_COLLAPSE_RULES = Object.freeze({
  fallAccelerationCellsPerSecondSquared: 180, // 土の落ちる加速（水の重力と同じにして、見た目の重さをそろえる）
  maximumFallSpeedCellsPerSecond: 140,        // 落ちる速さの上限
  thinSoilThicknessCells: 2,                  // 両側が空気で、この厚さ以下の土は、筆の近くなら崩れる
  thinSoilSearchMarginCells: 3,               // 薄い土を探す範囲（筆の半径に足す）
  maximumBridgeSpanCells: 14,                 // 着地した土が、橋のように渡っていられる隙間の幅（穴の内幅 10〜12 より広く）
});

/**
 * 格子幅から、安定に計算できる1刻みの時間を求める。
 * @param {number} gridSpacingCells - 格子幅（世界セル）
 * @returns {number} 1刻みの秒数
 */
export function computeStableTimeStepSeconds(gridSpacingCells) {
  const soundSpeedCellsPerSecond = Math.sqrt(WATER_PHYSICS.bulkModulus);
  return (WATER_PHYSICS.courantSafetyFactor * gridSpacingCells)
    / (soundSpeedCellsPerSecond + WATER_PHYSICS.velocityLimitCellsPerSecond);
}
