import 'server-only';
import { BlobNotFoundError, del, head, list, put } from '@vercel/blob';
import { revalidatePath, revalidateTag, unstable_cache } from 'next/cache';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BRANDS, DEFAULT_SHOWS, ZONES, type Artist, type BrandId, type L, type Photo, type Show, type Notice, type SiteSettings, type Track, type Zone, toSlug, youtubeId } from '@/components/ska/data';

// Two storage backends behind one API:
// - Vercel Blob when BLOB_READ_WRITE_TOKEN is set (production on Vercel). Every save writes the whole
//   show list as a new, never-overwritten JSON blob (ska/data/shows/<time>.json); reads list that
//   folder through the Blob API and fetch the newest. Overwriting one fixed file doesn't work: the
//   Blob CDN ignores query strings and serves the old copy for up to a minute, which made saves look
//   lost and let the next save build on stale data. The last 30 versions are kept as backups. Public
//   pages keep the result in Next's data cache (tag `ska-shows`), which every save expires at once. Images and audio are public blobs served straight from the Blob CDN; the admin uploads
//   them from the browser straight to Blob (see /api/ska/admin/upload), which avoids the 4.5 MB
//   request limit of Vercel functions. Site settings (background music) work like the show list.
// - Local disk under /data/ska otherwise (development on this PC). Images are served by
//   /api/ska/media/[file].

const ROOT = path.join(process.cwd(), 'data', 'ska');
const MEDIA = path.join(ROOT, 'media');
const SHOWS_FILE = path.join(ROOT, 'shows.json');
const SETTINGS_FILE = path.join(ROOT, 'settings.json');
const BACKUPS = path.join(ROOT, 'backups');
const KEEP_BACKUPS = 30;

export const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
export const AUDIO_TYPES: Record<string, string> = { 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a' };
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
export const VIDEO_TYPES: Record<string, string> = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
// every play of an uploaded video is served from Blob, so keep them small (a 70 MB teaser used up the free transfer in two weeks)
export const MAX_VIDEO_BYTES = 30 * 1024 * 1024;
export const MEDIA_FILE_RE = /^[a-z0-9-]+\.(jpg|png|webp|mp3|m4a|mp4|webm|mov)$/;
/** Blob pathname a browser upload may write to (checked before issuing an upload token). */
export const BLOB_UPLOAD_PATH_RE = /^ska\/media\/[a-z0-9-]+\.(jpg|png|webp|mp3|m4a|mp4|webm|mov)$/;
const MEDIA_PREFIX = '/api/ska/media/';
const BLOB_MEDIA_RE = /^https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/ska\/media\/[a-z0-9-]+\.(jpg|png|webp|mp3|m4a|mp4|webm|mov)$/;
// versioned folders; the single files are where data lived before versioning (read as a fallback)
const BLOB_SHOWS = 'ska/data/shows/';
const BLOB_SETTINGS = 'ska/data/settings/';
const LEGACY: Record<string, string> = { [BLOB_SHOWS]: 'ska/data/shows.json', [BLOB_SETTINGS]: 'ska/data/settings.json' };

const SHOWS_TAG = 'ska-shows';
const SETTINGS_TAG = 'ska-settings';

const useBlob = () => !!process.env.BLOB_READ_WRITE_TOKEN;
/** True on Vercel (Blob storage); false in local dev (disk). */
export const usesBlobStorage = useBlob;

/** All versions in a Blob folder, oldest first (names start with a sortable timestamp). */
async function versions(folder: string) {
  const out = [];
  let cursor: string | undefined;
  do {
    const page = await list({ prefix: folder, cursor, limit: 1000 });
    out.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => a.pathname.localeCompare(b.pathname));
}

/** Reads the newest version of a JSON document from Blob, or the file on disk. */
async function readJson<T>(folder: string, diskPath: string): Promise<T | null> {
  if (useBlob()) {
    const latest = (await versions(folder)).at(-1);
    // before versioning, every show save also wrote a uniquely named backup: the newest one is current
    let url = latest?.url ?? (folder === BLOB_SHOWS ? (await versions('ska/backups/shows-')).at(-1)?.url : undefined);
    if (!url) {
      try {
        url = (await head(LEGACY[folder])).url;
      } catch (e) {
        if (e instanceof BlobNotFoundError) return null;
        throw e;
      }
    }
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Reading ${folder} failed: ${res.status}`);
    return (await res.json()) as T;
  }
  try {
    return JSON.parse(await readFile(diskPath, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Saves a new version (unique name, so no CDN copy can be stale) and prunes old ones. */
async function writeJsonBlob(folder: string, json: string) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await put(`${folder}${stamp}-${randomBytes(3).toString('hex')}.json`, json, {
    access: 'public',
    contentType: 'application/json',
    addRandomSuffix: false,
    cacheControlMaxAge: 60 * 60 * 24 * 365,
  });
  const old = (await versions(folder)).slice(0, -KEEP_BACKUPS);
  if (old.length) await del(old.map((b) => b.url));
}

/* ---------- shows ---------- */

const readShows = () => readJson<Show[]>(BLOB_SHOWS, SHOWS_FILE);

const readShowsCached = unstable_cache(async () => (await readShows()) ?? DEFAULT_SHOWS, ['ska-shows'], {
  tags: [SHOWS_TAG],
  revalidate: 3600,
});

/** All shows, oldest first. `fresh` skips the data cache (admin, and before every write). */
export async function getShows({ fresh = false } = {}): Promise<Show[]> {
  const shows = useBlob() && !fresh ? structuredClone(await readShowsCached()) : ((await readShows()) ?? structuredClone(DEFAULT_SHOWS));
  return shows.sort((a, b) => a.start.localeCompare(b.start));
}

export async function getShow(slug: string) {
  return (await getShows()).find((s) => s.slug === slug);
}

// Serialise writes so two quick saves can't overwrite each other.
let queue: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function writeShows(shows: Show[]) {
  const json = JSON.stringify(shows, null, 2);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (useBlob()) {
    // each version doubles as a backup, so a bad edit can be undone
    await writeJsonBlob(BLOB_SHOWS, json);
    revalidateTag(SHOWS_TAG, { expire: 0 });
    // search engines get the new list (and renamed addresses) right away, not after the hourly rebuild
    revalidatePath('/sitemap.xml');
    return;
  }
  await mkdir(BACKUPS, { recursive: true });
  const tmp = `${SHOWS_FILE}.tmp`;
  await writeFile(tmp, json);
  await rename(tmp, SHOWS_FILE);
  // every save also lands in data/ska/backups/ so a bad edit or a deleted file can be undone
  await writeFile(path.join(BACKUPS, `shows-${stamp}.json`), json);
  const old = (await readdir(BACKUPS)).filter((f) => f.startsWith('shows-')).sort().slice(0, -KEEP_BACKUPS);
  await Promise.all(old.map((f) => unlink(path.join(BACKUPS, f)).catch(() => {})));
}

const imagesOf = (s?: Show) =>
  [s?.poster, s?.seatMap, s?.promoVideo, ...(s?.lineup ?? []).map((a) => a.photo), ...(s?.gallery ?? []).map((p) => p.url), ...(s?.timetableImages ?? []).map((p) => p.url)].filter(
    (u): u is string => !!u,
  );

/** Creates (no slug) or updates a show. Returns the saved show. */
export function saveShow(raw: unknown) {
  return locked(async () => {
    const shows = await getShows({ fresh: true });
    const { newSlug, ...input } = normalizeShow(raw);
    const i = shows.findIndex((s) => s.slug === input.slug);
    const prev = i >= 0 ? shows[i] : undefined;
    const others = shows.filter((_, n) => n !== i);
    // a new page address must not be in use (now or before) by another show
    if (newSlug && others.some((s) => s.slug === newSlug || s.oldSlugs?.includes(newSlug))) throw new InvalidShow('slug_taken');
    const slug = newSlug ?? prev?.slug ?? uniqueSlug(input, shows);
    // the old address keeps redirecting here
    const oldSlugs = [...new Set([...(prev?.oldSlugs ?? []), ...(prev && prev.slug !== slug ? [prev.slug] : [])])].filter((x) => x !== slug);
    const show: Show = {
      ...input,
      slug,
      ...(oldSlugs.length && { oldSlugs }),
      // the timetable isn't edited in the admin yet, so keep what's there
      stages: prev?.stages ?? [],
      zones: input.zones ?? prev?.zones ?? ZONES,
    };
    if (i >= 0) shows[i] = show;
    else shows.push(show);
    await writeShows(shows);
    const keep = new Set(imagesOf(show));
    await Promise.all(imagesOf(prev).filter((u) => !keep.has(u)).map(deleteImage));
    return show;
  });
}

export function deleteShow(slug: string) {
  return locked(async () => {
    const shows = await getShows({ fresh: true });
    const show = shows.find((s) => s.slug === slug);
    if (!show) return false;
    await writeShows(shows.filter((s) => s.slug !== slug));
    await Promise.all(imagesOf(show).map(deleteImage));
    return true;
  });
}

function uniqueSlug(s: Pick<Show, 'title' | 'edition'>, shows: Show[]) {
  const base =
    `${s.title} ${s.edition}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'show';
  let slug = base;
  for (let n = 2; shows.some((x) => x.slug === slug || x.oldSlugs?.includes(slug)); n++) slug = `${base}-${n}`;
  return slug;
}

/* ---------- validation ---------- */

export class InvalidShow extends Error {}

const str = (v: unknown, max: number, field: string, required = false) => {
  const s = typeof v === 'string' ? v.trim().slice(0, max) : '';
  if (required && !s) throw new InvalidShow(`missing_${field}`);
  return s;
};
const loc = (v: unknown, max: number, field: string): L => {
  const o = (v ?? {}) as Partial<L>;
  return { en: str(o.en, max, field), ko: str(o.ko, max, field) };
};
const iso = (v: unknown, field: string, required: boolean) => {
  const s = str(v, 40, field, required);
  if (!s) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(s) || isNaN(Date.parse(s)))
    throw new InvalidShow(`bad_${field}`);
  return s;
};
/** An http(s) address, or a page on this site ("/shows/…"). */
const linkUrl = (u: unknown, local = true) => {
  const s = typeof u === 'string' ? u.trim() : '';
  if (!s) return undefined;
  if (local && (/^\/[^/]/.test(s) || s === '/')) return s.slice(0, 300);
  try {
    const url = new URL(s);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString().slice(0, 500) : undefined;
  } catch {
    return undefined;
  }
};

/** A promo / news video: an uploaded file's URL or a YouTube video id. */
const videoRef = (v: unknown) => media(v) ?? youtubeId(typeof v === 'string' ? v : '') ?? undefined;
const media = (v: unknown) => {
  const s = typeof v === 'string' ? v : '';
  const local = s.startsWith(MEDIA_PREFIX) && MEDIA_FILE_RE.test(s.slice(MEDIA_PREFIX.length));
  return local || BLOB_MEDIA_RE.test(s) ? s : undefined;
};

function normalizeShow(raw: unknown): Omit<Show, 'stages' | 'zones'> & { zones?: Zone[]; newSlug?: string } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const brand = r.brand as BrandId;
  if (!BRANDS.some((b) => b.id === brand)) throw new InvalidShow('bad_brand');
  const start = iso(r.start, 'start', true)!;
  const end = iso(r.end, 'end', false);
  if (end && end < start) throw new InvalidShow('end_before_start');
  const lineup = (Array.isArray(r.lineup) ? r.lineup : []).slice(0, 80).map(
    (a: Record<string, unknown>, i): Artist => ({
      id: str(a?.id, 40, 'artist') || `a${i}-${randomBytes(3).toString('hex')}`,
      name: str(a?.name, 80, 'artist'),
      photo: media(a?.photo),
      announced: !!a?.announced,
      ...(Number.isInteger(a?.day) && (a.day as number) > 1 && (a.day as number) <= 14 && { day: a.day as number }),
    }),
  );
  const photos = (v: unknown, max: number) =>
    (Array.isArray(v) ? v : [])
      .slice(0, max)
      .map((p: Record<string, unknown>, i): Photo | null => {
        const url = media(p?.url);
        if (!url) return null;
        const caption = str(p?.caption, 200, 'caption');
        return { id: str(p?.id, 40, 'photo') || `p${i}-${randomBytes(3).toString('hex')}`, url, ...(caption && { caption }) };
      })
      .filter((p): p is Photo => !!p);
  const gallery = photos(r.gallery, 200);
  const timetableImages = photos(r.timetableImages, 12);
  const pct = (v: unknown) => (typeof v === 'number' && v >= 0 && v <= 100 ? Math.round(v * 100) / 100 : undefined);
  const zones = Array.isArray(r.zones)
    ? r.zones.slice(0, 60).map(
        (z: Record<string, unknown>, i): Zone => ({
          id: str(z?.id, 40, 'zone') || `z${i}-${randomBytes(3).toString('hex')}`,
          label: str(z?.label, 16, 'zone') || `Z${i + 1}`,
          tier: loc(z?.tier, 60, 'zone'),
          price: str(z?.price, 40, 'price') || undefined,
          color: typeof z?.color === 'string' && /^#[0-9a-f]{6}$/i.test(z.color) ? z.color : undefined,
          x: pct(z?.x),
          y: pct(z?.y),
          shape: typeof z?.shape === 'string' && /^(\d{1,3}(\.\d+)?,\d{1,3}(\.\d+)? ?){3,40}$/.test(z.shape) ? z.shape.trim() : undefined,
        }),
      )
    : undefined;
  return {
    slug: str(r.slug, 80, 'slug'),
    ...(typeof r.newSlug === 'string' && toSlug(r.newSlug).length >= 3 && { newSlug: toSlug(r.newSlug) }),
    brand,
    title: str(r.title, 60, 'title', true),
    edition: str(r.edition, 60, 'edition'),
    ...(r.dateTBA === true && { dateTBA: true }),
    ...(videoRef(r.promoVideo) && { promoVideo: videoRef(r.promoVideo)! }),
    ...(linkUrl(r.ticketUrl, false) && { ticketUrl: linkUrl(r.ticketUrl, false)! }),
    ...(iso(r.ticketsOnSale, 'ticketsOnSale', false) && { ticketsOnSale: iso(r.ticketsOnSale, 'ticketsOnSale', false)! }),
    city: loc(r.city, 60, 'city'),
    country: loc(r.country, 60, 'country'),
    venue: loc(r.venue, 120, 'venue'),
    summary: loc(r.summary, 600, 'summary'),
    start,
    end,
    poster: media(r.poster),
    lineup,
    gallery,
    timetableImages,
    seatMap: media(r.seatMap),
    ...(r.seatMapOn === true && { seatMapOn: true }),
    zones,
  };
}

/* ---------- site settings ---------- */

const readSettingsCached = unstable_cache(async () => (await readJson<SiteSettings>(BLOB_SETTINGS, SETTINGS_FILE)) ?? {}, ['ska-settings'], {
  tags: [SETTINGS_TAG],
  revalidate: 3600,
});

export async function getSettings({ fresh = false } = {}): Promise<SiteSettings> {
  const s = useBlob() && !fresh ? structuredClone(await readSettingsCached()) : ((await readJson<SiteSettings>(BLOB_SETTINGS, SETTINGS_FILE)) ?? {});
  // settings saved before playlists held a single track
  const old = s.bgm as (SiteSettings['bgm'] & { url?: string; title?: string }) | undefined;
  if (old && !Array.isArray(old.tracks)) s.bgm = { tracks: old.url ? [{ id: 't0', url: old.url, title: old.title }] : [], volume: old.volume, enabled: old.enabled, shuffle: false };
  return s;
}

const MAX_TRACKS = 20;

export function saveSettings(raw: unknown) {
  return locked(async () => {
    const prev = await getSettings({ fresh: true });
    const r = (raw ?? {}) as { bgm?: Record<string, unknown> | null; notices?: unknown };
    // each admin card saves only its own part (music or notices); the other part is kept as is
    const hasBgm = 'bgm' in r;
    const tracks = (Array.isArray(r.bgm?.tracks) ? r.bgm.tracks : [])
      .slice(0, MAX_TRACKS)
      .map((t: Record<string, unknown>, i): Track | null => {
        const url = media(t?.url);
        if (!url) return null;
        const title = str(t?.title, 80, 'title');
        return { id: str(t?.id, 40, 'track') || `t${i}-${randomBytes(3).toString('hex')}`, url, ...(title && { title }), ...(t?.off === true && { off: true }) };
      })
      .filter((t): t is Track => !!t);
    const vol = Number(r.bgm?.volume);
    const bgm = tracks.length
      ? {
          tracks,
          volume: Number.isFinite(vol) ? Math.min(0.8, Math.max(0.05, Math.round(vol * 100) / 100)) : 0.25,
          enabled: r.bgm?.enabled !== false,
          shuffle: r.bgm?.shuffle === true,
        }
      : undefined;
    const hasNotices = 'notices' in r;
    const notices = hasNotices ? normalizeNotices(r.notices) : prev.notices;
    const next: SiteSettings = { bgm: hasBgm ? bgm : prev.bgm, ...(notices?.length && { notices }) };
    const json = JSON.stringify(next, null, 2);
    if (useBlob()) {
      await writeJsonBlob(BLOB_SETTINGS, json);
      revalidateTag(SETTINGS_TAG, { expire: 0 });
    } else {
      await mkdir(ROOT, { recursive: true });
      await writeFile(SETTINGS_FILE, json);
    }
    if (hasNotices) {
      const kept = new Set((notices ?? []).flatMap((n) => [n.video, n.image]));
      for (const n of prev.notices ?? []) for (const f of [n.video, n.image]) if (f && !kept.has(f)) await deleteImage(f);
    }
    if (hasBgm) {
      const kept = new Set(tracks.map((t) => t.url));
      for (const t of prev.bgm?.tracks ?? []) if (!kept.has(t.url)) await deleteImage(t.url);
    }
    return next;
  });
}

const MAX_NOTICES = 12;

function normalizeNotices(v: unknown): Notice[] {
  const link = (u: unknown) => linkUrl(u);
  return (Array.isArray(v) ? v : [])
    .slice(0, MAX_NOTICES)
    .map((n: Record<string, unknown>, i): Notice => {
      const video = videoRef(n?.video);
      const body = loc(n?.body, 600, 'body');
      const linkLabel = loc(n?.linkLabel, 40, 'linkLabel');
      const until = typeof n?.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(n.until) ? n.until : undefined;
      return {
        id: str(n?.id, 40, 'notice') || `n${i}-${randomBytes(3).toString('hex')}`,
        kind: n?.kind === 'video' ? 'video' : n?.kind === 'poster' ? 'poster' : 'notice',
        ...(media(n?.image) && { image: media(n?.image) }),
        ...(typeof n?.show === 'string' && /^[a-z0-9-]{1,80}$/.test(n.show) && { show: n.show }),
        title: loc(n?.title, 120, 'title'),
        ...((body.en || body.ko) && { body }),
        ...(video && { video }),
        ...(link(n?.link) && { link: link(n?.link) }),
        ...((linkLabel.en || linkLabel.ko) && { linkLabel }),
        on: n?.on !== false,
        ...(until && { until }),
      };
    });
}

/* ---------- images & audio ---------- */

export async function saveImage(file: File, prefix: string) {
  const ext = IMAGE_TYPES[file.type] ?? AUDIO_TYPES[file.type] ?? VIDEO_TYPES[file.type];
  if (!ext) throw new InvalidShow('unsupported_type');
  const max = VIDEO_TYPES[file.type] ? MAX_VIDEO_BYTES : AUDIO_TYPES[file.type] ? MAX_AUDIO_BYTES : MAX_IMAGE_BYTES;
  if (file.size > max) throw new InvalidShow('too_large');
  const safe = prefix.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30) || 'img';
  const name = `${safe}-${Date.now()}-${randomBytes(3).toString('hex')}.${ext}`;
  if (useBlob()) {
    const blob = await put(`ska/media/${name}`, file, { access: 'public', contentType: file.type, addRandomSuffix: false });
    return blob.url;
  }
  await mkdir(MEDIA, { recursive: true });
  await writeFile(path.join(MEDIA, name), Buffer.from(await file.arrayBuffer()));
  return MEDIA_PREFIX + name;
}

async function deleteImage(url: string) {
  if (BLOB_MEDIA_RE.test(url)) {
    if (useBlob()) await del(url).catch(() => {});
    return;
  }
  const file = url.slice(MEDIA_PREFIX.length);
  if (url.startsWith(MEDIA_PREFIX) && MEDIA_FILE_RE.test(file)) await unlink(path.join(MEDIA, file)).catch(() => {});
}

export async function readImage(file: string) {
  if (!MEDIA_FILE_RE.test(file)) return null;
  try {
    return await readFile(path.join(MEDIA, file));
  } catch {
    return null;
  }
}
