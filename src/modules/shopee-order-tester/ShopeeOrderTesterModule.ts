import { BaseModule } from "../../core/BaseModule.js";
import type { ModuleConfig } from "../../types/config.type.js";
import type { ModuleDependencies } from "../../types/module.type.js";
import type { Task } from "../../types/task.type.js";
import { randBetween } from "../../utils/time.js";

export interface ShopeeOrderTesterConfig {
  loginKey?: string;
  password?: string;
  message_before?: string[];
  message_after?: string[];
  message_fallback?: string;
  auto_reply_chat?: boolean;
  reply_messages?: string[];
  follow_up?: boolean;
  follow_up_interval_days?: number;
  follow_up_messages?: string[];
}

export class ShopeeOrderTesterModule extends BaseModule {
  private moduleConfig: ShopeeOrderTesterConfig;
  private chatLoopActive: boolean = false;
  private chatTimeoutId: NodeJS.Timeout | null = null;
  private activeChatPromise: Promise<void> | null = null;

  constructor(
    deps: ModuleDependencies,
    instanceId: string,
    config: ModuleConfig,
  ) {
    super(deps, instanceId, config);
    this.moduleConfig = config as unknown as ShopeeOrderTesterConfig;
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
        PRIMARY KEY (orderId, module_instance_id)
      );
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shopee_chat (
        username TEXT NOT NULL,
        lastChat DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (username)
      );
    `);

    this.logger.info("ShopeeOrderTesterModule schema initialized");
  }

  async init(): Promise<void> {
    this.setRunning(true);
    this.logger.info("ShopeeOrderTesterModule initialized (Simulation Mode)");
  }

  async stop(): Promise<void> {
    this.chatLoopActive = false;
    if (this.chatTimeoutId) {
      clearTimeout(this.chatTimeoutId);
      this.chatTimeoutId = null;
    }
    if (this.activeChatPromise) {
      try {
        await this.activeChatPromise;
      } catch {}
    }
    this.logger.info("ShopeeOrderTesterModule stopped");
  }

  // ==========================================================================
  // Loop handler
  // ==========================================================================

  async executeLoop(): Promise<void> {
    this.logger.debug("Running Shopee order check simulation loop...");

    // Simulasi login/verify jika credentials disetel
    if (this.moduleConfig.loginKey && Math.random() < 0.05) {
      this.logger.info("Mencoba Login ke Shopee (Simulasi)");
      await this.sleep(1000);
      this.logger.info("Login ke Shopee Berhasil (Simulasi)");
    }

    // Simulasi menemukan pesanan baru (Peluang 15% setiap iterasi)
    if (Math.random() < 0.15) {
      const orderId = `MOCK-SHP-${Math.floor(randBetween(100000000, 999999999))}`;
      this.logger.info(
        `Menemukan pesanan baru di Shopee Seller Centre: ${orderId}`,
      );

      try {
        this.db.run(
          "INSERT OR IGNORE INTO orders (module_instance_id, orderId, status) VALUES (?, ?, 'queued')",
          [this.instanceId, orderId],
        );
      } catch (err) {
        this.logger.error(
          `Gagal menyimpan order baru ke SQLite: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Klaim queued orders untuk di-enqueue
    try {
      const queuedOrders = this.db.all<{ orderId: string; status: string }>(
        "SELECT orderId, status FROM orders WHERE module_instance_id = ? AND status = 'queued'",
        [this.instanceId],
      );

      if (queuedOrders.length > 0) {
        // Enqueue ke TaskManager
        for (const order of queuedOrders) {
          this.enqueueTask("processOrder", {
            orderId: order.orderId,
            status: "queued",
          });
          this.logger.info(
            `Task processOrder untuk order ${order.orderId} telah dimasukkan ke antrean`,
          );
        }

        // Update status di DB menjadi 'enqueued'
        this.db.run(
          `UPDATE orders SET status = 'enqueued' WHERE module_instance_id = ? AND orderId IN (${queuedOrders.map(() => "?").join(",")})`,
          [this.instanceId, ...queuedOrders.map((o) => o.orderId)],
        );
      }
    } catch (err) {
      this.logger.error(
        `Error mengambil/mengupdate queued orders: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Start auto reply chat loop in background if enabled and not already active
    if (this.moduleConfig.auto_reply_chat && !this.chatLoopActive) {
      this.startChatLoop();
    }

    // Sleep before next loop
    await this.sleep(randBetween(15000, 30000));
  }

  // ==========================================================================
  // Task handlers
  // ==========================================================================

  async processOrder(task: Task): Promise<void> {
    const { orderId } = task.payload as { orderId: string };

    this.logger.info(`Memulai simulasi pemrosesan order: ${orderId}`);

    // Update status di DB menjadi 'processing'
    try {
      this.db.run(
        "UPDATE orders SET status = 'processing' WHERE module_instance_id = ? AND orderId = ?",
        [this.instanceId, orderId],
      );
    } catch {}

    // Simulasikan delay navigasi dan load halaman detail pesanan
    await this.sleep(randBetween(2000, 5000));

    // Peluang keberhasilan acak (80% sukses, 20% gagal)
    const isSuccess = Math.random() < 0.8;

    if (!isSuccess) {
      // Simulasi kegagalan
      const errorMsg =
        "SimulatedShopeeError: Gagal memproses pesanan karena akun produk tidak tersedia (COOLDOWN)";

      try {
        this.db.run(
          "UPDATE orders SET status = 'failed' WHERE module_instance_id = ? AND orderId = ?",
          [this.instanceId, orderId],
        );
      } catch {}

      this.logger.error(
        `${orderId}: Gagal memproses pesanan: ${errorMsg}`,
        { instanceId: this.instanceId },
        {
          level: "ERROR",
          context: "ShopeeProcessOrder",
          customMessage: `‼️ Gagal Memproses Pesanan Shopee (Simulasi): ${errorMsg}\n\nUrl Order: https://seller.shopee.co.id/portal/sale/${orderId}`,
        },
      );

      // Kirim pesan fallback jika disetel
      if (this.moduleConfig.message_fallback) {
        this.logger.info(
          `Mengirim pesan fallback ke pembeli: "${this.moduleConfig.message_fallback}"`,
        );
        await this.sleep(1000);
      }

      throw new Error(errorMsg);
    }

    // Simulasi Sukses
    const username = `buyer_mock_${Math.floor(randBetween(1000, 9999))}`;
    const totalPrice = randBetween(50000, 250000);

    this.logger.info(`[Username Buyer]: ${username}`);
    this.logger.info(`[Products]: Netflix 1 Bulan Premium (qty: 1)`);
    this.logger.info(`[Total Price]: Rp ${totalPrice.toLocaleString("id-ID")}`);
    this.logger.info(`[Jasa Kirim]: Regular (J&T Express)`);

    // Simulasi pengiriman/proses shipping
    await this.sleep(1500);
    this.logger.info("Memilih jasa kirim dan memproses pengiriman...");

    // Simulasi klaim/generate akun platform
    await this.sleep(2000);
    this.logger.info("Meminta detail akun ke API server...");

    const mockEmail = `netflix_tester_${Math.floor(randBetween(10000, 99999))}@example.com`;
    const mockPass = Math.random().toString(36).substring(2, 10);
    this.logger.info(
      `Berhasil mendapatkan akun dari server: ${mockEmail} | ${mockPass}`,
    );

    // Simulasi pengiriman chat
    let messagesToSend = [
      `Halo Kak! Terima kasih sudah berbelanja. Berikut detail akun Netflix Kakak:\n\nEmail: ${mockEmail}\nPassword: ${mockPass}\nExpired: 30 Hari`,
    ];

    if (this.moduleConfig.message_before?.length) {
      messagesToSend = [...this.moduleConfig.message_before, ...messagesToSend];
    }
    if (this.moduleConfig.message_after?.length) {
      messagesToSend = [...messagesToSend, ...this.moduleConfig.message_after];
    }

    for (const msg of messagesToSend) {
      this.logger.info(
        `[Chat Sent to ${username}]: "${msg.substring(0, 60)}..."`,
      );
      await this.sleep(800);
    }

    // Update status di DB menjadi 'success'
    try {
      this.db.run(
        "UPDATE orders SET status = 'success' WHERE module_instance_id = ? AND orderId = ?",
        [this.instanceId, orderId],
      );
    } catch {}

    this.logger.info(`Order ${orderId} berhasil diproses (Simulasi)`);

    // Enqueue follow-up jika diaktifkan
    if (this.moduleConfig.follow_up) {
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
        `Follow-up task untuk order ${orderId} dijadwalkan pada ${executeAt.toISOString()}`,
      );
    }
  }

  async sendFollowUp(task: Task): Promise<void> {
    const { orderId } = task.payload as { orderId: string };
    this.logger.info(
      `Mengirim follow-up messages untuk order ${orderId} (Simulasi)`,
    );

    await this.sleep(2000);

    const messages = this.moduleConfig.follow_up_messages;
    if (messages?.length) {
      for (const msg of messages) {
        this.logger.info(`[Follow-up Chat Sent]: "${msg}"`);
        await this.sleep(800);
      }
      this.logger.info(
        `Follow-up messages berhasil dikirim untuk order ${orderId} (Simulasi)`,
      );
    } else {
      this.logger.warn(
        `Tidak ada follow-up messages yang dikonfigurasi untuk order ${orderId}`,
      );
    }
  }

  // ==========================================================================
  // Chat Loop Simulation
  // ==========================================================================

  private startChatLoop(): void {
    if (this.chatLoopActive) return;
    this.chatLoopActive = true;

    const runChat = async () => {
      if (!this.getIsRunning() || !this.chatLoopActive) {
        this.chatLoopActive = false;
        return;
      }

      if (this.moduleConfig.auto_reply_chat) {
        this.activeChatPromise = this.checkAndReplyChats();
        try {
          await this.activeChatPromise;
        } catch {
        } finally {
          this.activeChatPromise = null;
        }
      }

      if (this.getIsRunning() && this.chatLoopActive) {
        this.chatTimeoutId = setTimeout(runChat, 15000); // Check every 15s
      }
    };

    runChat();
    this.logger.info("Auto reply chat simulation loop started");
  }

  private async checkAndReplyChats(): Promise<void> {
    this.logger.debug("Memeriksa chat baru masuk (Simulasi)...");
    await this.sleep(1000);

    // Peluang 10% ada chat baru dari buyer
    if (Math.random() < 0.1) {
      const username = `buyer_chat_${Math.floor(randBetween(1000, 9999))}`;
      this.logger.info(`Menemukan chat baru masuk dari buyer: ${username}`);

      const replyMessages = this.moduleConfig.reply_messages;
      if (replyMessages?.length) {
        // Cek filter 24 jam (simulasi sederhana: 30% chance skip jika sudah dibalas sebelumnya)
        if (Math.random() < 0.7) {
          await this.sleep(1000);
          for (const msg of replyMessages) {
            this.logger.info(`[Auto Reply Chat Sent to ${username}]: "${msg}"`);
            await this.sleep(500);
          }

          try {
            this.db.run(
              "INSERT OR REPLACE INTO shopee_chat (username, lastChat) VALUES (?, datetime('now'))",
              [username],
            );
          } catch {}

          this.logger.info(
            `Auto reply berhasil dikirim ke ${username} (Simulasi)`,
          );
        } else {
          this.logger.debug(
            `Skip auto reply untuk ${username} (sudah dibalas dalam 24 jam)`,
          );
        }
      }
    }
  }
}
