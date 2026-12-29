// scenery.js — 面ごとの景色（空の色・星・月・霧と、舞う花びら・雨・蛍）
//
// 目的: 田に水を張る季節の、いろいろな夜明けを見せる。遊びの決まり（水・土・星の数）には関わらない。
// 他ファイルとの関係:
//   - 面（levels.js / level_generator.js）が sceneryName を持つ。main.js が readScenery() で表を引く。
//   - 空の色・星・月・天の川・霧は renderer_gpu.js / renderer_canvas.js が描く（色は 0〜1）。
//   - 舞うもの（driftKind）は overlay_canvas.js が drawDriftingThings() で描く。
// 景色の元（2026-12-25 に調べた事実）: 棚田の水鏡は雪消えから田植え前と晩秋／蛍は5月末から6月中旬の宵／
//   霧は晴れて風の弱い早朝に出て、気温が上がると消える／「田毎の月」は長野・姨捨の棚田。
//   だから、蛍と霧は夜明けとともに消える。

/**
 * @typedef {object} Scenery
 * @property {number[]} nightZenith - 夜の、空の上の色
 * @property {number[]} nightHorizon - 夜の、山ぎわの色
 * @property {number[]} dawnZenith - 夜明けの、空の上の色
 * @property {number[]} dawnHorizon - 夜明けの、山ぎわの色
 * @property {number[]} grassColor - 草の色
 * @property {number} starAmount - 星の多さ（1 = ふつう）
 * @property {number} moonStrength - 月（0 = 無し）
 * @property {number} milkyWayStrength - 天の川（0 = 無し）
 * @property {number} mistStrength - 霧の濃さ（0 = 無し）
 * @property {"none"|"petals"|"rain"|"fireflies"} driftKind - 舞うもの
 */

/** もとからある夜明けの色。ほかの景色は、ここから変える所だけを書く */
const CLEAR_DAWN = {
  nightZenith: [0.06, 0.07, 0.17], nightHorizon: [0.33, 0.24, 0.38],
  dawnZenith: [0.40, 0.58, 0.80], dawnHorizon: [0.99, 0.78, 0.58],
  grassColor: [0.34, 0.53, 0.23],
  starAmount: 1, moonStrength: 0, milkyWayStrength: 0, mistStrength: 0, driftKind: "none",
};

/** @type {Record<string, Scenery>} */
const SCENERY_BY_NAME = {
  clear: CLEAR_DAWN,
  cherry: { ...CLEAR_DAWN, nightHorizon: [0.40, 0.25, 0.40], dawnZenith: [0.50, 0.62, 0.84], dawnHorizon: [1.0, 0.80, 0.76], grassColor: [0.40, 0.56, 0.27], driftKind: "petals" },
  mist: { ...CLEAR_DAWN, nightZenith: [0.10, 0.12, 0.20], nightHorizon: [0.28, 0.30, 0.40], dawnZenith: [0.52, 0.66, 0.80], dawnHorizon: [0.98, 0.86, 0.72], starAmount: 0.4, mistStrength: 1 },
  rain: { ...CLEAR_DAWN, nightZenith: [0.08, 0.10, 0.16], nightHorizon: [0.20, 0.24, 0.32], dawnZenith: [0.44, 0.60, 0.74], dawnHorizon: [0.94, 0.82, 0.66], grassColor: [0.28, 0.52, 0.28], starAmount: 0, mistStrength: 0.35, driftKind: "rain" },
  fireflies: { ...CLEAR_DAWN, nightZenith: [0.04, 0.08, 0.15], nightHorizon: [0.13, 0.24, 0.28], grassColor: [0.26, 0.50, 0.24], driftKind: "fireflies" },
  moon: { ...CLEAR_DAWN, nightZenith: [0.06, 0.09, 0.22], nightHorizon: [0.24, 0.28, 0.46], starAmount: 0.6, moonStrength: 1 },
  milkyWay: { ...CLEAR_DAWN, nightZenith: [0.03, 0.04, 0.13], nightHorizon: [0.22, 0.20, 0.38], starAmount: 3, milkyWayStrength: 1 },
};

/** 自動でつくる面に、種の順で割り当てる景色 */
const GENERATED_SCENERY_ORDER = ["clear", "cherry", "fireflies", "mist", "moon", "rain", "milkyWay"];

/**
 * 名前から景色を読む。
 * @param {string} sceneryName
 * @returns {Scenery} 表に無い名前なら、もとからある夜明け（絵が出ないより、ふつうの景色で遊べる方がよい）
 */
export function readScenery(sceneryName) {
  const scenery = SCENERY_BY_NAME[sceneryName];
  if (!scenery) console.warn(`[棚田] 景色「${sceneryName}」は表にありません。ふつうの夜明けにします`);
  return scenery || CLEAR_DAWN;
}

/** 種から、自動でつくる面の景色の名前を決める */
export function chooseGeneratedSceneryName(seed) {
  return GENERATED_SCENERY_ORDER[seed % GENERATED_SCENERY_ORDER.length];
}
