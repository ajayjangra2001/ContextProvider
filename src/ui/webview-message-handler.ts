import { z } from 'zod';
import type { EvidenceReference } from '../types';
import type { PanelState } from './index-status-view';

const UiMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }).strict(),
  z.object({ type: z.literal('action'), action: z.enum(['rebuild', 'pause', 'resume', 'clear', 'settings', 'toggleEnabled', 'showLatest', 'copyLatest', 'validate', 'refreshMetrics', 'configureInstructions', 'removeInstructions', 'importBenchmark', 'clearBenchmark']) }).strict(),
  z.object({ type: z.literal('filters'), filters: z.object({ architecture: z.boolean(), dependencies: z.boolean(), tests: z.boolean(), documentation: z.boolean(), gitHistory: z.boolean() }).strict() }).strict(),
  z.object({ type: z.literal('openEvidence'), evidenceIndex: z.number().int().min(0).max(99) }).strict()
]);

export type PanelAction = z.infer<typeof UiMessageSchema> extends infer Message
  ? Message extends { type: 'action'; action: infer Action } ? Action : never
  : never;
export type PreviewFilters = Extract<z.infer<typeof UiMessageSchema>, { type: 'filters' }>['filters'];

export interface WebviewMessageDependencies {
  readonly getState: () => Promise<PanelState>;
  readonly performAction: (action: PanelAction) => Promise<void>;
  readonly updateFilters: (filters: PreviewFilters) => Promise<void>;
  readonly openEvidence?: (evidence: EvidenceReference) => Promise<void>;
  readonly postState: (state: PanelState) => void;
}

export async function handleWebviewMessage(raw: unknown, dependencies: WebviewMessageDependencies): Promise<void> {
  let encoded: string;
  try { encoded = JSON.stringify(raw); } catch { return; }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > 16 * 1024) return;
  const parsed = UiMessageSchema.safeParse(raw);
  if (!parsed.success) return;
  const message = parsed.data;
  if (message.type === 'action') {
    dependencies.postState(await dependencies.getState());
    await dependencies.performAction(message.action);
  }
  else if (message.type === 'filters') await dependencies.updateFilters(message.filters);
  else if (message.type === 'openEvidence' && dependencies.openEvidence) {
    const evidence = (await dependencies.getState()).preview?.evidence[message.evidenceIndex];
    if (evidence) await dependencies.openEvidence(evidence);
  }
  dependencies.postState(await dependencies.getState());
}
