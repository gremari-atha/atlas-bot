export interface ShopeeOrderConfig {
  loginKey: string;
  password: string;
  message_before?: string[];
  message_after?: string[];
  message_fallback?: string;
  auto_reply_chat?: boolean;
  reply_messages?: string[];
  follow_up?: boolean;
  follow_up_messages?: string[];
  follow_up_interval_days?: number;
  loop_intervals?: Record<string, number>;
}
