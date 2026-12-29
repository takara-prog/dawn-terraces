// level_verifier_worker.js — 自動でつくる面を、裏で（画面を止めずに）ボットに確かめさせる
//
// 目的: main.js から「この種を確かめて」と頼まれたら、面を作って level_verifier.js で水を流し、
//       合格・不合格を返す。重い計算なので、画面とは別の糸（Web Worker）で動かす。
// やりとり:
//   受け取る: { type: "verify", seed }
//   返す:     { type: "verified" | "rejected", seed, reasonText, referenceDugCellCount }
//             { type: "failed", seed, errorText }（作る途中で例外。main.js は次の種へ進む）

import { generateLevel } from "./level_generator.js";
import { verifyLevel } from "./level_verifier.js";

self.addEventListener("message", (messageEvent) => {
  const request = messageEvent.data;
  if (request.type !== "verify") return;
  try {
    const result = verifyLevel(generateLevel(request.seed));
    self.postMessage({
      type: result.isPlayable ? "verified" : "rejected",
      seed: request.seed, reasonText: result.reasonText, referenceDugCellCount: result.referenceDugCellCount,
    });
  } catch (error) {
    self.postMessage({ type: "failed", seed: request.seed, errorText: String(error && error.stack || error) });
  }
});
