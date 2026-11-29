import { sanitizeDisplayText } from "./text-safety.js";

export const ALLOWED_BATCH_SIZES = [5, 10, 15, 20];
export const DEFAULT_BATCH_SIZE = 10;
const MAX_ENDPOINT_LENGTH = 200;
const MAX_MODEL_LENGTH = 200;

// Normalizes an untrusted analysis request (message payload or stored
// settings) into the exact shape the worker understands. Unknown keys are
// dropped; deletion is only enabled by a literal boolean `true`.
export function sanitizeAnalysisConfig(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const batchSize = Number(source.batchSize);
  return {
    endpoint: typeof source.endpoint === "string"
      ? source.endpoint.trim().slice(0, MAX_ENDPOINT_LENGTH)
      : "",
    model: typeof source.model === "string"
      ? sanitizeDisplayText(source.model, MAX_MODEL_LENGTH)
      : "",
    allowDeletion: source.allowDeletion === true,
    batchSize: ALLOWED_BATCH_SIZES.includes(batchSize) ? batchSize : DEFAULT_BATCH_SIZE
  };
}
