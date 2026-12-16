import { strToU8, zipSync } from 'fflate';
import type { PackageFiles } from '../../src/api/packages.js';
import { renderFiles, type FileSet } from '../../src/project/files.js';
import { normalizePackage } from '../../src/project/normalize.js';
import { settingsDoc } from '../../src/project/settings.js';

/**
 * A small package with the same structure as a real export (ADR 0001):
 * package-local ids that change per export, current-model agent resources
 * referring to each other by referenceId, and a flow whose parts refer to it
 * by package-local id.
 *
 * `seed` changes every package-local id, like a fresh export does.
 */
export function samplePackage(seed = 'a'): PackageFiles {
  const id = (n: number) => `${seed.repeat(8).slice(0, 8)}${String(n).padStart(16, '0')}`.slice(0, 24);
  const ids = {
    locale: id(1),
    flow: id(2),
    chart: id(3),
    start: id(4),
    code: id(5),
    relStart: id(6),
    relCode: id(7),
    settings: id(8),
    state: id(9),
    itg: id(10),
    speech: '5f8e3c2a1b4d6e7f8a9b0c2e',
  };
  const volatile = { createdAt: 1, createdBy: 'u', lastChanged: 2, lastChangedBy: 'u', projectReference: `${seed}-project`, organisationReference: 'org' };
  return {
    'index.json': { name: `pkg-${seed}`, createdAt: `2026-11-28T00:00:0${seed === 'a' ? 1 : 2}Z` },
    [`locale/${ids.locale}`]: { _id: ids.locale, referenceId: `loc-ref-${seed}`, name: 'en-US', primary: true, nluLanguage: 'en-US', ...volatile },
    [`aiAgentV2/${id(20)}`]: {
      _id: id(20),
      referenceId: 'agent-ref',
      agentType: 'text',
      largeLanguageModelReferenceId: 'llm-ref',
      hooks: { preTurn: [{ handler: { kind: 'conversationFlow', flowReferenceId: 'flow-ref' } }] },
      localizedData: [
        {
          localeReferenceId: `loc-ref-${seed}`,
          name: 'Acme Support',
          role: 'Support',
          description: 'Ava from Acme.',
          instructions: 'Line one.\nLine two.',
          personaReferenceId: 'persona-ref',
          skillReferenceIds: ['skill-ref'],
          toolReferenceIds: ['tool-ref'],
        },
      ],
      projectId: `${seed}-project`,
      organisationId: 'org',
      createdAt: 1,
      lastChangedAt: 2,
    },
    [`aiAgentV2Persona/${id(21)}`]: { _id: id(21), referenceId: 'persona-ref', name: 'Acme', description: 'Warm and practical.', projectId: 'p', lastChangedAt: 3 },
    [`aiAgentV2Skill/${id(22)}`]: { _id: id(22), referenceId: 'skill-ref', name: 'refunds', description: 'Refunds', instructions: '1. Ask.\n2. Refund.', bundledTools: ['tool-ref'], projectId: 'p' },
    [`aiAgentV2Tool/${id(23)}`]: {
      _id: id(23),
      referenceId: 'tool-ref',
      name: 'lookup_order',
      type: 'execute-tool-flow',
      parameters: [{ key: 'flowReferenceId', value: 'flow-ref' }],
      projectId: 'p',
    },
    [`largeLanguageModel/${id(24)}`]: { _id: id(24), referenceId: 'llm-ref', name: 'gpt-4o-mini', connectionId: 'conn-ref', assignedToProjects: [`${seed}-project`], ...volatile },
    [`connection/${id(25)}`]: { _id: id(25), referenceId: 'conn-ref', name: 'Open AI', type: 'OpenAIProvider', fields: { apiKey: 'iv:encrypted-value' }, ...volatile },
    [`flow/${ids.flow}`]: { _id: ids.flow, referenceId: 'flow-ref', name: 'Lookup Order', kind: 'flowExecutionTool', chartReference: ids.chart, localizedData: [{ localeReference: ids.locale }], ...volatile },
    [`chart/${ids.chart}`]: {
      _id: ids.chart,
      resourceReference: ids.flow,
      relations: [
        { _id: ids.relCode, node: ids.code, next: null, children: [] },
        { _id: ids.relStart, node: ids.start, next: ids.code, children: [] },
      ],
      ...volatile,
    },
    [`nodeData/${ids.start}`]: { _id: ids.start, referenceId: 'node-start', type: 'start', label: 'Start', chartReference: ids.chart, resourceReference: ids.flow, localizedData: [{ localeReference: ids.locale, config: {}, preview: '' }] },
    [`nodeData/${ids.code}`]: {
      _id: ids.code,
      referenceId: 'node-code',
      type: 'code',
      label: 'Find Order',
      chartReference: ids.chart,
      resourceReference: ids.flow,
      localizedData: [{ localeReference: ids.locale, config: { code: 'const x: number = 1;\ninput.x = x;', transpiled: 'const x = 1;', hasError: false }, preview: '' }],
    },
    [`flowSettings/${ids.settings}`]: { _id: ids.settings, flowReference: ids.flow, implicitSlotParsing: true, ...volatile },
    [`flowState/${ids.state}`]: { _id: ids.state, referenceId: 'state-ref', name: 'default', flowReference: ids.flow, ...volatile },
    [`intentTrainGroup/${ids.itg}`]: { _id: ids.itg, referenceId: 'itg-ref', flowReference: ids.flow, localeReference: ids.locale, lastTrainedAt: seed, lastRelevantChangeAt: seed, ...volatile },
    [`vgProjectSpeechSettings/${ids.speech}`]: { _id: ids.speech, vgSourceId: `vgProjectSpeechSettings@vgProjectSpeechSettings/${ids.speech}`, projectId: `${seed}-project`, data: { tts: 'x' } },
  };
}

export function zipPackage(files: PackageFiles): Uint8Array {
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, doc]) => [name, strToU8(JSON.stringify(doc))])));
}

/** Project settings as GET /projects/{id}/settings returns them (not in packages). */
export function sampleSettings(): Record<string, unknown> {
  return {
    _id: 'a'.repeat(24),
    timezone: 'Europe/Berlin',
    generativeAISettings: { enabled: true, useCasesSettings: { knowledgeSearch: { largeLanguageModelId: null, temperature: 0.7 }, aiAgent: { largeLanguageModelId: 'llm-ref', temperature: 0.7 } } },
    knowledgeAISettings: { fileExtractor: 'cognigy', azureDIConnectionId: null },
    createdAt: 1,
    lastChanged: 2,
  };
}

/** The project files `cgy pull` writes for the sample package and settings. */
export function sampleProjectFiles(seed = 'a'): FileSet {
  return renderFiles([...normalizePackage(samplePackage(seed)), settingsDoc(sampleSettings())]);
}
