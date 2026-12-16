import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CommandRegistrar } from '../main.js';
import { NOT_PACKAGED, buildPackage, zipFiles } from '../project/build.js';
import { findConfig, loadConfig } from '../project/config.js';
import { docsFromFiles, readProjectFiles } from '../project/loader.js';
import { countResources } from '../project/plan.js';

export interface BuildResult {
  out: string;
  resources: number;
  bytes: number;
}

export const buildCommand: CommandRegistrar = (program, context) => {
  program
    .command('build')
    .description('Build a Cognigy package from the project files (what `cgy apply` imports)')
    .option('--out <file>', 'where to write the package', 'cgy-package.zip')
    .action((opts: { out: string }) => {
      const { output, options, cwd } = context();
      const config = loadConfig(findConfig(cwd, options.config));
      const loaded = docsFromFiles(readProjectFiles(config.root)).filter((d) => !NOT_PACKAGED.has(d.type));
      const docs = loaded.map(({ path: _path, ...doc }) => doc);
      const zip = zipFiles(buildPackage(docs, { name: config.project }));
      const out = resolve(cwd, opts.out);
      writeFileSync(out, zip);
      output.result<BuildResult>({ out, resources: countResources(loaded.map((d) => d.path)), bytes: zip.byteLength }, (r) => `Built ${r.resources} resources into ${r.out} (${Math.round(r.bytes / 1024)} kB).\nNot in the package: endpoints and project settings (apply sets them through the API), and connection credentials (apply sets them from the environment).`);
    });
};
