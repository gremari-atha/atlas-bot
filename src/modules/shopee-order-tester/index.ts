import type { ModuleConfig } from "../../types/config.type.js";
import type { ModuleDependencies } from "../../types/module.type.js";
import { ShopeeOrderTesterModule } from "./ShopeeOrderTesterModule.js";

export function createShopeeOrderTesterModule(
  deps: ModuleDependencies,
  instanceId: string,
  config: ModuleConfig,
): ShopeeOrderTesterModule {
  return new ShopeeOrderTesterModule(deps, instanceId, config);
}

export { ShopeeOrderTesterModule };
