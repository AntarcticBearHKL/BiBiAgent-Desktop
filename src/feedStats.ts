import { call } from './api';
import type { FeedVideo } from './types';

/// Record one loaded block of the home video stream as a group of videos and
/// keep the returned group id on each card so clicks can be traced back to the
/// exact batch that showed it.
const pending = new WeakMap<object, Promise<number | null>>();
const recorded = new WeakSet<object>();

export function recordFeedGroup(items: FeedVideo[], source: string, label: string): void {
  const fresh = items.filter(
    (item) => item && item.bvid && !item.feed_group_id && !recorded.has(item),
  );
  if (!fresh.length) return;
  for (const item of fresh) recorded.add(item);
  const payload = fresh.map((item) => ({
    bvid: item.bvid,
    title: item.title || '',
    up_name: item.owner || '',
    cover: item.pic || '',
    duration_s: Number(item.duration) || 0,
  }));
  const promise = call<{ id?: number }>('fish.feed.record', {
    source,
    label,
    items: payload,
  })
    .then((group) => {
      const id = Number(group?.id || 0);
      if (id > 0) {
        for (const item of fresh) item.feed_group_id = id;
        return id;
      }
      return null;
    })
    .catch(() => null);
  for (const item of fresh) pending.set(item, promise);
}

/// Mark one home-feed card as clicked. Called before opening the player; never
/// blocks playback when the recording call is slow or fails.
export async function markFeedCardOpened(item: FeedVideo): Promise<void> {
  if (!item || !item.bvid) return;
  let groupId = Number(item.feed_group_id || 0);
  if (!groupId) {
    const promise = pending.get(item);
    if (promise) groupId = Number((await promise) || 0);
  }
  if (groupId <= 0) return;
  try {
    await call('fish.rec.open', { id: groupId, bvid: item.bvid });
  } catch {
    /* statistics must never block playback */
  }
}
