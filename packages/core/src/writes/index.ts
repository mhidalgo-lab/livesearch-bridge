// SPDX-License-Identifier: Apache-2.0
// What hosts use of the write pipeline. The mutation client and its tickets stay inside core.
export { APPLY_COST, type ApplyResult, applyChange } from './apply.ts';
export { defineWriteTool, isWriteTool } from './define.ts';
export {
  changeTitle,
  type DiffRow,
  diffRows,
  itemLabel,
  LIVE_TEXT,
  NOT_LIVE_TEXT,
  unchangedRows,
  visible,
} from './describe.ts';
export * from './types.ts';
