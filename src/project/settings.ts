import type { NormalizedDoc } from './normalize.js';

/**
 * Project settings in `project/settings.yaml` (SPEC.md §6): the parts that
 * agents and knowledge depend on. Packages do not carry them (spike K5), so
 * pull reads them and apply sets them through the API. Pure: no I/O.
 *
 * - `generativeAISettings`: which LLM each use case uses (by referenceId,
 *   the same in every environment), e.g. the Knowledge Search model that
 *   knowledge stores need.
 * - `knowledgeAISettings`: how documents are parsed for Knowledge AI.
 */

export const SETTINGS_TYPE = 'projectSettings';
export const SETTINGS_KEY = `${SETTINGS_TYPE}@project`;
/** The settings cgy manages; the rest stays as it is in each environment. */
export const SETTINGS_FIELDS = ['generativeAISettings', 'knowledgeAISettings'] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Use cases that GET returns but PATCH refuses (`Field 'flowGeneration' is
 * not allowed`; the REST client's TConfigurableGenerativeAIUseCases excludes
 * them): left out of the file, since apply could never set them.
 */
export const NOT_CONFIGURABLE_USE_CASES = new Set(['intentSentenceGeneration', 'flowGeneration', 'generateNodeOutput', 'lexiconGeneration', 'voiceToVoice', 'askAi']);

export function settingsDoc(raw: Obj): NormalizedDoc {
  const doc: Obj = {};
  for (const f of SETTINGS_FIELDS) if (raw[f] !== undefined) doc[f] = structuredClone(raw[f]);
  const ai = doc.generativeAISettings;
  if (isObj(ai) && isObj(ai.useCasesSettings)) {
    for (const k of Object.keys(ai.useCasesSettings)) if (NOT_CONFIGURABLE_USE_CASES.has(k)) delete ai.useCasesSettings[k];
  }
  return { key: SETTINGS_KEY, type: SETTINGS_TYPE, doc };
}

/** The PATCH body for a settings file: only the managed fields. */
export function settingsPatch(doc: Obj): Obj {
  const patch: Obj = {};
  for (const f of SETTINGS_FIELDS) if (doc[f] !== undefined) patch[f] = doc[f];
  return patch;
}
