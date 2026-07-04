import { BaseModule } from "../../core/BaseModule.js";
import type { ModuleConfig } from "../../types/config.type.js";
import type { ModuleDependencies } from "../../types/module.type.js";
import type { Task } from "../../types/task.type.js";
import { randBetween } from "../../utils/time.js";
import { generateNewPassword } from "../netflix/helpers/reset-password.js";
import { sendNewPasswordToServer } from "../netflix/helpers/send-new-password.js";
import type { NetflixConfig } from "../netflix/types/config.type.js";
import type { ResetPasswordPayload } from "../netflix/types/payload.type.js";
import { sanitizeEmail } from "../netflix/utils.js";

export class NetflixTesterModule extends BaseModule {
  private moduleConfig: NetflixConfig;

  constructor(
    deps: ModuleDependencies,
    instanceId: string,
    config: ModuleConfig,
  ) {
    super(deps, instanceId, config);
    this.moduleConfig = config as unknown as NetflixConfig;
  }

  // ==========================================================================
  // Abstract method implementations
  // ==========================================================================

  async setupSchema(): Promise<void> {
    this.logger.info("NetflixTesterModule schema setup (no-op)");
  }

  async init(): Promise<void> {
    this.setRunning(true);
    this.logger.info("NetflixTesterModule initialized (Simulation Mode)");
  }

  async stop(): Promise<void> {
    this.logger.info("NetflixTesterModule stopped");
  }

  // ==========================================================================
  // Task handler
  // ==========================================================================

  async resetPassword(task: Task): Promise<void> {
    let payload: ResetPasswordPayload | null;

    if (typeof task.payload === "string") {
      try {
        payload = JSON.parse(task.payload);
      } catch {
        payload = null;
      }
    } else {
      payload = task.payload as unknown as ResetPasswordPayload;
    }

    if (!payload) {
      this.logger.error("Format payload tidak valid");
      throw new Error("Parse payload json failed");
    }

    const { email, password } = payload;
    const newPassword = generateNewPassword(
      this.moduleConfig.new_password_algorithm,
      this.moduleConfig.new_password_length,
      password,
      this.moduleConfig.password_list,
    );

    const _contextName = `${sanitizeEmail(email)}`;
    this.logger.info(`Memulai simulasi ganti password netflix ${email}`);

    // Simulasi Delay
    await this.sleep(randBetween(2000, 4000));

    try {
      this.logger.info("Cek status login Netflix (Simulasi)");
      await this.sleep(1500);

      // Peluang keberhasilan acak (80% sukses, 20% gagal)
      const isSuccess = Math.random() < 0.8;

      if (!isSuccess) {
        const errorMsg =
          "SimulatedNetflixError: Gagal login ke Netflix, password salah atau akun ditangguhkan";
        this.logger.error(`Gagal login ke Netflix untuk ${email}`, {
          instanceId: this.instanceId,
        });
        throw new Error(errorMsg);
      }

      // Simulasi status login (50% log logout/perlu login, 50% log login berhasil)
      if (Math.random() < 0.5) {
        this.logger.info("Belum login, melanjutkan login (Simulasi)");
        await this.sleep(2000);
      } else {
        this.logger.info(
          "Login berhasil, melanjutkan ganti password (Simulasi)",
        );
        await this.sleep(1000);
      }

      // Peluang simulasi MFA (40% chance)
      if (Math.random() < 0.4) {
        this.logger.info(
          "Gagal mengubah password langsung, melanjutkan MFA (Simulasi)",
        );

        const mfaEventName = `netflix:mfa:${sanitizeEmail(email)}`;

        // Panggil subscribe socket event
        this.logger.info(`Mensubscribe event socket: ${mfaEventName}`);
        await this.subscribeSocketEvent(mfaEventName);

        this.logger.info(
          "Menunggu OTP MFA dikirimkan dari dashboard (300 detik)...",
        );

        // Menunggu event asinkron dari dashboard/WebSocket
        const otpData = await this.waitForSocketEvent<{
          code?: string;
          otp?: string;
          data?: string;
        }>(mfaEventName, 300_000, task.id);

        const otpCode =
          otpData?.code || otpData?.otp || otpData?.data || "123456";
        this.logger.info(`OTP MFA Diterima: ${otpCode}`);
        this.logger.info("MFA berhasil, mengulangi ubah password (Simulasi)");
        await this.sleep(1500);

        // Panggil unsubscribe socket event
        await this.unsubscribeSocketEvent(mfaEventName).catch(() => {});
      }

      // Berhasil ganti password
      this.logger.info(
        `Password Netflix ${email} berhasil diubah: ${newPassword} (Simulasi)`,
      );

      // Kirim hasil ganti password ke server API
      await sendNewPasswordToServer(
        {
          apiBaseUrl: this.apiBaseUrl,
          authCredentials: this.authCredentials,
          instanceId: this.instanceId,
        },
        {
          accountId: payload.accountId,
          email: email,
          newPassword,
        },
        (level, message, context, logToDb) => {
          this.logger.log(level, message, context, logToDb);
        },
      );
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to reset netflix password for ${email}: ${errMsg}`,
        { instanceId: this.instanceId },
        {
          level: "NEED_ACTION",
          context: "ResetNetflixPassword",
          customMessage: `‼️ Gagal reset password netflix (Simulasi) pada email ${email}\n[${errMsg}]\n\nSilahkan lakukan reset manual.`,
        },
      );
      throw error;
    }
  }
}
