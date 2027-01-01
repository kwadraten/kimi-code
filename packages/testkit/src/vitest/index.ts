import { afterAll, afterEach, beforeAll, type TestContext } from 'vitest';

import { createTestHome, type TestHome } from '#/fixtures/home';
import { createFakeModel, verifyModelOnce, type FakeModel, type FakeModelOptions } from '#/model/fake-model';
import { startKimiServices, type KimiServices, type KimiServicesOptions } from '#/services/kimi-services';

export { verifyModelOnce } from '#/model/fake-model';
export * from '#/vitest/preset';
export * from '#/vitest/failures';
export * from '#/vitest/timers';

export type Use<T> = (value: T) => Promise<void>;

export type FixtureDefinition<Context, Value> = (context: Context, use: Use<Value>) => Promise<void>;

export interface ModelFixtures {
  model: FakeModel;
}

export interface HomeFixtures {
  testHome: TestHome;
}

export interface ModelFixtureDefinitions {
  readonly model: FixtureDefinition<TestContext, FakeModel>;
}

export interface HomeFixtureDefinitions {
  readonly testHome: FixtureDefinition<TestContext, TestHome>;
}

export function modelFixtures(options: FakeModelOptions = {}): ModelFixtureDefinitions {
  return {
    model: async ({ onTestFailed, task }, use) => {
      const model = createFakeModel(options);
      onTestFailed(() => {
        process.stderr.write(`${task.name}\n${describeModel(model)}\n`);
      });
      try {
        await use(model);
        verifyModelOnce(model);
      } finally {
        try {
          await model.close();
        } finally {
          const context: TestContext & Partial<ModelFixtures> = task.context;
          if (context.model === model) delete context.model;
        }
      }
    },
  };
}

export function homeFixtures(): HomeFixtureDefinitions {
  return {
    testHome: async ({ task }, use) => {
      const home = await createTestHome(slug(task.name));
      try {
        await use(home);
      } finally {
        await home.remove();
      }
    },
  };
}

export function useKimiServices(options: KimiServicesOptions = {}): () => KimiServices {
  let services: KimiServices | undefined;
  let previousBaseUrl: string | undefined;
  beforeAll(async () => {
    services = await startKimiServices(options);
    previousBaseUrl = process.env['KIMI_CODE_BASE_URL'];
    process.env['KIMI_CODE_BASE_URL'] = services.baseUrl;
  });
  afterEach(async () => {
    if (services === undefined) return;
    try {
      services.verify();
    } finally {
      await services.reset();
    }
  });
  afterAll(async () => {
    if (previousBaseUrl === undefined) delete process.env['KIMI_CODE_BASE_URL'];
    else process.env['KIMI_CODE_BASE_URL'] = previousBaseUrl;
    if (services === undefined) return;
    try {
      services.verify();
    } finally {
      await services.close();
    }
  });
  return () => {
    if (services === undefined) throw new Error('useKimiServices() is only ready inside tests, after its beforeAll hook started the fake services.');
    return services;
  };
}

export function describeModel(model: FakeModel): string {
  const lines = ['testkit fake model state:'];
  for (const request of model.requests()) {
    lines.push(
      `  #${request.index} ${request.lane}[${request.laneIndex}] ${request.protocol} ${request.state} step=${request.step?.label ?? 'none'} first user text=${JSON.stringify(request.firstUserText.slice(0, 120))}`,
    );
  }
  for (const problem of model.problems()) lines.push(`  problem: ${problem}`);
  return lines.join('\n');
}

function slug(name: string): string {
  const cleaned = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `testkit-${cleaned.slice(0, 40) || 'test'}`;
}
