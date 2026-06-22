const EPSILON = 1e-9;
const SELL_FLOOR_OFFSET = 0.03;

export const FAVORITE_BOT_STATUSES = Object.freeze([
  "idle",
  "queued",
  "running",
  "waiting_effective_level",
  "resting",
  "requote",
  "buy_filled",
  "selling_market",
  "protective_sell",
  "manual_attention",
  "expired",
  "stopped",
  "completed",
  "error",
]);

const STATUS_LABELS = Object.freeze({
  buy_filled: "已成交",
  completed: "已完成",
  error: "错误",
  expired: "买单到期",
  idle: "未执行",
  manual_attention: "需人工处理",
  protective_sell: "保本挂卖",
  queued: "排队中",
  requote: "调单中",
  resting: "挂单中",
  running: "运行中",
  selling_market: "卖出中",
  stopped: "已停止",
  waiting_effective_level: "等待有效档",
});

export function favoriteBotStatusLabel(status) {
  return STATUS_LABELS[status] || STATUS_LABELS.error;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round6(value) {
  return Number(Number(value).toFixed(6));
}

function strategySides(strategy = {}) {
  if (strategy.side === "both") return ["yes", "no"];
  return strategy.side === "no" ? ["no"] : ["yes"];
}

function levelAt(summary = {}, side, level) {
  const index = Math.max(0, Number(level || 1) - 1);
  const levels = side === "yes" ? summary.bids : summary.asks;
  return Array.isArray(levels) ? levels[index] : null;
}

export function favoriteBotEffectiveLevel({ level = 1, side, summary = {} } = {}) {
  const row = levelAt(summary, side, level);
  if (!row?.active) return null;
  const price = side === "yes" ? row.yesPrice : row.noPrice;
  const quantity = numberOrNull(row.quantity);
  const numericPrice = numberOrNull(price);
  if (numericPrice == null || numericPrice <= 0 || quantity == null || quantity <= 0) return null;
  return {
    outcome: side,
    price: round6(numericPrice),
    quantity,
    rank: Number(row.rank || level),
  };
}

export function favoriteBotDesiredSharesBySide({ favorite = {}, summary = {} } = {}) {
  const strategy = favorite.strategy || {};
  const sides = strategySides(strategy);
  const shares = numberOrNull(strategy.shares);
  if (shares != null && shares > 0) return Object.fromEntries(sides.map((side) => [side, round6(shares)]));

  const amount = numberOrNull(strategy.amountUsd);
  if (amount == null || amount <= 0) return {};
  const amountPerSide = strategy.side === "both" ? amount / 2 : amount;
  const result = {};
  for (const side of sides) {
    const level = favoriteBotEffectiveLevel({ level: strategy.level, side, summary });
    if (level?.price) result[side] = round6(amountPerSide / level.price);
  }
  return result;
}

function openBuyOrders(openOrders = []) {
  return (Array.isArray(openOrders) ? openOrders : []).filter((order) => (
    String(order?.type || "").toLowerCase() === "buy"
    && ["OPEN", "PARTIALLY_FILLED"].includes(String(order?.status || "OPEN").toUpperCase())
    && (numberOrNull(order?.remainingShares) ?? numberOrNull(order?.shares) ?? 0) > EPSILON
  ));
}

function openBuyForSide(orders, side) {
  return orders.find((order) => String(order?.side) === side) || null;
}

function cancelBuyAction(order) {
  return {
    orderId: order.id || order.orderId || order.hash,
    side: order.side,
    type: "cancel_buy",
  };
}

function samePrice(left, right) {
  return Math.abs(Number(left) - Number(right)) <= EPSILON;
}

function sameShares(left, right) {
  return Math.abs(Number(left) - Number(right)) <= 1e-6;
}

function targetBuyActions({ favorite, nowSec, openOrders, summary }) {
  const strategy = favorite.strategy || {};
  const buys = openBuyOrders(openOrders);
  const expiresAt = numberOrNull(strategy.orderExpiresAtSec);
  if (expiresAt != null && nowSec > expiresAt) {
    const actions = buys.map(cancelBuyAction);
    actions.status = "expired";
    return actions;
  }

  const desiredShares = favoriteBotDesiredSharesBySide({ favorite, summary });
  const actions = [];
  let waiting = false;
  let requote = false;
  let resting = false;

  for (const side of strategySides(strategy)) {
    const open = openBuyForSide(buys, side);
    const level = favoriteBotEffectiveLevel({ level: strategy.level, side, summary });
    const shares = desiredShares[side];
    if (!level || !shares) {
      waiting = true;
      if (open) actions.push(cancelBuyAction(open));
      continue;
    }

    if (!open) {
      actions.push({ price: level.price, side, shares, type: "place_buy" });
      continue;
    }

    const remainingShares = numberOrNull(open.remainingShares) ?? numberOrNull(open.shares) ?? 0;
    if (samePrice(open.price, level.price) && sameShares(remainingShares, shares)) {
      resting = true;
      continue;
    }

    requote = true;
    actions.push(cancelBuyAction(open));
    actions.push({ price: level.price, side, shares, type: "place_buy" });
  }

  actions.status = waiting
    ? "waiting_effective_level"
    : requote
      ? "requote"
      : actions.length
        ? "running"
        : resting
          ? "resting"
          : "running";
  return actions;
}

function marketSellPrice(summary = {}, side) {
  if (side === "yes") return numberOrNull(summary.bids?.[0]?.yesPrice);
  return numberOrNull(summary.asks?.[0]?.noPrice);
}

function openSellForSide(openOrders, side) {
  return (Array.isArray(openOrders) ? openOrders : []).find((order) => (
    String(order?.type || "").toLowerCase() === "sell"
    && String(order?.side) === side
    && ["OPEN", "PARTIALLY_FILLED"].includes(String(order?.status || "OPEN").toUpperCase())
  )) || null;
}

function exitActions({ openOrders = [], positions = [], summary = {} }) {
  const activePositions = (Array.isArray(positions) ? positions : [])
    .filter((position) => (numberOrNull(position?.shares) ?? 0) > EPSILON);
  if (!activePositions.length) return null;

  const actions = openBuyOrders(openOrders).map(cancelBuyAction);
  let manualAttention = false;
  let sellingMarket = false;

  for (const position of activePositions) {
    const side = String(position.side);
    if (openSellForSide(openOrders, side)) continue;
    const shares = round6(position.shares);
    const avgCost = round6(numberOrNull(position.avgCost) ?? 0);
    const current = marketSellPrice(summary, side);
    const minPrice = round6(Math.max(0, avgCost - SELL_FLOOR_OFFSET));

    if (current != null && current + EPSILON >= minPrice) {
      sellingMarket = true;
      actions.push({ minPrice, price: round6(current), side, shares, type: "sell_market" });
    } else {
      manualAttention = true;
      actions.push({ manualAttention: true, price: avgCost, side, shares, type: "place_protective_sell" });
    }
  }

  actions.status = manualAttention
    ? "manual_attention"
    : sellingMarket
      ? "selling_market"
      : "buy_filled";
  return actions;
}

export function buildFavoriteBotActions({
  favorite = {},
  nowSec = Math.floor(Date.now() / 1000),
  openOrders = [],
  positions = [],
  summary = {},
} = {}) {
  const exits = exitActions({ openOrders, positions, summary });
  if (exits) return exits;
  return targetBuyActions({ favorite, nowSec, openOrders, summary });
}
