import test from "node:test";
import assert from "node:assert/strict";

import {
  FAVORITE_BOT_STATUSES,
  buildFavoriteBotActions,
  favoriteBotDesiredSharesBySide,
  favoriteBotEffectiveLevel,
  favoriteBotStatusLabel,
} from "../scripts/favorite-bot-core.mjs";

const baseFavorite = {
  id: "470707",
  key: "470707",
  title: "Will Bitcoin go up?",
  strategy: {
    amountUsd: 100,
    level: 2,
    orderExpiresAtSec: 1_782_600_000,
    shares: 100,
    side: "both",
  },
};

const activeSummary = {
  asks: [
    { active: true, noPrice: 0.48, quantity: 500, rank: 1, yesPrice: 0.52 },
    { active: true, noPrice: 0.49, quantity: 600, rank: 2, yesPrice: 0.51 },
    { active: false, noPrice: 0.5, quantity: 20, rank: 3, yesPrice: 0.5 },
  ],
  bids: [
    { active: true, noPrice: 0.53, quantity: 500, rank: 1, yesPrice: 0.47 },
    { active: true, noPrice: 0.54, quantity: 600, rank: 2, yesPrice: 0.46 },
    { active: false, noPrice: 0.55, quantity: 20, rank: 3, yesPrice: 0.45 },
  ],
};

test("favorite bot status vocabulary includes every UI state from the spec", () => {
  assert.deepEqual(FAVORITE_BOT_STATUSES, [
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
  assert.equal(favoriteBotStatusLabel("manual_attention"), "需人工处理");
  assert.equal(favoriteBotStatusLabel("waiting_effective_level"), "等待有效档");
});

test("favoriteBotDesiredSharesBySide treats Both shares as per-side size", () => {
  assert.deepEqual(favoriteBotDesiredSharesBySide({ favorite: baseFavorite, summary: activeSummary }), {
    no: 100,
    yes: 100,
  });
});

test("favoriteBotDesiredSharesBySide splits amountUsd across both sides only when shares is empty", () => {
  assert.deepEqual(favoriteBotDesiredSharesBySide({
    favorite: { ...baseFavorite, strategy: { ...baseFavorite.strategy, shares: null } },
    summary: activeSummary,
  }), {
    no: Number((50 / 0.49).toFixed(6)),
    yes: Number((50 / 0.46).toFixed(6)),
  });
});

test("favoriteBotEffectiveLevel only returns the configured level when that exact level is active", () => {
  assert.deepEqual(favoriteBotEffectiveLevel({ level: 2, side: "yes", summary: activeSummary }), {
    outcome: "yes",
    price: 0.46,
    quantity: 600,
    rank: 2,
  });
  assert.deepEqual(favoriteBotEffectiveLevel({ level: 2, side: "no", summary: activeSummary }), {
    outcome: "no",
    price: 0.49,
    quantity: 600,
    rank: 2,
  });
  assert.equal(favoriteBotEffectiveLevel({ level: 3, side: "yes", summary: activeSummary }), null);
});

test("buildFavoriteBotActions places and requotes buys while the configured level is effective", () => {
  const place = buildFavoriteBotActions({
    favorite: baseFavorite,
    nowSec: 1_782_500_000,
    openOrders: [],
    positions: [],
    summary: activeSummary,
  });
  assert.deepEqual(place.map((action) => ({
    price: action.price,
    shares: action.shares,
    side: action.side,
    type: action.type,
  })), [
    { price: 0.46, shares: 100, side: "yes", type: "place_buy" },
    { price: 0.49, shares: 100, side: "no", type: "place_buy" },
  ]);
  assert.equal(place.status, "running");

  const requote = buildFavoriteBotActions({
    favorite: baseFavorite,
    nowSec: 1_782_500_000,
    openOrders: [
      { id: "old-yes", price: 0.47, remainingShares: 100, side: "yes", status: "OPEN", type: "buy" },
      { id: "old-no", price: 0.48, remainingShares: 100, side: "no", status: "OPEN", type: "buy" },
    ],
    positions: [],
    summary: activeSummary,
  });
  assert.deepEqual(requote.map((action) => ({
    orderId: action.orderId,
    price: action.price,
    side: action.side,
    type: action.type,
  })), [
    { orderId: "old-yes", price: undefined, side: "yes", type: "cancel_buy" },
    { orderId: undefined, price: 0.46, side: "yes", type: "place_buy" },
    { orderId: "old-no", price: undefined, side: "no", type: "cancel_buy" },
    { orderId: undefined, price: 0.49, side: "no", type: "place_buy" },
  ]);
  assert.equal(requote.status, "requote");
});

test("buildFavoriteBotActions cancels stale buys when the configured level is not effective", () => {
  const actions = buildFavoriteBotActions({
    favorite: { ...baseFavorite, strategy: { ...baseFavorite.strategy, level: 3 } },
    nowSec: 1_782_500_000,
    openOrders: [
      { id: "buy-yes", price: 0.45, remainingShares: 100, side: "yes", status: "OPEN", type: "buy" },
    ],
    positions: [],
    summary: activeSummary,
  });
  assert.deepEqual(actions.map((action) => ({ orderId: action.orderId, side: action.side, type: action.type })), [
    { orderId: "buy-yes", side: "yes", type: "cancel_buy" },
  ]);
  assert.equal(actions.status, "waiting_effective_level");
});

test("buildFavoriteBotActions expires buy management at orderExpiresAtSec", () => {
  const actions = buildFavoriteBotActions({
    favorite: baseFavorite,
    nowSec: 1_782_600_001,
    openOrders: [
      { id: "buy-yes", price: 0.46, remainingShares: 100, side: "yes", status: "OPEN", type: "buy" },
    ],
    positions: [],
    summary: activeSummary,
  });
  assert.deepEqual(actions.map((action) => action.type), ["cancel_buy"]);
  assert.equal(actions.status, "expired");
});

test("buildFavoriteBotActions cancels remaining buys and sells filled shares at protected market price", () => {
  const actions = buildFavoriteBotActions({
    favorite: baseFavorite,
    nowSec: 1_782_500_000,
    openOrders: [
      { id: "buy-no", price: 0.49, remainingShares: 100, side: "no", status: "OPEN", type: "buy" },
    ],
    positions: [{ avgCost: 0.46, shares: 40, side: "yes" }],
    summary: activeSummary,
  });
  assert.deepEqual(actions.map((action) => ({
    minPrice: action.minPrice,
    orderId: action.orderId,
    price: action.price,
    side: action.side,
    type: action.type,
  })), [
    { minPrice: undefined, orderId: "buy-no", price: undefined, side: "no", type: "cancel_buy" },
    { minPrice: 0.43, orderId: undefined, price: 0.47, side: "yes", type: "sell_market" },
  ]);
  assert.equal(actions.status, "selling_market");
});

test("buildFavoriteBotActions uses cost-price protective sell and manual attention below threshold", () => {
  const actions = buildFavoriteBotActions({
    favorite: baseFavorite,
    nowSec: 1_782_500_000,
    openOrders: [],
    positions: [{ avgCost: 0.52, shares: 40, side: "no" }],
    summary: activeSummary,
  });
  assert.deepEqual(actions.map((action) => ({
    manualAttention: action.manualAttention,
    price: action.price,
    side: action.side,
    type: action.type,
  })), [
    { manualAttention: true, price: 0.52, side: "no", type: "place_protective_sell" },
  ]);
  assert.equal(actions.status, "manual_attention");
});
