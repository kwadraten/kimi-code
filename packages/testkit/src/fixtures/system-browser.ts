export const SYSTEM_BROWSER_LOG_ENV = 'TESTKIT_SYSTEM_BROWSER_LOG';

export function systemBrowserEnv(log: string): Record<string, string> {
  return { [SYSTEM_BROWSER_LOG_ENV]: log };
}
