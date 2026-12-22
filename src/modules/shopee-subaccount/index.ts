/**
 * ShopeeSubaccountModule Factory
 */

import type { ModuleConfig } from "../../types/config.type.js";
import type { ModuleDependencies } from "../../types/module.type.js";
import { ShopeeSubaccountModule } from "./ShopeeSubaccountModule.js";

export function createShopeeSubaccountModule(
  deps: ModuleDependencies,
  instanceId: string,
  config: ModuleConfig,
): ShopeeSubaccountModule {
  return new ShopeeSubaccountModule(deps, instanceId, config);
}

export { ShopeeSubaccountModule };
