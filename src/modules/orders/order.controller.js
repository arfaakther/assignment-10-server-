import * as orderService from "./order.service.js";
import {
  buyerOrdersQuerySchema,
  createOrderSchema,
  operatorOrdersQuerySchema,
  orderIdSchema,
  validateWith,
} from "./order.validation.js";

/**
 * Order HTTP handlers (thin layer): validate with Zod, call the
 * service, answer with the consistent envelope. Buyer/operator
 * identity always comes from req.user (verified JWT + fresh MongoDB
 * lookup in the auth middleware) — never from the request body, and
 * prices/statuses can never be set by the client (see validation).
 */

// POST /api/orders — buyer (role "user") only, via route middleware.
export const createOrder = async (req, res, next) => {
  try {
    const data = validateWith(createOrderSchema, req.body);
    const order = await orderService.createOrder(data, req.user);

    res.status(201).json({
      success: true,
      message: "Order created successfully",
      data: order,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/orders/mine and /api/orders/my-orders — the authenticated
// buyer's own orders (same handler; my-orders adds search support).
export const getMyOrders = async (req, res, next) => {
  try {
    const query = validateWith(buyerOrdersQuerySchema, req.query);
    const { orders, pagination } = await orderService.listBuyerOrders(
      req.user.id,
      query
    );

    res.status(200).json({
      success: true,
      message: "Orders retrieved successfully",
      data: orders,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/orders/operator/mine — orders on this operator's batches.
export const getOperatorOrders = async (req, res, next) => {
  try {
    const query = validateWith(operatorOrdersQuerySchema, req.query);
    const { orders, pagination } = await orderService.listOperatorOrders(
      req.user.id,
      query
    );

    res.status(200).json({
      success: true,
      message: "Orders retrieved successfully",
      data: orders,
      pagination,
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/orders/:id — buyer detail, own orders only.
export const getOrderById = async (req, res, next) => {
  try {
    const id = validateWith(orderIdSchema, req.params.id);
    const order = await orderService.getBuyerOrderById(id, req.user.id);

    res.status(200).json({
      success: true,
      message: "Order retrieved successfully",
      data: order,
    });
  } catch (error) {
    next(error);
  }
};
