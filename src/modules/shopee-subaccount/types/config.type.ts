export interface ShopeeSubaccountConfig {
  loginKey: string;
  password: string;
  message_before?: string[];
  message_after?: string[];
  message_fallback?: string;
  auto_reply_chat?: boolean;
  reply_messages?: string[];
  follow_up?: boolean;
  follow_up_interval_days?: number;
  follow_up_messages?: string[];
  otp_timeout_seconds?: number;
  max_login_attempts?: number;
  live_assist_enabled?: boolean;
  live_assist_timeout_seconds?: number;
  live_assist_fps?: number;
  live_assist_jpeg_quality?: number;
  live_assist_max_frame_kb?: number;
  fetch_mode?: boolean;
  fetch_reload_shop_time?: number;
  loop_intervals?: Record<string, number>;
}

export function getOtpTimeoutSeconds(config: ShopeeSubaccountConfig): number {
  const value = Number(config.otp_timeout_seconds);
  return Number.isFinite(value) && value > 0 ? value : 300;
}

export function getMaxLoginAttempts(config: ShopeeSubaccountConfig): number {
  const value = Number(config.max_login_attempts);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 3;
}

export function getFetchMode(config: ShopeeSubaccountConfig): boolean {
  return config.fetch_mode === true;
}

export function getFetchReloadShopTimeMs(
  config: ShopeeSubaccountConfig,
): number {
  const value = Number(config.fetch_reload_shop_time);
  return Number.isFinite(value) && value > 0 ? value * 1000 : 300_000;
}

export function getLiveAssistConfig(config: ShopeeSubaccountConfig) {
  const fpsRaw = Number(config.live_assist_fps);
  const qualityRaw = Number(config.live_assist_jpeg_quality);
  const maxKbRaw = Number(config.live_assist_max_frame_kb);
  const timeoutRaw = Number(config.live_assist_timeout_seconds);
  return {
    enabled: config.live_assist_enabled !== false,
    timeoutSeconds:
      Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 300,
    fps:
      Number.isFinite(fpsRaw) && fpsRaw >= 1 && fpsRaw <= 4
        ? Math.floor(fpsRaw)
        : 2,
    jpegQuality:
      Number.isFinite(qualityRaw) && qualityRaw >= 30 && qualityRaw <= 75
        ? Math.floor(qualityRaw)
        : 58,
    maxFrameKb:
      Number.isFinite(maxKbRaw) && maxKbRaw > 0 ? Math.floor(maxKbRaw) : 650,
  };
}
