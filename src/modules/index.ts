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
    loops: [
      {
        name: "order-discovery",
        label: "Order Discovery",
        defaultIntervalMs: 10_000,
      },
      {
        name: "auto-reply",
        label: "Auto Reply",
        defaultIntervalMs: 5_000,
      },
    ],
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
        secret: true,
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
    module: "shopee-subaccount",
    loops: [
      {
        name: "order-discovery",
        label: "Order Discovery",
        defaultIntervalMs: 10_000,
      },
      {
        name: "auto-reply",
        label: "Auto Reply",
        defaultIntervalMs: 30_000,
      },
    ],
    fields: [
      {
        key: "loginKey",
        label: "Login Key / Akun Utama atau Sub Akun",
        type: "text",
        required: true,
        defaultValue: "",
      },
      {
        key: "password",
        label: "Password",
        type: "password",
        required: true,
        secret: true,
        defaultValue: "",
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
        key: "reply_messages",
        label: "Daftar Pesan Balasan (reply_messages)",
        type: "array",
        defaultValue: [],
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
        key: "follow_up_messages",
        label: "Daftar Pesan Follow Up (follow_up_messages)",
        type: "array",
        defaultValue: [],
      },
      {
        key: "otp_timeout_seconds",
        label: "Timeout OTP (detik)",
        type: "number",
        defaultValue: 300,
      },
      {
        key: "max_login_attempts",
        label: "Maksimal Siklus Login Gagal",
        type: "number",
        defaultValue: 3,
      },
      {
        key: "live_assist_enabled",
        label: "Live Assist Captcha",
        type: "boolean",
        defaultValue: true,
      },
      {
        key: "live_assist_timeout_seconds",
        label: "Timeout Live Assist (detik)",
        type: "number",
        defaultValue: 300,
      },
      {
        key: "live_assist_fps",
        label: "Live Assist FPS (1-4)",
        type: "number",
        defaultValue: 2,
      },
      {
        key: "live_assist_jpeg_quality",
        label: "Live Assist JPEG Quality (30-75)",
        type: "number",
        defaultValue: 58,
      },
      {
        key: "live_assist_max_frame_kb",
        label: "Live Assist Maks Frame (KB)",
        type: "number",
        defaultValue: 650,
      },
      {
        key: "fetch_mode",
        label: "Fetch Mode (Shop Switch & Order Discovery)",
        type: "boolean",
        defaultValue: false,
      },
      {
        key: "fetch_reload_shop_time",
        label: "Interval Reload /portal/shop Mode Fetch (detik)",
        type: "number",
        defaultValue: 300,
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
];

// =============================================================================
// Register built-in modules here
// =============================================================================

// ShopeeOrderModule
import { createShopeeOrderModule } from "./shopee-order/index.js";

registerModuleFactory("shopee-order", createShopeeOrderModule);

// ShopeeSubaccountModule
import { createShopeeSubaccountModule } from "./shopee-subaccount/index.js";

registerModuleFactory("shopee-subaccount", createShopeeSubaccountModule);

// NetflixModule
import { createNetflixModule } from "./netflix/index.js";

registerModuleFactory("netflix", createNetflixModule);
