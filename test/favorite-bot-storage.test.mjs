import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  openFavoriteBotDatabase,
  readActiveFavoriteBotRuns,
  readFavoriteBotControlOffset,
  readFavoriteBotStatus,
  recordFavoriteBotEvent,
  upsertFavoriteBotRun,
  upsertFavoriteBotStatus,
  writeFavoriteBotControlOffset,
} from "../scripts/favorite-bot-storage.mjs";

test("favorite bot sqlite storage creates required tables and persists runner state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "favorite-bot-"));
  const dbPath = join(dir, "bot.sqlite");
  try {
    const db = openFavoriteBotDatabase(dbPath);
    upsertFavoriteBotRun(db, {
      favoriteKey: "470707",
      marketId: "470707",
      runId: "run-1",
      snapshot: { favorite: { id: "470707", key: "470707", strategy: { side: "both" } } },
      status: "running",
      updatedAt: "2026-06-22T00:00:00.000Z",
    });
    assert.deepEqual(readActiveFavoriteBotRuns(db), [{
      favorite: { id: "470707", key: "470707", strategy: { side: "both" } },
      favoriteKey: "470707",
      marketId: "470707",
      runId: "run-1",
      status: "running",
      updatedAt: "2026-06-22T00:00:00.000Z",
    }]);
    recordFavoriteBotEvent(db, {
      eventId: "evt-1",
      marketId: "470707",
      payload: { type: "fill" },
      runId: "run-1",
      type: "wallet_fill",
      updatedAt: "2026-06-22T00:00:03.000Z",
    });
    upsertFavoriteBotStatus(db, {
      favoriteKey: "470707",
      marketId: "470707",
      message: "运行中",
      runId: "run-1",
      status: "running",
      updatedAt: "2026-06-22T00:00:04.000Z",
    });
    writeFavoriteBotControlOffset(db, "worker", 42);
    db.close();

    const reopened = openFavoriteBotDatabase(dbPath);
    assert.deepEqual(readFavoriteBotStatus(reopened, "470707"), {
      favoriteKey: "470707",
      marketId: "470707",
      message: "运行中",
      runId: "run-1",
      status: "running",
      updatedAt: "2026-06-22T00:00:04.000Z",
    });
    assert.equal(readFavoriteBotControlOffset(reopened, "worker"), 42);
    reopened.close();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
