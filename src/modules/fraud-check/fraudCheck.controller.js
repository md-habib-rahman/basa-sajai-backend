import { fraudCheckService } from "./fraudCheck.service.js";

export const checkCustomerFraud = async (req, res, next) => {
  try {
    const phone = req.query.phone || req.params.phone;

    if (!phone) {
      return res.status(400).json({
        success: false,
        message: "Phone number is required (e.g., ?phone=017XXXXXXXX)",
      });
    }

    const data = await fraudCheckService.checkPhoneRisk(phone);

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        success: false,
        message: err.message,
      });
    }
    next(err);
  }
};
