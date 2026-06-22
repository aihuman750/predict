import { DatabaseSync } from "node:sqlite";

function serialize(value) {
  return JSON.stringify(value ?? null);
}

function deserialize(value) {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export function openFavoriteBotDatabase(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(`
    create table if not exists runs (
      run_id text primary key,
      favorite_key text not null,
      market_id text not null,
      status text not null,
      snapshot_json text not null,
      updated_at text not null
    );
    create table if not exists orders (
      order_id text primary key,
      run_id text not null,
      market_id text not null,
      side text not null,
      type text not null,
      status text not null,
      price real,
      shares real,
      updated_at text not null
    );
    create table if not exists positions (
      run_id text not null,
      market_id text not null,
      side text not null,
      shares real not null,
      avg_cost real not null,
      updated_at text not null,
      primary key (run_id, market_id, side)
    );
    create table if not exists events (
      event_id text primary key,
      run_id text,
      market_id text,
      type text not null,
      payload_json text not null,
      updated_at text not null
    );
    create table if not exists control_offsets (
      name text primary key,
      offset_value integer not null
    );
  `);
  return db;
}

export function upsertFavoriteBotRun(db, run) {
  db.prepare(`
    insert into runs (run_id, favorite_key, market_id, status, snapshot_json, updated_at)
    values (?, ?, ?, ?, ?, ?)
    on conflict(run_id) do update set
      favorite_key = excluded.favorite_key,
      market_id = excluded.market_id,
      status = excluded.status,
      snapshot_json = excluded.snapshot_json,
      updated_at = excluded.updated_at
  `).run(run.runId, run.favoriteKey, String(run.marketId), run.status, serialize(run.snapshot), run.updatedAt);
}

export function recordFavoriteBotEvent(db, event) {
  db.prepare(`
    insert or ignore into events (event_id, run_id, market_id, type, payload_json, updated_at)
    values (?, ?, ?, ?, ?, ?)
  `).run(
    event.eventId,
    event.runId ?? null,
    event.marketId == null ? null : String(event.marketId),
    event.type,
    serialize(event.payload),
    event.updatedAt,
  );
}

export function upsertFavoriteBotStatus(db, status) {
  upsertFavoriteBotRun(db, {
    favoriteKey: status.favoriteKey,
    marketId: status.marketId,
    runId: status.runId,
    snapshot: { message: status.message },
    status: status.status,
    updatedAt: status.updatedAt,
  });
}

export function readFavoriteBotStatus(db, favoriteKey) {
  const row = db.prepare(`
    select run_id, favorite_key, market_id, status, snapshot_json, updated_at
    from runs
    where favorite_key = ?
    order by updated_at desc
    limit 1
  `).get(favoriteKey);
  if (!row) return null;
  const snapshot = deserialize(row.snapshot_json) || {};
  return {
    favoriteKey: row.favorite_key,
    marketId: row.market_id,
    message: snapshot.message || "",
    runId: row.run_id,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

export function readActiveFavoriteBotRuns(db) {
  const rows = db.prepare(`
    select run_id, favorite_key, market_id, status, snapshot_json, updated_at
    from runs
    where status not in ('stopped', 'completed', 'expired', 'error')
    order by updated_at desc
  `).all();
  return rows.map((row) => {
    const snapshot = deserialize(row.snapshot_json) || {};
    return {
      favorite: snapshot.favorite || null,
      favoriteKey: row.favorite_key,
      marketId: row.market_id,
      runId: row.run_id,
      status: row.status,
      updatedAt: row.updated_at,
    };
  }).filter((row) => row.favorite);
}

export function writeFavoriteBotControlOffset(db, name, offset) {
  db.prepare(`
    insert into control_offsets (name, offset_value)
    values (?, ?)
    on conflict(name) do update set offset_value = excluded.offset_value
  `).run(name, Number(offset));
}

export function readFavoriteBotControlOffset(db, name) {
  const row = db.prepare("select offset_value from control_offsets where name = ?").get(name);
  return row ? Number(row.offset_value) : 0;
}
