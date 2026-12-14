import { Router } from "express";
import { checkCustomerFraud } from "./fraudCheck.controller.js";
import { requireAuth } from "../../middlewares/auth.js";

const router = Router();

// GET /api/fraud-check?phone=017XXXXXXXX
router.get("/", checkCustomerFraud);

// Optional param support: GET /api/fraud-check/017XXXXXXXX
router.get("/:phone", requireAuth, checkCustomerFraud);

export default router;
