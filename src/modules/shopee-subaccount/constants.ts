export const SELLER_HOME_URL = "https://seller.shopee.co.id/";
export const PORTAL_SHOP_URL = "https://seller.shopee.co.id/portal/shop";
export const ORDER_LIST_URL =
  "https://seller.shopee.co.id/portal/sale/order?type=toship&source=to_process&sort_by=confirmed_date_asc";
export const ORDER_DETAIL_URL = (id: string) =>
  `https://seller.shopee.co.id/portal/sale/order/${id}`;
export const WEBCHAT_URL = "https://seller.shopee.co.id/webchat/conversations";

export const URL_PATTERNS = {
  LOGIN: "/seller/login",
  ACCOUNT_LOGIN: "/signin/oauth",
  VERIFY_CAPTCHA: "/verify/captcha",
  VERIFY_TRAFFIC: "/verify/traffic",
  PORTAL_SHOP: "/portal/shop",
  ORDER_LIST: "/portal/sale/order",
  WEBCHAT: "/webchat/conversations",
} as const;

export const STATUS_PATTERNS = {
  ALREADY_PROCESSED: /Sudah\s*Kirim/i,
  CANCELLED: /dibatalkan/i,
} as const;

export const ORDER_CARD_ID_ATTRIBUTE = "href";
export const CAPTCHA_MODAL_SELECTOR = "#sfu-captcha-modal";
export const CAPTCHA_MODAL_IFRAME_NAME = "sfu-captcha-modal-iframe";

export const MIN_WAIT_TIME_MS = 1000;
export const ACCOUNT_WAIT_TIMEOUT_MS = 30000;
export const DEFAULT_TIMEOUT_MS = 30000;
export const MAX_RETRY_ATTEMPT = 3;
export const FETCH_RETRY_MAX_ATTEMPTS = 3;
export const FETCH_FALLBACK_MAX_CYCLES = 5;
export const FETCH_ORDER_PAGE_SIZE = 40;
export const MAX_OTP_ATTEMPTS = 3;
export const CHAT_SEND_CONFIRM_DELAY_MS = 500;
export const MINI_CHAT_SEND_SETTLE_MS = 3000;

export const SUSPENDED_REASON_CREDENTIAL_INVALID = "credential_invalid";
export const SUSPENDED_REASON_LOGIN_FAILED = "login_failed";

export const SHOP_NOT_REGISTERED_MESSAGE = (shopUsername: string) =>
  `toko ${shopUsername} tidak terdaftar di sub akun`;

export const OTP_REQUEST_PROMPT = (moduleInstanceId: string) =>
  `Masukkan kode OTP Shopee untuk ${moduleInstanceId}`;
