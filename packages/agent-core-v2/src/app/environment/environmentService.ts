import { EnvironmentRegistry } from '#/environment/environmentRegistry';
import { LocalEnvironment } from '#/environment/localEnvironment';
import { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IHostProcessService } from '#/os/interface/hostProcess';

import { IEnvironmentService } from './environment';

export class EnvironmentService extends EnvironmentRegistry implements IEnvironmentService {
  declare readonly _serviceBrand: undefined;
  readonly ready: Promise<void>;
  private stopped = false;

  constructor(
    @IHostEnvironment environment: IHostEnvironment,
    @IHostFileSystem fs: IHostFileSystem,
    @IHostProcessService process: IHostProcessService,
  ) {
    super();
    this.ready = environment.ready.then(() => {
      if (!this.stopped) this.register(new LocalEnvironment(environment, fs, process));
    });
    void this.ready.catch(() => undefined);
  }

  override async dispose(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await super.dispose();
  }
}
