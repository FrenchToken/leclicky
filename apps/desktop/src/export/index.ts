// Export module public surface (SPEC §I, §J, D14, D15, SEAMS.md).

export { SessionRecord, type SessionCounts, type SessionRecordMeta, type TranscriptEntry } from './session-record';
export {
  createTrajectoryLogger,
  type ExtendedTrajectoryLogger,
  type TrajectoryLoggerOptions,
} from './logger';
export {
  createExporter,
  validateBundle,
  type BundleValidationResult,
  type ExporterOptions,
} from './exporter';
export { createMasterBoardBridge, type MasterBoardBridgeOptions } from './bridge';
export { redactDeep, redactText } from './redact';
