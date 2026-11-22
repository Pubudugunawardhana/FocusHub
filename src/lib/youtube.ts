import 'server-only';
import { google } from 'googleapis';
import { HttpError } from './http';

export function extractVideoId(url: string): string | null {
  const regExp = /^.*((youtu.be\/)|(v\/)|(\/u\/\w\/)|(embed\/)|(shorts\/)|(watch\?))\??v?=?([^#&?]*).*/;
  const match = url.match(regExp);
  return match && match[8]?.length === 11 ? match[8] : null;
}

function parseDuration(duration: string): string {
  const match = duration.match(/PT(\d+H)?(\d+M)?(\d+S)?/);
  if (!match) return '00:00';
  const hours = parseInt(match[1]) || 0;
  const minutes = parseInt(match[2]) || 0;
  const seconds = parseInt(match[3]) || 0;
  let result = hours > 0 ? `${hours}:` : '';
  result += `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  return result;
}

export interface VideoData {
  youtubeId: string;
  title: string;
  thumbnail: string | null;
  duration: string;
}

export async function fetchVideoData(url: string): Promise<VideoData> {
  const videoId = extractVideoId(url || '');
  if (!videoId) throw new HttpError(400, 'Invalid YouTube URL');

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (apiKey && apiKey !== 'your_youtube_api_key_here') {
    try {
      const youtube = google.youtube({ version: 'v3', auth: apiKey });
      const res = await youtube.videos.list({ part: ['snippet', 'contentDetails'], id: [videoId] });
      const info = res.data.items?.[0];
      if (!info) throw new HttpError(404, 'Video not found');
      return {
        youtubeId: videoId,
        title: info.snippet?.title || 'Untitled video',
        thumbnail: info.snippet?.thumbnails?.high?.url || info.snippet?.thumbnails?.default?.url || null,
        duration: parseDuration(info.contentDetails?.duration || ''),
      };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      console.error('YouTube API v3 failed, falling back to oEmbed', (err as Error).message);
    }
  }

  // Fallback: oEmbed (no API key needed, but no duration)
  const oembed = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
  const res = await fetch(oembed, { cache: 'no-store' });
  if (!res.ok) throw new HttpError(400, 'Could not fetch video data. Check URL or API key.');
  const data = await res.json();
  return { youtubeId: videoId, title: data.title, thumbnail: data.thumbnail_url ?? null, duration: '00:00' };
}

// ---------- Playlists ----------

export const MAX_PLAYLIST_VIDEOS = 200;

export interface PlaylistData {
  title: string;
  videos: VideoData[];
}

/** Returns the playlist id from a YouTube URL (`?list=...`), or null when the URL has none. */
export function extractPlaylistId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (!/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i.test(parsed.hostname)) return null;
  const list = parsed.searchParams.get('list');
  return list && /^[\w-]{2,64}$/.test(list) ? list : null;
}

function assertImportable(playlistId: string) {
  if (playlistId.startsWith('RD')) {
    throw new HttpError(400, 'YouTube Mixes are generated per viewer and can\'t be imported. Use a regular playlist link.');
  }
  if (playlistId === 'WL' || playlistId === 'LL' || playlistId === 'LM') {
    throw new HttpError(400, 'Watch Later and Liked videos are private. Copy the videos into a public or unlisted playlist first.');
  }
}

const stableThumbnail = (videoId: string) => `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
const UNAVAILABLE = new Set(['Private video', 'Deleted video', '[Private video]', '[Deleted video]']);

async function fetchPlaylistFromApi(playlistId: string, apiKey: string): Promise<PlaylistData> {
  const youtube = google.youtube({ version: 'v3', auth: apiKey });

  const meta = await youtube.playlists.list({ part: ['snippet'], id: [playlistId] });
  const info = meta.data.items?.[0];
  if (!info) throw new HttpError(404, 'Playlist not found. It may be private or deleted.');

  const items: { youtubeId: string; title: string; thumbnail: string | null }[] = [];
  let pageToken: string | undefined;
  do {
    const page = await youtube.playlistItems.list({
      part: ['snippet', 'contentDetails'],
      playlistId,
      maxResults: 50,
      pageToken,
    });
    for (const it of page.data.items ?? []) {
      const id = it.contentDetails?.videoId;
      const title = it.snippet?.title || '';
      if (!id || UNAVAILABLE.has(title)) continue;
      items.push({
        youtubeId: id,
        title,
        thumbnail: it.snippet?.thumbnails?.high?.url || it.snippet?.thumbnails?.default?.url || stableThumbnail(id),
      });
    }
    pageToken = page.data.nextPageToken || undefined;
  } while (pageToken && items.length < MAX_PLAYLIST_VIDEOS);

  const limited = items.slice(0, MAX_PLAYLIST_VIDEOS);
  const durations = new Map<string, string>();
  for (let i = 0; i < limited.length; i += 50) {
    const batch = limited.slice(i, i + 50).map((v) => v.youtubeId);
    const res = await youtube.videos.list({ part: ['contentDetails'], id: batch });
    for (const v of res.data.items ?? []) {
      if (v.id) durations.set(v.id, parseDuration(v.contentDetails?.duration || ''));
    }
  }

  return {
    title: info.snippet?.title || 'YouTube playlist',
    videos: limited.map((v) => ({ ...v, duration: durations.get(v.youtubeId) ?? '00:00' })),
  };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Pulls videos out of the playlist page's ytInitialData (handles the old and new YouTube layouts). */
function parsePlaylistPage(data: any): PlaylistData {
  const videos: VideoData[] = [];
  const seen = new Set<string>();
  const add = (youtubeId: string | undefined, title: string | undefined, duration: string | undefined) => {
    if (!youtubeId || seen.has(youtubeId) || !title || UNAVAILABLE.has(title)) return;
    seen.add(youtubeId);
    videos.push({ youtubeId, title, thumbnail: stableThumbnail(youtubeId), duration: duration || '00:00' });
  };

  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);

    if (node.playlistVideoRenderer) {
      const r = node.playlistVideoRenderer;
      add(r.videoId, r.title?.runs?.[0]?.text ?? r.title?.simpleText, r.lengthText?.simpleText);
      return;
    }
    if (node.lockupViewModel?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO') {
      const l = node.lockupViewModel;
      const duration = JSON.stringify(l.contentImage ?? {}).match(/"text":"(\d{1,2}(?::\d{2}){1,2})"/)?.[1];
      add(l.contentId, l.metadata?.lockupMetadataViewModel?.title?.content, duration);
      return;
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(data);

  const title =
    data?.metadata?.playlistMetadataRenderer?.title ||
    data?.header?.pageHeaderRenderer?.pageTitle ||
    'YouTube playlist';
  return { title, videos: videos.slice(0, MAX_PLAYLIST_VIDEOS) };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

async function fetchPlaylistFromPage(playlistId: string): Promise<PlaylistData> {
  const res = await fetch(`https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en`, {
    cache: 'no-store',
    headers: {
      'Accept-Language': 'en-US,en;q=0.9',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
      Cookie: 'CONSENT=YES+1; SOCS=CAI',
    },
  });
  if (!res.ok) throw new HttpError(400, 'Could not open this playlist. Check that it is public or unlisted.');

  const html = await res.text();
  const match = html.match(/var ytInitialData = (\{[\s\S]*?\});<\/script>/);
  let parsed: PlaylistData = { title: 'YouTube playlist', videos: [] };
  if (match) {
    try {
      parsed = parsePlaylistPage(JSON.parse(match[1]));
    } catch {
      // fall through to the friendly error below
    }
  }
  if (parsed.videos.length === 0) {
    throw new HttpError(
      400,
      "Couldn't read this playlist. Make sure it is public or unlisted, or set YOUTUBE_API_KEY for reliable imports.",
    );
  }
  return parsed;
}

/**
 * Fetches up to MAX_PLAYLIST_VIDEOS videos from a playlist URL.
 * Uses the YouTube Data API when YOUTUBE_API_KEY is set (all videos + durations),
 * otherwise reads the public playlist page (first ~100 videos).
 */
export async function fetchPlaylist(url: string): Promise<PlaylistData> {
  const playlistId = extractPlaylistId(url || '');
  if (!playlistId) throw new HttpError(400, 'Invalid YouTube playlist URL');
  assertImportable(playlistId);

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (apiKey && apiKey !== 'your_youtube_api_key_here') {
    try {
      return await fetchPlaylistFromApi(playlistId, apiKey);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      console.error('YouTube API v3 playlist fetch failed, falling back to the playlist page', (err as Error).message);
    }
  }
  return fetchPlaylistFromPage(playlistId);
}
