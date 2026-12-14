import express from "express";
import cors from "cors";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./config/auth.js";
import { config } from "./config/env.js";
import productRoutes from "./modules/products/products.routes.js";
import investmentRoutes from "./modules/investments/investments.routes.js";
import orderRoutes from "./modules/orders/orders.routes.js";
import userRoutes from "./modules/users/users.routes.js";
import roiRoutes from "./modules/roi/roi.routes.js";
import bankRoutes from "./modules/bank/bank.routes.js";
import steadfastRoutes from "./modules/steadfast/steadfast.routes.js";
import dashboardRoutes from "./modules/dashboard/dashboard.route.js";
import reportsRoutes from "./modules/reports/reports.routes.js";
import fraudCheckRoutes from "./modules/fraud-check/fraudCheck.routes.js";

// Express Module Registration

const app = express();
app.set("trust proxy", 1);
// 1. CORS Configuration (Allows cookies/headers from Vite frontend)
app.use(
  cors({
    origin: config.frontendUrl,
    credentials: true,
  }),
);

// 2. Better Auth Catch-All Handler
app.all("/api/auth/{*any}", toNodeHandler(auth));
app.use("/api/steadfast/webhook", steadfastRoutes);
// 3. Body Parsers (For standard API routes)
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// 4. API Domain Routes
app.use("/api/products", productRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/investments", investmentRoutes);
app.use("/api/users", userRoutes);
app.use("/api/roi", roiRoutes);
app.use("/api/bank", bankRoutes);
app.use("/api/steadfast", steadfastRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/reports", reportsRoutes);
app.use("/api/fraud-check", fraudCheckRoutes);

// 5. Health Check Route
app.get("/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date() });
});

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    message: "Welcome to the Basa Sajai API",
    timestamp: new Date(),
  });
});

// 6. Global Error Middleware
app.use((err, req, res, next) => {
  console.error("❌ Server Error:", err.stack);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal Server Error",
  });
});

export default app;
