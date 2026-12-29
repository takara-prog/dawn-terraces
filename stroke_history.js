// stroke_history.js — 一手戻す（なぞり1回ぶんの控えを取り、前の地形に戻す）
//
// 目的: 掘りすぎ・盛りすぎを、面を最初からやり直さずに取り消せるようにする。
// 他ファイルとの関係: main.js が、なぞり始めに beginStroke()、なぞり終わりに endStroke()、Z キーで undoLastStroke() を呼ぶ。
// 決まり:
//   - 戻るのは地形・土袋・動かした土の数。水はそのまま（戻した土に埋まった水は、上へ押し出される）。
//   - 開いた水門は戻さない（水車はもう回ったので、閉じると二度と開かなくなる）。
// 前提: 控えは、面を始めるたびに空にする（別の面の地形へ戻さないため）。

import { MATERIAL_AIR, MATERIAL_GATE } from "./shared_constants.js";

/** 控えておく回数。1回ぶんは約 83KB なので、これで約 3.3MB */
const MAXIMUM_REMEMBERED_STROKES = 40;

export class StrokeHistory {
  /** @param {import("./terrain.js").TerrainGrid} terrain - 控えを取り、戻す地形 */
  constructor(terrain) {
    this.terrain = terrain;
    this.clear();
  }

  clear() {
    /** @type {Array<{materialCells:Uint8Array, soilBagCells:number, dugCellCount:number}>} 古い順 */
    this.rememberedStrokes = [];
    this.strokeInProgress = null;
  }

  get canUndo() { return this.rememberedStrokes.length > 0; }

  /** なぞり始める前の状態を控える */
  beginStroke({ soilBagCells, dugCellCount }) {
    this.strokeInProgress = { materialCells: this.terrain.materialCells.slice(), soilBagCells, dugCellCount };
  }

  /** なぞり終わり。土が1マスも変わらなかったなぞりは覚えない（戻しても何も起きず、分かりにくいため） */
  endStroke(hasChangedTerrain) {
    if (this.strokeInProgress && hasChangedTerrain) {
      this.rememberedStrokes.push(this.strokeInProgress);
      if (this.rememberedStrokes.length > MAXIMUM_REMEMBERED_STROKES) this.rememberedStrokes.shift();
    }
    this.strokeInProgress = null;
  }

  /**
   * 最後のなぞりを取り消す。
   * @returns {{soilBagCells:number, dugCellCount:number}|null} 戻した後の数（戻すものが無ければ null）
   * 副作用: 地形を書き換える。支えの調べ直しは呼んだ側（main.js）が soil_collapse.js に頼む。
   */
  undoLastStroke() {
    const rememberedStroke = this.rememberedStrokes.pop();
    if (!rememberedStroke) return null;
    const cells = this.terrain.materialCells;
    for (let cellIndex = 0; cellIndex < cells.length; cellIndex++) {
      const rememberedMaterial = rememberedStroke.materialCells[cellIndex];
      // 控えでは閉じていた水門が、今は開いていることがある。閉じ直さず、空気にする。
      // （今のまま残すと、門の跡に落ちた土が消えずに残り、上に戻した土と合わせて土が増える）
      const isGateOpenedSince = rememberedMaterial === MATERIAL_GATE && cells[cellIndex] !== MATERIAL_GATE;
      cells[cellIndex] = isGateOpenedSince ? MATERIAL_AIR : rememberedMaterial;
    }
    this.terrain.markChanged();
    return { soilBagCells: rememberedStroke.soilBagCells, dugCellCount: rememberedStroke.dugCellCount };
  }
}
