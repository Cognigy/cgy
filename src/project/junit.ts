/** JUnit XML for CI systems (SPEC.md §7 `cgy test --junit`). Pure. */

export interface JUnitCase {
  suite: string;
  name: string;
  /** Failure text; undefined when it passed. */
  failure?: string;
  seconds?: number;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function junitXml(name: string, cases: JUnitCase[]): string {
  const suites = new Map<string, JUnitCase[]>();
  for (const c of cases) suites.set(c.suite, [...(suites.get(c.suite) ?? []), c]);
  const failures = cases.filter((c) => c.failure !== undefined).length;
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', `<testsuites name="${esc(name)}" tests="${cases.length}" failures="${failures}">`];
  for (const [suite, list] of suites) {
    lines.push(`  <testsuite name="${esc(suite)}" tests="${list.length}" failures="${list.filter((c) => c.failure !== undefined).length}">`);
    for (const c of list) {
      const time = c.seconds !== undefined ? ` time="${c.seconds}"` : '';
      if (c.failure === undefined) lines.push(`    <testcase classname="${esc(suite)}" name="${esc(c.name)}"${time}/>`);
      else lines.push(`    <testcase classname="${esc(suite)}" name="${esc(c.name)}"${time}>`, `      <failure message="${esc(c.failure.split('\n')[0] ?? '')}">${esc(c.failure)}</failure>`, '    </testcase>');
    }
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>', '');
  return lines.join('\n');
}
