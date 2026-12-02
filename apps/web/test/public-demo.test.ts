import { afterEach, describe, expect, it, vi } from "vitest";

import { proxy } from "../proxy";
import { loadDashboardState } from "@/lib/dashboard-data";
import { demoMerchant, getDeploymentMerchant } from "@/lib/merchant";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("public production demo", () => {
  it("loads only fixtures even when a live merchant and API are configured", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PASARAI_PUBLIC_DEMO", "1");
    vi.stubEnv("PASARAI_SYNTHETIC_PREVIEW", "0");
    vi.stubEnv("PASARAI_MERCHANT_ID", "production_merchant");
    vi.stubEnv("PASARAI_MERCHANT_NAME", "Production merchant");
    vi.stubEnv("PASARAI_MERCHANT_LOCATION", "Kuala Lumpur");
    vi.stubEnv("PASARAI_PRODUCT_ID", "production_product");
    vi.stubEnv("PASARAI_PRODUCT_NAME", "Production product");
    vi.stubEnv("PASARAI_API_BASE_URL", "http://upstream.test");
    vi.stubEnv(["PASARAI", "API", "BEARER", "TOKEN"].join("_"), "PLACEHOLDER");
    const upstream = vi.fn();
    vi.stubGlobal("fetch", upstream);

    expect(getDeploymentMerchant()).toBeNull();
    const state = await loadDashboardState(undefined, "2026-07-12");
    expect(state).toMatchObject({
      status: "ready",
      data: {
        provenance: "synthetic",
        merchant: demoMerchant,
        summary: { date: "2026-07-12" }
      }
    });
    expect(upstream).not.toHaveBeenCalled();
    expect(proxy().status).toBe(403);
  });

  it("retains the live authentication and API path without the demo switch", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PASARAI_PUBLIC_DEMO", "0");
    vi.stubEnv("PASARAI_SYNTHETIC_PREVIEW", "1");

    expect(await loadDashboardState()).toMatchObject({ status: "error" });
    expect(proxy().headers.get("x-middleware-next")).toBe("1");
  });
});
