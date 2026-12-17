/**
 * The oldest Node.js cgy is built and tested for: package.json `engines`,
 * which npm only warns about on install. cgy warns again on every run, before
 * anything else loads, so that a failure on an older version comes with the
 * likely reason. Kept free of newer syntax and APIs.
 */
export const MIN_NODE_MAJOR = 24;

/** The warning for a Node.js version older than MIN_NODE_MAJOR; undefined when it is new enough. */
export function unsupportedNode(version: string): string | undefined {
  const major = Number(/^v?(\d+)\./.exec(version)?.[1]);
  if (Number.isInteger(major) && major >= MIN_NODE_MAJOR) return undefined;
  return `cgy is built and tested for Node.js ${MIN_NODE_MAJOR} or later; this is Node.js ${version}. If something fails, update Node.js first (https://nodejs.org).`;
}
