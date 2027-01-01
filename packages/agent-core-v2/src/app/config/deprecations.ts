import type { ConfigDiagnostic, ConfigSection } from './config';
import { isPlainObject } from './configPure';
import { camelToSnake } from './toml';

const REMOVED_SECTIONS: ReadonlyMap<string, string> = new Map([
  ['environments', '[environments] is no longer supported and is ignored: every session runs on this machine. Remove it from config.toml.'],
]);

export function isRemovedSection(domain: string): boolean {
  return REMOVED_SECTIONS.has(domain);
}

export function collectRemovedSections(rawSnake: Record<string, unknown>): ConfigDiagnostic[] {
  return [...REMOVED_SECTIONS]
    .filter(([domain]) => rawSnake[domain] !== undefined)
    .map(([domain, message]) => ({ domain, severity: 'warning', message }));
}

export function collectKeyDeprecations(
  rawSnake: Record<string, unknown>,
  sections: readonly ConfigSection[],
): ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  for (const section of sections) {
    const deprecations = section.deprecations;
    if (deprecations === undefined || deprecations.length === 0) continue;
    const snakeDomain = camelToSnake(section.domain);
    const rawSection = rawSnake[snakeDomain];
    if (!isPlainObject(rawSection)) continue;
    for (const deprecation of deprecations) {
      if (rawSection[deprecation.key] === undefined) continue;
      diagnostics.push({
        domain: section.domain,
        severity: 'warning',
        message:
          `[${snakeDomain}] '${deprecation.key}' is deprecated and no longer used; ` +
          `rename it to '${deprecation.replacement}'.` +
          (deprecation.message === undefined ? '' : ` ${deprecation.message}`) +
          ' Run /update-config to fix it.',
      });
    }
  }
  return diagnostics;
}
