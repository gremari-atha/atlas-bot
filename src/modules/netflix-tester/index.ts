import type { ModuleConfig } from "../../types/config.type.js";
import type { ModuleDependencies } from "../../types/module.type.js";
import { NetflixTesterModule } from "./NetflixTesterModule.js";

export function createNetflixTesterModule(
  deps: ModuleDependencies,
  instanceId: string,
  config: ModuleConfig,
): NetflixTesterModule {
  return new NetflixTesterModule(deps, instanceId, config);
}

export { NetflixTesterModule };
