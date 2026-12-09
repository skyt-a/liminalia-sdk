export { containedFile as workFile } from "@liminalia/project/contained-path";
/**
 * AI のエージェントに作品の作業コピーで仕事を任せ、検査して取り込む部品（@liminalia/agents）。
 * 画面と Electron に依らないので、制作画面のサーバー、lim、ほかのエディタ（自前の ADE など）から同じように使える。
 */
export * from "./types.ts";
export { ACP_REGISTRY_URL, BUILT_IN_AGENTS, buildCatalog, findOnPath, localAgent, registryAgents, type CatalogEntry } from "./catalog.ts";
export { ASSET_SKIP, ASSET_SNAPSHOT, assetFiles, diffAssets, readAdopted, snapshotAssets, workcopyAssets, writeAdopted, writeSnapshot, type AssetAdopted, type AssetChangeRaw, type AssetDiff } from "./assets.ts";
export { assetsTouched, changedFiles, createWorkcopy, gitFor, openWorkcopy, removeWorkcopy, textFiles, type Workcopy } from "./workcopy.ts";
export { adopt, filePair, folderWriter, PICKABLE_FILE, type AdoptOutcome, type AdoptRewrite, type AdoptWriter } from "./adopt.ts";
export { agentInstructions, agentInstructionsPreview, targetsNote } from "./instructions.ts";
export { attachmentMeta, imageBase64, withAttachmentNote } from "./attachments.ts";
export { TaskManager, type AdoptState, type PlanAgent, type TaskHost } from "./tasks.ts";
export { mergeChildren, type ChildResult, type MergeOutcome } from "./plan-merge.ts";
export { acpOptions, acpProbe, readAcpOptions, startAcp } from "./adapters/acp.ts";
export { codexOptions, codexOptionsFrom, codexProbe, startCodex } from "./adapters/codex.ts";
export { CLAUDE_OPTIONS, startClaude } from "./adapters/claude.ts";
export { startCli } from "./adapters/cli.ts";
export { agentOptions, agentProbe } from "./options.ts";
export { acpLoginFrom, codexLoginFrom, isAuthMessage, type AgentProbe } from "./login.ts";
export { APPROVAL_OPTION, approvalLevel } from "./approval.ts";
export { startConsult, type ConsultMcp, type ConsultSession } from "./consult.ts";
