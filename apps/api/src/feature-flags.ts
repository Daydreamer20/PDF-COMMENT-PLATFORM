import { flags, type Context } from "railway";

export interface EvaluatedPlatformFlags {
  strictBlindReviewEnabled: boolean;
  flattenedPdfExportEnabled: boolean;
  demoAccountsEnabled: boolean;
  maxConcurrentEditors: number;
}

export class RailwayFeatureFlagsService {
  private initialized = false;
  private provider: "railway-flags" | "defaults" = "defaults";

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const hasToken = Boolean(process.env.RAILWAY_TOKEN || process.env.RAILWAY_API_TOKEN);
    const projectId = process.env.RAILWAY_PROJECT_ID;
    if (!hasToken) {
      this.provider = "defaults";
      return;
    }

    try {
      await flags.init({
        scope: projectId ? { projectId } : undefined,
        timeoutMs: 2500,
      });
      this.provider = "railway-flags";
      console.log("[flags] Railway Feature Flags (Signals) initialized.");
    } catch (err) {
      this.provider = "defaults";
      console.warn(
        `[flags] Railway Feature Flags unavailable (${err instanceof Error ? err.message : "unknown error"}); using safe defaults.`
      );
    }
  }

  get activeProvider(): "railway-flags" | "defaults" {
    return this.provider;
  }

  evaluateAll(ctx?: Context): EvaluatedPlatformFlags {
    const defaultDemoEnabled = process.env.SEED_DEMO_DATA !== "false";

    if (this.provider !== "railway-flags") {
      return {
        strictBlindReviewEnabled: true,
        flattenedPdfExportEnabled: true,
        demoAccountsEnabled: defaultDemoEnabled,
        maxConcurrentEditors: 100,
      };
    }

    return {
      strictBlindReviewEnabled: flags.getBoolean("strict-blind-review-enabled", ctx, true),
      flattenedPdfExportEnabled: flags.getBoolean("flattened-pdf-export-enabled", ctx, true),
      demoAccountsEnabled: flags.getBoolean("demo-accounts-enabled", ctx, defaultDemoEnabled),
      maxConcurrentEditors: flags.getNumber("max-concurrent-editors", ctx, 100),
    };
  }

  close(): void {
    if (this.provider === "railway-flags") {
      flags.close();
    }
  }
}
