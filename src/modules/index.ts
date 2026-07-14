/**
 * Module Registry - Dynamic module loading
 */

import type { ModuleFactory, ModuleSchema } from "../types/module.type.js";

// Module registry - add new modules here
const moduleRegistry: Map<string, ModuleFactory> = new Map();

/**
 * Register a module factory
 */
export function registerModuleFactory(
  name: string,
  factory: ModuleFactory,
): void {
  moduleRegistry.set(name, factory);
}

/**
 * Get a module factory by name
 */
export function getModuleFactory(name: string): ModuleFactory | undefined {
  return moduleRegistry.get(name);
}

/**
 * Get all registered module names
 */
export function getRegisteredModuleNames(): string[] {
  return Array.from(moduleRegistry.keys());
}

// Module schema metadata for dynamic GUI generation on dashboard
export const moduleSchemas: ModuleSchema[] = [
  {
    module: "shopee-order",
    fields: [
      {
        key: "loginKey",
        label: "Login Key / Username",
        type: "text",
        required: true,
        defaultValue: "",
      },
      {
        key: "password",
        label: "Password",
        type: "password",
        required: true,
        defaultValue: "",
      },
      {
        key: "message_fallback",
        label: "Pesan Cadangan (message_fallback)",
        type: "textarea",
        defaultValue: "",
      },
      {
        key: "auto_reply_chat",
        label: "Auto Reply Chat",
        type: "boolean",
        defaultValue: false,
      },
      {
        key: "follow_up",
        label: "Follow Up Pesan",
        type: "boolean",
        defaultValue: false,
      },
      {
        key: "follow_up_interval_days",
        label: "Interval Follow Up (Hari)",
        type: "number",
        defaultValue: 1,
      },
      {
        key: "message_before",
        label: "Pesan Sebelum Akun (message_before)",
        type: "array",
        defaultValue: [],
      },
      {
        key: "message_after",
        label: "Pesan Setelah Akun (message_after)",
        type: "array",
        defaultValue: [],
      },
      {
        key: "reply_messages",
        label: "Daftar Pesan Balasan (reply_messages)",
        type: "array",
        defaultValue: [],
      },
      {
        key: "follow_up_messages",
        label: "Daftar Pesan Follow Up (follow_up_messages)",
        type: "array",
        defaultValue: [],
      },
    ],
  },
  {
    module: "shopee-order-tester",
    fields: [
      {
        key: "loginKey",
        label: "Login Key / Username",
        type: "text",
        required: true,
        defaultValue: "",
      },
      {
        key: "password",
        label: "Password",
        type: "password",
        required: true,
        defaultValue: "",
      },
      {
        key: "message_fallback",
        label: "Pesan Cadangan (message_fallback)",
        type: "textarea",
        defaultValue: "",
      },
      {
        key: "auto_reply_chat",
        label: "Auto Reply Chat",
        type: "boolean",
        defaultValue: false,
      },
      {
        key: "follow_up",
        label: "Follow Up Pesan",
        type: "boolean",
        defaultValue: false,
      },
      {
        key: "follow_up_interval_days",
        label: "Interval Follow Up (Hari)",
        type: "number",
        defaultValue: 1,
      },
      {
        key: "message_before",
        label: "Pesan Sebelum Akun (message_before)",
        type: "array",
        defaultValue: [],
      },
      {
        key: "message_after",
        label: "Pesan Setelah Akun (message_after)",
        type: "array",
        defaultValue: [],
      },
      {
        key: "reply_messages",
        label: "Daftar Pesan Balasan (reply_messages)",
        type: "array",
        defaultValue: [],
      },
      {
        key: "follow_up_messages",
        label: "Daftar Pesan Follow Up (follow_up_messages)",
        type: "array",
        defaultValue: [],
      },
    ],
  },
  {
    module: "netflix",
    fields: [
      {
        key: "new_password_algorithm",
        label: "Algoritma Password Baru",
        type: "select",
        options: [
          { value: "random", label: "Random (Huruf Acak)" },
          { value: "wordNumber", label: "Word & Number (Huruf + Angka)" },
          { value: "repeatWord", label: "Repeat Word (Diulang)" },
          { value: "list", label: "List Password Custom" },
        ],
        required: true,
        defaultValue: "wordNumber",
      },
      {
        key: "new_password_length",
        label: "Panjang Password",
        type: "number",
        required: true,
        defaultValue: 6,
      },
      {
        key: "password_list",
        label: "Daftar Password (Wajib jika algoritma 'list')",
        type: "array",
        defaultValue: [],
      },
      {
        key: "mfa_context",
        label: "MFA OTP Context",
        type: "text",
        required: true,
        defaultValue: "NETFLIX_MFA",
      },
      {
        key: "req_reset_password_context",
        label: "Reset Password Context",
        type: "text",
        required: true,
        defaultValue: "NETFLIX_REQ_RESET_PASSWORD",
      },
    ],
  },
  {
    module: "netflix-tester",
    fields: [
      {
        key: "new_password_algorithm",
        label: "Algoritma Password Baru",
        type: "select",
        options: [
          { value: "random", label: "Random (Huruf Acak)" },
          { value: "wordNumber", label: "Word & Number (Huruf + Angka)" },
          { value: "repeatWord", label: "Repeat Word (Diulang)" },
          { value: "list", label: "List Password Custom" },
        ],
        required: true,
        defaultValue: "wordNumber",
      },
      {
        key: "new_password_length",
        label: "Panjang Password",
        type: "number",
        required: true,
        defaultValue: 6,
      },
      {
        key: "password_list",
        label: "Daftar Password (Wajib jika algoritma 'list')",
        type: "array",
        defaultValue: [],
      },
    ],
  },
];

// =============================================================================
// Register built-in modules here
// =============================================================================

// ShopeeOrderModule
import { createShopeeOrderModule } from "./shopee-order/index.js";

registerModuleFactory("shopee-order", createShopeeOrderModule);

// ShopeeOrderTesterModule
import { createShopeeOrderTesterModule } from "./shopee-order-tester/index.js";

registerModuleFactory("shopee-order-tester", createShopeeOrderTesterModule);

// NetflixModule
import { createNetflixModule } from "./netflix/index.js";

registerModuleFactory("netflix", createNetflixModule);

// NetflixTesterModule
import { createNetflixTesterModule } from "./netflix-tester/index.js";

registerModuleFactory("netflix-tester", createNetflixTesterModule);
