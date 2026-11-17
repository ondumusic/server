import { useNavigate } from "@tanstack/react-router";
import i18next from "i18next";
import {
  type DragEvent,
  type PropsWithChildren,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Trans } from "react-i18next";
import {
  type ListItemState,
  SelectableList,
} from "../components/SelectableList";
import type { ContextMenuItem } from "../hooks/useContextMenu";
import { usePlaylistPicker } from "../hooks/usePlaylistPicker";
import { type QueueItem, useQueue } from "../hooks/useQueue";
import { useToast } from "../hooks/useToast";
import {
  queryAlbum,
  queryArtist,
  queryPlaylistItems,
  queryPlaylistItemsByIds,
  queryTracks,
  queryTracksByIds,
} from "../library";
import type { Track, UUID } from "../types";
import { appendTracksToPlaylist } from "../utils/appendTracksToPlaylist";
import { classNames } from "../utils/classNames";
import { formatDuration } from "../utils/formatDuration";
import { ShuffleIcon } from "./icons/ShuffleIcon";

type ListItem = QueueItem & {
  id: string;
  position: number;
};

const trackToQueueItem = (track: Track) => ({
  track,
});

export function UpNext({
  isVisible,
  animateHeight = true,
}: PropsWithChildren<{
  isVisible: boolean;
  animateHeight?: boolean;
}>) {
  const allowDropFrom = useMemo(
    () => [
      "upNext",
      "albumTracks",
      "searchTracks",
      "playlist",
      "playlists",
      "artists",
      "albums",
    ],
    [],
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const [selectedTrackIds, setSelectedTrackIds] = useState<Set<string>>(
    new Set([]),
  );
  const { showPlaylistPicker, getMostRecentPlaylist } = usePlaylistPicker();
  const { showToast } = useToast();
  const [height, setHeight] = useState<number>(0);
  const { upNext, history, currentTrackIndex, isShuffled, queue } = useQueue();
  const [view, setView] = useState<"upNext" | "history">("upNext");
  const isHistory = view === "history";
  const navigate = useNavigate();

  useEffect(() => {
    if (!containerRef.current) return;
    if (!containerRef.current.parentNode) return;

    const observer = new ResizeObserver(() => {
      if (!containerRef.current) return;
      if (!containerRef.current.parentNode) return;
      const parentNode = containerRef.current.parentNode as HTMLElement;

      // Calculate how much space is available in the parentNode after removing
      // the height of our siblings.
      let availableHeight: number = parentNode.getBoundingClientRect().height;
      for (const sibling of parentNode.children) {
        if (sibling !== containerRef.current) {
          availableHeight -= sibling.getBoundingClientRect().height;
        }
      }

      setHeight(Math.ceil(availableHeight));
    });

    // Also observe the parent itself, so we notice when it grows (e.g. when
    // the mini player opens Up Next).
    observer.observe(containerRef.current.parentNode as HTMLElement);
    for (const child of containerRef.current.parentNode.children) {
      observer.observe(child);
    }
    return () => observer.disconnect();
  }, []);

  const listItems: ListItem[] = useMemo(() => {
    // Calculate the position in the play order, which when shuffling is
    // different from the queue order. History is shown reversed.
    const items = isHistory
      ? history.map((item, position) => ({ item, position })).reverse()
      : upNext.map((item, offset) => ({
          item,
          position: currentTrackIndex + 1 + offset,
        }));

    return items.map(({ item, position }) => ({
      ...item,
      position,
      // We need unique IDs for SelectableList, however we also support
      // having the same track multiple times. So we include the position
      // as part of the ID.
      id: [item.track.id, position].join("/"),
    }));
  }, [isHistory, history, upNext, currentTrackIndex]);

  const showView = (newView: "upNext" | "history") => {
    setView(newView);
    setSelectedTrackIds(new Set([]));
  };

  const handleDragOver = useCallback(
    (e: DragEvent) => {
      e.stopPropagation();
      e.preventDefault();

      const sourceListId = e.dataTransfer.types
        .find((t) => t.startsWith("application/x-list-"))
        ?.replace("application/x-list-", "");
      if (!sourceListId) return;
      if (
        !allowDropFrom.some(
          (allowed) => sourceListId.toLowerCase() === allowed.toLowerCase(),
        )
      )
        return;

      e.dataTransfer.dropEffect = "copy";
    },
    [allowDropFrom],
  );

  const handleDropEmpty = useCallback(
    (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();

      try {
        const { sourceListId, itemIds } = JSON.parse(
          e.dataTransfer.getData("application/json"),
        );

        if (sourceListId === "playlists") {
          if (itemIds.length !== 1) return;
          queryPlaylistItems(itemIds[0])
            .then((items) =>
              items.map((item) => ({
                track: item.track as Track,
                meta: {
                  playlistItemId: item.id,
                },
              })),
            )
            .then((items) => queue.addQueueAfter(items));
        } else if (sourceListId === "playlist") {
          queryPlaylistItemsByIds(Array.from(itemIds))
            .then((items) =>
              items.map((item) => ({
                track: item.track as Track,
                meta: {
                  playlistItemId: item.id,
                },
              })),
            )
            .then((items) => queue.addQueueAfter(items));
        } else if (sourceListId === "artists") {
          queryTracks({ artistIds: Array.from(itemIds) })
            .then((tracks) => tracks.map(trackToQueueItem))
            .then((items) => queue.addQueueAfter(items));
        } else if (sourceListId === "albums") {
          queryTracks({ albumIds: Array.from(itemIds) })
            .then((tracks) => tracks.map(trackToQueueItem))
            .then((items) => queue.addQueueAfter(items));
        } else {
          queryTracksByIds(Array.from(itemIds))
            .then((tracks) => tracks.map(trackToQueueItem))
            .then((items) => queue.addQueueAfter(items));
        }
      } catch (_error) {
        return;
      }
    },
    [queue],
  );

  const handleChange = useCallback(
    (itemIds: Set<string>) => setSelectedTrackIds(itemIds),
    [],
  );

  const handleDelete = useCallback(
    (itemIds: Set<string>) => {
      const selectedItems = listItems.filter((item) => itemIds.has(item.id));
      const trackIndexes = selectedItems.map((item) => item.position);
      if (trackIndexes.length !== 0) {
        queue.removeFromQueue(trackIndexes);
      }
    },
    [listItems, queue],
  );

  const handleContextMenu = useCallback(
    async (selectedIds: Set<string>) => {
      const recentPlaylist = getMostRecentPlaylist();

      const selectedTracks = listItems
        .filter((item) => selectedIds.has(item.id))
        .map((item) => item.track);
      if (selectedTracks.length === 0) return [];

      const playlistActions = [
        {
          type: "item",
          key: "add_to_playlist",
          label: i18next.t("contextMenu.addToPlaylist", {
            defaultValue: "Add To Playlist...",
            count: selectedTracks.length,
          }),
          onClick: async () => {
            const playlist = await showPlaylistPicker();
            if (playlist === false) return;
            await appendTracksToPlaylist(playlist.id, selectedTracks);
            showToast({
              link: `/playlists/${playlist.id}`,
              message: i18next.t("toast.addedToPlaylist", {
                defaultValue: "Added {{ count }} tracks to {{ playlistName }}",
                count: selectedTracks.length,
                playlistName: playlist.name,
              }),
            });
          },
        },
      ];

      if (recentPlaylist) {
        playlistActions.unshift({
          type: "item",
          key: "add_to_recent_playlist",
          label: i18next.t("contextMenu.addToRecentPlaylist", {
            defaultValue: "Add To {{ playlistName }}",
            playlistName: recentPlaylist.name,
          }),
          onClick: async () => {
            await appendTracksToPlaylist(
              recentPlaylist.id as UUID,
              selectedTracks,
            );
            showToast({
              link: `/playlists/${recentPlaylist.id}`,
              message: i18next.t("toast.addedToPlaylist", {
                defaultValue: "Added {{ count }} tracks to {{ playlistName }}",
                count: selectedTracks.length,
                playlistName: recentPlaylist.name,
              }),
            });
          },
        });
      }

      const gotoActions: ContextMenuItem[] = [];
      if (selectedIds.size === 1) {
        const artist = await queryArtist(selectedTracks[0].albumArtistId);
        const album = await queryAlbum(selectedTracks[0].albumId);

        if (artist) {
          gotoActions.push({
            type: "item",
            key: "goto_artist",
            label: i18next.t("contextMenu.gotoArtist", {
              defaultValue: "Go to Artist",
            }),
            onClick: async () => {
              navigate({
                to: `/artists/${artist.slug}`,
              });
            },
          });
        }

        if (artist && album) {
          gotoActions.push({
            type: "item",
            key: "goto_album",
            label: i18next.t("contextMenu.gotoAlbum", {
              defaultValue: "Go to Album",
            }),
            onClick: async () => {
              navigate({
                to: `/artists/${artist.slug}/${album.slug}`,
              });
            },
          });
        }

        if (gotoActions.length) {
          gotoActions.push({
            type: "divider" as const,
            key: "playlists",
          });
        }
      }

      if (isHistory) return [...gotoActions, ...playlistActions];

      return [
        ...gotoActions,
        ...playlistActions,
        {
          type: "divider" as const,
          key: "destructive",
        },
        {
          type: "item",
          key: "remove",
          danger: true,
          label: i18next.t("contextMenu.removeTracks", {
            defaultValue: "Remove {{ count }} tracks",
            count: selectedTracks.length,
          }),
          onClick() {
            handleDelete(selectedIds);
          },
        },
      ];
    },
    [
      navigate,
      isHistory,
      listItems,
      handleDelete,
      showToast,
      showPlaylistPicker,
      getMostRecentPlaylist,
    ],
  );

  const handleSubmit = useCallback(
    (itemIds: Set<string>) => {
      const lastItemId = [...itemIds].pop();
      if (!lastItemId) return;
      const [_trackId, trackIndex] = lastItemId.split("/");
      queue.skipToTrackIndex(parseInt(trackIndex, 10));
      setSelectedTrackIds(new Set([]));
    },
    [queue],
  );

  const handleDrop = useCallback(
    (itemIds: Set<string>, insertAtIndex: number, sourceListId: string) => {
      if (sourceListId === "upNext") {
        const currentIndexes: number[] = Array.from(itemIds).map((itemId) =>
          parseInt(itemId.split("/")[1], 10),
        );

        queue.rearrangeQueue(
          new Set(currentIndexes),
          currentTrackIndex + 1 + insertAtIndex,
        );
      } else if (sourceListId === "playlists") {
        if (itemIds.size !== 1) return;

        queryPlaylistItems(Array.from(itemIds)[0])
          .then((items) =>
            items.map((item) => ({
              track: item.track as Track,
              meta: {
                playlistItemId: item.id,
              },
            })),
          )
          .then((newTracks) => {
            queue.addQueueAtIndex(
              newTracks,
              currentTrackIndex + 1 + insertAtIndex,
            );
          });
      } else if (sourceListId === "playlist") {
        queryPlaylistItemsByIds(Array.from(itemIds))
          .then((items) =>
            items.map((item) => ({
              track: item.track as Track,
              meta: {
                playlistItemId: item.id,
              },
            })),
          )
          .then((newTracks) => {
            queue.addQueueAtIndex(
              newTracks,
              currentTrackIndex + 1 + insertAtIndex,
            );
          });
      } else if (sourceListId === "artists") {
        queryTracks({ artistIds: Array.from(itemIds) })
          .then((tracks) => tracks.map(trackToQueueItem))
          .then((queueItems) => {
            queue.addQueueAtIndex(
              queueItems,
              currentTrackIndex + 1 + insertAtIndex,
            );
          });
      } else if (sourceListId === "albums") {
        queryTracks({ albumIds: Array.from(itemIds) })
          .then((tracks) => tracks.map(trackToQueueItem))
          .then((queueItems) => {
            queue.addQueueAtIndex(
              queueItems,
              currentTrackIndex + 1 + insertAtIndex,
            );
          });
      } else {
        queryTracksByIds(Array.from(itemIds))
          .then((tracks) => tracks.map(trackToQueueItem))
          .then((queueItems) => {
            // The visible Up Next is not the full queue so the indexes
            // don't match, luckily we can fix that problem using the
            // currentTrackIndex + 1 and voila.
            queue.addQueueAtIndex(
              queueItems,
              currentTrackIndex + 1 + insertAtIndex,
            );
          });
      }
    },
    [currentTrackIndex, queue],
  );

  const handleDoubleClick = useCallback(
    (item: ListItem) => {
      queue.skipToTrackIndex(item.position);
      setSelectedTrackIds(new Set([]));
    },
    [queue],
  );

  const renderItem = useCallback(
    (item: ListItem, state: ListItemState) => (
      <div
        className={classNames([
          "flex items-baseline px-2 py-1 justify-between gap-4 text-[13px] leading-snug",
          state.isDragging && "opacity-50",
          !state.isSelected && "text-white w-full",
          state.isSelected &&
            "text-white bg-white/30 [.selectable-list:focus_&]:bg-white/30",
          state.isSelected && "rounded-t-md rounded-b-md",
          state.isSelected &&
            "[[aria-selected=true]+[aria-selected=true]_&]:rounded-t-none",
          state.isSelected &&
            "[[aria-selected=true]:has(+[aria-selected=true])_&]:rounded-b-none",
        ])}
      >
        <div className="w-full text-left">
          <div className="line-clamp-1">{item.track.name}</div>
          <span
            className={classNames([
              "line-clamp-1 text-[11px]",
              state.isSelected ? "text-white" : "text-white/50",
            ])}
          >
            {item.track.artistName}
          </span>
        </div>
        <div
          className={classNames([
            "tabular-nums text-[11px]",
            state.isSelected ? "text-white" : "text-white/50",
          ])}
        >
          {formatDuration(item.track.duration)}
        </div>
      </div>
    ),
    [],
  );

  return (
    <div
      ref={containerRef}
      className={classNames([
        "w-full overflow-y-hidden flex-shrink-1",
        "will-change-[height]",
      ])}
      style={{
        transition: animateHeight
          ? "height 400ms cubic-bezier(0.4, 0, 0.2, 1)"
          : undefined,
        height: isVisible ? `${height}px` : "0px",
      }}
    >
      <div className="flex h-full flex-col overflow-y-hidden">
        <div className="block w-full flex justify-between gap-2 text-left my-2 px-2 flex-shrink-0">
          <div className="flex gap-3 text-xs font-semibold">
            <button
              type="button"
              aria-pressed={!isHistory}
              className={classNames([
                "cursor-pointer",
                isHistory ? "text-white/50 hover:text-white/80" : "text-white",
              ])}
              onClick={() => showView("upNext")}
            >
              <Trans i18nKey="upNext.title">Up Next</Trans>
            </button>
            <button
              type="button"
              aria-pressed={isHistory}
              className={classNames([
                "cursor-pointer",
                isHistory ? "text-white" : "text-white/50 hover:text-white/80",
              ])}
              onClick={() => showView("history")}
            >
              <Trans i18nKey="upNext.history">History</Trans>
            </button>
          </div>
          <div
            className={classNames([
              "flex items-center gap-2",
              isHistory && "hidden",
            ])}
          >
            <button
              type="button"
              disabled={listItems.length === 0}
              aria-pressed={isShuffled}
              className={classNames([
                "cursor-pointer disabled:cursor-default disabled:opacity-40",
                isShuffled ? "text-accent-400" : "text-white/50",
              ])}
              onClick={() => queue.toggleShuffle()}
            >
              <ShuffleIcon
                className="size-3.5"
                title={
                  isShuffled
                    ? i18next.t("button.shuffleOff", {
                        defaultValue: "Turn Shuffle Off",
                      })
                    : i18next.t("button.shuffleOn", { defaultValue: "Shuffle" })
                }
              />
            </button>
            <button
              type="button"
              disabled={listItems.length === 0}
              className="text-[11px] text-white/50 disabled:opacity-40"
              onClick={() => queue.clearNextTracks()}
            >
              <Trans i18nKey="button.clearUpNext">Clear</Trans>
            </button>
          </div>
          <button
            type="button"
            disabled={listItems.length === 0}
            className={classNames([
              "text-[11px] text-white/50 disabled:opacity-40",
              !isHistory && "hidden",
            ])}
            onClick={() => queue.clearHistory()}
          >
            <Trans i18nKey="button.clearHistory">Clear</Trans>
          </button>
        </div>

        {isHistory ? (
          <div
            className={classNames([
              "block h-full text-center py-8 text-xs text-white/50",
              listItems.length !== 0 && "hidden",
            ])}
          >
            <Trans i18nKey="upNext.historyEmptyView">Nothing played yet.</Trans>
          </div>
        ) : (
          <div
            role="none"
            className={classNames([
              "block h-full text-center py-8 text-xs text-white/50",
              listItems.length !== 0 && "hidden",
            ])}
            onDragOver={handleDragOver}
            onDrop={handleDropEmpty}
          >
            <Trans i18nKey="upNext.emptyView">No upcoming tracks.</Trans>
          </div>
        )}

        <div className="min-h-0 w-full text-left">
          {isHistory ? (
            <SelectableList<ListItem>
              key="history"
              multiple
              paddingBottom={20}
              items={listItems}
              selectedIds={selectedTrackIds}
              onChange={handleChange}
              onSubmit={handleSubmit}
              onContextMenu={handleContextMenu}
              onDoubleClick={handleDoubleClick}
              renderItem={renderItem}
            />
          ) : (
            <SelectableList<ListItem>
              key="upNext"
              id="upNext"
              multiple
              allowDrag
              allowDropFrom={allowDropFrom}
              dropTargetClass="bg-white/80"
              paddingBottom={20}
              items={listItems}
              selectedIds={selectedTrackIds}
              onChange={handleChange}
              onDelete={handleDelete}
              onDrop={handleDrop}
              onSubmit={handleSubmit}
              onContextMenu={handleContextMenu}
              onDoubleClick={handleDoubleClick}
              renderItem={renderItem}
            />
          )}
        </div>
      </div>
    </div>
  );
}
