/**
 * ShopeeOrderModule - Module untuk memproses order baru di Shopee seller dashboard
 */

import type { Page } from "playwright";
import { BaseModule } from "../../core/BaseModule.js";
import type { ModuleConfig } from "../../types/config.type.js";
import { ElementNotFoundError } from "../../types/errors.js";
import type {
  ModuleDependencies,
  ModuleLoopDefinition,
} from "../../types/module.type.js";
import type { Task } from "../../types/task.type.js";
import { isBrowserDisconnectError } from "../../utils/browser.js";
import { jitter } from "../../utils/time.js";
import {
  checkProductNames,
  copyAccountTemplate,
  generateAccountTransaction,
} from "./api.js";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_RETRY_ATTEMPT,
  ORDER_DETAIL_URL,
  ORDER_LIST_URL,
  STATUS_PATTERNS,
  URL_PATTERNS,
  WEBCHAT_URL,
} from "./constants.js";
import {
  AlreadyProcessedError,
  NoAccountError,
  NoProductBindError,
  TransactionExistNoAccountError,
} from "./errors.js";
import {
  ensureShopeeChatboxInAllBuyer,
  getAllNewChat,
  replyNewChat,
  sendChatMessage,
} from "./helpers/chatbox.helper.js";
import {
  addNewOrder,
  canSendAutoReply,
  claimOrderForProcessing,
  claimQueuedOrdersForEnqueue,
  getFollowUpCheckpoint,
  getOrder,
  isFollowUpEnqueued,
  recoverOrphanedOrders,
  releaseOrderForRetry,
  saveFollowUpCheckpoint,
  saveOrUpdateLastChat,
  updateOrderStatus,
} from "./helpers/db.helper.js";
import { selectLanguage } from "./helpers/language-selector.helper.js";
import { handleLogin, handleVerify } from "./helpers/login.helper.js";
import {
  checkOrderState,
  ensureChatOpen,
  extractOrderIds,
  extractProducts,
  extractTotalPrice,
  extractUsername,
  processShipping,
  refreshOrderList,
} from "./helpers/order.helper.js";
import { generateItemPayload } from "./helpers/product-payload.helper.js";
// Locators
import { getOrderStatus } from "./locators/order-detail.js";
import type {
  AccountUser,
  FailedAccountUser,
  TransactionAccountPayload,
} from "./types/api.type.js";
import type { ShopeeOrderConfig } from "./types/config.type.js";
import type { OrderStatus } from "./types/order.type.js";
import type { ProductList } from "./types/product.type.js";

export class ShopeeOrderModule extends BaseModule {
  private moduleConfig: ShopeeOrderConfig;
  private orderPage: Page | null = null;
  private chatPage: Page | null = null;
  private isLanguageSelected: boolean = false;

  constructor(
    deps: ModuleDependencies,
    instanceId: string,
    config: ModuleConfig,
  ) {
    super(deps, instanceId, config);
    this.moduleConfig = config as unknown as ShopeeOrderConfig;
  }

  // ==========================================================================
  // Abstract method implementations
  // ==========================================================================

  async setupSchema(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        module_instance_id TEXT NOT NULL,
        orderId TEXT NOT NULL,
        status TEXT NOT NULL,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        taskId TEXT,
        updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (orderId, module_instance_id)
      );
    `);

    const orderColumns = new Set(
      this.db
        .all<{ name: string }>("PRAGMA table_info(orders)")
        .map(({ name }) => name),
    );
    if (!orderColumns.has("taskId")) {
      this.db.exec("ALTER TABLE orders ADD COLUMN taskId TEXT");
    }
    if (!orderColumns.has("updatedAt")) {
      this.db.exec("ALTER TABLE orders ADD COLUMN updatedAt DATETIME");
    }
    this.db.exec(`
      UPDATE orders
      SET updatedAt = COALESCE(updatedAt, createdAt, CURRENT_TIMESTAMP)
      WHERE updatedAt IS NULL;
      CREATE INDEX IF NOT EXISTS idx_orders_task_id ON orders(taskId);
    `);

    const chatColumns = this.db.all<{ name: string }>(
      "PRAGMA table_info(shopee_chat)",
    );
    if (
      chatColumns.length > 0 &&
      !chatColumns.some(({ name }) => name === "module_instance_id")
    ) {
      this.db.transaction(() => {
        this.db.exec(`
          DROP TABLE shopee_chat;
          CREATE TABLE shopee_chat (
            module_instance_id TEXT NOT NULL,
            username TEXT NOT NULL,
            lastChat DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (module_instance_id, username)
          );
        `);
      });
    } else {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS shopee_chat (
          module_instance_id TEXT NOT NULL,
          username TEXT NOT NULL,
          lastChat DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (module_instance_id, username)
        );
      `);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shopee_follow_up_checkpoint (
        module_instance_id TEXT NOT NULL,
        orderId TEXT NOT NULL,
        next_message_index INTEGER NOT NULL DEFAULT 0,
        updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (module_instance_id, orderId)
      );
    `);

    this.logger.info("Database schema initialized");
  }

  async init(): Promise<void> {
    this.setRunning(true);
    const recovered = recoverOrphanedOrders(
      this.db,
      this.instanceId,
      (taskId, order) => {
        this.taskManager.enqueueTask({
          id: taskId,
          moduleInstanceId: this.instanceId,
          type: "processOrder",
          payload: { orderId: order.orderId, status: order.status },
        });
      },
    );
    if (recovered) {
      this.logger.info(`Recovered ${recovered} orphaned Shopee orders`);
    }
    this.logger.info("ShopeeOrderModule initialized");
  }

  async stop(): Promise<void> {
    await this.cleanup();
    this.orderPage = null;
    this.chatPage = null;
    this.logger.info("ShopeeOrderModule stopped");
  }

  getLoopDefinitions(): ModuleLoopDefinition[] {
    return [
      {
        name: "order-discovery",
        defaultIntervalMs: 10_000,
        execute: (signal) => this.runOrderDiscovery(signal),
      },
      {
        name: "auto-reply",
        defaultIntervalMs: 5_000,
        enabled: this.moduleConfig.auto_reply_chat === true,
        execute: (signal) => this.checkAndReplyChats(signal),
      },
    ];
  }

  // ==========================================================================
  // Loop handler
  // ==========================================================================

  private async runOrderDiscovery(signal: AbortSignal): Promise<void> {
    let shouldRefresh = false;
    let stopReason: string | null = null;
    try {
      signal.throwIfAborted();
      // Gunakan dedicated page untuk loop, buat baru jika belum ada atau sudah ditutup
      if (!this.orderPage || this.orderPage.isClosed()) {
        const context = await this.getOrCreateContext("shopee");
        signal.throwIfAborted();
        this.orderPage = await context.newPage();
        this.orderPage.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
      }
      const orderPage = this.orderPage;
      const abortHandler = () => {
        if (!orderPage.isClosed()) void orderPage.close().catch(() => {});
      };
      signal.addEventListener("abort", abortHandler, { once: true });

      try {
        if (orderPage.url() === "about:blank") {
          await orderPage.goto(ORDER_LIST_URL, {
            waitUntil: "domcontentloaded",
          });
          if (!this.isLanguageSelected) {
            await selectLanguage(orderPage);
            this.isLanguageSelected = true;
          }
        }

        // Check if on login this.loopPage
        if (orderPage.url().includes(URL_PATTERNS.LOGIN)) {
          try {
            this.logger.info("Mencoba Login ke Shopee");
            await handleLogin(
              orderPage,
              this.moduleConfig.loginKey,
              this.moduleConfig.password,
            );
            this.logger.info("Login ke Shopee Berhasil");
            await this.saveSession("shopee");
          } catch (error) {
            stopReason = (error as Error).message;
            this.logger.error(
              `Module akan dihentikan karena Shopee Gagal Login: ${(error as Error).message}`,
              {
                instanceId: this.instanceId,
              },
              {
                level: "ERROR",
                context: "ShopeeLogin",
                customMessage: `‼️ Shopee ${this.instanceId} pada bot akan dihentikan.\nTerjadi kegagalan saat login: ${(error as Error).message}`,
              },
            );
            throw error;
          }
        }

        // Check if on verify this.loopPage
        if (orderPage.url().includes(URL_PATTERNS.VERIFY)) {
          try {
            await handleVerify(orderPage);
          } catch (error) {
            stopReason = (error as Error).message;
            this.logger.error(
              `Module akan dihentikan karena Shopee Gagal Verify login: ${(error as Error).message}`,
              {
                instanceId: this.instanceId,
              },
              {
                level: "ERROR",
                context: "ShopeeLogin",
                customMessage: `‼️ Shopee ${this.instanceId} pada bot akan dihentikan.\nTerjadi kegagalan saat Verify login: ${(error as Error).message}`,
              },
            );
            throw error;
          }
        }

        // Ensure we're on order list this.loopPage after login/verify
        if (!orderPage.url().includes(URL_PATTERNS.NEW_ORDER_LIST)) {
          await orderPage.goto(ORDER_LIST_URL, {
            waitUntil: "domcontentloaded",
          });
        } else {
          // Get order cards
          const { orderIds, message: extractOrderErrorMsg } =
            await extractOrderIds(orderPage);

          if (extractOrderErrorMsg) {
            this.logger.warn(extractOrderErrorMsg);
          }

          if (orderIds.length > 0) {
            // Update status to queued
            for (const id of orderIds) {
              addNewOrder(this.db, this.instanceId, id);
            }
          }

          // Claim queued orders before enqueueing so the same orderId is only scheduled once.
          const processableOrders = claimQueuedOrdersForEnqueue(
            this.db,
            this.instanceId,
            (taskId, order) => {
              this.taskManager.enqueueTask({
                id: taskId,
                moduleInstanceId: this.instanceId,
                type: "processOrder",
                payload: { orderId: order.orderId, status: order.status },
              });
            },
          );
          if (processableOrders.length) {
            this.logger.info(
              `Enqueued ${processableOrders.length} Shopee orders for processing`,
            );
          }

          shouldRefresh = true;
        }
      } finally {
        signal.removeEventListener("abort", abortHandler);
      }
    } catch (error) {
      if (stopReason) await this.requestStop(stopReason);
      throw error;
    }

    if (shouldRefresh) {
      signal.throwIfAborted();
      if (this.orderPage && !this.orderPage.isClosed()) {
        await refreshOrderList(this.orderPage);
      }
    }
  }

  // ==========================================================================
  // Task handlers
  // ==========================================================================

  async processOrder(task: Task): Promise<void> {
    const { orderId } = task.payload as {
      orderId: string;
      status: OrderStatus;
    };

    const currentOrder = getOrder(this.db, this.instanceId, orderId);
    if (!currentOrder) {
      this.logger.warn(
        `Skipping order ${orderId}: order record tidak ditemukan`,
      );
      return;
    }

    if (currentOrder.status === "success" || currentOrder.status === "failed") {
      this.logger.info(
        `Skipping order ${orderId}: status sudah ${currentOrder.status}`,
      );
      return;
    }

    if (!claimOrderForProcessing(this.db, this.instanceId, orderId, task.id)) {
      const latestStatus =
        getOrder(this.db, this.instanceId, orderId)?.status ||
        currentOrder.status;
      this.logger.info(
        `Skipping order ${orderId}: sudah diklaim task lain (status: ${latestStatus})`,
      );
      return;
    }

    this.logger.info(`Processing order ${orderId}`);

    let orderStatus = currentOrder.status;
    const orderUrl = ORDER_DETAIL_URL(orderId);
    let page: Page | null = null;
    let abortHandler: (() => void) | null = null;

    try {
      task.signal.throwIfAborted();
      const context = await this.getOrCreateContext("shopee");
      task.signal.throwIfAborted();
      page = await context.newPage();
      await this.bringPageToFront(page, task.signal);
      page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
      abortHandler = () => {
        if (page && !page.isClosed()) {
          void page.close().catch(() => {});
        }
      };
      task.signal.addEventListener("abort", abortHandler, { once: true });
      task.signal.throwIfAborted();

      await page.goto(orderUrl, { waitUntil: "domcontentloaded" });

      for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPT; attempt++) {
        try {
          task.signal.throwIfAborted();
          const orderState = await checkOrderState(page);

          if (orderState === "processed") {
            const stateText =
              (await getOrderStatus(page).textContent())?.trim() || "";
            if (!stateText) {
              throw new ElementNotFoundError("status pesanan tidak ditemukan");
            }
            if (
              STATUS_PATTERNS.ALREADY_PROCESSED.test(stateText) &&
              orderStatus !== "processing"
            ) {
              throw new AlreadyProcessedError("Pesanan telah diproses manual");
            }
            if (STATUS_PATTERNS.CANCELLED.test(stateText)) {
              throw new AlreadyProcessedError("Pesanan dibatalkan pembeli");
            }
          }

          const { username, message: usernameErrorMsg } = await extractUsername(
            page,
            orderId,
          );
          if (usernameErrorMsg) {
            this.logger.warn(usernameErrorMsg);
          }
          const products = await extractProducts(page);
          const totalPrice = await extractTotalPrice(page);

          let jasaKirim = "";
          if (orderStatus !== "processing") {
            jasaKirim = await processShipping(page, task.signal);
            updateOrderStatus(
              this.db,
              this.instanceId,
              orderId,
              "processing",
              task.id,
            );
            orderStatus = "processing";
          }

          await page.reload({ waitUntil: "domcontentloaded" });
          const chatInput = await ensureChatOpen(page);

          const platformProducts = await checkProductNames(
            this.apiBaseUrl,
            this.authCredentials,
            products.map((p) => ({ name: p.name, variant: p.variant })),
            task.signal,
          );
          const productList: ProductList[] = [];

          for (const [index, pp] of platformProducts.entries()) {
            const sourceProduct = products[index];

            if (!pp.isFound) {
              this.logger.warn(
                `${orderId}: ${pp.name}${pp.variant ? ` (${pp.variant})` : ""} tidak terdaftar di produk platform aplikasi`,
              );
            } else if (!pp.product_variant_id) {
              this.logger.warn(
                `${orderId}: ${pp.name}${pp.variant ? ` (${pp.variant})` : ""} tidak memiliki product variant id`,
              );
            } else {
              for (let i = 0; i < sourceProduct.qty; i++) {
                productList.push({
                  id: pp.product_variant_id,
                  name: pp.name,
                  price: sourceProduct.price,
                  variant: pp.variant,
                });
              }
            }
          }

          if (!productList.length) {
            throw new NoProductBindError(
              "Tidak ada nama produk yang terdaftar di produk platform aplikasi",
            );
          }

          const itemPayload = generateItemPayload(productList, totalPrice);
          const transactionPayload: TransactionAccountPayload = {
            customer: username,
            platform: "Shopee",
            total_price: totalPrice,
            items: itemPayload,
          };

          const generatedAccounts = await generateAccountTransaction(
            this.apiBaseUrl,
            this.authCredentials,
            orderId,
            transactionPayload,
            task.signal,
          );

          let messagesToSend: string[] = [];

          for (const acc of generatedAccounts) {
            if ((acc as FailedAccountUser).availability_status) {
              const status =
                (acc as FailedAccountUser).availability_status === "COOLDOWN"
                  ? "COOLDOWN"
                  : "AKUN TIDAK TERSEDIA";
              this.logger.warn(
                `${orderId}: gagal generate akun untuk item ${(acc as FailedAccountUser).product_name}. status: ${status}`,
              );
            } else {
              const template = copyAccountTemplate(
                (acc as AccountUser).profile,
                (acc as AccountUser).account,
              );
              if (template) {
                messagesToSend.push(template);
              }
            }
          }

          if (!messagesToSend.length) {
            throw new NoAccountError("Tidak ada akun yang bisa dikirimkan");
          }

          if (this.moduleConfig.message_before?.length) {
            messagesToSend = [
              ...this.moduleConfig.message_before,
              ...messagesToSend,
            ];
          }
          if (this.moduleConfig.message_after?.length) {
            messagesToSend = [
              ...messagesToSend,
              ...this.moduleConfig.message_after,
            ];
          }

          for (const msg of messagesToSend) {
            task.signal.throwIfAborted();
            await sendChatMessage(chatInput, msg, task.signal);
          }

          if (
            !updateOrderStatus(
              this.db,
              this.instanceId,
              orderId,
              "success",
              task.id,
            )
          ) {
            throw new Error(`Order ${orderId} could not be marked successful`);
          }
          this.logger.info(`Order ${orderId} berhasil diproses`);

          if (
            this.moduleConfig.follow_up &&
            !isFollowUpEnqueued(this.db, this.instanceId, orderId)
          ) {
            const intervalDays = this.moduleConfig.follow_up_interval_days ?? 1;
            const executeAt = new Date();
            executeAt.setDate(executeAt.getDate() + intervalDays);

            this.taskManager.enqueueTask({
              moduleInstanceId: this.instanceId,
              type: "sendFollowUp",
              payload: { orderId },
              executeAt,
            });
            this.logger.info(
              `Follow-up task for order ${orderId} enqueued to run at ${executeAt.toISOString()}`,
            );
          }

          if (jasaKirim === "jkp") {
            this.logger.warn(
              `${orderId}: Jasa kirim toko tidak terdeteksi, silahkan chat CS shopee untuk pengiriman`,
              { instanceId: this.instanceId },
              {
                level: "NEED_ACTION",
                context: "ShopeeProcessOrder",
                customMessage: `⚠️ Jasa kirim toko tidak terdeteksi, silahkan chat CS shopee untuk pengiriman.\n\nProses order berhasil, perlu langkah manual untuk menyelesaikan pesananmu.\n\nOrder Id: ${orderId}\nUrl: ${orderUrl}`,
              },
            );
          }

          return;
        } catch (error) {
          const nonRetryError =
            error instanceof AlreadyProcessedError ||
            error instanceof NoAccountError ||
            error instanceof NoProductBindError ||
            error instanceof TransactionExistNoAccountError;

          if (
            !task.signal.aborted &&
            !nonRetryError &&
            attempt < MAX_RETRY_ATTEMPT
          ) {
            this.logger.warn(
              `${orderId}: Mengulangi proses pesanan (${attempt + 1}/${MAX_RETRY_ATTEMPT}): ${(error as Error).message}`,
            );
            const waitTime = jitter(400 * 2 ** (attempt - 1));
            await this.sleep(waitTime, task.signal);
            await page.reload({ waitUntil: "domcontentloaded" });
            continue;
          }

          throw error;
        }
      }
    } catch (error) {
      if (task.signal.aborted) {
        releaseOrderForRetry(this.db, this.instanceId, orderId, task.id);
        throw error;
      }
      if (
        isBrowserDisconnectError(error) &&
        task.retryCount < task.maxRetries
      ) {
        throw error;
      }
      const primaryError =
        error instanceof Error ? error : new Error(String(error));
      updateOrderStatus(this.db, this.instanceId, orderId, "failed", task.id);
      this.logger.error(
        `${orderId}: Gagal memproses pesanan: ${primaryError.message}`,
        { instanceId: this.instanceId },
        {
          level: "ERROR",
          context: "ShopeeProcessOrder",
          customMessage: `‼️ Gagal Memproses Pesanan Shopee: ${primaryError.message}\n\nUrl Order: ${orderUrl}`,
        },
      );

      if (
        page &&
        !page.isClosed() &&
        this.moduleConfig.message_fallback &&
        !task.signal.aborted
      ) {
        try {
          await page.reload({ waitUntil: "domcontentloaded" });
          const chatInput = await ensureChatOpen(page);
          await sendChatMessage(
            chatInput,
            this.moduleConfig.message_fallback,
            task.signal,
          );
        } catch (fallbackError) {
          this.logger.warn(
            `${orderId}: Failed to send fallback message: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
          );
        }
      }

      throw error;
    } finally {
      if (abortHandler) {
        task.signal.removeEventListener("abort", abortHandler);
      }
      if (page && !page.isClosed()) {
        await page.close().catch(() => {});
      }
    }
  }

  async sendFollowUp(task: Task): Promise<void> {
    const { orderId } = task.payload as { orderId: string };
    this.logger.info(`Sending follow-up messages for order ${orderId}`);

    const orderUrl = ORDER_DETAIL_URL(orderId);
    let page: Page | null = null;
    let abortHandler: (() => void) | null = null;

    try {
      task.signal.throwIfAborted();
      const context = await this.getOrCreateContext("shopee");
      task.signal.throwIfAborted();
      page = await context.newPage();
      await this.bringPageToFront(page, task.signal);
      page.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
      abortHandler = () => {
        if (page && !page.isClosed()) {
          void page.close().catch(() => {});
        }
      };
      task.signal.addEventListener("abort", abortHandler, { once: true });
      task.signal.throwIfAborted();

      await page.goto(orderUrl, { waitUntil: "domcontentloaded" });
      const chatInput = await ensureChatOpen(page);
      const messages = this.moduleConfig.follow_up_messages;
      if (messages?.length) {
        const startIndex = Math.min(
          getFollowUpCheckpoint(this.db, this.instanceId, orderId),
          messages.length,
        );
        for (let index = startIndex; index < messages.length; index++) {
          task.signal.throwIfAborted();
          await sendChatMessage(chatInput, messages[index], task.signal);
          saveFollowUpCheckpoint(this.db, this.instanceId, orderId, index + 1);
        }
        this.logger.info(
          `Follow-up messages successfully sent for order ${orderId}`,
        );
      } else {
        this.logger.warn(
          `No follow-up messages configured, skipped sending for order ${orderId}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to send follow-up for order ${orderId}: ${(error as Error).message}`,
      );
      throw error;
    } finally {
      if (abortHandler) {
        task.signal.removeEventListener("abort", abortHandler);
      }
      if (page && !page.isClosed()) {
        await page.close().catch(() => {});
      }
    }
  }

  private async checkAndReplyChats(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.chatPage || this.chatPage.isClosed()) {
      const context = await this.getOrCreateContext("shopee");
      signal.throwIfAborted();
      this.chatPage = await context.newPage();
      this.chatPage.setDefaultTimeout(DEFAULT_TIMEOUT_MS);
    }
    const chatPage = this.chatPage;
    const abortHandler = () => {
      if (!chatPage.isClosed()) void chatPage.close().catch(() => {});
    };
    signal.addEventListener("abort", abortHandler, { once: true });

    try {
      if (
        chatPage.url() === "about:blank" ||
        !chatPage.url().includes(WEBCHAT_URL)
      ) {
        await chatPage.goto(WEBCHAT_URL, { waitUntil: "domcontentloaded" });
      }

      await ensureShopeeChatboxInAllBuyer(chatPage);
      const newChat = await getAllNewChat(chatPage);
      if (newChat.length) {
        const messageToSend: string[] | undefined =
          this.moduleConfig.reply_messages;
        if (messageToSend?.length) {
          for (const chat of newChat) {
            signal.throwIfAborted();
            if (canSendAutoReply(this.db, this.instanceId, chat.username)) {
              await replyNewChat(chatPage, chat.locator, messageToSend);
              saveOrUpdateLastChat(this.db, this.instanceId, chat.username);
              this.logger.info(
                `Auto reply successfully sent to ${chat.username}`,
              );
            } else {
              this.logger.debug(
                `Skip auto reply for ${chat.username} (already replied within 24 hours)`,
              );
            }
          }
        }
      }
    } catch (error) {
      this.logger.error(
        `Error in auto reply chat: ${(error as Error).message}`,
      );
      throw error;
    } finally {
      signal.removeEventListener("abort", abortHandler);
    }
  }
}
