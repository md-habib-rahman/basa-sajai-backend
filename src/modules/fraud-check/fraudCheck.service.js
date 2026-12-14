export const fraudCheckService = {
  async checkPhoneRisk(phone) {
    const apiKey = process.env.FRAUD_CHECKER_API_KEY;

    if (!apiKey) {
      throw new Error(
        "FRAUD_CHECKER_API_KEY is missing in environment configuration.",
      );
    }

    const cleanPhone = String(phone || "")
      .trim()
      .replace(/^(\+88|88)/, "")
      .replace(/[\s-]/g, "");

    if (!/^01[3-9]\d{8}$/.test(cleanPhone)) {
      const error = new Error(
        "Invalid Bangladeshi mobile number format. Expected 01XXXXXXXXX.",
      );
      error.statusCode = 400;
      throw error;
    }

    const url = new URL("https://fraudchecker.link/api/v1/qc/");
    url.searchParams.append("api_key", apiKey);
    url.searchParams.append("phone", cleanPhone);

    const response = await fetch(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
    });

    if (!response.ok) {
      const error = new Error(
        `Fraud Checker API responded with status ${response.status}`,
      );
      error.statusCode =
        response.status === 401 || response.status === 403
          ? 502
          : response.status;
      throw error;
    }

    const raw = await response.json();

    // 1. Extract top-level totals
    const totalParcels = Number(raw.total_parcels || 0);
    const totalDelivered = Number(raw.total_delivered || 0);
    const totalCancel = Number(raw.total_cancel || 0);

    const successRate =
      totalParcels > 0
        ? Number(((totalDelivered / totalParcels) * 100).toFixed(1))
        : 0;
    const cancelRate =
      totalParcels > 0
        ? Number(((totalCancel / totalParcels) * 100).toFixed(1))
        : 0;

    // 2. Make the Risk Decision
    let decision = {
      level: "NEW", // "LOW_RISK" | "MEDIUM_RISK" | "HIGH_RISK" | "NEW"
      label: "New Customer",
      recommendation:
        "No prior courier history found. Confirm order via phone call.",
      requireAdvancePayment: false,
    };

    if (totalParcels > 0 && totalParcels < 3) {
      decision = {
        level: "MEDIUM_RISK",
        label: "Limited History",
        recommendation: `Only ${totalParcels} past parcel(s) recorded (${successRate}% delivered). Verify address carefully.`,
        requireAdvancePayment: false,
      };
    } else if (totalParcels >= 3) {
      if (successRate >= 80) {
        decision = {
          level: "LOW_RISK",
          label: "Trusted Customer",
          recommendation: `Strong delivery history (${successRate}% success across ${totalParcels} parcels). Safe for COD.`,
          requireAdvancePayment: false,
        };
      } else if (successRate >= 60) {
        decision = {
          level: "MEDIUM_RISK",
          label: "Moderate Risk",
          recommendation: `Mixed history (${cancelRate}% cancellation rate). Confirm order before dispatch.`,
          requireAdvancePayment: false,
        };
      } else {
        decision = {
          level: "HIGH_RISK",
          label: "High Return Risk",
          recommendation: `High cancellation rate (${cancelRate}% cancelled out of ${totalParcels}). Require partial/delivery charge advance.`,
          requireAdvancePayment: true,
        };
      }
    }

    // 3. Clean per-courier breakdown (strip internal API debug metadata)
    const couriers = Object.values(raw.apis || {}).map((c) => ({
      name: c.courier_name,
      total: Number(c.total_parcels || 0),
      delivered: Number(c.total_delivered_parcels || 0),
      cancelled: Number(c.total_cancelled_parcels || 0),
    }));

    return {
      phone: cleanPhone,
      summary: {
        totalParcels,
        totalDelivered,
        totalCancel,
        successRate,
        cancelRate,
      },
      decision,
      couriers,
    };
  },
};
