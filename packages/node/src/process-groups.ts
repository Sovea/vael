export {
  isProcessAlive,
  isProcessTreeAlive as isProcessGroupAlive,
  type ProcessTreeDeps,
  spawnDetachedProcess,
  terminateProcessTree as terminateProcessGroup,
} from "./platform/process-tree.js";
