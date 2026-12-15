/*
 * 鉴赏模式（fork-local, mobile only <=839px).
 *
 * Single-purpose browsing: no search box, no root navigation, no
 * save/download/favorite. One site at a time (bottom site switcher),
 * one column, 10 works per page with prev/next/jump pager, a
 * "random unseen" button on top, and a localStorage seen-record.
 * Desktop keeps the upstream DiscoverPage untouched.
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { confirmAction } from '@hentai-park/design-system';
import { api, ApiError, directImageUrl, request, type ApiWork, type Source } from '../api.js';
import { SourceCatalog, navigateClick } from '../app/app-context.js';
import { CoverImage } from '../cover-image.js';
import { pluginText } from '../i18n.js';
import { errorMessage } from '../page-ui.js';

export function useIsMobile() {
  const [mobile, setMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(max-width: 839px)').matches,
  );
  useEffect(() => {
    const query = window.matchMedia('(max-width: 839px)');
    const update = () => setMobile(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return mobile;
}

/* ---------------- seen record (localStorage) ---------------- */

const SEEN_KEY = 'hp-seen-v1';
const SEEN_LIMIT = 5000;
const SITE_KEY = 'hp-m-site';
const ORDER_KEY = 'hp-m-site-order';
const HIDDEN_KEY = 'hp-m-site-hidden';
const LOGIN_KEY = 'hp-m-login-required';
const CACHE_KEY = 'hp-m-cache-v1';
const CACHE_TTL = 30 * 60 * 1000;

function loadIdList(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch { return []; }
}
function saveIdList(key: string, list: string[]) {
  try {
    if (list.length) localStorage.setItem(key, JSON.stringify(list));
    else localStorage.removeItem(key);
  } catch { /* in-memory only */ }
}

function loadOrder(): string[] {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function saveOrder(list: string[]) {
  try {
    if (list.length) localStorage.setItem(ORDER_KEY, JSON.stringify(list));
    else localStorage.removeItem(ORDER_KEY);
  } catch {
    /* storage unavailable: order stays in memory for this session */
  }
}

/** Saved order first; sites missing from the archive keep default order at the end. */
function applyOrder(sites: SiteInfo[], order: string[]): SiteInfo[] {
  if (!order.length) return sites;
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...sites].sort((a, b) => {
    const ra = rank.get(a.source.source);
    const rb = rank.get(b.source.source);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return 0; // stable sort keeps defaultOrder for unranked sites
  });
}

const workKey = (work: Pick<ApiWork, 'source' | 'workId'>) => JSON.stringify([work.source, work.workId]);

function loadSeen(): string[] {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function saveSeen(list: string[]) {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(list.slice(-SEEN_LIMIT)));
  } catch {
    /* storage unavailable: seen state stays in memory for this session */
  }
}

/* ---------------- site helpers ---------------- */

type SiteInfo = { source: Source; name: string; feed: string; filters: string; requiresLogin: boolean; hasAccount: boolean };

function siteInfo(source: Source): SiteInfo | null {
  const manifest = source.manifest ?? {};
  const capabilities = manifest.capabilities as Record<string, unknown> | undefined;
  const feeds = manifest.feeds as
    | Array<{ key: string; label?: string; options?: Array<{ key: string; default?: unknown }> }>
    | undefined;
  const feed = String(manifest.defaultFeed ?? feeds?.[0]?.key ?? '');
  if (capabilities?.feed !== true || !feed) return null;
  if (manifest.metadataOnly || manifest.rankingOnly || manifest.reverseSearchOnly) return null;
  const filters = JSON.stringify(
    Object.fromEntries(
      (feeds?.find((item) => item.key === feed)?.options ?? [])
        .filter((option) => option.default !== undefined)
        .map((option) => [option.key, option.default]),
    ),
  );
  const account = manifest.account as Record<string, unknown> | undefined;
  return {
    source,
    name: pluginText(manifest, String(manifest.name ?? source.source)),
    feed,
    filters,
    requiresLogin: account?.required === true,
    hasAccount: Boolean(account),
  };
}

type PageData = { items: ApiWork[]; nextCursor: string | null };

function mergePageItems(page: Awaited<ReturnType<typeof api.works>>): ApiWork[] {
  const grouped = new Set(page.sections?.flatMap((section) => section.items.map((item) => item.workId)) ?? []);
  const ordered = [
    ...(page.sections?.flatMap((section) => section.items) ?? []),
    ...page.items.filter((item) => !grouped.has(item.workId)),
  ];
  const seen = new Set<string>();
  return ordered.filter((item) => {
    const key = workKey(item);
    if (seen.has(key) || item.blocked) return false;
    seen.add(key);
    return true;
  });
}

function preloadCovers(items: ApiWork[]) {
  for (const item of items) {
    const url = item.coverAuthorization ? directImageUrl(item.coverAuthorization) : undefined;
    if (url) {
      const image = new Image();
      image.src = url;
    }
  }
}

const PAGE_SIZE = 10;
const JUMP_LIMIT = 50;

/* ---- appreciation cache: module-level + sessionStorage, 30min TTL ----
 * Returning from detail/reader restores site/page/mode/items/scroll with
 * zero refetch; each site keeps its own snapshot and page cache. */
type Snapshot = {
  site: string; mode: 'list' | 'random'; page: number; items: ApiWork[];
  randomItems: ApiWork[]; randomNote: string; hasNext: boolean;
  scrollY: number; shown: string[]; updated: number;
};
const pageCache = new Map<string, { data: PageData; updated: number }>();
const snapshots = new Map<string, Snapshot>();
const randomPools = new Map<string, { pool: ApiWork[]; nextCursor: string | null; fetchedPages: number }>();
(function restoreCache() {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { snapshots?: Snapshot[]; pages?: Array<[string, { data: PageData; updated: number }]> };
    const now = Date.now();
    for (const snap of parsed.snapshots ?? []) if (now - snap.updated < CACHE_TTL) snapshots.set(snap.site, snap);
    for (const [key, entry] of parsed.pages ?? []) if (now - entry.updated < CACHE_TTL) pageCache.set(key, entry);
  } catch { /* fresh start */ }
})();
let persistTimer = 0;
function persistCache() {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({
        snapshots: [...snapshots.values()],
        pages: [...pageCache.entries()].slice(-120),
      }));
    } catch { /* quota: module cache still works */ }
  }, 300);
}
function freshSnapshot(siteId: string): Snapshot | undefined {
  const snap = snapshots.get(siteId);
  if (!snap) return undefined;
  if (Date.now() - snap.updated >= CACHE_TTL) { snapshots.delete(siteId); return undefined; }
  return snap;
}

export function DiscoverMobile({ navigate }: { navigate: (to: string) => void }) {
  const catalog = useContext(SourceCatalog);
  const sites = useMemo<SiteInfo[]>(() => {
    const list = (catalog.data ?? [])
      .filter((item) => item.installed !== false && item.enabled)
      .sort((a, b) => (a.defaultOrder ?? 0) - (b.defaultOrder ?? 0));
    return list.map(siteInfo).filter((item): item is SiteInfo => item !== null);
  }, [catalog.data]);

  const [siteId, setSiteId] = useState<string>(() => {
    try {
      return localStorage.getItem(SITE_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [orderIds, setOrderIds] = useState<string[]>(loadOrder);
  const [hiddenIds, setHiddenIds] = useState<string[]>(() => loadIdList(HIDDEN_KEY));
  const [learnedLoginIds, setLearnedLoginIds] = useState<string[]>(() => loadIdList(LOGIN_KEY));
  // Login state for sites that declare account.required (or previously
  // answered LOGIN_REQUIRED): 'out' sites are auto-hidden from the bar.
  const [loginState, setLoginState] = useState<Record<string, 'in' | 'out'>>({});
  const orderedSites = useMemo(() => applyOrder(sites, orderIds), [sites, orderIds]);
  const loginOutIds = useMemo(() => new Set([
    ...learnedLoginIds.filter((id) => loginState[id] !== 'in'),
    ...Object.entries(loginState).filter(([, v]) => v === 'out').map(([id]) => id),
  ]), [learnedLoginIds, loginState]);
  const visibleSites = useMemo(
    () => orderedSites.filter((item) => !hiddenIds.includes(item.source.source) && !loginOutIds.has(item.source.source)),
    [orderedSites, hiddenIds, loginOutIds],
  );
  const site = visibleSites.find((item) => item.source.source === siteId) ?? visibleSites[0];
  const [sheetOpen, setSheetOpen] = useState(false);

  const initialSnap = useRef<Snapshot | undefined>(undefined);
  if (initialSnap.current === undefined) {
    let stored = '';
    try { stored = localStorage.getItem(SITE_KEY) ?? ''; } catch { /* ignore */ }
    initialSnap.current = freshSnapshot(stored) ?? [...snapshots.values()][0];
  }
  const snap0 = initialSnap.current;
  const [mode, setMode] = useState<'list' | 'random'>(snap0?.mode ?? 'list');
  const [page, setPage] = useState(snap0?.page ?? 1);
  const [items, setItems] = useState<ApiWork[]>(snap0?.items ?? []);
  const [hasNext, setHasNext] = useState(snap0?.hasNext ?? false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [jumpInput, setJumpInput] = useState('');
  const [jumpProgress, setJumpProgress] = useState<string>('');
  const [randomItems, setRandomItems] = useState<ApiWork[]>(snap0?.randomItems ?? []);
  const [randomNote, setRandomNote] = useState(snap0?.randomNote ?? '');
  const [seenList, setSeenList] = useState<string[]>(loadSeen);
  const seenSet = useMemo(() => new Set(seenList), [seenList]);

  const abortRef = useRef<AbortController | null>(null);
  const siteRef = useRef<string>('');
  const shownRandomRef = useRef(new Set<string>(snap0?.shown ?? []));
  const siteBarRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const restoredForRef = useRef<string>('');

  const markSeen = useCallback((work: ApiWork) => {
    setSeenList((previous) => {
      const key = workKey(work);
      if (previous.includes(key)) return previous;
      const next = [...previous, key].slice(-SEEN_LIMIT);
      saveSeen(next);
      return next;
    });
  }, []);

  const fetchPage = useCallback(
    async (info: SiteInfo, target: number, signal: AbortSignal, onProgress?: (p: number) => void): Promise<PageData> => {
      const keyOf = (p: number) => info.source.source + '#' + p;
      const getCached = (p: number) => {
        const entry = pageCache.get(keyOf(p));
        if (!entry) return undefined;
        if (Date.now() - entry.updated >= CACHE_TTL) { pageCache.delete(keyOf(p)); return undefined; }
        return entry.data;
      };
      const cache = { has: (k: string) => getCached(Number(k.split('#').pop())) !== undefined, get: (k: string) => getCached(Number(k.split('#').pop())) };
      if (cache.has(keyOf(target))) return cache.get(keyOf(target))!;
      // Cursor pagination: walk forward from the deepest cached page.
      let start = target;
      while (start > 1 && !cache.has(keyOf(start - 1))) start -= 1;
      let current: PageData | undefined;
      for (let p = start; p <= target; p += 1) {
        const cached = cache.get(keyOf(p));
        if (cached) {
          current = cached;
          continue;
        }
        const cursor = p === 1 ? undefined : cache.get(keyOf(p - 1))?.nextCursor;
        if (p > 1 && !cursor) break; // reached the end before target
        onProgress?.(p);
        const result = await api.works(
          { source: info.source.source, feed: info.feed, filters: info.filters, limit: PAGE_SIZE, cursor: cursor ?? undefined },
          signal,
        );
        current = { items: mergePageItems(result), nextCursor: result.page.nextCursor };
        pageCache.set(keyOf(p), { data: current, updated: Date.now() }); persistCache();
        if (!current.nextCursor && p < target) break;
      }
      return current ?? { items: [], nextCursor: null };
    },
    [],
  );

  const loadList = useCallback(
    async (info: SiteInfo, target: number) => {
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      siteRef.current = info.source.source;
      setLoading(true);
      setError(null);
      try {
        const data = await fetchPage(info, target, abort.signal, (p) =>
          target - p > 1 ? setJumpProgress('正在快进…第 ' + p + ' 页') : undefined,
        );
        if (abort.signal.aborted || siteRef.current !== info.source.source) return;
        // If the site ended before the requested page, land on its last page.
        let landed = target;
        while (landed > 1 && !pageCache.has(info.source.source + '#' + landed)) landed -= 1;
        setPage(landed);
        setItems(data.items);
        setHasNext(Boolean(data.nextCursor));
        setJumpProgress('');
        window.scrollTo({ top: 0 });
        // Prefetch next page data + covers so flipping is instant.
        if (data.nextCursor) {
          const next = landed + 1;
          window.setTimeout(() => {
            if (siteRef.current !== info.source.source) return;
            void fetchPage(info, next, new AbortController().signal)
              .then((prefetched) => preloadCovers(prefetched.items))
              .catch(() => undefined);
          }, 500);
        }
      } catch (reason) {
        if (abort.signal.aborted) return;
        // A feed that answers LOGIN_REQUIRED/AUTH is auto-hidden from now on.
        if (reason instanceof ApiError && (reason.code === 'LOGIN_REQUIRED' || reason.code === 'AUTH')) {
          setLearnedLoginIds((prev) => {
            if (prev.includes(info.source.source)) return prev;
            const next = [...prev, info.source.source];
            saveIdList(LOGIN_KEY, next);
            return next;
          });
          setLoginState((prev) => ({ ...prev, [info.source.source]: 'out' }));
          return;
        }
        setError(reason);
        setJumpProgress('');
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    },
    [fetchPage],
  );

  // Initial load / site switch: restore the site's cached snapshot when
  // fresh (returning from detail/reader = zero refetch, scroll restored),
  // otherwise load page 1.
  useEffect(() => {
    if (!site) return;
    const id = site.source.source;
    siteRef.current = id;
    try { localStorage.setItem(SITE_KEY, id); } catch { /* ignore */ }
    const snap = freshSnapshot(id);
    if (snap && (snap.items.length || snap.randomItems.length)) {
      setMode(snap.mode);
      setPage(snap.page);
      setItems(snap.items);
      setRandomItems(snap.randomItems);
      setRandomNote(snap.randomNote);
      setHasNext(snap.hasNext);
      setError(null);
      shownRandomRef.current = new Set(snap.shown);
      if (restoredForRef.current !== id + ':' + snap.updated) {
        restoredForRef.current = id + ':' + snap.updated;
        requestAnimationFrame(() => window.scrollTo({ top: snap.scrollY, behavior: 'auto' }));
      }
      return;
    }
    setMode('list');
    setPage(1);
    setItems([]);
    setRandomItems([]);
    shownRandomRef.current = new Set();
    void loadList(site, 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [site?.source.source]);

  // Snapshot current state (per site) + scroll position for return restore.
  useEffect(() => {
    if (!site || loading) return;
    if (!items.length && !randomItems.length) return;
    const id = site.source.source;
    const previous = snapshots.get(id);
    snapshots.set(id, {
      site: id, mode, page, items, randomItems, randomNote, hasNext,
      scrollY: previous?.scrollY ?? window.scrollY,
      shown: [...shownRandomRef.current], updated: Date.now(),
    });
    persistCache();
  }, [site?.source.source, mode, page, items, randomItems, randomNote, hasNext, loading]);

  useEffect(() => {
    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        const id = siteRef.current;
        const snap = id ? snapshots.get(id) : undefined;
        if (snap) { snap.scrollY = window.scrollY; persistCache(); }
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Fixed header height -> CSS var so content padding matches exactly.
  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const apply = () => document.documentElement.style.setProperty('--hp-m-header-h', header.getBoundingClientRect().height + 'px');
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(header);
    return () => observer.disconnect();
  }, [mode, site?.source.source]);

  // Check login state for required-login (or previously LOGIN_REQUIRED) sites.
  useEffect(() => {
    const targets = sites.filter(
      (item) => (item.requiresLogin || learnedLoginIds.includes(item.source.source)) && item.hasAccount && !(item.source.source in loginState),
    );
    if (!targets.length) return;
    let live = true;
    for (const item of targets) {
      void request<Record<string, unknown>>('/api/v1/sources/' + encodeURIComponent(item.source.source) + '/account')
        .then((result) => {
          if (!live) return;
          const account = (result.account && typeof result.account === 'object' ? result.account : result) as Record<string, unknown>;
          const loggedIn = account.loggedIn === true || (account.configured === true && account.verified === false);
          setLoginState((prev) => ({ ...prev, [item.source.source]: loggedIn ? 'in' : 'out' }));
          if (loggedIn) {
            setLearnedLoginIds((prev) => {
              if (!prev.includes(item.source.source)) return prev;
              const next = prev.filter((id) => id !== item.source.source);
              saveIdList(LOGIN_KEY, next);
              return next;
            });
          }
        })
        .catch(() => {
          if (live) setLoginState((prev) => ({ ...prev, [item.source.source]: 'out' }));
        });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sites, learnedLoginIds]);

  // Keep the active site chip visible in the bottom bar.
  useEffect(() => {
    siteBarRef.current
      ?.querySelector<HTMLElement>('[aria-current="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }, [site?.source.source, sites.length]);

  const drawRandom = useCallback(
    async (info: SiteInfo, fresh: boolean) => {
      abortRef.current?.abort();
      const abort = new AbortController();
      abortRef.current = abort;
      siteRef.current = info.source.source;
      setMode('random');
      setLoading(true);
      setError(null);
      setRandomNote('');
      try {
        let state = randomPools.get(info.source.source);
        if (fresh || !state) {
          state = { pool: [], nextCursor: null, fetchedPages: 0 };
          randomPools.set(info.source.source, state);
          shownRandomRef.current = new Set();
        }
        const unseen = () => state.pool.filter((work) => !seenSet.has(workKey(work)));
        // Grow the candidate pool until we have enough unseen works.
        while (!abort.signal.aborted) {
          const available = unseen().filter((work) => !shownRandomRef.current.has(workKey(work)));
          if (available.length >= PAGE_SIZE && state.pool.length >= 50) break;
          if (state.fetchedPages >= 15) break;
          if (state.fetchedPages > 0 && !state.nextCursor) break;
          if (available.length >= PAGE_SIZE && state.fetchedPages >= 5) break;
          const nextPageNumber = state.fetchedPages + 1;
          const data = await fetchPage(info, nextPageNumber, abort.signal);
          state.fetchedPages = nextPageNumber;
          state.nextCursor = data.nextCursor;
          const known = new Set(state.pool.map(workKey));
          state.pool.push(...data.items.filter((work) => !known.has(workKey(work))));
          if (!data.nextCursor) break;
        }
        if (abort.signal.aborted || siteRef.current !== info.source.source) return;
        let candidates = unseen().filter((work) => !shownRandomRef.current.has(workKey(work)));
        if (candidates.length < PAGE_SIZE) {
          // Everything in the pool was shown already; allow repeats from unseen.
          candidates = unseen();
        }
        const shuffled = [...candidates].sort(() => Math.random() - 0.5);
        const picked = shuffled.slice(0, PAGE_SIZE);
        picked.forEach((work) => shownRandomRef.current.add(workKey(work)));
        setRandomItems(picked);
        if (!picked.length) {
          setRandomNote('这个站点的未看内容已经看完了，可以清除已看记录后重新随机。');
        } else if (picked.length < PAGE_SIZE) {
          setRandomNote('未看内容只剩 ' + picked.length + ' 条了。');
        }
        window.scrollTo({ top: 0 });
        preloadCovers(picked);
      } catch (reason) {
        if (!abort.signal.aborted) setError(reason);
      } finally {
        if (!abort.signal.aborted) setLoading(false);
      }
    },
    [fetchPage, seenSet],
  );

  const clearSeen = async () => {
    if (!seenList.length) return;
    const ok = await confirmAction({
      title: '清除已看记录？',
      description: '共 ' + seenList.length + ' 条。清除后随机未看会重新包含这些内容。',
      confirmLabel: '清除',
      danger: true,
    });
    if (!ok) return;
    setSeenList([]);
    saveSeen([]);
    shownRandomRef.current = new Set();
  };

  const jump = () => {
    if (!site) return;
    const target = Number.parseInt(jumpInput, 10);
    if (!Number.isFinite(target) || target < 1) return;
    setJumpInput('');
    void loadList(site, Math.min(target, page + JUMP_LIMIT));
  };

  if (catalog.loading && !sites.length) {
    return (
      <div className="hp-m" role="status" aria-label="正在加载">
        <div className="hp-m-skeleton" />
        <div className="hp-m-skeleton" />
        <div className="hp-m-skeleton" />
      </div>
    );
  }
  if (!site) {
    return (
      <div className="hp-m">
        <p className="hp-m-empty">{sites.length ? '站点都被隐藏了，在展开里恢复显示。' : '没有已启用的站点。'}</p>
        <a className="hp-m-primary" href="/sources" onClick={(e) => navigateClick(e, navigate, '/sources')}>
          管理站点
        </a>
      </div>
    );
  }

  const shown = mode === 'random' ? randomItems : items;

  return (
    <div className="hp-m">
      <header className="hp-m-top" ref={headerRef}>
        <div className="hp-m-top-row">
          <h1 className="hp-m-title">{site.name}</h1>
          <div className="hp-m-top-actions">
            <button type="button" className="hp-m-icon-btn" onClick={() => void clearSeen()} aria-label="清除已看记录">
              清除已看{seenList.length ? ' · ' + seenList.length : ''}
            </button>
            <a
              className="hp-m-icon-btn"
              href="/settings"
              aria-label="设置"
              onClick={(e) => navigateClick(e, navigate, '/settings')}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                <circle cx="12" cy="12" r="3.2" />
                <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.24.6.86 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" />
              </svg>
            </a>
          </div>
        </div>
        <button
          type="button"
          className="hp-m-random"
          disabled={loading}
          onClick={() => void drawRandom(site, mode !== 'random')}
        >
          🎲 随机未看 10 条
        </button>
        {mode === 'random' ? (
          <div className="hp-m-mode-row">
            <span>随机未看</span>
            <button type="button" className="hp-m-text-btn" onClick={() => void loadList(site, page)}>
              返回列表
            </button>
          </div>
        ) : null}
      </header>

      {error ? (
        <div className="hp-m-error" role="alert">
          <p>{errorMessage(error)}</p>
          <button
            type="button"
            className="hp-m-primary"
            onClick={() => (mode === 'random' ? void drawRandom(site, true) : void loadList(site, page))}
          >
            重试
          </button>
        </div>
      ) : loading && !shown.length ? (
        <div role="status" aria-label="正在加载">
          <div className="hp-m-skeleton" />
          <div className="hp-m-skeleton" />
          <div className="hp-m-skeleton" />
        </div>
      ) : !shown.length ? (
        <p className="hp-m-empty">{randomNote || '这里暂时没有内容。'}</p>
      ) : (
        <div className="hp-m-list" aria-busy={loading}>
          {shown.map((work) => (
            <MobileCard
              key={workKey(work)}
              work={work}
              seen={seenSet.has(workKey(work))}
              navigate={navigate}
              onOpen={() => markSeen(work)}
            />
          ))}
        </div>
      )}

      {jumpProgress ? <p className="hp-m-progress" role="status">{jumpProgress}</p> : null}
      {mode === 'random' && randomNote && shown.length ? <p className="hp-m-progress">{randomNote}</p> : null}

      {mode === 'random' ? (
        <div className="hp-m-pager">
          <button type="button" className="hp-m-page-btn hp-m-page-btn-wide" disabled={loading} onClick={() => void drawRandom(site, false)}>
            {loading ? '正在抽取…' : '🎲 再来一批'}
          </button>
        </div>
      ) : (
        <nav className="hp-m-pager" aria-label="分页">
          <button
            type="button"
            className="hp-m-page-btn"
            disabled={loading || page <= 1}
            onClick={() => void loadList(site, page - 1)}
          >
            上一页
          </button>
          <span className="hp-m-page-now">第 {page} 页</span>
          <button
            type="button"
            className="hp-m-page-btn"
            disabled={loading || !hasNext}
            onClick={() => void loadList(site, page + 1)}
          >
            下一页
          </button>
          <span className="hp-m-jump">
            <input
              inputMode="numeric"
              pattern="[0-9]*"
              placeholder="页码"
              aria-label="跳转到页码"
              value={jumpInput}
              onChange={(e) => setJumpInput(e.target.value.replace(/[^0-9]/g, ''))}
              onKeyDown={(e) => {
                if (e.key === 'Enter') jump();
              }}
            />
            <button type="button" className="hp-m-page-btn" disabled={loading || !jumpInput} onClick={jump}>
              跳转
            </button>
          </span>
        </nav>
      )}

      <nav className="hp-m-sitebar" aria-label="站点切换">
        <div className="hp-m-sitebar-scroll" ref={siteBarRef}>
          {visibleSites.map((item) => (
            <button
              key={item.source.source}
              type="button"
              className={'hp-m-site-chip' + (item.source.source === site.source.source ? ' active' : '')}
              aria-current={item.source.source === site.source.source ? 'true' : undefined}
              onClick={() => setSiteId(item.source.source)}
            >
              {item.name}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="hp-m-site-expand"
          aria-label="展开全部站点并排序"
          aria-haspopup="dialog"
          onClick={() => setSheetOpen(true)}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m5 15 7-7 7 7" />
          </svg>
          全部
        </button>
      </nav>

      {sheetOpen ? (
        <SiteSheet
          sites={orderedSites}
          currentId={site.source.source}
          hiddenIds={hiddenIds}
          loginOutIds={loginOutIds}
          onToggleHidden={(id) => {
            setHiddenIds((prev) => {
              const next = prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id];
              saveIdList(HIDDEN_KEY, next);
              return next;
            });
            // Unhiding a login-required site also clears the learned flag;
            // the account check will re-hide it if still logged out.
            setLearnedLoginIds((prev) => {
              if (!prev.includes(id)) return prev;
              const next = prev.filter((v) => v !== id);
              saveIdList(LOGIN_KEY, next);
              return next;
            });
          }}
          onClose={() => setSheetOpen(false)}
          onPick={(id) => {
            // Picking a hidden / login-required site un-hides it explicitly.
            if (hiddenIds.includes(id)) {
              const next = hiddenIds.filter((v) => v !== id);
              setHiddenIds(next);
              saveIdList(HIDDEN_KEY, next);
            }
            if (loginOutIds.has(id)) {
              setLoginState((prev) => ({ ...prev, [id]: 'in' }));
              setLearnedLoginIds((prev) => {
                const next = prev.filter((v) => v !== id);
                saveIdList(LOGIN_KEY, next);
                return next;
              });
            }
            setSiteId(id);
            setSheetOpen(false);
          }}
          onOrderChange={(ids) => {
            setOrderIds(ids);
            saveOrder(ids);
          }}
          onResetOrder={() => {
            setOrderIds([]);
            saveOrder([]);
          }}
        />
      ) : null}
    </div>
  );
}

/* ---------------- site sheet: expand + drag reorder ---------------- */

const ROW_H = 64; // row height 56 + 8 gap, kept in sync with iphone.css

function SiteSheet({
  sites,
  currentId,
  hiddenIds,
  loginOutIds,
  onToggleHidden,
  onClose,
  onPick,
  onOrderChange,
  onResetOrder,
}: {
  sites: SiteInfo[];
  currentId: string;
  hiddenIds: string[];
  loginOutIds: Set<string>;
  onToggleHidden: (id: string) => void;
  onClose: () => void;
  onPick: (id: string) => void;
  onOrderChange: (ids: string[]) => void;
  onResetOrder: () => void;
}) {
  const byId = useMemo(() => new Map(sites.map((item) => [item.source.source, item])), [sites]);
  const [ids, setIds] = useState<string[]>(() => sites.map((item) => item.source.source));
  const [drag, setDrag] = useState<{ id: string; top: number } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    id: string;
    pointerId: number;
    startY: number;
    startScroll: number;
    startIndex: number;
    ids: string[];
  } | null>(null);

  // Lock background scroll while the sheet is open.
  useEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  const moveDrag = useCallback((clientY: number) => {
    const state = dragRef.current;
    const list = listRef.current;
    if (!state || !list) return;
    // Auto-scroll the sheet list when dragging near its edges.
    const rect = list.getBoundingClientRect();
    if (clientY < rect.top + 48) list.scrollTop -= 10;
    else if (clientY > rect.bottom - 48) list.scrollTop += 10;
    const dy = clientY - state.startY + (list.scrollTop - state.startScroll);
    const top = state.startIndex * ROW_H + dy;
    const target = Math.max(0, Math.min(state.ids.length - 1, Math.round(top / ROW_H)));
    const from = state.ids.indexOf(state.id);
    if (target !== from) {
      const next = [...state.ids];
      next.splice(from, 1);
      next.splice(target, 0, state.id);
      state.ids = next;
      setIds(next);
    }
    setDrag({ id: state.id, top: Math.max(-8, Math.min((state.ids.length - 1) * ROW_H + 8, top)) });
  }, []);

  const endDrag = useCallback(() => {
    const state = dragRef.current;
    if (!state) return;
    dragRef.current = null;
    setDrag(null);
    onOrderChange(state.ids);
  }, [onOrderChange]);

  useEffect(() => {
    if (!drag) return;
    const onMove = (event: PointerEvent) => {
      if (dragRef.current && event.pointerId === dragRef.current.pointerId) {
        event.preventDefault();
        moveDrag(event.clientY);
      }
    };
    const onUp = (event: PointerEvent) => {
      if (dragRef.current && event.pointerId === dragRef.current.pointerId) endDrag();
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [drag !== null, moveDrag, endDrag]); // eslint-disable-line react-hooks/exhaustive-deps

  const startDrag = (event: ReactPointerEvent, id: string, index: number) => {
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = {
      id,
      pointerId: event.pointerId,
      startY: event.clientY,
      startScroll: listRef.current?.scrollTop ?? 0,
      startIndex: index,
      ids: [...ids],
    };
    setDrag({ id, top: index * ROW_H });
  };

  return (
    <div className="hp-m-sheet-overlay" onClick={onClose}>
      <div
        className="hp-m-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="站点排序"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="hp-m-sheet-head">
          <div>
            <h2 className="hp-m-sheet-title">站点排序</h2>
            <p className="hp-m-sheet-hint">拖动手柄排序，点站点切换，眼睛隐藏站点</p>
          </div>
          <button type="button" className="hp-m-sheet-close" aria-label="关闭" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="hp-m-sheet-list" ref={listRef}>
          <div className="hp-m-sheet-rows" style={{ height: ids.length * ROW_H - 8 }}>
            {ids.map((id, index) => {
              const item = byId.get(id);
              if (!item) return null;
              const dragging = drag?.id === id;
              return (
                <div
                  key={id}
                  className={
                    'hp-m-sheet-row' +
                    (id === currentId ? ' current' : '') +
                    (dragging ? ' dragging' : '') +
                    (hiddenIds.includes(id) || loginOutIds.has(id) ? ' is-hidden-site' : '')
                  }
                  style={{ top: dragging ? drag.top : index * ROW_H }}
                >
                  <button
                    type="button"
                    className="hp-m-sheet-handle"
                    aria-label={'拖拽排序 ' + item.name}
                    onPointerDown={(event) => startDrag(event, id, index)}
                    onContextMenu={(event) => event.preventDefault()}
                  >
                    ≡
                  </button>
                  <button type="button" className="hp-m-sheet-name" onClick={() => onPick(id)}>
                    <span className="hp-m-sheet-site">{item.name}</span>
                    {id === currentId ? <span className="hp-m-sheet-current">当前</span> : null}
                    {loginOutIds.has(id) ? <span className="hp-m-sheet-badge">需登录</span> : null}
                    {hiddenIds.includes(id) ? <span className="hp-m-sheet-badge">已隐藏</span> : null}
                  </button>
                  <button
                    type="button"
                    className="hp-m-sheet-eye"
                    aria-label={(hiddenIds.includes(id) ? '显示 ' : '隐藏 ') + item.name}
                    aria-pressed={hiddenIds.includes(id)}
                    onClick={() => onToggleHidden(id)}
                  >
                    {hiddenIds.includes(id) ? '🙈' : '👁'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        <button
          type="button"
          className="hp-m-sheet-reset"
          onClick={() => {
            onResetOrder();
            onClose();
          }}
        >
          恢复默认顺序
        </button>
      </div>
    </div>
  );
}

function MobileCard({
  work,
  seen,
  navigate,
  onOpen,
}: {
  work: ApiWork;
  seen: boolean;
  navigate: (to: string) => void;
  onOpen: () => void;
}) {
  // direct=1: mobile appreciation mode skips the detail page and opens
  // the body/player directly (see WorkPage); exceptions stay on detail.
  const href = '/work/' + [work.source, work.workId].map(encodeURIComponent).join('/') + '?direct=1';
  const meta = [
    work.badge,
    work.subtitle,
    work.pages ? work.pages + 'P' : undefined,
    work.duration ? String(work.duration) : undefined,
    work.views ? work.views + ' 浏览' : undefined,
    work.likes ? work.likes + ' 喜欢' : undefined,
    work.uploaded,
  ].filter(Boolean);
  return (
    <a
      className={'hp-m-card' + (seen ? ' is-seen' : '')}
      href={href}
      onClick={(event) => {
        onOpen();
        navigateClick(event, navigate, href);
      }}
    >
      <div className="hp-m-cover">
        {work.coverAuthorization ? (
          <CoverImage authorization={work.coverAuthorization} alt={work.title} className="hp-m-cover-img" />
        ) : (
          <div className="hp-m-cover-empty" aria-hidden="true" />
        )}
        {seen ? <span className="hp-m-seen-badge">已看</span> : null}
      </div>
      <div className="hp-m-card-body">
        <h2 className="hp-m-card-title">{work.title}</h2>
        {meta.length ? <p className="hp-m-card-meta">{meta.join(' · ')}</p> : null}
      </div>
    </a>
  );
}
