import { useEffect, useRef, useState, type ReactNode } from "react";
import { EllipsisVerticalIcon, ChevronLeftIcon, ChevronRightIcon } from "lucide-react";

import { MotionImage } from "@/components/MotionImage";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import type { LibraryEntry } from "@/features/library/library-entries";
import { entryHref, entryTitle } from "@/features/library/library-entries";
import { DeleteTitleDialog } from "@/features/title/DeleteTitleDialog";
import { useTitlePlayback } from "@/features/title/use-title-playback";
import { posterImageProps } from "@/lib/poster-image";
import { trackTitleCardGlow } from "@/lib/title-card-glow";

export function LibraryGrid({ entries, newlyReady }: { entries: LibraryEntry[]; newlyReady: ReadonlySet<string> }) {
  return (
    <ul className="poster-grid grid grid-cols-[repeat(auto-fill,minmax(clamp(140px,11vw,220px),1fr))] gap-x-5 gap-y-6">
      {entries.map((entry, index) => (
        <li key={entry.key}>
          <LibraryCard entry={entry} ready={newlyReady.has(entry.key)} autofocus={index === 0} />
        </li>
      ))}
    </ul>
  );
}

/** At most this many posters on a Home shelf; the rest are behind "See all". */
const SHELF_LIMIT = 40;

/**
 * A row of one kind of title on Home, as the iPhone and iPad have: posters
 * that scroll sideways, and the full grid one step away.
 */
export function LibraryShelf({
  id,
  title,
  entries,
  newlyReady,
  seeAllHref,
}: {
  id: string;
  title: string;
  entries: LibraryEntry[];
  newlyReady: ReadonlySet<string>;
  seeAllHref: string;
}) {
  if (entries.length === 0) return null;
  const shown = entries.slice(0, SHELF_LIMIT);
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <div className="flex items-baseline gap-3">
        <h2 id={id} className="font-heading text-xl font-semibold tracking-tight">
          <a href={seeAllHref} className="group inline-flex items-center gap-1 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {title}
            <ChevronRightIcon aria-hidden className="size-5 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-primary motion-reduce:transition-none" />
          </a>
        </h2>
        <span className="text-sm text-muted-foreground">{entries.length}</span>
        <a
          href={seeAllHref}
          className="ml-auto text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          See all
        </a>
      </div>
      <ShelfScroller label={title}>
        {shown.map((entry, index) => (
          <li key={entry.key} className="w-[clamp(132px,13vw,200px)] shrink-0 snap-start">
            <LibraryCard entry={entry} ready={newlyReady.has(entry.key)} autofocus={index === 0} />
          </li>
        ))}
      </ShelfScroller>
    </section>
  );
}

/**
 * A row that scrolls sideways. A trackpad or a finger scrolls it directly; a
 * mouse gets a button at each end, shown on hover, as in Apple's TV app.
 */
export function ShelfScroller({ label, children }: { label: string; children: ReactNode }) {
  const list = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });

  useEffect(() => {
    const element = list.current;
    if (!element) return;
    const update = () =>
      setEdges({
        start: element.scrollLeft <= 8,
        end: element.scrollLeft + element.clientWidth >= element.scrollWidth - 8,
      });
    update();
    element.addEventListener("scroll", update, { passive: true });
    const resize = new ResizeObserver(update);
    resize.observe(element);
    return () => {
      element.removeEventListener("scroll", update);
      resize.disconnect();
    };
  }, []);

  const page = (direction: 1 | -1) => {
    const element = list.current;
    if (!element) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.scrollBy({ left: direction * element.clientWidth * 0.85, behavior: reduced ? "auto" : "smooth" });
  };

  const button =
    "absolute top-[calc(50%-1.25rem)] z-10 hidden size-10 items-center justify-center rounded-full bg-background/80 text-foreground shadow-md backdrop-blur-sm transition-opacity duration-150 hover:bg-background focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none [@media(hover:hover)_and_(pointer:fine)]:flex opacity-0 group-hover/shelf:opacity-100";

  return (
    <div className="group/shelf relative">
      <ul ref={list} className="-mx-1 flex snap-x scroll-px-1 gap-5 overflow-x-auto px-1 pt-1 pb-2 [scrollbar-width:none]">
        {children}
      </ul>
      {edges.start ? null : (
        <button type="button" aria-label={`Scroll ${label} back`} onClick={() => page(-1)} className={`${button} -left-3`}>
          <ChevronLeftIcon className="size-5" />
        </button>
      )}
      {edges.end ? null : (
        <button type="button" aria-label={`Scroll ${label} forward`} onClick={() => page(1)} className={`${button} -right-3`}>
          <ChevronRightIcon className="size-5" />
        </button>
      )}
    </div>
  );
}

export function LibraryShelfSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-6 w-28" />
      <div className="flex gap-5 overflow-hidden">
        {Array.from({ length: 8 }).map((_, index) => (
          <Skeleton key={index} className="aspect-[2/3] w-[clamp(132px,13vw,200px)] shrink-0 rounded-lg" />
        ))}
      </div>
    </div>
  );
}

export function LibraryGridSkeleton() {
  return (
    <div className="poster-grid grid grid-cols-[repeat(auto-fill,minmax(clamp(140px,11vw,220px),1fr))] gap-x-5 gap-y-6">
      {Array.from({ length: 12 }).map((_, index) => (
        <Skeleton key={index} className="aspect-[2/3] w-full rounded-lg" />
      ))}
    </div>
  );
}

function LibraryCard({
  entry,
  ready,
  autofocus,
}: {
  entry: LibraryEntry;
  ready: boolean;
  autofocus: boolean;
}) {
  const title = entryTitle(entry) || "Untitled";
  const imageUrl =
    entry.library?.imageUrl ?? entry.requested?.imageUrl ?? entry.activity?.imageUrl;
  const href = entryHref(entry);
  const [failedPosterUrl, setFailedPosterUrl] = useState<string | null>(null);
  const [menuLocked, setMenuLocked] = useState(false);
  const showPoster = Boolean(imageUrl) && failedPosterUrl !== imageUrl;

  const poster = (
    <div data-poster-art className="relative aspect-[2/3] overflow-hidden rounded-2xl bg-muted ring-1 ring-border shadow-md">
      {showPoster ? (
        <MotionImage
          src={imageUrl}
          {...posterImageProps(imageUrl, "(max-width: 1199px) 17vw, 240px")}
          alt={`${title} poster`}
          loading="lazy"
          className="size-full object-cover"
          onError={() => setFailedPosterUrl(imageUrl ?? null)}
        />
      ) : (
        <div className="flex size-full items-center justify-center px-3">
          <span className="line-clamp-4 text-center text-sm font-medium text-balance">
            {title}
          </span>
        </div>
      )}
      {ready ? (
        <span
          role="status"
          className="motion-ready absolute top-2 left-2 rounded-full bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground shadow-md"
        >
          Ready to play
        </span>
      ) : null}
    </div>
  );

  const className = "motion-library-card group relative block rounded-2xl";
  const linkClassName =
    "title-card-shine motion-library-poster block rounded-2xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none";

  if (!href) {
    return (
      <div
        className={className}
        data-card-menu-locked={menuLocked ? "" : undefined}
        onPointerMove={trackTitleCardGlow}
      >
        <div className={linkClassName}>{poster}</div>
        <LibraryCardMenu
          entry={entry}
          title={title}
          onLockChange={setMenuLocked}
        />
      </div>
    );
  }

  return (
    <div
      className={className}
      data-card-menu-locked={menuLocked ? "" : undefined}
      onPointerMove={trackTitleCardGlow}
    >
      <a
        href={href}
        data-library-title
        data-dpad-autofocus={autofocus ? "" : undefined}
        className={linkClassName}
      >
        {poster}
      </a>
      <LibraryCardMenu
        entry={entry}
        title={title}
        onLockChange={setMenuLocked}
      />
    </div>
  );
}

function LibraryCardMenu({
  entry,
  title,
  onLockChange,
}: {
  entry: LibraryEntry;
  title: string;
  onLockChange: (locked: boolean) => void;
}) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const libraryId = entry.library?.id;
  const arrService = entry.requested?.service ?? entry.activity?.service;
  const arrId =
    entry.requested?.arrId ??
    (entry.activity?.kind === "movie" ? entry.activity.movieId : entry.activity?.seriesId);
  const canDelete = libraryId !== undefined || (arrService !== undefined && arrId !== undefined);

  return (
    <>
      <div className="absolute top-2 right-2 z-30">
        <DropdownMenu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open);
            onLockChange(open);
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-card-menu-trigger
              className="flex size-10 items-center justify-center border-0 bg-transparent p-0 text-white opacity-0 drop-shadow-[0_1px_2px_rgba(0,0,0,0.85)] transition-opacity outline-none hover:bg-transparent group-hover:opacity-100 [@media(hover:none)]:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              aria-label={`Actions for ${title}`}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
            >
              <EllipsisVerticalIcon className="size-5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="right"
            align="start"
            sideOffset={8}
            className="w-48"
          >
            <LibraryCardMenuActions
              movieId={entry.type === "Movie" ? libraryId : undefined}
              canDelete={canDelete}
              onDelete={() => setDeleteOpen(true)}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {canDelete ? (
        <DeleteTitleDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title={title}
          jellyfinId={libraryId}
          arrService={arrService}
          arrId={arrId}
        />
      ) : null}
    </>
  );
}

function LibraryCardMenuActions({
  movieId,
  canDelete,
  onDelete,
}: {
  movieId?: string;
  canDelete: boolean;
  onDelete: () => void;
}) {
  const playback = useTitlePlayback(movieId);
  return (
    <>
      {playback.downloadUrl ? (
        <DropdownMenuItem asChild className="min-h-10 px-2.5">
          <a href={playback.downloadUrl} download>
            Save to device
          </a>
        </DropdownMenuItem>
      ) : null}
      {canDelete ? (
        <DropdownMenuItem
          variant="destructive"
          className="min-h-10 px-2.5"
          onSelect={onDelete}
        >
          Delete from library
        </DropdownMenuItem>
      ) : null}
    </>
  );
}
