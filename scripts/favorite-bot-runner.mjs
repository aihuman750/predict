#!/usr/bin/env node

import process from "node:process";

import { buildActivateOrderbook } from "../public/orderbook-core.mjs";
import { buildFavoriteBotActions, favoriteBotStatusLabel } from "./favorite-bot-core.mjs";
import {
  createFavoriteBotPredictAccountAdapter,
  readFavoriteBotPredictAccountConfig,
} from "./favorite-bot-predict-account-adapter.mjs";
import {
  openFavoriteBotDatabase,
  readActiveFavoriteBotRuns,
  readFavoriteBotControlOffset,
  upsertFavoriteBotRun,
  upsertFavoriteBotStatus,
  writeFavoriteBotControlOffset,
} from "./favorite-bot-storage.mjs";

const DEFAULT_CONTROL_URL = "https://predict-favorites.aihuman750.workers.dev";
const DEFAULT_DB_PATH = ".favorite-bot.sqlite";
const DEFAULT_CHUNK_SIZE = 150;
const DEFAULT_WS_URL = "wss://ws.predict.fun/ws";
const PRICE_EPSILON = 1e-9;
const DEFAULT_STORAGE = { upsertFavoriteBotRun };

function isTruthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").toLowerCase());
}

function apiUrl(baseUrl, pathname) {
  return new URL(pathname, baseUrl);
}

async function readJsonResponse(response, label) {
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${label}:${response.status}`);
  return payload;
}

export function buildFavoriteBotMarketChunks(marketIds = [], chunkSize = DEFAULT_CHUNK_SIZE) {
  const uniqueIds = [...new Set((Array.isArray(marketIds) ? marketIds : [])
    .map((id) => String(id || "").trim())
    .filter(Boolean))];
  const size = Math.max(1, Number(chunkSize) || DEFAULT_CHUNK_SIZE);
  const chunks = [];
  for (let index = 0; index < uniqueIds.length; index += size) {
    chunks.push(uniqueIds.slice(index, index + size));
  }
  return chunks;
}

export function favoriteBotTopicNamesForMarket(marketId) {
  return [
    `predictOrderbook/${marketId}`,
    `predictTradingStatus/${marketId}`,
  ];
}

export function buildFavoriteBotWebSocketUrl({ apiKey, baseUrl = DEFAULT_WS_URL } = {}) {
  if (!apiKey) throw new Error("predict_ws_api_key_required");
  const url = new URL(baseUrl);
  url.searchParams.set("apiKey", apiKey);
  return String(url);
}

export function buildFavoriteBotWebSocketTopics(marketIds = [], { walletJwt = "" } = {}) {
  const topics = buildFavoriteBotMarketChunks(marketIds, Number.MAX_SAFE_INTEGER)
    .flatMap((chunk) => chunk.flatMap(favoriteBotTopicNamesForMarket));
  if (walletJwt) topics.push(`predictWalletEvents/${walletJwt}`);
  return topics;
}

function parseWsPayload(message) {
  if (typeof message === "string") return JSON.parse(message);
  if (message instanceof ArrayBuffer) return JSON.parse(Buffer.from(message).toString("utf8"));
  if (ArrayBuffer.isView(message)) return JSON.parse(Buffer.from(message.buffer, message.byteOffset, message.byteLength).toString("utf8"));
  return JSON.parse(String(message));
}

function marketIdFromTopic(topic = "") {
  const parts = String(topic).split("/");
  return parts[1] ? String(parts[1]) : "";
}

function sendJson(socket, payload) {
  socket.send(JSON.stringify(payload));
}

export function createFavoriteBotWebSocketShard({
  apiKey,
  baseUrl = DEFAULT_WS_URL,
  marketIds = [],
  onError = () => {},
  onOrderbook = () => {},
  onTradingStatus = () => {},
  onWalletEvent = () => {},
  reconnect = false,
  reconnectMs = 1_000,
  walletJwt = "",
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  if (typeof WebSocketImpl !== "function") throw new Error("websocket_impl_required");
  const topics = buildFavoriteBotWebSocketTopics(marketIds, { walletJwt });
  let closed = false;
  let requestId = 1;
  let socket = null;
  let reconnectTimer = null;

  function connect() {
    socket = new WebSocketImpl(buildFavoriteBotWebSocketUrl({ apiKey, baseUrl }));
    socket.onopen = () => {
      for (const topic of topics) sendJson(socket, { method: "subscribe", params: [topic], requestId: requestId++ });
    };
    socket.onmessage = (event) => {
      let payload;
      try {
        payload = parseWsPayload(event.data);
      } catch (error) {
        onError(error);
        return;
      }

      if (payload?.type === "R" && payload.success === false) {
        onError(new Error(payload.error?.code || "predict_ws_request_failed"));
        return;
      }
      if (payload?.type !== "M") return;

      if (payload.topic === "heartbeat") {
        sendJson(socket, { data: payload.data, method: "heartbeat" });
        return;
      }
      if (String(payload.topic || "").startsWith("predictOrderbook/")) {
        onOrderbook({ marketId: marketIdFromTopic(payload.topic), orderbook: payload.data || {}, topic: payload.topic });
        return;
      }
      if (String(payload.topic || "").startsWith("predictTradingStatus/")) {
        onTradingStatus({ marketId: marketIdFromTopic(payload.topic), status: payload.data?.tradingStatus || "", topic: payload.topic });
        return;
      }
      if (String(payload.topic || "").startsWith("predictWalletEvents/")) onWalletEvent(payload.data || {});
    };
    socket.onerror = (event) => onError(event?.error || new Error("predict_ws_error"));
    socket.onclose = () => {
      if (!closed && reconnect) reconnectTimer = setTimeout(connect, reconnectMs);
    };
  }

  connect();
  return {
    close() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (socket?.close) socket.close();
    },
    get socket() {
      return socket;
    },
    topics,
  };
}

function round6(value) {
  return Number(Number(value).toFixed(6));
}

function decimalFromWei(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d+$/.test(raw)) return Number(value) || 0;
  const padded = raw.padStart(19, "0");
  const whole = padded.slice(0, -18) || "0";
  const fraction = padded.slice(-18).replace(/0+$/g, "");
  return Number(fraction ? `${whole}.${fraction}` : whole);
}

function buyOrderQuantity(order) {
  return Number(order?.remainingShares ?? order?.shares ?? 0) || 0;
}

function subtractLevel(levels, yesPrice, shares) {
  return (Array.isArray(levels) ? levels : [])
    .map((level) => {
      const price = Number(Array.isArray(level) ? level[0] : level?.price);
      const quantity = Number(Array.isArray(level) ? level[1] : level?.quantity);
      if (!Number.isFinite(price) || !Number.isFinite(quantity)) return level;
      if (Math.abs(price - yesPrice) > PRICE_EPSILON) return [price, quantity];
      return [price, Math.max(0, round6(quantity - shares))];
    })
    .filter((level) => Number(level[1]) > PRICE_EPSILON);
}

export function subtractFavoriteBotOwnOrdersFromOrderbook({ openOrders = [], orderbook = {} } = {}) {
  let bids = Array.isArray(orderbook.bids) ? orderbook.bids : [];
  let asks = Array.isArray(orderbook.asks) ? orderbook.asks : [];
  for (const order of Array.isArray(openOrders) ? openOrders : []) {
    if (String(order?.type || "").toLowerCase() !== "buy") continue;
    if (!["OPEN", "PARTIALLY_FILLED"].includes(String(order?.status || "OPEN").toUpperCase())) continue;
    const shares = buyOrderQuantity(order);
    const price = Number(order?.price);
    if (!Number.isFinite(price) || shares <= 0) continue;
    if (String(order.side) === "yes") bids = subtractLevel(bids, price, shares);
    if (String(order.side) === "no") asks = subtractLevel(asks, round6(1 - price), shares);
  }
  return { ...orderbook, asks, bids };
}

export function normalizeFavoriteBotOrderbook({ favorite = {}, openOrders = [], orderbook = {} } = {}) {
  return buildActivateOrderbook({
    market: favorite,
    orderbook: subtractFavoriteBotOwnOrdersFromOrderbook({ openOrders, orderbook }),
  });
}

function sideTokenId(favorite = {}, side) {
  const outcomes = Array.isArray(favorite.outcomes) ? favorite.outcomes : [];
  const lower = String(side).toLowerCase();
  const outcome = outcomes.find((item) => {
    const label = String(item?.label || item?.name || item?.outcome || "").toLowerCase();
    return label === lower || (lower === "yes" && Number(item?.indexSet) === 1) || (lower === "no" && Number(item?.indexSet) === 2);
  });
  return outcome?.tokenId || outcome?.onChainId || outcome?.onchainId || outcome?.id || null;
}

function marketIdForFavorite(favorite = {}) {
  return String(favorite.id || favorite.marketId || favorite.key || "").trim();
}

function commandRunId(command) {
  return command.runId || `run-${command.sequence}`;
}

function statusFromCommand(command, status) {
  const favorite = command.favorite || {};
  const marketId = marketIdForFavorite(favorite);
  const runId = commandRunId(command);
  return {
    favoriteKey: String(favorite.key || marketId),
    marketId,
    message: favoriteBotStatusLabel(status),
    runId,
    status,
    updatedAt: new Date().toISOString(),
  };
}

function attachActionMarketFields(action, favorite, marketId) {
  if (!action || action.type === "cancel_buy") return action;
  return {
    ...action,
    marketId,
    outcomeTokenId: action.outcomeTokenId || sideTokenId(favorite, action.side),
  };
}

async function executeActions({ actions = [], adapter, favorite, live, marketId }) {
  if (!live || !adapter) return;
  for (const action of actions) {
    const runnable = attachActionMarketFields(action, favorite, marketId);
    if (runnable.type === "cancel_buy") await adapter.cancelOrder(runnable);
    if (["place_buy", "place_protective_sell", "sell_market"].includes(runnable.type)) await adapter.placeOrder(runnable);
  }
}

function mapRows(map, marketId) {
  const key = String(marketId || "");
  if (!key) return [];
  if (!map.has(key)) map.set(key, []);
  return map.get(key);
}

function replaceMapRows(map, marketId, rows) {
  const key = String(marketId || "");
  if (key) map.set(key, rows);
}

function eventSide(details = {}) {
  return String(details.outcome || details.outcomeName || "").toLowerCase() === "no" ? "no" : "yes";
}

function eventOrderType(details = {}) {
  return String(details.quoteType || "").toUpperCase() === "ASK" ? "sell" : "buy";
}

function reduceOpenOrder(openOrdersByMarket, marketId, orderId, filledShares) {
  const rows = mapRows(openOrdersByMarket, marketId);
  replaceMapRows(openOrdersByMarket, marketId, rows.map((order) => {
    if (String(order.id) !== String(orderId)) return order;
    const remainingShares = Math.max(0, round6((Number(order.remainingShares ?? order.shares) || 0) - filledShares));
    return { ...order, remainingShares, status: remainingShares > PRICE_EPSILON ? "PARTIALLY_FILLED" : "FILLED" };
  }).filter((order) => Number(order.remainingShares ?? order.shares ?? 0) > PRICE_EPSILON));
}

function upsertPosition(positionsByMarket, marketId, position) {
  const rows = mapRows(positionsByMarket, marketId);
  const index = rows.findIndex((row) => row.side === position.side);
  if (index === -1) {
    rows.push(position);
    return;
  }
  const current = rows[index];
  const totalShares = round6((Number(current.shares) || 0) + position.shares);
  const avgCost = totalShares > 0
    ? round6(((Number(current.avgCost) || 0) * (Number(current.shares) || 0) + position.avgCost * position.shares) / totalShares)
    : 0;
  rows[index] = { ...current, avgCost, shares: totalShares };
}

function reducePosition(positionsByMarket, marketId, side, soldShares) {
  const rows = mapRows(positionsByMarket, marketId);
  replaceMapRows(positionsByMarket, marketId, rows.map((position) => (
    position.side === side ? { ...position, shares: Math.max(0, round6((Number(position.shares) || 0) - soldShares)) } : position
  )).filter((position) => Number(position.shares) > PRICE_EPSILON));
}

export function applyFavoriteBotWalletEventToState({
  event = {},
  openOrdersByMarket = new Map(),
  positionsByMarket = new Map(),
  seenEventIds = new Set(),
} = {}) {
  const details = event.details || {};
  const marketId = String(details.marketId || event.marketId || "");
  if (!marketId) return "";
  const orderId = String(event.orderId || event.orderHash || details.orderId || "");
  const eventId = event.settlementId || [
    orderId,
    event.kind,
    event.fill?.executedSizeWei,
    event.fill?.executedPriceWei,
  ].filter(Boolean).join(":");
  if (event.type === "orderTransactionSuccess" || event.type === "orderTransactionSubmitted") {
    if (eventId && seenEventIds.has(eventId)) return marketId;
    if (eventId) seenEventIds.add(eventId);
  }

  if (event.type === "orderAccepted") {
    const shares = Number(details.quantity) || 0;
    const filled = Number(details.quantityFilled) || 0;
    const order = {
      id: orderId,
      price: Number(details.price) || 0,
      remainingShares: Math.max(0, round6(shares - filled)),
      shares,
      side: eventSide(details),
      status: filled > 0 ? "PARTIALLY_FILLED" : "OPEN",
      type: eventOrderType(details),
    };
    const rows = mapRows(openOrdersByMarket, marketId).filter((row) => String(row.id) !== order.id);
    rows.push(order);
    replaceMapRows(openOrdersByMarket, marketId, rows);
    return marketId;
  }

  if (["orderCancelled", "orderExpired", "orderNotAccepted"].includes(event.type)) {
    replaceMapRows(openOrdersByMarket, marketId, mapRows(openOrdersByMarket, marketId)
      .filter((order) => String(order.id) !== orderId && String(order.orderId) !== orderId));
    return marketId;
  }

  if (event.type === "orderTransactionSuccess" || event.type === "orderTransactionSubmitted") {
    const fill = event.fill || details.fill || {};
    const shares = decimalFromWei(fill.executedSizeWei ?? fill.executedSize ?? details.quantityFilled);
    const price = decimalFromWei(fill.executedPriceWei ?? fill.executedPrice ?? details.price);
    const side = eventSide(details);
    if (shares > 0) {
      reduceOpenOrder(openOrdersByMarket, marketId, orderId, shares);
      if (String(event.kind || "").toUpperCase() === "SALE" || eventOrderType(details) === "sell") {
        reducePosition(positionsByMarket, marketId, side, shares);
      } else {
        upsertPosition(positionsByMarket, marketId, { avgCost: price, shares, side });
      }
    }
    return marketId;
  }

  return marketId;
}

function applyLocalActionsToState({ actions = [], marketId, openOrdersByMarket, positionsByMarket, runId }) {
  for (const action of actions) {
    if (action.type === "cancel_buy") {
      replaceMapRows(openOrdersByMarket, marketId, mapRows(openOrdersByMarket, marketId)
        .filter((order) => String(order.id) !== String(action.orderId)));
    }
    if (action.type === "place_buy") {
      const rows = mapRows(openOrdersByMarket, marketId);
      const id = `pending-${runId}-${action.side}-${action.price}`;
      if (!rows.some((order) => order.id === id)) {
        rows.push({
          id,
          price: action.price,
          remainingShares: action.shares,
          shares: action.shares,
          side: action.side,
          status: "OPEN",
          type: "buy",
        });
      }
    }
    if (action.type === "sell_market") reducePosition(positionsByMarket, marketId, action.side, action.shares);
  }
}

export async function fetchFavoriteBotCommands({
  after = 0,
  baseUrl = DEFAULT_CONTROL_URL,
  fetchImpl = globalThis.fetch,
  runnerToken,
} = {}) {
  if (!runnerToken) throw new Error("runner_token_required");
  const url = apiUrl(baseUrl, "/api/bot/runner/commands");
  url.searchParams.set("after", String(after));
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", Authorization: `Bearer ${runnerToken}` },
  });
  return readJsonResponse(response, "favorite_bot_commands_failed");
}

export async function reportFavoriteBotStatuses({
  baseUrl = DEFAULT_CONTROL_URL,
  fetchImpl = globalThis.fetch,
  runnerToken,
  statuses = [],
} = {}) {
  if (!runnerToken) throw new Error("runner_token_required");
  const response = await fetchImpl(apiUrl(baseUrl, "/api/bot/runner/status"), {
    body: JSON.stringify({ statuses }),
    headers: { Authorization: `Bearer ${runnerToken}`, "content-type": "application/json" },
    method: "POST",
  });
  return readJsonResponse(response, "favorite_bot_status_report_failed");
}

export function processFavoriteBotCommand({ activeRuns = null, command, db, nowSec = Math.floor(Date.now() / 1000) } = {}) {
  if (!command?.type) return null;
  const favorite = command.favorite || {};
  const marketId = marketIdForFavorite(favorite);
  if (!marketId) return null;

  if (command.type === "stop_buying") {
    const status = statusFromCommand(command, "stopped");
    upsertFavoriteBotStatus(db, status);
    activeRuns?.delete?.(marketId);
    return status;
  }

  if (command.type !== "start") return null;
  const actions = buildFavoriteBotActions({ favorite, nowSec, openOrders: [], positions: [], summary: command.summary || {} });
  const status = statusFromCommand(command, actions.status || "queued");
  upsertFavoriteBotRun(db, {
    favoriteKey: status.favoriteKey,
    marketId,
    runId: status.runId,
    snapshot: { actions, favorite, strategy: favorite.strategy || {} },
    status: status.status,
    updatedAt: status.updatedAt,
  });
  activeRuns?.set?.(marketId, { favorite, marketId, runId: status.runId });
  return status;
}

export async function runFavoriteBotMarketDecision({
  adapter = null,
  db,
  favorite = {},
  live = false,
  nowSec = Math.floor(Date.now() / 1000),
  onActions = () => {},
  openOrders = [],
  orderbook = {},
  positions = [],
  runId,
  storage = DEFAULT_STORAGE,
} = {}) {
  const marketId = marketIdForFavorite(favorite) || String(orderbook.marketId || "");
  const summary = normalizeFavoriteBotOrderbook({ favorite, openOrders, orderbook });
  const actions = buildFavoriteBotActions({ favorite, nowSec, openOrders, positions, summary });
  await executeActions({ actions, adapter, favorite, live, marketId });
  onActions(actions);
  const status = {
    favoriteKey: String(favorite.key || marketId),
    marketId,
    message: favoriteBotStatusLabel(actions.status || "running"),
    runId: runId || `run-${marketId}`,
    status: actions.status || "running",
    updatedAt: new Date().toISOString(),
  };
  storage.upsertFavoriteBotRun(db, {
    favoriteKey: status.favoriteKey,
    marketId,
    runId: status.runId,
    snapshot: {
      actions,
      favorite,
      message: status.message,
      summary: {
        spread: summary.spread,
        spreadEligible: summary.spreadEligible,
        updateTimestampMs: summary.updateTimestampMs,
      },
    },
    status: status.status,
    updatedAt: status.updatedAt,
  });
  return status;
}

export async function runFavoriteBotRunnerOnce({
  activeRuns = null,
  adapter = null,
  baseUrl = DEFAULT_CONTROL_URL,
  db,
  fetchImpl = globalThis.fetch,
  live = false,
  runnerToken,
} = {}) {
  const after = readFavoriteBotControlOffset(db, "worker");
  const payload = await fetchFavoriteBotCommands({ after, baseUrl, fetchImpl, runnerToken });
  const statuses = [];
  let latest = after;

  for (const command of Array.isArray(payload.commands) ? payload.commands : []) {
    latest = Math.max(latest, Number(command.sequence) || latest);
    const status = processFavoriteBotCommand({ activeRuns, command, db });
    if (status) statuses.push(status);
    if (live && adapter && command.type === "start") {
      for (const action of command.actions || []) {
        if (action.type === "cancel_buy") await adapter.cancelOrder(action);
        if (["place_buy", "place_protective_sell", "sell_market"].includes(action.type)) await adapter.placeOrder(action);
      }
    }
  }

  if (latest !== after) writeFavoriteBotControlOffset(db, "worker", latest);
  if (statuses.length) await reportFavoriteBotStatuses({ baseUrl, fetchImpl, runnerToken, statuses });
  return { latest, statuses };
}

export function createFavoriteBotWebSocketManager({
  adapter = null,
  apiKey,
  controlBaseUrl = DEFAULT_CONTROL_URL,
  chunkSize = DEFAULT_CHUNK_SIZE,
  db,
  fetchImpl = globalThis.fetch,
  live = false,
  runnerToken,
  walletJwt = "",
  WebSocketImpl = globalThis.WebSocket,
  wsBaseUrl = DEFAULT_WS_URL,
} = {}) {
  let shards = [];
  let signature = "";
  const openOrdersByMarket = new Map();
  const orderbookByMarket = new Map();
  const positionsByMarket = new Map();
  const seenWalletEvents = new Set();

  async function reportStatus(status) {
    if (!runnerToken) return;
    await reportFavoriteBotStatuses({ baseUrl: controlBaseUrl, fetchImpl, runnerToken, statuses: [status] }).catch(() => {});
  }

  function closeShards() {
    for (const shard of shards) shard.close();
    shards = [];
  }

  function setRuns(activeRuns = new Map()) {
    const runs = [...activeRuns.values()].filter((run) => run?.marketId);
    const nextSignature = runs.map((run) => String(run.marketId)).sort().join("|");
    if (nextSignature === signature) return;
    signature = nextSignature;
    closeShards();

    for (const chunk of buildFavoriteBotMarketChunks(runs.map((run) => run.marketId), chunkSize)) {
      const runByMarket = new Map(runs
        .filter((run) => chunk.includes(String(run.marketId)))
        .map((run) => [String(run.marketId), run]));
      const rerun = async (marketId) => {
        const run = runByMarket.get(String(marketId));
        const orderbook = orderbookByMarket.get(String(marketId));
        if (!run || !orderbook) return;
        const status = await runFavoriteBotMarketDecision({
          adapter,
          db,
          favorite: run.favorite,
          live,
          onActions: (actions) => {
            if (live) applyLocalActionsToState({ actions, marketId, openOrdersByMarket, positionsByMarket, runId: run.runId });
          },
          openOrders: openOrdersByMarket.get(String(marketId)) || [],
          orderbook,
          positions: positionsByMarket.get(String(marketId)) || [],
          runId: run.runId,
        });
        await reportStatus(status);
      };

      shards.push(createFavoriteBotWebSocketShard({
        apiKey,
        baseUrl: wsBaseUrl,
        marketIds: chunk,
        onOrderbook: async ({ marketId, orderbook }) => {
          orderbookByMarket.set(String(marketId), orderbook);
          await rerun(marketId);
        },
        onWalletEvent: async (event) => {
          const marketId = applyFavoriteBotWalletEventToState({
            event,
            openOrdersByMarket,
            positionsByMarket,
            seenEventIds: seenWalletEvents,
          });
          await rerun(marketId);
        },
        reconnect: true,
        walletJwt,
        WebSocketImpl,
      }));
    }
  }

  return {
    close: closeShards,
    get shards() {
      return shards;
    },
    setRuns,
  };
}

function readRunnerConfig(env = process.env) {
  if (!env.BOT_RUNNER_TOKEN) throw new Error("missing_bot_runner_token");
  return {
    baseUrl: env.PREDICT_BOT_CONTROL_URL || DEFAULT_CONTROL_URL,
    dbPath: env.PREDICT_BOT_DB || DEFAULT_DB_PATH,
    live: isTruthy(env.PREDICT_BOT_LIVE),
    pollMs: Math.max(1_000, Number(env.PREDICT_BOT_POLL_MS || 5_000)),
    runnerToken: env.BOT_RUNNER_TOKEN,
    walletJwt: env.PREDICT_BOT_JWT || "",
    wsApiKey: env.PREDICT_BOT_WS_API_KEY || env.PREDICT_BOT_API_KEY || "",
    wsEnabled: env.PREDICT_BOT_WS !== "0",
    wsUrl: env.PREDICT_BOT_WS_URL || DEFAULT_WS_URL,
  };
}

async function main() {
  const config = readRunnerConfig();
  const db = openFavoriteBotDatabase(config.dbPath);
  const adapter = config.live ? createFavoriteBotPredictAccountAdapter(readFavoriteBotPredictAccountConfig()) : null;
  const activeRuns = new Map(readActiveFavoriteBotRuns(db)
    .map((run) => [String(run.marketId), { favorite: run.favorite, marketId: run.marketId, runId: run.runId }]));
  const wsManager = config.wsEnabled && config.wsApiKey
    ? createFavoriteBotWebSocketManager({
      adapter,
      apiKey: config.wsApiKey,
      controlBaseUrl: config.baseUrl,
      db,
      live: config.live,
      runnerToken: config.runnerToken,
      walletJwt: config.walletJwt,
      wsBaseUrl: config.wsUrl,
    })
    : null;

  for (;;) {
    await runFavoriteBotRunnerOnce({
      activeRuns,
      adapter,
      baseUrl: config.baseUrl,
      db,
      live: config.live,
      runnerToken: config.runnerToken,
    });
    wsManager?.setRuns(activeRuns);
    await new Promise((resolve) => setTimeout(resolve, config.pollMs));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  });
}
