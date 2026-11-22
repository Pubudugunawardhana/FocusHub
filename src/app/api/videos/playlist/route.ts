import { prisma } from '@/lib/prisma';
import { fetchPlaylist } from '@/lib/youtube';
import { categorizeVideo } from '@/lib/categorizer';
import { handle, HttpError, json, readJson, requireUserId } from '@/lib/http';

/** Imports every video of a YouTube playlist into one of the user's collections. */
export const POST = handle(async (req) => {
  const userId = await requireUserId();
  const { url, collectionId } = await readJson<{ url?: string; collectionId?: string }>(req);

  const collection = await prisma.collection.findFirst({ where: { id: collectionId || '', userId } });
  if (!collection) throw new HttpError(404, 'Collection not found');

  const playlist = await fetchPlaylist(url || '');
  const total = playlist.videos.length;
  if (total === 0) throw new HttpError(400, 'This playlist has no videos that can be added.');

  const existing = await prisma.video.findMany({
    where: { collectionId: collection.id, youtubeId: { in: playlist.videos.map((v) => v.youtubeId) } },
    select: { youtubeId: true },
  });
  const have = new Set(existing.map((v) => v.youtubeId));
  const fresh = playlist.videos.filter((v) => !have.has(v.youtubeId));

  // Smart collections: auto-set the category if it's still "General"
  if (collection.category === 'General') {
    let suggested = categorizeVideo(playlist.title);
    if (suggested === 'General' && fresh[0]) suggested = categorizeVideo(fresh[0].title);
    if (suggested !== 'General') {
      await prisma.collection.update({ where: { id: collection.id }, data: { category: suggested } });
    }
  }

  let added = 0;
  if (fresh.length > 0) {
    // New videos go to the end of the list, in playlist order
    const last = await prisma.video.findFirst({
      where: { collectionId: collection.id },
      orderBy: { order: 'desc' },
      select: { order: true },
    });
    const start = (last?.order ?? -1) + 1;
    const result = await prisma.video.createMany({
      data: fresh.map((v, i) => ({ ...v, collectionId: collection.id, userId, order: start + i })),
      skipDuplicates: true,
    });
    added = result.count;
  }

  return json({ playlistTitle: playlist.title, added, skipped: total - added, total }, 201);
});
