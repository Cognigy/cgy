import type { CommandRegistrar } from '../main.js';
import { addCommand } from './add.js';
import { applyCommand } from './apply.js';
import { buildCommand } from './build.js';
import { initCommand } from './init.js';
import { knowledgeCommand } from './knowledge.js';
import { planCommand } from './plan.js';
import { pullCommand } from './pull.js';
import { releaseCommand, rollbackCommand } from './release.js';
import { statusCommand } from './status.js';
import { testCommand } from './test.js';
import { validateCommand } from './validate.js';

/** Every command the CLI offers. Commands register themselves on the program. */
export const commands: CommandRegistrar[] = [initCommand, validateCommand, statusCommand, pullCommand, buildCommand, planCommand, applyCommand, addCommand, knowledgeCommand, releaseCommand, rollbackCommand, testCommand];
